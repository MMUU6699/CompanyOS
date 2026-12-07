/**
 * Server-backed Live Voice session routes mounted on `projectsApp`
 * (`/v1/workspaces/:workspaceId/sessions/:sessionId/voice/*` and legacy `/v1/projects/...`).
 *
 * Security & Controls:
 * - Full Kortix auth (`supabaseAuth`), project/session IAM (`PROJECT_SESSION_START`),
 *   session visibility, deleted-session guard, and per-agent authorization.
 * - Kortix billing admission (`checkBillingAdmission` -> `402`).
 * - Per-user start rate limit (`429`), single-call concurrency lock (`409`),
 *   server-only `HUMAIN_VOICE_API_KEY` (`503` when unconfigured).
 * - Zero secrets ever returned to clients; WS uses single-use opaque ticket.
 */

import { randomUUID } from 'node:crypto';
import { createRoute, z } from '@hono/zod-openapi';
import { checkBillingAdmission } from '../../billing/services/billing-gate';
import { PROJECT_ACTIONS } from '../../iam';
import { assertAgentScope } from '../../iam/agent-scope';
import { logger } from '../../lib/logger';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { isUuid } from '../../shared/validate';
import {
  assertProjectCapability,
  loadProjectForUser,
  loadVisibleSession,
} from '../lib/access';
import { resolveAndAuthorizeAgent } from '../lib/agent-access';
import { projectsApp } from '../lib/app';
import {
  HUMAIN_ASR_SAMPLE_RATE,
  HUMAIN_TTS_SAMPLE_RATE,
  HUMAIN_VOICE_EMOTIONS,
  HumainVoiceError,
  isHumainVoiceConfigured,
  listHumainVoices,
  normalizeVoiceEmotion,
  pickDefaultHumainVoice,
  resolveHumainVoiceConfig,
  sanitizeTextForSpeech,
  synthesizeHumainSpeechWav,
  transcribeAudioClipHttp,
  type HumainVoiceProfile,
  type VoiceEmotion,
  type VoiceLanguage,
} from '../voice/humain-voice-client';
import {
  VOICE_IDLE_TIMEOUT_MS,
  VOICE_MAX_CALL_DURATION_MS,
  VOICE_MAX_TURN_AUDIO_BYTES,
  checkVoiceStartRateLimit,
  createVoiceCall,
  endVoiceCall,
  getActiveVoiceCall,
  runSessionVoiceTurn,
  touchVoiceCall,
} from '../voice/session-voice-bridge';

const VoiceLanguageSchema = z.enum(['codeswitch', 'ar', 'en', 'auto']);
const VoiceEmotionSchema = z.enum(HUMAIN_VOICE_EMOTIONS);

const VoiceProfileSchema = z.object({
  id: z.string(),
  label: z.string(),
  gender: z.string().optional(),
  dialect: z.string().optional(),
  languages: z.array(z.string()),
  emotions: z.array(z.string()),
  styles: z.array(z.string()),
});

const VoiceConfigSchema = z.object({
  configured: z.boolean(),
  provider: z.literal('humain'),
  ws_path: z.string(),
  sample_rate_in: z.number(),
  sample_rate_out: z.number(),
  languages: z.array(VoiceLanguageSchema),
  emotions: z.array(VoiceEmotionSchema),
  default_emotion: VoiceEmotionSchema,
  voices: z.array(VoiceProfileSchema),
  default_voice_id: z.string().nullable(),
  limits: z.object({
    max_call_duration_sec: z.number(),
    idle_timeout_sec: z.number(),
    max_turn_audio_bytes: z.number(),
  }),
});

const VoiceStartResponseSchema = z.object({
  call_id: z.string(),
  ticket: z.string(),
  ws_path: z.string(),
  sample_rate_in: z.number(),
  sample_rate_out: z.number(),
  language: VoiceLanguageSchema,
  voice_id: z.string().nullable(),
  emotion: VoiceEmotionSchema,
  voices: z.array(VoiceProfileSchema),
  agent: z.string().nullable(),
  expires_at: z.string(),
});

