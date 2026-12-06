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

  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<CallAudio | null>(null);
  const callIdRef = useRef<string | null>(null);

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

    const connect = async (isReconnect: boolean) => {
      if (disposed) return;
      setError(null);
      setPermissionNotice(null);
      setPhase(isReconnect ? 'reconnecting' : 'connecting');

      const token = await getAuthToken().catch(() => null);
      if (disposed) return;
      if (!token) {
        setError({ code: 'AUTH_REQUIRED', message: 'Sign in again to start a live voice call.', retryable: false });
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
              agent: agent ?? undefined,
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
              ? 'The connected Kortix API server has not deployed the live voice endpoint yet.'
              : res.status === 503
                ? 'Live voice is not configured on this server yet.'
                : res.status === 402
                  ? 'Credits are exhausted. Add credits to continue live voice.'
                  : typeof body.error === 'string'
                    ? body.error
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
          message: err instanceof Error ? err.message : 'Network error starting live voice.',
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
          audioRef.current?.play(event.data);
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
                  if (ws.readyState === WebSocket.OPEN && !mutedRef.current) {
                    ws.send(pcm);
                  }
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
                message: 'Microphone permission is required for live voice. Allow access in your browser settings and try again.',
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
          case 'state': {
            const st = msg.state;
            if (st === 'listening' || st === 'thinking' || st === 'speaking' || st === 'error') {
              setPhase(st);
            }
            return;
          }
          case 'transcript': {
            const role = msg.role === 'assistant' ? 'assistant' : 'user';
            const text = typeof msg.text === 'string' ? msg.text : '';
            const turnId = typeof msg.turn_id === 'string' ? msg.turn_id : `${Date.now()}`;
            const isFinal = Boolean(msg.is_final);
            setTranscript((prev) => upsertLiveTranscript(prev, { role, turnId, text, isFinal }));
            return;
          }
          case 'audio_clear': {
            audioRef.current?.post('clear');
            return;
          }
          case 'permission_required': {
            const notice = typeof msg.message === 'string' ? msg.message : 'Your approval is needed in the chat.';
            setPermissionNotice(notice);
            return;
          }
          case 'error': {
            const code = typeof msg.code === 'string' ? msg.code : 'VOICE_ERROR';
            const message = typeof msg.message === 'string' ? msg.message : 'Voice call encountered an error.';
            const retryable = Boolean(msg.retryable);
            setError({ code, message, retryable });
            if (!retryable) {
              setPhase('error');
            }
            return;
          }
          case 'closed': {
            teardownTransport(false);
            setPhase('ended');
            return;
          }
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        if (disposed || wsRef.current !== ws) return;
        const wasLive = phaseRef.current === 'listening' || phaseRef.current === 'thinking' || phaseRef.current === 'speaking';
        teardownTransport(false);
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
        setError((prev) => prev ?? { code: 'CONNECTION_LOST', message: 'Voice connection lost.', retryable: true });
        setPhase('error');
      };
    };

    const onPageHide = () => {
      disposed = true;
      abort.abort();
      teardownTransport(true);
    };

    window.addEventListener('pagehide', onPageHide);
    void connect(false);

    return () => {
      disposed = true;
      abort.abort();
      window.removeEventListener('pagehide', onPageHide);
      teardownTransport(true);
    };
  }, [active, projectId, sessionId, agent, attempt, sendEndBeacon]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    audioRef.current?.mute(next);
  }, []);

  const toggleSpeaker = useCallback(() => {
    const next = !speakerOnRef.current;
    speakerOnRef.current = next;
    setSpeakerOn(next);
    audioRef.current?.setSpeakerMuted(!next);
  }, []);

  const interrupt = useCallback(() => {
    audioRef.current?.post('clear');
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'barge_in' }));
    }
  }, []);

  const setLanguage = useCallback((next: LiveVoiceLanguage) => {
    languageRef.current = next;
    setLanguageState(next);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'config', language: next }));
    }
  }, []);

  const setVoiceId = useCallback((next: string) => {
    voiceIdRef.current = next;
    setVoiceIdState(next);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'config', voice_id: next }));
    }
  }, []);

  const setEmotion = useCallback((next: LiveVoiceEmotion) => {
    emotionRef.current = next;
    setEmotionState(next);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'config', emotion: next }));
    }
  }, []);

  const retry = useCallback(() => {
    setError(null);
    setAttempt((n) => n + 1);
  }, []);

  const endCall = useCallback(() => {
    const activeCallId = callIdRef.current;
    callIdRef.current = null;
    audioRef.current?.stop();
    audioRef.current = null;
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
  }, [sendEndBeacon]);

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
    permissionNotice,
    error,
    connectedAt,
    interrupt,
    retry,
    endCall,
  };
}
