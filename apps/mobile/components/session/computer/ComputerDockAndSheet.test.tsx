import React, { forwardRef, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import TestRenderer, { act } from 'react-test-renderer';
import type { SessionLogTurn, ToolCallBlock } from '@kortix/sdk';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let presentCalls = 0;
let dismissCalls = 0;
let probeStatus = 200;
let wakeCalls = 0;
let copiedStrings: string[] = [];

mock.module('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Image: 'Image',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  useWindowDimensions: () => ({ width: 412, height: 915, scale: 2, fontScale: 1 }),
  Platform: { OS: 'android', select: (obj: Record<string, unknown>) => obj.android ?? obj.default },
  NativeModules: {},
  Linking: { openURL: mock(async () => true) },
  AppState: {
    currentState: 'active',
    addEventListener: mock(() => ({ remove: () => {} })),
  },
  BackHandler: {
    addEventListener: mock(() => ({ remove: () => {} })),
  },
}));

mock.module('react-native-webview', () => ({
  WebView: 'WebView',
}));

mock.module('lottie-react-native', () => ({
  default: 'LottieView',
}));

mock.module('expo-clipboard', () => ({
  setStringAsync: mock(async (value: string) => {
    copiedStrings.push(value);
  }),
}));

mock.module('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  Easing: {
    inOut: () => ({}),
    out: () => ({}),
    bezier: () => ({}),
    ease: {},
    cubic: {},
    quad: {},
  },
  cancelAnimation: () => {},
  useReducedMotion: () => false,
  useSharedValue: (v: number) => ({ value: v }),
  useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
  withDelay: (_ms: number, v: number) => v,
  withRepeat: (v: number) => v,
  withSequence: (...vals: number[]) => vals[vals.length - 1] ?? 1,
  withTiming: (v: number) => v,
}));

mock.module('nativewind', () => ({
  useColorScheme: () => ({ colorScheme: 'dark' }),
}));

mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

mock.module('@/api/config', () => ({
  API_URL: 'https://api.example.com/v1',
}));

mock.module('@/lib/utils/html-embed', () => ({
  isTrustedProxyUrl: (url: string) => url.startsWith('https://api.example.com/v1/p/'),
  allowBrowserNavigation: () => true,
}));

mock.module('@/components/session/computer/useDesktopThumbnail', () => ({
  useDesktopThumbnail: () => null,
}));

mock.module('@/contexts', () => ({
  useLanguage: () => ({
    currentLanguage: 'en',
    t: (key: string, opts?: Record<string, string>) => {
      const map: Record<string, string> = {
        'computer.usingBrowser': 'Using Browser',
        'computer.usingTerminal': 'Using Terminal',
        'computer.working': 'Working',
        'computer.idle': 'Ready',
        'computer.inactive': 'Computer is inactive',
        'computer.waking': 'Waking the computer',
      };
      if (key === 'computer.usingConnector' && opts?.name) return `Using ${opts.name}`;
      return map[key] ?? key;
    },
  }),
}));

mock.module('@/hooks/useSandboxReachability', () => ({
  useSandboxReachability: () => ({ checked: true, reachable: true, connection: 'connected' }),
}));

mock.module('@/lib/network/use-online-status', () => ({
  useOnlineStatus: () => true,
}));

mock.module('@/lib/haptics', () => ({
  haptics: { tap: () => {} },
}));

mock.module('@/lib/utils/theme', () => ({
  withAlpha: (color: string, alpha: number) => `${color}/${alpha}`,
  MOTION: {
    duration: { fast: 100, normal: 150, moderate: 200 },
    easing: { default: [0.2, 0, 0, 1], out: [0, 0, 0.2, 1] },
  },
  THEME: {
    light: {
      background: 'hsl(0 0% 100%)',
      foreground: 'hsl(0 0% 12.2%)',
      card: 'hsl(0 0% 95.7%)',
      surface: 'hsl(0 0% 98.8%)',
      muted: 'hsl(0 0% 92.9%)',
      border: 'hsl(0 0% 88.6%)',
      mutedForeground: 'hsl(0 0% 40%)',
    },
    dark: {
      background: 'hsl(0 0% 4.3%)',
      foreground: 'hsl(0 0% 100%)',
      card: 'hsl(0 0% 7.8%)',
      surface: 'hsl(0 0% 7.8%)',
      muted: 'hsl(0 0% 11%)',
      border: 'hsl(0 0% 14.9%)',
      mutedForeground: 'hsl(0 0% 60%)',
    },
    accent: {
      blue: 'hsl(210 93% 56.9%)',
      yellow: 'hsl(48 100% 40%)',
      orange: 'hsl(37.1 78.7% 45.9%)',
      green: 'hsl(135 70.5% 33.8%)',
      purple: 'hsl(270 51.3% 67.1%)',
      red: 'hsl(360 85.3% 62%)',
    },
  },
}));