const VoiceTurnResponseSchema = z.object({
  turn_id: z.string(),
  status: z.enum(['ok', 'no_speech', 'permission_required']),
  user_transcript: z.string(),
  assistant_text: z.string(),
  spoken_text: z.string(),
  awaiting_approval: z.boolean(),
  approval_message: z.string().optional(),
  audio_wav_base64: z.string().nullable(),
  sample_rate: z.number(),
  duration_ms: z.number(),
});

function parseLanguage(raw: unknown): VoiceLanguage {
  if (raw === 'ar' || raw === 'en' || raw === 'codeswitch' || raw === 'auto') {
    return raw;
  }
  return 'codeswitch';
}

export function registerSessionVoiceRoutes(): void {
  // ── GET .../voice/config ─────────────────────────────────────────────────
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/voice/config',
      tags: ['sessions'],
      summary: 'Read live voice configuration and available HUMAIN voices for a session',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
      },
      responses: {
        200: json(VoiceConfigSchema, 'Voice configuration'),
        ...errors(400, 403, 404),
      },
    }),
    async (c: any) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      if (!isUuid(sessionId)) return c.json({ error: 'Invalid session id' }, 400);

      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_READ,
      );
      const callerSessionId = callerKortixSessionId(c);
      const visible = await loadVisibleSession(loaded, sessionId, callerSessionId, callerSessionId);
      if (!visible) return c.json({ error: 'Not found' }, 404);

      const cfg = resolveHumainVoiceConfig();
      let voices: HumainVoiceProfile[] = [];
      if (cfg) {
        try {
          voices = await listHumainVoices(undefined, cfg);
        } catch (err) {
          logger.warn('[session-voice] voice list fetch failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const defaultVoice = pickDefaultHumainVoice(voices, null, cfg?.defaultVoice) ?? null;

      return c.json({
        configured: Boolean(cfg),
        provider: 'humain' as const,
        ws_path: '/v1/voice/ws',
        sample_rate_in: HUMAIN_ASR_SAMPLE_RATE,
        sample_rate_out: HUMAIN_TTS_SAMPLE_RATE,
        languages: ['codeswitch', 'ar', 'en', 'auto'] as VoiceLanguage[],
        emotions: [...HUMAIN_VOICE_EMOTIONS] as VoiceEmotion[],
        default_emotion: 'neutral' as VoiceEmotion,
        voices,
        default_voice_id: defaultVoice,
        limits: {
          max_call_duration_sec: Math.round(VOICE_MAX_CALL_DURATION_MS / 1000),
          idle_timeout_sec: Math.round(VOICE_IDLE_TIMEOUT_MS / 1000),
          max_turn_audio_bytes: VOICE_MAX_TURN_AUDIO_BYTES,
        },
      });
    },
  );

  // ── POST .../voice/start ─────────────────────────────────────────────────
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/voice/start',
      tags: ['sessions'],
      summary: 'Start an authenticated live voice call bound to a Kortix session',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
      },
      responses: {
        200: json(VoiceStartResponseSchema, 'Live voice call started'),
        ...errors(400, 402, 403, 404, 409, 429, 503),
      },
    }),
    async (c: any) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      if (!isUuid(sessionId)) return c.json({ error: 'Invalid session id' }, 400);

      // Exact same authorization chain as POST .../prompts
      const loaded = await loadProjectForUser(c, projectId, 'session');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_SESSION_START);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_START,
      );

      const callerSessionId = callerKortixSessionId(c);
      const visible = await loadVisibleSession(loaded, sessionId, callerSessionId, callerSessionId);
      if (!visible) return c.json({ error: 'Not found' }, 404);
      const metadata = (visible.row.metadata ?? {}) as Record<string, unknown>;
      if (typeof metadata.deletedAt === 'string') {
        return c.json({ error: 'Session is deleted', code: 'SESSION_DELETED' }, 409);
      }

      const body = await readJsonObject(c).catch(() => ({} as Record<string, unknown>));
      const requestedAgent = typeof body.agent === 'string' && body.agent.trim() ? body.agent.trim() : null;
      const authorizedAgent = await resolveAndAuthorizeAgent(
        c,
        loaded,
        projectId,
        requestedAgent,
        visible.row.agentName,
        undefined,
        visible.row.spaceId,
      );

      // Rate limit before allocating upstream/provider resources.
      const rate = checkVoiceStartRateLimit(String(loaded.userId));
      if (!rate.allowed) {
        return c.json(
          {
            error: 'Too many voice call attempts. Please wait a moment.',
            code: 'RATE_LIMIT_EXCEEDED',
            retry_after_seconds: rate.retryAfterSeconds ?? 10,
          },
          429,
        );
      }

      // Billing gate (same as prompt execution).
      const billing = await checkBillingAdmission(loaded.row.accountId);
      if (!billing.ok) {
        return c.json(
          {
            error: billing.message,
            code: billing.reason || 'CREDITS_EXHAUSTED',
            balance: billing.balance,
            has_subscription: billing.hasSubscription,
            billing_state: billing.billingState,
          },
          402,
        );
      }

      const cfg = resolveHumainVoiceConfig();
      if (!cfg) {
        return c.json(
          {
            error: 'Live voice service is not configured on this server. Set HUMAIN_VOICE_API_KEY in server secrets.',
            code: 'HUMAIN_VOICE_UNCONFIGURED',
          },
          503,
        );
      }

      let voices: HumainVoiceProfile[] = [];
      try {
        voices = await listHumainVoices(undefined, cfg);
      } catch (err) {
        if (err instanceof HumainVoiceError && (err.httpStatus === 402 || err.httpStatus === 429)) {
          return c.json(
            {
              error: err.message,
              code: err.code,
              retryable: err.retryable,
              ...(err.retryAfterSeconds ? { retry_after_seconds: err.retryAfterSeconds } : {}),
            },
            err.httpStatus as 402 | 429,
          );
        }
        logger.warn('[session-voice] non-fatal voice list error during start', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const language = parseLanguage(body.language);
      const requestedVoice = typeof body.voice_id === 'string' ? body.voice_id : null;
      const voiceId = pickDefaultHumainVoice(voices, requestedVoice, cfg.defaultVoice);
      const activeVoice = voices.find((v) => v.id === voiceId) ?? null;
      const emotion: VoiceEmotion = normalizeVoiceEmotion(body.emotion, activeVoice) ?? 'neutral';
      const replaceExisting = body.replace_existing === true;

      const created = createVoiceCall({
        projectId,
        sessionId,
        accountId: String(loaded.row.accountId),
        userId: String(loaded.userId),
        agentName: authorizedAgent.agentName ?? requestedAgent ?? visible.row.agentName ?? null,
        language,
        voiceId,
        emotion,
        voices,
        loaded,
        replaceExisting,
      });

      if (!created.ok) {
        return c.json(
          {
            error: 'A live voice call is already active for this account or session.',
            code: created.code,
            active_call_id: created.activeCallId,
          },
          409,
        );
      }

      return c.json({
        call_id: created.value.call.callId,
        ticket: created.value.ticket,
        ws_path: '/v1/voice/ws',
        sample_rate_in: HUMAIN_ASR_SAMPLE_RATE,
        sample_rate_out: HUMAIN_TTS_SAMPLE_RATE,
        language: created.value.call.language,
        voice_id: created.value.call.voiceId ?? null,
        emotion: created.value.call.emotion,
        voices: created.value.call.voices,
        agent: created.value.call.agentName,
        expires_at: new Date(created.value.ticketExpiresAt).toISOString(),
      });
    },
  );

  // ── POST .../voice/:callId/turn ──────────────────────────────────────────
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/voice/{callId}/turn',
      tags: ['sessions'],
      summary: 'Process one voice turn (HUMAIN Fast STT -> Kortix session agent -> HUMAIN Nebula TTS WAV)',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string(), callId: z.string() }),
      },
      responses: {
        200: json(VoiceTurnResponseSchema, 'Completed voice turn'),
        ...errors(400, 402, 403, 404, 413, 429, 503),
      },
    }),
    async (c: any) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      const callId = c.req.param('callId');
      if (!isUuid(sessionId) || !isUuid(callId)) {
        return c.json({ error: 'Invalid session or call id' }, 400);
      }

      const loaded = await loadProjectForUser(c, projectId, 'session');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_SESSION_START);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_START,
      );

      const call = getActiveVoiceCall(callId);
      if (!call || call.sessionId !== sessionId || call.projectId !== projectId || call.userId !== String(loaded.userId)) {
        return c.json({ error: 'Voice call not found or already ended', code: 'VOICE_CALL_NOT_FOUND' }, 404);
      }
      if (!isHumainVoiceConfigured()) {
        return c.json({ error: 'Live voice service is not configured on this server.', code: 'HUMAIN_VOICE_UNCONFIGURED' }, 503);
      }

      touchVoiceCall(callId);

      let userTranscript = '';
      let turnId: string = randomUUID();
      let language: VoiceLanguage = call.language;
      let voiceId = call.voiceId;
      let requestedEmotion: unknown;

      const contentType = (c.req.header('content-type') || '').toLowerCase();
      if (contentType.includes('multipart/form-data')) {
        const form = await c.req.formData();
        const audioPart = form.get('audio');
        const langField = form.get('language');
        const voiceField = form.get('voice_id');
        const emotionField = form.get('emotion');
        const turnField = form.get('turn_id');
        if (typeof langField === 'string') language = parseLanguage(langField);
        if (typeof voiceField === 'string' && voiceField.trim()) voiceId = voiceField.trim();
        if (typeof emotionField === 'string') requestedEmotion = emotionField;
        if (typeof turnField === 'string' && turnField.trim().length > 0 && turnField.trim().length <= 64) {
          turnId = turnField.trim();
        }
        if (!(audioPart instanceof File) || audioPart.size === 0) {
          return c.json({ error: 'Non-empty audio file is required', code: 'AUDIO_REQUIRED' }, 400);
        }
        if (audioPart.size > VOICE_MAX_TURN_AUDIO_BYTES) {
          return c.json({ error: 'Audio clip exceeds 8 MiB limit', code: 'PAYLOAD_TOO_LARGE' }, 413);
        }
        const bytes = new Uint8Array(await audioPart.arrayBuffer());
        try {
          userTranscript = await transcribeAudioClipHttp({
            audio: bytes,
            filename: audioPart.name || 'turn.m4a',
            mimeType: audioPart.type || 'audio/mp4',
            language,
            signal: c.req.raw.signal,
          });
        } catch (err) {
          if (err instanceof HumainVoiceError) {
            return c.json(
              {
                error: err.message,
                code: err.code,
                retryable: err.retryable,
                ...(err.retryAfterSeconds ? { retry_after_seconds: err.retryAfterSeconds } : {}),
              },
              err.httpStatus as 400 | 402 | 413 | 429 | 503,
            );
          }
          return c.json({ error: 'Speech transcription failed.', code: 'STT_FAILED' }, 502);
        }
      } else {
        const body = await readJsonObject(c);
        if (typeof body.language === 'string') language = parseLanguage(body.language);
        if (typeof body.voice_id === 'string' && body.voice_id.trim()) voiceId = body.voice_id.trim();
        if (typeof body.emotion === 'string') requestedEmotion = body.emotion;
        if (typeof body.turn_id === 'string' && body.turn_id.trim().length > 0 && body.turn_id.trim().length <= 64) {
          turnId = body.turn_id.trim();
        }
        userTranscript = typeof body.text === 'string' ? body.text.trim() : '';
      }

      call.language = language;
      if (voiceId) call.voiceId = voiceId;
      const activeVoice = call.voices.find((v) => v.id === call.voiceId) ?? null;
      const normalizedEmotion = normalizeVoiceEmotion(requestedEmotion, activeVoice);
      if (normalizedEmotion) call.emotion = normalizedEmotion;

      if (!userTranscript) {
        return c.json({
          turn_id: turnId,
          status: 'no_speech' as const,
          user_transcript: '',
          assistant_text: '',
          spoken_text: '',
          awaiting_approval: false,
          audio_wav_base64: null,
          sample_rate: HUMAIN_TTS_SAMPLE_RATE,
          duration_ms: 0,
        });
      }

      let turnResult;
      try {
        turnResult = await runSessionVoiceTurn({
          call,
          turnId,
          userText: userTranscript,
          signal: c.req.raw.signal,
        });
      } catch (err) {
        const e = err as Error & { status?: number; code?: string };
        const status = e.status === 402 ? 402 : 502;
        return c.json({ error: e.message || 'Agent turn failed.', code: e.code ?? 'SESSION_TURN_FAILED' }, status);
      }

      const spokenText = sanitizeTextForSpeech(
        turnResult.assistantText ||
          (turnResult.awaitingApproval ? turnResult.approvalMessage || 'Please check the chat to approve this step.' : ''),
      );

      let audioWavBase64: string | null = null;
      let durationMs = 0;
      if (spokenText) {
        try {
          const synth = await synthesizeHumainSpeechWav({
            text: spokenText,
            voiceId: call.voiceId,
            emotion: call.emotion,
            signal: c.req.raw.signal,
          });
          if (synth.pcmBytes > 0) {
            audioWavBase64 = Buffer.from(synth.wav).toString('base64');
            durationMs = synth.durationMs;
          }
        } catch (err) {
          if (err instanceof HumainVoiceError && (err.httpStatus === 402 || err.httpStatus === 429)) {
            return c.json(
              {
                error: err.message,
                code: err.code,
                retryable: err.retryable,
                ...(err.retryAfterSeconds ? { retry_after_seconds: err.retryAfterSeconds } : {}),
              },
              err.httpStatus as 402 | 429,
            );
          }
          logger.warn('[session-voice] TTS failed after assistant reply; returning transcript cleanly', {
            callId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return c.json({
        turn_id: turnId,
        status: turnResult.awaitingApproval ? ('permission_required' as const) : ('ok' as const),
        user_transcript: userTranscript,
        assistant_text: turnResult.assistantText,
        spoken_text: spokenText,
        awaiting_approval: turnResult.awaitingApproval,
        ...(turnResult.approvalMessage ? { approval_message: turnResult.approvalMessage } : {}),
        audio_wav_base64: audioWavBase64,
        sample_rate: HUMAIN_TTS_SAMPLE_RATE,
        duration_ms: durationMs,
      });
    },
  );

  // ── POST .../voice/:callId/end ───────────────────────────────────────────
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/voice/{callId}/end',
      tags: ['sessions'],
      summary: 'End an active live voice call and release server/provider resources',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string(), callId: z.string() }),
      },
      responses: {
        200: json(z.object({ ended: z.boolean() }), 'Voice call ended'),
        ...errors(400, 403, 404),
      },
    }),
    async (c: any) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      const callId = c.req.param('callId');
      if (!isUuid(sessionId) || !isUuid(callId)) {
        return c.json({ error: 'Invalid session or call id' }, 400);
      }

      const loaded = await loadProjectForUser(c, projectId, 'session');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const call = getActiveVoiceCall(callId);
      if (!call) {
        return c.json({ ended: false });
      }
      if (call.sessionId !== sessionId || call.projectId !== projectId || call.userId !== String(loaded.userId)) {
        return c.json({ error: 'Not found' }, 404);
      }
      const ended = endVoiceCall(callId, 'user_ended');
      return c.json({ ended });
    },
  );
}
