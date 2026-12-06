/**
 * ComputerSheet — calm, adaptive Kortix bottom sheet for the session computer.
 *
 * Visual & functional hierarchy (inspired by ai-manus mobile ComputerPanel,
 * tailored for Kortix's token system, narrow 360dp Android screens, and RTL):
 * 1. Minimal header (`SheetTitleRow`): close `X`, centered normalized title
 *    (`My Kortix's computer` / `حاسوب My Kortix`), and ONE compact view-menu
 *    pill (`[🖥️ ▾]`) on the end (Activity view, Live desktop, All steps, Full
 *    screen) — no bulky segmented bar duplicating the bottom timeline.
 * 2. ONE adaptive central activity card whose surface changes strictly by the
 *    selected event:
 *    - Browser / Live desktop: centered trusted host bar + real WebView ONLY
 *      when live & connected, floating bottom-center `Take control` pill ONLY
 *      when `stream_live` and controllable, bounded 4 s preflight timeout +
 *      4.5 s paint watchdog + validated static snapshot fallback (`Last
 *      snapshot` — never falsely `Live`), or clean Browser Summary Card.
 *    - Non-visual MCP / Connector / Search tool: server + monospace method
 *      header + Copy + structured `Arguments` and `Result` sections (never a
 *      connecting/desktop slab).
 *    - Terminal / Files: focused monospace command/output or diff card + Copy
 *      + Open file.
 *    - Empty / Waking / Stopped / Offline / Error: compact honest notice with
 *      actionable CTA (Wake / Retry / Daytona billing or reconnect).
 * 3. Calm 2-line activity description below the card with honest present vs
 *    past tense (`is using Browser` ONLY when live, `used Browser` otherwise).
 * 4. Interactive timeline scrubber + 3-column bottom bar (`<`, truthful center
 *    status: `• Live` ONLY when live, `Jump to live` when scrubbed back during
 *    a live run, or honest `Finished · X / Y` / `Waiting` / `Stopped` / `Error`
 *    after completion, `>`).
 *
 * Lifecycle guarantee: stopping or completing a session while `ComputerSheet`
 * is open NEVER force-closes the sheet or wipes history; it turns off `Live`,
 * updates tense/status honestly, and keeps every step scrubbable.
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
  type GestureResponderEvent,
  type LayoutChangeEvent,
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
  FileCodeIcon,
  GlobeIcon,
  ListIcon,
  LockOpenIcon,
  MonitorIcon,
  MonitorPlayIcon,
  PlugIcon,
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
  deriveComputerState,
  filterStepsBySurface,
  formatComputerSheetActivity,
  getComputerCopy,
  isLocalhostPreviewUrl,
  resolveComputerStepIndex,
  type ComputerCopy,
  type ComputerState,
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

import { arrayBufferToBase64, detectValidImageMime } from './base64';
import { ManusLiveStatusOrb } from './ManusLiveStatusOrb';

const DAYTONA_BILLING_URL = 'https://app.daytona.io/dashboard/billing';
const SNAP_POINTS = ['92%'];
const PROBE_TIMEOUT_MS = 4_000;
const STREAM_PAINT_TIMEOUT_MS = 4_500;
const SNAPSHOT_FALLBACK_POLL_MS = 1_500;
const SNAPSHOT_FETCH_TIMEOUT_MS = 3_500;

type SheetViewMode = 'activity' | 'desktop' | 'list';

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
  mcp: PlugIcon,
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

function browserAddressLabel(step: ComputerStep | null, copy: ComputerCopy): string {
  if (step?.domain) return step.domain;
  if (step?.url) {
    try {
      return new URL(step.url).hostname;
    } catch {
      return step.url;
    }
  }
  return copy.surfaceLabel('browser');
}

function formatNonLiveTimelineLabel(
  status: ComputerState['status'],
  index: number,
  total: number,
  isAtLatest: boolean,
  copy: ComputerCopy,
): string {
  const stepText = copy.stepOf(index + 1, total);
  if (!isAtLatest) return stepText;
  switch (status) {
    case 'waiting':
      return `${copy.waitingStatus} · ${stepText}`;
    case 'stopped':
      return `${copy.stoppedStatus} · ${stepText}`;
    case 'offline':
      return `${copy.offline} · ${stepText}`;
    case 'error':
      return `${copy.error} · ${stepText}`;
    case 'idle':
    case 'network_restricted':
    case 'empty':
    default:
      return `${copy.finishedStatus} · ${stepText}`;
  }
}

export interface ComputerSheetProps {
  sessionId: string;
  turns: ReadonlyArray<SessionLogTurn>;
  isBusy: boolean;
  /** True when the session awaits user input (pending question or permission). */
  isWaitingForUser?: boolean;
  /** Latest turn error when the session is not busy. */
  turnError?: DeriveComputerStateInput['turnError'];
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
  isWaitingForUser = false,
  turnError = null,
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

  const hasAnyBlocks = turns.some((turn) => turn.blocks.length > 0);

  return (
    <ComputerSheetModal
      sessionId={sessionId}
      turns={turns}
      isBusy={isBusy}
      isWaitingForUser={isWaitingForUser}
      turnError={turnError}
      sandboxUrl={sandboxUrl}
      sandboxStatus={sandboxStatus}
      agentName={agentName}
      projectId={projectId}
      projectSessionId={projectSessionId}
      originRect={originRect}
      initialViewMode={initialTab === 'desktop' && !hasAnyBlocks ? 'desktop' : 'activity'}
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
  isWaitingForUser = false,
  turnError = null,
  sandboxUrl,
  sandboxStatus,
  agentName,
  projectId,
  projectSessionId,
  originRect,
  initialViewMode,
  onClose,
}: ComputerSheetProps & {
  originRect: ComputerWindowRect | null;
  initialViewMode: SheetViewMode;
  onClose: () => void;
}) {
  const modalRef = useRef<BottomSheetModal>(null);
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const pageBackground = isDark ? THEME.dark.background : THEME.light.background;
  const reducedMotion = Boolean(useReducedMotion());
  const openPreview = useToolPreviewStore((s) => s.openPreview);

  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [surfaceFilter, setSurfaceFilter] = useState<ComputerSurfaceFilter>('all');
  const [viewMode, setViewMode] = useState<SheetViewMode>(initialViewMode);
  const [menuOpen, setMenuOpen] = useState(false);
  const [desktopPhase, setDesktopPhase] = useState<DesktopPhase>('connecting');
  const [wakingNow, setWakingNow] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const [trackWidth, setTrackWidth] = useState(0);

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

  const initialScale = originRect ? 0.97 : 0.985;
  const initialOffsetY = originRect ? 10 : 6;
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
    setMenuOpen(false);
    if (modalRef.current?.dismiss) {
      modalRef.current.dismiss();
    } else {
      onClose();
    }
  }, [onClose]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (menuOpen) {
        setMenuOpen(false);
        return true;
      }
      handleRequestClose();
      return true;
    });
    return () => sub.remove();
  }, [handleRequestClose, menuOpen]);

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
        isWaitingForUser,
        turnError,
        isOffline,
        sandboxUrl,
        sandboxStatus,
        reachability,
        locale: currentLanguage,
      }),
    [
      turns,
      isBusy,
      isWaitingForUser,
      turnError,
      isOffline,
      sandboxUrl,
      sandboxStatus,
      reachability,
      currentLanguage,
    ],
  );

  const surfaceCounts = useMemo(() => computeSurfaceCounts(state.steps), [state.steps]);
  const filteredSteps = useMemo(
    () => filterStepsBySurface(state.steps, surfaceFilter),
    [state.steps, surfaceFilter],
  );

  useEffect(() => {
    if (surfaceFilter !== 'all' && surfaceCounts.bySurface[surfaceFilter] === 0) {
      setSurfaceFilter('all');
    }
  }, [surfaceFilter, surfaceCounts]);

  const resolved = useMemo(
    () => resolveComputerStepIndex(filteredSteps, selectedStepId, state.isSessionLive),
    [filteredSteps, selectedStepId, state.isSessionLive],
  );

  const canShowLiveDesktop = Boolean(
    state.desktopProxyUrl &&
      state.status !== 'offline' &&
      state.status !== 'stopped',
  );

  // Determine whether the central card renders the live desktop stream:
  // 1) User explicitly picked Live desktop from the header menu, OR
  // 2) Current step is a Browser/Desktop step while the session is LIVE at the latest step.
  const isActiveLiveBrowserStep = Boolean(
    viewMode === 'activity' &&
      state.isSessionLive &&
      resolved.isAtLatest &&
      canShowLiveDesktop &&
      (resolved.step?.surface === 'browser' || Boolean(resolved.step?.isComputerAction)),
  );
  const showingDesktopSurface =
    (viewMode === 'desktop' && canShowLiveDesktop) || isActiveLiveBrowserStep;

  useEffect(() => {
    if (!showingDesktopSurface) {
      setDesktopPhase('connecting');
    }
  }, [showingDesktopSurface]);

  // If the session stops while on initial 'desktop' mode and there are steps
  // to review, stay open cleanly: if desktop isn't live anymore, show activity
  // history without force-closing the sheet.
  const prevBusyRef = useRef(state.isSessionLive);
  useEffect(() => {
    if (prevBusyRef.current && !state.isSessionLive && viewMode === 'desktop' && state.steps.length > 0 && desktopPhase !== 'stream_live') {
      setViewMode('activity');
    }
    prevBusyRef.current = state.isSessionLive;
  }, [state.isSessionLive, viewMode, state.steps.length, desktopPhase]);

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

  const seekToIndex = useCallback(
    (idx: number) => {
      if (filteredSteps.length === 0) return;
      const clamped = Math.max(0, Math.min(filteredSteps.length - 1, idx));
      setMenuOpen(false);
      if (clamped === filteredSteps.length - 1) {
        setSelectedStepId(null);
      } else {
        setSelectedStepId(filteredSteps[clamped]?.id ?? null);
      }
      setViewMode('activity');
    },
    [filteredSteps],
  );

  const handleStepPrev = useCallback(() => {
    if (resolved.index <= 0) return;
    haptics.tap();
    seekToIndex(resolved.index - 1);
  }, [resolved.index, seekToIndex]);

  const handleStepNext = useCallback(() => {
    if (resolved.index < 0 || resolved.index >= filteredSteps.length - 1) return;
    haptics.tap();
    seekToIndex(resolved.index + 1);
  }, [resolved.index, filteredSteps.length, seekToIndex]);

  const handleJumpLive = useCallback(() => {
    haptics.tap();
    setMenuOpen(false);
    setSelectedStepId(null);
    setViewMode('activity');
  }, []);

  const handleSelectStepFromList = useCallback((stepId: string, isLast: boolean) => {
    haptics.tap();
    setMenuOpen(false);
    setSelectedStepId(isLast ? null : stepId);
    setViewMode('activity');
  }, []);

  const handleScrubberPress = useCallback(
    (ev: GestureResponderEvent) => {
      if (filteredSteps.length <= 1 || trackWidth <= 0) return;
      const rawX = Math.max(0, Math.min(trackWidth, ev.nativeEvent.locationX));
      const ratio = copy.isRtl ? 1 - rawX / trackWidth : rawX / trackWidth;
      const targetIdx = Math.round(ratio * (filteredSteps.length - 1));
      haptics.tap();
      seekToIndex(targetIdx);
    },
    [filteredSteps.length, trackWidth, copy.isRtl, seekToIndex],
  );

  const handleScrubberLayout = useCallback((ev: LayoutChangeEvent) => {
    setTrackWidth(ev.nativeEvent.layout.width);
  }, []);

  const title = copy.computerTitleFor(agentName);
  const total = filteredSteps.length;
  const allTotal = state.steps.length;
  const hasRunningStep = resolved.step?.status === 'running';
  const isEffectivelyLive = state.isSessionLive || (resolved.isAtLatest && hasRunningStep);
  const isStepLiveActive = Boolean(
    isEffectivelyLive &&
      resolved.isAtLatest &&
      (hasRunningStep || viewMode === 'desktop' || resolved.step !== null),
  );
  const activityCopy = useMemo(
    () => formatComputerSheetActivity(agentName, resolved.step, isStepLiveActive, currentLanguage),
    [agentName, resolved.step, isStepLiveActive, currentLanguage],
  );
  const CaptionIcon = resolved.step ? SURFACE_ICONS[resolved.step.surface] : MonitorIcon;

  const progressRatio = total <= 1 ? 1 : Math.max(0, Math.min(1, resolved.index / (total - 1)));
  const progressPct = Math.round(progressRatio * 100);

  // Truthful Live status: NEVER shows Live after session stops, completes, waits,
  // or fails — turns off immediately while keeping history scrubbable.
  const isLiveStreamActive = showingDesktopSurface && desktopPhase === 'stream_live';
  const showLiveBadge = isEffectivelyLive && resolved.isAtLatest;
  const showJumpToLive = !resolved.isAtLatest && isEffectivelyLive;

  const hasHeaderMenuOptions = canShowLiveDesktop || allTotal > 1;
  const menuBorder = withAlpha(
    isDark ? THEME.dark.foreground : THEME.light.foreground,
    isDark ? 0.14 : 0.08,
  );
  const menuShadowColor = THEME.light.foreground;

  const headerMenuTrigger = hasHeaderMenuOptions ? (
    <Pressable
      testID="computer-sheet-view-menu"
      accessibilityRole="button"
      accessibilityLabel={copy.viewActivity}
      accessibilityState={{ expanded: menuOpen }}
      hitSlop={6}
      onPress={() => {
        haptics.tap();
        setMenuOpen((open) => !open);
      }}
      className={`items-center justify-center gap-1 rounded-full border border-border bg-card px-2.5 py-1.5 active:opacity-75 ${
        copy.isRtl ? 'flex-row-reverse' : 'flex-row'
      }`}
    >
      <Icon
        as={viewMode === 'list' ? ListIcon : MonitorIcon}
        size={15}
        className="text-foreground"
      />
      <Icon
        as={menuOpen ? CaretUpIcon : CaretDownIcon}
        size={11}
        className="text-muted-foreground"
      />
    </Pressable>
  ) : undefined;

  // Determine whether a blocking session-level notice replaces the viewport
  // (only when there are no steps to review, or when explicitly in desktop mode).
  const showBlockingStatusNotice =
    (state.status === 'offline' && allTotal === 0) ||
    (state.status === 'stopped' && allTotal === 0) ||
    (state.status === 'error' && state.error !== null && allTotal === 0) ||
    (viewMode === 'desktop' &&
      (state.status === 'offline' || state.status === 'stopped' || (state.status === 'error' && state.error !== null)));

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
        style={{ flex: 1, paddingBottom: Math.max(insets.bottom, 12), position: 'relative' }}
        className="bg-background"
      >
        <SheetTitleRow
          title={title}
          onClose={handleRequestClose}
          trailing={headerMenuTrigger}
          trailingGlass={false}
        />

        {/* Compact view-switcher dropdown popover (replaces bulky segmented bar) */}
        {menuOpen ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copy.closeLabel}
              onPress={() => setMenuOpen(false)}
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                bottom: 0,
                left: 0,
                zIndex: 40,
              }}
            />
            <View
              testID="computer-sheet-view-popover"
              style={{
                position: 'absolute',
                top: 48,
                right: copy.isRtl ? undefined : 16,
                left: copy.isRtl ? 16 : undefined,
                zIndex: 50,
                minWidth: 196,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: menuBorder,
                backgroundColor: isDark ? THEME.dark.popover : THEME.light.popover,
                paddingVertical: 4,
                shadowColor: menuShadowColor,
                shadowOpacity: isDark ? 0.35 : 0.12,
                shadowRadius: 12,
                shadowOffset: { width: 0, height: 4 },
                elevation: 6,
              }}
            >
              <PopoverOption
                testID="computer-menu-activity"
                icon={TerminalWindowIcon}
                label={copy.viewActivity}
                selected={viewMode === 'activity'}
                isRtl={copy.isRtl}
                onPress={() => {
                  haptics.tap();
                  setViewMode('activity');
                  setMenuOpen(false);
                }}
              />

              {canShowLiveDesktop ? (
                <PopoverOption
                  testID="computer-menu-desktop"
                  icon={MonitorPlayIcon}
                  label={copy.viewLiveDesktop}
                  selected={viewMode === 'desktop'}
                  isRtl={copy.isRtl}
                  onPress={() => {
                    haptics.tap();
                    setViewMode('desktop');
                    setMenuOpen(false);
                  }}
                />
              ) : null}

              {allTotal > 1 ? (
                <PopoverOption
                  testID="computer-menu-steps"
                  icon={ListIcon}
                  label={`${copy.viewAllSteps} (${allTotal})`}
                  selected={viewMode === 'list'}
                  isRtl={copy.isRtl}
                  onPress={() => {
                    haptics.tap();
                    setViewMode('list');
                    setMenuOpen(false);
                  }}
                />
              ) : null}

              {canShowLiveDesktop && state.desktopProxyUrl && isLiveStreamActive ? (
                <PopoverOption
                  testID="computer-menu-fullscreen"
                  icon={ArrowsOutSimpleIcon}
                  label={copy.openFullScreen}
                  selected={false}
                  isRtl={copy.isRtl}
                  onPress={() => {
                    haptics.tap();
                    setMenuOpen(false);
                    openPreview(state.desktopProxyUrl!, title);
                  }}
                />
              ) : null}
            </View>
          </>
        ) : null}

        {/* Optional compact banner when reviewing history while offline/stopped/errored */}
        {!showBlockingStatusNotice &&
        allTotal > 0 &&
        (state.status === 'offline' || state.status === 'stopped' || (state.status === 'error' && state.error)) ? (
          <View className="px-4 pb-2">
            <View
              testID="computer-sheet-status-banner"
              className={`items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 ${
                copy.isRtl ? 'flex-row-reverse' : 'flex-row'
              }`}
            >
              <View
                className={`min-w-0 flex-1 items-center gap-2 ${
                  copy.isRtl ? 'flex-row-reverse' : 'flex-row'
                }`}
              >
                <Icon
                  as={state.status === 'offline' ? WifiSlashIcon : state.status === 'error' ? WarningCircleIcon : MonitorIcon}
                  size={14}
                  color={state.status === 'error' ? THEME.accent.red : undefined}
                  className={state.status === 'error' ? undefined : 'text-muted-foreground'}
                />
                <Text
                  variant="small"
                  className="flex-1 leading-5 text-muted-foreground"
                  numberOfLines={1}
                  style={copy.isRtl ? { textAlign: 'right' } : undefined}
                >
                  {state.status === 'offline'
                    ? copy.offline
                    : state.status === 'stopped'
                      ? copy.inactive
                      : state.error?.title || copy.error}
                </Text>
              </View>
              {state.status === 'stopped' && projectId && projectSessionId ? (
                <Pressable
                  testID="computer-sheet-wake-button"
                  accessibilityRole="button"
                  disabled={wakingNow}
                  onPress={() => void handleWakeComputer()}
                  className="rounded-full bg-foreground px-3 py-1 active:opacity-80"
                >
                  <Text variant="small" className="leading-4 text-background">
                    {wakingNow ? copy.wakingAction : copy.wakeShort}
                  </Text>
                </Pressable>
              ) : state.status === 'error' && state.error?.action === 'reconnect' ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    handleRequestClose();
                    notifyDaytonaReconnectRequired();
                  }}
                  className="rounded-full bg-foreground px-3 py-1 active:opacity-80"
                >
                  <Text variant="small" className="leading-4 text-background">
                    {copy.reconnectDaytona}
                  </Text>
                </Pressable>
              ) : state.status === 'error' && state.error?.action === 'billing' ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void Linking.openURL(DAYTONA_BILLING_URL)}
                  className="rounded-full bg-foreground px-3 py-1 active:opacity-80"
                >
                  <Text variant="small" className="leading-4 text-background">
                    {copy.openDaytonaBilling}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {/* Central Adaptive Activity Card */}
        <Reanimated.View style={viewportEntranceStyle}>
          {showBlockingStatusNotice ? (
            state.status === 'offline' ? (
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
                  <ManusLiveStatusOrb
                    color="grey"
                    mode="dormant"
                    isDark={isDark}
                    reducedMotion={reducedMotion}
                    size={22}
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
            ) : (
              <View className="flex-1 justify-center px-6">
                <View className="gap-3 rounded-xl border border-border bg-card p-5">
                  <View
                    className={
                      copy.isRtl
                        ? 'flex-row-reverse items-center gap-2.5'
                        : 'flex-row items-center gap-2.5'
                    }
                  >
                    <ManusLiveStatusOrb
                      color="red"
                      mode="alert"
                      isDark={isDark}
                      reducedMotion={reducedMotion}
                      size={20}
                    />
                    <Text variant="large" className="flex-1">
                      {state.error?.title || copy.error}
                    </Text>
                  </View>
                  <Text variant="muted" className="leading-5">
                    {state.error?.message || copy.desktopUnreachableHint}
                  </Text>
                  {state.error?.action === 'reconnect' || state.error?.action === 'billing' ? (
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
            )
          ) : viewMode === 'list' ? (
            <StepListPane
              filteredSteps={filteredSteps}
              selectedStepId={resolved.step?.id ?? null}
              surfaceCounts={surfaceCounts}
              surfaceFilter={surfaceFilter}
              onSurfaceFilterChange={(next) => {
                haptics.tap();
                setSurfaceFilter(next);
                setSelectedStepId(null);
              }}
              onSelectStepFromList={handleSelectStepFromList}
              copy={copy}
            />
          ) : showingDesktopSurface && state.desktopProxyUrl ? (
            <LiveDesktopCard
              desktopProxyUrl={state.desktopProxyUrl}
              screenshotProxyUrl={state.desktopScreenshotUrl}
              step={isActiveLiveBrowserStep ? resolved.step : null}
              title={title}
              isDark={isDark}
              reducedMotion={reducedMotion}
              canTakeControl={canShowLiveDesktop && state.status !== 'error'}
              networkRestricted={state.networkRestricted}
              restrictedHost={state.restrictedHost}
              copy={copy}
              onPhaseChange={setDesktopPhase}
            />
          ) : (
            <ActivityStepCard
              sessionId={sessionId}
              state={state}
              step={resolved.step}
              isAtLatest={resolved.isAtLatest}
              canOpenLiveDesktop={canShowLiveDesktop}
              onOpenLiveDesktop={() => {
                haptics.tap();
                setViewMode('desktop');
              }}
              isDark={isDark}
              reducedMotion={reducedMotion}
              copy={copy}
            />
          )}
        </Reanimated.View>

        {/* Bottom 2-Line Activity Description + Interactive Timeline Scrubber */}
        {!showBlockingStatusNotice && total > 0 ? (
          <View className="gap-3 px-4 pt-3">
            {/* Calm 2-line activity description matching Manus */}
            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse items-center gap-3'
                  : 'flex-row items-center gap-3'
              }
            >
              <View className="h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary">
                <Icon as={CaptionIcon} size={17} className="text-foreground" />
              </View>
              <View className="min-w-0 flex-1 gap-0.5">
                <Text
                  testID="computer-sheet-caption"
                  className="font-roobert-medium text-sm text-foreground leading-5"
                  numberOfLines={1}
                  style={copy.isRtl ? { textAlign: 'right' } : undefined}
                >
                  {activityCopy.title}
                </Text>
                <Text
                  testID="computer-sheet-subtitle"
                  variant="muted"
                  className="text-xs leading-4"
                  numberOfLines={1}
                  style={copy.isRtl ? { textAlign: 'right' } : undefined}
                >
                  {activityCopy.subtitle}
                </Text>
              </View>
            </View>

            {/* Interactive horizontal scrubber track + thumb */}
            <Pressable
              testID="computer-timeline-scrubber"
              accessibilityRole="adjustable"
              accessibilityLabel={copy.stepOf(resolved.index + 1, total)}
              disabled={total <= 1}
              onLayout={handleScrubberLayout}
              onPress={handleScrubberPress}
              style={{
                height: 22,
                justifyContent: 'center',
              }}
            >
              <View
                style={{
                  height: 3,
                  borderRadius: 999,
                  backgroundColor: isDark ? THEME.dark.secondary : THEME.light.secondary,
                  overflow: 'hidden',
                  flexDirection: copy.isRtl ? 'row-reverse' : 'row',
                }}
              >
                <View
                  style={{
                    width: `${progressPct}%`,
                    height: '100%',
                    borderRadius: 999,
                    backgroundColor: showLiveBadge
                      ? THEME.accent.blue
                      : isDark
                        ? THEME.dark.foreground
                        : THEME.light.foreground,
                  }}
                />
              </View>
              <View
                pointerEvents="none"
                style={{
                  position: 'absolute',
                  top: 5,
                  width: 12,
                  height: 12,
                  borderRadius: 6,
                  backgroundColor: showLiveBadge
                    ? THEME.accent.blue
                    : isDark
                      ? THEME.dark.foreground
                      : THEME.light.foreground,
                  borderWidth: 2,
                  borderColor: pageBackground,
                  left: copy.isRtl
                    ? undefined
                    : `${Math.max(0, Math.min(100, progressPct))}%`,
                  right: copy.isRtl
                    ? `${Math.max(0, Math.min(100, progressPct))}%`
                    : undefined,
                  marginLeft: copy.isRtl ? 0 : -6,
                  marginRight: copy.isRtl ? -6 : 0,
                }}
              />
            </Pressable>

            {/* 3-Column Bottom Navigation Bar (< | Status / Live | >) */}
            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse items-center justify-between'
                  : 'flex-row items-center justify-between'
              }
            >
              <Button
                testID="computer-step-prev"
                variant="ghost"
                size="icon-sm"
                className="rounded-full"
                disabled={resolved.index <= 0}
                accessibilityLabel="Previous step"
                onPress={handleStepPrev}
              >
                <Icon as={copy.isRtl ? CaretRightIcon : CaretLeftIcon} size={17} />
              </Button>

              {showLiveBadge ? (
                <View
                  testID="computer-sheet-live-indicator"
                  className={`items-center gap-2 rounded-full bg-secondary px-3 py-1 ${
                    copy.isRtl ? 'flex-row-reverse' : 'flex-row'
                  }`}
                >
                  <View
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 3.5,
                      backgroundColor: THEME.accent.green,
                    }}
                  />
                  <Text
                    testID="computer-sheet-live-text"
                    variant="small"
                    className="font-roobert-medium leading-5 text-foreground"
                  >
                    {copy.live}
                  </Text>
                </View>
              ) : showJumpToLive ? (
                <Pressable
                  testID="computer-sheet-jump-live"
                  accessibilityRole="button"
                  accessibilityLabel={copy.jumpToLive}
                  onPress={handleJumpLive}
                  className={`items-center gap-2 rounded-full bg-secondary px-3 py-1 active:opacity-75 ${
                    copy.isRtl ? 'flex-row-reverse' : 'flex-row'
                  }`}
                >
                  <View
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 3.5,
                      backgroundColor: THEME.accent.blue,
                    }}
                  />
                  <Text
                    testID="computer-sheet-live-text"
                    variant="small"
                    className="font-roobert-medium leading-5 text-foreground"
                    style={{ fontVariant: ['tabular-nums'] }}
                  >
                    {`${copy.jumpToLive} · ${copy.stepOf(resolved.index + 1, total)}`}
                  </Text>
                </Pressable>
              ) : (
                <View
                  testID="computer-sheet-status-pill"
                  className="rounded-full bg-secondary px-3 py-1"
                >
                  <Text
                    testID="computer-sheet-live-text"
                    variant="small"
                    className="leading-5 text-muted-foreground"
                    style={{ fontVariant: ['tabular-nums'] }}
                  >
                    {formatNonLiveTimelineLabel(
                      state.status,
                      resolved.index,
                      total,
                      resolved.isAtLatest,
                      copy,
                    )}
                  </Text>
                </View>
              )}

              <Button
                testID="computer-step-next"
                variant="ghost"
                size="icon-sm"
                className="rounded-full"
                disabled={resolved.index >= total - 1}
                accessibilityLabel="Next step"
                onPress={handleStepNext}
              >
                <Icon as={copy.isRtl ? CaretLeftIcon : CaretRightIcon} size={17} />
              </Button>
            </View>
          </View>
        ) : null}
      </View>
    </KortixBottomSheetModal>
  );
}