mock.module('@/lib/projects/projects-client', () => ({
  startProjectSession: mock(async () => {
    wakeCalls += 1;
    return { stage: 'ready' };
  }),
}));

mock.module('@/lib/onboarding/daytona-client', () => ({
  notifyDaytonaReconnectRequired: () => {},
}));

mock.module('@/components/ui/text', () => ({ Text: 'Text' }));
mock.module('@/components/ui/icon', () => ({ Icon: 'Icon' }));
mock.module('@/components/ui/button', () => ({ Button: 'Pressable' }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: 'Loader' }));
mock.module('@/components/session/dot-matrix/session-dot-matrix', () => ({ SessionDotMatrix: 'DotMatrix' }));
mock.module('@/components/session/tool/shared/styles', () => ({ monoFont: 'monospace' }));
mock.module('@/components/session/tool/shared/navigation', () => ({
  useToolFilePreviewStore: (sel: (s: { openPreview: () => void }) => unknown) =>
    sel({ openPreview: () => {} }),
}));
mock.module('@/stores/tool-preview-store', () => ({
  useToolPreviewStore: (sel: (s: { openPreview: () => void }) => unknown) =>
    sel({ openPreview: () => {} }),
}));
mock.module('@/stores/tab-store', () => ({
  useTabStore: { subscribe: () => () => {} },
}));

mock.module('@/lib/icons', () => {
  const stub = () => null;
  return {
    ArrowCounterClockwiseIcon: stub,
    ArrowSquareOutIcon: stub,
    ArrowsOutSimpleIcon: stub,
    CaretDownIcon: stub,
    CaretLeftIcon: stub,
    CaretRightIcon: stub,
    CaretUpIcon: stub,
    CheckIcon: stub,
    CopyIcon: stub,
    CpuIcon: stub,
    FileCodeIcon: stub,
    GlobeIcon: stub,
    LightningIcon: stub,
    ListIcon: stub,
    LockIcon: stub,
    LockOpenIcon: stub,
    MonitorIcon: stub,
    MonitorPlayIcon: stub,
    PlugIcon: stub,
    TerminalWindowIcon: stub,
    WarningCircleIcon: stub,
    WifiSlashIcon: stub,
  };
});

mock.module('@/components/kortix/sheet-parts', () => ({
  SheetScrollView: forwardRef((props: Record<string, unknown>, _ref) =>
    React.createElement('ScrollView', props, props.children as React.ReactNode),
  ),
}));

mock.module('@/components/kortix/sheet', () => ({
  KortixBottomSheetModal: forwardRef(
    (
      props: { children?: React.ReactNode; onDismiss?: () => void },
      ref: React.ForwardedRef<{ present: () => void; dismiss: () => void }>,
    ) => {
      useImperativeHandle(ref, () => ({
        present: () => {
          presentCalls += 1;
        },
        dismiss: () => {
          dismissCalls += 1;
          props.onDismiss?.();
        },
      }));
      return React.createElement('BottomSheetModal', props, props.children);
    },
  ),
  SheetTitleRow: ({ title, onClose }: { title: string; onClose?: () => void }) =>
    React.createElement(
      'View',
      { testID: 'sheet-title-row' },
      React.createElement('Text', { testID: 'computer-sheet-title' }, title),
      React.createElement('Pressable', { testID: 'computer-sheet-close', onPress: onClose }),
    ),
}));

const sdkActual = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdkActual,
  authenticatedRequest: async (url: string) => ({
    url,
    headers: { Authorization: 'Bearer test-jwt' },
  }),
}));

const { ComputerDock, ComputerDockShell, ComputerDockVisual } = await import('./ComputerDock');
const { ComputerSheet } = await import('./ComputerSheet');
const { useComputerSheetStore } = await import('@/stores/computer-sheet-store');
const { deriveComputerDockView, deriveComputerState } = await import('@/lib/session/computer-steps');

