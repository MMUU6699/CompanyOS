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
  formatWebVoiceToolStatus,
  splitSpokenTranscript,
  useLiveVoiceSession,
  type LiveVoiceEmotion,
  type LiveVoicePhase,
} from './use-live-voice-session';

const PHASE_LABELS: Record<LiveVoicePhase, { ar: string; en: string }> = {
  connecting: { ar: 'جاري الاتصال…', en: 'Connecting…' },
  listening: { ar: 'أستمع إليك', en: 'Listening' },
  thinking: { ar: 'يفكر…', en: 'Thinking…' },
  speaking: { ar: 'يتحدث', en: 'Speaking' },
  reconnecting: { ar: 'إعادة الاتصال…', en: 'Reconnecting…' },
  permission_denied: { ar: 'مطلوب إذن الميكروفون', en: 'Microphone access needed' },
  error: { ar: 'تعذر الاتصال', en: 'Connection issue' },
  ended: { ar: 'انتهت المكالمة', en: 'Call ended' },
};

const DIALECT_LABELS: Record<string, { ar: string; en: string }> = {
  ars: { ar: 'السعودية', en: 'Saudi' },
  apc: { ar: 'الشامية', en: 'Levantine' },
  arz: { ar: 'المصرية', en: 'Egyptian' },
  ary: { ar: 'المغربية', en: 'Moroccan' },
};

const DIALECT_ORDER = ['ars', 'apc', 'arz', 'ary'] as const;

const EMOTION_LABELS: Record<LiveVoiceEmotion, { ar: string; en: string }> = {
  neutral: { ar: 'طبيعي', en: 'Neutral' },
  happy: { ar: 'سعيد', en: 'Happy' },
  sad: { ar: 'حزين', en: 'Sad' },
  angry: { ar: 'غاضب', en: 'Angry' },
  fearful: { ar: 'خائف', en: 'Fearful' },
  surprised: { ar: 'متفاجئ', en: 'Surprised' },
  whisper: { ar: 'هامس', en: 'Whisper' },
};

const VOICE_NAMES: Record<string, { ar: string; en: string }> = {
  mul_nourah: { ar: 'نورة', en: 'Nourah' },
  mul_abdullah: { ar: 'عبدالله', en: 'Abdullah' },
  mul_sara: { ar: 'سارة', en: 'Sara' },
  mul_abdulaziz: { ar: 'عبدالعزيز', en: 'Abdulaziz' },
  mul_fadi: { ar: 'فادي', en: 'Fadi' },
  mul_yassin: { ar: 'ياسين', en: 'Yassin' },
  mul_youssef: { ar: 'يوسف', en: 'Youssef' },
};

function formatWebVoiceLabel(label: string, isAr: boolean): string {
  const known = VOICE_NAMES[label.trim().toLowerCase()];
  if (known) return isAr ? known.ar : known.en;
  const clean = label.trim().replace(/^mul_/i, '').replace(/[_-]+/g, ' ');
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : label;
}

function formatWebGender(gender: string | undefined, isAr: boolean): string | null {
  const g = gender?.trim().toLowerCase();
  if (g === 'female') return isAr ? 'أنثى' : 'Female';
  if (g === 'male') return isAr ? 'ذكر' : 'Male';
  return null;
}