// ─── Header Popover Row ──────────────────────────────────────────────────────

function PopoverOption({
  testID,
  icon,
  label,
  selected,
  isRtl,
  onPress,
}: {
  testID: string;
  icon: AppIcon;
  label: string;
  selected: boolean;
  isRtl: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="menuitem"
      accessibilityState={{ selected }}
      onPress={onPress}
      className={`items-center justify-between gap-2.5 px-3.5 py-2.5 active:bg-accent ${
        isRtl ? 'flex-row-reverse' : 'flex-row'
      }`}
    >
      <View className={`items-center gap-2.5 ${isRtl ? 'flex-row-reverse' : 'flex-row'}`}>
        <Icon
          as={icon}
          size={15}
          className={selected ? 'text-foreground' : 'text-muted-foreground'}
        />
        <Text
          variant="small"
          className={`leading-5 ${selected ? 'font-roobert-medium text-foreground' : 'text-foreground'}`}
        >
          {label}
        </Text>
      </View>
      {selected ? <Icon as={CheckIcon} size={14} className="text-foreground" /> : null}
    </Pressable>
  );
}

// ─── Live Proxied Browser / Desktop Card (Bounded Timeout + Clean Fallback) ──

function LiveDesktopCard({
  desktopProxyUrl,
  screenshotProxyUrl,
  step,
  title,
  isDark,
  reducedMotion,
  canTakeControl,
  networkRestricted,
  restrictedHost,
  copy,
  onPhaseChange,
}: {
  desktopProxyUrl: string;
  screenshotProxyUrl: string | null;
  step: ComputerStep | null;
  title: string;
  isDark: boolean;
  reducedMotion: boolean;
  canTakeControl: boolean;
  networkRestricted: boolean;
  restrictedHost: string | null;
  copy: ComputerCopy;
  onPhaseChange: (phase: DesktopPhase) => void;
}) {
  const trusted = isTrustedProxyUrl(desktopProxyUrl, API_URL);
  const [foreground, setForeground] = useState<boolean>(
    () => AppState.currentState === 'active',
  );
  const [phase, setPhase] = useState<DesktopPhase>('connecting');
  const [headers, setHeaders] = useState<Record<string, string> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [control, setControl] = useState(false);
  const [snapshotUri, setSnapshotUri] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [copied, setCopied] = useState(false);

  const canvasBg = isDark ? THEME.dark.card : THEME.light.card;
  const voxlBridgeJs = useMemo(() => buildVoxlMobileBridgeJs(canvasBg), [canvasBg]);

  useEffect(() => {
    onPhaseChange(phase);
  }, [phase, onPhaseChange]);

  useEffect(() => {
    if (!canTakeControl || phase !== 'stream_live') {
      setControl(false);
    }
  }, [canTakeControl, phase]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      setForeground(next === 'active');
    });
    return () => sub.remove();
  }, []);

  // Pre-flight reachability + credential check with a STRICT 4s timeout so
  // `Connecting to desktop…` can NEVER hang indefinitely.
  useEffect(() => {
    if (!trusted || !foreground) return;
    let alive = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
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
      } finally {
        clearTimeout(timeoutId);
      }
    };

    void probe();
    return () => {
      alive = false;
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [desktopProxyUrl, trusted, foreground, attempt]);

  // Paint watchdog: if WebView H.264 stream hasn't painted within 4.5s, fall
  // back to validated static snapshots (`Last snapshot`) or unreachable summary.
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

  // Authenticated snapshot fallback with MIME validation & timeout.
  useEffect(() => {
    if (phase !== 'snapshot_live' || !foreground || !screenshotProxyUrl) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;
    let failures = 0;

    const pullFrame = async () => {
      controller = new AbortController();
      const timeoutId = setTimeout(() => controller?.abort(), SNAPSHOT_FETCH_TIMEOUT_MS);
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
          const mime = detectValidImageMime(buf, res.headers?.get?.('content-type'));
          if (alive && mime) {
            failures = 0;
            setSnapshotUri(`data:${mime};base64,${arrayBufferToBase64(buf)}`);
          } else {
            failures += 1;
            if (failures >= 2 && alive) {
              setPhase('unreachable');
              return;
            }
          }
        } else {
          failures += 1;
          if (failures >= 2 && alive) {
            setPhase('unreachable');
            return;
          }
        }
      } catch {
        failures += 1;
        if (failures >= 2 && alive) {
          setPhase('unreachable');
          return;
        }
      } finally {
        clearTimeout(timeoutId);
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

  const handleCopyStep = useCallback(async () => {
    if (!step) return;
    const payload = stepCopyPayload(step);
    if (!payload) return;
    haptics.tap();
    try {
      await Clipboard.setStringAsync(payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_600);
    } catch {}
  }, [step]);

  const showWebView =
    foreground &&
    trusted &&
    headers !== null &&
    (phase === 'stream_connecting' || phase === 'stream_live');

  const addressHost = browserAddressLabel(step, copy);
  const pillShadowColor = THEME.light.foreground;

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
        {/* Top strip: Controlling bar when active, else calm centered Manus browser address strip */}
        {control && phase === 'stream_live' ? (
          <View
            testID="desktop-controlling-strip"
            className={`items-center justify-between gap-2 bg-foreground px-3.5 py-2 ${
              copy.isRtl ? 'flex-row-reverse' : 'flex-row'
            }`}
          >
            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse items-center gap-2'
                  : 'flex-row items-center gap-2'
              }
            >
              <Icon as={LockOpenIcon} size={13} className="text-background" />
              <Text variant="small" className="leading-5 text-background">
                {copy.controllingBanner}
              </Text>
            </View>
            <Pressable
              testID="desktop-return-control"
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
        ) : (
          <View
            testID="desktop-address-strip"
            className="flex-row items-center justify-center border-b border-border bg-card px-3 py-2"
          >
            <Text
              variant="small"
              className="text-center text-muted-foreground leading-5"
              numberOfLines={1}
            >
              {addressHost}
            </Text>
          </View>
        )}

        {/* Screen surface */}
        <View style={{ flex: 1, position: 'relative', backgroundColor: canvasBg }}>
          {!trusted || !foreground || phase === 'connecting' ? (
            <View
              testID="desktop-state-connecting"
              className="flex-1 items-center justify-center gap-2.5 px-6"
            >
              <KortixLoader size="small" />
              <Text variant="muted" className="text-center">
                {copy.desktopConnecting}
              </Text>
            </View>
          ) : phase === 'no_desktop' ? (
            step ? (
              <BrowserSummaryBody
                step={step}
                copy={copy}
                showDetails={showDetails}
                onToggleDetails={() => setShowDetails((v) => !v)}
                copied={copied}
                onCopy={() => void handleCopyStep()}
                hint={copy.desktopNoDesktopHint}
              />
            ) : (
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
            )
          ) : phase === 'unreachable' ? (
            step ? (
              <BrowserSummaryBody
                step={step}
                copy={copy}
                showDetails={showDetails}
                onToggleDetails={() => setShowDetails((v) => !v)}
                copied={copied}
                onCopy={() => void handleCopyStep()}
                hint={copy.desktopUnreachableHint}
                onRetryDesktop={handleRetry}
              />
            ) : (
              <View
                testID="desktop-state-unreachable"
                className="flex-1 items-center justify-center gap-3 px-6"
              >
                <ManusLiveStatusOrb
                  color="red"
                  mode="alert"
                  isDark={isDark}
                  reducedMotion={reducedMotion}
                  size={22}
                />
                <Text variant="large" className="text-center">
                  {copy.desktopUnreachableTitle}
                </Text>
                <Text variant="muted" className="text-center leading-5">
                  {copy.desktopUnreachableHint}
                </Text>
                <Button
                  testID="desktop-retry-button"
                  variant="secondary"
                  size="sm"
                  className="rounded-full"
                  onPress={handleRetry}
                >
                  <Icon as={ArrowCounterClockwiseIcon} size={13} />
                  <Text>{copy.reconnect}</Text>
                </Button>
              </View>
            )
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

              {/* Honest static-snapshot pill (NEVER calls a fallback frame "Live") */}
              <View
                testID="desktop-snapshot-badge"
                style={{
                  position: 'absolute',
                  bottom: 12,
                  alignSelf: 'center',
                }}
                className={`items-center gap-2 rounded-full border border-border bg-background px-3 py-1.5 ${
                  copy.isRtl ? 'flex-row-reverse' : 'flex-row'
                }`}
              >
                <Text variant="small" className="text-muted-foreground leading-4">
                  {copy.snapshotFallbackBadge}
                </Text>
                <Pressable
                  testID="desktop-refresh-button"
                  accessibilityRole="button"
                  accessibilityLabel={copy.retryStream}
                  onPress={handleRetry}
                  hitSlop={6}
                  className="active:opacity-70"
                >
                  <Icon as={ArrowCounterClockwiseIcon} size={13} className="text-foreground" />
                </Pressable>
              </View>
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

              {/* View-only shield by default while live until user explicitly taps Take control */}
              {phase === 'stream_live' && !control ? (
                <Pressable
                  testID="desktop-view-shield"
                  accessibilityRole="button"
                  accessibilityLabel={copy.takeControl}
                  onPress={
                    canTakeControl
                      ? () => {
                          haptics.tap();
                          setControl(true);
                        }
                      : undefined
                  }
                  style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
                />
              ) : null}

              {/* Manus-style floating bottom-center Take control pill (ONLY when live & controllable) */}
              {phase === 'stream_live' && !control && canTakeControl ? (
                <View
                  pointerEvents="box-none"
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: 14,
                    alignItems: 'center',
                  }}
                >
                  <Pressable
                    testID="desktop-control-toggle"
                    accessibilityRole="button"
                    accessibilityLabel={copy.takeControl}
                    onPress={() => {
                      haptics.tap();
                      setControl(true);
                    }}
                    style={{
                      shadowColor: pillShadowColor,
                      shadowOpacity: isDark ? 0.4 : 0.16,
                      shadowRadius: 10,
                      shadowOffset: { width: 0, height: 3 },
                      elevation: 5,
                    }}
                    className={`items-center gap-2 rounded-full bg-foreground px-4 py-2 active:opacity-85 ${
                      copy.isRtl ? 'flex-row-reverse' : 'flex-row'
                    }`}
                  >
                    <Icon as={LockOpenIcon} size={14} className="text-background" />
                    <Text className="font-roobert-medium text-sm text-background leading-5">
                      {copy.takeControl}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </>
          ) : null}
        </View>
      </View>
    </View>
  );
}

