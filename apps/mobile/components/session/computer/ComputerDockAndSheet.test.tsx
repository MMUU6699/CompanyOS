import React, { forwardRef, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import TestRenderer, { act } from 'react-test-renderer';
import type { SessionLogTurn, ToolCallBlock } from '@kortix/sdk';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let presentCalls = 0;
let dismissCalls = 0;
let probeStatus = 200;

mock.module('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Image: 'Image',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Platform: { OS: 'android', select: (obj: Record<string, unknown>) => obj.android ?? obj.default },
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

mock.module('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  Easing: { inOut: () => ({}), ease: {} },
  useSharedValue: (v: number) => ({ value: v }),
  useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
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
        'computer.idle': 'Computer ready',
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
  MOTION: { duration: { fast: 100, normal: 150 } },
  THEME: {
    light: {
      background: 'hsl(0 0% 100%)',
      foreground: 'hsl(0 0% 12.2%)',
      card: 'hsl(0 0% 95.7%)',
      border: 'hsl(0 0% 88.6%)',
      mutedForeground: 'hsl(0 0% 40%)',
    },
    dark: {
      background: 'hsl(0 0% 4.3%)',
      foreground: 'hsl(0 0% 100%)',
      card: 'hsl(0 0% 7.8%)',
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
    CaretDownIcon: stub,
    CaretLeftIcon: stub,
    CaretRightIcon: stub,
    CaretUpIcon: stub,
    CpuIcon: stub,
    FileCodeIcon: stub,
    GlobeIcon: stub,
    LockIcon: stub,
    LockOpenIcon: stub,
    MonitorIcon: stub,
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

const { ComputerDock, ComputerDockShell } = await import('./ComputerDock');
const { ComputerSheet } = await import('./ComputerSheet');
const { useComputerSheetStore } = await import('@/stores/computer-sheet-store');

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

function collectText(node: TestRenderer.ReactTestRendererJSON | TestRenderer.ReactTestRendererJSON[] | string | null): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  return (node.children ?? []).map((c) => collectText(c as TestRenderer.ReactTestRendererJSON)).join(' ');
}

describe('ComputerDock + ComputerSheet live desktop, fallback & steps modes', () => {
  beforeEach(() => {
    presentCalls = 0;
    dismissCalls = 0;
    probeStatus = 200;
    useComputerSheetStore.setState({ openSessionId: null, initialTab: 'steps' });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => ({
      ok: probeStatus >= 200 && probeStatus < 300,
      status: probeStatus,
      arrayBuffer: async () => new Uint8Array(256).buffer,
    })) as unknown as typeof fetch;
  });

  test('dock opens Live view with resize-blocking bridge, handles live control & WebCodecs snapshot fallback, switches to Steps, and closes', async () => {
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
            agentName: 'My Kortix',
          }),
        ),
      );
    });

    // 1. Before tap: sheet unmounted, dock shows humanized domain, never raw env vars.
    expect(presentCalls).toBe(0);
    expect(dismissCalls).toBe(0);
    expect(renderer.root.findByProps({ testID: 'computer-dock-label' }).props.children).toBe('Using Browser');
    expect(renderer.root.findByProps({ testID: 'computer-dock-detail' }).props.children).toBe('· github.com');

    // 2. Tap dock -> mounts sheet, probes /6901/ -> mounts WebView with resize-blocker bridge + thirdPartyCookiesEnabled.
    await act(async () => {
      renderer.root.findByProps({ testID: 'session-computer-dock-button' }).props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(presentCalls).toBe(1);
    const webView = renderer.root.findByType('WebView' as unknown as React.ComponentType);
    expect(webView.props.thirdPartyCookiesEnabled).toBe(true);
    expect(webView.props.injectedJavaScriptBeforeContentLoaded).toContain("indexOf('sz,')");

    // 3. Simulate voxl live paint -> shield appears; tap Take control -> "You are controlling" + "Return control".
    act(() => {
      webView.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'voxl_live' }) } });
    });
    expect(renderer.root.findAllByProps({ testID: 'desktop-view-shield' })).toHaveLength(1);
    act(() => {
      renderer.root.findByProps({ testID: 'desktop-control-toggle' }).props.onPress();
    });
    expect(collectText(renderer.toJSON())).toContain('You are controlling');
    expect(collectText(renderer.toJSON())).toContain('Return control');

    // 4. Simulate WebCodecs/decoder failure -> switches to honest "Live snapshot · View only" fallback (no black screen!).
    await act(async () => {
      webView.props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'voxl_fallback', reason: 'no_webcodecs' }) } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer.root.findAllByProps({ testID: 'desktop-state-snapshot' })).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain('Live snapshot · View only');

    // 5. Switch to Steps -> Browser header (not "bash"), collapsed Details, no Open preview for github.com.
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

    // 6. Close sheet -> unmounts cleanly.
    act(() => {
      renderer.root.findByProps({ testID: 'computer-sheet-close' }).props.onPress();
    });
    expect(dismissCalls).toBe(1);
    expect(renderer.root.findAllByProps({ testID: 'session-computer-sheet' })).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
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
      renderer.root.findByProps({ testID: 'session-computer-dock-button' }).props.onPress();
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
