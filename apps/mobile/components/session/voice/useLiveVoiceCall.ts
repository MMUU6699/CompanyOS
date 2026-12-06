/**
 * Mobile Live Voice call controller bound to a real Kortix session and HUMAIN Voice.
 *
 * Flow:
 * 1. Requests OS microphone permission (`requestRecordingPermissionsAsync`) ONLY
 *    after the user opens the voice screen — never activates the mic early.
 * 2. Calls `POST /v1/workspaces/:projectId/sessions/:sessionId/voice/start` with
 *    the user's Kortix JWT -> receives a single-use opaque WS ticket (zero secrets).
 * 3. Connects `WS /v1/voice/ws` and authenticates on the first JSON frame.
 * 4. Captures live PCM16 microphone audio via `expo-audio` `useAudioStream`,
 *    resamples to 16 kHz mono, updates `audioLevelRef` for `ParticlesOrb`, and
 *    streams binary frames to HUMAIN Realtime ASR (`codeswitch` AR/EN).
 * 5. Receives streamed 24 kHz mono PCM16 Nebula TTS chunks from the user's real
 *    Kortix session agent, plays them via `expo-audio` `createAudioPlayer` with
 *    speaker/earpiece routing and synchronized RMS envelope into `audioLevelRef`.
 * 6. Guarantees full mic, audio player, temp WAV file, WebSocket, and server
 *    call-lock teardown on hang-up, unmount, or fatal error.
 */

import { authenticatedRequest, platformConfig, stripTrailingSlashes } from '@kortix/sdk';
import {
  createAudioPlayer,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioStream,
  type AudioPlayer,
  type AudioStreamBuffer,
} from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking } from 'react-native';
import { resetAudioMode } from '@/lib/sounds';
import {
  buildPcm16AmplitudeEnvelope,
  computePcm16Rms,
  encodePcm16MonoWav,
  resamplePcm16ToMono16k,
  upsertMobileTranscript,
  type MobileOrbState,
  type MobileTranscriptEntry,
} from './orb-math';

import {
  normalizeMobileVoiceEmotion,
  type MobileVoiceEmotion,
  type MobileVoiceProfile,
} from './voice-options';

export type { MobileVoiceEmotion, MobileVoiceProfile };
export type MobileVoiceLanguage = 'codeswitch' | 'ar' | 'en' | 'auto';

export type MobileVoicePhase =
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'reconnecting'
  | 'permission_denied'
  | 'error'
  | 'ended';

export interface MobileVoiceError {
  code: string;
  message: string;
  retryable: boolean;
}

export function mapMobilePhaseToOrbState(phase: MobileVoicePhase, muted: boolean): MobileOrbState {
  if (phase === 'error' || phase === 'permission_denied') return 'error';
  if (phase === 'connecting' || phase === 'reconnecting') return 'connecting';
  if (phase === 'thinking') return 'thinking';
  if (phase === 'speaking') return 'speaking';
  if (phase === 'ended') return 'disabled';
  if (muted) return 'idle';
  return 'listening';
}

function resolveMobileApiUrls(): { httpBase: string; wsOrigin: string } {
  const raw = stripTrailingSlashes(platformConfig().backendUrl || 'http://localhost:8008/v1');
  const httpBase = raw.endsWith('/v1') ? raw : `${raw}/v1`;
  const parsed = new URL(httpBase);
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return { httpBase, wsOrigin: `${wsProto}//${parsed.host}` };
}

