/**
 * Server-side Live Voice call registry, concurrency lock, WS ticket issuer,
 * rate limiter, and real Kortix session prompt/stream bridge.
 *
 * Every spoken turn runs directly on the user's actual Kortix session through
 * `enqueueReleasingHold` + `enqueueContinueSessionCommand` + `drainSessionLifecycleQueue`
 * with full user identity, agent authorization, and billing admission — never
 * a disconnected standalone voice agent.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { checkBillingAdmission } from '../../billing/services/billing-gate';
import { logger } from '../../lib/logger';
import type { loadVisibleSession } from '../lib/access';
import { openSessionEventStream } from '../lib/session-event-stream';
import {
  drainSessionLifecycleQueue,
  enqueueContinueSessionCommand,
  enqueueReleasingHold,
  inboxSendState,
} from '../session-lifecycle';
import { mintWireMessageId } from '../wire-message-id';
import type { HumainVoiceProfile, VoiceEmotion, VoiceLanguage } from './humain-voice-client';

export const VOICE_MAX_CALL_DURATION_MS = 30 * 60_000; // 30 minutes
export const VOICE_IDLE_TIMEOUT_MS = 3 * 60_000; // 3 minutes without speech/activity
export const VOICE_WS_TICKET_TTL_MS = 60_000; // 60 s single-use ticket
export const VOICE_TURN_TIMEOUT_MS = 90_000; // 90 s bounded deadline per agent turn
export const VOICE_MAX_TURN_AUDIO_BYTES = 8 * 1024 * 1024; // 8 MiB per HTTP clip
export const VOICE_START_RATE_LIMIT_PER_MIN = 12;

export interface ActiveVoiceCall {
  callId: string;
  projectId: string;
  sessionId: string;
  accountId: string;
  userId: string;
  agentName: string | null;
  language: VoiceLanguage;
  voiceId?: string;
  emotion: VoiceEmotion;
  voices: HumainVoiceProfile[];
  loaded: Parameters<typeof loadVisibleSession>[0];
  createdAt: number;
  lastActivityAt: number;
  maxExpiresAt: number;
  ticketHash: Buffer | null;
  ticketExpiresAt: number;
  ticketConsumed: boolean;
  closed: boolean;
  onForceClose?: (reason: string) => void;
  idleTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
}

// ─── State & Rate Limiter ────────────────────────────────────────────────────

const callsById = new Map<string, ActiveVoiceCall>();
const callByUserId = new Map<string, string>();
const callBySessionId = new Map<string, string>();
const startRateBuckets = new Map<string, { count: number; windowStart: number }>();

function hashTicket(ticket: string): Buffer {
  return createHash('sha256').update(ticket, 'utf8').digest();
}

export function checkVoiceStartRateLimit(userId: string, now = Date.now()): { allowed: boolean; retryAfterSeconds?: number } {
  const bucket = startRateBuckets.get(userId);
  if (!bucket || now - bucket.windowStart >= 60_000) {
    startRateBuckets.set(userId, { count: 1, windowStart: now });
    return { allowed: true };
  }
  if (bucket.count >= VOICE_START_RATE_LIMIT_PER_MIN) {
    const remainingMs = Math.max(1_000, 60_000 - (now - bucket.windowStart));
    return { allowed: false, retryAfterSeconds: Math.ceil(remainingMs / 1000) };
  }
  bucket.count += 1;
  return { allowed: true };
}

export function resetVoiceBridgeStateForTests(): void {
  for (const call of [...callsById.values()]) {
    endVoiceCall(call.callId, 'test_reset');
  }
  callsById.clear();
  callByUserId.clear();
  callBySessionId.clear();
  startRateBuckets.clear();
}

export interface CreateVoiceCallResult {
  call: ActiveVoiceCall;
  ticket: string;
  ticketExpiresAt: number;
}

export function createVoiceCall(params: {
  projectId: string;
  sessionId: string;
  accountId: string;
  userId: string;
  agentName: string | null;
  language: VoiceLanguage;
  voiceId?: string;
  emotion?: VoiceEmotion;
  voices: HumainVoiceProfile[];
  loaded: Parameters<typeof loadVisibleSession>[0];
  replaceExisting?: boolean;
}): { ok: true; value: CreateVoiceCallResult } | { ok: false; code: 'VOICE_CALL_ALREADY_ACTIVE'; activeCallId: string } {
  const existingUserCallId = callByUserId.get(params.userId);
  const existingSessionCallId = callBySessionId.get(params.sessionId);
  const conflictingId = existingUserCallId ?? existingSessionCallId;

  if (conflictingId) {
    const existing = callsById.get(conflictingId);
    if (existing && !existing.closed) {
      if (params.replaceExisting && existing.userId === params.userId) {
        endVoiceCall(existing.callId, 'replaced_by_new_call');
      } else {
        return { ok: false, code: 'VOICE_CALL_ALREADY_ACTIVE', activeCallId: existing.callId };
      }
    }
  }

  const now = Date.now();
  const callId = randomUUID();
  const ticket = randomBytes(32).toString('base64url');
  const ticketExpiresAt = now + VOICE_WS_TICKET_TTL_MS;

  const call: ActiveVoiceCall = {
    callId,
    projectId: params.projectId,
    sessionId: params.sessionId,
    accountId: params.accountId,
    userId: params.userId,
    agentName: params.agentName,
    language: params.language,
    voiceId: params.voiceId,
    emotion: params.emotion ?? 'neutral',
    voices: params.voices,
    loaded: params.loaded,
    createdAt: now,
    lastActivityAt: now,
    maxExpiresAt: now + VOICE_MAX_CALL_DURATION_MS,
    ticketHash: hashTicket(ticket),
    ticketExpiresAt,
    ticketConsumed: false,
    closed: false,
  };

  callsById.set(callId, call);
  callByUserId.set(params.userId, callId);
  callBySessionId.set(params.sessionId, callId);

  armCallTimers(call);

  return { ok: true, value: { call, ticket, ticketExpiresAt } };
}

function armCallTimers(call: ActiveVoiceCall): void {
  if (call.idleTimer) clearTimeout(call.idleTimer);
  if (call.maxTimer) clearTimeout(call.maxTimer);

  call.idleTimer = setTimeout(() => {
    endVoiceCall(call.callId, 'idle_timeout');
  }, VOICE_IDLE_TIMEOUT_MS);

  const remainingMax = Math.max(1_000, call.maxExpiresAt - Date.now());
  call.maxTimer = setTimeout(() => {
    endVoiceCall(call.callId, 'max_duration_reached');
  }, remainingMax);
}

export function touchVoiceCall(callId: string): void {
  const call = callsById.get(callId);
  if (!call || call.closed) return;
  call.lastActivityAt = Date.now();
  if (call.idleTimer) clearTimeout(call.idleTimer);
  call.idleTimer = setTimeout(() => {
    endVoiceCall(call.callId, 'idle_timeout');
  }, VOICE_IDLE_TIMEOUT_MS);
}

export function getActiveVoiceCall(callId: string): ActiveVoiceCall | null {
  const call = callsById.get(callId);
  if (!call || call.closed) return null;
  return call;
}

/**
 * Validates and consumes the single-use WS ticket in constant time.
 * Never allows a ticket to be replayed or used after expiry.
 */
