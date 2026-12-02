/**
 * ComputerDock — compact, calm status cap integrated into ONE container with
 * the Kortix composer (`SessionPage.tsx`), using Kortix's exact hairline
 * `border-border` / `rounded-3xl` (24pt) visual language and zero heavy drop
 * shadows (matching `components/kortix/composer.tsx`).
 *
 * Sizing & calm layout:
 * - Working / active: ~44dp strip with a crisp 40x28 inline miniature preview
 *   (low-rate <=0.5 fps desktop PNG while using Browser, terminal lines, file
 *   badge, or monitor glyph), pulsing blue dot, human label, and one short
 *   humanized detail (domain, filename, first command word).
 * - Idle / inactive: ~34dp slim header strip (`hitSlop` preserves >=44dp tap
 *   target) with a compact 24x20 preview glyph and green/grey dot.
 * - `ComputerDockShell` draws the single shared rounded-3xl container behind
 *   both the dock cap and `SessionChatInput` without modifying
 *   `SessionChatInput.tsx`.
 */

import React, { memo, useCallback, useEffect, useMemo } from 'react';
import { Image, Pressable, View } from 'react-native';
import Reanimated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { useColorScheme } from 'nativewind';
import type { SessionLogTurn } from '@kortix/sdk';

import { monoFont } from '@/components/session/tool/shared/styles';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useLanguage } from '@/contexts';
import { useSandboxReachability } from '@/hooks/useSandboxReachability';
import { haptics } from '@/lib/haptics';
import { useOnlineStatus } from '@/lib/network/use-online-status';
import {
  CaretUpIcon,
  CpuIcon,
  FileCodeIcon,
  GlobeIcon,
  MonitorIcon,
  WarningCircleIcon,
  WifiSlashIcon,
} from '@/lib/icons';
import {
  deriveComputerDockView,
  deriveComputerState,
  getComputerCopy,
  shouldShowComputerDock,
  type ComputerDockDotColor,
  type ComputerDockPreview,
} from '@/lib/session/computer-steps';
import { MOTION, THEME } from '@/lib/utils/theme';
import { useComputerSheetStore } from '@/stores/computer-sheet-store';

import { useDesktopThumbnail } from './useDesktopThumbnail';

export interface ComputerDockProps {
  sessionId: string;
  turns: ReadonlyArray<SessionLogTurn>;
  isBusy: boolean;
  sandboxUrl?: string;
}

const DOCK_HEIGHT_ACTIVE = 44;
const DOCK_HEIGHT_COMPACT = 34;

/**
 * Single shared rounded container uniting `ComputerDock` and `SessionChatInput`.
 * Matches `Composer`'s exact horizontal inset (`left: 16, right: 16, bottom: 12`),
 * corner radius (`24pt` = `rounded-3xl`), and hairline `border-border` so the
 * dock reads as the composer's own top cap instead of a stacked card.
 */
export function ComputerDockShell({
  active,
  children,
}: {
  active: boolean;
  children?: React.ReactNode;
}) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';

  if (!active) {
    return <View>{children}</View>;
  }

  return (
    <View style={{ position: 'relative' }} testID="session-computer-shell">
      <View
        pointerEvents="none"
        style={{
          position: 'absolute',
          left: 16,
          right: 16,
          top: 0,
          bottom: 12,
          borderRadius: 24,
          borderWidth: 1,
          borderColor: isDark ? THEME.dark.border : THEME.light.border,
          backgroundColor: isDark ? THEME.dark.card : THEME.light.card,
        }}
      />
      {children}
    </View>
  );
}

function resolveDotColor(color: ComputerDockDotColor, isDark: boolean): string {
  switch (color) {
    case 'blue':
      return THEME.accent.blue;
    case 'green':
      return THEME.accent.green;
    case 'amber':
      return THEME.accent.orange;
    case 'red':
      return THEME.accent.red;
    case 'grey':
    default:
      return isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground;
  }
}

const StatusDot = memo(function StatusDot({
  color,
  animated,
  isDark,
}: {
  color: ComputerDockDotColor;
  animated: boolean;
  isDark: boolean;
}) {
  const pulse = useSharedValue(1);

  useEffect(() => {
    if (animated) {
      pulse.value = withRepeat(
        withSequence(
          withTiming(0.32, { duration: 750, easing: Easing.inOut(Easing.ease) }),
          withTiming(1, { duration: 750, easing: Easing.inOut(Easing.ease) }),
        ),
        -1,
        false,
      );
    } else {
      pulse.value = 1;
    }
  }, [animated, pulse]);

  const animStyle = useAnimatedStyle(() => ({
    opacity: pulse.value,
    transform: [{ scale: 0.88 + 0.12 * pulse.value }],
  }));

  return (
    <Reanimated.View
      testID={`computer-dock-dot-${color}`}
      style={[
        {
          width: 7,
          height: 7,
          borderRadius: 3.5,
          backgroundColor: resolveDotColor(color, isDark),
        },
        animStyle,
      ]}
    />
  );
});