function makeBrowserTurn(): SessionLogTurn[] {
  const call: ToolCallBlock = {
    type: 'tool_call',
    id: 'step-browser-1',
    call_id: 'call_browser_1',
    name: 'bash',
    kind: 'shell',
    input: {
      command: 'DISPLAY=:1 AGENT_BROWSER_HEADED=true agent-browser open https://github.com/Simpleyyt/ai-manus',
    },
    status: 'complete',
    result: {
      content: [{ type: 'text', text: 'RAW_ACCESSIBILITY_TREE_DUMP_LINE_1' }],
      is_error: false,
    },
  };
  return [{ id: 'turn-1', live: true, blocks: [call] } as unknown as SessionLogTurn];
}

function makeMultiSurfaceTurns(): SessionLogTurn[] {
  const browserCall: ToolCallBlock = {
    type: 'tool_call',
    id: 'step-browser-1',
    call_id: 'call_browser_1',
    name: 'bash',
    kind: 'shell',
    input: { command: 'agent-browser open https://github.com/kortix-ai/CompanyOS' },
    status: 'complete',
    result: { content: [{ type: 'text', text: 'Title: CompanyOS' }], is_error: false },
  };
  const termCall: ToolCallBlock = {
    type: 'tool_call',
    id: 'step-term-2',
    call_id: 'call_term_2',
    name: 'bash',
    kind: 'shell',
    input: { command: 'bun test' },
    status: 'complete',
    result: { content: [{ type: 'text', text: '12 pass' }], is_error: false, exit_code: 0 },
  };
  return [{ id: 'turn-multi', live: false, blocks: [browserCall, termCall] } as unknown as SessionLogTurn];
}

function collectText(node: TestRenderer.ReactTestRendererJSON | TestRenderer.ReactTestRendererJSON[] | string | null): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  return (node.children ?? []).map((c) => collectText(c as TestRenderer.ReactTestRendererJSON)).join(' ');
}

