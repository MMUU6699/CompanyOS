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
import { sessionLogMessages } from '@kortix/db';
import { and, asc, eq, gt, isNull, max } from 'drizzle-orm';
import { checkBillingAdmission } from '../../billing/services/billing-gate';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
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
export const VOICE_TURN_TIMEOUT_MS = 45_000; // 45 s inactivity deadline per agent turn
export const VOICE_TURN_MAX_DURATION_MS = 120_000; // 120 s absolute hard cap (covers multi-step web search tools)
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

export interface VoiceToolActivity {
  active: boolean;
  toolName: string | null;
  status: 'running' | 'completed' | 'error';
}

export interface RunVoiceSessionTurnParams {
  call: ActiveVoiceCall;
  turnId: string;
  userText: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxDurationMs?: number;
  onAssistantDelta?: (fullText: string, delta: string) => void;
  onAssistantSentence?: (sentence: string) => void;
  onToolActivity?: (activity: VoiceToolActivity) => void;
  onPermissionRequired?: (message: string) => void;
}

export interface RunVoiceSessionTurnResult {
  turnId: string;
  assistantText: string;
  awaitingApproval: boolean;
  approvalMessage?: string;
  source?: 'sse' | 'journal_fallback';
  firstDeltaMs?: number | null;
  firstTtsEnqueueMs?: number | null;
  toolCallsSeen?: number;
}

export class VoiceTurnError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: string, message: string, status = 502, retryable = true) {
    super(message);
    this.name = 'VoiceTurnError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

/**
 * Unwraps the `{ channel, type, seq, epoch, payload }` / `{ properties }` SSE
 * envelope written by `openSessionEventStream` so callers inspect the actual
 * event body regardless of whether a frame came from the runtime or control bus.
 */
export function unwrapSessionStreamEnvelope(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)) {
    return raw.payload as Record<string, unknown>;
  }
  if (raw.properties && typeof raw.properties === 'object' && !Array.isArray(raw.properties)) {
    return raw.properties as Record<string, unknown>;
  }
  return raw;
}

function parseTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * Extracts the next speakable chunk from streaming `unspoken` text.
 *
 * For the first chunk (`isFirstChunk === true`), emits aggressively at the
 * earliest natural clause boundary (Arabic/English comma, semicolon, colon,
 * dash) once >= 10 chars and >= 2 words are present, or on a clean word
 * boundary at 48–64 chars when no punctuation has arrived yet. Subsequent
 * chunks prefer full sentence boundaries for natural prosody.
 */
export function extractNextSpeechChunk(
  unspoken: string,
  isFirstChunk: boolean,
): { chunk: string; consumed: number } | null {
  if (!unspoken) return null;

  const strongRe = /[.!?؟\n](?:\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = strongRe.exec(unspoken)) !== null) {
    const end = m.index + 1;
    const candidate = unspoken.slice(0, end).trim();
    if (/[\p{L}]/u.test(candidate) && candidate.length >= 2) {
      return { chunk: candidate, consumed: end };
    }
  }

  if (isFirstChunk) {
    const clauseRe = /[،,؛;:—–](?:\s|$)/g;
    while ((m = clauseRe.exec(unspoken)) !== null) {
      const end = m.index + 1;
      const candidate = unspoken.slice(0, end).trim();
      const words = candidate.split(/\s+/).filter(Boolean);
      if (candidate.length >= 10 && words.length >= 2 && /[\p{L}]/u.test(candidate)) {
        return { chunk: candidate, consumed: end };
      }
    }
    if (unspoken.length >= 48) {
      const slice = unspoken.slice(0, Math.min(unspoken.length, 64));
      const lastSpace = slice.lastIndexOf(' ');
      if (lastSpace >= 28) {
        const candidate = slice.slice(0, lastSpace).trim();
        if (/[\p{L}]/u.test(candidate)) {
          return { chunk: candidate, consumed: lastSpace + 1 };
        }
      }
    }
    return null;
  }

  if (unspoken.length >= 90) {
    const clauseRe = /[،,؛;:—–](?:\s|$)/g;
    while ((m = clauseRe.exec(unspoken)) !== null) {
      const end = m.index + 1;
      if (end >= 45) {
        const candidate = unspoken.slice(0, end).trim();
        if (/[\p{L}]/u.test(candidate)) {
          return { chunk: candidate, consumed: end };
        }
      }
    }
  }

  if (unspoken.length >= 160) {
    const slice = unspoken.slice(0, 160);
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace >= 80) {
      const candidate = slice.slice(0, lastSpace).trim();
      if (/[\p{L}]/u.test(candidate)) {
        return { chunk: candidate, consumed: lastSpace + 1 };
      }
    }
  }

  return null;
}

