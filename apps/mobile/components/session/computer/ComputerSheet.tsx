/**
 * ComputerSheet — host-gated Kortix bottom sheet for the live session computer.
 *
 * - Host-gated mounting (`if (!isOpen) return null`) guarantees `BottomSheetModal`
 *   calls `present()` once on mount and never `dismiss()` before `present()`.
 * - Normalized title: `My Kortix's computer` / `حاسوب My Kortix` (never raw slugs).
 * - Single-boundary segmented switcher (`Live view` | `Steps`) matching Kortix's
 *   flat neutral surface ladder.
 * - Live view (`LiveDesktopViewport`):
 *   1. Probes `/v1/p/:externalId/6901/` before mounting WebView to distinguish
 *      connecting / live / unreachable / no-desktop clearly.
 *   2. Injects a pre-load bridge (`buildVoxlMobileBridgeJs`) that blocks outbound
 *      `sz,w,h` resize commands, suppresses voxl's redundant native HUD pills,
 *      matches Kortix's viewport background, and monitors first frame paint with
 *      a 4.5 s watchdog before falling back to authenticated 0.8 fps live
 *      snapshots (`Live snapshot · View only`).
 *   3. Places status + controls (VitalPulseOrb, Refresh, Take/Return control,
 *      Full screen) in a clean flush bar BELOW the screen so 0% of the desktop
 *      or XFCE taskbar is obstructed.
 * - Steps view (`StepsInspectorPane`):
 *   - Clean empty state with `VitalPulseOrb` + 1-tap `Open live view` action.
 *   - Multi-surface filter chips (`All`, `Browser`, `Terminal`, `Files`, `Tools`).
 *   - 1-tap Copy action (commands/output/URL/file content) via `expo-clipboard`.
 *   - Chronological step list jump picker + timeline scrubber.
 */

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  BackHandler,
  Image,
  Linking,
  Pressable,
  ScrollView,
  View,
  type AppStateStatus,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import Reanimated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import * as Clipboard from 'expo-clipboard';
import { useColorScheme } from 'nativewind';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { authenticatedRequest, type SessionLogTurn } from '@kortix/sdk';
import { API_URL } from '@/api/config';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { KortixBottomSheetModal, SheetTitleRow } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { SessionDotMatrix } from '@/components/session/dot-matrix/session-dot-matrix';
import { useToolFilePreviewStore } from '@/components/session/tool/shared/navigation';
import { monoFont } from '@/components/session/tool/shared/styles';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useLanguage } from '@/contexts';
import { useSandboxReachability } from '@/hooks/useSandboxReachability';
import { haptics } from '@/lib/haptics';
import {
  ArrowCounterClockwiseIcon,
  ArrowSquareOutIcon,
  ArrowsOutSimpleIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpIcon,
  CheckIcon,
  CopyIcon,
  CpuIcon,
  FileCodeIcon,
  GlobeIcon,
  ListIcon,
  LockIcon,
  LockOpenIcon,
  MonitorIcon,
  MonitorPlayIcon,
  TerminalWindowIcon,
  WarningCircleIcon,
  WifiSlashIcon,
  type AppIcon,
} from '@/lib/icons';
import { useOnlineStatus } from '@/lib/network/use-online-status';
import { notifyDaytonaReconnectRequired } from '@/lib/onboarding/daytona-client';
import { startProjectSession } from '@/lib/projects/projects-client';
import { isScrollPinnedToEnd } from '@/lib/session/activity';
import {
  computeSurfaceCounts,
  deriveComputerDockView,
  deriveComputerState,
  filterStepsBySurface,
  formatComputerSheetCaption,
  getComputerCopy,
  isLocalhostPreviewUrl,
  resolveComputerStepIndex,
  type ComputerCopy,
  type ComputerStep,
  type ComputerSurface,
  type ComputerSurfaceFilter,
  type DeriveComputerStateInput,
} from '@/lib/session/computer-steps';
import { allowBrowserNavigation, isTrustedProxyUrl } from '@/lib/utils/html-embed';
import { MOTION, THEME, withAlpha } from '@/lib/utils/theme';
import {
  useComputerSheetStore,
  type ComputerWindowRect,
} from '@/stores/computer-sheet-store';
import { useTabStore } from '@/stores/tab-store';
import { useToolPreviewStore } from '@/stores/tool-preview-store';

import { arrayBufferToBase64 } from './base64';
import { VitalPulseOrb } from './VitalPulseOrb';

const DAYTONA_BILLING_URL = 'https://app.daytona.io/dashboard/billing';
const SNAP_POINTS = ['92%'];
const STREAM_PAINT_TIMEOUT_MS = 4_500;
const SNAPSHOT_FALLBACK_POLL_MS = 1_250; // ~0.8 fps calm fallback when WebCodecs fails

type SheetMode = 'live' | 'steps';

type DesktopPhase =
  | 'connecting'
  | 'stream_connecting'
  | 'stream_live'
  | 'snapshot_live'
  | 'no_desktop'
  | 'unreachable';

const SURFACE_ICONS: Record<ComputerSurface, AppIcon> = {
  terminal: TerminalWindowIcon,
  browser: GlobeIcon,
  files: FileCodeIcon,
  mcp: CpuIcon,
};

const SURFACE_ORDER: ReadonlyArray<ComputerSurface> = ['browser', 'terminal', 'files', 'mcp'];

/**
 * Injected BEFORE voxl's `client.js` loads:
 * 1. Drops outbound `sz,...` resize commands on WebSocket.send so the mobile
 *    viewer NEVER hijacks or shrinks the desktop's resolution.
 * 2. Suppresses voxl's own floating HUD/toolbar chrome and matches Kortix's
 *    viewport ground so zero stray dark buttons or harsh black bars appear.
 * 3. Reports WebCodecs availability, WebSocket open/close/error, and first
 *    painted frame back to React Native so a silent black screen can never
 *    linger.
 */
