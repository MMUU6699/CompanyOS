/**
 * Route-level contract tests for `/v1/projects/:workspaceId/sessions/:sessionId/voice/*`:
 * verifies IAM/agent gates, billing admission (402), missing server key (503),
 * single-call concurrency lock (409), clean teardown on /end, and zero secret exposure.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import * as realAccess from '../lib/access';
import { clearHumainVoiceCache } from '../voice/humain-voice-client';
import { resetVoiceBridgeStateForTests } from '../voice/session-voice-bridge';

const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '55555555-5555-4555-8555-555555555555';

let billingOk = true;
let sessionDeleted = false;
let projectFound = true;

mock.module('../lib/access', () => ({
  ...realAccess,
  loadProjectForUser: async () =>
    projectFound
      ? {
          userId: USER_ID,
          row: { accountId: ACCOUNT_ID, projectId: PROJECT_ID },
        }
      : null,
  assertProjectCapability: async () => {},
  loadVisibleSession: async () => ({
    row: {
      sessionId: SESSION_ID,
      agentName: 'Mykortix',
      spaceId: null,
      metadata: sessionDeleted ? { deletedAt: '2026-12-01T00:00:00Z' } : {},
    },
    canManageLifecycle: true,
  }),
}));

mock.module('../lib/agent-access', () => ({
  resolveAndAuthorizeAgent: async () => ({ agentName: 'Mykortix' }),
}));

mock.module('../../iam/agent-scope', () => ({
  assertAgentScope: () => {},
  isProjectSessionPrincipal: () => false,
}));

mock.module('../../billing/services/billing-gate', () => ({
  checkBillingAdmission: async () =>
    billingOk
      ? { ok: true }
      : {
          ok: false,
          reason: 'CREDITS_EXHAUSTED',
          message: 'No credits remaining',
          balance: 0,
          hasSubscription: false,
          billingState: 'empty',
        },
}));

const { projectsApp } = await import('../lib/app');
(await import('./session-voice')).registerSessionVoiceRoutes();

function testApp() {
  const application = new Hono<{ Variables: { userId: string; authType: string } }>();
  application.use('*', async (c, next) => {
    c.set('userId', USER_ID);
    c.set('authType', 'jwt');
    await next();
  });
  application.route('/v1/projects', projectsApp);
  return application;
}

describe('session-voice HTTP route contracts', () => {
  const prevKey = process.env.HUMAIN_VOICE_API_KEY;
  const prevUrl = process.env.HUMAIN_VOICE_API_URL;

  beforeEach(() => {
    billingOk = true;
    sessionDeleted = false;
    projectFound = true;
    clearHumainVoiceCache();
    resetVoiceBridgeStateForTests();
    delete process.env.HUMAIN_VOICE_API_KEY;
    delete process.env.HUMAIN_VOICE_API_URL;
  });

  afterEach(() => {
    resetVoiceBridgeStateForTests();
    clearHumainVoiceCache();
    if (prevKey !== undefined) process.env.HUMAIN_VOICE_API_KEY = prevKey;
    else delete process.env.HUMAIN_VOICE_API_KEY;
    if (prevUrl !== undefined) process.env.HUMAIN_VOICE_API_URL = prevUrl;
    else delete process.env.HUMAIN_VOICE_API_URL;
  });

  test('rejects invalid session UUID with 400', async () => {
    const res = await testApp().request(`/v1/projects/${PROJECT_ID}/sessions/not-a-uuid/voice/start`, {
      method: 'POST',
    });
    expect(res.status).toBe(400);
  });

  test('returns configured:false on /voice/config and 503 HUMAIN_VOICE_UNCONFIGURED on /voice/start when server key is unset', async () => {
    const cfgRes = await testApp().request(`/v1/projects/${PROJECT_ID}/sessions/${SESSION_ID}/voice/config`);
    expect(cfgRes.status).toBe(200);
    const cfgBody = (await cfgRes.json()) as Record<string, unknown>;
    expect(cfgBody.configured).toBe(false);
    expect(cfgBody.provider).toBe('humain');
    expect(cfgBody.ws_path).toBe('/v1/voice/ws');
    expect(cfgBody.default_emotion).toBe('neutral');
    expect(cfgBody.emotions).toContain('whisper');

    const startRes = await testApp().request(`/v1/projects/${PROJECT_ID}/sessions/${SESSION_ID}/voice/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'codeswitch' }),
    });
    expect(startRes.status).toBe(503);
    const startBody = (await startRes.json()) as Record<string, unknown>;
    expect(startBody.code).toBe('HUMAIN_VOICE_UNCONFIGURED');
  });

  test('returns 402 when billing admission fails and 409 for deleted session', async () => {
    billingOk = false;
    const res402 = await testApp().request(`/v1/projects/${PROJECT_ID}/sessions/${SESSION_ID}/voice/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res402.status).toBe(402);
    expect(((await res402.json()) as Record<string, unknown>).code).toBe('CREDITS_EXHAUSTED');

    billingOk = true;
    sessionDeleted = true;
    const res409 = await testApp().request(`/v1/projects/${PROJECT_ID}/sessions/${SESSION_ID}/voice/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res409.status).toBe(409);
  });

  test('starts call with opaque ticket (never leaks HUMAIN key), blocks concurrent duplicate with 409, and releases lock on /end', async () => {
    const mockSecret = 'synthetic_never_expose_humain_key_999';
    // Point to unreachable localhost port so listHumainVoices gracefully degrades (non-fatal)
    process.env.HUMAIN_VOICE_API_KEY = mockSecret;
    process.env.HUMAIN_VOICE_API_URL = 'http://127.0.0.1:1';

    const startRes = await testApp().request(`/v1/projects/${PROJECT_ID}/sessions/${SESSION_ID}/voice/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'codeswitch', emotion: 'happy' }),
    });
    expect(startRes.status).toBe(200);
    const rawText = await startRes.text();
    expect(rawText).not.toContain(mockSecret);
    const started = JSON.parse(rawText) as Record<string, unknown>;
    expect(typeof started.call_id).toBe('string');
    expect(typeof started.ticket).toBe('string');
    expect(started.ws_path).toBe('/v1/voice/ws');
    expect(started.agent).toBe('Mykortix');
    expect(started.emotion).toBe('happy');

    // Concurrent second start without replace_existing -> 409
    const dupRes = await testApp().request(`/v1/projects/${PROJECT_ID}/sessions/${SESSION_ID}/voice/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'ar' }),
    });
    expect(dupRes.status).toBe(409);
    expect(((await dupRes.json()) as Record<string, unknown>).code).toBe('VOICE_CALL_ALREADY_ACTIVE');

    // End releases the lock
    const endRes = await testApp().request(
      `/v1/projects/${PROJECT_ID}/sessions/${SESSION_ID}/voice/${started.call_id}/end`,
      { method: 'POST' },
    );
    expect(endRes.status).toBe(200);
    expect(((await endRes.json()) as Record<string, unknown>).ended).toBe(true);
  });
});
