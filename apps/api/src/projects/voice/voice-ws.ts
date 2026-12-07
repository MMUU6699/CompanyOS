/**
 * Full-duplex WebSocket endpoint for Live Voice calls: `wss://<api>/v1/voice/ws`.
 *
 * Security & Lifecycle:
 * - Upgrade carries NO bearer token or API key in the URL.
 * - First frame must be `{ type: 'auth', call_id, ticket }` within 10 s,
 *   using the single-use opaque ticket returned by `POST .../voice/start`
 *   (which already verified user JWT, workspace/session/agent IAM & billing).
 * - Client streams binary PCM16 LE 16 kHz mono frames -> HUMAIN Realtime ASR
 *   (`audio_stream`, Arabic/English/Codeswitch).
 * - Finalized user utterances run through the user's real Kortix session
 *   (`runSessionVoiceTurn`), and assistant replies stream sentence-by-sentence
 *   through HUMAIN Nebula TTS (`tts` -> binary PCM16 LE 24 kHz mono) back to
 *   the client.
 * - Disconnect, error, idle timeout, or `{ type: 'end' }` immediately closes
 *   the upstream HUMAIN socket, aborts any in-flight turn/TTS, and releases
 *   the active-call concurrency lock.
 */

import { randomUUID } from 'node:crypto';
import { logger } from '../../lib/logger';
import { clientKeyFromHeaders } from '../../shared/client-ip';
import { tunnelRateLimiter } from '../../tunnel/core/rate-limiter';
import {
  HUMAIN_ASR_SAMPLE_RATE,
  HUMAIN_TTS_SAMPLE_RATE,
  HumainVoiceError,
  connectHumainSocket,
  createHumainRealtimeAsrStream,
  normalizeVoiceEmotion,
  sanitizeTextForSpeech,
  synthesizeHumainTtsStream,
  type HumainRealtimeAsrHandle,
  type VoiceLanguage,
} from './humain-voice-client';
import {
  consumeVoiceWsTicket,
  endVoiceCall,
  runSessionVoiceTurn,
  touchVoiceCall,
  type ActiveVoiceCall,
} from './session-voice-bridge';
import type { SocketIoWsClient } from './socketio-ws';

const VOICE_AUTH_TIMEOUT_MS = 10_000;
const MAX_JSON_FRAME_BYTES = 32 * 1024;
const MAX_AUDIO_FRAME_BYTES = 512 * 1024;
const BAD_AUTH_CLOSE = 4001;

export interface VoiceWsSocket {
  data: VoiceWsData;
  send: (data: string | Uint8Array | ArrayBuffer) => void;
  close: (code?: number, reason?: string) => void;
}

export interface VoiceWsData {
  type: 'session-voice';
  authTimer?: ReturnType<typeof setTimeout>;
  call?: ActiveVoiceCall;
  humainSocket?: SocketIoWsClient;
  asr?: HumainRealtimeAsrHandle;
  activeTurnAbort?: AbortController;
  ttsQueue: string[];
  ttsRunning: boolean;
  ttsPromise: Promise<void> | null;
  ttsBytesSent: number;
  ttsSentenceIndex: number;
  ttsErrored: boolean;
  turnSpeakingEmitted: boolean;
  turnStartedAtMs: number;
  turnFirstDeltaAtMs: number | null;
  turnFirstTtsEnqueueAtMs: number | null;
  turnFirstTtsReqAtMs: number | null;
  turnFirstAudioByteAtMs: number | null;
  turnInFlight: boolean;
  currentTurnId: string | null;
  pendingUserText: string;
  closed: boolean;
}