export function buildVoxlMobileBridgeJs(canvasBg: string): string {
  const safeBg = JSON.stringify(canvasBg);
  return `
(function() {
  if (window.__kortixVoxlBridge) return;
  window.__kortixVoxlBridge = true;
  function post(payload) {
    try {
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      }
    } catch (e) {}
  }

  var canvasBg = ${safeBg};
  function applyEmbedChromeReset() {
    try {
      var styleId = 'kortix-voxl-embed-style';
      if (!document.getElementById(styleId)) {
        var style = document.createElement('style');
        style.id = styleId;
        style.textContent = [
          'html, body { background: ' + canvasBg + ' !important; margin: 0 !important; padding: 0 !important; overflow: hidden !important; }',
          'body > button, body > nav, body > aside, body > header, body > footer,',
          '[role="toolbar"], .toolbar, .controls, .hud, .floating, .fab, #toolbar, #controls, #hud, #menu, #fab {',
          '  display: none !important; opacity: 0 !important; pointer-events: none !important;',
          '}'
        ].join('\\n');
        (document.head || document.documentElement).appendChild(style);
      }
      if (document.body) {
        var nodes = document.body.querySelectorAll('div, button, nav, aside, section');
        for (var i = 0; i < nodes.length; i++) {
          var el = nodes[i];
          if (!el || el.tagName === 'CANVAS' || el.tagName === 'VIDEO') continue;
          if (el.querySelector && el.querySelector('canvas, video')) continue;
          var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
          if (!cs) continue;
          if ((cs.position === 'fixed' || cs.position === 'absolute') && (el.tagName === 'BUTTON' || (el.querySelector && el.querySelector('button, svg')))) {
            el.style.setProperty('display', 'none', 'important');
            el.style.setProperty('pointer-events', 'none', 'important');
          }
        }
      }
    } catch (e) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyEmbedChromeReset);
  } else {
    applyEmbedChromeReset();
  }
  window.addEventListener('load', applyEmbedChromeReset);
  if (typeof MutationObserver === 'function') {
    var obs = new MutationObserver(function() { applyEmbedChromeReset(); });
    var startObs = function() {
      if (document.body) obs.observe(document.body, { childList: true, subtree: true });
    };
    if (document.body) startObs();
    else document.addEventListener('DOMContentLoaded', startObs);
  }

  var reportedLive = false;
  var reportedFallback = false;

  function reportLive() {
    if (reportedLive || reportedFallback) return;
    reportedLive = true;
    applyEmbedChromeReset();
    post({ type: 'voxl_live' });
  }
  function reportFallback(reason) {
    if (reportedFallback) return;
    reportedFallback = true;
    post({ type: 'voxl_fallback', reason: reason });
  }

  if (typeof window.VideoDecoder !== 'function') {
    reportFallback('no_webcodecs');
  } else {
    var OrigVideoDecoder = window.VideoDecoder;
    var PatchedVideoDecoder = function(init) {
      var wrappedInit = Object.assign({}, init || {});
      var origOutput = wrappedInit.output;
      var origError = wrappedInit.error;
      wrappedInit.output = function(frame) {
        reportLive();
        if (typeof origOutput === 'function') return origOutput.apply(this, arguments);
      };
      wrappedInit.error = function(err) {
        reportFallback('decoder_cb_error');
        if (typeof origError === 'function') return origError.apply(this, arguments);
      };
      return new OrigVideoDecoder(wrappedInit);
    };
    PatchedVideoDecoder.prototype = OrigVideoDecoder.prototype;
    if (typeof OrigVideoDecoder.isConfigSupported === 'function') {
      PatchedVideoDecoder.isConfigSupported = OrigVideoDecoder.isConfigSupported.bind(OrigVideoDecoder);
    }
    window.VideoDecoder = PatchedVideoDecoder;
  }

  if (window.CanvasRenderingContext2D && window.CanvasRenderingContext2D.prototype) {
    var origDrawImage = window.CanvasRenderingContext2D.prototype.drawImage;
    window.CanvasRenderingContext2D.prototype.drawImage = function() {
      var res = origDrawImage.apply(this, arguments);
      if (this && this.canvas && this.canvas.width > 0 && this.canvas.height > 0) {
        reportLive();
      }
      return res;
    };
  }

  var OrigWS = window.WebSocket;
  if (OrigWS) {
    var origSend = OrigWS.prototype.send;
    OrigWS.prototype.send = function(data) {
      if (typeof data === 'string' && data.indexOf('sz,') === 0) {
        return;
      }
      return origSend.call(this, data);
    };

    var PatchedWS = function(url, protocols) {
      var ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      ws.addEventListener('open', function() {
        post({ type: 'voxl_ws_open' });
      });
      ws.addEventListener('error', function() {
        reportFallback('ws_error');
      });
      ws.addEventListener('close', function(ev) {
        reportFallback('ws_close_' + (ev && ev.code ? ev.code : 0));
      });
      return ws;
    };
    PatchedWS.prototype = OrigWS.prototype;
    PatchedWS.CONNECTING = OrigWS.CONNECTING;
    PatchedWS.OPEN = OrigWS.OPEN;
    PatchedWS.CLOSING = OrigWS.CLOSING;
    PatchedWS.CLOSED = OrigWS.CLOSED;
    window.WebSocket = PatchedWS;
  }

  window.addEventListener('error', function(ev) {
    var msg = String(ev && ev.message || '');
    if (/VideoDecoder|WebCodecs|decode|codec/i.test(msg)) {
      reportFallback('decoder_error');
    }
  });
  window.addEventListener('unhandledrejection', function(ev) {
    var msg = String(ev && ev.reason || '');
    if (/VideoDecoder|WebCodecs|decode|codec|NotSupportedError/i.test(msg)) {
      reportFallback('decoder_rejection');
    }
  });
})();
true;
`;
}

function stepCopyPayload(step: ComputerStep): string {
  if (step.surface === 'terminal') {
    const parts: string[] = [];
    if (step.command) parts.push(`$ ${step.command}`);
    if (step.output.text) parts.push(step.output.text);
    if (step.errorText) parts.push(step.errorText);
    return parts.join('\n').trim();
  }
  if (step.surface === 'browser') {
    return step.url || step.output.text || step.humanDetail;
  }
  if (step.surface === 'files') {
    if (step.output.text) return step.output.text;
    return step.filePath || step.humanDetail;
  }
  return step.output.text || step.argsPreview || step.humanDetail;
}

export interface ComputerSheetProps {
  sessionId: string;
  turns: ReadonlyArray<SessionLogTurn>;
  isBusy: boolean;
  sandboxUrl?: string;
  sandboxStatus?: DeriveComputerStateInput['sandboxStatus'];
  agentName?: string;
  projectId?: string;
  projectSessionId?: string;
}

function ComputerSheetHostImpl({
  sessionId,
  turns,
  isBusy,
  sandboxUrl,
  sandboxStatus,
  agentName,
  projectId,
  projectSessionId,
}: ComputerSheetProps) {
  const isOpen = useComputerSheetStore((s) => s.openSessionId === sessionId);
  const initialTab = useComputerSheetStore((s) => s.initialTab);
  const originRect = useComputerSheetStore((s) => s.originRect);
  const closeComputer = useComputerSheetStore((s) => s.closeComputer);

  useEffect(
    () =>
      useTabStore.subscribe((state, previous) => {
        if (
          state.activeSessionId !== previous.activeSessionId ||
          state.activePageId !== previous.activePageId
        ) {
          if (useComputerSheetStore.getState().openSessionId === sessionId) {
            closeComputer();
          }
        }
      }),
    [closeComputer, sessionId],
  );

  useEffect(
    () => () => {
      if (useComputerSheetStore.getState().openSessionId === sessionId) {
        closeComputer();
      }
    },
    [closeComputer, sessionId],
  );

  if (!isOpen) return null;

  return (
    <ComputerSheetModal
      sessionId={sessionId}
      turns={turns}
      isBusy={isBusy}
      sandboxUrl={sandboxUrl}
      sandboxStatus={sandboxStatus}
      agentName={agentName}
      projectId={projectId}
      projectSessionId={projectSessionId}
      originRect={originRect}
      initialMode={initialTab === 'desktop' ? 'live' : 'steps'}
      onClose={closeComputer}
    />
  );
}

export const ComputerSheet = memo(ComputerSheetHostImpl);

// ─── Mounted Sheet Modal ─────────────────────────────────────────────────────

