/**
 * ComputerDock — Flush architectural computer banner above the Composer card.
 *
 * Design philosophy ("unified flat instrument, living core, zero clutter"):
 * 1. Flush Concentric Crown: Sits cleanly inside the top `44dp` band of the
 *    shared `rounded-3xl` hairline shell (`ComputerDockShell`) directly above
 *    `SessionChatInput` — zero protruding floating box, zero drop shadow, full
 *    light/dark and LTR/RTL parity with Kortix's flat surface ladder.
 * 2. Living Biometric Core (`VitalPulseOrb`): 5-layer cardiac-rhythm indicator
 *    that conveys live activity through asymmetric lub-dub pulse waves (working),
 *    calm breathing (waking), poised crystalline presence (ready), hollow ring
 *    (inactive/offline), or crisp alert framing (error).
 * 3. Direct Functionality: Shows humanized live status + contextual detail
 *    (optional flush inline micro-thumbnail during active browser streaming),
 *    tabular step count, 1-tap `Live` quick-launch pill straight to Live view,
 *    and 1-tap `Wake` when the cloud computer is sleeping.
 */

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, Pressable, View, useWindowDimensions } from 'react-native';
import Reanimated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useColorScheme } from 'nativewind';
import type { SessionLogTurn } from '@kortix/sdk';

import { KortixLoader } from '@/components/kortix/kortix-loader';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useLanguage } from '@/contexts';
import { useSandboxReachability } from '@/hooks/useSandboxReachability';
import { haptics } from '@/lib/haptics';
import {
  CaretUpIcon,
  LightningIcon,
  MonitorPlayIcon,
} from '@/lib/icons';
import { useOnlineStatus } from '@/lib/network/use-online-status';
import { startProjectSession } from '@/lib/projects/projects-client';
import {
  computeComputerDockGeometry,
  resolveDockDirectionalLayout,
  type ComputerDockGeometry,
} from '@/lib/session/computer-dock-geometry';
import {
  deriveComputerDockView,
  deriveComputerState,
  getComputerCopy,
  shouldShowComputerDock,
  type ComputerDockView,
  type DeriveComputerStateInput,
} from '@/lib/session/computer-steps';
import { MOTION, THEME, withAlpha } from '@/lib/utils/theme';
import {
  useComputerSheetStore,
  type ComputerSheetTab,
  type ComputerWindowRect,
} from '@/stores/computer-sheet-store';

import { useDesktopThumbnail } from './useDesktopThumbnail';
import { VitalPulseOrb } from './VitalPulseOrb';

export interface ComputerDockProps {
  sessionId: string;
  turns: ReadonlyArray<SessionLogTurn>;
  isBusy: boolean;
  sandboxUrl?: string;
  sandboxStatus?: DeriveComputerStateInput['sandboxStatus'];
  queuedCount?: number;
  projectId?: string;
  projectSessionId?: string;
}

/**
 * Shared concentric hairline shell wrapping the `44dp` Computer Bar crown and
 * `SessionChatInput` below it without modifying `SessionChatInput.tsx`.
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
  const g = useMemo(() => computeComputerDockGeometry(), []);

  if (!active) {
    return <View>{children}</View>;
  }

  return (
    <View style={{ position: 'relative' }} testID="session-computer-shell">
      <View
        testID="session-computer-tray"
        pointerEvents="none"
        style={{
          position: 'absolute',
          zIndex: 0,
          left: g.trayHorizontalInset,
          right: g.trayHorizontalInset,
          top: g.trayTop,
          bottom: g.trayBottomInset,
          borderRadius: g.trayRadius,
          borderWidth: 1,
          borderColor: isDark ? THEME.dark.border : THEME.light.border,
          backgroundColor: isDark ? THEME.dark.muted : THEME.light.card,
        }}
      />
      {children}
    </View>
  );
}

/**
 * Flush inline live browser thumbnail (28x18dp, zero protrusion, zero shadow).
 * Appears only when a real live desktop screenshot frame has been captured.
 */
