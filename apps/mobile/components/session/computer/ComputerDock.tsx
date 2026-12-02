/**
 * ComputerDock — 3-plane status tray + protruding miniature computer window.
 *
 * Design philosophy ("the computer is a window, not a badge"):
 * 1. Plane 1 (Status Tray, z=0): quiet, flat, hairline, theme-tinted muted
 *    surface behind the composer card. Constant 44dp visible band height across
 *    all active states; only mount/unmount animates.
 * 2. Plane 2 (Composer Card, z=1): primary surface (`SessionChatInput`,
 *    untouched). Never covered, never moves.
 * 3. Plane 3 (Computer Window, z=10): 60x40dp (3:2) miniature viewport rising
 *    8dp above the tray's top edge. The ONLY element with a shadow (soft
 *    elevation in light mode; lighter 1px rim + faint glow in dark mode).
 *
 * Android clipping & touch safety:
 * - Protrusion (8dp) + top shadow bleed (4dp) are reserved INSIDE the dock
 *   slot height (52dp, zero negative margins, zero `overflow: 'hidden'` on
 *   ancestors), so Android never clips the window/shadow and delivers touches
 *   across the full 52dp target (including the protruding top 8dp).
 * - Because `session-composer-area` measures the full 52dp slot via `onLayout`,
 *   the chat list's bottom inset (`endPaddingStyle`) automatically includes
 *   both the band and the protrusion.
 */

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, Pressable, View, useWindowDimensions } from 'react-native';
import Reanimated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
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
  CpuIcon,
  FileCodeIcon,
  GlobeIcon,
  MonitorIcon,
  WarningCircleIcon,
  WifiSlashIcon,
} from '@/lib/icons';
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
  type ComputerDockDotColor,
  type ComputerDockPreview,
  type ComputerDockView,
  type DeriveComputerStateInput,
} from '@/lib/session/computer-steps';
import { MOTION, THEME, withAlpha } from '@/lib/utils/theme';
import {
  useComputerSheetStore,
  type ComputerWindowRect,
} from '@/stores/computer-sheet-store';

import { useDesktopThumbnail } from './useDesktopThumbnail';

export interface ComputerDockProps {
  sessionId: string;
  turns: ReadonlyArray<SessionLogTurn>;
  isBusy: boolean;
  sandboxUrl?: string;
  sandboxStatus?: DeriveComputerStateInput['sandboxStatus'];
  queuedCount?: number;
}

/**
 * Plane 1 (Status Tray) + Plane 2 (Composer wrapper) container.
 * Renders the quiet, flat, hairline tinted tray behind both `ComputerDock`
 * and `SessionChatInput` without modifying `SessionChatInput.tsx`.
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
      {/* Plane 1: Status Tray — quiet, flat, hairline, theme-tinted muted surface */}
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

