/**
 * ComputerDock — Manus-inspired 3-plane floating miniature computer card + live
 * status bar anchored cleanly above `SessionChatInput` (without altering it).
 *
 * Scope & Philosophy:
 * 1. Recessed Status Tray (`ComputerDockShell`): Soft tinted backing rising
 *    behind the Composer card with no heavy double border clash.
 * 2. Floating Miniature Computer Card: `64x44dp` elevated card rising `8dp`
 *    above the tray start edge. Renders real previews when available (live
 *    validated browser/desktop frame, real miniature terminal/file/tool text
 *    snippet) or an honest monitor silhouette + concise caption when no
 *    preview exists — never a blank/black box and never repeating `"agent"`.
 * 3. Live Status Indicator (`ManusLiveStatusOrb`): Plays the verbatim MIT
 *    `live-status-loading.json` Lottie animation from `Simpleyyt/ai-manus` at
 *    `speed={2}` ONLY during real `Working`, and switches immediately to a
 *    calm static indicator on `Ready`, `Waiting`, `Error`, `Offline`, or
 *    `Stopped`.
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
  FileCodeIcon,
  GlobeIcon,
  LightningIcon,
  MonitorIcon,
  PlugIcon,
  WarningCircleIcon,
  WifiSlashIcon,
} from '@/lib/icons';
import { useOnlineStatus } from '@/lib/network/use-online-status';
import { startProjectSession } from '@/lib/projects/projects-client';
import {
  computeComputerDockGeometry,
  resolveDockDirectionalLayout,
} from '@/lib/session/computer-dock-geometry';
import {
  deriveComputerDockView,
  deriveComputerState,
  getComputerCopy,
  shouldShowComputerDock,
  type ComputerDockPreview,
  type ComputerDockView,
  type DeriveComputerStateInput,
} from '@/lib/session/computer-steps';
import { MOTION, THEME, withAlpha } from '@/lib/utils/theme';
import {
  useComputerSheetStore,
  type ComputerSheetTab,
  type ComputerWindowRect,
} from '@/stores/computer-sheet-store';

import { ManusLiveStatusOrb } from './ManusLiveStatusOrb';
import { useDesktopThumbnail } from './useDesktopThumbnail';

export interface ComputerDockProps {
  sessionId: string;
  turns: ReadonlyArray<SessionLogTurn>;
  isBusy: boolean;
  /** True when the session awaits user input (pending question or permission). */
  isWaitingForUser?: boolean;
  /** Latest turn error when the session is not busy. */
  turnError?: DeriveComputerStateInput['turnError'];
  sandboxUrl?: string;
  sandboxStatus?: DeriveComputerStateInput['sandboxStatus'];
  queuedCount?: number;
  projectId?: string;
  projectSessionId?: string;
}

/**
 * Recessed soft-tinted tray wrapping the status band and `SessionChatInput`
 * below it without modifying `SessionChatInput.tsx`.
 * Uses an ultra-subtle hairline edge instead of a heavy stacked border so it
 * frames the Composer card lightly, matching the Manus mobile silhouette.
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

  // Keep child slot 0 (tray or null) and slot 1 ({children}) structurally
  // identical across active=false <-> active=true so React NEVER unmounts and
  // remounts SessionChatInput when the agent transitions between idle and busy.
  return (
    <View
      style={active ? { position: 'relative' } : undefined}
      testID={active ? 'session-computer-shell' : undefined}
    >
      {active ? (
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
            borderColor: withAlpha(
              isDark ? THEME.dark.foreground : THEME.light.foreground,
              isDark ? 0.1 : 0.05,
            ),
            backgroundColor: isDark ? THEME.dark.muted : THEME.light.card,
          }}
        />
      ) : null}
      {children}
    </View>
  );
}

/**
 * Smooth crossfading real live screenshot inside the floating miniature card.
 * Retains the previous valid frame during swap so there is zero flash.
 */