/**
 * Extracts active/completed tool activity from a `log.message` blocks array
 * so live voice clients can show accurate working state (e.g. searching the
 * web) without ever hiding or remounting the visualizer.
 */
export function extractToolActivityFromBlocks(blocks: unknown): VoiceToolActivity | null {
  if (!Array.isArray(blocks)) return null;
  let lastToolName: string | null = null;
  let anyRunning = false;
  let anyError = false;
  let sawAnyTool = false;

  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue;
    const b = raw as Record<string, unknown>;
    const type = typeof b.type === 'string' ? b.type : '';
    if (type !== 'tool_call' && type !== 'tool' && type !== 'tool-invocation' && type !== 'tool_use') {
      continue;
    }
    sawAnyTool = true;
    const name =
      (typeof b.name === 'string' && b.name.trim()) ||
      (typeof b.tool === 'string' && b.tool.trim()) ||
      (typeof b.tool_name === 'string' && b.tool_name.trim()) ||
      null;
    if (name) lastToolName = name;
    const rawStatus = (
      typeof b.status === 'string' ? b.status : typeof b.state === 'string' ? b.state : ''
    ).toLowerCase();
    if (
      !rawStatus ||
      rawStatus === 'pending' ||
      rawStatus === 'running' ||
      rawStatus === 'in_progress' ||
      rawStatus === 'calling' ||
      rawStatus === 'started'
    ) {
      anyRunning = true;
    } else if (rawStatus === 'error' || rawStatus === 'failed') {
      anyError = true;
    }
  }

  if (!sawAnyTool) return null;
  if (anyRunning) return { active: true, toolName: lastToolName, status: 'running' };
  if (anyError) return { active: false, toolName: lastToolName, status: 'error' };
  return { active: false, toolName: lastToolName, status: 'completed' };
}

/**
 * Extracts finalized/streaming prose text from a v2 `log.message` blocks array
 * (explicitly excluding `reasoning`, `tool_call`, and `synthetic` blocks so
 * internal thought traces, harness reminders, or raw tool JSON are never spoken).
 */
export function extractAssistantTextFromBlocks(blocks: unknown): {
  text: string;
  textBlockIds: Set<string>;
  excludedBlockIds: Set<string>;
} {
  const textBlockIds = new Set<string>();
  const excludedBlockIds = new Set<string>();
  if (!Array.isArray(blocks)) return { text: '', textBlockIds, excludedBlockIds };
  const parts: string[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    const id = typeof block.id === 'string' ? block.id : '';
    if (block.type !== 'text' || block.synthetic === true) {
      if (id) excludedBlockIds.add(id);
      continue;
    }
    if (id) textBlockIds.add(id);
    if (typeof block.text === 'string' && block.text) parts.push(block.text);
  }
  return { text: parts.join('\n').trim(), textBlockIds, excludedBlockIds };
}

async function readSessionMaxSeq(sessionId: string): Promise<number | null> {
  try {
    const [row] = await db
      .select({ maxSeq: max(sessionLogMessages.seq) })
      .from(sessionLogMessages)
      .where(and(eq(sessionLogMessages.sessionId, sessionId), isNull(sessionLogMessages.deletedAt)));
    return typeof row?.maxSeq === 'number' ? row.maxSeq : 0;
  } catch {
    return null;
  }
}

