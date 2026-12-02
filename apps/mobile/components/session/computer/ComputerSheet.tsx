/**
 * ComputerSheet — host-gated Kortix bottom sheet for the live session computer.
 *
 * - Host-gated mounting (`if (!isOpen) return null`) guarantees `BottomSheetModal`
 *   calls `present()` once on mount and never `dismiss()` before `present()`.
 * - Title: `<agent>'s computer`.
 * - Live view (`LiveDesktopViewport`):
 *   1. Probes `/v1/p/:externalId/6901/` before mounting WebView to distinguish
 *      connecting / live / unreachable / no-desktop clearly.
 *   2. Injects a pre-load WebSocket bridge that blocks outbound `sz,w,h`
 *      resize commands so the phone can NEVER hijack the desktop's size.
 *   3. Monitors WebSocket + WebCodecs (`VideoDecoder`) + first frame paint with
 *      a 4.5 s watchdog; if Android WebView lacks WebCodecs H.264 or fails to
 *      paint, automatically falls back to an authenticated 0.8 fps live
 *      `/6901/screenshot` stream (honestly labelled "Live snapshot · View only")
 *      so the user NEVER sees a silent black screen.
 *   4. Follows the web control model: view-only shield by default, explicit
 *      "Take control" -> "You are controlling" -> "Return control" when live
 *      stream is active; unmounts cleanly on close or app background.
 * - Steps view: calm per-surface renderers (Browser / Terminal / Files / Tool),
 *   zero blank cards, collapsed `Details` for verbose outputs, timeline scrubber.
 */

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  BackHandler,
  Image,
  Linking,
  Pressable,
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
import { useOnlineStatus } from '@/lib/network/use-online-status';
import {
  ArrowCounterClockwiseIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpIcon,
  CpuIcon,
  FileCodeIcon,
  GlobeIcon,
  LockIcon,
  LockOpenIcon,
  MonitorIcon,
  TerminalWindowIcon,
  WarningCircleIcon,
  WifiSlashIcon,
  type AppIcon,
} from '@/lib/icons';
import { notifyDaytonaReconnectRequired } from '@/lib/onboarding/daytona-client';
import { isScrollPinnedToEnd } from '@/lib/session/activity';
import {
  deriveComputerState,
  formatComputerSheetCaption,
  getComputerCopy,
  isLocalhostPreviewUrl,
  resolveComputerStepIndex,
  type ComputerCopy,
  type ComputerSurface,
  type DeriveComputerStateInput,
} from '@/lib/session/computer-steps';
import { allowBrowserNavigation, isTrustedProxyUrl } from '@/lib/utils/html-embed';
import { MOTION, THEME } from '@/lib/utils/theme';
import { startProjectSession } from '@/lib/projects/projects-client';
import {
  useComputerSheetStore,
  type ComputerWindowRect,
} from '@/stores/computer-sheet-store';
import { useTabStore } from '@/stores/tab-store';
import { useToolPreviewStore } from '@/stores/tool-preview-store';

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

/**
 * Injected BEFORE voxl's `client.js` loads:
 * 1. Drops outbound `sz,...` resize commands on WebSocket.send so the mobile
 *    viewer NEVER hijacks or shrinks the desktop's resolution.
 * 2. Reports WebCodecs availability, WebSocket open/close/error, and first
 *    painted frame back to React Native so a silent black screen can never
 *    linger.
 */