const InlineMicroPreview = memo(function InlineMicroPreview({
  uri,
  dimmed,
  isDark,
  reducedMotion,
  g,
}: {
  uri: string;
  dimmed: boolean;
  isDark: boolean;
  reducedMotion: boolean;
  g: ComputerDockGeometry;
}) {
  const [prevUri, setPrevUri] = useState<string | null>(null);
  const currentRef = useRef<string>(uri);
  const fade = useSharedValue(1);

  useEffect(() => {
    if (uri !== currentRef.current) {
      setPrevUri(currentRef.current);
      currentRef.current = uri;
      if (reducedMotion) {
        fade.value = 1;
      } else {
        fade.value = 0;
        fade.value = withTiming(1, {
          duration: MOTION.duration.moderate,
          easing: Easing.out(Easing.ease),
        });
      }
    }
  }, [uri, reducedMotion, fade]);

  const incomingStyle = useAnimatedStyle(() => ({
    opacity: fade.value,
  }));

  return (
    <View
      testID="computer-dock-inline-preview"
      style={{
        width: g.previewWidth,
        height: g.previewHeight,
        borderRadius: g.previewRadius,
        borderWidth: 1,
        borderColor: isDark ? THEME.dark.border : THEME.light.border,
        backgroundColor: isDark ? THEME.dark.background : THEME.light.background,
        overflow: 'hidden',
        opacity: dimmed ? 0.68 : 1,
        flexShrink: 0,
      }}
    >
      {prevUri ? (
        <Image
          source={{ uri: prevUri }}
          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
          resizeMode="cover"
        />
      ) : null}
      <Reanimated.View style={[{ width: '100%', height: '100%' }, incomingStyle]}>
        <Image
          testID="computer-dock-window-screenshot"
          source={{ uri }}
          style={{ width: '100%', height: '100%' }}
          resizeMode="cover"
        />
      </Reanimated.View>
    </View>
  );
});

export type ComputerDockWindowRef = React.ComponentRef<typeof View>;

export interface ComputerDockVisualProps {
  view: ComputerDockView;
  isRtl: boolean;
  isDark: boolean;
  reducedMotion?: boolean;
  trayWidth?: number;
  liveLabel?: string;
  wakeLabel?: string;
  wakingNow?: boolean;
  onPress?: () => void;
  onOpenLive?: () => void;
  onWake?: () => void;
  windowRef?: React.RefObject<ComputerDockWindowRef | null>;
}

/**
 * Pure presentational flush Computer Bar.
 * Used by both `ComputerDock` (active thread) and `SessionConnecting` (waking
 * thread), and directly renderable in component tests.
 */