async function readAssistantTurnTextFromJournal(
  sessionId: string,
  preTurnMaxSeq: number | null,
  turnStartedAtMs: number,
): Promise<string> {
  try {
    const conditions = [
      eq(sessionLogMessages.sessionId, sessionId),
      eq(sessionLogMessages.role, 'assistant'),
      eq(sessionLogMessages.kind, 'turn'),
      isNull(sessionLogMessages.deletedAt),
    ];
    if (preTurnMaxSeq !== null) {
      conditions.push(gt(sessionLogMessages.seq, preTurnMaxSeq));
    }
    const rows = await db
      .select({
        seq: sessionLogMessages.seq,
        createdAt: sessionLogMessages.createdAt,
        record: sessionLogMessages.record,
      })
      .from(sessionLogMessages)
      .where(and(...conditions))
      .orderBy(asc(sessionLogMessages.seq));

    const parts: string[] = [];
    for (const row of rows) {
      if (preTurnMaxSeq === null && row.createdAt instanceof Date) {
        if (row.createdAt.getTime() < turnStartedAtMs - 5_000) continue;
      }
      const record = (row.record ?? {}) as Record<string, unknown>;
      const { text } = extractAssistantTextFromBlocks(record.blocks);
      if (text) parts.push(text);
    }
    return parts.join('\n').trim();
  } catch {
    return '';
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ConsumeSessionVoiceStreamParams {
  stream: ReadableStream<Uint8Array>;
  turnId: string;
  nowMs: number;
  wireMessageId: string;
  preTurnMaxSeq?: number | null;
  timeoutMs?: number;
  maxDurationMs?: number;
  signal?: AbortSignal;
  onAssistantDelta?: (fullText: string, delta: string) => void;
  onAssistantSentence?: (sentence: string) => void;
  onToolActivity?: (activity: VoiceToolActivity) => void;
  onPermissionRequired?: (message: string) => void;
  readJournalFallback?: () => Promise<string>;
}

/**
 * Consumes a v2 `openSessionEventStream` SSE stream for a single live voice
 * turn, unwrapping `runtime`/`control` envelopes, accumulating multi-step
 * assistant text blocks, tracking tool activity, enforcing bounded inactivity
 * + hard-cap timeouts, and falling back to persisted journal rows when a turn
 * settles before streaming deltas arrive.
 */
export async function consumeSessionVoiceStream(
  params: ConsumeSessionVoiceStreamParams,
): Promise<RunVoiceSessionTurnResult> {
  const reader = params.stream.getReader();
  const decoder = new TextDecoder();
  const inactivityTimeoutMs = params.timeoutMs ?? VOICE_TURN_TIMEOUT_MS;
  const maxDurationMs = params.maxDurationMs ?? Math.max(inactivityTimeoutMs * 2, VOICE_TURN_MAX_DURATION_MS);
  const preTurnMaxSeq = params.preTurnMaxSeq ?? null;
  const streamStartMs = Date.now();

  let sseBuffer = '';
  let liveAfterSeq: number | null = null;
  const messageOrder: string[] = [];
  const messageBlockMaps = new Map<string, Map<string, string>>();
  const messageAllowedBlocks = new Map<string, Set<string>>();
  const messageExcludedBlocks = new Map<string, Set<string>>();
  let activeAssistantMsgId: string | null = null;
  let spokenLength = 0;
  let emittedChunkCount = 0;
  let lastFullText = '';
  let firstDeltaMs: number | null = null;
  let firstTtsEnqueueMs: number | null = null;
  let awaitingApproval = false;
  let approvalMessage: string | undefined;
  let assistantError: string | null = null;
  let sawAssistantActivity = false;
  let sawTurnWorking = false;
  let toolInFlight = false;
  let toolCallsSeen = 0;
  let lastToolActivityKey = '';
  let turnSettled = false;
  let timedOut = false;
  let finished = false;

  const triggerTimeout = () => {
    timedOut = true;
    finished = true;
    void reader.cancel('turn_timeout').catch(() => {});
  };

  let inactivityTimer = setTimeout(triggerTimeout, inactivityTimeoutMs);
  const hardCapTimer = setTimeout(triggerTimeout, maxDurationMs);

  const touchActivity = () => {
    if (finished || timedOut) return;
    clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(triggerTimeout, inactivityTimeoutMs);
  };

  const emitToolActivity = (activity: VoiceToolActivity) => {
    const key = `${activity.active ? 1 : 0}:${activity.toolName ?? ''}:${activity.status}`;
    if (key === lastToolActivityKey) return;
    lastToolActivityKey = key;
    if (activity.active) toolCallsSeen += 1;
    params.onToolActivity?.(activity);
  };

  const onAbort = () => {
    finished = true;
    void reader.cancel('aborted').catch(() => {});
  };
  params.signal?.addEventListener('abort', onAbort, { once: true });

  const computeCombinedText = (): string => {
    const parts: string[] = [];
    for (const id of messageOrder) {
      const blocks = messageBlockMaps.get(id);
      if (!blocks) continue;
      const msgText = [...blocks.values()].join('\n').trim();
      if (msgText) parts.push(msgText);
    }
    return parts.join('\n').trim();
  };

  const emitProgress = (fullText: string, deltaText: string) => {
    if (!fullText) return;
    if (firstDeltaMs === null) {
      firstDeltaMs = Math.max(0, Date.now() - streamStartMs);
    }
    lastFullText = fullText;
    params.onAssistantDelta?.(fullText, deltaText);
    // Stream completed clauses/sentences incrementally to TTS while the agent talks.
    let progressed = true;
    while (progressed) {
      progressed = false;
      const unspoken = fullText.slice(spokenLength);
      const next = extractNextSpeechChunk(unspoken, emittedChunkCount === 0);
      if (next) {
        spokenLength += next.consumed;
        emittedChunkCount += 1;
        if (firstTtsEnqueueMs === null) {
          firstTtsEnqueueMs = Math.max(0, Date.now() - streamStartMs);
        }
        params.onAssistantSentence?.(next.chunk);
        progressed = true;
      }
    }
  };

  const ensureMessageBucket = (msgId: string): Map<string, string> => {
    let map = messageBlockMaps.get(msgId);
    if (!map) {
      map = new Map<string, string>();
      messageBlockMaps.set(msgId, map);
      messageOrder.push(msgId);
    }
    return map;
  };

  const handleFrame = (eventName: string, dataRaw: string) => {
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(dataRaw) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof envelope.type === 'string' && envelope.type ? envelope.type : eventName;
    const body = unwrapSessionStreamEnvelope(envelope);
    const frameSeq = typeof envelope.seq === 'number' ? envelope.seq : null;

    if (type === 'kortix.hello') {
      const headSeq =
        typeof envelope.head_seq === 'number'
          ? envelope.head_seq
          : typeof body.head_seq === 'number'
            ? body.head_seq
            : null;
      if (headSeq !== null) liveAfterSeq = headSeq;
      return;
    }

    const isHistoricalReplay =
      envelope.channel === 'runtime' &&
      frameSeq !== null &&
      liveAfterSeq !== null &&
      frameSeq <= liveAfterSeq;

    if (type === 'question.asked' || type === 'permission.asked') {
      if (isHistoricalReplay) return;
      touchActivity();
      toolInFlight = false;
      emitToolActivity({ active: false, toolName: null, status: 'completed' });
      awaitingApproval = true;
      const firstQuestion =
        Array.isArray(body.questions) &&
        body.questions[0] &&
        typeof body.questions[0] === 'object' &&
        typeof (body.questions[0] as Record<string, unknown>).question === 'string'
          ? String((body.questions[0] as Record<string, unknown>).question)
          : null;
      const prompt =
        (typeof body.question === 'string' && body.question) ||
        firstQuestion ||
        (typeof body.title === 'string' && body.title) ||
        (typeof body.permission === 'string' ? `Permission needed: ${body.permission}` : null) ||
        'Your confirmation is needed in the chat.';
      approvalMessage = prompt;
      params.onPermissionRequired?.(prompt);
      finished = true;
      return;
    }

    if (type === 'log.message') {
      if (isHistoricalReplay) return;
      const msg = (body.message && typeof body.message === 'object'
        ? body.message
        : null) as Record<string, unknown> | null;
      if (!msg || msg.role !== 'assistant') return;
      if (typeof msg.kind === 'string' && msg.kind !== 'turn') return;

      const msgId =
        (typeof msg.message_id === 'string' && msg.message_id) ||
        (typeof msg.id === 'string' && msg.id) ||
        `assistant_${params.turnId}`;
      const msgSeq = typeof msg.seq === 'number' ? msg.seq : null;
      const createdAtMs = parseTimestampMs(msg.created_at, params.nowMs);
      const isTracked = messageBlockMaps.has(msgId);
      const matchesWireReply = msg.reply_to === params.wireMessageId;

      // Ignore historical messages from before this voice turn was submitted.
      if (!isTracked && !matchesWireReply) {
        if (preTurnMaxSeq !== null && msgSeq !== null && msgSeq <= preTurnMaxSeq) return;
        if (createdAtMs < params.nowMs - 5_000 && !sawTurnWorking) return;
      }

      touchActivity();
      activeAssistantMsgId = msgId;
      sawAssistantActivity = true;

      const toolActivity = extractToolActivityFromBlocks(msg.blocks);
      const status = typeof msg.status === 'string' ? msg.status : '';
      const finishReason = typeof msg.finish === 'string' ? msg.finish : null;

      if (toolActivity) {
        if (toolActivity.active || finishReason === 'tool_calls') {
          toolInFlight = true;
          emitToolActivity({ active: true, toolName: toolActivity.toolName, status: 'running' });
        } else {
          toolInFlight = false;
          emitToolActivity(toolActivity);
        }
      } else if (toolInFlight && status === 'streaming') {
        // Post-tool assistant text step started streaming.
        toolInFlight = false;
        emitToolActivity({ active: false, toolName: null, status: 'completed' });
      }

      const { textBlockIds, excludedBlockIds } = extractAssistantTextFromBlocks(msg.blocks);
      messageAllowedBlocks.set(msgId, textBlockIds);
      messageExcludedBlocks.set(msgId, excludedBlockIds);

      const blockMap = ensureMessageBucket(msgId);
      if (Array.isArray(msg.blocks)) {
        // Replace block map contents with the authoritative message revision.
        blockMap.clear();
        for (const raw of msg.blocks) {
          if (!raw || typeof raw !== 'object') continue;
          const b = raw as Record<string, unknown>;
          if (b.type === 'text' && b.synthetic !== true && typeof b.id === 'string') {
            blockMap.set(b.id, typeof b.text === 'string' ? b.text : '');
          }
        }
      }

      const combined = computeCombinedText();
      if (combined && combined !== lastFullText) {
        const delta = combined.startsWith(lastFullText) ? combined.slice(lastFullText.length) : combined;
        emitProgress(combined, delta);
      }

      if (status === 'error') {
        const errObj = msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : null;
        assistantError =
          (errObj && typeof errObj.message === 'string' && errObj.message.trim()) ||
          'The assistant encountered an error while responding.';
        toolInFlight = false;
        emitToolActivity({ active: false, toolName: toolActivity?.toolName ?? null, status: 'error' });
        turnSettled = true;
        finished = true;
        return;
      }
      if (status === 'aborted' || status === 'interrupted') {
        toolInFlight = false;
        emitToolActivity({ active: false, toolName: null, status: 'completed' });
        turnSettled = true;
        finished = true;
        return;
      }
      if (status === 'complete' || status === 'completed') {
        // Multi-step tool calls emit an intermediate completed assistant step
        // with `finish: 'tool_calls'`; keep listening for the final prose step.
        if (finishReason === 'tool_calls') {
          toolInFlight = true;
          emitToolActivity({ active: true, toolName: toolActivity?.toolName ?? null, status: 'running' });
          activeAssistantMsgId = null;
          return;
        }
        if (finishReason === 'stop' || finishReason === 'length' || combined.length > 0) {
          toolInFlight = false;
          emitToolActivity({ active: false, toolName: null, status: 'completed' });
          turnSettled = true;
          finished = true;
        }
      }
      return;
    }

    if (type === 'log.block.delta') {
      if (isHistoricalReplay) return;
      const msgId = typeof body.message_id === 'string' ? body.message_id : activeAssistantMsgId ?? '';
      const blockId = typeof body.block_id === 'string' ? body.block_id : '';
      const delta = typeof body.delta === 'string' ? body.delta : '';
      if (!blockId || !delta || !msgId) return;

      const excluded = messageExcludedBlocks.get(msgId);
      if (excluded?.has(blockId)) return;
      const allowed = messageAllowedBlocks.get(msgId);
      if (allowed && allowed.size > 0 && !allowed.has(blockId)) return;

      // Only accept deltas for an active assistant message or a new message after
      // turn activity began (never user/historical message deltas).
      if (!messageBlockMaps.has(msgId) && activeAssistantMsgId && msgId !== activeAssistantMsgId && !sawTurnWorking) {
        return;
      }

      touchActivity();
      if (toolInFlight) {
        toolInFlight = false;
        emitToolActivity({ active: false, toolName: null, status: 'completed' });
      }
      activeAssistantMsgId = msgId;
      sawAssistantActivity = true;
      const blockMap = ensureMessageBucket(msgId);
      blockMap.set(blockId, (blockMap.get(blockId) ?? '') + delta);
      const combined = computeCombinedText();
      emitProgress(combined, delta);
      return;
    }

    if (type === 'log.status' || type === 'session.status') {
      if (isHistoricalReplay) return;
      const rawStatus = body.status;
      const st =
        typeof rawStatus === 'string'
          ? rawStatus
          : rawStatus && typeof rawStatus === 'object' && typeof (rawStatus as Record<string, unknown>).type === 'string'
            ? String((rawStatus as Record<string, unknown>).type)
            : '';
      if (st === 'busy' || st === 'retry' || st === 'working' || st === 'running') {
        touchActivity();
        sawTurnWorking = true;
      } else if (st === 'idle' && (sawAssistantActivity || sawTurnWorking)) {
        toolInFlight = false;
        emitToolActivity({ active: false, toolName: null, status: 'completed' });
        turnSettled = true;
        finished = true;
      }
      return;
    }

    if (type === 'kortix.turn') {
      if (isHistoricalReplay) return;
      if (toolInFlight) {
        touchActivity();
        return;
      }
      if (sawAssistantActivity || sawTurnWorking) {
        turnSettled = true;
        finished = true;
      }
      return;
    }

    if (type === 'kortix.control.turn') {
      const working =
        body.working === true ||
        body.state === 'working' ||
        (body.working !== false && Array.isArray(body.turns) && body.turns.length > 0);
      if (working) {
        touchActivity();
        sawTurnWorking = true;
      } else if (body.working === false && (sawAssistantActivity || sawTurnWorking)) {
        toolInFlight = false;
        emitToolActivity({ active: false, toolName: null, status: 'completed' });
        turnSettled = true;
        finished = true;
      }
    }
  };

  let streamEnded = false;
  try {
    while (!finished && !params.signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) {
        streamEnded = true;
        break;
      }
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
    clearTimeout(inactivityTimer);
    clearTimeout(hardCapTimer);
    params.signal?.removeEventListener('abort', onAbort);
    try {
      await reader.cancel('voice_turn_done');
    } catch {
      // Ignore already-cancelled stream.
    }
  }

  let source: 'sse' | 'journal_fallback' = 'sse';

  // Safety net: if the turn settled (or the SSE stream ended) without surfacing
  // assistant text over the runtime bus (e.g., ultra-fast reply journaled right
  // before runtime attachment), recover the persisted reply from Postgres.
  if (
    !params.signal?.aborted &&
    !awaitingApproval &&
    !lastFullText.trim() &&
    params.readJournalFallback &&
    (turnSettled || streamEnded || timedOut)
  ) {
    const retryDelays = timedOut ? [0] : [0, 350, 750];
    for (const delay of retryDelays) {
      if (params.signal?.aborted) break;
      if (delay > 0) await sleepAbortable(delay, params.signal);
      const recovered = (await params.readJournalFallback()).trim();
      if (recovered) {
        source = 'journal_fallback';
        timedOut = false;
        emitProgress(recovered, recovered);
        break;
      }
    }
  }

  // Flush any trailing unspoken sentence fragment.
  const trailing = lastFullText.slice(spokenLength).trim();
  if (trailing && !params.signal?.aborted) {
    spokenLength = lastFullText.length;
    emittedChunkCount += 1;
    if (firstTtsEnqueueMs === null) {
      firstTtsEnqueueMs = Math.max(0, Date.now() - streamStartMs);
    }
    params.onAssistantSentence?.(trailing);
  }

  if (params.signal?.aborted) {
    return {
      turnId: params.turnId,
      assistantText: lastFullText.trim(),
      awaitingApproval,
      approvalMessage,
      source,
      firstDeltaMs,
      firstTtsEnqueueMs,
      toolCallsSeen,
    };
  }

  if (!lastFullText.trim() && !awaitingApproval) {
    if (assistantError) {
      throw new VoiceTurnError('AGENT_TURN_ERROR', assistantError, 502, true);
    }
    if (timedOut) {
      throw new VoiceTurnError(
        'AGENT_TURN_TIMEOUT',
        'The assistant took too long to respond. Please try again.',
        504,
        true,
      );
    }
    throw new VoiceTurnError(
      'EMPTY_AGENT_REPLY',
      'The assistant completed the turn without a spoken reply.',
      502,
      true,
    );
  }

  return {
    turnId: params.turnId,
    assistantText: lastFullText.trim(),
    awaitingApproval,
    approvalMessage,
    source,
    firstDeltaMs,
    firstTtsEnqueueMs,
    toolCallsSeen,
  };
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
    throw new VoiceTurnError(billing.reason || 'CREDITS_EXHAUSTED', billing.message, 402, false);
  }

  const nowMs = Date.now();
  const clientMessageId = `voice_${call.callId.slice(0, 8)}_${turnId}`;
  const wireMessageId = mintWireMessageId({ nowMs }).id;
  const idempotencyKey = `voice:${call.callId}:${turnId}`;
  const preTurnMaxSeq = await readSessionMaxSeq(call.sessionId);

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

  let firstDeltaMs: number | null = null;
  const result = await consumeSessionVoiceStream({
    stream: eventStream,
    turnId,
    nowMs,
    wireMessageId,
    preTurnMaxSeq,
    timeoutMs: params.timeoutMs,
    maxDurationMs: params.maxDurationMs,
    signal: params.signal,
    onAssistantDelta: (fullText, delta) => {
      if (firstDeltaMs === null) firstDeltaMs = Date.now() - nowMs;
      params.onAssistantDelta?.(fullText, delta);
    },
    onAssistantSentence: params.onAssistantSentence,
    onToolActivity: params.onToolActivity,
    onPermissionRequired: params.onPermissionRequired,
    readJournalFallback: () => readAssistantTurnTextFromJournal(call.sessionId, preTurnMaxSeq, nowMs),
  });

  logger.info('[voice-bridge] turn completed', {
    callId: call.callId,
    sessionId: call.sessionId,
    turnId,
    agent: call.agentName,
    source: result.source,
    firstDeltaMs,
    firstTtsEnqueueMs: result.firstTtsEnqueueMs ?? null,
    toolCallsSeen: result.toolCallsSeen ?? 0,
    totalMs: Date.now() - nowMs,
    replyChars: result.assistantText.length,
    awaitingApproval: result.awaitingApproval,
  });

  touchVoiceCall(call.callId);
  return result;
}
