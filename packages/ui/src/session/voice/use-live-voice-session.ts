'use client';

/**
 * Real server-backed Live Voice session hook for Web.
 *
 * Connects to Kortix API (`POST /v1/workspaces/:projectId/sessions/:sessionId/voice/start`
 * -> `WS /v1/voice/ws` authenticated via first-frame one-time ticket -> `POST .../end`).
 * Drives real microphone PCM16 16 kHz input, real Nebula TTS PCM16 24 kHz playback,
 * real audio amplitude into `audioLevelRef` for `ParticlesOrb`, deduplicated live
 * partial/final transcripts by `turn_id`, barge-in, mute, speaker toggle, Arabic/English
 * code-switch selection, and immediate resource cleanup on close or pagehide.
 */

import { getAuthToken, platformConfig, stripTrailingSlashes } from '@kortix/sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CallAudio } from './call-audio';
import type { ParticlesOrbState } from './particles-orb';

export type LiveVoiceLanguage = 'codeswitch' | 'ar' | 'en' | 'auto';

export const LIVE_VOICE_EMOTIONS = [
  'neutral',
  'happy',
  'sad',
  'angry',
  'fearful',
  'surprised',
  'whisper',
] as const;
export type LiveVoiceEmotion = (typeof LIVE_VOICE_EMOTIONS)[number];

export type LiveVoicePhase =
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'reconnecting'
  | 'permission_denied'
  | 'error'
  | 'ended';

export interface LiveVoiceProfile {
  id: string;
  label: string;
  gender?: string;
  dialect?: string;
  languages: string[];
  emotions?: string[];
  styles?: string[];
}

export interface LiveVoiceTranscriptEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  isFinal: boolean;
}

export interface LiveVoiceError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface LiveVoiceToolActivity {
  active: boolean;
  toolName: string | null;
  status: string;
}

export interface LiveVoiceAudioSegment {
  index: number;
  text: string;
}

export interface LiveVoiceSpokenProgress {
  turnId: string;
  activeSegmentIndex: number;
  segments: LiveVoiceAudioSegment[];
  audioDone: boolean;
}

/**
 * Splits a live assistant transcript into the portion already being spoken
 * (`spoken`) vs the portion that arrived as text and is queued for TTS
 * (`queued`), without ever delaying text rendering.
 */
export function splitSpokenTranscript(
  fullText: string,
  segments: readonly LiveVoiceAudioSegment[],
  activeSegmentIndex: number,
  audioDone = false,
): { spoken: string; queued: string } {
  if (!fullText) return { spoken: '', queued: '' };
  if (audioDone) return { spoken: fullText, queued: '' };
  if (activeSegmentIndex < 0) return { spoken: '', queued: fullText };

  const reached = segments
    .filter((s) => s.index <= activeSegmentIndex)
    .sort((a, b) => a.index - b.index);
  if (reached.length === 0) return { spoken: '', queued: fullText };

  let cursor = 0;
  let matchedChars = 0;
  for (const seg of reached) {
    const cleanSeg = seg.text.trim();
    if (!cleanSeg) continue;
    const direct = fullText.indexOf(cleanSeg, cursor);
    if (direct !== -1) {
      cursor = direct + cleanSeg.length;
    } else {
      // Fallback if markdown/links were stripped during TTS sanitization:
      // match leading word snippet, otherwise advance by segment character budget.
      const lead = cleanSeg.slice(0, Math.min(cleanSeg.length, 18)).trim();
      const near = lead.length >= 4 ? fullText.indexOf(lead, cursor) : -1;
      if (near !== -1) {
        cursor = Math.min(fullText.length, near + cleanSeg.length);
      } else {
        matchedChars += cleanSeg.length + 1;
        cursor = Math.min(fullText.length, Math.max(cursor, matchedChars));
      }
    }
  }

  // Snap split boundary forward past trailing punctuation/spaces of the active segment.
  while (cursor < fullText.length && /[\s.!؟?,،؛:]/.test(fullText[cursor]!)) {
    cursor += 1;
  }
  return {
    spoken: fullText.slice(0, cursor),
    queued: fullText.slice(cursor),
  };
}

