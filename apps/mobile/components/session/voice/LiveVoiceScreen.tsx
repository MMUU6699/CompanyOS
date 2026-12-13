/**
 * Full-screen calm Live Voice modal for Mobile (`apps/mobile`).
 *
 * Visual layout follows the calm spacious voice screen grammar while staying
 * 100% faithful to Kortix theme tokens, typography, Phosphor icons, Light/Dark
 * modes, and RTL Arabic + LTR English support.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useLanguage } from '@/contexts';
import { haptics } from '@/lib/haptics';
import {
  ArrowClockwiseIcon,
  MicrophoneIcon,
  MicrophoneSlashIcon,
  SlidersHorizontalIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  XIcon,
} from '@/lib/icons';
import { THEME } from '@/lib/utils/theme';
import { formatMobileVoiceToolStatus, splitMobileSpokenTranscript } from './orb-math';
import { ParticlesOrb } from './ParticlesOrb';
import {
  useLiveVoiceCall,
  type MobileVoiceError,
  type MobileVoicePhase,
} from './useLiveVoiceCall';
import {
  filterVoicesByDialect,
  formatVoiceDisplayName,
  formatVoiceGender,
  getAvailableDialects,
  getDialectLabel,
  getEmotionLabel,
  getEmotionsForVoice,
  pickVoiceForDialect,
  resolveActiveDialect,
} from './voice-options';

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${sec < 10 ? '0' : ''}${sec}`;
}

function getPhaseCopy(phase: MobileVoicePhase, muted: boolean, isAr: boolean): string {
  if (muted && phase === 'listening') return isAr ? 'الميكروفون مكتوم' : 'Muted';
  switch (phase) {
    case 'connecting':
      return isAr ? 'جاري الاتصال…' : 'Connecting…';
    case 'listening':
      return isAr ? 'أستمع إليك' : 'Listening';
    case 'thinking':
      return isAr ? 'يفكر…' : 'Thinking…';
    case 'speaking':
      return isAr ? 'يتحدث' : 'Speaking';
    case 'reconnecting':
      return isAr ? 'إعادة الاتصال…' : 'Reconnecting…';
    case 'permission_denied':
      return isAr ? 'مطلوب إذن الميكروفون' : 'Microphone permission required';
    case 'error':
      return isAr ? 'تعذر الاتصال' : 'Connection issue';
    case 'ended':
      return isAr ? 'انتهت المكالمة' : 'Call ended';
  }
}

export interface LiveVoiceScreenProps {
  visible: boolean;
  projectId?: string;
  sessionId?: string;
  agentName?: string | null;
  preparingSession?: boolean;
  sessionError?: MobileVoiceError | null;
  onRetrySession?: () => void;
  onClose: () => void;
}

export function LiveVoiceScreen({
  visible,
  projectId,
  sessionId,
  agentName,
  preparingSession = false,
  sessionError = null,
  onRetrySession,
  onClose,
}: LiveVoiceScreenProps) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const { currentLanguage } = useLanguage();
  const appIsAr = currentLanguage === 'ar';
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selectedDialect, setSelectedDialect] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const voice = useLiveVoiceCall({
    active: visible,
    projectId,
    sessionId,
    agentName,
    preparingSession,
    sessionError,
    onRetrySession,
    isAr: appIsAr,
  });

  // Switch voice screen headings, labels, and RTL layout to Arabic whenever the
  // app locale is Arabic OR the user explicitly selects Arabic speech mode.
  const uiAr = appIsAr || voice.language === 'ar';

  useEffect(() => {
    if (!visible || !voice.connectedAt || voice.phase === 'ended' || voice.phase === 'error') return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [visible, voice.connectedAt, voice.phase]);

  const activeVoice = useMemo(
    () => voice.voices.find((v) => v.id === voice.voiceId) ?? null,
    [voice.voices, voice.voiceId],
  );

  const availableDialects = useMemo(() => getAvailableDialects(voice.voices), [voice.voices]);

  const effectiveDialect = useMemo(
    () => resolveActiveDialect(voice.voices, voice.voiceId, selectedDialect),
    [voice.voices, voice.voiceId, selectedDialect],
  );

  const dialectVoices = useMemo(
    () => filterVoicesByDialect(voice.voices, effectiveDialect),
    [voice.voices, effectiveDialect],
  );

  const availableEmotions = useMemo(() => getEmotionsForVoice(activeVoice), [activeVoice]);

  const handleSelectDialect = (dialect: string) => {
    haptics.tap();
    setSelectedDialect(dialect);
    const picked = pickVoiceForDialect(voice.voices, dialect, voice.voiceId);
    if (picked && picked.id !== voice.voiceId) {
      voice.setVoiceId(picked.id);
    }
  };

  const handleClose = () => {
    haptics.tap();
    setSettingsOpen(false);
    voice.endCall();
    onClose();
  };

  const displayName = agentName?.trim() || 'Kortix';
  const statusLabel =
    voice.phase === 'thinking' && voice.activeTool?.active
      ? formatMobileVoiceToolStatus(voice.activeTool.toolName, uiAr)
      : getPhaseCopy(voice.phase, voice.muted, uiAr);

  const settingsPillLabel = activeVoice
    ? formatVoiceDisplayName(activeVoice, uiAr)
    : uiAr
      ? 'إعدادات الصوت'
      : 'Voice';

  const topPad = Math.max(insets.top, 16) + 8;
  const bottomPad = Math.max(insets.bottom, 20) + 12;
  const orbSize = Math.round(Math.max(176, Math.min(width * 0.6, height * 0.29, 232)));
  const sheetMaxHeight = Math.round(Math.max(220, Math.min(height * 0.56, 368)));

  return (
    <Modal
      visible={visible}
      animationType="fade"
      presentationStyle="fullScreen"
      statusBarTranslucent
      onRequestClose={handleClose}
    >
      <View
        className="relative flex-1 bg-background"
        style={{
          // Speech mode can differ from the app locale. The rows below
          // already choose their own order using uiAr.
          direction: 'ltr',
          paddingTop: topPad,
          paddingBottom: bottomPad,
          paddingHorizontal: 20,
        }}
      >
        {/* Top calm bar — single agent title on start, single voice settings trigger on end */}
        <View className={`shrink-0 items-center justify-between gap-3 ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}>
          <View className={`min-w-0 flex-1 ${uiAr ? 'items-end' : 'items-start'}`}>
            <Text
              variant="small"
              className={`font-roobert-medium leading-5 text-foreground ${uiAr ? 'text-right' : 'text-left'}`}
              numberOfLines={1}
            >
              {displayName}
            </Text>
            <Text variant="muted" className={`text-xs leading-4 ${uiAr ? 'text-right' : 'text-left'}`}>
              {voice.connectedAt
                ? formatElapsed(now - voice.connectedAt)
                : uiAr
                  ? 'محادثة صوتية مباشرة'
                  : 'Live voice'}
            </Text>
          </View>

          <Pressable
            testID="live-voice-settings-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: settingsOpen }}
            accessibilityLabel={uiAr ? 'إعدادات الصوت واللهجة والأسلوب' : 'Voice, dialect, and tone settings'}
            onPress={() => {
              haptics.tap();
              setSettingsOpen((v) => !v);
            }}
            className={`items-center gap-1.5 rounded-full border border-border px-3.5 py-2 active:opacity-75 ${
              settingsOpen ? 'bg-primary' : 'bg-secondary'
            } ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}
          >
            <Icon
              as={SlidersHorizontalIcon}
              size={14}
              className={settingsOpen ? 'text-primary-foreground' : 'text-foreground'}
            />
            <Text
              variant="small"
              className={`leading-5 ${settingsOpen ? 'text-primary-foreground' : 'text-foreground'}`}
              numberOfLines={1}
            >
              {settingsPillLabel}
            </Text>
          </Pressable>
        </View>

        {/* Center spacious hero: persistent Skia ParticlesOrb + truthful status + bounded live transcript */}
        <View className="min-h-0 flex-1 items-center justify-center gap-4">
          <View className="shrink-0 items-center justify-center">
            <View
              testID="live-voice-orb-shell"
              collapsable={false}
              style={{ width: orbSize, height: orbSize, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}
            >
              <ParticlesOrb
                state={voice.orbState}
                levelRef={voice.audioLevelRef}
                active={visible}
                size={orbSize}
                onPress={voice.phase === 'speaking' ? voice.interrupt : undefined}
                accessibilityLabel={statusLabel}
              />
            </View>
            <Text
              testID="live-voice-status"
              variant="muted"
              className="mt-2 text-sm font-roobert-medium leading-5 text-muted-foreground"
            >
              {statusLabel}
            </Text>
          </View>

          {voice.transcript.length > 0 ? (
            <ScrollView
              testID="live-voice-transcript"
              style={{ maxHeight: 108, width: '100%' }}
              contentContainerStyle={{ gap: 6, paddingHorizontal: 8 }}
              showsVerticalScrollIndicator={false}
            >
              {voice.transcript.slice(-4).map((entry) => {
                const activeSpokenMatch =
                  entry.role === 'assistant' &&
                  voice.spokenProgress &&
                  entry.id === `assistant:${voice.spokenProgress.turnId}` &&
                  !voice.spokenProgress.audioDone;
                const split = activeSpokenMatch
                  ? splitMobileSpokenTranscript(
                      entry.text,
                      voice.spokenProgress!.segments,
                      voice.spokenProgress!.activeSegmentIndex,
                      false,
                    )
                  : null;
                return (
                  <Text
                    key={entry.id}
                    variant="small"
                    style={{ writingDirection: uiAr ? 'rtl' : 'auto' }}
                    className={`text-center leading-5 ${
                      entry.role === 'user' ? 'text-muted-foreground' : 'text-foreground'
                    } ${!entry.isFinal && !split ? 'opacity-70' : ''}`}
                  >
                    {entry.role === 'user'
                      ? uiAr
                        ? 'أنت: '
                        : 'You: '
                      : `\u2068${displayName}\u2069: `}
                    {split ? (
                      <>
                        {split.spoken ? (
                          <Text testID="live-voice-spoken" variant="small" className="leading-5 text-foreground">
                            {`\u2068${split.spoken}\u2069`}
                          </Text>
                        ) : null}
                        {split.queued ? (
                          <Text
                            testID="live-voice-queued"
                            variant="small"
                            className="leading-5 text-muted-foreground opacity-70"
                          >
                            {`\u2068${split.queued}\u2069`}
                          </Text>
                        ) : null}
                      </>
                    ) : (
                      `\u2068${entry.text}\u2069`
                    )}
                  </Text>
                );
              })}
            </ScrollView>
          ) : null}
        </View>

        {/* Dedicated non-overlapping banner slot strictly above bottom controls */}
        {voice.permissionNotice || voice.error ? (
          <View testID="live-voice-banner-slot" className="mb-3 shrink-0 items-center gap-2">
            {voice.permissionNotice ? (
              <View className="w-full max-w-sm rounded-xl border border-border bg-secondary px-4 py-2.5">
                <Text variant="small" className="text-center leading-5 text-foreground">
                  {voice.permissionNotice}
                </Text>
              </View>
            ) : null}

            {voice.error ? (
              <View
                testID="live-voice-error-banner"
                className="w-full max-w-sm items-center gap-2.5 rounded-xl border border-border bg-card px-4 py-3"
              >
                <Text variant="small" className="text-center leading-5 text-foreground">
                  {voice.error.message}
                </Text>
                <View className={`items-center gap-2 ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}>
                  {voice.phase === 'permission_denied' ? (
                    <Button
                      variant="default"
                      size="sm"
                      className="rounded-full"
                      onPress={voice.openSystemSettings}
                    >
                      <Text className="leading-5">{uiAr ? 'فتح الإعدادات' : 'Open Settings'}</Text>
                    </Button>
                  ) : null}
                  {voice.error.retryable ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="rounded-full"
                      onPress={() => {
                        haptics.tap();
                        voice.retry();
                      }}
                    >
                      <Icon as={ArrowClockwiseIcon} size={14} />
                      <Text className="leading-5">{uiAr ? 'إعادة المحاولة' : 'Try again'}</Text>
                    </Button>
                  ) : null}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Bottom calm symmetric control cluster: Speaker toggle · Primary Mic Mute/Interrupt · End Call X */}
        <View
          testID="live-voice-controls"
          className={`shrink-0 items-center justify-center gap-6 pt-2 pb-1 ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}
        >
          <Pressable
            testID="live-voice-speaker-toggle"
            accessibilityRole="button"
            accessibilityLabel={
              voice.speakerOn
                ? uiAr
                  ? 'التبديل إلى سماعة الأذن'
                  : 'Switch to earpiece'
                : uiAr
                  ? 'تشغيل مكبر الصوت'
                  : 'Switch to speaker'
            }
            accessibilityState={{ selected: voice.speakerOn }}
            onPress={() => {
              haptics.tap();
              voice.toggleSpeaker();
            }}
            className={`items-center justify-center rounded-full border border-border active:opacity-80 ${
              voice.speakerOn ? 'bg-secondary' : 'bg-card'
            }`}
            style={{ width: 48, height: 48 }}
          >
            <Icon
              as={voice.speakerOn ? SpeakerHighIcon : SpeakerSlashIcon}
              size={20}
              className="text-foreground"
            />
          </Pressable>

          <Pressable
            testID="live-voice-mic-toggle"
            accessibilityRole="button"
            accessibilityLabel={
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
            disabled={voice.phase === 'connecting' || voice.phase === 'permission_denied'}
            onPress={() => {
              haptics.tap();
              if (voice.phase === 'speaking') voice.interrupt();
              else voice.toggleMute();
            }}
            className={`items-center justify-center rounded-full active:opacity-85 ${
              voice.muted ? 'border border-border bg-secondary' : 'bg-primary'
            } ${voice.phase === 'connecting' || voice.phase === 'permission_denied' ? 'opacity-40' : ''}`}
            style={{ width: 64, height: 64 }}
          >
            <Icon
              as={voice.muted ? MicrophoneSlashIcon : MicrophoneIcon}
              size={26}
              className={voice.muted ? 'text-foreground' : 'text-primary-foreground'}
            />
          </Pressable>

          <Pressable
            testID="live-voice-end"
            accessibilityRole="button"
            accessibilityLabel={uiAr ? 'إنهاء المكالمة الصوتية' : 'End live voice call'}
            onPress={handleClose}
            className="items-center justify-center rounded-full active:opacity-85"
            style={{
              width: 48,
              height: 48,
              backgroundColor: THEME.accent.red,
            }}
          >
            <Icon
              as={XIcon}
              size={20}
              color={isDark ? THEME.dark.destructiveForeground : THEME.light.destructiveForeground}
            />
          </Pressable>
        </View>

        {/* Compact dismissible overlay drawer for HUMAIN settings — never shifts the orb or bottom controls */}
        {settingsOpen ? (
          <View
            testID="live-voice-settings-overlay"
            className="absolute inset-0 z-20 justify-end"
            style={{ paddingBottom: bottomPad, paddingHorizontal: 16 }}
          >
            <Pressable
              testID="live-voice-settings-backdrop"
              accessibilityRole="button"
              accessibilityLabel={uiAr ? 'إغلاق إعدادات الصوت' : 'Dismiss voice settings'}
              onPress={() => {
                haptics.tap();
                setSettingsOpen(false);
              }}
              className="absolute inset-0 bg-background/75"
            />
            <View
              testID="live-voice-settings-panel"
              className="rounded-xl border border-border bg-card p-3.5"
            >
              <View className={`mb-2.5 items-center justify-between ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}>
                <Text variant="small" className="font-roobert-medium leading-5 text-foreground">
                  {uiAr ? 'إعدادات الصوت' : 'Voice settings'}
                </Text>
                <Pressable
                  testID="live-voice-settings-close"
                  accessibilityRole="button"
                  accessibilityLabel={uiAr ? 'إغلاق إعدادات الصوت' : 'Close voice settings'}
                  onPress={() => {
                    haptics.tap();
                    setSettingsOpen(false);
                  }}
                  hitSlop={8}
                  className="items-center justify-center rounded-full bg-secondary p-1.5 active:opacity-75"
                >
                  <Icon as={XIcon} size={14} className="text-foreground" />
                </Pressable>
              </View>

              <ScrollView
                style={{ maxHeight: sheetMaxHeight }}
                contentContainerStyle={{ gap: 12, paddingBottom: 4 }}
                showsVerticalScrollIndicator={false}
              >
                {/* 1. HUMAIN Realtime ASR language */}
                <View className="gap-1.5">
                  <Text variant="muted" className={`text-xs leading-4 ${uiAr ? 'text-right' : 'text-left'}`}>
                    {uiAr ? 'لغة التعرّف الصوتي' : 'Speech language'}
                  </Text>
                  <View className={`gap-1.5 ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}>
                    {(['codeswitch', 'ar', 'en'] as const).map((lang) => {
                      const selected = voice.language === lang;
                      return (
                        <Pressable
                          key={lang}
                          testID={`live-voice-lang-${lang}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => {
                            haptics.tap();
                            voice.setLanguage(lang);
                          }}
                          className={`flex-1 items-center justify-center rounded-xl px-2 py-1.5 ${
                            selected ? 'bg-primary' : 'bg-secondary'
                          }`}
                        >
                          <Text
                            variant="small"
                            className={`leading-5 ${
                              selected ? 'font-roobert-medium text-primary-foreground' : 'text-foreground'
                            }`}
                            numberOfLines={1}
                          >
                            {lang === 'codeswitch'
                              ? uiAr
                                ? 'عربي + EN'
                                : 'Auto AR/EN'
                              : lang === 'ar'
                                ? 'العربية'
                                : 'English'}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                {/* 2. HUMAIN Arabic dialects present in live voice catalog */}
                {availableDialects.length > 0 ? (
                  <View className="gap-1.5">
                    <Text variant="muted" className={`text-xs leading-4 ${uiAr ? 'text-right' : 'text-left'}`}>
                      {uiAr ? 'اللهجة العربية' : 'Arabic dialect'}
                    </Text>
                    <View className={`flex-wrap gap-1.5 ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}>
                      {availableDialects.map((dialect) => {
                        const selected = effectiveDialect === dialect;
                        return (
                          <Pressable
                            key={dialect}
                            testID={`live-voice-dialect-${dialect}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            onPress={() => handleSelectDialect(dialect)}
                            className={`rounded-full px-3 py-1 ${selected ? 'bg-primary' : 'bg-secondary'}`}
                          >
                            <Text
                              variant="small"
                              className={`leading-5 ${
                                selected ? 'font-roobert-medium text-primary-foreground' : 'text-foreground'
                              }`}
                            >
                              {getDialectLabel(dialect, uiAr)}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {/* 3. HUMAIN Nebula voices in selected dialect */}
                {dialectVoices.length > 0 ? (
                  <View className="gap-1.5">
                    <Text variant="muted" className={`text-xs leading-4 ${uiAr ? 'text-right' : 'text-left'}`}>
                      {uiAr ? 'الصوت' : 'Voice'}
                    </Text>
                    <View className={`flex-wrap gap-1.5 ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}>
                      {dialectVoices.map((v) => {
                        const selected = voice.voiceId === v.id;
                        const genderLabel = formatVoiceGender(v.gender, uiAr);
                        const label = genderLabel
                          ? `${formatVoiceDisplayName(v, uiAr)} · ${genderLabel}`
                          : formatVoiceDisplayName(v, uiAr);
                        return (
                          <Pressable
                            key={v.id}
                            testID={`live-voice-profile-${v.label}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            onPress={() => {
                              haptics.tap();
                              if (v.dialect) setSelectedDialect(v.dialect);
                              voice.setVoiceId(v.id);
                            }}
                            className={`rounded-full px-3 py-1 ${selected ? 'bg-primary' : 'bg-secondary'}`}
                          >
                            <Text
                              variant="small"
                              className={`leading-5 ${
                                selected ? 'font-roobert-medium text-primary-foreground' : 'text-foreground'
                              }`}
                            >
                              {label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {/* 4. HUMAIN delivery emotion (`generation_config.emotion`) */}
                <View className="gap-1.5">
                  <Text variant="muted" className={`text-xs leading-4 ${uiAr ? 'text-right' : 'text-left'}`}>
                    {uiAr ? 'أسلوب الإلقاء' : 'Delivery tone'}
                  </Text>
                  <View className={`flex-wrap gap-1.5 ${uiAr ? 'flex-row-reverse' : 'flex-row'}`}>
                    {availableEmotions.map((emotionKey) => {
                      const selected = voice.emotion === emotionKey;
                      return (
                        <Pressable
                          key={emotionKey}
                          testID={`live-voice-emotion-${emotionKey}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => {
                            haptics.tap();
                            voice.setEmotion(emotionKey);
                          }}
                          className={`rounded-full px-3 py-1 ${selected ? 'bg-primary' : 'bg-secondary'}`}
                        >
                          <Text
                            variant="small"
                            className={`leading-5 ${
                              selected ? 'font-roobert-medium text-primary-foreground' : 'text-foreground'
                            }`}
                          >
                            {getEmotionLabel(emotionKey, uiAr)}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </ScrollView>
            </View>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}