describe('ComputerDock + ComputerSheet Manus floating card, live Lottie orb & controls', () => {
  beforeEach(() => {
    presentCalls = 0;
    dismissCalls = 0;
    probeStatus = 200;
    wakeCalls = 0;
    copiedStrings = [];
    useComputerSheetStore.setState({ openSessionId: null, initialTab: 'steps', originRect: null });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => ({
      ok: probeStatus >= 200 && probeStatus < 300,
      status: probeStatus,
      arrayBuffer: async () => new Uint8Array(256).buffer,
    })) as unknown as typeof fetch;
  });

  test('dock renders floating 64x44dp card + Manus Lottie orb at speed=2 during Working, opens Live view via card press preserving Take control', async () => {
    const turns = makeBrowserTurn();
    let renderer!: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(
            ComputerDockShell,
            { active: true },
            React.createElement(ComputerDock, {
              sessionId: 'sess-1',
              turns,
              isBusy: true,
              sandboxUrl: 'https://api.example.com/v1/p/ext-1/8000',
            }),
          ),
          React.createElement(ComputerSheet, {
            sessionId: 'sess-1',
            turns,
            isBusy: true,
            sandboxUrl: 'https://api.example.com/v1/p/ext-1/8000',
            agentName: 'mykortix',
          }),
        ),
      );
    });

    // 1. Floating 64x44dp miniature card + 54dp slot / 46dp band + official Manus Lottie at speed=2
    expect(presentCalls).toBe(0);
    expect(renderer.root.findByProps({ testID: 'computer-dock-label' }).props.children).toBe('Using Browser');
    expect(renderer.root.findByProps({ testID: 'computer-dock-detail' }).props.children).toBe('· github.com');
    const lottie = renderer.root.findByProps({ testID: 'manus-live-status-lottie' });
    expect(lottie.props.speed).toBe(2);
    expect(lottie.props.autoPlay).toBe(true);
    expect(lottie.props.loop).toBe(true);
    expect(lottie.props.renderMode).toBe('SOFTWARE');
    expect(lottie.props.source).toBeTruthy();

    const floatingCard = renderer.root.findByProps({ testID: 'computer-dock-window' });
    expect(floatingCard.props.style.width).toBe(64);
    expect(floatingCard.props.style.height).toBe(44);
    expect(floatingCard.props.style.top).toBe(4);
    expect(renderer.root.findByProps({ testID: 'session-computer-dock' }).props.style.height).toBe(54);
    expect(renderer.root.findByProps({ testID: 'computer-dock-band' }).props.style.height).toBe(46);

    // 2. Tap floating card itself -> opens ComputerSheet via existing openComputer flow
    await act(async () => {
      floatingCard.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(presentCalls).toBe(1);
    expect(renderer.root.findByProps({ testID: 'computer-sheet-title' }).props.children).toBe("My Kortix's computer");

    const webView = renderer.root.findByType('WebView' as unknown as React.ComponentType);
    expect(webView.props.thirdPartyCookiesEnabled).toBe(true);
    expect(webView.props.injectedJavaScriptBeforeContentLoaded).toContain("indexOf('sz,')");
    expect(webView.props.injectedJavaScriptBeforeContentLoaded).toContain('kortix-voxl-embed-style');

    // 3. Simulate voxl live paint -> flush bottom control bar appears; Take control toggles controlling strip
    act(() => {
      webView.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'voxl_live' }) } });
    });
    expect(renderer.root.findAllByProps({ testID: 'desktop-view-shield' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ testID: 'desktop-control-bar' })).toHaveLength(1);
    act(() => {
      renderer.root.findByProps({ testID: 'desktop-control-toggle' }).props.onPress();
    });
    expect(renderer.root.findAllByProps({ testID: 'desktop-controlling-strip' })).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain('You are controlling');
    expect(collectText(renderer.toJSON())).toContain('Return control');

    // 4. Simulate WebCodecs failure -> switches to honest "Live snapshot · View only" fallback
    await act(async () => {
      webView.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'voxl_fallback', reason: 'no_webcodecs' }) } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer.root.findAllByProps({ testID: 'desktop-state-snapshot' })).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain('Live snapshot · View only');

    // 5. Switch to Steps -> Browser header, collapsed Details, copy action works
    act(() => {
      renderer.root.findByProps({ testID: 'computer-sheet-mode-steps' }).props.onPress();
    });
    expect(renderer.root.findByProps({ testID: 'computer-step-header-title' }).props.children).toBe('Browser');
    expect(renderer.root.findAllByProps({ testID: 'computer-open-preview-btn' })).toHaveLength(0);
    expect(collectText(renderer.toJSON())).not.toContain('RAW_ACCESSIBILITY_TREE_DUMP_LINE_1');
    act(() => {
      renderer.root.findByProps({ testID: 'computer-details-toggle' }).props.onPress();
    });
    expect(collectText(renderer.toJSON())).toContain('RAW_ACCESSIBILITY_TREE_DUMP_LINE_1');

    await act(async () => {
      renderer.root.findByProps({ testID: 'computer-step-copy-button' }).props.onPress();
      await Promise.resolve();
    });
    expect(copiedStrings[0]).toBe('https://github.com/Simpleyyt/ai-manus');

    // 6. Close sheet -> unmounts cleanly
    act(() => {
      renderer.root.findByProps({ testID: 'computer-sheet-close' }).props.onPress();
    });
    expect(dismissCalls).toBe(1);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-sheet' })).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  test('supports multi-surface filters, step list quick jump, empty Open live view CTA, and 1-tap dock Wake', async () => {
    const multiTurns = makeMultiSurfaceTurns();
    useComputerSheetStore.setState({ openSessionId: 'sess-multi', initialTab: 'steps', originRect: null });

    let r!: TestRenderer.ReactTestRenderer;
    act(() => {
      r = TestRenderer.create(
        React.createElement(ComputerSheet, {
          sessionId: 'sess-multi',
          turns: multiTurns,
          isBusy: false,
          sandboxUrl: 'https://api.example.com/v1/p/ext-m/8000',
          agentName: 'mykortix',
        }),
      );
    });

    expect(r.root.findAllByProps({ testID: 'computer-surface-filters' })).toHaveLength(1);
    expect(r.root.findByProps({ testID: 'computer-step-header-title' }).props.children).toBe('Terminal');

    act(() => {
      r.root.findByProps({ testID: 'computer-filter-browser' }).props.onPress();
    });
    expect(r.root.findByProps({ testID: 'computer-step-header-title' }).props.children).toBe('Browser');

    act(() => {
      r.root.findByProps({ testID: 'computer-filter-all' }).props.onPress();
    });
    act(() => {
      r.root.findByProps({ testID: 'computer-step-list-toggle' }).props.onPress();
    });
    expect(r.root.findAllByProps({ testID: 'computer-step-list-view' }).length).toBeGreaterThanOrEqual(1);
    expect(r.root.findAllByProps({ testID: 'computer-step-list-item-0' })).toHaveLength(1);
    act(() => {
      r.root.findByProps({ testID: 'computer-step-list-item-0' }).props.onPress();
    });
    expect(r.root.findByProps({ testID: 'computer-step-header-title' }).props.children).toBe('Browser');
    act(() => r.unmount());

    useComputerSheetStore.setState({ openSessionId: 'sess-empty', initialTab: 'steps', originRect: null });
    let emptyR!: TestRenderer.ReactTestRenderer;
    act(() => {
      emptyR = TestRenderer.create(
        React.createElement(ComputerSheet, {
          sessionId: 'sess-empty',
          turns: [],
          isBusy: false,
          sandboxUrl: 'https://api.example.com/v1/p/ext-e/8000',
        }),
      );
    });
    expect(emptyR.root.findAllByProps({ testID: 'computer-empty-open-live' })).toHaveLength(1);
    expect(emptyR.root.findAllByProps({ testID: 'computer-sheet-caption' })).toHaveLength(0);
    act(() => emptyR.unmount());

    let dockR!: TestRenderer.ReactTestRenderer;
    act(() => {
      dockR = TestRenderer.create(
        React.createElement(ComputerDock, {
          sessionId: 'sess-stopped-dock',
          turns: [],
          isBusy: false,
          sandboxUrl: 'https://api.example.com/v1/p/ext-s/8000',
          sandboxStatus: 'stopped',
          projectId: 'proj-1',
          projectSessionId: 'psess-1',
        }),
      );
    });
    await act(async () => {
      dockR.root.findByProps({ testID: 'computer-dock-wake-button' }).props.onPress();
      await Promise.resolve();
    });
    expect(wakeCalls).toBe(1);
    act(() => dockR.unmount());
  });

  test('gates Manus Lottie strictly to Working across Ready -> Working -> Waiting -> Completed -> Error + RTL + 360dp narrow screen + previews', () => {
    const turns = makeBrowserTurn();
    const multiTurns = makeMultiSurfaceTurns();

    const cases = [
      {
        name: 'ready-empty',
        state: deriveComputerState({ turns: [], isBusy: false, sandboxUrl: 'https://api.example.com/v1/p/e/8000' }),
        expectLottie: false,
        expectedLabel: 'Ready',
        expectedPreviewId: 'computer-dock-preview-inactive-empty',
      },
      {
        name: 'working-terminal-preview',
        state: deriveComputerState({ turns: multiTurns, isBusy: true, sandboxUrl: 'https://api.example.com/v1/p/e/8000' }),
        expectLottie: true,
        expectedLabel: 'Using Terminal',
        expectedPreviewId: 'computer-dock-preview-terminal',
      },
      {
        name: 'working-live-screenshot',
        state: deriveComputerState({ turns, isBusy: true, sandboxUrl: 'https://api.example.com/v1/p/e/8000' }),
        liveThumb: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        expectLottie: true,
        expectedLabel: 'Using Browser',
        expectedPreviewId: 'computer-dock-window-screenshot',
      },
      {
        name: 'waiting-for-user',
        state: deriveComputerState({ turns, isBusy: true, isWaitingForUser: true, sandboxUrl: 'https://api.example.com/v1/p/e/8000' }),
        expectLottie: false,
        expectedLabel: 'Waiting for you',
        expectedPreviewId: 'computer-dock-preview-browser-text',
      },
      {
        name: 'completed-ready',
        state: deriveComputerState({ turns, isBusy: false, sandboxUrl: 'https://api.example.com/v1/p/e/8000' }),
        expectLottie: false,
        expectedLabel: 'Ready',
        expectedPreviewId: 'computer-dock-preview-browser-text',
      },
      {
        name: 'inactive-stopped',
        state: deriveComputerState({ turns: [], isBusy: false, sandboxUrl: 'https://api.example.com/v1/p/e/8000', sandboxStatus: 'stopped' }),
        expectLottie: false,
        expectedLabel: 'Computer is inactive',
        expectedPreviewId: 'computer-dock-preview-inactive-stopped',
      },
      {
        name: 'error-turn',
        state: deriveComputerState({
          turns: [],
          isBusy: false,
          turnError: { code: 'PROVIDER_ERROR', message: 'Failed' },
        }),
        expectLottie: false,
        expectedLabel: 'Error',
        expectedPreviewId: 'computer-dock-preview-inactive-error',
      },
    ];

    for (const c of cases) {
      const view = deriveComputerDockView(c.state, 'en', undefined, c.liveThumb ?? null);
      let r!: TestRenderer.ReactTestRenderer;
      act(() => {
        r = TestRenderer.create(
          React.createElement(ComputerDockVisual, { view, isRtl: false, isDark: false, trayWidth: 328 }),
        );
      });
      expect(r.root.findByProps({ testID: 'session-computer-dock' }).props.style.height).toBe(54);
      expect(r.root.findByProps({ testID: 'computer-dock-band' }).props.style.height).toBe(46);
      expect(r.root.findByProps({ testID: 'computer-dock-label' }).props.children).toBe(c.expectedLabel);
      expect(r.root.findAllByProps({ testID: 'manus-live-status-lottie' })).toHaveLength(c.expectLottie ? 1 : 0);
      expect(r.root.findAllByProps({ testID: c.expectedPreviewId })).toHaveLength(1);
      act(() => r.unmount());
    }

    // Reduced-motion Working freezes Lottie at progress=0.22 without autoPlay
    const workingView = deriveComputerDockView(
      deriveComputerState({ turns, isBusy: true, sandboxUrl: 'https://api.example.com/v1/p/e/8000' }),
      'en',
    );
    let rmR!: TestRenderer.ReactTestRenderer;
    act(() => {
      rmR = TestRenderer.create(
        React.createElement(ComputerDockVisual, { view: workingView, isRtl: false, isDark: false, reducedMotion: true, trayWidth: 328 }),
      );
    });
    const frozenLottie = rmR.root.findByProps({ testID: 'manus-live-status-lottie' });
    expect(frozenLottie.props.autoPlay).toBe(false);
    expect(frozenLottie.props.loop).toBe(false);
    expect(frozenLottie.props.progress).toBe(0.22);
    act(() => rmR.unmount());

    // Arabic RTL on narrow 360dp phone (328dp tray): floating card anchors to right edge
    const rtlView = deriveComputerDockView(
      deriveComputerState({ turns: [], isBusy: true, sandboxUrl: 'https://api.example.com/v1/p/e/8000' }),
      'ar',
    );
    let rtlR!: TestRenderer.ReactTestRenderer;
    act(() => {
      rtlR = TestRenderer.create(
        React.createElement(ComputerDockVisual, { view: rtlView, isRtl: true, isDark: false, trayWidth: 328 }),
      );
    });
    const rtlCard = rtlR.root.findByProps({ testID: 'computer-dock-window' });
    expect(rtlCard.props.style.right).toBe(28);
    expect(rtlCard.props.style.left).toBeUndefined();
    expect(rtlR.root.findByProps({ testID: 'computer-dock-band' }).props.style.flexDirection).toBe('row-reverse');
    expect(rtlR.root.findByProps({ testID: 'computer-dock-label' }).props.children).toBe('يعمل الآن');
    act(() => rtlR.unmount());
  });

  test('unreachable desktop shows clear Retry state instead of a black screen', async () => {
    probeStatus = 502;
    const turns = makeBrowserTurn();
    let renderer!: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ComputerDock, {
            sessionId: 'sess-2',
            turns,
            isBusy: true,
            sandboxUrl: 'https://api.example.com/v1/p/ext-2/8000',
          }),
          React.createElement(ComputerSheet, {
            sessionId: 'sess-2',
            turns,
            isBusy: true,
            sandboxUrl: 'https://api.example.com/v1/p/ext-2/8000',
          }),
        ),
      );
    });

    await act(async () => {
      renderer.root.findByProps({ testID: 'computer-dock-window' }).props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderer.root.findAllByProps({ testID: 'desktop-state-unreachable' })).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain('Desktop is not answering');

    act(() => {
      renderer.unmount();
    });
  });
});