/** Localized human-readable status label while an agent tool runs during a voice turn. */
export function formatWebVoiceToolStatus(toolName: string | null | undefined, isAr: boolean): string {
  const n = (toolName ?? '').toLowerCase();
  if (/(search|tavily|exa|google|bing|duckduckgo|perplexity|web_search)/.test(n)) {
    return isAr ? 'يبحث على الويب…' : 'Searching the web…';
  }
  if (/(fetch|browse|browser|open_url|scrape|crawl|http)/.test(n)) {
    return isAr ? 'يتصفح الويب…' : 'Browsing the web…';
  }
  if (/(bash|shell|terminal|exec|command|code|file|read|write|edit)/.test(n)) {
    return isAr ? 'ينفذ مهمة…' : 'Running a task…';
  }
  return isAr ? 'يستخدم أداة…' : 'Working…';
}

/** Upserts a live partial/final transcript item cleanly by `(role, turn_id)` with zero duplicates. */
export function upsertLiveTranscript(
  entries: LiveVoiceTranscriptEntry[],
  incoming: { role: 'user' | 'assistant'; turnId: string; text: string; isFinal: boolean },
): LiveVoiceTranscriptEntry[] {
  const cleaned = incoming.text.trim();
  if (!cleaned) return entries;
  const key = `${incoming.role}:${incoming.turnId}`;
  const idx = entries.findIndex((e) => e.id === key);
  if (idx !== -1) {
    const next = [...entries];
    next[idx] = { id: key, role: incoming.role, text: cleaned, isFinal: incoming.isFinal };
    return next;
  }
  // When a final user transcript arrives right after a provisional ASR turn id,
  // promote the trailing non-final entry of the same role in place instead of duplicating.
  if (incoming.isFinal && incoming.role === 'user') {
    const lastIdx = entries.length - 1;
    if (lastIdx >= 0 && entries[lastIdx]!.role === 'user' && !entries[lastIdx]!.isFinal) {
      const next = [...entries];
      next[lastIdx] = { id: key, role: 'user', text: cleaned, isFinal: true };
      return next;
    }
  }
  return [...entries.slice(-39), { id: key, role: incoming.role, text: cleaned, isFinal: incoming.isFinal }];
}

export function mapPhaseToOrbState(phase: LiveVoicePhase, muted: boolean): ParticlesOrbState {
  if (phase === 'error' || phase === 'permission_denied') return 'error';
  if (phase === 'connecting' || phase === 'reconnecting') return 'connecting';
  if (phase === 'thinking') return 'thinking';
  if (phase === 'speaking') return 'speaking';
  if (phase === 'ended') return 'disabled';
  if (muted) return 'idle';
  return 'listening';
}