const VOXL_MOBILE_BRIDGE_JS = `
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

  var reportedLive = false;
  var reportedFallback = false;
  var decodedFrames = 0;
  var drawnFrames = 0;

  function reportLive() {
    if (reportedLive || reportedFallback) return;
    reportedLive = true;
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
        decodedFrames += 1;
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
        drawnFrames += 1;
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

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += chars[b0 >> 2];
    out += chars[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? chars[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? chars[b2 & 63] : '=';
  }
  return out;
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
  const [mode, setMode] = useState<SheetMode>(initialMode);
  const [wakingNow, setWakingNow] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);

  // Continuity entrance: subtly expand/fade the viewport from the dock window's
  // measured rect (or clean slide-up + crossfade when unmeasured/reducedMotion).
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

  const initialScale = originRect ? 0.94 : 0.98;
  const initialOffsetY = originRect ? 18 : 10;
  const viewportEntranceStyle = useAnimatedStyle(() => ({
    flex: 1,
    opacity: entrance.value,
    transform: [
      { translateY: (1 - entrance.value) * initialOffsetY },
      { scale: initialScale + (1 - initialScale) * entrance.value },
    ],
  }));

  // Present once on mount (never dismiss before present).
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
    () => resolveComputerStepIndex(state.steps, selectedStepId),
    [state.steps, selectedStepId],
  );

  const canShowLiveDesktop = Boolean(state.desktopProxyUrl);
  const effectiveMode: SheetMode = mode === 'live' && canShowLiveDesktop ? 'live' : 'steps';
  const title = copy.computerTitleFor(agentName);
  const caption = formatComputerSheetCaption(agentName, resolved.step, currentLanguage);

  const handleStepPrev = useCallback(() => {
    if (resolved.index <= 0) return;
    haptics.tap();
    const target = state.steps[resolved.index - 1];
    if (target) {
      setSelectedStepId(target.id);
      setMode('steps');
    }
  }, [resolved.index, state.steps]);

  const handleStepNext = useCallback(() => {
    if (resolved.index < 0 || resolved.index >= state.steps.length - 1) return;
    haptics.tap();
    const nextIdx = resolved.index + 1;
    if (nextIdx >= state.steps.length - 1) {
      setSelectedStepId(null);
    } else {
      setSelectedStepId(state.steps[nextIdx]?.id ?? null);
    }
  }, [resolved.index, state.steps]);

  const handleJumpLive = useCallback(() => {
    haptics.tap();
    setSelectedStepId(null);
    if (state.activeSurface === 'browser' && state.desktopProxyUrl) {
      setMode('live');
    }
  }, [state.activeSurface, state.desktopProxyUrl]);

  const total = state.steps.length;
  const progressPct = total <= 1 ? 100 : Math.round(((resolved.index + 1) / total) * 100);
  const CaptionIcon = resolved.step ? SURFACE_ICONS[resolved.step.surface] : MonitorIcon;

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

        {/* Mode switcher (Live view vs Steps) */}
        {canShowLiveDesktop && state.status !== 'offline' && state.status !== 'error' ? (
          <View className="px-4 pb-2.5">
            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse rounded-full border border-border bg-muted/40 p-1'
                  : 'flex-row rounded-full border border-border bg-muted/40 p-1'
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
                    className={`flex-1 flex-row items-center justify-center gap-1.5 rounded-full py-1.5 ${
                      selected ? 'border border-border bg-background' : ''
                    }`}
                  >
                    <Icon
                      as={tab.icon}
                      size={13}
                      className={selected ? 'text-foreground' : 'text-muted-foreground'}
                    />
                    <Text
                      className={`text-[12px] ${
                        selected
                          ? 'font-roobert-medium text-foreground'
                          : 'text-muted-foreground'
                      }`}
                    >
                      {tab.label}
                    </Text>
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
            />
          ) : state.status === 'stopped' ? (
            <View testID="computer-sheet-inactive" className="flex-1 justify-center px-6">
              <View className="items-center gap-3 rounded-3xl border border-border bg-card p-5">
                <View className="h-11 w-11 items-center justify-center rounded-2xl border border-border bg-background">
                  <Icon as={MonitorIcon} size={20} className="text-muted-foreground" />
                </View>
                <Text className="text-center text-[15px] font-roobert-medium text-foreground">
                  {copy.inactive}
                </Text>
                <Text className="text-center text-[13px] leading-5 text-muted-foreground">
                  {copy.stoppedHint}
                </Text>
                {wakeError ? (
                  <Text className="text-center text-[12px] text-destructive">{wakeError}</Text>
                ) : null}
                {projectId && projectSessionId ? (
                  <Button
                    testID="computer-sheet-wake-button"
                    variant="default"
                    size="sm"
                    className="mt-1 rounded-full px-5"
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
              <View className="gap-3 rounded-3xl border border-border bg-card p-4">
                <View className="flex-row items-center gap-2">
                  <Icon as={WarningCircleIcon} size={18} color={THEME.accent.red} />
                  <Text className="flex-1 text-[15px] font-roobert-medium text-foreground">
                    {state.error.title}
                  </Text>
                </View>
                <Text className="text-[13px] leading-5 text-muted-foreground">
                  {state.error.message}
                </Text>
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
                  ) : state.error.action === 'billing' ? (
                    <Button
                      variant="default"
                      size="sm"
                      className="flex-1 rounded-full"
                      onPress={() => void Linking.openURL(DAYTONA_BILLING_URL)}
                    >
                      <Text>{copy.openDaytonaBilling}</Text>
                    </Button>
                  ) : null}
                </View>
              </View>
            </View>
          ) : effectiveMode === 'live' && state.desktopProxyUrl ? (
            <LiveDesktopViewport
              desktopProxyUrl={state.desktopProxyUrl}
              screenshotProxyUrl={state.desktopScreenshotUrl}
              title={title}
              pageBackground={pageBackground}
              copy={copy}
              networkRestricted={state.networkRestricted}
              restrictedHost={state.restrictedHost}
              isIdleDesktop={!isBusy && state.steps.length === 0}
            />
          ) : (
            <StepsInspectorPane
              sessionId={sessionId}
              state={state}
              resolved={resolved}
              copy={copy}
            />
          )}
        </Reanimated.View>

        {/* Bottom Caption + Timeline Scrubber */}
        {state.status !== 'offline' && state.status !== 'error' ? (
          <View className="gap-2.5 px-4 pt-3">
            <View
              className={
                copy.isRtl
                  ? 'flex-row-reverse items-center gap-2'
                  : 'flex-row items-center gap-2'
              }
            >
              <View className="h-6 w-6 items-center justify-center rounded-lg border border-border bg-card">
                <Icon as={CaptionIcon} size={13} className="text-muted-foreground" />
              </View>
              <Text
                testID="computer-sheet-caption"
                className="flex-1 text-[12.5px] font-roobert-medium text-foreground"
                numberOfLines={1}
                style={copy.isRtl ? { textAlign: 'right' } : undefined}
              >
                {caption}
              </Text>
            </View>

            {total > 0 ? (
              <>
                <View className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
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
                    size="icon"
                    className="rounded-full"
                    disabled={resolved.index <= 0}
                    accessibilityLabel="Previous step"
                    onPress={handleStepPrev}
                  >
                    <Icon as={copy.isRtl ? CaretRightIcon : CaretLeftIcon} size={18} />
                  </Button>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      resolved.isLive ? copy.live : copy.stepOf(resolved.index + 1, total)
                    }
                    onPress={resolved.isLive ? undefined : handleJumpLive}
                    className="flex-row items-center gap-2 rounded-full border border-border bg-card px-3.5 py-1.5 active:opacity-75"
                  >
                    <View
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 3.5,
                        backgroundColor: resolved.isLive
                          ? THEME.accent.green
                          : THEME.light.mutedForeground,
                      }}
                    />
                    <Text className="text-[12px] font-roobert-medium tabular-nums text-foreground">
                      {resolved.isLive ? copy.live : copy.stepOf(resolved.index + 1, total)}
                    </Text>
                  </Pressable>

                  <Button
                    variant="ghost"
                    size="icon"
                    className="rounded-full"
                    disabled={resolved.isLive || resolved.index >= total - 1}
                    accessibilityLabel="Next step"
                    onPress={handleStepNext}
                  >
                    <Icon as={copy.isRtl ? CaretLeftIcon : CaretRightIcon} size={18} />
                  </Button>
                </View>
              </>
            ) : null}
          </View>
        ) : null}
      </View>
    </KortixBottomSheetModal>
  );
}

// ─── Live Proxied Desktop Viewer (Zero Silent Black Screen) ──────────────────

function LiveDesktopViewport({
  desktopProxyUrl,
  screenshotProxyUrl,
  title,
  pageBackground,
  copy,
  networkRestricted,
  restrictedHost,
  isIdleDesktop,
}: {
  desktopProxyUrl: string;
  screenshotProxyUrl: string | null;
  title: string;
  pageBackground: string;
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

  return (
    <View testID="computer-live-desktop" style={{ flex: 1 }} className="gap-2 px-4">
      {networkRestricted ? (
        <View className="flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3 py-2">
          <Icon as={WarningCircleIcon} size={14} color={THEME.accent.orange} />
          <Text className="flex-1 text-[12px] text-foreground" numberOfLines={2}>
            {copy.networkRestrictedHost(restrictedHost)}
          </Text>
        </View>
      ) : null}

      <View
        style={{ flex: 1 }}
        className={`relative overflow-hidden rounded-3xl border bg-card ${
          control ? 'border-foreground' : 'border-border'
        }`}
      >
        {!trusted || !foreground || phase === 'connecting' ? (
          <View testID="desktop-state-connecting" className="flex-1 items-center justify-center gap-2.5 px-6">
            <KortixLoader size="small" />
            <Text variant="muted" className="text-center text-[12.5px]">
              {copy.desktopConnecting}
            </Text>
          </View>
        ) : phase === 'no_desktop' ? (
          <StatusNotice
            icon={MonitorIcon}
            title={copy.desktopNoDesktopTitle}
            message={copy.desktopNoDesktopHint}
            copy={copy}
          />
        ) : phase === 'unreachable' ? (
          <View testID="desktop-state-unreachable" className="flex-1 items-center justify-center gap-3 px-6">
            <View className="h-11 w-11 items-center justify-center rounded-2xl border border-border bg-background">
              <Icon as={MonitorIcon} size={20} className="text-muted-foreground" />
            </View>
            <Text className="text-center text-[14px] font-roobert-medium text-foreground">
              {copy.desktopUnreachableTitle}
            </Text>
            <Text variant="muted" className="text-center text-[12.5px] leading-5">
              {copy.desktopUnreachableHint}
            </Text>
            <Button variant="secondary" size="sm" className="rounded-full" onPress={handleRetry}>
              <Icon as={ArrowCounterClockwiseIcon} size={13} />
              <Text className="text-[12px]">{copy.reconnect}</Text>
            </Button>
          </View>
        ) : phase === 'snapshot_live' ? (
          <View testID="desktop-state-snapshot" style={{ flex: 1 }} className="bg-background">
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
                <Text variant="muted" className="text-[12px]">
                  {copy.desktopConnecting}
                </Text>
              </View>
            )}

            {/* Honest view-only footer in snapshot fallback mode */}
            <View
              pointerEvents="box-none"
              style={{
                position: 'absolute',
                left: 10,
                right: 10,
                bottom: 10,
                flexDirection: copy.isRtl ? 'row-reverse' : 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <View className="flex-row items-center gap-1.5 rounded-full border border-border bg-background/90 px-3 py-1.5">
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: THEME.accent.green,
                  }}
                />
                <Text className="text-[11.5px] font-roobert-medium text-foreground">
                  {copy.snapshotFallbackBadge}
                </Text>
              </View>

              <Button
                variant="secondary"
                size="sm"
                className="rounded-full border border-border"
                onPress={handleRetry}
              >
                <Icon as={ArrowCounterClockwiseIcon} size={12} />
                <Text className="text-[11.5px]">{copy.retryStream}</Text>
              </Button>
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
              injectedJavaScriptBeforeContentLoaded={VOXL_MOBILE_BRIDGE_JS}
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
              style={{ flex: 1, backgroundColor: pageBackground }}
            />

            {/* Connecting overlay stays visible until voxl actually paints a frame */}
            {phase === 'stream_connecting' ? (
              <View className="absolute inset-0 items-center justify-center gap-2.5 bg-card px-6">
                <KortixLoader size="small" />
                <Text variant="muted" className="text-center text-[12.5px]">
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

            {/* Live control bar once stream is painted */}
            {phase === 'stream_live' ? (
              <View
                pointerEvents="box-none"
                style={{
                  position: 'absolute',
                  left: 10,
                  right: 10,
                  bottom: 10,
                  flexDirection: copy.isRtl ? 'row-reverse' : 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <View className="flex-row items-center gap-2">
                  {control ? (
                    <View className="rounded-full bg-foreground px-2.5 py-1">
                      <Text className="text-[11px] font-roobert-medium text-background">
                        {copy.controllingBanner}
                      </Text>
                    </View>
                  ) : null}
                  <Button
                    testID="desktop-control-toggle"
                    variant={control ? 'secondary' : 'default'}
                    size="sm"
                    className="rounded-full border border-border"
                    onPress={() => {
                      haptics.tap();
                      setControl((c) => !c);
                    }}
                  >
                    <Icon as={control ? LockIcon : LockOpenIcon} size={13} />
                    <Text className="text-[12px]">
                      {control ? copy.returnControl : copy.takeControl}
                    </Text>
                  </Button>
                </View>

                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-full border border-border"
                  onPress={() => {
                    haptics.tap();
                    openPreview(desktopProxyUrl, title);
                  }}
                >
                  <Icon as={ArrowSquareOutIcon} size={13} />
                  <Text className="text-[12px]">{copy.openFullScreen}</Text>
                </Button>
              </View>
            ) : null}
          </>
        ) : null}

        {isIdleDesktop && (phase === 'stream_live' || phase === 'snapshot_live') ? (
          <View
            pointerEvents="none"
            style={{ position: 'absolute', top: 10, left: 10, right: 10, alignItems: 'center' }}
          >
            <View className="rounded-full border border-border bg-background/90 px-3 py-1">
              <Text className="text-[11px] text-muted-foreground" numberOfLines={1}>
                {copy.desktopIdleHint}
              </Text>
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
  resolved,
  copy,
}: {
  sessionId: string;
  state: ReturnType<typeof deriveComputerState>;
  resolved: ReturnType<typeof resolveComputerStepIndex>;
  copy: ComputerCopy;
}) {
  const scrollRef = useRef<any>(null);
  const pinnedRef = useRef(true);
  const openPreview = useToolPreviewStore((s) => s.openPreview);
  const openFilePreview = useToolFilePreviewStore((s) => s.openPreview);
  const [showDetails, setShowDetails] = useState(false);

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

  if (!step) {
    if (state.status === 'waking') {
      return (
        <StatusNotice
          icon={MonitorIcon}
          title={copy.waking}
          message={copy.wakingHint}
          loading
          copy={copy}
        />
      );
    }
    if (state.status === 'stopped') {
      return (
        <StatusNotice
          icon={MonitorIcon}
          title={copy.stopped}
          message={copy.stoppedHint}
          copy={copy}
        />
      );
    }
    return (
      <StatusNotice
        icon={MonitorIcon}
        title={copy.emptyTitle}
        message={copy.emptyHint}
        copy={copy}
      />
    );
  }

  const SurfaceIcon = SURFACE_ICONS[step.surface];
  const hasRealLocalPreview = step.surface === 'browser' && isLocalhostPreviewUrl(step.url);
  const isBrowserOrTool = step.surface === 'browser' || step.surface === 'mcp';
  const hasCollapsibleDetails =
    isBrowserOrTool && Boolean(step.output.text || step.argsPreview || (step.surface === 'browser' && step.command));

  return (
    <View testID="computer-steps-pane" style={{ flex: 1 }} className="px-4">
      <View style={{ flex: 1 }} className="overflow-hidden rounded-3xl border border-border bg-card">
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
              className="shrink text-[13px] font-roobert-medium text-foreground"
              numberOfLines={1}
            >
              {step.title}
            </Text>
            <Text variant="muted" className="flex-1 text-[12px]" numberOfLines={1}>
              {step.humanDetail}
            </Text>
          </View>

          {hasRealLocalPreview && step.url ? (
            <Button
              testID="computer-open-preview-btn"
              variant="secondary"
              size="sm"
              className="rounded-full"
              onPress={() => openPreview(step.url!, step.pageTitle || step.humanDetail)}
            >
              <Icon as={ArrowSquareOutIcon} size={13} />
              <Text className="text-[12px]">{copy.openPreview}</Text>
            </Button>
          ) : step.surface === 'files' && step.diffStats ? (
            <View className="flex-row items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2 py-0.5">
              <Text className="text-[11px] tabular-nums" style={{ color: THEME.accent.green }}>
                {`+${step.diffStats.additions}`}
              </Text>
              <Text className="text-[11px] tabular-nums" style={{ color: THEME.accent.red }}>
                {`-${step.diffStats.deletions}`}
              </Text>
            </View>
          ) : step.surface === 'terminal' && typeof step.exitCode === 'number' ? (
            <View className="rounded-full border border-border bg-muted/40 px-2 py-0.5">
              <Text className="text-[11px] tabular-nums text-muted-foreground">
                {`exit ${step.exitCode}`}
              </Text>
            </View>
          ) : null}
        </View>

        <SheetScrollView
          ref={scrollRef}
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 14, gap: 10 }}
          onScroll={handleScroll}
        >
          {step.networkRestricted ? (
            <View className="flex-row items-start gap-2 rounded-2xl border border-border bg-muted/50 px-3 py-2.5">
              <Icon as={WarningCircleIcon} size={15} color={THEME.accent.orange} />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-[12.5px] font-roobert-medium text-foreground">
                  {copy.networkRestrictedHost(step.restrictedHost)}
                </Text>
                <Text className="text-[12px] leading-4 text-muted-foreground">
                  {copy.networkRestrictedHint(step.restrictedHost)}
                </Text>
              </View>
            </View>
          ) : null}

          {step.surface === 'browser' && step.url ? (
            <View className="flex-row items-center gap-2 rounded-2xl border border-border bg-muted/40 px-3 py-2">
              <Icon as={GlobeIcon} size={14} className="text-muted-foreground" />
              <View className="min-w-0 flex-1">
                {step.pageTitle ? (
                  <Text className="text-[12.5px] font-roobert-medium text-foreground" numberOfLines={1}>
                    {step.pageTitle}
                  </Text>
                ) : null}
                <Text className="text-[11.5px] text-muted-foreground" numberOfLines={1}>
                  {step.url}
                </Text>
              </View>
            </View>
          ) : null}

          {step.screenshotUrl ? (
            <View className="overflow-hidden rounded-2xl border border-border bg-background">
              <Image
                source={{ uri: step.screenshotUrl }}
                style={{ width: '100%', height: 220 }}
                resizeMode="cover"
                accessibilityLabel={step.pageTitle || step.humanDetail}
              />
            </View>
          ) : null}

          {step.surface === 'terminal' && step.command ? (
            <View className="rounded-2xl border border-border bg-muted/40 px-3 py-2">
              <Text style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18 }} className="text-foreground">
                {`$ ${step.command}`}
              </Text>
            </View>
          ) : null}

          {step.filePath ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => openFilePreview(step.filePath!)}
              className="flex-row items-center gap-2 rounded-2xl border border-border bg-muted/40 px-3 py-2 active:opacity-75"
            >
              <Icon as={FileCodeIcon} size={14} className="text-muted-foreground" />
              <Text className="flex-1 text-[12px] text-foreground" numberOfLines={1}>
                {step.filePath}
              </Text>
              <Icon as={ArrowSquareOutIcon} size={13} className="text-muted-foreground" />
            </Pressable>
          ) : null}

          {step.diffLines && step.diffLines.length > 0 ? (
            <View className="overflow-hidden rounded-2xl border border-border bg-background p-2.5">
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
            <View className="rounded-2xl border border-destructive/30 bg-destructive/10 p-3">
              <Text style={{ fontFamily: monoFont, fontSize: 12, lineHeight: 18 }} className="text-destructive">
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
              <Text variant="muted" className="text-[13px]">
                {copy.working}
              </Text>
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
                className="flex-row items-center justify-between rounded-2xl border border-border bg-background px-3 py-2 active:opacity-75"
              >
                <Text className="text-[12px] font-roobert-medium text-muted-foreground">
                  {showDetails ? copy.detailsHide : copy.detailsShow}
                </Text>
                <Icon
                  as={showDetails ? CaretUpIcon : CaretDownIcon}
                  size={13}
                  className="text-muted-foreground"
                />
              </Pressable>

              {showDetails ? (
                <View
                  testID="computer-details-body"
                  className="gap-2 rounded-2xl border border-border bg-background p-3"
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
            <View className="rounded-xl border border-border bg-muted/40 px-3 py-1.5">
              <Text className="text-[11px] text-muted-foreground">
                {copy.truncatedNotice(step.output.omittedChars)}
              </Text>
            </View>
          ) : null}
        </SheetScrollView>
      </View>
    </View>
  );
}

// ─── Shared Status Notice ────────────────────────────────────────────────────

function StatusNotice({
  icon,
  title,
  message,
  loading,
  copy,
}: {
  icon: AppIcon;
  title: string;
  message: string;
  loading?: boolean;
  copy: ComputerCopy;
}) {
  return (
    <View className="flex-1 items-center justify-center px-8">
      <View className="w-full max-w-[320px] items-center gap-3 rounded-3xl border border-border bg-card p-6">
        {loading ? (
          <KortixLoader size="small" />
        ) : (
          <View className="h-11 w-11 items-center justify-center rounded-2xl border border-border bg-background">
            <Icon as={icon} size={20} className="text-muted-foreground" />
          </View>
        )}
        <Text
          className="text-center text-[15px] font-roobert-medium text-foreground"
          style={copy.isRtl ? { writingDirection: 'rtl' } : undefined}
        >
          {title}
        </Text>
        <Text
          variant="muted"
          className="text-center text-[13px] leading-5"
          style={copy.isRtl ? { writingDirection: 'rtl' } : undefined}
        >
          {message}
        </Text>
      </View>
    </View>
  );
}
