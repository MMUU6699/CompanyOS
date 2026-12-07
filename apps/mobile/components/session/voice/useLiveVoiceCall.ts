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
  applyPcm16EdgeFade,
  buildPcm16AmplitudeEnvelope,
  computePcm16Rms,
  encodePcm16MonoWav,
  resamplePcm16ToMono16k,
  takeProgressivePcmChunk,
  upsertMobileTranscript,
  type MobileOrbState,
  type MobileSpokenProgress,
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

export interface MobileVoiceToolActivity {
  active: boolean;
  toolName: string | null;
  status: string;
}

interface QueuedAudioClip {
  pcm: Uint8Array;
  segmentIndex: number;
}

interface PreparedAudioClip {
  generation: number;
  segmentIndex: number;
  player: AudioPlayer;
  file: File;
  envelope: Float32Array;
  expectedDurationMs: number;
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

const MOBILE_CONNECT_TIMEOUT_MS = 15_000;
const MOBILE_THINKING_TIMEOUT_MS = 55_000;
const MOBILE_THINKING_HARD_CAP_MS = 125_000;
const MOBILE_ECHO_COOLDOWN_MS = 350;
// 24 kHz mono PCM16 = 48,000 bytes/sec. Start playback after ~300 ms buffered
// instead of waiting 1.8 s for an entire sentence to finish synthesizing.
const INITIAL_PLAYBACK_BYTES = 14_400;
// Subsequent streaming clips while already speaking (~800 ms) keep transitions
// smooth and native player churn minimal.
const STREAM_CHUNK_BYTES = 38_400;

export function localizeMobileVoiceError(code: string, fallback: string, isAr: boolean): string {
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
    case 'CREDITS_EXHAUSTED':
      return 'الرصيد غير كافٍ. أضف رصيدًا للمتابعة.';
    case 'RATE_LIMIT_EXCEEDED':
      return 'عدد المحاولات مرتفع. انتظر لحظة ثم حاول مجددًا.';
    case 'MIC_START_FAILED':
      return 'تعذر تشغيل الميكروفون على هذا الجهاز.';
    case 'AUDIO_PLAYBACK_FAILED':
      return 'تعذر تشغيل الرد الصوتي على هذا الجهاز.';
    default:
      return fallback;
  }
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let totalBytes = 0;
  for (const c of chunks) totalBytes += c.byteLength;
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return combined;
}

function toBinaryUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function releasePreparedClip(prepared: PreparedAudioClip | null): void {
  if (!prepared) return;
  try {
    prepared.player.pause();
    prepared.player.remove();
  } catch {
    // Ignore already-released native player.
  }
  try {
    prepared.file.delete();
  } catch {
    // Temp cache file already cleaned up.
  }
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
  const [activeTool, setActiveTool] = useState<MobileVoiceToolActivity | null>(null);
  const [spokenProgress, setSpokenProgress] = useState<MobileSpokenProgress | null>(null);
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
  const onRetrySessionRef = useRef(onRetrySession);
  onRetrySessionRef.current = onRetrySession;
  const effectiveAr = () => isArRef.current || languageRef.current === 'ar';
  const phaseRef = useRef<MobileVoicePhase>('connecting');
  phaseRef.current = phase;
  const wsRef = useRef<WebSocket | null>(null);
  const callIdRef = useRef<string | null>(null);
  const appActiveRef = useRef(AppState.currentState === 'active');

  // Progressive double-buffered FIFO playback queue for streamed 24 kHz PCM16 Nebula TTS chunks
  const pendingSentencePcmRef = useRef<Uint8Array[]>([]);
  const playbackQueueRef = useRef<QueuedAudioClip[]>([]);
  const nextPreparedRef = useRef<PreparedAudioClip | null>(null);
  const playbackGenerationRef = useRef(0);
  const currentIncomingSegmentRef = useRef(0);
  const activeTurnIdRef = useRef<string | null>(null);
  const playingTtsRef = useRef(false);
  const serverAudioDoneRef = useRef(true);
  const echoCooldownUntilRef = useRef(0);
  const wavSeqRef = useRef(0);

  const activePlayerRef = useRef<AudioPlayer | null>(null);
  const activeFileRef = useRef<File | null>(null);
  const playbackMeterRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const playbackWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const thinkingWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const thinkingHardWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const micStartedRef = useRef(false);

  const clearThinkingWatchdogs = useCallback(() => {
    if (thinkingWatchdogRef.current) {
      clearTimeout(thinkingWatchdogRef.current);
      thinkingWatchdogRef.current = null;
    }
    if (thinkingHardWatchdogRef.current) {
      clearTimeout(thinkingHardWatchdogRef.current);
      thinkingHardWatchdogRef.current = null;
    }
  }, []);

  const clearStageWatchdogs = useCallback(() => {
    if (connectWatchdogRef.current) {
      clearTimeout(connectWatchdogRef.current);
      connectWatchdogRef.current = null;
    }
    clearThinkingWatchdogs();
  }, [clearThinkingWatchdogs]);

  const clearCurrentPlayer = useCallback(() => {
    if (playbackMeterRef.current) {
      clearInterval(playbackMeterRef.current);
      playbackMeterRef.current = null;
    }
    if (playbackWatchdogRef.current) {
      clearTimeout(playbackWatchdogRef.current);
      playbackWatchdogRef.current = null;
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
  }, []);

  const stopPlayback = useCallback(() => {
    playbackGenerationRef.current += 1;
    clearCurrentPlayer();
    releasePreparedClip(nextPreparedRef.current);
    nextPreparedRef.current = null;
    pendingSentencePcmRef.current = [];
    playbackQueueRef.current = [];
    playingTtsRef.current = false;
    serverAudioDoneRef.current = true;
    audioLevelRef.current = 0;
  }, [clearCurrentPlayer]);

  const onMicBuffer = useCallback((buffer: AudioStreamBuffer) => {
    if (!appActiveRef.current || mutedRef.current) {
      if (phaseRef.current === 'listening') audioLevelRef.current = 0;
      return;
    }
    // Android `expo-audio` AudioRecord uses `AudioSource.MIC` without hardware AEC.
    // Gate mic streaming during thinking/speaking + echo cooldown so loudspeaker
    // TTS output is never fed back into HUMAIN ASR as self-interruption.
    if (
      phaseRef.current === 'thinking' ||
      phaseRef.current === 'speaking' ||
      playingTtsRef.current ||
      Date.now() < echoCooldownUntilRef.current
    ) {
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

  const prepareClipPlayer = useCallback((clip: QueuedAudioClip, generation: number): PreparedAudioClip | null => {
    if (clip.pcm.byteLength < 4 || generation !== playbackGenerationRef.current) return null;
    const smoothed = applyPcm16EdgeFade(clip.pcm, 24_000, 4);
    const envelope = buildPcm16AmplitudeEnvelope(smoothed, 24_000, 40);
    const wavBytes = encodePcm16MonoWav(smoothed, 24_000);
    wavSeqRef.current += 1;
    const file = new File(Paths.cache, `kortix_voice_${Date.now()}_${wavSeqRef.current}.wav`);
    try {
      file.write(wavBytes);
      const player = createAudioPlayer({ uri: file.uri });
      player.volume = 1.0;
      const expectedDurationMs = Math.round((smoothed.byteLength / 2 / 24_000) * 1000);
      return {
        generation,
        segmentIndex: clip.segmentIndex,
        player,
        file,
        envelope,
        expectedDurationMs,
      };
    } catch {
      try {
        file.delete();
      } catch {}
      return null;
    }
  }, []);

  const prestageNextClip = useCallback(() => {
    if (nextPreparedRef.current || playbackQueueRef.current.length === 0) return;
    const gen = playbackGenerationRef.current;
    const nextClip = playbackQueueRef.current.shift();
    if (!nextClip) return;
    const prepared = prepareClipPlayer(nextClip, gen);
    if (prepared && gen === playbackGenerationRef.current) {
      nextPreparedRef.current = prepared;
    } else if (prepared) {
      releasePreparedClip(prepared);
    }
  }, [prepareClipPlayer]);

  const drainPlaybackQueue = useCallback(() => {
    if (activePlayerRef.current) {
      prestageNextClip();
      return;
    }

    const gen = playbackGenerationRef.current;
    let prepared: PreparedAudioClip | null = null;
    if (nextPreparedRef.current) {
      const staged = nextPreparedRef.current;
      nextPreparedRef.current = null;
      if (staged.generation === gen) {
        prepared = staged;
      } else {
        releasePreparedClip(staged);
      }
    }

    while (!prepared && playbackQueueRef.current.length > 0) {
      const nextClip = playbackQueueRef.current.shift()!;
      if (nextClip.pcm.byteLength < 4) continue;
      prepared = prepareClipPlayer(nextClip, gen);
    }

    if (!prepared) {
      if (serverAudioDoneRef.current) {
        playingTtsRef.current = false;
        echoCooldownUntilRef.current = Date.now() + MOBILE_ECHO_COOLDOWN_MS;
        audioLevelRef.current = 0;
        setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
        if (phaseRef.current === 'speaking') {
          setPhase('listening');
        }
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          try {
            wsRef.current.send(JSON.stringify({ type: 'playback_done' }));
          } catch {}
        }
      } else if (playingTtsRef.current) {
        // Finished speaking a preface while a web search or next TTS chunk is still pending:
        // smoothly return to `thinking` instead of remaining falsely stuck in `speaking`.
        playingTtsRef.current = false;
        audioLevelRef.current = 0;
        if (phaseRef.current === 'speaking') {
          setPhase('thinking');
        }
      }
      return;
    }

    playingTtsRef.current = true;
    clearThinkingWatchdogs();
    setPhase('speaking');
    const segIdx = prepared.segmentIndex;
    setSpokenProgress((prev) => {
      if (!prev) return prev;
      return prev.activeSegmentIndex >= segIdx ? prev : { ...prev, activeSegmentIndex: segIdx };
    });

    const { player, file, envelope, expectedDurationMs } = prepared;
    activeFileRef.current = file;
    activePlayerRef.current = player;

    let finishedClip = false;
    const finishClip = (hadError = false) => {
      if (finishedClip) return;
      finishedClip = true;
      try {
        sub.remove();
      } catch {}
      if (gen !== playbackGenerationRef.current) return;
      if (activePlayerRef.current === player) {
        clearCurrentPlayer();
        if (hadError) {
          setError({
            code: 'AUDIO_PLAYBACK_FAILED',
            message: localizeMobileVoiceError(
              'AUDIO_PLAYBACK_FAILED',
              'Could not play the voice reply on this device.',
              effectiveAr(),
            ),
            retryable: true,
          });
        }
        drainPlaybackQueue();
      }
    };

    const sub = player.addListener('playbackStatusUpdate', (status) => {
      const statusErr = (status as unknown as { error?: unknown }).error;
      if (status.didJustFinish || statusErr) {
        finishClip(Boolean(statusErr));
      }
    });

    playbackWatchdogRef.current = setTimeout(
      () => finishClip(false),
      Math.max(4_500, expectedDurationMs + 3_500),
    );

    playbackMeterRef.current = setInterval(() => {
      if (activePlayerRef.current !== player) return;
      const idx = Math.floor((player.currentTime * 1000) / 40);
      audioLevelRef.current = idx >= 0 && idx < envelope.length ? envelope[idx]! : 0;
    }, 40);

    try {
      player.play();
      // Pre-stage the next queued clip immediately while this clip plays.
      prestageNextClip();
    } catch {
      finishClip(true);
    }
  }, [clearCurrentPlayer, clearThinkingWatchdogs, prepareClipPlayer, prestageNextClip]);

  const enqueueIncomingPcm = useCallback(
    (pcm: Uint8Array) => {
      if (pcm.byteLength === 0) return;
      const copy = new Uint8Array(pcm.byteLength);
      copy.set(pcm);
      pendingSentencePcmRef.current.push(copy);
      serverAudioDoneRef.current = false;

      // Flush progressively once the low-latency pre-buffer fills — no waiting
      // for `audio_sentence_end`!
      while (true) {
        const threshold =
          playingTtsRef.current || activePlayerRef.current || playbackQueueRef.current.length > 0
            ? STREAM_CHUNK_BYTES
            : INITIAL_PLAYBACK_BYTES;
        const slice = takeProgressivePcmChunk(pendingSentencePcmRef.current, threshold);
        if (!slice) break;
        playbackQueueRef.current.push({
          pcm: slice,
          segmentIndex: currentIncomingSegmentRef.current,
        });
      }

      if (playbackQueueRef.current.length > 0) {
        drainPlaybackQueue();
      }
    },
    [drainPlaybackQueue],
  );

  const flushPendingSentenceToQueue = useCallback(
    (isTurnEnd: boolean) => {
      if (pendingSentencePcmRef.current.length > 0) {
        const merged = concatUint8Arrays(pendingSentencePcmRef.current);
        pendingSentencePcmRef.current = [];
        if (merged.byteLength >= 4) {
          playbackQueueRef.current.push({
            pcm: merged,
            segmentIndex: currentIncomingSegmentRef.current,
          });
        }
      }
      if (isTurnEnd) {
        serverAudioDoneRef.current = true;
      }
      drainPlaybackQueue();
    },
    [drainPlaybackQueue],
  );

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
      clearStageWatchdogs();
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

    const handleThinkingTimeout = () => {
      if (disposed || phaseRef.current !== 'thinking') return;
      clearThinkingWatchdogs();
      setActiveTool(null);
      const ar = effectiveAr();
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'barge_in' }));
        } catch {}
      }
      setError({
        code: 'AGENT_TURN_TIMEOUT',
        message: localizeMobileVoiceError(
          'AGENT_TURN_TIMEOUT',
          'The assistant took too long to respond. Please try again.',
          ar,
        ),
        retryable: true,
      });
      setPhase('listening');
    };

    const armThinkingWatchdog = (resetHardCap = true) => {
      if (thinkingWatchdogRef.current) clearTimeout(thinkingWatchdogRef.current);
      thinkingWatchdogRef.current = setTimeout(handleThinkingTimeout, MOBILE_THINKING_TIMEOUT_MS);
      if (resetHardCap || !thinkingHardWatchdogRef.current) {
        if (thinkingHardWatchdogRef.current) clearTimeout(thinkingHardWatchdogRef.current);
        thinkingHardWatchdogRef.current = setTimeout(handleThinkingTimeout, MOBILE_THINKING_HARD_CAP_MS);
      }
    };

    const connect = async (isReconnect: boolean) => {
      if (disposed) return;
      const ar = effectiveAr();
      if (!projectId || !sessionId) {
        setError({
          code: 'NO_SESSION',
          message: ar ? 'تعذر بدء الجلسة الصوتية. حاول مرة أخرى.' : 'Could not bind a session for live voice.',
          retryable: Boolean(onRetrySessionRef.current),
        });
        setPhase('error');
        return;
      }

      setError(null);
      setPermissionNotice(null);
      setActiveTool(null);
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

      connectWatchdogRef.current = setTimeout(() => {
        if (disposed || wsRef.current !== ws) return;
        teardown(true);
        setError({
          code: 'VOICE_CONNECT_TIMEOUT',
          message: localizeMobileVoiceError(
            'VOICE_CONNECT_TIMEOUT',
            'Timed out connecting to live voice. Please try again.',
            effectiveAr(),
          ),
          retryable: true,
        });
        setPhase('error');
      }, MOBILE_CONNECT_TIMEOUT_MS);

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

        const bin = toBinaryUint8Array(event.data);
        if (bin) {
          if (bin.byteLength > 0) {
            clearThinkingWatchdogs();
            enqueueIncomingPcm(bin);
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
            if (connectWatchdogRef.current) {
              clearTimeout(connectWatchdogRef.current);
              connectWatchdogRef.current = null;
            }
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
                message: localizeMobileVoiceError(
                  'MIC_START_FAILED',
                  'Could not start the microphone stream on this device.',
                  effectiveAr(),
                ),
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
          case 'tool_state': {
            const active = Boolean(msg.active);
            const toolName = typeof msg.tool_name === 'string' && msg.tool_name ? msg.tool_name : null;
            const status = typeof msg.status === 'string' ? msg.status : active ? 'running' : 'completed';
            if (active) {
              setActiveTool({ active: true, toolName, status });
              if (!playingTtsRef.current && !activePlayerRef.current) {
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
            currentIncomingSegmentRef.current = idx;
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
              currentIncomingSegmentRef.current = 0;
              setError(null);
              setActiveTool(null);
              setSpokenProgress({ turnId, activeSegmentIndex: -1, segments: [], audioDone: false });
              serverAudioDoneRef.current = false;
              armThinkingWatchdog(true);
              setPhase('thinking');
              return;
            }
            if (st === 'speaking') {
              // Speaking is tied strictly to real local AudioPlayer playback.
              // Do not flip prematurely while waiting for initial audio bytes.
              if (playingTtsRef.current && activePlayerRef.current && phaseRef.current !== 'speaking') {
                clearThinkingWatchdogs();
                setPhase('speaking');
              }
              return;
            }
            if (st === 'listening') {
              clearThinkingWatchdogs();
              setActiveTool(null);
              serverAudioDoneRef.current = true;
              // Never cut off local WAV queue playback early when server finishes streaming bytes.
              if (
                playingTtsRef.current ||
                activePlayerRef.current ||
                nextPreparedRef.current ||
                playbackQueueRef.current.length > 0 ||
                pendingSentencePcmRef.current.length > 0
              ) {
                return;
              }
              setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
              setPhase('listening');
              return;
            }
            if (st === 'error') {
              clearStageWatchdogs();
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
            setTranscript((prev) => upsertMobileTranscript(prev, { role, turnId, text, isFinal }));
            return;
          }
          case 'audio_sentence_end': {
            flushPendingSentenceToQueue(false);
            return;
          }
          case 'audio_end': {
            flushPendingSentenceToQueue(true);
            return;
          }
          case 'audio_clear': {
            stopPlayback();
            setActiveTool(null);
            setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
            return;
          }
          case 'permission_required': {
            clearThinkingWatchdogs();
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
            clearStageWatchdogs();
            setActiveTool(null);
            serverAudioDoneRef.current = true;
            const code = typeof msg.code === 'string' ? msg.code : 'VOICE_ERROR';
            const rawMsg = typeof msg.message === 'string' ? msg.message : 'Voice call encountered an error.';
            const retryable = Boolean(msg.retryable);
            setError({
              code,
              message: localizeMobileVoiceError(code, rawMsg, effectiveAr()),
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
            teardown(false);
            setActiveTool(null);
            setPhase('ended');
            return;
          }
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        if (disposed || wsRef.current !== ws) return;
        const wasLive =
          phaseRef.current === 'listening' ||
          phaseRef.current === 'thinking' ||
          phaseRef.current === 'speaking';
        teardown(false);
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
    attempt,
    clearStageWatchdogs,
    clearThinkingWatchdogs,
    configureAudioRouting,
    enqueueIncomingPcm,
    flushPendingSentenceToQueue,
    notifyServerEnd,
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
    clearThinkingWatchdogs();
    stopPlayback();
    setActiveTool(null);
    setSpokenProgress((prev) => (prev ? { ...prev, audioDone: true } : prev));
    echoCooldownUntilRef.current = 0;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'barge_in' }));
    }
    setPhase('listening');
  }, [clearThinkingWatchdogs, stopPlayback]);

  const commitTurn = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'commit' }));
    }
  }, []);

  const setLanguage = useCallback((next: MobileVoiceLanguage) => {
    languageRef.current = next;
    setLanguageState(next);
    // Clear any transient error when the user adjusts voice language cleanly.
    setError((prev) => (prev?.retryable ? null : prev));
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
    if (!sessionId && onRetrySessionRef.current) {
      onRetrySessionRef.current();
      return;
    }
    setAttempt((n) => n + 1);
  }, [sessionId]);

  const endCall = useCallback(() => {
    clearStageWatchdogs();
    stopMic();
    stopPlayback();
    setActiveTool(null);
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
  }, [clearStageWatchdogs, notifyServerEnd, stopMic, stopPlayback]);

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
    activeTool,
    spokenProgress,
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