const MiniScreenshotFrame = memo(function MiniScreenshotFrame({
  uri,
  dimmed,
  reducedMotion,
}: {
  uri: string;
  dimmed: boolean;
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
    <View style={{ width: '100%', height: '100%', opacity: dimmed ? 0.72 : 1 }}>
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

function resolveInactiveCardCaption(
  reason: Extract<ComputerDockPreview, { kind: 'inactive' }>['reason'],
  isRtl: boolean,
): string {
  switch (reason) {
    case 'working':
      return isRtl ? 'يعمل' : 'Working';
    case 'stopped':
      return isRtl ? 'غير نشط' : 'Computer inactive';
    case 'waking':
      return isRtl ? 'جارٍ التشغيل' : 'Waking up';
    case 'offline':
      return isRtl ? 'غير متصل' : 'Offline';
    case 'error':
    case 'network_restricted':
      return isRtl ? 'تنبيه' : 'Check status';
    case 'waiting':
      return isRtl ? 'بانتظار ردك' : 'Waiting';
    case 'empty':
    case 'idle':
    default:
      return isRtl ? 'جاهز' : 'Computer ready';
  }
}

/**
 * Interior surface of the floating 64x44dp miniature computer card.
 * - Real browser/desktop image when a validated frame is available.
 * - Authentic miniature text/output preview when terminal, files, browser text,
 *   or connector output is active (matching Manus active card thumbnail).
 * - Clean muted monitor silhouette + concise caption when no preview exists
 *   (matching Manus inactive card thumbnail — never blank or black).
 */
const MiniCardContent = memo(function MiniCardContent({
  preview,
  dimmed,
  isDark,
  isRtl,
  reducedMotion,
}: {
  preview: ComputerDockPreview;
  dimmed: boolean;
  isDark: boolean;
  isRtl: boolean;
  reducedMotion: boolean;
}) {
  const mutedInk = isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground;
  const subtleInk = withAlpha(
    isDark ? THEME.dark.foreground : THEME.light.foreground,
    isDark ? 0.42 : 0.34,
  );
  const bodyInk = withAlpha(
    isDark ? THEME.dark.foreground : THEME.light.foreground,
    isDark ? 0.8 : 0.72,
  );

  if (preview.kind === 'browser' && preview.screenshotUrl) {
    return (
      <MiniScreenshotFrame
        uri={preview.screenshotUrl}
        dimmed={dimmed}
        reducedMotion={reducedMotion}
      />
    );
  }

  if (preview.kind === 'terminal') {
    const lines = preview.lines.slice(0, 4);
    return (
      <View
        testID="computer-dock-preview-terminal"
        style={{
          flex: 1,
          paddingHorizontal: 5,
          paddingVertical: 4,
          justifyContent: 'center',
          gap: 1.5,
          opacity: dimmed ? 0.72 : 1,
        }}
      >
        {lines.map((line, idx) => (
          <Text
            key={`${idx}-${line.slice(0, 12)}`}
            numberOfLines={1}
            allowFontScaling={false}
            style={{
              fontFamily: 'monospace',
              fontSize: 6,
              lineHeight: 7.5,
              color: idx === 0 ? bodyInk : mutedInk,
            }}
          >
            {line}
          </Text>
        ))}
      </View>
    );
  }

  if (preview.kind === 'browser') {
    return (
      <View
        testID="computer-dock-preview-browser-text"
        style={{
          flex: 1,
          paddingHorizontal: 5,
          paddingVertical: 4,
          justifyContent: 'center',
          gap: 2,
          opacity: dimmed ? 0.72 : 1,
        }}
      >
        <View style={{ flexDirection: isRtl ? 'row-reverse' : 'row', alignItems: 'center', gap: 3 }}>
          <Icon
            as={preview.restricted ? WarningCircleIcon : GlobeIcon}
            size={9}
            color={preview.restricted ? THEME.accent.red : THEME.accent.blue}
          />
          <Text
            numberOfLines={1}
            allowFontScaling={false}
            style={{
              flex: 1,
              fontSize: 6.5,
              lineHeight: 8,
              color: bodyInk,
              textAlign: isRtl ? 'right' : 'left',
            }}
          >
            {preview.host}
          </Text>
        </View>
        {preview.pageTitle ? (
          <Text
            numberOfLines={2}
            allowFontScaling={false}
            style={{
              fontSize: 5.5,
              lineHeight: 7,
              color: mutedInk,
              textAlign: isRtl ? 'right' : 'left',
            }}
          >
            {preview.pageTitle}
          </Text>
        ) : null}
      </View>
    );
  }

  if (preview.kind === 'files') {
    const hasDiff = (preview.additions ?? 0) > 0 || (preview.deletions ?? 0) > 0;
    return (
      <View
        testID="computer-dock-preview-files"
        style={{
          flex: 1,
          paddingHorizontal: 5,
          paddingVertical: 4,
          justifyContent: 'center',
          gap: 2,
          opacity: dimmed ? 0.72 : 1,
        }}
      >
        <View style={{ flexDirection: isRtl ? 'row-reverse' : 'row', alignItems: 'center', gap: 3 }}>
          <Icon as={FileCodeIcon} size={9} color={mutedInk} />
          <Text
            numberOfLines={1}
            allowFontScaling={false}
            style={{
              flex: 1,
              fontSize: 6.5,
              lineHeight: 8,
              color: bodyInk,
              textAlign: isRtl ? 'right' : 'left',
            }}
          >
            {preview.fileName}
          </Text>
        </View>
        {hasDiff ? (
          <Text
            numberOfLines={1}
            allowFontScaling={false}
            style={{
              fontFamily: 'monospace',
              fontSize: 6,
              lineHeight: 7.5,
              color: mutedInk,
              textAlign: isRtl ? 'right' : 'left',
            }}
          >
            {`+${preview.additions ?? 0} -${preview.deletions ?? 0}`}
          </Text>
        ) : null}
      </View>
    );
  }

  if (preview.kind === 'mcp') {
    return (
      <View
        testID="computer-dock-preview-mcp"
        style={{
          flex: 1,
          paddingHorizontal: 5,
          paddingVertical: 4,
          justifyContent: 'center',
          gap: 2,
          opacity: dimmed ? 0.72 : 1,
        }}
      >
        <View style={{ flexDirection: isRtl ? 'row-reverse' : 'row', alignItems: 'center', gap: 3 }}>
          <Icon as={PlugIcon} size={9} color={mutedInk} />
          <Text
            numberOfLines={1}
            allowFontScaling={false}
            style={{
              flex: 1,
              fontSize: 6.5,
              lineHeight: 8,
              color: bodyInk,
              textAlign: isRtl ? 'right' : 'left',
            }}
          >
            {preview.label}
          </Text>
        </View>
        {preview.snippet ? (
          <Text
            numberOfLines={2}
            allowFontScaling={false}
            style={{
              fontSize: 5.5,
              lineHeight: 7,
              color: mutedInk,
              textAlign: isRtl ? 'right' : 'left',
            }}
          >
            {preview.snippet}
          </Text>
        ) : null}
      </View>
    );
  }

  // Honest inactive / ready / error / offline placeholder (matching Manus 143716)
  const isOffline = preview.reason === 'offline';
  const isError = preview.reason === 'error' || preview.reason === 'network_restricted';
  const caption = resolveInactiveCardCaption(preview.reason, isRtl);

  return (
    <View
      testID={`computer-dock-preview-inactive-${preview.reason}`}
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 4,
        gap: 2.5,
      }}
    >
      <Icon
        as={isOffline ? WifiSlashIcon : isError ? WarningCircleIcon : MonitorIcon}
        size={15}
        color={isError ? THEME.accent.red : subtleInk}
      />
      <Text
        numberOfLines={1}
        allowFontScaling={false}
        style={{
          fontSize: 5.5,
          lineHeight: 7,
          color: mutedInk,
          textAlign: 'center',
        }}
      >
        {caption}
      </Text>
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
  wakeLabel?: string;
  wakingNow?: boolean;
  onPress?: () => void;
  onWake?: () => void;
  windowRef?: React.RefObject<ComputerDockWindowRef | null>;
}

/**
 * Pure presentational 3-plane Computer Dock:
 * Floating miniature computer card (Plane 2) + Manus live status orb & label (Plane 3)
 * sitting over `ComputerDockShell`'s recessed tray (Plane 1).
 * Used by both `ComputerDock` and `SessionConnecting` (`WakingDockComposer`).
 */
export const ComputerDockVisual = memo(function ComputerDockVisual({
  view,
  isRtl,
  isDark,
  reducedMotion = false,
  trayWidth,
  wakeLabel = 'Wake',
  wakingNow = false,
  onPress,
  onWake,
  windowRef,
}: ComputerDockVisualProps) {
  const g = useMemo(() => computeComputerDockGeometry(trayWidth), [trayWidth]);
  const dir = useMemo(() => resolveDockDirectionalLayout(g, isRtl), [g, isRtl]);
  const showWakeButton = Boolean(view.canWake && onWake);

  const cardSurface = isDark ? THEME.dark.card : THEME.light.background;
  const cardBorder = withAlpha(
    isDark ? THEME.dark.foreground : THEME.light.foreground,
    isDark ? 0.14 : 0.08,
  );
  const shadowColor = THEME.light.foreground;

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
      {/* Plane 3: Status band hit target + ManusLiveStatusOrb + Status text */}
      <View
        testID="computer-dock-band"
        style={{
          position: 'absolute',
          top: g.trayTop,
          left: dir.isRtl ? dir.statusRowEnd : dir.statusRowStart,
          right: dir.isRtl ? dir.statusRowStart : dir.statusRowEnd,
          height: g.bandHeight,
          flexDirection: dir.flexDirection,
          alignItems: 'center',
          gap: g.labelGapFromOrb,
        }}
      >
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
            gap: g.labelGapFromOrb,
          }}
          className="active:opacity-75"
        >
          <ManusLiveStatusOrb
            color={view.dotColor}
            mode={view.pulseMode}
            isDark={isDark}
            reducedMotion={reducedMotion}
            size={g.orbStageSize}
          />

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
        </Pressable>

        {/* Contextual Wake pill only when sandbox is stopped */}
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
              flexShrink: 0,
            }}
            className="active:opacity-80"
          >
            {wakingNow ? (
              <KortixLoader size="small" customSize={12} forceTheme={isDark ? 'light' : 'dark'} />
            ) : (
              <Icon
                as={LightningIcon}
                size={12}
                color={isDark ? THEME.dark.background : THEME.light.background}
              />
            )}
            <Text
              className="font-roobert-medium text-xs text-background"
              allowFontScaling={false}
              style={{ lineHeight: 15 }}
            >
              {wakeLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Plane 2: Floating miniature computer card protruding +8dp above the recessed tray */}
      <Pressable
        testID="computer-dock-window"
        accessibilityRole="button"
        accessibilityLabel={view.accessibilityLabel}
        onPress={onPress}
        disabled={!onPress}
        hitSlop={4}
        style={{
          position: 'absolute',
          top: g.windowTop,
          left: dir.windowLeft,
          right: dir.windowRight,
          width: g.windowWidth,
          height: g.windowHeight,
          zIndex: 20,
          borderRadius: g.windowRadius,
          backgroundColor: cardSurface,
          shadowColor,
          shadowOpacity: isDark ? 0.34 : 0.11,
          shadowRadius: 8,
          shadowOffset: { width: 0, height: 3 },
          elevation: 4,
        }}
        className="active:opacity-85"
      >
        <View
          ref={windowRef}
          collapsable={false}
          style={{
            width: '100%',
            height: '100%',
            borderRadius: g.windowRadius,
            borderWidth: 1,
            borderColor: cardBorder,
            backgroundColor: cardSurface,
            overflow: 'hidden',
          }}
        >
          <MiniCardContent
            preview={view.preview}
            dimmed={view.previewDimmed}
            isDark={isDark}
            isRtl={isRtl}
            reducedMotion={reducedMotion}
          />
        </View>
      </Pressable>
    </View>
  );
});