function resolveOrbColor(color: ComputerDockDotColor, isDark: boolean): string {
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

/**
 * 10dp orb inside a 20dp soft glow halo.
 * Pulses ONLY when `animated` (working) and `!reducedMotion`.
 */
const StatusOrb = memo(function StatusOrb({
  color,
  animated,
  isDark,
  reducedMotion,
  g,
}: {
  color: ComputerDockDotColor;
  animated: boolean;
  isDark: boolean;
  reducedMotion: boolean;
  g: ComputerDockGeometry;
}) {
  const pulse = useSharedValue(1);
  const shouldPulse = animated && !reducedMotion;

  useEffect(() => {
    if (shouldPulse) {
      pulse.value = withRepeat(
        withSequence(
          withTiming(0.42, { duration: 900, easing: Easing.inOut(Easing.ease) }),
          withTiming(1, { duration: 900, easing: Easing.inOut(Easing.ease) }),
        ),
        -1,
        false,
      );
    } else {
      pulse.value = 1;
    }
  }, [shouldPulse, pulse]);

  const haloStyle = useAnimatedStyle(() => ({
    opacity: shouldPulse ? 0.35 + 0.65 * pulse.value : 0.72,
    transform: [{ scale: shouldPulse ? 0.86 + 0.24 * pulse.value : 1 }],
  }));

  const coreStyle = useAnimatedStyle(() => ({
    opacity: shouldPulse ? 0.78 + 0.22 * pulse.value : 1,
  }));

  const orbColor = resolveOrbColor(color, isDark);
  const haloColor = withAlpha(orbColor, isDark ? 0.28 : 0.22);

  return (
    <View
      testID={`computer-dock-orb-${color}`}
      style={{
        width: g.orbSize,
        height: g.orbSize,
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'visible',
      }}
    >
      <Reanimated.View
        pointerEvents="none"
        style={[
          {
            position: 'absolute',
            width: g.orbHaloSize,
            height: g.orbHaloSize,
            borderRadius: g.orbHaloSize / 2,
            backgroundColor: haloColor,
          },
          haloStyle,
        ]}
      />
      <Reanimated.View
        style={[
          {
            width: g.orbSize,
            height: g.orbSize,
            borderRadius: g.orbSize / 2,
            backgroundColor: orbColor,
          },
          coreStyle,
        ]}
      />
    </View>
  );
});

/**
 * Crossfading live desktop thumbnail inside the 60x40 miniature window.
 */
const CrossfadeScreenshot = memo(function CrossfadeScreenshot({
  uri,
  reducedMotion,
}: {
  uri: string;
  reducedMotion: boolean;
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
    <View style={{ width: '100%', height: '100%', position: 'relative' }}>
      {prevUri ? (
        <Image
          source={{ uri: prevUri }}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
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

/**
 * Plane 3 — 60x40dp (3:2) miniature computer window breaking 8dp above the tray.
 * Highest elevation; the ONLY element with a shadow (or lighter rim + glow in dark).
 */
const MiniatureWindow = memo(function MiniatureWindow({
  preview,
  dimmed,
  isDark,
  reducedMotion,
  g,
}: {
  preview: ComputerDockPreview;
  dimmed: boolean;
  isDark: boolean;
  reducedMotion: boolean;
  g: ComputerDockGeometry;
}) {
  const surfaceBg = isDark ? THEME.dark.card : THEME.light.background;
  const borderColor = isDark
    ? withAlpha(THEME.dark.foreground, 0.18)
    : withAlpha(THEME.light.foreground, 0.08);
  const innerBg = isDark ? THEME.dark.background : THEME.light.surface;

  const shadowStyle = isDark
    ? {
        shadowColor: THEME.dark.foreground,
        shadowOpacity: 0.14,
        shadowRadius: 6,
        shadowOffset: { width: 0, height: 2 },
        elevation: 3,
      }
    : {
        shadowColor: '#000000',
        shadowOpacity: 0.14,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 3 },
        elevation: 5,
      };

  const contentOpacity = dimmed ? 0.62 : 1;

  return (
    <View
      testID="computer-dock-window"
      style={[
        {
          width: g.windowWidth,
          height: g.windowHeight,
          borderRadius: g.windowRadius,
          borderWidth: 1,
          borderColor,
          backgroundColor: surfaceBg,
        },
        shadowStyle,
      ]}
    >
      <View
        style={{
          flex: 1,
          borderRadius: g.windowRadius - 1,
          overflow: 'hidden',
          backgroundColor: innerBg,
          opacity: contentOpacity,
        }}
      >
        {preview.kind === 'browser' && preview.screenshotUrl ? (
          <CrossfadeScreenshot uri={preview.screenshotUrl} reducedMotion={reducedMotion} />
        ) : preview.kind === 'browser' ? (
          <View
            testID="computer-dock-window-browser"
            style={{ flex: 1, padding: 5, justifyContent: 'space-between' }}
          >
            <View
              style={{
                height: 6,
                borderRadius: 3,
                backgroundColor: isDark
                  ? withAlpha(THEME.dark.foreground, 0.1)
                  : withAlpha(THEME.light.foreground, 0.07),
              }}
            />
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
              <Icon
                as={preview.restricted ? WarningCircleIcon : GlobeIcon}
                size={11}
                color={
                  preview.restricted
                    ? THEME.accent.red
                    : isDark
                      ? THEME.dark.mutedForeground
                      : THEME.light.mutedForeground
                }
              />
              <Text
                style={{
                  fontSize: 7.5,
                  lineHeight: 10,
                  color: isDark ? THEME.dark.foreground : THEME.light.foreground,
                  flex: 1,
                }}
                numberOfLines={1}
                allowFontScaling={false}
              >
                {preview.host || 'browser'}
              </Text>
            </View>
            <View
              style={{
                height: 5,
                width: '72%',
                borderRadius: 2.5,
                backgroundColor: isDark
                  ? withAlpha(THEME.dark.foreground, 0.08)
                  : withAlpha(THEME.light.foreground, 0.05),
              }}
            />
          </View>
        ) : preview.kind === 'terminal' ? (
          <View
            testID="computer-dock-window-terminal"
            style={{
              flex: 1,
              backgroundColor: THEME.dark.background,
              paddingHorizontal: 5,
              paddingVertical: 4,
              justifyContent: 'center',
              gap: 2,
            }}
          >
            {preview.lines.slice(0, 3).map((line, idx) => (
              <Text
                key={idx}
                numberOfLines={1}
                allowFontScaling={false}
                style={{
                  fontFamily: monoFont,
                  fontSize: 6.5,
                  lineHeight: 9,
                  color: idx === 0 ? THEME.dark.foreground : THEME.dark.mutedForeground,
                }}
              >
                {line}
              </Text>
            ))}
          </View>
        ) : preview.kind === 'files' ? (
          <View
            testID="computer-dock-window-files"
            style={{
              flex: 1,
              paddingHorizontal: 5,
              paddingVertical: 4,
              justifyContent: 'center',
              alignItems: 'center',
              gap: 3,
            }}
          >
            <Icon
              as={FileCodeIcon}
              size={14}
              color={isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground}
            />
            <Text
              numberOfLines={1}
              allowFontScaling={false}
              style={{
                fontFamily: monoFont,
                fontSize: 7,
                lineHeight: 9,
                color: isDark ? THEME.dark.foreground : THEME.light.foreground,
              }}
            >
              {preview.fileName}
            </Text>
          </View>
        ) : preview.kind === 'mcp' ? (
          <View
            testID="computer-dock-window-tool"
            style={{
              flex: 1,
              paddingHorizontal: 5,
              justifyContent: 'center',
              alignItems: 'center',
              gap: 2,
            }}
          >
            <Icon
              as={CpuIcon}
              size={14}
              color={isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground}
            />
            <Text
              numberOfLines={1}
              allowFontScaling={false}
              style={{
                fontSize: 7,
                lineHeight: 9,
                color: isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground,
              }}
            >
              {preview.label}
            </Text>
          </View>
        ) : (
          <View
            testID="computer-dock-window-inactive"
            style={{
              flex: 1,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon
              as={
                preview.reason === 'offline'
                  ? WifiSlashIcon
                  : preview.reason === 'error' || preview.reason === 'network_restricted'
                    ? WarningCircleIcon
                    : MonitorIcon
              }
              size={18}
              color={
                preview.reason === 'error' || preview.reason === 'network_restricted'
                  ? THEME.accent.red
                  : isDark
                    ? withAlpha(THEME.dark.mutedForeground, 0.72)
                    : withAlpha(THEME.light.mutedForeground, 0.58)
              }
            />
          </View>
        )}
      </View>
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
  onPress?: () => void;
  windowRef?: React.RefObject<ComputerDockWindowRef | null>;
}

/**
 * Pure presentational dock band + protruding window.
 * Used by both `ComputerDock` (active thread) and `SessionConnecting` (waking
 * thread), and directly renderable in component tests & visual verification.
 */
export const ComputerDockVisual = memo(function ComputerDockVisual({
  view,
  isRtl,
  isDark,
  reducedMotion = false,
  trayWidth,
  onPress,
  windowRef,
}: ComputerDockVisualProps) {
  const g = useMemo(() => computeComputerDockGeometry(trayWidth), [trayWidth]);
  const dir = useMemo(() => resolveDockDirectionalLayout(g, isRtl), [g, isRtl]);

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
      <Pressable
        testID="session-computer-dock-button"
        accessibilityRole="button"
        accessibilityLabel={view.accessibilityLabel}
        onPress={onPress}
        disabled={!onPress}
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: 0,
          height: g.tapTargetHeight,
          overflow: 'visible',
        }}
        className="active:opacity-85"
      >
        {/* Plane 3: Protruding 60x40 miniature window (8dp above tray top) */}
        <View
          ref={windowRef}
          collapsable={false}
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: g.windowTop,
            left: dir.windowLeft,
            right: dir.windowRight,
            zIndex: 10,
          }}
        >
          <MiniatureWindow
            preview={view.preview}
            dimmed={view.previewDimmed}
            isDark={isDark}
            reducedMotion={reducedMotion}
            g={g}
          />
        </View>

        {/* Status orb + label vertically centered in the 44dp BAND (NOT on the window) */}
        <View
          testID="computer-dock-band"
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: g.trayTop,
            left: g.trayHorizontalInset,
            right: g.trayHorizontalInset,
            height: g.bandHeight,
            flexDirection: isRtl ? 'row-reverse' : 'row',
            alignItems: 'center',
            paddingLeft: isRtl ? dir.statusRowInsetEnd : dir.statusRowInsetStart,
            paddingRight: isRtl ? dir.statusRowInsetStart : dir.statusRowInsetEnd,
            gap: g.labelGapFromOrb,
          }}
        >
          <StatusOrb
            color={view.dotColor}
            animated={view.dotAnimated}
            isDark={isDark}
            reducedMotion={reducedMotion}
            g={g}
          />

          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: isRtl ? 'row-reverse' : 'row',
              alignItems: 'baseline',
              gap: 6,
            }}
          >
            <Text
              testID="computer-dock-label"
              className="shrink-0 font-roobert-medium text-foreground"
              numberOfLines={1}
              maxFontSizeMultiplier={1.35}
              style={{
                fontSize: g.labelFontSize,
                lineHeight: 20,
                textAlign: isRtl ? 'right' : 'left',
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
                maxFontSizeMultiplier={1.35}
                style={{
                  fontSize: g.detailFontSize,
                  lineHeight: 18,
                  textAlign: isRtl ? 'right' : 'left',
                }}
              >
                {`· ${view.detail}`}
              </Text>
            ) : null}
          </View>
        </View>
      </Pressable>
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

  // Only appear/disappear animates; band height stays strictly constant across states.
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
    transform: [{ translateY: (1 - appearProgress.value) * 6 }],
  }));

  const handlePress = useCallback(() => {
    haptics.tap();
    const defaultTab =
      state.activeSurface === 'browser' && state.desktopProxyUrl ? 'desktop' : 'steps';
    const node = windowRef.current;
    if (node && typeof node.measureInWindow === 'function') {
      node.measureInWindow((x: number, y: number, width: number, height: number) => {
        const rect: ComputerWindowRect | null =
          width > 0 && height > 0 ? { x, y, width, height } : null;
        openComputer(sessionId, defaultTab, rect);
      });
      return;
    }
    openComputer(sessionId, defaultTab, null);
  }, [openComputer, sessionId, state.activeSurface, state.desktopProxyUrl]);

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
        onPress={handlePress}
        windowRef={windowRef}
      />
    </Reanimated.View>
  );
}

export const ComputerDock = memo(ComputerDockImpl);