export const ComputerDockVisual = memo(function ComputerDockVisual({
  view,
  isRtl,
  isDark,
  reducedMotion = false,
  trayWidth,
  liveLabel = 'Live',
  wakeLabel = 'Wake',
  wakingNow = false,
  onPress,
  onOpenLive,
  onWake,
  windowRef,
}: ComputerDockVisualProps) {
  const g = useMemo(() => computeComputerDockGeometry(trayWidth), [trayWidth]);
  const dir = useMemo(() => resolveDockDirectionalLayout(g, isRtl), [g, isRtl]);

  const showLiveButton = Boolean(view.canOpenLiveDesktop && onOpenLive);
  const showWakeButton = Boolean(view.canWake && onWake);
  const showStepCount = view.stepCount > 0;
  const screenshotUri =
    view.preview.kind === 'browser' && view.preview.screenshotUrl
      ? view.preview.screenshotUrl
      : null;

  const badgeFill = withAlpha(
    isDark ? THEME.dark.foreground : THEME.light.foreground,
    isDark ? 0.1 : 0.06,
  );

  return (
    <View
      testID="session-computer-dock"
      style={{
        height: g.dockSlotHeight,
        position: 'relative',
        zIndex: 10,
        overflow: 'visible',
      }}
    >
      <View
        ref={windowRef}
        collapsable={false}
        testID="computer-dock-band"
        style={{
          position: 'absolute',
          top: g.trayTop,
          left: g.trayHorizontalInset,
          right: g.trayHorizontalInset,
          height: g.bandHeight,
          flexDirection: dir.flexDirection,
          alignItems: 'center',
          paddingHorizontal: g.rowPaddingHorizontal,
          gap: g.rowGap,
        }}
      >
        {/* Primary tappable zone: Living Heart + optional inline preview + Status + Detail + Count */}
        <Pressable
          testID="session-computer-dock-button"
          accessibilityRole="button"
          accessibilityLabel={view.accessibilityLabel}
          onPress={onPress}
          disabled={!onPress}
          style={{
            flex: 1,
            minWidth: 0,
            height: g.bandHeight,
            flexDirection: dir.flexDirection,
            alignItems: 'center',
            gap: g.rowGap,
          }}
          className="active:opacity-75"
        >
          <VitalPulseOrb
            color={view.dotColor}
            mode={view.pulseMode}
            isDark={isDark}
            reducedMotion={reducedMotion}
            size={g.orbStageSize}
          />

          {screenshotUri ? (
            <InlineMicroPreview
              uri={screenshotUri}
              dimmed={view.previewDimmed}
              isDark={isDark}
              reducedMotion={reducedMotion}
              g={g}
            />
          ) : null}

          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: dir.flexDirection,
              alignItems: 'center',
              gap: 5,
            }}
          >
            <Text
              testID="computer-dock-label"
              className="shrink-0 font-roobert-medium text-foreground"
              numberOfLines={1}
              maxFontSizeMultiplier={1.3}
              style={{
                fontSize: g.labelFontSize,
                lineHeight: 20,
                textAlign: dir.textAlign,
              }}
            >
              {view.label}
            </Text>

            {view.detail ? (
              <Text
                testID="computer-dock-detail"
                variant="muted"
                className="shrink"
                numberOfLines={1}
                maxFontSizeMultiplier={1.3}
                style={{
                  fontSize: g.detailFontSize,
                  lineHeight: 18,
                  textAlign: dir.textAlign,
                }}
              >
                {`· ${view.detail}`}
              </Text>
            ) : null}
          </View>

          {showStepCount ? (
            <View
              testID="computer-dock-step-count"
              style={{
                minWidth: 20,
                paddingHorizontal: 5,
                paddingVertical: 1.5,
                borderRadius: 6,
                backgroundColor: badgeFill,
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <Text
                className="font-roobert-medium text-xs text-muted-foreground"
                style={{ fontVariant: ['tabular-nums'], lineHeight: 15 }}
                allowFontScaling={false}
              >
                {view.stepCount > 99 ? '99+' : String(view.stepCount)}
              </Text>
            </View>
          ) : null}
        </Pressable>

        {/* Peer contextual action slot (never nested inside main Pressable) */}
        {showWakeButton ? (
          <Pressable
            testID="computer-dock-wake-button"
            accessibilityRole="button"
            accessibilityLabel={wakeLabel}
            disabled={wakingNow}
            hitSlop={6}
            onPress={onWake}
            style={{
              flexDirection: dir.flexDirection,
              alignItems: 'center',
              gap: 4,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 999,
              backgroundColor: isDark ? THEME.dark.foreground : THEME.light.foreground,
              opacity: wakingNow ? 0.65 : 1,
              flexShrink: 0,
            }}
            className="active:opacity-80"
          >
            {wakingNow ? (
              <KortixLoader size="small" />
            ) : (
              <Icon
                as={LightningIcon}
                size={12}
                color={isDark ? THEME.dark.background : THEME.light.background}
              />
            )}
            <Text
              className="font-roobert-medium text-xs text-background"
              style={{ lineHeight: 16 }}
              numberOfLines={1}
            >
              {wakeLabel}
            </Text>
          </Pressable>
        ) : showLiveButton ? (
          <Pressable
            testID="computer-dock-live-button"
            accessibilityRole="button"
            accessibilityLabel={liveLabel}
            hitSlop={6}
            onPress={onOpenLive}
            style={{
              flexDirection: dir.flexDirection,
              alignItems: 'center',
              gap: 4,
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: isDark ? THEME.dark.border : THEME.light.border,
              backgroundColor: isDark ? THEME.dark.background : THEME.light.background,
              flexShrink: 0,
            }}
            className="active:opacity-75"
          >
            <Icon
              as={MonitorPlayIcon}
              size={12}
              color={
                view.pulseMode === 'heartbeat'
                  ? THEME.accent.blue
                  : isDark
                    ? THEME.dark.foreground
                    : THEME.light.foreground
              }
            />
            <Text
              className="font-roobert-medium text-xs text-foreground"
              style={{ lineHeight: 16 }}
              numberOfLines={1}
            >
              {liveLabel}
            </Text>
          </Pressable>
        ) : null}

        {onPress ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={view.accessibilityLabel}
            hitSlop={8}
            onPress={onPress}
            style={{
              width: 20,
              height: 24,
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
            className="active:opacity-60"
          >
            <Icon as={CaretUpIcon} size={13} className="text-muted-foreground" />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});

function ComputerDockImpl({
  sessionId,
  turns,
  isBusy,
  sandboxUrl,
  sandboxStatus,
  queuedCount,
  projectId,
  projectSessionId,
}: ComputerDockProps) {
  const { currentLanguage, t } = useLanguage();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const reducedMotion = Boolean(useReducedMotion());
  const { width: screenWidth } = useWindowDimensions();
  const isOnline = useOnlineStatus();
  const isOffline = !isOnline;
  const reachability = useSandboxReachability(sandboxUrl);
  const openComputer = useComputerSheetStore((s) => s.openComputer);
  const isSheetOpen = useComputerSheetStore((s) => s.openSessionId === sessionId);
  const windowRef = useRef<ComputerDockWindowRef | null>(null);
  const [wakingNow, setWakingNow] = useState(false);

  const copy = useMemo(() => getComputerCopy(currentLanguage), [currentLanguage]);
  const g = useMemo(
    () => computeComputerDockGeometry(Math.max(240, screenWidth - 32)),
    [screenWidth],
  );

  const state = useMemo(
    () =>
      deriveComputerState({
        turns,
        isBusy,
        isOffline,
        sandboxUrl,
        sandboxStatus,
        reachability,
        locale: currentLanguage,
      }),
    [turns, isBusy, isOffline, sandboxUrl, sandboxStatus, reachability, currentLanguage],
  );

  const pollBrowserThumbnail =
    state.activeSurface === 'browser' &&
    state.status === 'working' &&
    !isSheetOpen &&
    Boolean(state.desktopScreenshotUrl);

  const liveThumbUri = useDesktopThumbnail(state.desktopScreenshotUrl, pollBrowserThumbnail);

  const dockView = useMemo(
    () => deriveComputerDockView(state, currentLanguage, t, liveThumbUri, queuedCount),
    [state, currentLanguage, t, liveThumbUri, queuedCount],
  );

  // Only mount animates; band height stays strictly constant across states.
  const appearProgress = useSharedValue(reducedMotion ? 1 : 0);
  useEffect(() => {
    if (reducedMotion) {
      appearProgress.value = 1;
      return;
    }
    appearProgress.value = withTiming(1, {
      duration: MOTION.duration.moderate,
      easing: Easing.bezier(...MOTION.easing.out),
    });
  }, [appearProgress, reducedMotion]);

  const appearStyle = useAnimatedStyle(() => ({
    opacity: appearProgress.value,
    transform: [{ translateY: (1 - appearProgress.value) * 4 }],
  }));

  const openWithMeasuredRect = useCallback(
    (tab: ComputerSheetTab) => {
      haptics.tap();
      const node = windowRef.current;
      if (node && typeof node.measureInWindow === 'function') {
        node.measureInWindow((x: number, y: number, width: number, height: number) => {
          const rect: ComputerWindowRect | null =
            width > 0 && height > 0 ? { x, y, width, height } : null;
          openComputer(sessionId, tab, rect);
        });
        return;
      }
      openComputer(sessionId, tab, null);
    },
    [openComputer, sessionId],
  );

  const handlePress = useCallback(() => {
    const defaultTab: ComputerSheetTab =
      state.activeSurface === 'browser' && state.desktopProxyUrl ? 'desktop' : 'steps';
    openWithMeasuredRect(defaultTab);
  }, [openWithMeasuredRect, state.activeSurface, state.desktopProxyUrl]);

  const handleOpenLive = useCallback(() => {
    openWithMeasuredRect('desktop');
  }, [openWithMeasuredRect]);

  const handleWake = useCallback(async () => {
    if (!projectId || !projectSessionId || wakingNow) return;
    haptics.tap();
    setWakingNow(true);
    try {
      await startProjectSession(projectId, projectSessionId, { waitMs: 15_000 });
    } catch {
      // Open sheet so the user can see any detailed wake error / retry action.
      openWithMeasuredRect('steps');
    } finally {
      setWakingNow(false);
    }
  }, [projectId, projectSessionId, wakingNow, openWithMeasuredRect]);

  if (!shouldShowComputerDock({ turns, isBusy, sandboxUrl })) {
    return null;
  }

  return (
    <Reanimated.View style={[{ overflow: 'visible', zIndex: 10 }, appearStyle]}>
      <ComputerDockVisual
        view={dockView}
        isRtl={copy.isRtl}
        isDark={isDark}
        reducedMotion={reducedMotion}
        trayWidth={g.trayWidth}
        liveLabel={copy.liveShort}
        wakeLabel={wakingNow ? copy.wakingAction : copy.wakeShort}
        wakingNow={wakingNow}
        onPress={handlePress}
        onOpenLive={dockView.canOpenLiveDesktop ? handleOpenLive : undefined}
        onWake={projectId && projectSessionId && dockView.canWake ? () => void handleWake() : undefined}
        windowRef={windowRef}
      />
    </Reanimated.View>
  );
}

export const ComputerDock = memo(ComputerDockImpl);