// ─── Browser Summary Card (Instant Fallback for Historical / Unavailable Desktop)

function BrowserSummaryBody({
  step,
  copy,
  showDetails,
  onToggleDetails,
  copied,
  onCopy,
  hint,
  onRetryDesktop,
  onOpenLiveDesktop,
}: {
  step: ComputerStep;
  copy: ComputerCopy;
  showDetails: boolean;
  onToggleDetails: () => void;
  copied: boolean;
  onCopy: () => void;
  hint?: string;
  onRetryDesktop?: () => void;
  onOpenLiveDesktop?: () => void;
}) {
  const openPreview = useToolPreviewStore((s) => s.openPreview);
  const hasLocalPreview = isLocalhostPreviewUrl(step.url);
  const hasDetails = Boolean(step.output.text || step.argsPreview || step.command);
  // When a completed browser step has no captured screenshot, expand its
  // extracted page/command details by default (toggling flips it) instead of
  // leaving a mostly empty grey card with only a small header box.
  const detailsExpanded = step.screenshotUrl ? showDetails : !showDetails;

  return (
    <SheetScrollView
      testID="computer-browser-summary"
      style={{ flex: 1 }}
      contentContainerStyle={{
        padding: 14,
        gap: 12,
        ...(!step.screenshotUrl && !hasDetails && !step.errorText
          ? { flexGrow: 1, justifyContent: 'center' }
          : null),
      }}
    >
      {step.networkRestricted ? (
        <View
          className={`items-start gap-2 rounded-xl bg-secondary px-3 py-2.5 ${
            copy.isRtl ? 'flex-row-reverse' : 'flex-row'
          }`}
        >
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

      {step.screenshotUrl ? (
        <View className="overflow-hidden rounded-xl border border-border bg-background">
          <Image
            testID="computer-browser-step-screenshot"
            source={{ uri: step.screenshotUrl }}
            style={{ width: '100%', height: 240 }}
            resizeMode="cover"
            accessibilityLabel={step.pageTitle || step.humanDetail}
          />
          <View
            className={`items-center justify-between border-t border-border bg-card px-3 py-1.5 ${
              copy.isRtl ? 'flex-row-reverse' : 'flex-row'
            }`}
          >
            <Text variant="muted" className="text-xs">
              {copy.previewBadge}
            </Text>
            {onRetryDesktop ? (
              <Pressable
                testID="desktop-retry-button"
                accessibilityRole="button"
                onPress={onRetryDesktop}
                className="flex-row items-center gap-1 active:opacity-70"
              >
                <Icon as={ArrowCounterClockwiseIcon} size={12} className="text-foreground" />
                <Text variant="small" className="text-xs">
                  {copy.retry}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      <View className="gap-2 rounded-xl border border-border bg-background p-3.5">
        <View
          className={`items-center justify-between gap-2 ${
            copy.isRtl ? 'flex-row-reverse' : 'flex-row'
          }`}
        >
          <View
            className={`min-w-0 flex-1 items-center gap-2 ${
              copy.isRtl ? 'flex-row-reverse' : 'flex-row'
            }`}
          >
            <Icon as={GlobeIcon} size={15} className="text-muted-foreground" />
            <Text
              testID="computer-step-header-title"
              variant="small"
              className="font-roobert-medium leading-5 text-foreground"
              numberOfLines={1}
            >
              {step.pageTitle || step.domain || step.title}
            </Text>
          </View>

          <Button
            testID="computer-step-copy-button"
            variant="ghost"
            size="icon-sm"
            className="rounded-full"
            accessibilityLabel={copied ? copy.copiedAction : copy.copyAction}
            onPress={onCopy}
          >
            <Icon
              as={copied ? CheckIcon : CopyIcon}
              size={14}
              color={copied ? THEME.accent.green : undefined}
              className={copied ? undefined : 'text-muted-foreground'}
            />
          </Button>
        </View>

        {step.url ? (
          <Text
            variant="muted"
            className="text-xs leading-4"
            numberOfLines={2}
            selectable
          >
            {step.url}
          </Text>
        ) : null}

        {step.humanDetail && step.humanDetail !== step.domain ? (
          <Text variant="small" className="text-muted-foreground leading-5">
            {step.humanDetail}
          </Text>
        ) : null}

        {hint ? (
          <Text variant="muted" className="text-xs leading-4">
            {hint}
          </Text>
        ) : null}

        <View
          className={`flex-wrap items-center gap-2 pt-1 ${
            copy.isRtl ? 'flex-row-reverse' : 'flex-row'
          }`}
        >
          {hasLocalPreview && step.url ? (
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
          ) : null}
          {onRetryDesktop ? (
            <Button
              testID="desktop-retry-button"
              variant="secondary"
              size="sm"
              className="rounded-full"
              onPress={onRetryDesktop}
            >
              <Icon as={ArrowCounterClockwiseIcon} size={13} />
              <Text>{copy.retry}</Text>
            </Button>
          ) : onOpenLiveDesktop ? (
            <Button
              testID="computer-browser-open-live"
              variant="secondary"
              size="sm"
              className="rounded-full"
              onPress={onOpenLiveDesktop}
            >
              <Icon as={MonitorPlayIcon} size={13} />
              <Text>{copy.openLiveDesktop}</Text>
            </Button>
          ) : null}
        </View>
      </View>

      {step.errorText ? (
        <View className="rounded-xl bg-kortix-red/15 p-3">
          <Text style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18 }} className="text-foreground">
            {step.errorText}
          </Text>
        </View>
      ) : null}

      {hasDetails ? (
        <View className="gap-2">
          <Pressable
            testID="computer-details-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: detailsExpanded }}
            onPress={() => {
              haptics.tap();
              onToggleDetails();
            }}
            className={`items-center justify-between rounded-xl border border-border bg-background px-3 py-2 active:opacity-75 ${
              copy.isRtl ? 'flex-row-reverse' : 'flex-row'
            }`}
          >
            <Text variant="muted">{detailsExpanded ? copy.detailsHide : copy.detailsShow}</Text>
            <Icon
              as={detailsExpanded ? CaretUpIcon : CaretDownIcon}
              size={13}
              className="text-muted-foreground"
            />
          </Pressable>

          {detailsExpanded ? (
            <View
              testID="computer-details-body"
              className="gap-2 rounded-xl border border-border bg-background p-3"
            >
              {step.command ? (
                <Text
                  selectable
                  style={{ fontFamily: monoFont, fontSize: 11, lineHeight: 16.5 }}
                  className="text-muted-foreground"
                >
                  $ {step.command}
                </Text>
              ) : null}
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
  );
}

// ─── Adaptive Activity Card (Browser Summary / MCP Tool / Terminal / Files) ──

function ActivityStepCard({
  sessionId,
  state,
  step,
  isAtLatest,
  canOpenLiveDesktop,
  onOpenLiveDesktop,
  isDark,
  reducedMotion,
  copy,
}: {
  sessionId: string;
  state: ComputerState;
  step: ComputerStep | null;
  isAtLatest: boolean;
  canOpenLiveDesktop: boolean;
  onOpenLiveDesktop: () => void;
  isDark: boolean;
  reducedMotion: boolean;
  copy: ComputerCopy;
}) {
  const scrollRef = useRef<any>(null);
  const pinnedRef = useRef(true);
  const openFilePreview = useToolFilePreviewStore((s) => s.openPreview);
  const [showDetails, setShowDetails] = useState(false);
  const [copiedStepId, setCopiedStepId] = useState<string | null>(null);

  useEffect(() => {
    setShowDetails(false);
  }, [step?.id]);

  useEffect(() => {
    if (
      state.isSessionLive &&
      isAtLatest &&
      pinnedRef.current &&
      step?.surface === 'terminal' &&
      step?.output.text
    ) {
      scrollRef.current?.scrollToEnd?.({ animated: false });
    }
  }, [state.isSessionLive, isAtLatest, step?.id, step?.surface, step?.output.text]);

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
        title={state.isSessionLive ? copy.working : copy.emptyTitle}
        message={copy.emptyHint}
        copy={copy}
        orbColor={state.isSessionLive ? 'blue' : 'green'}
        orbMode={state.isSessionLive ? 'heartbeat' : 'steady'}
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

  const canCopy = Boolean(stepCopyPayload(step));
  const isCopied = copiedStepId === step.id;

  // 1) Historical / non-streaming Browser card: centered host bar + summary/screenshot
  if (step.surface === 'browser') {
    const addressHost = browserAddressLabel(step, copy);
    return (
      <View testID="computer-steps-pane" style={{ flex: 1 }} className="px-4">
        <View style={{ flex: 1 }} className="overflow-hidden rounded-xl border border-border bg-card">
          <View className="flex-row items-center justify-center border-b border-border bg-card px-3 py-2">
            <Text variant="small" className="text-center text-muted-foreground leading-5" numberOfLines={1}>
              {addressHost}
            </Text>
          </View>
          <BrowserSummaryBody
            step={step}
            copy={copy}
            showDetails={showDetails}
            onToggleDetails={() => setShowDetails((v) => !v)}
            copied={isCopied}
            onCopy={() => void handleCopyStep(step)}
            onOpenLiveDesktop={canOpenLiveDesktop ? onOpenLiveDesktop : undefined}
          />
        </View>
      </View>
    );
  }

  // 2) Non-visual MCP / Connector / Search card (Manus 153258 structured layout)
  if (step.surface === 'mcp') {
    const headerTitle = step.serverName || step.connectorName || step.title;
    const methodLabel = step.methodName && step.methodName !== headerTitle ? step.methodName : null;

    return (
      <View testID="computer-steps-pane" style={{ flex: 1 }} className="px-4">
        <View
          testID="computer-mcp-card"
          style={{ flex: 1 }}
          className="overflow-hidden rounded-xl border border-border bg-card"
        >
          <View
            className={`items-center justify-between gap-2 border-b border-border px-3.5 py-2.5 ${
              copy.isRtl ? 'flex-row-reverse' : 'flex-row'
            }`}
          >
            <View
              className={`min-w-0 flex-1 items-center gap-2 ${
                copy.isRtl ? 'flex-row-reverse' : 'flex-row'
              }`}
            >
              {step.status === 'running' ? (
                <SessionDotMatrix sessionId={sessionId} size={13} />
              ) : (
                <Icon
                  as={step.isWebSearch ? GlobeIcon : PlugIcon}
                  size={15}
                  className="text-muted-foreground"
                />
              )}
              <Text
                testID="computer-step-header-title"
                variant="small"
                className="font-roobert-medium leading-5 text-foreground"
                numberOfLines={1}
              >
                {headerTitle}
              </Text>
            </View>

            <View
              className={`items-center gap-1.5 ${copy.isRtl ? 'flex-row-reverse' : 'flex-row'}`}
            >
              {methodLabel ? (
                <Text
                  testID="computer-mcp-method"
                  style={{ fontFamily: monoFont, fontSize: 11.5, lineHeight: 16 }}
                  className="text-muted-foreground"
                  numberOfLines={1}
                >
                  {methodLabel}
                </Text>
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
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: 14, gap: 14 }}
          >
            {step.argsPreview ? (
              <View testID="computer-mcp-arguments" className="gap-1.5">
                <Text
                  variant="muted"
                  className="text-xs font-roobert-medium"
                  style={copy.isRtl ? { textAlign: 'right' } : undefined}
                >
                  {copy.argumentsLabel}
                </Text>
                <View className="rounded-xl border border-border bg-background p-3">
                  <Text
                    selectable
                    style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18 }}
                    className="text-foreground"
                  >
                    {step.argsPreview}
                  </Text>
                </View>
              </View>
            ) : null}

            {step.errorText ? (
              <View className="rounded-xl bg-kortix-red/15 p-3">
                <Text
                  selectable
                  style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18 }}
                  className="text-foreground"
                >
                  {step.errorText}
                </Text>
              </View>
            ) : null}

            {step.output.text ? (
              <View testID="computer-mcp-result" className="gap-1.5">
                <Text
                  variant="muted"
                  className="text-xs font-roobert-medium"
                  style={copy.isRtl ? { textAlign: 'right' } : undefined}
                >
                  {copy.resultLabel}
                </Text>
                <View className="rounded-xl border border-border bg-background p-3">
                  <Text
                    selectable
                    style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18.5 }}
                    className="text-foreground"
                  >
                    {step.output.text}
                  </Text>
                </View>
              </View>
            ) : step.status === 'running' ? (
              <View className="flex-row items-center gap-2 py-2">
                <SessionDotMatrix sessionId={sessionId} size={13} />
                <Text variant="muted">{copy.working}</Text>
              </View>
            ) : null}

            {step.output.truncated ? (
              <View className="rounded-xl bg-secondary px-3 py-1.5">
                <Text variant="muted">{copy.truncatedNotice(step.output.omittedChars)}</Text>
              </View>
            ) : null}
          </SheetScrollView>
        </View>
      </View>
    );
  }

  // 3) Terminal & Files cards
  const SurfaceIcon = SURFACE_ICONS[step.surface];

  return (
    <View testID="computer-steps-pane" style={{ flex: 1 }} className="px-4">
      <View style={{ flex: 1 }} className="overflow-hidden rounded-xl border border-border bg-card">
        <View
          className={`items-center justify-between gap-2 border-b border-border px-3.5 py-2.5 ${
            copy.isRtl ? 'flex-row-reverse' : 'flex-row'
          }`}
        >
          <View
            className={`min-w-0 flex-1 items-center gap-2 ${
              copy.isRtl ? 'flex-row-reverse' : 'flex-row'
            }`}
          >
            {step.status === 'running' ? (
              <SessionDotMatrix sessionId={sessionId} size={13} />
            ) : (
              <Icon as={SurfaceIcon} size={15} className="text-muted-foreground" />
            )}
            <Text
              testID="computer-step-header-title"
              variant="small"
              className="shrink font-roobert-medium leading-5 text-foreground"
              numberOfLines={1}
            >
              {step.title}
            </Text>
            <Text variant="muted" className="flex-1" numberOfLines={1}>
              {step.humanDetail}
            </Text>
          </View>

          <View
            className={`items-center gap-1.5 ${copy.isRtl ? 'flex-row-reverse' : 'flex-row'}`}
          >
            {step.surface === 'files' && step.diffStats ? (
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

          {step.output.text && !(step.diffLines && step.diffLines.length > 0) ? (
            <Text
              selectable
              style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18.5 }}
              className="text-foreground"
            >
              {step.output.text}
            </Text>
          ) : step.status === 'running' ? (
            <View className="flex-row items-center gap-2 py-2">
              <SessionDotMatrix sessionId={sessionId} size={13} />
              <Text variant="muted">{copy.working}</Text>
            </View>
          ) : null}

          {step.output.truncated ? (
            <View className="rounded-xl bg-secondary px-3 py-1.5">
              <Text variant="muted">{copy.truncatedNotice(step.output.omittedChars)}</Text>
            </View>
          ) : null}
        </SheetScrollView>
      </View>
    </View>
  );
}

// ─── All Steps Jump List Pane (Opened on demand from Header Menu) ────────────

function StepListPane({
  filteredSteps,
  selectedStepId,
  surfaceCounts,
  surfaceFilter,
  onSurfaceFilterChange,
  onSelectStepFromList,
  copy,
}: {
  filteredSteps: ReadonlyArray<ComputerStep>;
  selectedStepId: string | null;
  surfaceCounts: ReturnType<typeof computeSurfaceCounts>;
  surfaceFilter: ComputerSurfaceFilter;
  onSurfaceFilterChange: (filter: ComputerSurfaceFilter) => void;
  onSelectStepFromList: (stepId: string, isLast: boolean) => void;
  copy: ComputerCopy;
}) {
  return (
    <View testID="computer-step-list-pane" style={{ flex: 1 }} className="gap-2.5 px-4">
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
        <SheetScrollView
          testID="computer-step-list-view"
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 8, gap: 4 }}
        >
          {filteredSteps.map((item, idx) => {
            const ItemIcon = SURFACE_ICONS[item.surface];
            const isCurrent = item.id === selectedStepId;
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
      </View>
    </View>
  );
}

// ─── Shared Compact Status Notice ────────────────────────────────────────────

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
        <View className="h-11 w-11 items-center justify-center rounded-xl bg-background">
          <ManusLiveStatusOrb
            color={orbColor}
            mode={orbMode}
            isDark={isDark}
            reducedMotion={reducedMotion}
            size={20}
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
