/**
 * Full-screen calm Live Voice modal for Mobile (`apps/mobile`).
 *
 * Visual layout follows the calm spacious voice screen grammar while staying
 * 100% faithful to Kortix theme tokens, typography, Phosphor icons, Light/Dark
 * modes, and RTL Arabic + LTR English support.
 */

import React, { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, View } from 'react-native';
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
import { ParticlesOrb } from './ParticlesOrb';
import {
  useLiveVoiceCall,
  type MobileVoiceError,
  type MobileVoiceLanguage,
  type MobileVoicePhase,
} from './useLiveVoiceCall';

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
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const { currentLanguage } = useLanguage();
  const isAr = currentLanguage === 'ar';
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const voice = useLiveVoiceCall({
    active: visible,
    projectId,
    sessionId,
    agentName,
    preparingSession,
    sessionError,
    onRetrySession,
    isAr,
  });

  useEffect(() => {
    if (!visible || !voice.connectedAt || voice.phase === 'ended' || voice.phase === 'error') return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [visible, voice.connectedAt, voice.phase]);

  const handleClose = () => {
    haptics.tap();
    setSettingsOpen(false);
    voice.endCall();
    onClose();
  };

  const displayName = agentName?.trim() || 'Kortix';
  const statusLabel = getPhaseCopy(voice.phase, voice.muted, isAr);

  const langBadgeLabel: Record<MobileVoiceLanguage, string> = {
    codeswitch: isAr ? 'تلقائي' : 'Auto',
    ar: 'عربي',
    en: 'EN',
    auto: isAr ? 'تلقائي' : 'Auto',
  };

  return (
    <Modal
      visible={visible}
      animationType="fade"
      presentationStyle="fullScreen"
      statusBarTranslucent
      onRequestClose={handleClose}
    >
      <View
        className="flex-1 bg-background"
        style={{
          paddingTop: Math.max(insets.top, 16) + 8,
          paddingBottom: Math.max(insets.bottom, 20) + 12,
          paddingHorizontal: 20,
        }}
      >
        {/* Top calm bar */}
        <View className={`items-center justify-between ${isAr ? 'flex-row-reverse' : 'flex-row'}`}>
          <View className="min-w-0 flex-1">
            <Text variant="small" className="font-roobert-medium text-foreground" numberOfLines={1}>
              {displayName}
            </Text>
            <Text variant="muted" className="text-xs">
              {voice.connectedAt
                ? formatElapsed(now - voice.connectedAt)
                : isAr
                  ? 'محادثة صوتية مباشرة'
                  : 'Live voice'}
            </Text>
          </View>

          <Pressable
            testID="live-voice-settings-toggle"
            accessibilityRole="button"
            accessibilityLabel={isAr ? 'إعدادات اللغة والصوت' : 'Voice language and settings'}
            onPress={() => {
              haptics.tap();
              setSettingsOpen((v) => !v);
            }}
            className="flex-row items-center gap-1.5 rounded-full border border-border bg-secondary px-3 py-1.5 active:opacity-75"
          >
            <Icon as={SlidersHorizontalIcon} size={14} className="text-foreground" />
            <Text variant="small" className="text-xs text-foreground">
              {langBadgeLabel[voice.language]}
            </Text>
          </Pressable>
        </View>

        {/* Inline calm language & voice selector sheet */}
        {settingsOpen ? (
          <View className="mt-3 rounded-xl border border-border bg-card p-3.5 gap-3">
            <Text variant="muted" className="text-xs">
              {isAr ? 'لغة التعرّف الصوتي' : 'Speech language'}
            </Text>
            <View className={`gap-2 ${isAr ? 'flex-row-reverse' : 'flex-row'}`}>
              {(['codeswitch', 'ar', 'en'] as const).map((lang) => {
                const selected = voice.language === lang;
                return (
                  <Pressable
                    key={lang}
                    accessibilityRole="button"
                    onPress={() => {
                      haptics.tap();
                      voice.setLanguage(lang);
                    }}
                    className={`flex-1 items-center rounded-xl py-2 ${
                      selected ? 'bg-primary' : 'bg-secondary'
                    }`}
                  >
                    <Text
                      variant="small"
                      className={selected ? 'text-primary-foreground font-roobert-medium' : 'text-foreground'}
                    >
                      {lang === 'codeswitch' ? (isAr ? 'عربي + EN' : 'Auto AR/EN') : lang === 'ar' ? 'العربية' : 'English'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {voice.voices.length > 0 ? (
              <View className="gap-1.5">
                <Text variant="muted" className="text-xs">
                  {isAr ? 'الصوت' : 'Voice'}
                </Text>
                <View className="flex-row flex-wrap gap-1.5">
                  {voice.voices.map((v) => {
                    const selected = voice.voiceId === v.id;
                    return (
                      <Pressable
                        key={v.id}
                        accessibilityRole="button"
                        onPress={() => {
                          haptics.tap();
                          voice.setVoiceId(v.id);
                          setSettingsOpen(false);
                        }}
                        className={`rounded-full px-3 py-1.5 ${
                          selected ? 'bg-primary' : 'bg-secondary'
                        }`}
                      >
                        <Text
                          variant="small"
                          className={selected ? 'text-primary-foreground text-xs' : 'text-foreground text-xs'}
                        >
                          {v.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Center spacious hero: Skia ParticlesOrb + truthful status + live transcript */}
        <View className="flex-1 items-center justify-center gap-5">
          <View className="items-center justify-center">
            <ParticlesOrb
              state={voice.orbState}
              levelRef={voice.audioLevelRef}
              active={visible}
              size={264}
              onPress={voice.phase === 'speaking' ? voice.interrupt : undefined}
              accessibilityLabel={statusLabel}
            />
            <Text
              testID="live-voice-status"
              variant="muted"
              className="mt-2 text-sm font-roobert-medium text-muted-foreground"
            >
              {statusLabel}
            </Text>
          </View>

          {voice.permissionNotice ? (
            <View className="max-w-full rounded-xl border border-border bg-secondary px-4 py-2.5">
              <Text variant="small" className="text-center text-foreground">
                {voice.permissionNotice}
              </Text>
            </View>
          ) : null}

          {voice.error ? (
            <View className="w-full max-w-sm items-center gap-3 rounded-xl border border-border bg-card px-4 py-3.5">
              <Text variant="small" className="text-center leading-5 text-foreground">
                {voice.error.message}
              </Text>
              <View className="flex-row items-center gap-2">
                {voice.phase === 'permission_denied' ? (
                  <Button
                    variant="default"
                    size="sm"
                    className="rounded-full"
                    onPress={voice.openSystemSettings}
                  >
                    <Text>{isAr ? 'فتح الإعدادات' : 'Open Settings'}</Text>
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
                    <Text>{isAr ? 'إعادة المحاولة' : 'Try again'}</Text>
                  </Button>
                ) : null}
              </View>
            </View>
          ) : null}

          {voice.transcript.length > 0 ? (
            <ScrollView
              style={{ maxHeight: 132, width: '100%' }}
              contentContainerStyle={{ gap: 6, paddingHorizontal: 8 }}
              showsVerticalScrollIndicator={false}
            >
              {voice.transcript.slice(-4).map((entry) => (
                <Text
                  key={entry.id}
                  variant="small"
                  className={`text-center leading-5 ${
                    entry.role === 'user' ? 'text-muted-foreground' : 'text-foreground'
                  } ${!entry.isFinal ? 'opacity-70' : ''}`}
                >
                  {entry.role === 'user' ? (isAr ? 'أنت: ' : 'You: ') : `${displayName}: `}
                  {entry.text}
                </Text>
              ))}
            </ScrollView>
          ) : null}
        </View>

        {/* Bottom calm controls matching spacious reference rhythm:
            Centered primary Mic Mute/Interrupt button above utility row
            (Active agent pill on start · Speaker toggle + End Call X on end). */}
        <View className="gap-5">
          <View className="items-center">
            <Pressable
              testID="live-voice-mic-toggle"
              accessibilityRole="button"
              accessibilityLabel={
                voice.phase === 'speaking'
                  ? isAr
                    ? 'مقاطعة والتحدث'
                    : 'Interrupt and speak'
                  : voice.muted
                    ? isAr
                      ? 'إلغاء كتم الميكروفون'
                      : 'Unmute microphone'
                    : isAr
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
          </View>

          <View className={`items-center justify-between ${isAr ? 'flex-row-reverse' : 'flex-row'}`}>
            {/* Active Kortix agent badge */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isAr ? 'إعدادات اللغة والصوت' : 'Voice language and settings'}
              onPress={() => {
                haptics.tap();
                setSettingsOpen((v) => !v);
              }}
              className="max-w-[55%] flex-row items-center gap-1.5 rounded-full border border-border bg-secondary px-4 active:opacity-80"
              style={{ height: 48 }}
            >
              <Text variant="small" className="font-roobert-medium text-foreground" numberOfLines={1}>
                {displayName}
              </Text>
            </Pressable>

            <View className={`items-center gap-3 ${isAr ? 'flex-row-reverse' : 'flex-row'}`}>
              {/* Speaker / Earpiece output toggle */}
              <Pressable
                testID="live-voice-speaker-toggle"
                accessibilityRole="button"
                accessibilityLabel={
                  voice.speakerOn
                    ? isAr
                      ? 'التبديل إلى سماعة الأذن'
                      : 'Switch to earpiece'
                    : isAr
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

              {/* End call */}
              <Pressable
                testID="live-voice-end"
                accessibilityRole="button"
                accessibilityLabel={isAr ? 'إنهاء المكالمة الصوتية' : 'End live voice call'}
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
          </View>
        </View>
      </View>
    </Modal>
  );
}