function ComputerDockImpl({
  sessionId,
  turns,
  isBusy,
  isWaitingForUser = false,
  turnError = null,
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
        isWaitingForUser,
        turnError,
        isOffline,
        sandboxUrl,
        sandboxStatus,
        reachability,
        locale: currentLanguage,
      }),
    [turns, isBusy, isWaitingForUser, turnError, isOffline, sandboxUrl, sandboxStatus, reachability, currentLanguage],
  );

  const pollVisualThumbnail =
    state.isSessionLive &&
    !isSheetOpen &&
    Boolean(state.desktopScreenshotUrl) &&
    (state.currentRunStep?.surface === 'browser' ||
      Boolean(state.currentRunStep?.isComputerAction));

  const liveThumbUri = useDesktopThumbnail(
    state.desktopScreenshotUrl,
    pollVisualThumbnail,
    state.currentTurnId,
  );

  const dockView = useMemo(
    () => deriveComputerDockView(state, currentLanguage, t, liveThumbUri, queuedCount),
    [state, currentLanguage, t, liveThumbUri, queuedCount],
  );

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
    const activeStep = state.currentRunStep ?? state.activeStep;
    const defaultTab: ComputerSheetTab =
      activeStep?.surface === 'browser' && state.desktopProxyUrl ? 'desktop' : 'steps';
    openWithMeasuredRect(defaultTab);
  }, [openWithMeasuredRect, state.currentRunStep, state.activeStep, state.desktopProxyUrl]);

  const handleWake = useCallback(async () => {
    if (!projectId || !projectSessionId || wakingNow) return;
    haptics.tap();
    setWakingNow(true);
    try {
      await startProjectSession(projectId, projectSessionId, { waitMs: 15_000 });
    } catch {
      openWithMeasuredRect('steps');
    } finally {
      setWakingNow(false);
    }
  }, [projectId, projectSessionId, wakingNow, openWithMeasuredRect]);

  const dockVisible = shouldShowComputerDock({
    turns,
    isBusy,
    isWaitingForUser,
    isOffline,
    sandboxUrl,
    sandboxStatus,
    reachability,
    turnError,
  });

  if (!dockVisible) {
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
        wakeLabel={wakingNow ? copy.wakingAction : copy.wakeShort}
        wakingNow={wakingNow}
        onPress={handlePress}
        onWake={projectId && projectSessionId && dockView.canWake ? () => void handleWake() : undefined}
        windowRef={windowRef}
      />
    </Reanimated.View>
  );
}