function resolveApiUrls(): { httpBase: string; wsOrigin: string } {
  const raw = stripTrailingSlashes(platformConfig().backendUrl || 'http://localhost:8008/v1');
  const httpBase = raw.endsWith('/v1') ? raw : `${raw}/v1`;
  const parsed = new URL(httpBase, typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8008');
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return { httpBase, wsOrigin: `${wsProto}//${parsed.host}` };
}

const WEB_CONNECT_TIMEOUT_MS = 15_000;
const WEB_THINKING_TIMEOUT_MS = 55_000;
const WEB_THINKING_HARD_CAP_MS = 125_000;

export function localizeWebVoiceError(code: string, fallback: string, isAr: boolean): string {
  if (!isAr) return fallback;
  switch (code) {
    case 'AGENT_TURN_TIMEOUT':
      return 'استغرق المساعد وقتًا طويلًا للرد. حاول مرة أخرى.';
    case 'EMPTY_AGENT_REPLY':
      return 'أنهى المساعد دوره دون رد صوتي. حاول التحدث مجددًا.';
    case 'TTS_FAILED':
    case 'TTS_DEADLINE_EXCEEDED':
    case 'TTS_EMPTY_AUDIO':
      return 'تعذر توليد الصوت لهذا الرد. حاول مرة أخرى.';
    case 'VOICE_CONNECT_TIMEOUT':
      return 'انتهت مهلة الاتصال بخادم الصوت. تحقق من الشبكة وحاول مجددًا.';
    case 'VOICE_PROVIDER_DISCONNECTED':
    case 'HUMAIN_CONNECT_FAILED':
      return 'انقطع الاتصال بخدمة الصوت. حاول إعادة الاتصال.';
    case 'MIC_PERMISSION_DENIED':
      return 'مطلوب إذن الميكروفون للمحادثة الصوتية المباشرة. اسمح بالوصول من إعدادات المتصفح ثم حاول مجددًا.';
    case 'CREDITS_EXHAUSTED':
      return 'الرصيد غير كافٍ. أضف رصيدًا للمتابعة.';
    case 'RATE_LIMIT_EXCEEDED':
      return 'عدد المحاولات مرتفع. انتظر لحظة ثم حاول مجددًا.';
    default:
      return fallback;
  }
}

function isDocumentArabic(): boolean {
  if (typeof document === 'undefined') return false;
  return (
    document.documentElement.dir === 'rtl' ||
    document.documentElement.lang.toLowerCase().startsWith('ar')
  );
}

export function useLiveVoiceSession({
  projectId,
  sessionId,
  agent,
  active,
}: {
  projectId: string;
  sessionId: string;
  agent?: string | null;
  active: boolean;
}) {
  const [phase, setPhase] = useState<LiveVoicePhase>('connecting');
  const [muted, setMuted] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(true);
  const [language, setLanguageState] = useState<LiveVoiceLanguage>('codeswitch');
  const [voiceId, setVoiceIdState] = useState<string | null>(null);
  const [emotion, setEmotionState] = useState<LiveVoiceEmotion>('neutral');
  const [voices, setVoices] = useState<LiveVoiceProfile[]>([]);
  const [transcript, setTranscript] = useState<LiveVoiceTranscriptEntry[]>([]);
  const [activeTool, setActiveTool] = useState<LiveVoiceToolActivity | null>(null);
  const [spokenProgress, setSpokenProgress] = useState<LiveVoiceSpokenProgress | null>(null);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const [error, setError] = useState<LiveVoiceError | null>(null);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);

  const audioLevelRef = useRef(0);
  const mutedRef = useRef(false);
  const speakerOnRef = useRef(true);
  const languageRef = useRef<LiveVoiceLanguage>('codeswitch');
  const voiceIdRef = useRef<string | null>(null);
  const emotionRef = useRef<LiveVoiceEmotion>('neutral');
  const phaseRef = useRef<LiveVoicePhase>('connecting');
  phaseRef.current = phase;
  const effectiveAr = () => isDocumentArabic() || languageRef.current === 'ar';

  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<CallAudio | null>(null);
  const callIdRef = useRef<string | null>(null);
  const speakerPlayingRef = useRef(false);
  const serverAudioDoneRef = useRef(true);
  const activeTurnIdRef = useRef<string | null>(null);
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const thinkingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const thinkingHardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearStageTimers = useCallback(() => {
    if (connectTimerRef.current) {
      clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
    if (thinkingTimerRef.current) {
      clearTimeout(thinkingTimerRef.current);
      thinkingTimerRef.current = null;
    }
    if (thinkingHardTimerRef.current) {
      clearTimeout(thinkingHardTimerRef.current);
      thinkingHardTimerRef.current = null;
    }
  }, []);

  const sendEndBeacon = useCallback(async (callId: string) => {
    try {
      const token = await getAuthToken().catch(() => null);
      if (!token) return;
      const { httpBase } = resolveApiUrls();
      await fetch(`${httpBase}/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/voice/${encodeURIComponent(callId)}/end`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Best-effort server lock release.
    }
  }, [projectId, sessionId]);

  useEffect(() => {
    if (!active || !projectId || !sessionId) return;

    let disposed = false;
    let rafId = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTries = 0;
    const abort = new AbortController();

    const teardownTransport = (releaseServer: boolean) => {
      cancelAnimationFrame(rafId);
      clearTimeout(reconnectTimer);
      clearStageTimers();
      speakerPlayingRef.current = false;
      serverAudioDoneRef.current = true;
      audioLevelRef.current = 0;
      const audio = audioRef.current;
      audioRef.current = null;
      audio?.stop();
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'end' }));
          }
          ws.close(1000, 'closed');
        } catch {
          // Ignore close race.
        }
      }
      const activeCallId = callIdRef.current;
      callIdRef.current = null;
      if (releaseServer && activeCallId) {
        void sendEndBeacon(activeCallId);
      }
    };

    const startAudioMeterLoop = (audio: CallAudio) => {
      const tick = () => {
        if (disposed || audioRef.current !== audio) return;
        const currentPhase = phaseRef.current;
        const raw = currentPhase === 'speaking' ? audio.voiceLevel() : currentPhase === 'listening' ? audio.micLevel() : 0;
        // Scale RMS cleanly into [0, 1] for responsive orb motion.
        audioLevelRef.current = Math.min(1, raw * 4.5);
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    };

    const clearThinkingTimers = () => {
      if (thinkingTimerRef.current) {
        clearTimeout(thinkingTimerRef.current);
        thinkingTimerRef.current = null;
      }
      if (thinkingHardTimerRef.current) {
        clearTimeout(thinkingHardTimerRef.current);
        thinkingHardTimerRef.current = null;
      }
    };

    const handleThinkingTimeout = () => {
      if (disposed || phaseRef.current !== 'thinking') return;
      clearThinkingTimers();
      setActiveTool(null);
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'barge_in' }));
        } catch {}
      }
      setError({
        code: 'AGENT_TURN_TIMEOUT',
        message: localizeWebVoiceError(
          'AGENT_TURN_TIMEOUT',
          'The assistant took too long to respond. Please try again.',
          effectiveAr(),
        ),
        retryable: true,
      });
      setPhase('listening');
    };

    const armThinkingWatchdog = (resetHardCap = true) => {
      if (thinkingTimerRef.current) clearTimeout(thinkingTimerRef.current);
      thinkingTimerRef.current = setTimeout(handleThinkingTimeout, WEB_THINKING_TIMEOUT_MS);
      if (resetHardCap || !thinkingHardTimerRef.current) {
        if (thinkingHardTimerRef.current) clearTimeout(thinkingHardTimerRef.current);
        thinkingHardTimerRef.current = setTimeout(handleThinkingTimeout, WEB_THINKING_HARD_CAP_MS);
      }
    };

    const connect = async (isReconnect: boolean) => {
      if (disposed) return;
      const ar = effectiveAr();
      setError(null);
      setPermissionNotice(null);
      setActiveTool(null);
      setPhase(isReconnect ? 'reconnecting' : 'connecting');

      const token = await getAuthToken().catch(() => null);
      if (disposed) return;
      if (!token) {
        setError({
          code: 'AUTH_REQUIRED',
          message: ar ? 'يرجى تسجيل الدخول مجددًا لبدء المكالمة الصوتية.' : 'Sign in again to start a live voice call.',
          retryable: false,
        });
        setPhase('error');
        return;
      }

      const { httpBase, wsOrigin } = resolveApiUrls();
      let startPayload: {
        call_id: string;
        ticket: string;
        ws_path: string;
        sample_rate_in: number;
        sample_rate_out: number;
        language: LiveVoiceLanguage;
        voice_id: string | null;
        emotion?: string;
        voices: LiveVoiceProfile[];
      };

      try {
        const res = await fetch(
          `${httpBase}/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/voice/start`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              agent: agent || undefined,
              language: languageRef.current,
              voice_id: voiceIdRef.current ?? undefined,
              emotion: emotionRef.current,
              replace_existing: true,
            }),
            signal: abort.signal,
          },
        );
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
          const code = typeof body.code === 'string' ? body.code : `HTTP_${res.status}`;
          const message =
            res.status === 404
              ? ar
                ? 'خادم Kortix المتصل لم ينشر مسار الصوت المباشر بعد.'
                : 'The connected Kortix API server has not deployed the live voice endpoint yet.'
              : res.status === 503
                ? ar
                  ? 'خدمة الصوت المباشر غير مهيأة على الخادم بعد.'
                  : 'Live voice is not configured on this server yet.'
                : res.status === 402
                  ? ar
                    ? 'الرصيد غير كافٍ. أضف رصيدًا لمتابعة المحادثة الصوتية.'
                    : 'Credits are exhausted. Add credits to continue live voice.'
                  : typeof body.error === 'string'
                    ? localizeWebVoiceError(code, body.error, ar)
                    : ar
                      ? 'تعذر بدء المكالمة الصوتية.'
                      : 'Could not start the voice call.';
          setError({ code, message, retryable: res.status >= 500 || res.status === 429 || res.status === 404 });
          setPhase('error');
          return;
        }
        startPayload = body as unknown as typeof startPayload;
      } catch (err) {
        if (disposed || abort.signal.aborted) return;
        setError({
          code: 'NETWORK_ERROR',
          message: err instanceof Error ? err.message : ar ? 'تعذر الاتصال بخادم الصوت.' : 'Network error starting live voice.',
          retryable: true,
        });
        setPhase('error');
        return;
      }

      if (disposed) {
        void sendEndBeacon(startPayload.call_id);
        return;
      }

      callIdRef.current = startPayload.call_id;
      setVoices(startPayload.voices ?? []);
      if (startPayload.voice_id) {
        voiceIdRef.current = startPayload.voice_id;
        setVoiceIdState(startPayload.voice_id);
      }
      if (
        typeof startPayload.emotion === 'string' &&
        (LIVE_VOICE_EMOTIONS as readonly string[]).includes(startPayload.emotion)
      ) {
        emotionRef.current = startPayload.emotion as LiveVoiceEmotion;
        setEmotionState(startPayload.emotion as LiveVoiceEmotion);
      }

      const ws = new WebSocket(`${wsOrigin}${startPayload.ws_path}`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      connectTimerRef.current = setTimeout(() => {
        if (disposed || wsRef.current !== ws) return;
        teardownTransport(true);
        setError({
          code: 'VOICE_CONNECT_TIMEOUT',
          message: localizeWebVoiceError(
            'VOICE_CONNECT_TIMEOUT',
            'Timed out connecting to live voice. Please try again.',
            effectiveAr(),
          ),
          retryable: true,
        });
        setPhase('error');
      }, WEB_CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) {
          ws.close(1000);
          return;
        }
        // First-frame ticket authentication — never placed in URL query string.
        ws.send(
          JSON.stringify({
            type: 'auth',
            call_id: startPayload.call_id,
            ticket: startPayload.ticket,
          }),
        );
      };

      ws.onmessage = async (event: MessageEvent) => {
        if (disposed || wsRef.current !== ws) return;
        if (event.data instanceof ArrayBuffer) {
          if (event.data.byteLength > 0) {
            serverAudioDoneRef.current = false;
            clearThinkingTimers();
            // Do NOT flip `phase` to `speaking` yet: `CallAudio`'s worklet
            // fires `onPlaybackStateChange(true)` when samples actually play.
            audioRef.current?.play(event.data);
          }
          return;
        }
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'ready': {
            reconnectTries = 0;
            if (connectTimerRef.current) {
              clearTimeout(connectTimerRef.current);
              connectTimerRef.current = null;
            }
            if (Array.isArray(msg.voices) && msg.voices.length > 0) {
              setVoices(msg.voices as LiveVoiceProfile[]);
            }
            if (typeof msg.voice_id === 'string' && msg.voice_id) {
              voiceIdRef.current = msg.voice_id;
              setVoiceIdState(msg.voice_id);
            }
            if (
              typeof msg.emotion === 'string' &&
              (LIVE_VOICE_EMOTIONS as readonly string[]).includes(msg.emotion)
            ) {
              emotionRef.current = msg.emotion as LiveVoiceEmotion;
              setEmotionState(msg.emotion as LiveVoiceEmotion);
            }
            const audio = new CallAudio();
            audio.setSpeakerMuted(!speakerOnRef.current);
            audioRef.current = audio;
            const micOk = await audio
              .start({
                inRate: typeof msg.sample_rate_in === 'number' ? msg.sample_rate_in : 16_000,
                outRate: typeof msg.sample_rate_out === 'number' ? msg.sample_rate_out : 24_000,
                held: false,
                ducked: false,
                muted: () => mutedRef.current,
                onFrame: (pcm) => {
                  if (
                    ws.readyState === WebSocket.OPEN &&
                    !mutedRef.current &&
                    phaseRef.current !== 'thinking'
                  ) {
                    ws.send(pcm);
                  }
                },
                onPlaybackStateChange: (playing) => {
                  speakerPlayingRef.current = playing;
                  if (playing) {
                    clearThinkingTimers();
                    if (phaseRef.current !== 'speaking') setPhase('speaking');
                  } else if (serverAudioDoneRef.current) {
                    setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
                    if (phaseRef.current === 'speaking') {
                      setPhase('listening');
                    }
                    if (ws.readyState === WebSocket.OPEN) {
                      try {
                        ws.send(JSON.stringify({ type: 'playback_done' }));
                      } catch {}
                    }
                  } else if (phaseRef.current === 'speaking') {
                    // Audio drained between a preface and an active tool call:
                    // return smoothly to `thinking` instead of faking `speaking`.
                    armThinkingWatchdog(false);
                    setPhase('thinking');
                  }
                },
                onPlaybackSegmentChange: (segmentIndex) => {
                  setSpokenProgress((prev) => {
                    if (!prev) return prev;
                    return prev.activeSegmentIndex >= segmentIndex
                      ? prev
                      : { ...prev, activeSegmentIndex: segmentIndex };
                  });
                },
              })
              .catch(() => false);
            if (disposed || wsRef.current !== ws) {
              audio.stop();
              return;
            }
            if (!micOk) {
              teardownTransport(true);
              setPhase('permission_denied');
              setError({
                code: 'MIC_PERMISSION_DENIED',
                message: localizeWebVoiceError(
                  'MIC_PERMISSION_DENIED',
                  'Microphone permission is required for live voice. Allow access in your browser settings and try again.',
                  effectiveAr(),
                ),
                retryable: true,
              });
              return;
            }
            setConnectedAt((prev) => prev ?? Date.now());
            setPhase('listening');
            startAudioMeterLoop(audio);
            return;
          }
          case 'config_updated': {
            const lang = msg.language;
            if (lang === 'codeswitch' || lang === 'ar' || lang === 'en' || lang === 'auto') {
              languageRef.current = lang;
              setLanguageState(lang);
            }
            if (typeof msg.voice_id === 'string' && msg.voice_id) {
              voiceIdRef.current = msg.voice_id;
              setVoiceIdState(msg.voice_id);
            }
            if (
              typeof msg.emotion === 'string' &&
              (LIVE_VOICE_EMOTIONS as readonly string[]).includes(msg.emotion)
            ) {
              emotionRef.current = msg.emotion as LiveVoiceEmotion;
              setEmotionState(msg.emotion as LiveVoiceEmotion);
            }
            return;
          }
          case 'tool_state': {
            const active = Boolean(msg.active);
            const toolName = typeof msg.tool_name === 'string' && msg.tool_name ? msg.tool_name : null;
            const status = typeof msg.status === 'string' ? msg.status : active ? 'running' : 'completed';
            if (active) {
              setActiveTool({ active: true, toolName, status });
              if (!speakerPlayingRef.current) {
                armThinkingWatchdog(false);
                if (phaseRef.current !== 'thinking') setPhase('thinking');
              }
            } else {
              setActiveTool(null);
            }
            return;
          }
          case 'audio_segment_start': {
            const turnId = typeof msg.turn_id === 'string' ? msg.turn_id : activeTurnIdRef.current ?? '';
            const idx = typeof msg.sentence_index === 'number' ? msg.sentence_index : 0;
            const text = typeof msg.text === 'string' ? msg.text : '';
            if (turnId) activeTurnIdRef.current = turnId;
            audioRef.current?.markSegment(idx);
            setSpokenProgress((prev) => {
              const base =
                prev && prev.turnId === turnId
                  ? prev
                  : { turnId, activeSegmentIndex: -1, segments: [], audioDone: false };
              if (base.segments.some((s) => s.index === idx)) return base;
              return { ...base, segments: [...base.segments, { index: idx, text }] };
            });
            return;
          }
          case 'state': {
            const st = msg.state;
            if (st === 'thinking') {
              const turnId = typeof msg.turn_id === 'string' ? msg.turn_id : `${Date.now()}`;
              activeTurnIdRef.current = turnId;
              setError(null);
              setActiveTool(null);
              setSpokenProgress({ turnId, activeSegmentIndex: -1, segments: [], audioDone: false });
              serverAudioDoneRef.current = false;
              armThinkingWatchdog(true);
              setPhase('thinking');
              return;
            }
            if (st === 'speaking') {
              // Speaking is driven strictly by actual audio playback in `CallAudio`.
              // Only honour this frame if audio is already playing; otherwise stay
              // in `thinking` until the first PCM samples reach the speaker.
              if (speakerPlayingRef.current && phaseRef.current !== 'speaking') {
                clearThinkingTimers();
                setPhase('speaking');
              }
              return;
            }
            if (st === 'listening') {
              clearThinkingTimers();
              setActiveTool(null);
              serverAudioDoneRef.current = true;
              // Keep `speaking` active until the browser speaker AudioWorklet actually drains.
              if (speakerPlayingRef.current) return;
              setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
              setPhase('listening');
              return;
            }
            if (st === 'error') {
              clearStageTimers();
              setActiveTool(null);
              setPhase('error');
            }
            return;
          }
          case 'transcript': {
            const role = msg.role === 'assistant' ? 'assistant' : 'user';
            const text = typeof msg.text === 'string' ? msg.text : '';
            const turnId = typeof msg.turn_id === 'string' ? msg.turn_id : `${Date.now()}`;
            const isFinal = Boolean(msg.is_final);
            if (role === 'assistant') {
              activeTurnIdRef.current = turnId;
              if (phaseRef.current === 'thinking') {
                armThinkingWatchdog(false);
              }
              setSpokenProgress((prev) => {
                if (prev && prev.turnId === turnId) return prev;
                return { turnId, activeSegmentIndex: -1, segments: [], audioDone: false };
              });
            }
            setTranscript((prev) => upsertLiveTranscript(prev, { role, turnId, text, isFinal }));
            return;
          }
          case 'audio_end': {
            serverAudioDoneRef.current = true;
            if (!speakerPlayingRef.current) {
              setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
              if (phaseRef.current === 'speaking') {
                setPhase('listening');
              }
            }
            return;
          }
          case 'audio_clear': {
            speakerPlayingRef.current = false;
            serverAudioDoneRef.current = true;
            setActiveTool(null);
            setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
            audioRef.current?.post('clear');
            return;
          }
          case 'permission_required': {
            clearThinkingTimers();
            setActiveTool(null);
            serverAudioDoneRef.current = true;
            const notice =
              typeof msg.message === 'string'
                ? msg.message
                : effectiveAr()
                  ? 'مطلوب تأكيدك في الدردشة للمتابعة.'
                  : 'Your approval is needed in the chat.';
            setPermissionNotice(notice);
            if (phaseRef.current === 'thinking') {
              setPhase('listening');
            }
            return;
          }
          case 'error': {
            clearStageTimers();
            setActiveTool(null);
            serverAudioDoneRef.current = true;
            const code = typeof msg.code === 'string' ? msg.code : 'VOICE_ERROR';
            const rawMsg = typeof msg.message === 'string' ? msg.message : 'Voice call encountered an error.';
            const retryable = Boolean(msg.retryable);
            setError({
              code,
              message: localizeWebVoiceError(code, rawMsg, effectiveAr()),
              retryable,
            });
            if (!retryable) {
              setPhase('error');
            } else if (phaseRef.current === 'thinking' || phaseRef.current === 'connecting') {
              setPhase(wsRef.current?.readyState === WebSocket.OPEN ? 'listening' : 'error');
            }
            return;
          }
          case 'closed': {
            teardownTransport(false);
            setActiveTool(null);
            setPhase('ended');
            return;
          }
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        if (disposed || wsRef.current !== ws) return;
        const wasLive = phaseRef.current === 'listening' || phaseRef.current === 'thinking' || phaseRef.current === 'speaking';
        teardownTransport(false);
        setActiveTool(null);
        if (ev.code === 1000 || ev.code === 4402 || ev.code === 4401) {
          if (phaseRef.current !== 'error' && phaseRef.current !== 'permission_denied') {
            setPhase('ended');
          }
          return;
        }
        if (wasLive && reconnectTries < 3) {
          reconnectTries += 1;
          setPhase('reconnecting');
          reconnectTimer = setTimeout(() => void connect(true), reconnectTries * 1200);
          return;
        }
        setError(
          (prev) =>
            prev ?? {
              code: 'CONNECTION_LOST',
              message: effectiveAr() ? 'انقطع الاتصال الصوتي.' : 'Voice connection lost.',
              retryable: true,
            },
        );
        setPhase('error');
      };
    };

    const onPageHide = () => {
      disposed = true;
      abort.abort();
      teardownTransport(true);
    };

    const onOffline = () => {
      if (disposed) return;
      if (phaseRef.current === 'listening' || phaseRef.current === 'thinking' || phaseRef.current === 'speaking') {
        setPhase('reconnecting');
      }
    };

    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('offline', onOffline);
    void connect(false);

    return () => {
      disposed = true;
      abort.abort();
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('offline', onOffline);
      teardownTransport(true);
    };
  }, [active, projectId, sessionId, agent, attempt, clearStageTimers, sendEndBeacon]);

  const toggleMute = useCallback(() => {
    audioRef.current?.resume();
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    audioRef.current?.mute(next);
  }, []);

  const toggleSpeaker = useCallback(() => {
    audioRef.current?.resume();
    const next = !speakerOnRef.current;
    speakerOnRef.current = next;
    setSpeakerOn(next);
    audioRef.current?.setSpeakerMuted(!next);
  }, []);

  const interrupt = useCallback(() => {
    audioRef.current?.resume();
    clearStageTimers();
    speakerPlayingRef.current = false;
    serverAudioDoneRef.current = true;
    setActiveTool(null);
    setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
    audioRef.current?.post('clear');
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'barge_in' }));
    }
    setPhase('listening');
  }, [clearStageTimers]);

  const setLanguage = useCallback((next: LiveVoiceLanguage) => {
    audioRef.current?.resume();
    languageRef.current = next;
    setLanguageState(next);
    setError((prev) => (prev?.retryable ? null : prev));
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'config', language: next }));
    }
  }, []);

  const setVoiceId = useCallback((next: string) => {
    audioRef.current?.resume();
    voiceIdRef.current = next;
    setVoiceIdState(next);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'config', voice_id: next }));
    }
  }, []);

  const setEmotion = useCallback((next: LiveVoiceEmotion) => {
    audioRef.current?.resume();
    emotionRef.current = next;
    setEmotionState(next);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'config', emotion: next }));
    }
  }, []);

  const retry = useCallback(() => {
    audioRef.current?.resume();
    setError(null);
    setAttempt((n) => n + 1);
  }, []);

  const endCall = useCallback(() => {
    clearStageTimers();
    const activeCallId = callIdRef.current;
    callIdRef.current = null;
    audioRef.current?.stop();
    audioRef.current = null;
    setActiveTool(null);
    if (wsRef.current) {
      try {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'end' }));
        }
        wsRef.current.close(1000, 'user ended');
      } catch {}
      wsRef.current = null;
    }
    if (activeCallId) {
      void sendEndBeacon(activeCallId);
    }
    setPhase('ended');
  }, [clearStageTimers, sendEndBeacon]);

  return {
    phase,
    orbState: mapPhaseToOrbState(phase, muted),
    audioLevelRef,
    muted,
    toggleMute,
    speakerOn,
    toggleSpeaker,
    language,
    setLanguage,
    voiceId,
    setVoiceId,
    emotion,
    setEmotion,
    voices,
    transcript,
    activeTool,
    spokenProgress,
    permissionNotice,
    error,
    connectedAt,
    interrupt,
    retry,
    endCall,
  };
}