export function consumeVoiceWsTicket(callId: string, ticket: string): ActiveVoiceCall | null {
  const call = callsById.get(callId);
  if (!call || call.closed || call.ticketConsumed || !call.ticketHash) return null;
  if (Date.now() > call.ticketExpiresAt) return null;
  if (!ticket || ticket.length > 256) return null;

  const candidate = hashTicket(ticket);
  if (candidate.length !== call.ticketHash.length || !timingSafeEqual(candidate, call.ticketHash)) {
    return null;
  }

  call.ticketConsumed = true;
  call.ticketHash = null;
  touchVoiceCall(callId);
  return call;
}

export function endVoiceCall(callId: string, reason = 'ended'): boolean {
  const call = callsById.get(callId);
  if (!call) return false;
  if (call.closed) return false;
  call.closed = true;
  call.ticketHash = null;
  if (call.idleTimer) {
    clearTimeout(call.idleTimer);
    call.idleTimer = undefined;
  }
  if (call.maxTimer) {
    clearTimeout(call.maxTimer);
    call.maxTimer = undefined;
  }
  callsById.delete(callId);
  if (callByUserId.get(call.userId) === callId) {
    callByUserId.delete(call.userId);
  }
  if (callBySessionId.get(call.sessionId) === callId) {
    callBySessionId.delete(call.sessionId);
  }
  try {
    call.onForceClose?.(reason);
  } catch {
    // Teardown errors must not leak locks.
  }
  return true;
}

// ─── Real Kortix Session Execution Bridge ────────────────────────────────────

export interface RunVoiceSessionTurnParams {
  call: ActiveVoiceCall;
  turnId: string;
  userText: string;
  signal?: AbortSignal;
  onAssistantDelta?: (fullText: string, delta: string) => void;
  onAssistantSentence?: (sentence: string) => void;
  onPermissionRequired?: (message: string) => void;
}

export interface RunVoiceSessionTurnResult {
  turnId: string;
  assistantText: string;
  awaitingApproval: boolean;
  approvalMessage?: string;
}

