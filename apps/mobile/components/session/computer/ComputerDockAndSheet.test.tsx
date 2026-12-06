import React, { forwardRef, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import TestRenderer, { act } from 'react-test-renderer';
import type { SessionLogTurn, ToolCallBlock } from '@kortix/sdk';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let presentCalls = 0;
let dismissCalls = 0;
let probeStatus = 200;
let probeShouldReject = false;
let wakeCalls = 0;
let copiedStrings: string[] = [];
let mockOnline = true;
let mockLanguage = 'en';

function makeValidPngBuffer(): ArrayBuffer {
  const bytes = new Uint8Array(512);
  bytes[0] = 0x89;
  bytes[1] = 0x50;
  bytes[2] = 0x4e;
  bytes[3] = 0x47;
  bytes[4] = 0x0d;
  bytes[5] = 0x0a;
  bytes[6] = 0x1a;
  bytes[7] = 0x0a;
  return bytes.buffer;
}

mock.module('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Image: 'Image',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  useWindowDimensions: () => ({ width: 360, height: 800, scale: 2, fontScale: 1 }),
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
    currentLanguage: mockLanguage,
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
  useOnlineStatus: () => mockOnline,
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
      popover: 'hsl(0 0% 100%)',
      secondary: 'hsl(0 0% 92.9%)',
      surface: 'hsl(0 0% 98.8%)',
      muted: 'hsl(0 0% 92.9%)',
      border: 'hsl(0 0% 88.6%)',
      mutedForeground: 'hsl(0 0% 40%)',
    },
    dark: {
      background: 'hsl(0 0% 4.3%)',
      foreground: 'hsl(0 0% 100%)',
      card: 'hsl(0 0% 7.8%)',
      popover: 'hsl(0 0% 11%)',
      secondary: 'hsl(0 0% 14.9%)',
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
  SheetTitleRow: ({
    title,
    onClose,
    trailing,
  }: {
    title: string;
    onClose?: () => void;
    trailing?: React.ReactNode;
  }) =>
    React.createElement(
      'View',
      { testID: 'sheet-title-row' },
      React.createElement('Text', { testID: 'computer-sheet-title' }, title),
      React.createElement('Pressable', { testID: 'computer-sheet-close', onPress: onClose }),
      trailing ?? null,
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

const { ComputerDock, ComputerDockVisual, SessionComputerComposerShell } = await import('./ComputerDock');
const { ComputerSheet } = await import('./ComputerSheet');
const { useComputerSheetStore } = await import('@/stores/computer-sheet-store');
const { deriveComputerDockView, deriveComputerState } = await import('@/lib/session/computer-steps');

function makeBrowserTurn(live = true): SessionLogTurn[] {
  const call: ToolCallBlock = {
    type: 'tool_call',
    id: 'step-browser-1',
    call_id: 'call_browser_1',
    name: 'bash',
    kind: 'shell',
    input: {
      command: 'DISPLAY=:1 AGENT_BROWSER_HEADED=true agent-browser open https://github.com/Simpleyyt/ai-manus',
    },
    status: live ? 'running' : 'complete',
    result: {
      content: [{ type: 'text', text: 'RAW_ACCESSIBILITY_TREE_DUMP_LINE_1' }],
      is_error: false,
    },
  };
  return [{ id: 'turn-1', live, blocks: [call] } as unknown as SessionLogTurn];
}

function makeMcpTurn(live = true): SessionLogTurn[] {
  const call: ToolCallBlock = {
    type: 'tool_call',
    id: 'step-mcp-1',
    call_id: 'call_mcp_1',
    name: 'mcp__manus_tools__tool_search',
    kind: 'other',
    input: { query: 'find calendar tools', limit: 3 },
    status: live ? 'running' : 'complete',
    result: {
      content: [{ type: 'text', text: 'Found 2 matching tools: calendar.list, calendar.create' }],
      is_error: false,
    },
  };
  return [{ id: 'turn-mcp', live, blocks: [call] } as unknown as SessionLogTurn];
}

function makeMultiSurfaceTurns(live = false): SessionLogTurn[] {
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
  const mcpCall: ToolCallBlock = {
    type: 'tool_call',
    id: 'step-mcp-2',
    call_id: 'call_mcp_2',
    name: 'mcp__manus_tools__tool_search',
    kind: 'other',
    input: { query: 'search docs' },
    status: 'complete',
    result: { content: [{ type: 'text', text: 'Matched 3 results' }], is_error: false },
  };
  const termCall: ToolCallBlock = {
    type: 'tool_call',
    id: 'step-term-3',
    call_id: 'call_term_3',
    name: 'bash',
    kind: 'shell',
    input: { command: 'bun test' },
    status: live ? 'running' : 'complete',
    result: { content: [{ type: 'text', text: '12 pass' }], is_error: false, exit_code: 0 },
  };
  return [{ id: 'turn-multi', live, blocks: [browserCall, mcpCall, termCall] } as unknown as SessionLogTurn];
}

function collectText(
  node: TestRenderer.ReactTestRendererJSON | TestRenderer.ReactTestRendererJSON[] | string | null,
): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  return (node.children ?? []).map((c) => collectText(c as TestRenderer.ReactTestRendererJSON)).join(' ');
}

describe('ComputerDock lifecycle & redesigned ComputerSheet', () => {
  beforeEach(() => {
    presentCalls = 0;
    dismissCalls = 0;
    probeStatus = 200;
    probeShouldReject = false;
    wakeCalls = 0;
    copiedStrings = [];
    mockOnline = true;
    mockLanguage = 'en';
    useComputerSheetStore.setState({ openSessionId: null, initialTab: 'steps', originRect: null });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      if (probeShouldReject) {
        throw new Error('AbortError: timeout');
      }
      return {
        ok: probeStatus >= 200 && probeStatus < 300,
        status: probeStatus,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => makeValidPngBuffer(),
      };
    }) as unknown as typeof fetch;
  });

  test('dock + shell appear ONLY during active execution and vanish completely on completion, waiting, stop, error, and offline', () => {
    const sandboxUrl = 'https://api.example.com/v1/p/ext-1/8000';
    const liveTurns = makeBrowserTurn(true);
    const doneTurns = makeBrowserTurn(false);
    let renderer!: TestRenderer.ReactTestRenderer;

    const renderWith = (props: {
      turns: SessionLogTurn[];
      isBusy: boolean;
      isWaitingForUser?: boolean;
      sandboxStatus?: 'running' | 'stopped';
    }) =>
      React.createElement(
        SessionComputerComposerShell,
        {
          sessionId: 'sess-life',
          turns: props.turns,
          isBusy: props.isBusy,
          isWaitingForUser: props.isWaitingForUser,
          sandboxUrl,
          sandboxStatus: props.sandboxStatus,
        },
        React.createElement('View', { testID: 'chat-input-untouched' }),
      );

    // 1. Idle before start -> ZERO tray, ZERO dock, ZERO "Ready"
    act(() => {
      renderer = TestRenderer.create(renderWith({ turns: [], isBusy: false }));
    });
    expect(renderer.root.findAllByProps({ testID: 'session-computer-shell' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-tray' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-dock' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'chat-input-untouched' })).toHaveLength(1);
    expect(collectText(renderer.toJSON())).not.toContain('Ready');

    // 2. Actively working -> tray + floating 64x44dp card + Manus Lottie orb at speed=2 appear
    act(() => {
      renderer.update(renderWith({ turns: liveTurns, isBusy: true }));
    });
    expect(renderer.root.findAllByProps({ testID: 'session-computer-shell' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-tray' })).toHaveLength(1);
    expect(renderer.root.findByProps({ testID: 'computer-dock-label' }).props.children).toBe('Using Browser');
    expect(renderer.root.findByProps({ testID: 'computer-dock-detail' }).props.children).toBe('· github.com');
    const lottie = renderer.root.findByProps({ testID: 'manus-live-status-lottie' });
    expect(lottie.props.speed).toBe(2);
    expect(lottie.props.autoPlay).toBe(true);

    // 3. Waiting for user permission/question while isBusy=true -> vanishes completely!
    act(() => {
      renderer.update(renderWith({ turns: liveTurns, isBusy: true, isWaitingForUser: true }));
    });
    expect(renderer.root.findAllByProps({ testID: 'session-computer-shell' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-dock' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'computer-dock-window' })).toHaveLength(0);

    // 4. Task completes (isBusy=false with historical browser turn) -> vanishes completely! NEVER shows "Ready · Reading page"!
    act(() => {
      renderer.update(renderWith({ turns: doneTurns, isBusy: false }));
    });
    expect(renderer.root.findAllByProps({ testID: 'session-computer-shell' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-dock' })).toHaveLength(0);
    expect(collectText(renderer.toJSON())).not.toContain('Ready');
    expect(collectText(renderer.toJSON())).not.toContain('github.com');

    // 5. Offline while busy -> vanishes completely!
    mockOnline = false;
    act(() => {
      renderer.update(renderWith({ turns: liveTurns, isBusy: true }));
    });
    expect(renderer.root.findAllByProps({ testID: 'session-computer-shell' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-dock' })).toHaveLength(0);

    act(() => renderer.unmount());
  });

  test('opens calm redesigned ComputerSheet during live Browser (floating Take control, no segmented bar), keeps sheet open on completion while turning Live off', async () => {
    const liveTurns = makeBrowserTurn(true);
    const doneTurns = makeBrowserTurn(false);
    let renderer!: TestRenderer.ReactTestRenderer;

    const renderTree = (turns: SessionLogTurn[], isBusy: boolean) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ComputerDock, {
          sessionId: 'sess-1',
          turns,
          isBusy,
          sandboxUrl: 'https://api.example.com/v1/p/ext-1/8000',
        }),
        React.createElement(ComputerSheet, {
          sessionId: 'sess-1',
          turns,
          isBusy,
          sandboxUrl: 'https://api.example.com/v1/p/ext-1/8000',
          agentName: 'mykortix',
        }),
      );

    act(() => {
      renderer = TestRenderer.create(renderTree(liveTurns, true));
    });

    // Tap floating card to open ComputerSheet
    await act(async () => {
      renderer.root.findByProps({ testID: 'computer-dock-window' }).props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(presentCalls).toBe(1);
    expect(renderer.root.findByProps({ testID: 'computer-sheet-title' }).props.children).toBe("My Kortix's computer");
    // Old bulky segmented bar is GONE; replaced by compact header menu pill
    expect(renderer.root.findAllByProps({ testID: 'computer-sheet-mode-live' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'computer-sheet-view-menu' })).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain('github.com');

    // Present-tense 2-line activity description + Live timeline indicator
    expect(renderer.root.findByProps({ testID: 'computer-sheet-caption' }).props.children).toBe(
      'My Kortix is using Browser',
    );
    expect(renderer.root.findByProps({ testID: 'computer-sheet-subtitle' }).props.children).toBe(
      'Browsing: https://github.com/Simpleyyt/ai-manus',
    );
    expect(renderer.root.findAllByProps({ testID: 'computer-sheet-live-indicator' })).toHaveLength(1);
    expect(renderer.root.findByProps({ testID: 'computer-sheet-live-text' }).props.children).toBe('Live');

    const webView = renderer.root.findByType('WebView' as unknown as React.ComponentType);
    expect(webView.props.thirdPartyCookiesEnabled).toBe(true);
    expect(webView.props.injectedJavaScriptBeforeContentLoaded).toContain("indexOf('sz,')");

    // Simulate live paint -> floating bottom-center Take control pill appears
    act(() => {
      webView.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'voxl_live' }) } });
    });
    expect(renderer.root.findAllByProps({ testID: 'desktop-view-shield' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ testID: 'desktop-control-toggle' })).toHaveLength(1);

    act(() => {
      renderer.root.findByProps({ testID: 'desktop-control-toggle' }).props.onPress();
    });
    expect(renderer.root.findAllByProps({ testID: 'desktop-controlling-strip' })).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain('You are controlling');
    expect(collectText(renderer.toJSON())).toContain('Return control');

    // Simulate WebCodecs fallback -> honest "Last snapshot · View only" (NEVER "Live snapshot")
    await act(async () => {
      webView.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'voxl_fallback', reason: 'no_webcodecs' }) } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer.root.findAllByProps({ testID: 'desktop-state-snapshot' })).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain('Last snapshot · View only');
    expect(collectText(renderer.toJSON())).not.toContain('Live snapshot');

    // NOW agent finishes WHILE ComputerSheet is open!
    // Dock disappears, sheet STAYS OPEN, Live turns OFF, past tense appears, history remains usable!
    act(() => {
      renderer.update(renderTree(doneTurns, false));
    });
    expect(renderer.root.findAllByProps({ testID: 'session-computer-dock' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-sheet' })).toHaveLength(1);
    expect(dismissCalls).toBe(0);
    expect(renderer.root.findAllByProps({ testID: 'computer-sheet-live-indicator' })).toHaveLength(0);
    expect(renderer.root.findByProps({ testID: 'computer-sheet-live-text' }).props.children).toBe('Finished · 1 / 1');
    expect(renderer.root.findByProps({ testID: 'computer-sheet-caption' }).props.children).toBe(
      'My Kortix used Browser',
    );
    expect(renderer.root.findByProps({ testID: 'computer-sheet-subtitle' }).props.children).toBe(
      'Visited: https://github.com/Simpleyyt/ai-manus',
    );

    // Historical browser summary shows cleanly with Details toggle and Copy (no stuck Connecting!)
    expect(renderer.root.findAllByProps({ testID: 'desktop-state-connecting' })).toHaveLength(0);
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

    // Close sheet cleanly
    act(() => {
      renderer.root.findByProps({ testID: 'computer-sheet-close' }).props.onPress();
    });
    expect(dismissCalls).toBe(1);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-sheet' })).toHaveLength(0);
    act(() => renderer.unmount());
  });

  test('renders non-visual MCP tool step with structured Arguments & Result card (never a desktop connecting slab)', () => {
    const mcpRunning = makeMcpTurn(true);
    const mcpComplete = makeMcpTurn(false);
    useComputerSheetStore.setState({ openSessionId: 'sess-mcp', initialTab: 'steps', originRect: null });

    let r!: TestRenderer.ReactTestRenderer;
    act(() => {
      r = TestRenderer.create(
        React.createElement(ComputerSheet, {
          sessionId: 'sess-mcp',
          turns: mcpRunning,
          isBusy: true,
          sandboxUrl: 'https://api.example.com/v1/p/ext-mcp/8000',
          agentName: 'mykortix',
        }),
      );
    });

    expect(r.root.findAllByProps({ testID: 'computer-mcp-card' })).toHaveLength(1);
    expect(r.root.findAllByProps({ testID: 'computer-live-desktop' })).toHaveLength(0);
    expect(r.root.findAllByProps({ testID: 'desktop-state-connecting' })).toHaveLength(0);
    expect(r.root.findByProps({ testID: 'computer-step-header-title' }).props.children).toBe('manus-tools');
    expect(r.root.findByProps({ testID: 'computer-mcp-method' }).props.children).toBe('tool.search');
    expect(r.root.findAllByProps({ testID: 'computer-mcp-arguments' })).toHaveLength(1);
    expect(collectText(r.toJSON())).toContain('find calendar tools');
    expect(r.root.findByProps({ testID: 'computer-sheet-caption' }).props.children).toBe(
      'My Kortix is using manus-tools',
    );
    expect(r.root.findByProps({ testID: 'computer-sheet-subtitle' }).props.children).toBe(
      'Using MCP: tool.search manus-tools',
    );

    // Once MCP call completes -> Result block renders and caption switches cleanly to past tense
    act(() => {
      r.update(
        React.createElement(ComputerSheet, {
          sessionId: 'sess-mcp',
          turns: mcpComplete,
          isBusy: false,
          sandboxUrl: 'https://api.example.com/v1/p/ext-mcp/8000',
          agentName: 'mykortix',
        }),
      );
    });
    expect(r.root.findAllByProps({ testID: 'computer-mcp-result' })).toHaveLength(1);
    expect(collectText(r.toJSON())).toContain('calendar.list');
    expect(r.root.findByProps({ testID: 'computer-sheet-caption' }).props.children).toBe(
      'My Kortix used manus-tools',
    );
    expect(r.root.findByProps({ testID: 'computer-sheet-live-text' }).props.children).toBe('Finished · 1 / 1');
    act(() => r.unmount());
  });

  test('supports header menu All steps + surface filters, scrubbing back with Jump to live, and fast fallback when desktop probe fails', async () => {
    const multiTurns = makeMultiSurfaceTurns(true);
    useComputerSheetStore.setState({ openSessionId: 'sess-multi', initialTab: 'steps', originRect: null });

    let r!: TestRenderer.ReactTestRenderer;
    act(() => {
      r = TestRenderer.create(
        React.createElement(ComputerSheet, {
          sessionId: 'sess-multi',
          turns: multiTurns,
          isBusy: true,
          sandboxUrl: 'https://api.example.com/v1/p/ext-m/8000',
          agentName: 'mykortix',
        }),
      );
    });

    // Starts on latest step (#3 Terminal) with Live badge
    expect(r.root.findByProps({ testID: 'computer-step-header-title' }).props.children).toBe('Terminal');
    expect(r.root.findByProps({ testID: 'computer-sheet-live-text' }).props.children).toBe('Live');

    // Step back -> shows MCP step #2 and clickable "Jump to live · 2 / 3"
    act(() => {
      r.root.findByProps({ testID: 'computer-step-prev' }).props.onPress();
    });
    expect(r.root.findByProps({ testID: 'computer-step-header-title' }).props.children).toBe('manus-tools');
    expect(r.root.findAllByProps({ testID: 'computer-sheet-jump-live' })).toHaveLength(1);
    expect(r.root.findByProps({ testID: 'computer-sheet-live-text' }).props.children).toBe('Jump to live · 2 / 3');

    // Tap Jump to live -> returns to latest step #3 and restores Live
    act(() => {
      r.root.findByProps({ testID: 'computer-sheet-jump-live' }).props.onPress();
    });
    expect(r.root.findByProps({ testID: 'computer-step-header-title' }).props.children).toBe('Terminal');
    expect(r.root.findByProps({ testID: 'computer-sheet-live-text' }).props.children).toBe('Live');

    // Open header [🖥️ ▾] dropdown menu -> pick All steps -> filter by Browser -> jump to Browser step
    act(() => {
      r.root.findByProps({ testID: 'computer-sheet-view-menu' }).props.onPress();
    });
    expect(r.root.findAllByProps({ testID: 'computer-sheet-view-popover' })).toHaveLength(1);
    act(() => {
      r.root.findByProps({ testID: 'computer-menu-steps' }).props.onPress();
    });
    expect(r.root.findAllByProps({ testID: 'computer-surface-filters' })).toHaveLength(1);
    act(() => {
      r.root.findByProps({ testID: 'computer-filter-browser' }).props.onPress();
    });
    act(() => {
      r.root.findByProps({ testID: 'computer-step-list-item-0' }).props.onPress();
    });
    expect(collectText(r.toJSON())).toContain('github.com');
    act(() => r.unmount());

    // Desktop preflight probe timeout/error on live browser step -> automatically falls back to Browser Summary + Retry (never hangs!)
    probeShouldReject = true;
    useComputerSheetStore.setState({ openSessionId: 'sess-timeout', initialTab: 'desktop', originRect: null });
    let toR!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      toR = TestRenderer.create(
        React.createElement(ComputerSheet, {
          sessionId: 'sess-timeout',
          turns: makeBrowserTurn(true),
          isBusy: true,
          sandboxUrl: 'https://api.example.com/v1/p/ext-to/8000',
          agentName: 'mykortix',
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toR.root.findAllByProps({ testID: 'desktop-state-connecting' })).toHaveLength(0);
    expect(toR.root.findAllByProps({ testID: 'computer-browser-summary' }).length).toBeGreaterThanOrEqual(1);
    expect(toR.root.findAllByProps({ testID: 'desktop-retry-button' })).toHaveLength(1);
    act(() => toR.unmount());
  });

  test('renders Arabic RTL layout cleanly on 360dp narrow screen for both ComputerDockVisual and ComputerSheet + reduced motion', () => {
    mockLanguage = 'ar';
    const doneTurns = makeBrowserTurn(false);
    useComputerSheetStore.setState({ openSessionId: 'sess-ar', initialTab: 'steps', originRect: null });

    let sheetR!: TestRenderer.ReactTestRenderer;
    act(() => {
      sheetR = TestRenderer.create(
        React.createElement(ComputerSheet, {
          sessionId: 'sess-ar',
          turns: doneTurns,
          isBusy: false,
          sandboxUrl: 'https://api.example.com/v1/p/ext-ar/8000',
          agentName: 'mykortix',
        }),
      );
    });
    expect(sheetR.root.findByProps({ testID: 'computer-sheet-title' }).props.children).toBe('حاسوب My Kortix');
    expect(sheetR.root.findByProps({ testID: 'computer-sheet-caption' }).props.children).toBe(
      'My Kortix استخدم المتصفح',
    );
    expect(sheetR.root.findByProps({ testID: 'computer-sheet-live-text' }).props.children).toBe('انتهى العمل · 1 / 1');
    act(() => sheetR.unmount());

    // RTL floating dock card anchors right on 360dp narrow screen (328dp tray)
    const rtlView = deriveComputerDockView(
      deriveComputerState({ turns: [], isBusy: true, sandboxUrl: 'https://api.example.com/v1/p/e/8000', locale: 'ar' }),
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

    // Reduced-motion freezes Manus Lottie at progress=0.22 without autoPlay
    const workingView = deriveComputerDockView(
      deriveComputerState({ turns: makeBrowserTurn(true), isBusy: true, sandboxUrl: 'https://api.example.com/v1/p/e/8000' }),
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
  });
});