export const ComputerDock = memo(ComputerDockImpl);

export interface SessionComputerComposerShellProps extends ComputerDockProps {
  hasQuestion?: boolean;
  /** Optional status pill (e.g. SandboxHealthPill) rendered only while the dock is hidden. */
  whenHidden?: React.ReactNode;
  children?: React.ReactNode;
}

/**
 * Synchronized composer wrapper so `ComputerDockShell`, `ComputerDock`, and
 * fallback health pills always share the exact same live-execution gate without
 * subscribing the parent transcript screen to network/reachability hooks.
 */
export const SessionComputerComposerShell = memo(function SessionComputerComposerShell({
  sessionId,
  turns,
  isBusy,
  hasQuestion = false,
  isWaitingForUser = false,
  turnError = null,
  sandboxUrl,
  sandboxStatus,
  queuedCount,
  projectId,
  projectSessionId,
  whenHidden,
  children,
}: SessionComputerComposerShellProps) {
  const isOnline = useOnlineStatus();
  const isOffline = !isOnline;
  const reachability = useSandboxReachability(sandboxUrl);

  const dockVisible =
    !hasQuestion &&
    shouldShowComputerDock({
      turns,
      isBusy,
      isWaitingForUser,
      isOffline,
      sandboxUrl,
      sandboxStatus,
      reachability,
      turnError,
    });

  return (
    <>
      {!hasQuestion && !dockVisible ? whenHidden : null}
      <ComputerDockShell active={dockVisible}>
        {dockVisible ? (
          <ComputerDock
            sessionId={sessionId}
            turns={turns}
            isBusy={isBusy}
            isWaitingForUser={isWaitingForUser}
            turnError={turnError}
            sandboxUrl={sandboxUrl}
            sandboxStatus={sandboxStatus}
            queuedCount={queuedCount}
            projectId={projectId}
            projectSessionId={projectSessionId}
          />
        ) : null}
        {children}
      </ComputerDockShell>
    </>
  );
});