/**
 * Extracts finalized/streaming prose text from a v2 `log.message` blocks array
 * (explicitly excluding `reasoning` and `tool_call` blocks so internal thought
 * traces or raw tool JSON are never spoken out loud).
 */
export function extractAssistantTextFromBlocks(blocks: unknown): { text: string; textBlockIds: Set<string> } {
  const textBlockIds = new Set<string>();
  if (!Array.isArray(blocks)) return { text: '', textBlockIds };
  const parts: string[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    if (block.type !== 'text') continue;
    if (typeof block.id === 'string' && block.id) textBlockIds.add(block.id);
    if (typeof block.text === 'string' && block.text) parts.push(block.text);
  }
  return { text: parts.join('\n').trim(), textBlockIds };
}

/**
 * Submits a finalized spoken user message to the real Kortix session prompt
 * inbox and streams the real agent's assistant reply from the v2 session event
 * stream. Persists cleanly in `kortix.session_log_messages` with zero duplicate
 * messages via `idempotencyKey = voice:${callId}:${turnId}`.
 */
export async function runSessionVoiceTurn(
  params: RunVoiceSessionTurnParams,
): Promise<RunVoiceSessionTurnResult> {
  const { call, turnId, userText } = params;
  touchVoiceCall(call.callId);

  const billing = await checkBillingAdmission(call.accountId);
  if (!billing.ok) {
    const err = new Error(billing.message) as Error & { status?: number; code?: string };
    err.status = 402;
    err.code = billing.reason || 'CREDITS_EXHAUSTED';
    throw err;
  }

  const nowMs = Date.now();
  const clientMessageId = `voice_${call.callId.slice(0, 8)}_${turnId}`;
  const wireMessageId = mintWireMessageId({ nowMs }).id;
  const idempotencyKey = `voice:${call.callId}:${turnId}`;

  // Attach to the live v2 session event stream BEFORE enqueuing the prompt so
  // fast assistant deltas cannot race ahead of our subscription.
  const eventStream = openSessionEventStream({
    sessionId: call.sessionId,
    projectId: call.projectId,
    userId: call.userId,
    loaded: call.loaded,
    callerSessionId: null,
    cursor: { epoch: null, seq: null, cepoch: null, cseq: null },
    controlOnly: false,
    sessionLog: true,
    ladderActor: null,
    stopViewer: { canManageLifecycle: true, callerUserId: call.userId },
    presenceRenewal: null,
  });

  const reader = eventStream.getReader();
  const decoder = new TextDecoder();

  let sendStateHeld = false;
  try {
    const state = await inboxSendState(call.sessionId);
    sendStateHeld = state.held;
  } catch {
    sendStateHeld = false;
  }

  await enqueueReleasingHold(
    call.sessionId,
    (hold) =>
      enqueueContinueSessionCommand({
        source: 'ui',
        projectId: call.projectId,
        accountId: call.accountId,
        sessionId: call.sessionId,
        actorUserId: call.userId,
        bindTurnIdentity: true,
        text: userText,
        idempotencyKey,
        clientMessageId,
        wireMessageId,
        placement: 'transcript',
        delivery: 'steer',
        remintOnDelivery: true,
        clientSentAtMs: nowMs,
        parts: [{ type: 'text', text: userText }],
        overrides: {
          agent: call.agentName,
          model: null,
          variant: null,
          directory: null,
        },
        authorSessionId: null,
        ...hold,
      }),
    undefined,
    Promise.resolve(sendStateHeld),
  );

  void drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch((err) => {
    logger.warn('[voice-bridge] drainSessionLifecycleQueue warning', {
      sessionId: call.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  });

  // Track assistant output for this turn only.
  let sseBuffer = '';
  let activeAssistantMsgId: string | null = null;
  let activeTextBlocks = new Map<string, string>();
  let allowedTextBlockIds = new Set<string>();
  let spokenLength = 0;
  let lastFullText = '';
  let awaitingApproval = false;
  let approvalMessage: string | undefined;
  let sawAssistantActivity = false;
  let finished = false;

  const deadlineTimer = setTimeout(() => {
    finished = true;
    void reader.cancel('turn_timeout').catch(() => {});
  }, VOICE_TURN_TIMEOUT_MS);

  const onAbort = () => {
    finished = true;
    void reader.cancel('aborted').catch(() => {});
  };
  params.signal?.addEventListener('abort', onAbort, { once: true });

  const emitProgress = (fullText: string, deltaText: string) => {
    if (!fullText) return;
    lastFullText = fullText;
    params.onAssistantDelta?.(fullText, deltaText);
    // Stream completed sentences incrementally to TTS while agent is still talking.
    const unspoken = fullText.slice(spokenLength);
    const boundary = unspoken.search(/[.!?؟\n](?:\s|$)/);
    if (boundary !== -1) {
      const sentence = unspoken.slice(0, boundary + 1).trim();
      spokenLength += boundary + 1;
      if (sentence) params.onAssistantSentence?.(sentence);
    }
  };

  const handleFrame = (eventName: string, dataRaw: string) => {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataRaw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (eventName === 'question.asked' || eventName === 'permission.asked') {
      awaitingApproval = true;
      const prompt =
        typeof payload.question === 'string'
          ? payload.question
          : typeof payload.title === 'string'
            ? payload.title
            : typeof payload.permission === 'string'
              ? `Permission needed: ${payload.permission}`
              : 'Your confirmation is needed in the chat.';
      approvalMessage = prompt;
      params.onPermissionRequired?.(prompt);
      finished = true;
      return;
    }

    if (eventName === 'log.message') {
      const msg = (payload.message && typeof payload.message === 'object'
        ? payload.message
        : null) as Record<string, unknown> | null;
      if (!msg || msg.role !== 'assistant') return;
      const msgId = typeof msg.id === 'string' ? msg.id : '';
      const createdAt = typeof msg.created_at === 'number' ? msg.created_at : nowMs;
      // Ignore historical messages from before this voice turn was submitted.
      if (createdAt < nowMs - 2_000 && !activeAssistantMsgId) return;

      activeAssistantMsgId = msgId || activeAssistantMsgId;
      sawAssistantActivity = true;
      const { text, textBlockIds } = extractAssistantTextFromBlocks(msg.blocks);
      allowedTextBlockIds = textBlockIds;
      if (Array.isArray(msg.blocks)) {
        const nextMap = new Map<string, string>();
        for (const raw of msg.blocks) {
          if (!raw || typeof raw !== 'object') continue;
          const b = raw as Record<string, unknown>;
          if (b.type === 'text' && typeof b.id === 'string') {
            nextMap.set(b.id, typeof b.text === 'string' ? b.text : '');
          }
        }
        activeTextBlocks = nextMap;
      }
      if (text && text !== lastFullText) {
        const delta = text.startsWith(lastFullText) ? text.slice(lastFullText.length) : text;
        emitProgress(text, delta);
      }

      const status = typeof msg.status === 'string' ? msg.status : '';
      if (status === 'completed' || status === 'error' || status === 'aborted') {
        finished = true;
      }
      return;
    }

    if (eventName === 'log.block.delta') {
      const msgId = typeof payload.message_id === 'string' ? payload.message_id : '';
      const blockId = typeof payload.block_id === 'string' ? payload.block_id : '';
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      if (!blockId || !delta) return;
      if (activeAssistantMsgId && msgId && msgId !== activeAssistantMsgId) return;
      if (allowedTextBlockIds.size > 0 && !allowedTextBlockIds.has(blockId)) return;
      sawAssistantActivity = true;
      const prev = activeTextBlocks.get(blockId) ?? '';
      activeTextBlocks.set(blockId, prev + delta);
      const combined = [...activeTextBlocks.values()].join('\n').trim();
      emitProgress(combined, delta);
      return;
    }

    if (eventName === 'log.status') {
      const st = typeof payload.status === 'string' ? payload.status : '';
      if (st === 'idle' && sawAssistantActivity) {
        finished = true;
      }
      return;
    }

    if (eventName === 'kortix.control.turn') {
      const working = payload.state === 'working' || payload.working === true;
      if (!working && sawAssistantActivity && lastFullText.trim().length > 0) {
        finished = true;
      }
    }
  };

  try {
    while (!finished && !params.signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      sseBuffer += decoder.decode(value, { stream: true });

      let sepIdx: number;
      while ((sepIdx = sseBuffer.indexOf('\n\n')) !== -1) {
        const rawBlock = sseBuffer.slice(0, sepIdx);
        sseBuffer = sseBuffer.slice(sepIdx + 2);
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of rawBlock.split('\n')) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          handleFrame(eventName, dataLines.join('\n'));
          if (finished) break;
        }
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
    params.signal?.removeEventListener('abort', onAbort);
    try {
      await reader.cancel('voice_turn_done');
    } catch {
      // Ignore already-cancelled stream.
    }
  }

  // Flush any trailing unspoken sentence fragment.
  const trailing = lastFullText.slice(spokenLength).trim();
  if (trailing && !params.signal?.aborted) {
    params.onAssistantSentence?.(trailing);
  }

  touchVoiceCall(call.callId);
  return {
    turnId,
    assistantText: lastFullText.trim(),
    awaitingApproval,
    approvalMessage,
  };
}