export function useLiveVoiceCall({
  active,
  projectId,
  sessionId,
  agentName,
  preparingSession = false,
  sessionError = null,
  onRetrySession,
  isAr = false,
}: {
  active: boolean;
  projectId?: string;
  sessionId?: string;
  agentName?: string | null;
  preparingSession?: boolean;
  sessionError?: MobileVoiceError | null;
  onRetrySession?: () => void;
  isAr?: boolean;
}) {
  const [phase, setPhase] = useState<MobileVoicePhase>('connecting');
  const [muted, setMuted] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(true);
  const [language, setLanguageState] = useState<MobileVoiceLanguage>('codeswitch');
  const [voiceId, setVoiceIdState] = useState<string | null>(null);
  const [emotion, setEmotionState] = useState<MobileVoiceEmotion>('neutral');
  const [voices, setVoices] = useState<MobileVoiceProfile[]>([]);
  const [transcript, setTranscript] = useState<MobileTranscriptEntry[]>([]);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const [error, setError] = useState<MobileVoiceError | null>(null);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);

  const audioLevelRef = useRef(0);
  const mutedRef = useRef(false);
  const speakerOnRef = useRef(true);
  const languageRef = useRef<MobileVoiceLanguage>('codeswitch');
  const voiceIdRef = useRef<string | null>(null);
  const emotionRef = useRef<MobileVoiceEmotion>('neutral');
  const isArRef = useRef(isAr);
  isArRef.current = isAr;
  const phaseRef = useRef<MobileVoicePhase>('connecting');
  phaseRef.current = phase;
  const wsRef = useRef<WebSocket | null>(null);
  const callIdRef = useRef<string | null>(null);
  const appActiveRef = useRef(AppState.currentState === 'active');

  // Playback state for streamed 24 kHz PCM16 Nebula TTS chunks
  const ttsChunksRef = useRef<Uint8Array[]>([]);
  const activePlayerRef = useRef<AudioPlayer | null>(null);
  const activeFileRef = useRef<File | null>(null);
  const playbackMeterRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const micStartedRef = useRef(false);

  const onMicBuffer = useCallback((buffer: AudioStreamBuffer) => {
    if (!appActiveRef.current || mutedRef.current) {
      if (phaseRef.current === 'listening') audioLevelRef.current = 0;
      return;
    }
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    const rawBytes = new Uint8Array(buffer.data);
    const pcm16k = resamplePcm16ToMono16k(rawBytes, buffer.sampleRate || 16_000, buffer.channels || 1);
    if (pcm16k.byteLength < 2) return;

    if (phaseRef.current === 'listening') {
      audioLevelRef.current = computePcm16Rms(pcm16k);
    }

    try {
      const exact = new Uint8Array(pcm16k.byteLength);
      exact.set(pcm16k);
      ws.send(exact.buffer);
    } catch {
      // Ignore sends while socket closes.
    }
  }, []);

  // Native PCM16 stream hook — NEVER starts until permission is verified & WS is ready.
  const { stream: micStream } = useAudioStream({
    sampleRate: 16_000,
    channels: 1,
    encoding: 'int16',
    onBuffer: onMicBuffer,
  });
  const micStreamRef = useRef(micStream);
  micStreamRef.current = micStream;

  const stopPlayback = useCallback(() => {
    if (playbackMeterRef.current) {
      clearInterval(playbackMeterRef.current);
      playbackMeterRef.current = null;
    }
    const player = activePlayerRef.current;
    activePlayerRef.current = null;
    if (player) {
      try {
        player.pause();
        player.remove();
      } catch {
        // Ignore already-released native player.
      }
    }
    const file = activeFileRef.current;
    activeFileRef.current = null;
    if (file) {
      try {
        file.delete();
      } catch {
        // Temp cache file already cleaned up.
      }
    }
    ttsChunksRef.current = [];
    if (phaseRef.current === 'speaking') {
      audioLevelRef.current = 0;
    }
  }, []);

  const stopMic = useCallback(() => {
    if (!micStartedRef.current) return;
    micStartedRef.current = false;
    try {
      micStreamRef.current.stop();
    } catch {
      // Ignore already-stopped native stream.
    }
    if (phaseRef.current === 'listening') {
      audioLevelRef.current = 0;
    }
  }, []);

  const configureAudioRouting = useCallback(async (routeSpeaker: boolean) => {
    try {
      await setAudioModeAsync({
        playsInSilentMode: true,
        allowsRecording: true,
        shouldRouteThroughEarpiece: !routeSpeaker,
        interruptionMode: 'doNotMix',
        shouldPlayInBackground: false,
      });
    } catch {
      // Non-fatal on simulators or restricted hardware.
    }
  }, []);

  const playAccumulatedTts = useCallback(async () => {
    const chunks = ttsChunksRef.current;
    ttsChunksRef.current = [];
    if (chunks.length === 0) {
      if (phaseRef.current === 'speaking') setPhase('listening');
      return;
    }

    let totalBytes = 0;
    for (const c of chunks) totalBytes += c.byteLength;
    if (totalBytes < 4) {
      if (phaseRef.current === 'speaking') setPhase('listening');
      return;
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of chunks) {
      combined.set(c, offset);
      offset += c.byteLength;
    }

    stopPlayback();

    const envelope = buildPcm16AmplitudeEnvelope(combined, 24_000, 40);
    const wavBytes = encodePcm16MonoWav(combined, 24_000);
    const file = new File(Paths.cache, `kortix_voice_${Date.now()}.wav`);

    try {
      file.write(wavBytes);
      activeFileRef.current = file;
      await configureAudioRouting(speakerOnRef.current);

      const player = createAudioPlayer({ uri: file.uri });
      player.volume = 1.0;
      activePlayerRef.current = player;
      setPhase('speaking');

      const sub = player.addListener('playbackStatusUpdate', (status) => {
        if (status.didJustFinish) {
          sub.remove();
          if (activePlayerRef.current === player) {
            stopPlayback();
            if (phaseRef.current === 'speaking') {
              setPhase('listening');
            }
          }
        }
      });

      playbackMeterRef.current = setInterval(() => {
        if (activePlayerRef.current !== player) return;
        const idx = Math.floor((player.currentTime * 1000) / 40);
        audioLevelRef.current = idx >= 0 && idx < envelope.length ? envelope[idx]! : 0;
      }, 40);

      player.play();
    } catch {
      stopPlayback();
      if (phaseRef.current === 'speaking') setPhase('listening');
    }
  }, [configureAudioRouting, stopPlayback]);

  const notifyServerEnd = useCallback(
    async (callId: string) => {
      if (!projectId || !sessionId) return;
      try {
        const { httpBase } = resolveMobileApiUrls();
        const url = `${httpBase}/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/voice/${encodeURIComponent(callId)}/end`;
        const req = await authenticatedRequest(url).catch(() => null);
        if (!req) return;
        await fetch(req.url, {
          method: 'POST',
          headers: req.headers,
        }).catch(() => {});
      } catch {
        // Best-effort cleanup.
      }
    },
    [projectId, sessionId],
  );

  // Pause microphone cleanly if the app moves to background, resume on return.
  useEffect(() => {
    if (!active) return;
    const sub = AppState.addEventListener('change', (next) => {
      const isNowActive = next === 'active';
      appActiveRef.current = isNowActive;
      if (!isNowActive) {
        stopMic();
        stopPlayback();
      } else if (wsRef.current?.readyState === WebSocket.OPEN && !mutedRef.current && !micStartedRef.current) {
        void micStreamRef.current
          .start()
          .then(() => {
            micStartedRef.current = true;
          })
          .catch(() => {});
      }
    });
    return () => sub.remove();
  }, [active, stopMic, stopPlayback]);

  // Main call lifecycle effect.
  useEffect(() => {
    if (!active) return;

    if (sessionError) {
      setError(sessionError);
      setPhase('error');
      return;
    }

    if (preparingSession && !sessionId) {
      setError(null);
      setPermissionNotice(null);
      setPhase('connecting');
      return;
    }

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTries = 0;

    const teardown = (releaseServer: boolean) => {
      clearTimeout(reconnectTimer);
      stopMic();
      stopPlayback();
      audioLevelRef.current = 0;
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'end' }));
          }
          ws.close(1000, 'closed');
        } catch {}
      }
      const activeId = callIdRef.current;
      callIdRef.current = null;
      if (releaseServer && activeId) {
        void notifyServerEnd(activeId);
      }
      resetAudioMode();
    };

    const connect = async (isReconnect: boolean) => {
      if (disposed) return;
      const ar = isArRef.current;
      if (!projectId || !sessionId) {
        setError({
          code: 'NO_SESSION',
          message: ar ? 'تعذر بدء الجلسة الصوتية. حاول مرة أخرى.' : 'Could not bind a session for live voice.',
          retryable: Boolean(onRetrySession),
        });
        setPhase('error');
        return;
      }

      setError(null);
      setPermissionNotice(null);
      setPhase(isReconnect ? 'reconnecting' : 'connecting');

      // 1) Request OS microphone permission BEFORE opening server resources.
      const perm = await requestRecordingPermissionsAsync().catch(() => ({ granted: false }));
      if (disposed) return;
      if (!perm.granted) {
        setPhase('permission_denied');
        setError({
          code: 'MIC_PERMISSION_DENIED',
          message: ar
            ? 'مطلوب إذن الميكروفون لبدء المحادثة الصوتية المباشرة.'
            : 'Microphone permission is required for live voice conversation.',
          retryable: true,
        });
        return;
      }

      // 2) Authenticate with Kortix API via @kortix/sdk and reserve server-side HUMAIN Voice session.
      const { httpBase, wsOrigin } = resolveMobileApiUrls();
      const startUrl = `${httpBase}/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/voice/start`;
      const authReq = await authenticatedRequest(startUrl).catch(() => null);
      if (disposed) return;
      if (!authReq) {
        setError({
          code: 'AUTH_REQUIRED',
          message: ar ? 'يرجى تسجيل الدخول مجددًا لاستخدام الصوت المباشر.' : 'Please sign in again to use live voice.',
          retryable: false,
        });
        setPhase('error');
        return;
      }

      let startPayload: {
        call_id: string;
        ticket: string;
        ws_path: string;
        voices: MobileVoiceProfile[];
        voice_id: string | null;
        emotion?: string;
      };

      try {
        const res = await fetch(authReq.url, {
          method: 'POST',
          headers: {
            ...authReq.headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            agent: agentName ?? undefined,
            language: languageRef.current,
            voice_id: voiceIdRef.current ?? undefined,
            emotion: emotionRef.current,
            replace_existing: true,
          }),
        });
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
          const code = typeof body.code === 'string' ? body.code : `HTTP_${res.status}`;
          const message =
            res.status === 404
              ? ar
                ? 'خادم Kortix المتصل لم ينشر مسار الصوت المباشر (/voice/start) بعد.'
                : 'The connected Kortix API server has not deployed the live voice endpoint yet.'
              : res.status === 503
                ? ar
                  ? 'خدمة HUMAIN Voice غير مهيأة على الخادم بعد (مفتاح HUMAIN_VOICE_API_KEY مطلوب على الخادم).'
                  : 'HUMAIN Voice is not configured on the server yet (server-side HUMAIN_VOICE_API_KEY required).'
                : res.status === 402
                  ? ar
                    ? 'الرصيد غير كافٍ. أضف رصيدًا للمتابعة.'
                    : 'Credits are exhausted. Add credits to continue.'
                  : res.status === 429
                    ? ar
                      ? 'عدد محاولات الاتصال الصوتي مرتفع. انتظر لحظة ثم حاول مجددًا.'
                      : 'Too many voice call attempts. Please wait a moment.'
                    : typeof body.error === 'string'
                      ? body.error
                      : ar
                        ? 'تعذر بدء المكالمة الصوتية.'
                        : 'Could not start live voice call.';
          setError({ code, message, retryable: res.status >= 500 || res.status === 429 || res.status === 404 });
          setPhase('error');
          return;
        }
        startPayload = body as unknown as typeof startPayload;
      } catch (err) {
        if (disposed) return;
        setError({
          code: 'NETWORK_ERROR',
          message:
            err instanceof Error
              ? err.message
              : ar
                ? 'تعذر الاتصال بخادم الصوت المباشر.'
                : 'Network error connecting to live voice.',
          retryable: true,
        });
        setPhase('error');
        return;
      }

      if (disposed) {
        void notifyServerEnd(startPayload.call_id);
        return;
      }

      callIdRef.current = startPayload.call_id;
      setVoices(startPayload.voices ?? []);
      if (startPayload.voice_id) {
        voiceIdRef.current = startPayload.voice_id;
        setVoiceIdState(startPayload.voice_id);
      }
      const startEmotion = normalizeMobileVoiceEmotion(startPayload.emotion);
      if (startEmotion) {
        emotionRef.current = startEmotion;
        setEmotionState(startEmotion);
      }

      // 3) Connect full-duplex /v1/voice/ws with first-frame opaque ticket auth.
      const ws = new WebSocket(`${wsOrigin}${startPayload.ws_path}`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) {
          ws.close(1000);
          return;
        }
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
          ttsChunksRef.current.push(new Uint8Array(event.data));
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
              setVoices(msg.voices as MobileVoiceProfile[]);
            }
            if (typeof msg.voice_id === 'string' && msg.voice_id) {
              voiceIdRef.current = msg.voice_id;
              setVoiceIdState(msg.voice_id);
            }
            const readyEmotion = normalizeMobileVoiceEmotion(msg.emotion);
            if (readyEmotion) {
              emotionRef.current = readyEmotion;
              setEmotionState(readyEmotion);
            }
            await configureAudioRouting(speakerOnRef.current);
            if (disposed || wsRef.current !== ws) return;
            try {
              await micStreamRef.current.start();
              micStartedRef.current = true;
            } catch {
              teardown(true);
              setError({
                code: 'MIC_START_FAILED',
                message: 'Could not start the microphone stream on this device.',
                retryable: true,
              });
              setPhase('error');
              return;
            }
            setConnectedAt((prev) => prev ?? Date.now());
            setPhase('listening');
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
            const updatedEmotion = normalizeMobileVoiceEmotion(msg.emotion);
            if (updatedEmotion) {
              emotionRef.current = updatedEmotion;
              setEmotionState(updatedEmotion);
            }
            return;
          }
          case 'state': {
            const st = msg.state;
            if (st === 'listening' || st === 'thinking' || st === 'speaking' || st === 'error') {
              // Avoid cutting off local WAV playback early when server finishes streaming bytes
              if (st === 'listening' && activePlayerRef.current?.playing) return;
              setPhase(st);
            }
            return;
          }
          case 'transcript': {
            const role = msg.role === 'assistant' ? 'assistant' : 'user';
            const text = typeof msg.text === 'string' ? msg.text : '';
            const turnId = typeof msg.turn_id === 'string' ? msg.turn_id : `${Date.now()}`;
            const isFinal = Boolean(msg.is_final);
            setTranscript((prev) => upsertMobileTranscript(prev, { role, turnId, text, isFinal }));
            return;
          }
          case 'audio_end': {
            void playAccumulatedTts();
            return;
          }
          case 'audio_clear': {
            stopPlayback();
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
            if (!retryable) setPhase('error');
            return;
          }
          case 'closed': {
            teardown(false);
            setPhase('ended');
            return;
          }
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        if (disposed || wsRef.current !== ws) return;
        const wasLive = phaseRef.current === 'listening' || phaseRef.current === 'thinking' || phaseRef.current === 'speaking';
        teardown(false);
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
              message: isArRef.current ? 'انقطع الاتصال الصوتي.' : 'Voice connection lost.',
              retryable: true,
            },
        );
        setPhase('error');
      };
    };

    void connect(false);

    return () => {
      disposed = true;
      teardown(true);
    };
  }, [
    active,
    projectId,
    sessionId,
    agentName,
    preparingSession,
    sessionError,
    onRetrySession,
    attempt,
    configureAudioRouting,
    notifyServerEnd,
    playAccumulatedTts,
    stopMic,
    stopPlayback,
  ]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (next) {
      audioLevelRef.current = 0;
    }
  }, []);

  const toggleSpeaker = useCallback(() => {
    const next = !speakerOnRef.current;
    speakerOnRef.current = next;
    setSpeakerOn(next);
    void configureAudioRouting(next);
  }, [configureAudioRouting]);

  const interrupt = useCallback(() => {
    stopPlayback();
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'barge_in' }));
    }
    setPhase('listening');
  }, [stopPlayback]);

  const commitTurn = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'commit' }));
    }
  }, []);

  const setLanguage = useCallback((next: MobileVoiceLanguage) => {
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

  const setEmotion = useCallback((next: MobileVoiceEmotion) => {
    emotionRef.current = next;
    setEmotionState(next);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'config', emotion: next }));
    }
  }, []);

  const openSystemSettings = useCallback(() => {
    void Linking.openSettings().catch(() => {});
  }, []);

  const retry = useCallback(() => {
    setError(null);
    if (!sessionId && onRetrySession) {
      onRetrySession();
      return;
    }
    setAttempt((n) => n + 1);
  }, [sessionId, onRetrySession]);

  const endCall = useCallback(() => {
    stopMic();
    stopPlayback();
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'end' }));
        }
        ws.close(1000, 'user ended');
      } catch {}
    }
    const activeId = callIdRef.current;
    callIdRef.current = null;
    if (activeId) {
      void notifyServerEnd(activeId);
    }
    resetAudioMode();
    setPhase('ended');
  }, [notifyServerEnd, stopMic, stopPlayback]);

  return {
    phase,
    orbState: mapMobilePhaseToOrbState(phase, muted),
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
    commitTurn,
    openSystemSettings,
    retry,
    endCall,
  };
}