function computeResponsiveOrbSize(): number {
  if (typeof window === 'undefined') return 228;
  return Math.round(Math.max(176, Math.min(window.innerWidth * 0.56, window.innerHeight * 0.3, 248)));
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
  const [orbSize, setOrbSize] = useState<number>(() => computeResponsiveOrbSize());
  const isDark =
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : true;
  const docIsAr =
    typeof document !== 'undefined' &&
    (document.documentElement.dir === 'rtl' || document.documentElement.lang.toLowerCase().startsWith('ar'));
  const uiAr = docIsAr || voice.language === 'ar';

  useEffect(() => {
    const onResize = () => setOrbSize(computeResponsiveOrbSize());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!voice.connectedAt || voice.phase === 'ended' || voice.phase === 'error') return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [voice.connectedAt, voice.phase]);

  // Escape closes settings first; second Escape ends the voice screen cleanly.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        voice.endCall();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [settingsOpen, voice, onClose]);

  const displayName = agent ? agentDisplayName(agent) : 'Kortix';
  const statusText =
    voice.muted && voice.phase === 'listening'
      ? uiAr
        ? 'الميكروفون مكتوم'
        : 'Muted'
      : voice.phase === 'thinking' && voice.activeTool?.active
        ? formatWebVoiceToolStatus(voice.activeTool.toolName, uiAr)
        : uiAr
          ? PHASE_LABELS[voice.phase].ar
          : PHASE_LABELS[voice.phase].en;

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
    setSettingsOpen(false);
    voice.endCall();
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      dir={uiAr ? 'rtl' : 'ltr'}
      aria-label={uiAr ? `محادثة صوتية مع ${displayName}` : `Live voice call with ${displayName}`}
      className="bg-background text-foreground fixed inset-0 z-50 flex flex-col justify-between px-6 py-5"
    >
      {/* Top calm header */}
      <header className="mx-auto flex w-full max-w-2xl shrink-0 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {agent ? <AgentMark slug={agent} size={28} label={displayName} /> : null}
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{displayName}</p>
            <p className="text-muted-foreground text-xs tabular-nums">
              {voice.connectedAt ? callTime(now - voice.connectedAt) : uiAr ? 'محادثة صوتية مباشرة' : 'Live voice'}
            </p>
          </div>
        </div>

        <Button
          variant={settingsOpen ? 'default' : 'secondary'}
          size="sm"
          onClick={() => setSettingsOpen((v) => !v)}
          aria-expanded={settingsOpen}
          aria-label={uiAr ? 'إعدادات الصوت واللهجة والأسلوب' : 'Voice, dialect, and tone settings'}
          data-testid="live-voice-settings-toggle"
          className="rounded-full"
        >
          <SlidersHorizontalIcon className="size-4" />
          <span className="text-xs">
            {activeVoice ? formatWebVoiceLabel(activeVoice.label, uiAr) : uiAr ? 'إعدادات الصوت' : 'Voice'}
          </span>
        </Button>
      </header>

      {/* Center hero: persistent ParticlesOrb + truthful status + bounded live transcript */}
      <main className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col items-center justify-center gap-4">
        <div className="relative flex shrink-0 flex-col items-center justify-center">
          <div
            data-testid="live-voice-orb-shell"
            className="flex shrink-0 items-center justify-center"
            style={{ width: orbSize, height: orbSize }}
          >
            <ParticlesOrb
              state={voice.orbState}
              levelRef={voice.audioLevelRef}
              size={orbSize}
              dark={isDark}
              onClick={voice.phase === 'speaking' ? voice.interrupt : undefined}
              ariaLabel={
                voice.phase === 'speaking'
                  ? uiAr
                    ? 'اضغط للمقاطعة والتحدث'
                    : 'Tap to interrupt agent speech'
                  : statusText
              }
              className={cn('shrink-0 select-none', voice.phase === 'speaking' && 'cursor-pointer')}
            />
          </div>
          <p
            role="status"
            aria-live="polite"
            data-testid="live-voice-status"
            className="text-muted-foreground mt-2 text-sm font-medium tracking-tight"
          >
            {statusText}
          </p>
        </div>

        {/* Live partial / final transcript (deduped by turn_id; distinguishes spoken vs queued text) */}
        {voice.transcript.length > 0 ? (
          <div
            data-testid="live-voice-transcript"
            className="max-h-32 w-full max-w-lg space-y-2 overflow-y-auto px-2"
          >
            {voice.transcript.slice(-4).map((entry) => {
              const activeSpokenMatch =
                entry.role === 'assistant' &&
                voice.spokenProgress &&
                entry.id === `assistant:${voice.spokenProgress.turnId}` &&
                !voice.spokenProgress.audioDone;
              const split = activeSpokenMatch
                ? splitSpokenTranscript(
                    entry.text,
                    voice.spokenProgress!.segments,
                    voice.spokenProgress!.activeSegmentIndex,
                    false,
                  )
                : null;
              return (
                <p
                  key={entry.id}
                  dir={uiAr ? 'rtl' : 'auto'}
                  className={cn(
                    'text-center text-sm leading-relaxed transition-opacity',
                    entry.role === 'user' ? 'text-muted-foreground' : 'text-foreground',
                    !entry.isFinal && !split && 'opacity-70 italic',
                  )}
                >
                  <bdi className="font-medium">
                    {entry.role === 'user' ? (uiAr ? 'أنت' : 'You') : displayName}
                  </bdi>
                  {': '}
                  {split ? (
                    <bdi>
                      {split.spoken ? (
                        <span data-testid="live-voice-spoken" className="text-foreground">
                          {split.spoken}
                        </span>
                      ) : null}
                      {split.queued ? (
                        <span data-testid="live-voice-queued" className="text-muted-foreground opacity-70">
                          {split.queued}
                        </span>
                      ) : null}
                    </bdi>
                  ) : (
                    <bdi>{entry.text}</bdi>
                  )}
                </p>
              );
            })}
          </div>
        ) : null}
      </main>

      {/* Dedicated non-overlapping banner slot strictly above footer */}
      {voice.permissionNotice || voice.error ? (
        <div
          data-testid="live-voice-banner-slot"
          className="mx-auto mb-3 flex w-full max-w-md shrink-0 flex-col items-center gap-2"
        >
          {voice.permissionNotice ? (
            <div className="border-border bg-secondary/70 text-foreground w-full rounded-xl border px-4 py-2.5 text-center text-xs">
              {voice.permissionNotice}
            </div>
          ) : null}

          {voice.error ? (
            <div
              data-testid="live-voice-error-banner"
              className="border-border bg-card flex w-full flex-col items-center gap-2.5 rounded-xl border px-4 py-3 text-center"
            >
              <p className="text-foreground text-sm">{voice.error.message}</p>
              {voice.error.retryable ? (
                <Button variant="secondary" size="sm" onClick={voice.retry} className="rounded-full">
                  <ArrowClockwiseIcon className="size-3.5" />
                  {uiAr ? 'إعادة المحاولة' : 'Try again'}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Bottom calm control cluster (Speaker · Mic Mute · End Call) */}
      <footer className="mx-auto flex w-full max-w-md shrink-0 flex-col items-center gap-4 pt-2 pb-2">
        <div className="flex w-full items-center justify-center gap-5">
          <Button
            variant={voice.speakerOn ? 'secondary' : 'outline'}
            size="icon"
            onClick={voice.toggleSpeaker}
            aria-label={
              voice.speakerOn
                ? uiAr
                  ? 'كتم مكبر الصوت'
                  : 'Mute speaker output'
                : uiAr
                  ? 'تشغيل مكبر الصوت'
                  : 'Unmute speaker output'
            }
            aria-pressed={!voice.speakerOn}
            data-testid="live-voice-speaker-toggle"
            className="size-12 rounded-full"
          >
            {voice.speakerOn ? <SpeakerHighIcon className="size-5" /> : <SpeakerSlashIcon className="size-5" />}
          </Button>

          <Button
            variant={voice.muted ? 'secondary' : 'default'}
            size="icon"
            onClick={voice.phase === 'speaking' ? voice.interrupt : voice.toggleMute}
            disabled={voice.phase === 'connecting' || voice.phase === 'permission_denied'}
            aria-label={
              voice.phase === 'speaking'
                ? uiAr
                  ? 'مقاطعة والتحدث'
                  : 'Interrupt and speak'
                : voice.muted
                  ? uiAr
                    ? 'إلغاء كتم الميكروفون'
                    : 'Unmute microphone'
                  : uiAr
                    ? 'كتم الميكروفون'
                    : 'Mute microphone'
            }
            aria-pressed={voice.muted}
            data-testid="live-voice-mic-toggle"
            className="size-14 rounded-full"
          >
            {voice.muted ? <MicrophoneSlashIcon className="size-6" /> : <MicrophoneIcon className="size-6" />}
          </Button>

          <Button
            variant="destructive"
            size="icon"
            onClick={handleHangUp}
            aria-label={uiAr ? 'إنهاء المكالمة الصوتية' : 'End live voice call'}
            data-testid="live-voice-end"
            className="size-12 rounded-full"
          >
            <XIcon weight="bold" className="size-5" />
          </Button>
        </div>
      </footer>

      {/* Compact dismissible settings drawer overlay — never pushes orb or overlaps bottom controls */}
      {settingsOpen ? (
        <div
          data-testid="live-voice-settings-overlay"
          className="fixed inset-0 z-30 flex items-end justify-center p-4 sm:items-start sm:justify-end sm:pt-16 sm:px-6"
        >
          <button
            type="button"
            aria-label={uiAr ? 'إغلاق إعدادات الصوت' : 'Dismiss voice settings'}
            data-testid="live-voice-settings-backdrop"
            onClick={() => setSettingsOpen(false)}
            className="bg-background/70 fixed inset-0 cursor-default"
          />
          <div
            data-testid="live-voice-settings-panel"
            className="bg-popover border-border relative z-10 max-h-[60vh] w-full max-w-sm overflow-y-auto rounded-xl border p-3.5 shadow-lg"
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <p className="text-foreground text-xs font-medium">
                {uiAr ? 'إعدادات الصوت' : 'Voice settings'}
              </p>
              <button
                type="button"
                aria-label={uiAr ? 'إغلاق إعدادات الصوت' : 'Close voice settings'}
                onClick={() => setSettingsOpen(false)}
                className="bg-secondary text-foreground hover:bg-secondary/80 flex size-6 items-center justify-center rounded-full transition-colors"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <p className="text-muted-foreground mb-1.5 text-xs font-medium">
                  {uiAr ? 'لغة التعرّف الصوتي' : 'Speech language'}
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['codeswitch', 'ar', 'en'] as const).map((lang) => (
                    <button
                      key={lang}
                      type="button"
                      data-testid={`live-voice-lang-${lang}`}
                      onClick={() => voice.setLanguage(lang)}
                      className={cn(
                        'rounded-lg px-2 py-1.5 text-xs font-medium transition-colors',
                        voice.language === lang
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-secondary text-foreground hover:bg-secondary/80',
                      )}
                    >
                      {lang === 'codeswitch' ? (uiAr ? 'عربي + EN' : 'Auto AR/EN') : lang === 'ar' ? 'العربية' : 'English'}
                    </button>
                  ))}
                </div>
              </div>

              {availableDialects.length > 0 ? (
                <div>
                  <p className="text-muted-foreground mb-1.5 text-xs font-medium">
                    {uiAr ? 'اللهجة العربية' : 'Arabic dialect'}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {availableDialects.map((dialect) => {
                      const dEntry = DIALECT_LABELS[dialect];
                      return (
                        <button
                          key={dialect}
                          type="button"
                          data-testid={`live-voice-dialect-${dialect}`}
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
                          {dEntry ? (uiAr ? dEntry.ar : dEntry.en) : dialect.toUpperCase()}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {dialectVoices.length > 0 ? (
                <div>
                  <p className="text-muted-foreground mb-1.5 text-xs font-medium">
                    {uiAr ? 'الصوت' : 'Voice'}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {dialectVoices.map((v) => {
                      const genderLabel = formatWebGender(v.gender, uiAr);
                      const label = genderLabel
                        ? `${formatWebVoiceLabel(v.label, uiAr)} · ${genderLabel}`
                        : formatWebVoiceLabel(v.label, uiAr);
                      return (
                        <button
                          key={v.id}
                          type="button"
                          data-testid={`live-voice-profile-${v.label}`}
                          onClick={() => voice.setVoiceId(v.id)}
                          className={cn(
                            'rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                            voice.voiceId === v.id
                              ? 'bg-primary text-primary-foreground'
                              : 'bg-secondary text-foreground hover:bg-secondary/80',
                          )}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div>
                <p className="text-muted-foreground mb-1.5 text-xs font-medium">
                  {uiAr ? 'أسلوب الإلقاء' : 'Delivery tone'}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {availableEmotions.map((emotionKey) => (
                    <button
                      key={emotionKey}
                      type="button"
                      data-testid={`live-voice-emotion-${emotionKey}`}
                      onClick={() => voice.setEmotion(emotionKey)}
                      className={cn(
                        'rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                        voice.emotion === emotionKey
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-secondary text-foreground hover:bg-secondary/80',
                      )}
                    >
                      {uiAr ? EMOTION_LABELS[emotionKey].ar : EMOTION_LABELS[emotionKey].en}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