const CompactThumbnail = memo(function CompactThumbnail({
  preview,
  compact,
  isDark,
}: {
  preview: ComputerDockPreview;
  compact: boolean;
  isDark: boolean;
}) {
  const cardBg = isDark ? THEME.dark.background : THEME.light.background;
  const borderColor = isDark ? THEME.dark.border : THEME.light.border;

  // Compact idle state: sleek 24x20 icon tile (keeps strip <=34dp).
  if (compact && !(preview.kind === 'browser' && preview.screenshotUrl)) {
    const icon =
      preview.kind === 'browser'
        ? GlobeIcon
        : preview.kind === 'files'
          ? FileCodeIcon
          : preview.kind === 'mcp'
            ? CpuIcon
            : preview.kind === 'inactive' && preview.reason === 'offline'
              ? WifiSlashIcon
              : preview.kind === 'inactive' && (preview.reason === 'error' || preview.reason === 'network_restricted')
                ? WarningCircleIcon
                : MonitorIcon;
    return (
      <View
        testID={`computer-dock-thumb-${preview.kind}`}
        style={{
          width: 24,
          height: 20,
          borderRadius: 6,
          borderWidth: 1,
          borderColor,
          backgroundColor: cardBg,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Icon as={icon} size={12} className="text-muted-foreground" />
      </View>
    );
  }

  // Active working state: real 40x28 live miniature preview inside the ~44dp cap.
  return (
    <View
      testID={`computer-dock-thumb-${preview.kind}`}
      style={{
        width: 40,
        height: 28,
        borderRadius: 8,
        borderWidth: 1,
        borderColor,
        backgroundColor: cardBg,
        overflow: 'hidden',
      }}
    >
      {preview.kind === 'browser' ? (
        preview.screenshotUrl ? (
          <Image
            testID="computer-dock-thumb-image"
            source={{ uri: preview.screenshotUrl }}
            style={{ width: '100%', height: '100%' }}
            resizeMode="cover"
          />
        ) : (
          <View className="flex-1 justify-between p-1">
            <View className="flex-row items-center gap-0.5 rounded bg-muted/60 px-0.5">
              <Icon
                as={preview.restricted ? WarningCircleIcon : GlobeIcon}
                size={7}
                color={preview.restricted ? THEME.accent.orange : undefined}
                className={preview.restricted ? undefined : 'text-muted-foreground'}
              />
              <View className="h-1 flex-1 rounded-full bg-muted-foreground/30" />
            </View>
            <View className="gap-0.5 px-0.5">
              <View className="h-1 w-6 rounded-full bg-muted-foreground/25" />
              <View className="h-0.5 w-7 rounded-full bg-muted-foreground/15" />
            </View>
          </View>
        )
      ) : preview.kind === 'terminal' ? (
        <View className="flex-1 justify-center px-1 py-0.5">
          {preview.lines.slice(0, 2).map((line, i) => (
            <Text
              key={i}
              numberOfLines={1}
              style={{ fontFamily: monoFont, fontSize: 6.5, lineHeight: 8.5 }}
              className={i === 0 ? 'text-foreground' : 'text-muted-foreground'}
            >
              {line}
            </Text>
          ))}
        </View>
      ) : preview.kind === 'files' ? (
        <View className="flex-1 items-center justify-center gap-0.5 px-1">
          <Icon as={FileCodeIcon} size={11} className="text-muted-foreground" />
          {(preview.additions || preview.deletions) ? (
            <View className="flex-row items-center gap-0.5">
              {preview.additions ? (
                <Text style={{ fontSize: 6.5, color: THEME.accent.green }}>{`+${preview.additions}`}</Text>
              ) : null}
              {preview.deletions ? (
                <Text style={{ fontSize: 6.5, color: THEME.accent.red }}>{`-${preview.deletions}`}</Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : preview.kind === 'mcp' ? (
        <View className="flex-1 items-center justify-center">
          <Icon as={CpuIcon} size={12} className="text-muted-foreground" />
        </View>
      ) : (
        <View className="flex-1 items-center justify-center">
          <Icon
            as={
              preview.reason === 'offline'
                ? WifiSlashIcon
                : preview.reason === 'error' || preview.reason === 'network_restricted'
                  ? WarningCircleIcon
                  : MonitorIcon
            }
            size={13}
            color={
              preview.reason === 'error'
                ? THEME.accent.red
                : preview.reason === 'network_restricted'
                  ? THEME.accent.orange
                  : undefined
            }
            className={
              preview.reason === 'error' || preview.reason === 'network_restricted'
                ? undefined
                : 'text-muted-foreground/70'
            }
          />
        </View>
      )}
    </View>
  );
});

function ComputerDockImpl({ sessionId, turns, isBusy, sandboxUrl }: ComputerDockProps) {
  const { currentLanguage, t } = useLanguage();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const isOnline = useOnlineStatus();
  const isOffline = !isOnline;
  const reachability = useSandboxReachability(sandboxUrl);
  const openComputer = useComputerSheetStore((s) => s.openComputer);
  const isSheetOpen = useComputerSheetStore((s) => s.openSessionId === sessionId);

  const copy = useMemo(() => getComputerCopy(currentLanguage), [currentLanguage]);

  const state = useMemo(
    () =>
      deriveComputerState({
        turns,
        isBusy,
        isOffline,
        sandboxUrl,
        reachability,
        locale: currentLanguage,
      }),
    [turns, isBusy, isOffline, sandboxUrl, reachability, currentLanguage],
  );

  const pollBrowserThumbnail =
    state.activeSurface === 'browser' &&
    state.status === 'working' &&
    !isSheetOpen &&
    Boolean(state.desktopScreenshotUrl);

  const liveThumbUri = useDesktopThumbnail(state.desktopScreenshotUrl, pollBrowserThumbnail);

  const dockView = useMemo(
    () => deriveComputerDockView(state, currentLanguage, t, liveThumbUri),
    [state, currentLanguage, t, liveThumbUri],
  );

  const targetHeight = dockView.compact ? DOCK_HEIGHT_COMPACT : DOCK_HEIGHT_ACTIVE;
  const animatedHeight = useSharedValue(targetHeight);

  useEffect(() => {
    animatedHeight.value = withTiming(targetHeight, {
      duration: MOTION.duration.normal,
    });
  }, [targetHeight, animatedHeight]);

  const heightStyle = useAnimatedStyle(() => ({
    height: animatedHeight.value,
  }));

  const handlePress = useCallback(() => {
    haptics.tap();
    const defaultTab =
      state.activeSurface === 'browser' && state.desktopProxyUrl ? 'desktop' : 'steps';
    openComputer(sessionId, defaultTab);
  }, [openComputer, sessionId, state.activeSurface, state.desktopProxyUrl]);

  // Hide in lockstep with `ComputerDockShell` when there are zero computer
  // steps, idle, and no sandbox is attached yet.
  if (!shouldShowComputerDock({ turns, isBusy, sandboxUrl })) {
    return null;
  }

  const stepCount = state.steps.length;

  return (
    <Reanimated.View
      testID="session-computer-dock"
      style={[{ paddingHorizontal: 16, justifyContent: 'center' }, heightStyle]}
    >
      <Pressable
        testID="session-computer-dock-button"
        accessibilityRole="button"
        accessibilityLabel={`${copy.computerTitle}: ${dockView.label}${dockView.detail ? `, ${dockView.detail}` : ''}`}
        onPress={handlePress}
        hitSlop={{ top: 6, bottom: 6, left: 0, right: 0 }}
        style={{ flex: 1, justifyContent: 'center' }}
        className="active:opacity-75"
      >
        <View
          className={
            copy.isRtl
              ? 'flex-row-reverse items-center justify-between gap-2 px-3'
              : 'flex-row items-center justify-between gap-2 px-3'
          }
        >
          <View
            className={
              copy.isRtl
                ? 'min-w-0 flex-1 flex-row-reverse items-center gap-2'
                : 'min-w-0 flex-1 flex-row items-center gap-2'
            }
          >
            <CompactThumbnail preview={dockView.preview} compact={dockView.compact} isDark={isDark} />

            <StatusDot color={dockView.dotColor} animated={dockView.dotAnimated} isDark={isDark} />

            <View
              className={
                copy.isRtl
                  ? 'min-w-0 flex-1 flex-row-reverse items-center gap-1.5'
                  : 'min-w-0 flex-1 flex-row items-center gap-1.5'
              }
            >
              <Text
                testID="computer-dock-label"
                className="shrink text-[12.5px] font-roobert-medium text-foreground"
                numberOfLines={1}
                style={copy.isRtl ? { textAlign: 'right' } : undefined}
              >
                {dockView.label}
              </Text>

              {dockView.detail ? (
                <Text
                  testID="computer-dock-detail"
                  variant="muted"
                  className="flex-1 text-[11.5px]"
                  numberOfLines={1}
                  style={copy.isRtl ? { textAlign: 'right' } : undefined}
                >
                  {`· ${dockView.detail}`}
                </Text>
              ) : null}
            </View>
          </View>

          <View
            className={
              copy.isRtl
                ? 'flex-row-reverse items-center gap-1.5'
                : 'flex-row items-center gap-1.5'
            }
          >
            {stepCount > 0 ? (
              <Text className="text-[11px] tabular-nums text-muted-foreground">
                {copy.stepsCount(stepCount)}
              </Text>
            ) : null}
            <Icon as={CaretUpIcon} size={12} className="text-muted-foreground" />
          </View>
        </View>
      </Pressable>
    </Reanimated.View>
  );
}

export const ComputerDock = memo(ComputerDockImpl);
