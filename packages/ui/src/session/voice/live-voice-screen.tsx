'use client';

/**
 * Full-screen calm Live Voice conversation screen for Web.
 *
 * Uses Kortix theme tokens, centered MIT `ParticlesOrb` reactive to real
 * microphone & Nebula TTS playback levels, truthful connection/speech states,
 * clean partial/final transcript, language/voice picker (Arabic/English/Auto),
 * speaker toggle, central mic mute/interrupt, and instant cleanup on hang-up.
 */

import {
  ArrowClockwiseIcon,
  MicrophoneIcon,
  MicrophoneSlashIcon,
  SlidersHorizontalIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { AgentMark, agentDisplayName } from '../../internal/components/agent-mark';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { callTime } from './call-ring';
import { ParticlesOrb } from './particles-orb';
import {
  LIVE_VOICE_EMOTIONS,
  useLiveVoiceSession,
  type LiveVoiceEmotion,
  type LiveVoicePhase,
} from './use-live-voice-session';

const PHASE_LABEL: Record<LiveVoicePhase, string> = {
  connecting: 'Connecting…',
  listening: 'Listening',
  thinking: 'Thinking…',
  speaking: 'Speaking',
  reconnecting: 'Reconnecting…',
  permission_denied: 'Microphone access needed',
  error: 'Connection issue',
  ended: 'Call ended',
};

const DIALECT_LABELS: Record<string, string> = {
  ars: 'Saudi (ars)',
  apc: 'Levantine (apc)',
  arz: 'Egyptian (arz)',
  ary: 'Moroccan (ary)',
};

const DIALECT_ORDER = ['ars', 'apc', 'arz', 'ary'] as const;

const EMOTION_LABELS: Record<LiveVoiceEmotion, string> = {
  neutral: 'Neutral',
  happy: 'Happy',
  sad: 'Sad',
  angry: 'Angry',
  fearful: 'Fearful',
  surprised: 'Surprised',
  whisper: 'Whisper',
};

function formatWebVoiceLabel(label: string): string {
  const clean = label.trim().replace(/^mul_/i, '').replace(/[_-]+/g, ' ');
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : label;
}

export interface LiveVoiceScreenProps {
  projectId: string;
  sessionId: string;
  agent?: string | null;
  onClose: () => void;
}

export function LiveVoiceScreen({ projectId, sessionId, agent, onClose }: LiveVoiceScreenProps) {
  const voice = useLiveVoiceSession({
    projectId,
    sessionId,
    agent,
    active: true,
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selectedDialect, setSelectedDialect] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const isDark =
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : true;

  useEffect(() => {
    if (!voice.connectedAt || voice.phase === 'ended' || voice.phase === 'error') return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [voice.connectedAt, voice.phase]);

  // Escape ends the voice screen cleanly.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        voice.endCall();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [voice, onClose]);

  const displayName = agent ? agentDisplayName(agent) : 'Kortix';
  const statusText =
    voice.muted && voice.phase === 'listening' ? 'Muted' : PHASE_LABEL[voice.phase];

  const activeVoice = voice.voices.find((v) => v.id === voice.voiceId) ?? null;
  const availableDialects = [
    ...DIALECT_ORDER.filter((d) => voice.voices.some((v) => v.dialect?.toLowerCase() === d)),
    ...Array.from(
      new Set(
        voice.voices
          .map((v) => v.dialect?.toLowerCase())
          .filter(
            (d): d is string =>
              typeof d === 'string' && d.length > 0 && !(DIALECT_ORDER as readonly string[]).includes(d),
          ),
      ),
    ),
  ];
  const effectiveDialect =
    activeVoice?.dialect?.toLowerCase() ??
    (selectedDialect && availableDialects.includes(selectedDialect) ? selectedDialect : availableDialects[0] ?? null);
  const dialectVoices = effectiveDialect
    ? voice.voices.filter((v) => v.dialect?.toLowerCase() === effectiveDialect)
    : voice.voices;
  const availableEmotions = (
    activeVoice?.emotions?.filter((e): e is LiveVoiceEmotion =>
      (LIVE_VOICE_EMOTIONS as readonly string[]).includes(e),
    ) ?? []
  ).length > 0
    ? (activeVoice!.emotions!.filter((e): e is LiveVoiceEmotion =>
        (LIVE_VOICE_EMOTIONS as readonly string[]).includes(e),
      ) as LiveVoiceEmotion[])
    : [...LIVE_VOICE_EMOTIONS];

  const handleHangUp = () => {
    voice.endCall();
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Live voice call with ${displayName}`}
      className="bg-background text-foreground fixed inset-0 z-50 flex flex-col justify-between px-6 py-5"
    >
      {/* Top calm header */}
      <header className="mx-auto flex w-full max-w-2xl items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {agent ? <AgentMark slug={agent} size={28} label={displayName} /> : null}
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{displayName}</p>
            <p className="text-muted-foreground text-xs tabular-nums">
              {voice.connectedAt ? callTime(now - voice.connectedAt) : 'Live voice'}
            </p>
          </div>
        </div>

        <div className="relative flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setSettingsOpen((v) => !v)}
            aria-expanded={settingsOpen}
            aria-label="Voice, dialect, and tone settings"
            className="rounded-full"
          >
            <SlidersHorizontalIcon className="size-4" />
            <span className="text-xs">{activeVoice ? formatWebVoiceLabel(activeVoice.label) : 'Voice'}</span>
          </Button>

          {settingsOpen ? (
            <div className="bg-popover border-border absolute top-full right-0 z-20 mt-2 w-72 rounded-xl border p-3 shadow-lg">
              <p className="text-muted-foreground mb-2 text-xs font-medium">Speech language</p>
              <div className="grid grid-cols-3 gap-1.5">
                {(['codeswitch', 'ar', 'en'] as const).map((lang) => (
                  <button
                    key={lang}
                    type="button"
                    onClick={() => voice.setLanguage(lang)}
                    className={cn(
                      'rounded-lg px-2 py-1.5 text-xs font-medium transition-colors',
                      voice.language === lang
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-secondary text-foreground hover:bg-secondary/80',
                    )}
                  >
                    {lang === 'codeswitch' ? 'Auto' : lang === 'ar' ? 'عربي' : 'English'}
                  </button>
                ))}
              </div>
              {availableDialects.length > 0 ? (
                <div className="mt-3">
                  <p className="text-muted-foreground mb-1.5 text-xs font-medium">Arabic dialect</p>
                  <div className="flex flex-wrap gap-1.5">
                    {availableDialects.map((dialect) => (
                      <button
                        key={dialect}
                        type="button"
                        onClick={() => {
                          setSelectedDialect(dialect);
                          const match = voice.voices.find((v) => v.dialect?.toLowerCase() === dialect);
                          if (match) voice.setVoiceId(match.id);
                        }}
                        className={cn(
                          'rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                          effectiveDialect === dialect
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-secondary text-foreground hover:bg-secondary/80',
                        )}
                      >
                        {DIALECT_LABELS[dialect] ?? dialect}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {dialectVoices.length > 0 ? (
                <div className="mt-3">
                  <p className="text-muted-foreground mb-1.5 text-xs font-medium">Voice</p>
                  <div className="flex max-h-36 flex-col gap-1 overflow-y-auto">
                    {dialectVoices.map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => voice.setVoiceId(v.id)}
                        className={cn(
                          'flex items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
                          voice.voiceId === v.id
                            ? 'bg-primary text-primary-foreground'
                            : 'hover:bg-secondary text-foreground',
                        )}
                      >
                        <span className="truncate">{formatWebVoiceLabel(v.label)}</span>
                        {v.gender ? <span className="opacity-70">{v.gender}</span> : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="mt-3">
                <p className="text-muted-foreground mb-1.5 text-xs font-medium">Delivery tone</p>
                <div className="flex flex-wrap gap-1.5">
                  {availableEmotions.map((emotionKey) => (
                    <button
                      key={emotionKey}
                      type="button"
                      onClick={() => voice.setEmotion(emotionKey)}
                      className={cn(
                        'rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                        voice.emotion === emotionKey
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-secondary text-foreground hover:bg-secondary/80',
                      )}
                    >
                      {EMOTION_LABELS[emotionKey]}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </header>

      {/* Center hero: ParticlesOrb + truthful status + live transcript */}
      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col items-center justify-center gap-6">
        <div className="relative flex flex-col items-center justify-center">
          <ParticlesOrb
            state={voice.orbState}
            levelRef={voice.audioLevelRef}
            size={268}
            dark={isDark}
            onClick={voice.phase === 'speaking' ? voice.interrupt : undefined}
            ariaLabel={
              voice.phase === 'speaking'
                ? 'Tap to interrupt agent speech'
                : `Voice call status: ${statusText}`
            }
            className={cn(
              'select-none',
              voice.phase === 'speaking' && 'cursor-pointer',
            )}
          />
          <p
            role="status"
            aria-live="polite"
            className="text-muted-foreground mt-2 text-sm font-medium tracking-tight"
          >
            {statusText}
          </p>
        </div>

        {/* Permission notice if the real Kortix agent paused for user approval */}
        {voice.permissionNotice ? (
          <div className="border-border bg-secondary/60 text-foreground max-w-md rounded-xl border px-4 py-2.5 text-center text-xs">
            {voice.permissionNotice}
          </div>
        ) : null}

        {/* Error / permission denied panel */}
        {voice.error ? (
          <div className="border-border bg-secondary/70 flex max-w-md flex-col items-center gap-2.5 rounded-xl border px-4 py-3 text-center">
            <p className="text-foreground text-sm">{voice.error.message}</p>
            {voice.error.retryable ? (
              <Button variant="secondary" size="sm" onClick={voice.retry} className="rounded-full">
                <ArrowClockwiseIcon className="size-3.5" />
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* Live partial / final transcript (deduped by turn_id) */}
        {voice.transcript.length > 0 ? (
          <div className="w-full max-w-lg space-y-2 overflow-y-auto px-2 max-h-36">
            {voice.transcript.slice(-4).map((entry) => (
              <p
                key={entry.id}
                dir="auto"
                className={cn(
                  'text-center text-sm leading-relaxed transition-opacity',
                  entry.role === 'user' ? 'text-muted-foreground' : 'text-foreground',
                  !entry.isFinal && 'opacity-70 italic',
                )}
              >
                <span className="font-medium">
                  {entry.role === 'user' ? 'You' : displayName}:{' '}
                </span>
                {entry.text}
              </p>
            ))}
          </div>
        ) : null}
      </main>

      {/* Bottom calm control cluster (Speaker · Mic Mute · End Call) */}
      <footer className="mx-auto flex w-full max-w-md flex-col items-center gap-4 pb-2">
        <div className="flex w-full items-center justify-center gap-5">
          <Button
            variant={voice.speakerOn ? 'secondary' : 'outline'}
            size="icon"
            onClick={voice.toggleSpeaker}
            aria-label={voice.speakerOn ? 'Mute speaker output' : 'Unmute speaker output'}
            aria-pressed={!voice.speakerOn}
            className="size-12 rounded-full"
          >
            {voice.speakerOn ? (
              <SpeakerHighIcon className="size-5" />
            ) : (
              <SpeakerSlashIcon className="size-5" />
            )}
          </Button>

          <Button
            variant={voice.muted ? 'secondary' : 'default'}
            size="icon"
            onClick={voice.phase === 'speaking' ? voice.interrupt : voice.toggleMute}
            disabled={voice.phase === 'connecting' || voice.phase === 'permission_denied'}
            aria-label={
              voice.phase === 'speaking'
                ? 'Interrupt and speak'
                : voice.muted
                  ? 'Unmute microphone'
                  : 'Mute microphone'
            }
            aria-pressed={voice.muted}
            className="size-14 rounded-full"
          >
            {voice.muted ? (
              <MicrophoneSlashIcon className="size-6" />
            ) : (
              <MicrophoneIcon className="size-6" />
            )}
          </Button>

          <Button
            variant="destructive"
            size="icon"
            onClick={handleHangUp}
            aria-label="End live voice call"
            className="size-12 rounded-full"
          >
            <XIcon weight="bold" className="size-5" />
          </Button>
        </div>
      </footer>
    </div>
  );
}