function ComputerSheetModal({
  sessionId,
  turns,
  isBusy,
  sandboxUrl,
  sandboxStatus,
  agentName,
  projectId,
  projectSessionId,
  originRect,
  initialMode,
  onClose,
}: ComputerSheetProps & {
  originRect: ComputerWindowRect | null;
  initialMode: SheetMode;
  onClose: () => void;
}) {
  const modalRef = useRef<BottomSheetModal>(null);
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const pageBackground = isDark ? THEME.dark.background : THEME.light.background;
  const reducedMotion = Boolean(useReducedMotion());

  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [surfaceFilter, setSurfaceFilter] = useState<ComputerSurfaceFilter>('all');
  const [showStepList, setShowStepList] = useState(false);
  const [mode, setMode] = useState<SheetMode>(initialMode);
  const [wakingNow, setWakingNow] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);

  const entrance = useSharedValue(reducedMotion ? 1 : 0);
  useEffect(() => {
    if (reducedMotion) {
      entrance.value = 1;
      return;
    }
    entrance.value = withTiming(1, {
      duration: MOTION.duration.moderate,
      easing: Easing.bezier(...MOTION.easing.out),
    });
  }, [entrance, reducedMotion]);

  const initialScale = originRect ? 0.96 : 0.985;
  const initialOffsetY = originRect ? 12 : 8;
  const viewportEntranceStyle = useAnimatedStyle(() => ({
    flex: 1,
    opacity: entrance.value,
    transform: [
      { translateY: (1 - entrance.value) * initialOffsetY },
      { scale: initialScale + (1 - initialScale) * entrance.value },
    ],
  }));

  useEffect(() => {
    modalRef.current?.present();
  }, []);

  const handleRequestClose = useCallback(() => {
    haptics.tap();
    if (modalRef.current?.dismiss) {
      modalRef.current.dismiss();
    } else {
      onClose();
    }
  }, [onClose]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      handleRequestClose();
      return true;
    });
    return () => sub.remove();
  }, [handleRequestClose]);

  const { currentLanguage } = useLanguage();
  const copy = useMemo(() => getComputerCopy(currentLanguage), [currentLanguage]);
  const isOnline = useOnlineStatus();
  const isOffline = !isOnline;
  const reachability = useSandboxReachability(sandboxUrl);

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

  const dockSummary = useMemo(
    () => deriveComputerDockView(state, currentLanguage),
    [state, currentLanguage],
  );

  const surfaceCounts = useMemo(() => computeSurfaceCounts(state.steps), [state.steps]);
  const filteredSteps = useMemo(
    () => filterStepsBySurface(state.steps, surfaceFilter),
    [state.steps, surfaceFilter],
  );

  // Reset surface filter if the filtered surface disappears.
  useEffect(() => {
    if (surfaceFilter !== 'all' && surfaceCounts.bySurface[surfaceFilter] === 0) {
      setSurfaceFilter('all');
    }
  }, [surfaceFilter, surfaceCounts]);

  const handleWakeComputer = useCallback(async () => {
    if (!projectId || !projectSessionId || wakingNow) return;
    haptics.tap();
    setWakingNow(true);
    setWakeError(null);
    try {
      await startProjectSession(projectId, projectSessionId, { waitMs: 15_000 });
    } catch (err) {
      setWakeError(err instanceof Error ? err.message : copy.desktopUnreachableHint);
    } finally {
      setWakingNow(false);
    }
  }, [projectId, projectSessionId, wakingNow, copy.desktopUnreachableHint]);

  const resolved = useMemo(
    () => resolveComputerStepIndex(filteredSteps, selectedStepId),
    [filteredSteps, selectedStepId],
  );

  const canShowLiveDesktop = Boolean(state.desktopProxyUrl);
  const effectiveMode: SheetMode = mode === 'live' && canShowLiveDesktop ? 'live' : 'steps';
  const title = copy.computerTitleFor(agentName);
  const caption = formatComputerSheetCaption(agentName, resolved.step, currentLanguage);

  const handleStepPrev = useCallback(() => {
    if (resolved.index <= 0) return;
    haptics.tap();
    const target = filteredSteps[resolved.index - 1];
    if (target) {
      setSelectedStepId(target.id);
      setShowStepList(false);
      setMode('steps');
    }
  }, [resolved.index, filteredSteps]);

  const handleStepNext = useCallback(() => {
    if (resolved.index < 0 || resolved.index >= filteredSteps.length - 1) return;
    haptics.tap();
    const nextIdx = resolved.index + 1;
    setShowStepList(false);
    if (nextIdx >= filteredSteps.length - 1) {
      setSelectedStepId(null);
    } else {
      setSelectedStepId(filteredSteps[nextIdx]?.id ?? null);
    }
  }, [resolved.index, filteredSteps]);

  const handleJumpLive = useCallback(() => {
    haptics.tap();
    setSelectedStepId(null);
    setShowStepList(false);
    if (state.activeSurface === 'browser' && state.desktopProxyUrl) {
      setMode('live');
    }
  }, [state.activeSurface, state.desktopProxyUrl]);

  const handleSelectStepFromList = useCallback((stepId: string, isLast: boolean) => {
    haptics.tap();
    setSelectedStepId(isLast ? null : stepId);
    setShowStepList(false);
  }, []);

  const total = filteredSteps.length;
  const allTotal = state.steps.length;
  const progressPct = total <= 1 ? 100 : Math.round(((resolved.index + 1) / total) * 100);
  const CaptionIcon = resolved.step ? SURFACE_ICONS[resolved.step.surface] : MonitorIcon;
  const countFill = withAlpha(
    isDark ? THEME.dark.foreground : THEME.light.foreground,
    isDark ? 0.1 : 0.06,
  );

  return (
    <KortixBottomSheetModal
      ref={modalRef}
      snapPoints={SNAP_POINTS}
      enableDynamicSizing={false}
      topInset={insets.top}
      enablePanDownToClose
      enableContentPanningGesture={false}
      backgroundStyle={{ backgroundColor: pageBackground }}
      onDismiss={onClose}
    >
      <View
        testID="session-computer-sheet"
        style={{ flex: 1, paddingBottom: Math.max(insets.bottom, 12) }}
        className="bg-background"
      >
        <SheetTitleRow title={title} onClose={handleRequestClose} />

        {/* Single-boundary flat segmented mode switcher (no double border) */}
        {canShowLiveDesktop && state.status !== 'offline' && state.status !== 'error' && state.status !== 'stopped' ? (
          <View className="px-4 pb-3">
            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse rounded-full bg-secondary p-1'
                  : 'flex-row rounded-full bg-secondary p-1'
              }
            >
              {(
                [
                  { id: 'live', label: copy.modeLive, icon: MonitorIcon },
                  { id: 'steps', label: copy.modeSteps, icon: TerminalWindowIcon },
                ] as const
              ).map((tab) => {
                const selected = effectiveMode === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    testID={`computer-sheet-mode-${tab.id}`}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      haptics.tap();
                      setMode(tab.id);
                    }}
                    className={`flex-1 items-center justify-center gap-1.5 rounded-full py-2 ${
                      copy.isRtl ? 'flex-row-reverse' : 'flex-row'
                    } ${selected ? 'bg-background' : ''}`}
                  >
                    <Icon
                      as={tab.icon}
                      size={14}
                      className={selected ? 'text-foreground' : 'text-muted-foreground'}
                    />
                    <Text
                      variant="small"
                      className={`leading-5 ${
                        selected ? 'text-foreground' : 'text-muted-foreground'
                      }`}
                    >
                      {tab.label}
                    </Text>
                    {tab.id === 'steps' && allTotal > 0 ? (
                      <View
                        style={{
                          minWidth: 18,
                          paddingHorizontal: 5,
                          paddingVertical: 1,
                          borderRadius: 999,
                          backgroundColor: countFill,
                          alignItems: 'center',
                        }}
                      >
                        <Text
                          className="font-roobert-medium text-xs text-muted-foreground"
                          style={{ fontVariant: ['tabular-nums'], lineHeight: 14 }}
                          allowFontScaling={false}
                        >
                          {allTotal > 99 ? '99+' : String(allTotal)}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Main Viewport */}
        <Reanimated.View style={viewportEntranceStyle}>
          {state.status === 'offline' ? (
            <StatusNotice
              icon={WifiSlashIcon}
              title={copy.offline}
              message={copy.offlineHint}
              copy={copy}
              orbColor="grey"
              orbMode="dormant"
              isDark={isDark}
              reducedMotion={reducedMotion}
            />
          ) : state.status === 'stopped' ? (
            <View testID="computer-sheet-inactive" className="flex-1 justify-center px-6">
              <View className="items-center gap-3 rounded-xl border border-border bg-card p-6">
                <VitalPulseOrb
                  color="grey"
                  mode="dormant"
                  isDark={isDark}
                  reducedMotion={reducedMotion}
                  size={30}
                />
                <Text variant="large" className="text-center">
                  {copy.inactive}
                </Text>
                <Text variant="muted" className="text-center leading-5">
                  {copy.stoppedHint}
                </Text>
                {wakeError ? (
                  <Text variant="small" className="text-center text-destructive leading-5">
                    {wakeError}
                  </Text>
                ) : null}
                {projectId && projectSessionId ? (
                  <Button
                    testID="computer-sheet-wake-button"
                    variant="default"
                    size="sm"
                    className="mt-1 rounded-full"
                    disabled={wakingNow}
                    onPress={() => void handleWakeComputer()}
                  >
                    <Text>{wakingNow ? copy.wakingAction : copy.wakeAction}</Text>
                  </Button>
                ) : null}
              </View>
            </View>
          ) : state.status === 'error' && state.error ? (
            <View className="flex-1 justify-center px-6">
              <View className="gap-3 rounded-xl border border-border bg-card p-5">
                <View className={copy.isRtl ? 'flex-row-reverse items-center gap-2.5' : 'flex-row items-center gap-2.5'}>
                  <VitalPulseOrb
                    color="red"
                    mode="alert"
                    isDark={isDark}
                    reducedMotion={reducedMotion}
                    size={24}
                  />
                  <Text variant="large" className="flex-1">
                    {state.error.title}
                  </Text>
                </View>
                <Text variant="muted" className="leading-5">
                  {state.error.message}
                </Text>
                {state.error.action === 'reconnect' || state.error.action === 'billing' ? (
                  <View className="flex-row gap-2 pt-1">
                    {state.error.action === 'reconnect' ? (
                      <Button
                        variant="default"
                        size="sm"
                        className="flex-1 rounded-full"
                        onPress={() => {
                          handleRequestClose();
                          notifyDaytonaReconnectRequired();
                        }}
                      >
                        <Text>{copy.reconnectDaytona}</Text>
                      </Button>
                    ) : (
                      <Button
                        variant="default"
                        size="sm"
                        className="flex-1 rounded-full"
                        onPress={() => void Linking.openURL(DAYTONA_BILLING_URL)}
                      >
                        <Text>{copy.openDaytonaBilling}</Text>
                      </Button>
                    )}
                  </View>
                ) : null}
              </View>
            </View>
          ) : effectiveMode === 'live' && state.desktopProxyUrl ? (
            <LiveDesktopViewport
              desktopProxyUrl={state.desktopProxyUrl}
              screenshotProxyUrl={state.desktopScreenshotUrl}
              title={title}
              isDark={isDark}
              reducedMotion={reducedMotion}
              isWorking={state.status === 'working'}
              copy={copy}
              networkRestricted={state.networkRestricted}
              restrictedHost={state.restrictedHost}
              isIdleDesktop={!isBusy && state.steps.length === 0}
            />
          ) : (
            <StepsInspectorPane
              sessionId={sessionId}
              state={state}
              dockSummary={dockSummary}
              filteredSteps={filteredSteps}
              resolved={resolved}
              surfaceCounts={surfaceCounts}
              surfaceFilter={surfaceFilter}
              onSurfaceFilterChange={(next) => {
                haptics.tap();
                setSurfaceFilter(next);
                setSelectedStepId(null);
                setShowStepList(false);
              }}
              showStepList={showStepList}
              onSelectStepFromList={handleSelectStepFromList}
              canOpenLiveDesktop={canShowLiveDesktop}
              onOpenLiveDesktop={() => {
                haptics.tap();
                setMode('live');
              }}
              isDark={isDark}
              reducedMotion={reducedMotion}
              copy={copy}
            />
          )}
        </Reanimated.View>

        {/* Bottom Caption + Timeline Scrubber (only when steps exist; avoids empty redundancy) */}
        {state.status !== 'offline' && state.status !== 'error' && state.status !== 'stopped' && total > 0 ? (
          <View className="gap-2.5 px-4 pt-3">
            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse items-center gap-2'
                  : 'flex-row items-center gap-2'
              }
            >
              <View className="h-6 w-6 items-center justify-center rounded-md bg-secondary">
                <Icon as={CaptionIcon} size={13} className="text-muted-foreground" />
              </View>
              <Text
                testID="computer-sheet-caption"
                variant="small"
                className="flex-1 leading-5"
                numberOfLines={1}
                style={copy.isRtl ? { textAlign: 'right' } : undefined}
              >
                {caption}
              </Text>
            </View>

            <View className="h-1 w-full overflow-hidden rounded-full bg-secondary">
              <View
                style={{ width: `${progressPct}%` }}
                className="h-full rounded-full bg-foreground"
              />
            </View>

            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse items-center justify-between'
                  : 'flex-row items-center justify-between'
              }
            >
              <Button
                variant="ghost"
                size="icon-sm"
                className="rounded-full"
                disabled={resolved.index <= 0}
                accessibilityLabel="Previous step"
                onPress={handleStepPrev}
              >
                <Icon as={copy.isRtl ? CaretRightIcon : CaretLeftIcon} size={16} />
              </Button>

              <View className={copy.isRtl ? 'flex-row-reverse items-center gap-2' : 'flex-row items-center gap-2'}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    resolved.isLive ? copy.live : copy.stepOf(resolved.index + 1, total)
                  }
                  onPress={resolved.isLive ? undefined : handleJumpLive}
                  className="flex-row items-center gap-2 rounded-full bg-secondary px-3 py-1.5 active:opacity-75"
                >
                  <VitalPulseOrb
                    color={resolved.isLive ? (state.status === 'working' ? 'blue' : 'green') : 'grey'}
                    mode={
                      resolved.isLive
                        ? state.status === 'working'
                          ? 'heartbeat'
                          : 'steady'
                        : 'dormant'
                    }
                    isDark={isDark}
                    reducedMotion={reducedMotion}
                    size={14}
                  />
                  <Text
                    variant="small"
                    className="leading-5"
                    style={{ fontVariant: ['tabular-nums'] }}
                  >
                    {resolved.isLive ? copy.live : copy.stepOf(resolved.index + 1, total)}
                  </Text>
                </Pressable>

                {effectiveMode === 'steps' && total > 1 ? (
                  <Button
                    testID="computer-step-list-toggle"
                    variant={showStepList ? 'default' : 'secondary'}
                    size="icon-sm"
                    className="rounded-full"
                    accessibilityLabel={showStepList ? copy.stepListClose : copy.stepListOpen}
                    onPress={() => {
                      haptics.tap();
                      setShowStepList((v) => !v);
                    }}
                  >
                    <Icon as={ListIcon} size={14} />
                  </Button>
                ) : null}
              </View>

              <Button
                variant="ghost"
                size="icon-sm"
                className="rounded-full"
                disabled={resolved.isLive || resolved.index >= total - 1}
                accessibilityLabel="Next step"
                onPress={handleStepNext}
              >
                <Icon as={copy.isRtl ? CaretLeftIcon : CaretRightIcon} size={16} />
              </Button>
            </View>
          </View>
        ) : null}
      </View>
    </KortixBottomSheetModal>
  );
}