export function prepareVoiceWsUpgrade(
  headers: Headers,
): { ok: true; data: VoiceWsData } | { ok: false; status: number; message: string } {
  const client = clientKeyFromHeaders((name) => headers.get(name));
  const check = tunnelRateLimiter.check('wsConnectIp', `voice:${client}`);
  if (!check.allowed) {
    return { ok: false, status: 429, message: 'Too many voice connection attempts' };
  }
  return {
    ok: true,
    data: {
      type: 'session-voice',
      ttsQueue: [],
      ttsRunning: false,
      ttsPromise: null,
      ttsBytesSent: 0,
      ttsSentenceIndex: 0,
      ttsErrored: false,
      turnSpeakingEmitted: false,
      turnStartedAtMs: 0,
      turnFirstDeltaAtMs: null,
      turnFirstTtsEnqueueAtMs: null,
      turnFirstTtsReqAtMs: null,
      turnFirstAudioByteAtMs: null,
      turnInFlight: false,
      currentTurnId: null,
      pendingUserText: '',
      closed: false,
    },
  };
}

function sendJson(ws: VoiceWsSocket, payload: Record<string, unknown>): void {
  if (ws.data.closed) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Ignore sends to closing sockets.
  }
}

function safeClose(ws: VoiceWsSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

function cleanupWs(ws: VoiceWsSocket, reason = 'ws_closed'): void {
  if (ws.data.closed) return;
  ws.data.closed = true;
  if (ws.data.authTimer) {
    clearTimeout(ws.data.authTimer);
    ws.data.authTimer = undefined;
  }
  ws.data.ttsQueue.length = 0;
  ws.data.ttsRunning = false;
  ws.data.ttsPromise = null;
  ws.data.turnSpeakingEmitted = false;
  ws.data.turnInFlight = false;
  ws.data.activeTurnAbort?.abort();
  ws.data.activeTurnAbort = undefined;
  ws.data.asr?.dispose();
  ws.data.asr = undefined;
  ws.data.humainSocket?.close();
  ws.data.humainSocket = undefined;
  if (ws.data.call) {
    const callId = ws.data.call.callId;
    ws.data.call.onForceClose = undefined;
    ws.data.call = undefined;
    endVoiceCall(callId, reason);
  }
}

function interruptAgentSpeech(ws: VoiceWsSocket, resetAsr = true): void {
  ws.data.ttsQueue.length = 0;
  ws.data.activeTurnAbort?.abort();
  ws.data.activeTurnAbort = undefined;
  ws.data.ttsRunning = false;
  ws.data.ttsPromise = null;
  ws.data.turnSpeakingEmitted = false;
  ws.data.turnInFlight = false;
  ws.data.pendingUserText = '';
  if (resetAsr) {
    ws.data.asr?.resetStream();
  }
  sendJson(ws, { type: 'audio_clear' });
  sendJson(ws, { type: 'tool_state', active: false, tool_name: null, status: 'completed' });
  sendJson(ws, { type: 'state', state: 'listening' });
}

function ensureTtsPump(ws: VoiceWsSocket, turnId: string, signal: AbortSignal): Promise<void> {
  if (ws.data.ttsPromise) return ws.data.ttsPromise;
  const promise = pumpTtsQueue(ws, turnId, signal).finally(() => {
    if (ws.data.ttsPromise === promise) {
      ws.data.ttsPromise = null;
    }
  });
  ws.data.ttsPromise = promise;
  return promise;
}

async function pumpTtsQueue(ws: VoiceWsSocket, turnId: string, signal: AbortSignal): Promise<void> {
  if (ws.data.ttsRunning || ws.data.closed) return;
  const socket = ws.data.humainSocket;
  const call = ws.data.call;
  if (!socket || !call) return;

  ws.data.ttsRunning = true;
  try {
    while (ws.data.ttsQueue.length > 0 && !signal.aborted && !ws.data.closed) {
      const sentence = ws.data.ttsQueue.shift()!;
      const cleaned = sanitizeTextForSpeech(sentence);
      if (!cleaned) continue;
      let sentenceBytes = 0;
      let segmentStarted = false;
      const idx = ws.data.ttsSentenceIndex;
      ws.data.ttsSentenceIndex += 1;
      if (ws.data.turnFirstTtsReqAtMs === null) {
        ws.data.turnFirstTtsReqAtMs = Date.now();
      }
      await synthesizeHumainTtsStream({
        socket,
        text: cleaned,
        voiceId: call.voiceId,
        emotion: call.emotion,
        signal,
        onAudioChunk: (pcm16_24k) => {
          if (!signal.aborted && !ws.data.closed && pcm16_24k.byteLength > 0) {
            if (!segmentStarted) {
              segmentStarted = true;
              if (ws.data.turnFirstAudioByteAtMs === null) {
                ws.data.turnFirstAudioByteAtMs = Date.now();
              }
              // Only signal `speaking` once the very first audible PCM byte actually arrives.
              if (!ws.data.turnSpeakingEmitted) {
                ws.data.turnSpeakingEmitted = true;
                sendJson(ws, { type: 'state', state: 'speaking', turn_id: turnId });
              }
              sendJson(ws, {
                type: 'audio_segment_start',
                turn_id: turnId,
                sentence_index: idx,
                text: cleaned,
              });
            }
            sentenceBytes += pcm16_24k.byteLength;
            ws.data.ttsBytesSent += pcm16_24k.byteLength;
            try {
              ws.send(pcm16_24k);
            } catch {
              // Ignore closed socket writes.
            }
          }
        },
      });
      if (sentenceBytes > 0 && !signal.aborted && !ws.data.closed) {
        const durationMs = Math.round((sentenceBytes / 2 / HUMAIN_TTS_SAMPLE_RATE) * 1000);
        sendJson(ws, {
          type: 'audio_sentence_end',
          turn_id: turnId,
          sentence_index: idx,
          bytes: sentenceBytes,
          duration_ms: durationMs,
        });
      }
    }
  } catch (err) {
    ws.data.ttsErrored = true;
    if (!signal.aborted && !ws.data.closed) {
      const info = err instanceof HumainVoiceError ? err : null;
      logger.warn('[voice-ws] TTS synthesis error', {
        callId: call.callId,
        sessionId: call.sessionId,
        turnId,
        code: info?.code ?? 'TTS_FAILED',
      });
      sendJson(ws, {
        type: 'error',
        code: info?.code ?? 'TTS_FAILED',
        message: info?.message ?? 'Speech synthesis failed.',
        retryable: info?.retryable ?? true,
        ...(info?.retryAfterSeconds ? { retry_after_seconds: info.retryAfterSeconds } : {}),
      });
    }
  } finally {
    ws.data.ttsRunning = false;
  }
}

async function handleFinalizedUtterance(ws: VoiceWsSocket, transcript: string): Promise<void> {
  const call = ws.data.call;
  const cleaned = transcript.trim();
  if (!call || !cleaned || ws.data.closed) return;

  // Interrupt any still-playing agent audio if a fresh user turn completes.
  ws.data.activeTurnAbort?.abort();
  ws.data.ttsQueue.length = 0;
  ws.data.ttsBytesSent = 0;
  ws.data.ttsSentenceIndex = 0;
  ws.data.ttsErrored = false;
  ws.data.turnSpeakingEmitted = false;
  ws.data.turnStartedAtMs = Date.now();
  ws.data.turnFirstDeltaAtMs = null;
  ws.data.turnFirstTtsEnqueueAtMs = null;
  ws.data.turnFirstTtsReqAtMs = null;
  ws.data.turnFirstAudioByteAtMs = null;

  // Close the completed utterance's ASR stream cleanly so a fresh UUID is ready
  // when listening resumes and background noise cannot leak into this turn.
  ws.data.asr?.resetStream();

  const turnId = randomUUID();
  ws.data.currentTurnId = turnId;
  ws.data.turnInFlight = true;
  const abort = new AbortController();
  ws.data.activeTurnAbort = abort;

  sendJson(ws, {
    type: 'transcript',
    role: 'user',
    turn_id: turnId,
    text: cleaned,
    is_final: true,
  });
  sendJson(ws, { type: 'state', state: 'thinking', turn_id: turnId });

  let queuedAnySentence = false;

  try {
    const result = await runSessionVoiceTurn({
      call,
      turnId,
      userText: cleaned,
      signal: abort.signal,
      onAssistantDelta: (fullText) => {
        if (!abort.signal.aborted && !ws.data.closed) {
          if (ws.data.turnFirstDeltaAtMs === null) {
            ws.data.turnFirstDeltaAtMs = Date.now();
          }
          sendJson(ws, {
            type: 'transcript',
            role: 'assistant',
            turn_id: turnId,
            text: fullText,
            is_final: false,
          });
        }
      },
      onAssistantSentence: (sentence) => {
        if (abort.signal.aborted || ws.data.closed) return;
        if (ws.data.turnFirstTtsEnqueueAtMs === null) {
          ws.data.turnFirstTtsEnqueueAtMs = Date.now();
        }
        queuedAnySentence = true;
        ws.data.ttsQueue.push(sentence);
        void ensureTtsPump(ws, turnId, abort.signal);
      },
      onToolActivity: (activity) => {
        if (abort.signal.aborted || ws.data.closed) return;
        // If a tool starts after an intermediate spoken preface finished, allow
        // the post-tool reply to announce `speaking` again when its audio arrives.
        if (activity.active && !ws.data.ttsRunning && ws.data.ttsQueue.length === 0) {
          ws.data.turnSpeakingEmitted = false;
        }
        sendJson(ws, {
          type: 'tool_state',
          turn_id: turnId,
          active: activity.active,
          tool_name: activity.toolName,
          status: activity.status,
        });
      },
      onPermissionRequired: (message) => {
        if (abort.signal.aborted || ws.data.closed) return;
        sendJson(ws, {
          type: 'tool_state',
          turn_id: turnId,
          active: false,
          tool_name: null,
          status: 'completed',
        });
        sendJson(ws, {
          type: 'permission_required',
          turn_id: turnId,
          message,
        });
      },
    });

    if (!abort.signal.aborted && !ws.data.closed) {
      sendJson(ws, {
        type: 'tool_state',
        turn_id: turnId,
        active: false,
        tool_name: null,
        status: 'completed',
      });
      if (result.assistantText) {
        sendJson(ws, {
          type: 'transcript',
          role: 'assistant',
          turn_id: turnId,
          text: result.assistantText,
          is_final: true,
        });
        if (!queuedAnySentence) {
          if (ws.data.turnFirstTtsEnqueueAtMs === null) {
            ws.data.turnFirstTtsEnqueueAtMs = Date.now();
          }
          queuedAnySentence = true;
          ws.data.ttsQueue.push(result.assistantText);
          void ensureTtsPump(ws, turnId, abort.signal);
        }
      }

      // Wait for all queued sentences for this turn to finish synthesizing
      // before sending the single terminal `audio_end` + `listening` transition.
      while (!abort.signal.aborted && !ws.data.closed) {
        if (ws.data.ttsPromise) {
          await ws.data.ttsPromise;
        } else if (ws.data.ttsQueue.length > 0) {
          await ensureTtsPump(ws, turnId, abort.signal);
        } else {
          break;
        }
      }

      if (!abort.signal.aborted && !ws.data.closed) {
        const started = ws.data.turnStartedAtMs;
        const firstDelta = ws.data.turnFirstDeltaAtMs;
        const firstEnqueue = ws.data.turnFirstTtsEnqueueAtMs;
        const firstTtsReq = ws.data.turnFirstTtsReqAtMs;
        const firstAudio = ws.data.turnFirstAudioByteAtMs;
        const metrics = {
          asr_final_to_first_delta_ms: firstDelta !== null ? Math.max(0, firstDelta - started) : null,
          first_delta_to_first_tts_ms:
            firstDelta !== null && firstEnqueue !== null ? Math.max(0, firstEnqueue - firstDelta) : null,
          tts_ttfb_ms:
            firstTtsReq !== null && firstAudio !== null ? Math.max(0, firstAudio - firstTtsReq) : null,
          asr_final_to_first_audio_ms: firstAudio !== null ? Math.max(0, firstAudio - started) : null,
          first_delta_to_first_audio_ms:
            firstDelta !== null && firstAudio !== null ? Math.max(0, firstAudio - firstDelta) : null,
          total_turn_ms: Math.max(0, Date.now() - started),
        };
        logger.info('[voice-ws] turn latency', {
          callId: call.callId,
          sessionId: call.sessionId,
          turnId,
          ttsBytesSent: ws.data.ttsBytesSent,
          sentences: ws.data.ttsSentenceIndex,
          toolCallsSeen: result.toolCallsSeen ?? 0,
          ...metrics,
        });
        sendJson(ws, { type: 'turn_metrics', turn_id: turnId, ...metrics });

        if (ws.data.ttsBytesSent > 0) {
          sendJson(ws, {
            type: 'audio_end',
            turn_id: turnId,
            bytes: ws.data.ttsBytesSent,
          });
        } else if (
          !result.awaitingApproval &&
          !ws.data.ttsErrored &&
          sanitizeTextForSpeech(result.assistantText).length > 0
        ) {
          sendJson(ws, {
            type: 'error',
            code: 'TTS_EMPTY_AUDIO',
            message: 'Speech audio could not be generated for this reply.',
            retryable: true,
          });
        }
      }
    }
  } catch (err) {
    if (!abort.signal.aborted && !ws.data.closed) {
      const e = err as Error & { status?: number; code?: string; retryable?: boolean };
      logger.warn('[voice-ws] session turn failed', {
        callId: call.callId,
        sessionId: call.sessionId,
        turnId,
        code: e.code ?? 'SESSION_TURN_FAILED',
      });
      sendJson(ws, {
        type: 'tool_state',
        turn_id: turnId,
        active: false,
        tool_name: null,
        status: 'error',
      });
      sendJson(ws, {
        type: 'error',
        code: e.code ?? (e.status === 402 ? 'CREDITS_EXHAUSTED' : 'SESSION_TURN_FAILED'),
        message: e.message || 'Could not complete agent turn.',
        retryable: typeof e.retryable === 'boolean' ? e.retryable : e.status !== 402,
      });
    }
  } finally {
    if (ws.data.activeTurnAbort === abort) {
      ws.data.activeTurnAbort = undefined;
      ws.data.turnInFlight = false;
      ws.data.turnSpeakingEmitted = false;
      if (!ws.data.closed && !abort.signal.aborted) {
        sendJson(ws, { type: 'state', state: 'listening' });
      }
    }
  }
}

async function authenticateVoiceWs(ws: VoiceWsSocket, frame: Record<string, unknown>): Promise<void> {
  const callId = typeof frame.call_id === 'string' ? frame.call_id.trim() : '';
  const ticket = typeof frame.ticket === 'string' ? frame.ticket.trim() : '';
  const call = callId && ticket ? consumeVoiceWsTicket(callId, ticket) : null;
  if (!call) {
    safeClose(ws, BAD_AUTH_CLOSE, 'invalid voice ticket');
    return;
  }

  if (ws.data.authTimer) {
    clearTimeout(ws.data.authTimer);
    ws.data.authTimer = undefined;
  }

  ws.data.call = call;
  call.onForceClose = (reason) => {
    sendJson(ws, { type: 'closed', reason });
    safeClose(ws, 1000, reason);
  };

  let humainSocket: SocketIoWsClient;
  try {
    humainSocket = await connectHumainSocket();
  } catch (err) {
    const info = err instanceof HumainVoiceError ? err : null;
    sendJson(ws, {
      type: 'error',
      code: info?.code ?? 'HUMAIN_CONNECT_FAILED',
      message: info?.message ?? 'Could not connect to HUMAIN Voice.',
      retryable: info?.retryable ?? true,
    });
    cleanupWs(ws, 'provider_connect_failed');
    safeClose(ws, 1011, 'provider unavailable');
    return;
  }

  if (ws.data.closed) {
    humainSocket.close();
    return;
  }

  ws.data.humainSocket = humainSocket;
  humainSocket.on('disconnect', () => {
    if (ws.data.closed) return;
    sendJson(ws, {
      type: 'error',
      code: 'VOICE_PROVIDER_DISCONNECTED',
      message: 'Voice provider connection dropped.',
      retryable: true,
    });
    cleanupWs(ws, 'provider_disconnected');
    safeClose(ws, 1011, 'provider disconnected');
  });

  ws.data.asr = createHumainRealtimeAsrStream({
    socket: humainSocket,
    language: call.language,
    onTranscript: (ev) => {
      if (ws.data.closed) return;
      touchVoiceCall(call.callId);
      const text = ev.transcription.trim();
      if (!text) return;

      // Ignore stray ASR noise while waiting for the agent to finish thinking.
      if (ws.data.turnInFlight && !ws.data.ttsRunning) {
        return;
      }

      // Barge-in: if user speaks clearly while agent audio streams, interrupt playback.
      if (ws.data.ttsRunning && text.length >= 3) {
        interruptAgentSpeech(ws, false);
      }

      ws.data.pendingUserText = text;
      const isUtteranceDone = ev.is_speech_final || ev.is_final;
      if (!isUtteranceDone) {
        sendJson(ws, {
          type: 'transcript',
          role: 'user',
          turn_id: `asr_${ev.id}`,
          text,
          is_final: false,
        });
        return;
      }

      const finalText = ws.data.pendingUserText;
      ws.data.pendingUserText = '';
      void handleFinalizedUtterance(ws, finalText);
    },
    onError: (errInfo) => {
      if (ws.data.closed) return;
      logger.warn('[voice-ws] upstream ASR error', {
        callId: call.callId,
        sessionId: call.sessionId,
        code: errInfo.code,
        retryable: errInfo.retryable,
      });
      sendJson(ws, {
        type: 'error',
        code: errInfo.code,
        message: errInfo.message,
        retryable: errInfo.retryable,
        ...(errInfo.retryAfterSeconds ? { retry_after_seconds: errInfo.retryAfterSeconds } : {}),
      });
      if (errInfo.code === 'CREDITS_EXHAUSTED' || errInfo.code === 'AUTH_UNAUTHORIZED') {
        cleanupWs(ws, errInfo.code);
        safeClose(ws, errInfo.code === 'CREDITS_EXHAUSTED' ? 4402 : 4401, errInfo.code);
      }
    },
  });

  logger.info('[voice-ws] live call ready', {
    callId: call.callId,
    sessionId: call.sessionId,
    agent: call.agentName,
    language: call.language,
    voiceId: call.voiceId ?? null,
  });

  sendJson(ws, {
    type: 'ready',
    call_id: call.callId,
    session_id: call.sessionId,
    agent: call.agentName,
    sample_rate_in: HUMAIN_ASR_SAMPLE_RATE,
    sample_rate_out: HUMAIN_TTS_SAMPLE_RATE,
    language: call.language,
    voice_id: call.voiceId ?? null,
    emotion: call.emotion,
    voices: call.voices,
  });
  sendJson(ws, { type: 'state', state: 'listening' });
}

export const voiceWsHandlers = {
  open(ws: VoiceWsSocket) {
    ws.data.authTimer = setTimeout(() => {
      safeClose(ws, BAD_AUTH_CLOSE, 'auth timeout');
    }, VOICE_AUTH_TIMEOUT_MS);
  },

  message(ws: VoiceWsSocket, raw: string | Buffer | Uint8Array) {
    if (ws.data.closed) return;

    // Binary PCM16 LE 16 kHz mono audio frames (only after auth).
    if (typeof raw !== 'string') {
      if (!ws.data.call || !ws.data.asr) {
        safeClose(ws, BAD_AUTH_CLOSE, 'auth required');
        return;
      }
      if (raw.byteLength > MAX_AUDIO_FRAME_BYTES) {
        safeClose(ws, 1009, 'audio frame too large');
        return;
      }
      touchVoiceCall(ws.data.call.callId);
      // Do not forward background room noise to HUMAIN ASR while the agent is
      // actively thinking before speech starts.
      if (ws.data.turnInFlight && !ws.data.ttsRunning) {
        return;
      }
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      ws.data.asr.sendAudio(bytes);
      return;
    }

    if (raw.length > MAX_JSON_FRAME_BYTES) {
      safeClose(ws, 1009, 'frame too large');
      return;
    }

    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;

    if (!ws.data.call) {
      if (frame.type === 'auth') {
        void authenticateVoiceWs(ws, frame).catch((err) => {
          logger.error('[voice-ws] auth error', {
            error: err instanceof Error ? err.message : String(err),
          });
          cleanupWs(ws, 'auth_error');
          safeClose(ws, 1011, 'auth failed');
        });
      } else {
        safeClose(ws, BAD_AUTH_CLOSE, 'auth required');
      }
      return;
    }

    touchVoiceCall(ws.data.call.callId);

    switch (frame.type) {
      case 'ping':
        sendJson(ws, { type: 'pong', ts: Date.now() });
        return;
      case 'commit':
        ws.data.asr?.finishUtterance();
        return;
      case 'barge_in':
        interruptAgentSpeech(ws, true);
        return;
      case 'playback_done':
        if (!ws.data.turnInFlight && !ws.data.ttsRunning) {
          ws.data.asr?.resetStream();
        }
        return;
      case 'config': {
        const lang = frame.language;
        if (lang === 'codeswitch' || lang === 'ar' || lang === 'en' || lang === 'auto') {
          if (lang !== ws.data.call.language) {
            ws.data.pendingUserText = '';
          }
          ws.data.call.language = lang as VoiceLanguage;
          ws.data.asr?.setLanguage(lang as VoiceLanguage);
        }
        if (typeof frame.voice_id === 'string' && frame.voice_id.trim()) {
          const requested = frame.voice_id.trim();
          const matched = ws.data.call.voices.find(
            (v) => v.id === requested || v.label.toLowerCase() === requested.toLowerCase(),
          );
          if (matched) {
            ws.data.call.voiceId = matched.id;
          } else if (ws.data.call.voices.length === 0) {
            ws.data.call.voiceId = requested;
          }
        }
        const activeVoice = ws.data.call.voices.find((v) => v.id === ws.data.call?.voiceId) ?? null;
        if (frame.emotion !== undefined) {
          const normalizedEmotion = normalizeVoiceEmotion(frame.emotion, activeVoice);
          if (normalizedEmotion) {
            ws.data.call.emotion = normalizedEmotion;
          }
        } else if (activeVoice && activeVoice.emotions.length > 0) {
          const stillValid = normalizeVoiceEmotion(ws.data.call.emotion, activeVoice);
          if (!stillValid) {
            ws.data.call.emotion = normalizeVoiceEmotion(activeVoice.emotions[0], activeVoice) ?? 'neutral';
          }
        }
        sendJson(ws, {
          type: 'config_updated',
          language: ws.data.call.language,
          voice_id: ws.data.call.voiceId ?? null,
          emotion: ws.data.call.emotion,
        });
        return;
      }
      case 'end':
        cleanupWs(ws, 'client_ended');
        safeClose(ws, 1000, 'ended');
        return;
    }
  },

  close(ws: VoiceWsSocket) {
    cleanupWs(ws, 'socket_closed');
  },
};