// ─── Live Proxied Desktop Viewer (Zero Overlap, Zero Silent Black Screen) ────

function LiveDesktopViewport({
  desktopProxyUrl,
  screenshotProxyUrl,
  title,
  isDark,
  reducedMotion,
  isWorking,
  copy,
  networkRestricted,
  restrictedHost,
  isIdleDesktop,
}: {
  desktopProxyUrl: string;
  screenshotProxyUrl: string | null;
  title: string;
  isDark: boolean;
  reducedMotion: boolean;
  isWorking: boolean;
  copy: ComputerCopy;
  networkRestricted: boolean;
  restrictedHost: string | null;
  isIdleDesktop: boolean;
}) {
  const openPreview = useToolPreviewStore((s) => s.openPreview);
  const trusted = isTrustedProxyUrl(desktopProxyUrl, API_URL);
  const [foreground, setForeground] = useState<boolean>(
    () => AppState.currentState === 'active',
  );
  const [phase, setPhase] = useState<DesktopPhase>('connecting');
  const [headers, setHeaders] = useState<Record<string, string> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [control, setControl] = useState(false);
  const [snapshotUri, setSnapshotUri] = useState<string | null>(null);

  const canvasBg = isDark ? THEME.dark.card : THEME.light.card;
  const voxlBridgeJs = useMemo(() => buildVoxlMobileBridgeJs(canvasBg), [canvasBg]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      setForeground(next === 'active');
    });
    return () => sub.remove();
  }, []);

  // Pre-flight reachability + credential check before mounting WebView.
  useEffect(() => {
    if (!trusted || !foreground) return;
    let alive = true;
    const controller = new AbortController();
    setPhase('connecting');
    setControl(false);

    const probe = async () => {
      try {
        const req = await authenticatedRequest(desktopProxyUrl);
        if (!alive) return;
        setHeaders(req.headers);

        const res = await fetch(desktopProxyUrl, {
          method: 'GET',
          headers: req.headers,
          signal: controller.signal,
        });
        if (!alive) return;
        if (res.status === 404) {
          setPhase('no_desktop');
          return;
        }
        if (!res.ok) {
          setPhase('unreachable');
          return;
        }
        setPhase('stream_connecting');
      } catch {
        if (alive) setPhase('unreachable');
      }
    };

    void probe();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [desktopProxyUrl, trusted, foreground, attempt]);

  // Paint watchdog: if WebView H.264 stream hasn't painted within 4.5s, fall back
  // to authenticated 0.8 fps live snapshots so the user NEVER sees a silent black screen.
  useEffect(() => {
    if (phase !== 'stream_connecting') return;
    const timer = setTimeout(() => {
      if (screenshotProxyUrl) {
        setPhase('snapshot_live');
      } else {
        setPhase('unreachable');
      }
    }, STREAM_PAINT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [phase, screenshotProxyUrl]);

  // Authenticated 0.8 fps snapshot stream when WebView WebCodecs/WS fallback is active.
  useEffect(() => {
    if (phase !== 'snapshot_live' || !foreground || !screenshotProxyUrl) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;
    let failures = 0;

    const pullFrame = async () => {
      controller = new AbortController();
      try {
        const req = await authenticatedRequest(screenshotProxyUrl);
        if (!alive) return;
        const res = await fetch(screenshotProxyUrl, {
          headers: req.headers,
          signal: controller.signal,
        });
        if (!alive) return;
        if (res.ok) {
          const buf = await res.arrayBuffer();
          if (alive && buf.byteLength > 128) {
            failures = 0;
            setSnapshotUri(`data:image/png;base64,${arrayBufferToBase64(buf)}`);
          }
        } else {
          failures += 1;
          if (failures >= 3 && alive) {
            setPhase('unreachable');
            return;
          }
        }
      } catch {
        failures += 1;
        if (failures >= 3 && alive) {
          setPhase('unreachable');
          return;
        }
      }
      if (alive) {
        timer = setTimeout(() => void pullFrame(), SNAPSHOT_FALLBACK_POLL_MS);
      }
    };

    void pullFrame();
    return () => {
      alive = false;
      controller?.abort();
      if (timer) clearTimeout(timer);
    };
  }, [phase, foreground, screenshotProxyUrl]);

  const handleWebViewMessage = useCallback(
    (ev: WebViewMessageEvent) => {
      try {
        const msg = JSON.parse(ev.nativeEvent.data) as { type?: string };
        if (msg.type === 'voxl_live') {
          setPhase('stream_live');
        } else if (msg.type === 'voxl_fallback') {
          setControl(false);
          setPhase(screenshotProxyUrl ? 'snapshot_live' : 'unreachable');
        }
      } catch {}
    },
    [screenshotProxyUrl],
  );

  const handleRetry = useCallback(() => {
    haptics.tap();
    setSnapshotUri(null);
    setAttempt((n) => n + 1);
  }, []);

  const showWebView =
    foreground &&
    trusted &&
    headers !== null &&
    (phase === 'stream_connecting' || phase === 'stream_live');

  const isLiveOrSnapshot = phase === 'stream_live' || phase === 'snapshot_live';

  return (
    <View testID="computer-live-desktop" style={{ flex: 1 }} className="gap-2 px-4">
      {networkRestricted ? (
        <View
          className={`items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 ${
            copy.isRtl ? 'flex-row-reverse' : 'flex-row'
          }`}
        >
          <Icon as={WarningCircleIcon} size={14} color={THEME.accent.orange} />
          <Text variant="small" className="flex-1 leading-5" numberOfLines={2}>
            {copy.networkRestrictedHost(restrictedHost)}
          </Text>
        </View>
      ) : null}

      <View
        style={{ flex: 1 }}
        className={`overflow-hidden rounded-xl border bg-card ${
          control ? 'border-foreground' : 'border-border'
        }`}
      >
        {/* Flush non-overlapping top strip (only when controlling or idle) */}
        {control && phase === 'stream_live' ? (
          <View
            testID="desktop-controlling-strip"
            className={`items-center justify-between gap-2 bg-foreground px-3.5 py-2 ${
              copy.isRtl ? 'flex-row-reverse' : 'flex-row'
            }`}
          >
            <View className={copy.isRtl ? 'flex-row-reverse items-center gap-2' : 'flex-row items-center gap-2'}>
              <Icon as={LockOpenIcon} size={13} className="text-background" />
              <Text variant="small" className="leading-5 text-background">
                {copy.controllingBanner}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copy.returnControl}
              onPress={() => {
                haptics.tap();
                setControl(false);
              }}
              hitSlop={6}
              className="rounded-full bg-background px-2.5 py-0.5 active:opacity-80"
            >
              <Text variant="small" className="leading-5 text-foreground">
                {copy.returnControl}
              </Text>
            </Pressable>
          </View>
        ) : isIdleDesktop && isLiveOrSnapshot ? (
          <View
            testID="desktop-idle-strip"
            className="border-b border-border bg-background px-3.5 py-2"
          >
            <Text
              variant="muted"
              className="text-center leading-5"
              numberOfLines={1}
              style={copy.isRtl ? { writingDirection: 'rtl' } : undefined}
            >
              {copy.desktopIdleHint}
            </Text>
          </View>
        ) : null}

        {/* Unobstructed desktop screen surface */}
        <View style={{ flex: 1, position: 'relative', backgroundColor: canvasBg }}>
          {!trusted || !foreground || phase === 'connecting' ? (
            <View testID="desktop-state-connecting" className="flex-1 items-center justify-center gap-2.5 px-6">
              <KortixLoader size="small" />
              <Text variant="muted" className="text-center">
                {copy.desktopConnecting}
              </Text>
            </View>
          ) : phase === 'no_desktop' ? (
            <StatusNotice
              icon={MonitorIcon}
              title={copy.desktopNoDesktopTitle}
              message={copy.desktopNoDesktopHint}
              copy={copy}
              orbColor="grey"
              orbMode="dormant"
              isDark={isDark}
              reducedMotion={reducedMotion}
            />
          ) : phase === 'unreachable' ? (
            <View testID="desktop-state-unreachable" className="flex-1 items-center justify-center gap-3 px-6">
              <VitalPulseOrb
                color="red"
                mode="alert"
                isDark={isDark}
                reducedMotion={reducedMotion}
                size={28}
              />
              <Text variant="large" className="text-center">
                {copy.desktopUnreachableTitle}
              </Text>
              <Text variant="muted" className="text-center leading-5">
                {copy.desktopUnreachableHint}
              </Text>
              <Button variant="secondary" size="sm" className="rounded-full" onPress={handleRetry}>
                <Icon as={ArrowCounterClockwiseIcon} size={13} />
                <Text>{copy.reconnect}</Text>
              </Button>
            </View>
          ) : phase === 'snapshot_live' ? (
            <View testID="desktop-state-snapshot" style={{ flex: 1, backgroundColor: canvasBg }}>
              {snapshotUri ? (
                <Image
                  source={{ uri: snapshotUri }}
                  style={{ flex: 1, width: '100%', height: '100%' }}
                  resizeMode="contain"
                  accessibilityLabel={title}
                />
              ) : (
                <View className="flex-1 items-center justify-center gap-2">
                  <KortixLoader size="small" />
                  <Text variant="muted">{copy.desktopConnecting}</Text>
                </View>
              )}
            </View>
          ) : showWebView ? (
            <>
              <WebView
                key={`voxl-${attempt}`}
                source={{
                  uri: desktopProxyUrl,
                  headers,
                }}
                originWhitelist={['*']}
                onShouldStartLoadWithRequest={allowBrowserNavigation}
                injectedJavaScriptBeforeContentLoaded={voxlBridgeJs}
                onMessage={handleWebViewMessage}
                onHttpError={(ev) => {
                  if (ev.nativeEvent.statusCode >= 400) {
                    setPhase(screenshotProxyUrl ? 'snapshot_live' : 'unreachable');
                  }
                }}
                onError={() => {
                  setPhase(screenshotProxyUrl ? 'snapshot_live' : 'unreachable');
                }}
                javaScriptEnabled
                domStorageEnabled
                sharedCookiesEnabled
                thirdPartyCookiesEnabled
                mixedContentMode="never"
                allowsInlineMediaPlayback
                mediaPlaybackRequiresUserAction={false}
                style={{ flex: 1, backgroundColor: canvasBg }}
              />

              {phase === 'stream_connecting' ? (
                <View className="absolute inset-0 items-center justify-center gap-2.5 bg-card px-6">
                  <KortixLoader size="small" />
                  <Text variant="muted" className="text-center">
                    {copy.desktopConnecting}
                  </Text>
                </View>
              ) : null}

              {/* View-only shield by default (matches web SessionDesktop) */}
              {phase === 'stream_live' && !control ? (
                <Pressable
                  testID="desktop-view-shield"
                  accessibilityRole="button"
                  accessibilityLabel={copy.takeControl}
                  onPress={() => {
                    haptics.tap();
                    setControl(true);
                  }}
                  style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
                />
              ) : null}
            </>
          ) : null}
        </View>

        {/* Dedicated flush bottom toolbar — 0% overlap over XFCE dock or voxl UI */}
        {isLiveOrSnapshot ? (
          <View
            testID="desktop-control-bar"
            className={`items-center justify-between gap-2 border-t border-border bg-background px-3 py-2 ${
              copy.isRtl ? 'flex-row-reverse' : 'flex-row'
            }`}
          >
            <View
              className={`min-w-0 flex-1 items-center gap-2 ${
                copy.isRtl ? 'flex-row-reverse' : 'flex-row'
              }`}
            >
              <VitalPulseOrb
                color={isWorking ? 'blue' : 'green'}
                mode={isWorking ? 'heartbeat' : 'steady'}
                isDark={isDark}
                reducedMotion={reducedMotion}
                size={16}
              />
              <Text
                variant="small"
                className="shrink leading-5 text-muted-foreground"
                numberOfLines={1}
              >
                {phase === 'snapshot_live' ? copy.snapshotFallbackBadge : copy.liveStreamBadge}
              </Text>
            </View>

            <View className={copy.isRtl ? 'flex-row-reverse items-center gap-1.5' : 'flex-row items-center gap-1.5'}>
              <Button
                testID="desktop-refresh-button"
                variant="ghost"
                size="icon-sm"
                className="rounded-full"
                accessibilityLabel={phase === 'snapshot_live' ? copy.retryStream : copy.refreshStream}
                onPress={handleRetry}
              >
                <Icon as={ArrowCounterClockwiseIcon} size={15} className="text-muted-foreground" />
              </Button>

              {phase === 'stream_live' ? (
                <Button
                  testID="desktop-control-toggle"
                  variant={control ? 'secondary' : 'default'}
                  size="sm"
                  className="rounded-full"
                  onPress={() => {
                    haptics.tap();
                    setControl((c) => !c);
                  }}
                >
                  <Icon as={control ? LockIcon : LockOpenIcon} size={13} />
                  <Text>{control ? copy.returnControl : copy.takeControl}</Text>
                </Button>
              ) : null}

              <Button
                testID="desktop-fullscreen-button"
                variant="secondary"
                size="icon-sm"
                className="rounded-full"
                accessibilityLabel={copy.openFullScreen}
                onPress={() => {
                  haptics.tap();
                  openPreview(desktopProxyUrl, title);
                }}
              >
                <Icon as={ArrowsOutSimpleIcon} size={14} />
              </Button>
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}

// ─── Steps Inspector Pane ────────────────────────────────────────────────────

function StepsInspectorPane({
  sessionId,
  state,
  dockSummary,
  filteredSteps,
  resolved,
  surfaceCounts,
  surfaceFilter,
  onSurfaceFilterChange,
  showStepList,
  onSelectStepFromList,
  canOpenLiveDesktop,
  onOpenLiveDesktop,
  isDark,
  reducedMotion,
  copy,
}: {
  sessionId: string;
  state: ReturnType<typeof deriveComputerState>;
  dockSummary: ReturnType<typeof deriveComputerDockView>;
  filteredSteps: ReadonlyArray<ComputerStep>;
  resolved: ReturnType<typeof resolveComputerStepIndex>;
  surfaceCounts: ReturnType<typeof computeSurfaceCounts>;
  surfaceFilter: ComputerSurfaceFilter;
  onSurfaceFilterChange: (filter: ComputerSurfaceFilter) => void;
  showStepList: boolean;
  onSelectStepFromList: (stepId: string, isLast: boolean) => void;
  canOpenLiveDesktop: boolean;
  onOpenLiveDesktop: () => void;
  isDark: boolean;
  reducedMotion: boolean;
  copy: ComputerCopy;
}) {
  const scrollRef = useRef<any>(null);
  const pinnedRef = useRef(true);
  const openPreview = useToolPreviewStore((s) => s.openPreview);
  const openFilePreview = useToolFilePreviewStore((s) => s.openPreview);
  const [showDetails, setShowDetails] = useState(false);
  const [copiedStepId, setCopiedStepId] = useState<string | null>(null);

  const step = resolved.step;

  useEffect(() => {
    setShowDetails(false);
  }, [step?.id]);

  useEffect(() => {
    if (resolved.isLive && pinnedRef.current && step?.surface === 'terminal' && step?.output.text) {
      scrollRef.current?.scrollToEnd?.({ animated: false });
    }
  }, [resolved.isLive, step?.id, step?.surface, step?.output.text]);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    pinnedRef.current = isScrollPinnedToEnd(
      contentOffset.y,
      contentSize.height,
      layoutMeasurement.height,
    );
  }, []);

  const handleCopyStep = useCallback(async (target: ComputerStep) => {
    const payload = stepCopyPayload(target);
    if (!payload) return;
    haptics.tap();
    try {
      await Clipboard.setStringAsync(payload);
      setCopiedStepId(target.id);
      setTimeout(() => {
        setCopiedStepId((curr) => (curr === target.id ? null : curr));
      }, 1_600);
    } catch {}
  }, []);

  if (!step) {
    if (state.status === 'waking') {
      return (
        <StatusNotice
          icon={MonitorIcon}
          title={copy.waking}
          message={copy.wakingHint}
          copy={copy}
          orbColor="amber"
          orbMode="breathe"
          isDark={isDark}
          reducedMotion={reducedMotion}
        />
      );
    }
    return (
      <StatusNotice
        icon={MonitorIcon}
        title={copy.emptyTitle}
        message={copy.emptyHint}
        copy={copy}
        orbColor={dockSummary.dotColor}
        orbMode={dockSummary.pulseMode}
        isDark={isDark}
        reducedMotion={reducedMotion}
        action={
          canOpenLiveDesktop ? (
            <Button
              testID="computer-empty-open-live"
              variant="secondary"
              size="sm"
              className="mt-1 rounded-full"
              onPress={onOpenLiveDesktop}
            >
              <Icon as={MonitorPlayIcon} size={14} />
              <Text>{copy.openLiveDesktop}</Text>
            </Button>
          ) : null
        }
      />
    );
  }

  const SurfaceIcon = SURFACE_ICONS[step.surface];
  const hasRealLocalPreview = step.surface === 'browser' && isLocalhostPreviewUrl(step.url);
  const isBrowserOrTool = step.surface === 'browser' || step.surface === 'mcp';
  const hasCollapsibleDetails =
    isBrowserOrTool && Boolean(step.output.text || step.argsPreview || (step.surface === 'browser' && step.command));
  const canCopy = Boolean(stepCopyPayload(step));
  const isCopied = copiedStepId === step.id;

  return (
    <View testID="computer-steps-pane" style={{ flex: 1 }} className="gap-2.5 px-4">
      {/* Surface Filter Chips — appears only when multiple surfaces ran */}
      {surfaceCounts.distinctSurfaces >= 2 ? (
        <ScrollView
          testID="computer-surface-filters"
          horizontal
          showsHorizontalScrollIndicator={false}
          className="flex-grow-0"
          contentContainerStyle={{
            gap: 6,
            flexDirection: copy.isRtl ? 'row-reverse' : 'row',
          }}
        >
          {(
            [
              { id: 'all' as const, label: copy.filterAll, count: surfaceCounts.total },
              ...SURFACE_ORDER.filter((s) => surfaceCounts.bySurface[s] > 0).map((s) => ({
                id: s,
                label: copy.surfaceLabel(s),
                count: surfaceCounts.bySurface[s],
              })),
            ]
          ).map((chip) => {
            const active = surfaceFilter === chip.id;
            return (
              <Pressable
                key={chip.id}
                testID={`computer-filter-${chip.id}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => onSurfaceFilterChange(chip.id)}
                className={`flex-row items-center gap-1.5 rounded-full px-3 py-1.5 ${
                  active ? 'bg-foreground' : 'bg-secondary'
                }`}
              >
                <Text
                  variant="small"
                  className={`leading-5 ${active ? 'text-background' : 'text-foreground'}`}
                >
                  {chip.label}
                </Text>
                <Text
                  className={`font-roobert-medium text-xs ${
                    active ? 'text-background' : 'text-muted-foreground'
                  }`}
                  style={{ fontVariant: ['tabular-nums'] }}
                >
                  {String(chip.count)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      <View style={{ flex: 1 }} className="overflow-hidden rounded-xl border border-border bg-card">
        {showStepList ? (
          <SheetScrollView
            testID="computer-step-list-view"
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: 8, gap: 4 }}
          >
            {filteredSteps.map((item, idx) => {
              const ItemIcon = SURFACE_ICONS[item.surface];
              const isCurrent = item.id === step.id;
              const isLast = idx === filteredSteps.length - 1;
              return (
                <Pressable
                  key={item.id}
                  testID={`computer-step-list-item-${idx}`}
                  accessibilityRole="button"
                  onPress={() => onSelectStepFromList(item.id, isLast)}
                  className={`items-center gap-2.5 rounded-xl px-3 py-2.5 ${
                    copy.isRtl ? 'flex-row-reverse' : 'flex-row'
                  } ${isCurrent ? 'bg-background' : 'active:bg-accent'}`}
                >
                  <View className="h-7 w-7 items-center justify-center rounded-lg bg-secondary">
                    <Icon as={ItemIcon} size={14} className="text-foreground" />
                  </View>
                  <View className="min-w-0 flex-1">
                    <Text
                      variant="small"
                      className="leading-5"
                      numberOfLines={1}
                      style={copy.isRtl ? { textAlign: 'right' } : undefined}
                    >
                      {item.title}
                    </Text>
                    <Text
                      variant="muted"
                      numberOfLines={1}
                      style={copy.isRtl ? { textAlign: 'right' } : undefined}
                    >
                      {item.humanDetail}
                    </Text>
                  </View>
                  <Text
                    className="font-roobert-medium text-xs text-muted-foreground"
                    style={{ fontVariant: ['tabular-nums'] }}
                  >
                    {`#${idx + 1}`}
                  </Text>
                </Pressable>
              );
            })}
          </SheetScrollView>
        ) : (
          <>
            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse items-center justify-between gap-2 border-b border-border px-3.5 py-2.5'
                  : 'flex-row items-center justify-between gap-2 border-b border-border px-3.5 py-2.5'
              }
            >
              <View
                className={
                  copy.isRtl
                    ? 'min-w-0 flex-1 flex-row-reverse items-center gap-2'
                    : 'min-w-0 flex-1 flex-row items-center gap-2'
                }
              >
                {step.status === 'running' ? (
                  <SessionDotMatrix sessionId={sessionId} size={13} />
                ) : (
                  <Icon as={SurfaceIcon} size={15} className="text-muted-foreground" />
                )}
                <Text
                  testID="computer-step-header-title"
                  variant="small"
                  className="shrink leading-5"
                  numberOfLines={1}
                >
                  {step.title}
                </Text>
                <Text variant="muted" className="flex-1" numberOfLines={1}>
                  {step.humanDetail}
                </Text>
              </View>

              <View className={copy.isRtl ? 'flex-row-reverse items-center gap-1.5' : 'flex-row items-center gap-1.5'}>
                {hasRealLocalPreview && step.url ? (
                  <Button
                    testID="computer-open-preview-btn"
                    variant="secondary"
                    size="sm"
                    className="rounded-full"
                    onPress={() => openPreview(step.url!, step.pageTitle || step.humanDetail)}
                  >
                    <Icon as={ArrowSquareOutIcon} size={13} />
                    <Text>{copy.openPreview}</Text>
                  </Button>
                ) : step.surface === 'files' && step.diffStats ? (
                  <View className="flex-row items-center gap-1.5 rounded-full bg-secondary px-2 py-0.5">
                    <Text className="text-xs" style={{ color: THEME.accent.green, fontVariant: ['tabular-nums'] }}>
                      {`+${step.diffStats.additions}`}
                    </Text>
                    <Text className="text-xs" style={{ color: THEME.accent.red, fontVariant: ['tabular-nums'] }}>
                      {`-${step.diffStats.deletions}`}
                    </Text>
                  </View>
                ) : step.surface === 'terminal' && typeof step.exitCode === 'number' ? (
                  <View className="rounded-full bg-secondary px-2 py-0.5">
                    <Text className="text-xs text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                      {`exit ${step.exitCode}`}
                    </Text>
                  </View>
                ) : null}

                {canCopy ? (
                  <Button
                    testID="computer-step-copy-button"
                    variant="ghost"
                    size="icon-sm"
                    className="rounded-full"
                    accessibilityLabel={isCopied ? copy.copiedAction : copy.copyAction}
                    onPress={() => void handleCopyStep(step)}
                  >
                    <Icon
                      as={isCopied ? CheckIcon : CopyIcon}
                      size={14}
                      color={isCopied ? THEME.accent.green : undefined}
                      className={isCopied ? undefined : 'text-muted-foreground'}
                    />
                  </Button>
                ) : null}
              </View>
            </View>

            <SheetScrollView
              ref={scrollRef}
              style={{ flex: 1 }}
              contentContainerStyle={{ padding: 14, gap: 10 }}
              onScroll={handleScroll}
            >
              {step.networkRestricted ? (
                <View className="flex-row items-start gap-2 rounded-xl bg-secondary px-3 py-2.5">
                  <Icon as={WarningCircleIcon} size={15} color={THEME.accent.orange} />
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text variant="small" className="leading-5">
                      {copy.networkRestrictedHost(step.restrictedHost)}
                    </Text>
                    <Text variant="muted" className="leading-4">
                      {copy.networkRestrictedHint(step.restrictedHost)}
                    </Text>
                  </View>
                </View>
              ) : null}

              {step.surface === 'browser' && step.url ? (
                <View className="flex-row items-center gap-2 rounded-xl bg-secondary px-3 py-2">
                  <Icon as={GlobeIcon} size={14} className="text-muted-foreground" />
                  <View className="min-w-0 flex-1">
                    {step.pageTitle ? (
                      <Text variant="small" className="leading-5" numberOfLines={1}>
                        {step.pageTitle}
                      </Text>
                    ) : null}
                    <Text variant="muted" numberOfLines={1}>
                      {step.url}
                    </Text>
                  </View>
                </View>
              ) : null}

              {step.screenshotUrl ? (
                <View className="overflow-hidden rounded-xl border border-border bg-background">
                  <Image
                    source={{ uri: step.screenshotUrl }}
                    style={{ width: '100%', height: 220 }}
                    resizeMode="cover"
                    accessibilityLabel={step.pageTitle || step.humanDetail}
                  />
                </View>
              ) : null}

              {step.surface === 'terminal' && step.command ? (
                <View className="rounded-xl bg-secondary px-3 py-2">
                  <Text style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18 }} className="text-foreground">
                    {`$ ${step.command}`}
                  </Text>
                </View>
              ) : null}

              {step.filePath ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => openFilePreview(step.filePath!)}
                  className="flex-row items-center gap-2 rounded-xl bg-secondary px-3 py-2 active:opacity-75"
                >
                  <Icon as={FileCodeIcon} size={14} className="text-muted-foreground" />
                  <Text variant="small" className="flex-1 leading-5" numberOfLines={1}>
                    {step.filePath}
                  </Text>
                  <Icon as={ArrowSquareOutIcon} size={13} className="text-muted-foreground" />
                </Pressable>
              ) : null}

              {step.diffLines && step.diffLines.length > 0 ? (
                <View className="overflow-hidden rounded-xl border border-border bg-background p-2.5">
                  {step.diffLines.map((line, idx) => (
                    <Text
                      key={`${step.id}-diff-${idx}`}
                      selectable
                      style={{
                        fontFamily: monoFont,
                        fontSize: 11.5,
                        lineHeight: 17,
                        color:
                          line.type === 'added'
                            ? THEME.accent.green
                            : line.type === 'removed'
                              ? THEME.accent.red
                              : undefined,
                      }}
                      className={line.type === 'unchanged' ? 'text-muted-foreground' : undefined}
                    >
                      {`${line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '} ${line.text}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              {step.errorText ? (
                <View className="rounded-xl bg-kortix-red/15 p-3">
                  <Text style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18 }} className="text-foreground">
                    {step.errorText}
                  </Text>
                </View>
              ) : null}

              {!isBrowserOrTool && step.output.text && !(step.diffLines && step.diffLines.length > 0) ? (
                <Text
                  selectable
                  style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18.5 }}
                  className="text-foreground"
                >
                  {step.output.text}
                </Text>
              ) : step.status === 'running' && !step.screenshotUrl ? (
                <View className="flex-row items-center gap-2 py-2">
                  <SessionDotMatrix sessionId={sessionId} size={13} />
                  <Text variant="muted">{copy.working}</Text>
                </View>
              ) : null}

              {hasCollapsibleDetails ? (
                <View className="gap-2">
                  <Pressable
                    testID="computer-details-toggle"
                    accessibilityRole="button"
                    accessibilityState={{ expanded: showDetails }}
                    onPress={() => {
                      haptics.tap();
                      setShowDetails((v) => !v);
                    }}
                    className="flex-row items-center justify-between rounded-xl border border-border bg-background px-3 py-2 active:opacity-75"
                  >
                    <Text variant="muted">{showDetails ? copy.detailsHide : copy.detailsShow}</Text>
                    <Icon
                      as={showDetails ? CaretUpIcon : CaretDownIcon}
                      size={13}
                      className="text-muted-foreground"
                    />
                  </Pressable>

                  {showDetails ? (
                    <View
                      testID="computer-details-body"
                      className="gap-2 rounded-xl border border-border bg-background p-3"
                    >
                      {step.argsPreview ? (
                        <Text
                          selectable
                          style={{ fontFamily: monoFont, fontSize: 11, lineHeight: 16.5 }}
                          className="text-muted-foreground"
                        >
                          {step.argsPreview}
                        </Text>
                      ) : null}
                      {step.output.text ? (
                        <Text
                          selectable
                          style={{ fontFamily: monoFont, fontSize: 11.5, lineHeight: 17 }}
                          className="text-foreground"
                        >
                          {step.output.text}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {step.output.truncated ? (
                <View className="rounded-xl bg-secondary px-3 py-1.5">
                  <Text variant="muted">{copy.truncatedNotice(step.output.omittedChars)}</Text>
                </View>
              ) : null}
            </SheetScrollView>
          </>
        )}
      </View>
    </View>
  );
}

// ─── Shared Status Notice ────────────────────────────────────────────────────

function StatusNotice({
  title,
  message,
  copy,
  orbColor,
  orbMode,
  isDark,
  reducedMotion,
  action,
}: {
  icon: AppIcon;
  title: string;
  message: string;
  copy: ComputerCopy;
  orbColor: 'blue' | 'green' | 'grey' | 'amber' | 'red';
  orbMode: 'heartbeat' | 'breathe' | 'steady' | 'dormant' | 'alert';
  isDark: boolean;
  reducedMotion: boolean;
  action?: React.ReactNode;
}) {
  return (
    <View className="flex-1 items-center justify-center px-6">
      <View className="w-full max-w-[320px] items-center gap-3 rounded-xl border border-border bg-card p-6">
        <View className="h-12 w-12 items-center justify-center rounded-xl bg-background">
          <VitalPulseOrb
            color={orbColor}
            mode={orbMode}
            isDark={isDark}
            reducedMotion={reducedMotion}
            size={28}
          />
        </View>
        <Text
          variant="large"
          className="text-center"
          style={copy.isRtl ? { writingDirection: 'rtl' } : undefined}
        >
          {title}
        </Text>
        <Text
          variant="muted"
          className="text-center leading-5"
          style={copy.isRtl ? { writingDirection: 'rtl' } : undefined}
        >
          {message}
        </Text>
        {action}
      </View>
    </View>
  );
}
