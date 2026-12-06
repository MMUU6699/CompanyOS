/**
 * Regression test for the stuck-sent-text bug:
 * 1) ComputerDockShell must keep child fiber identity intact when `active`
 *    flips `false -> true -> false`, so SessionChatInput is NEVER unmounted
 *    and remounted on send or completion.
 * 2) useComposerDraft.clearNow() synchronously cancels pending debounced
 *    writes and wipes the persisted draft so sent text cannot re-hydrate.
 */
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React, { useEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);

(globalThis as Record<string, unknown>).__DEV__ = true;

let tree: ReactTestRenderer | undefined;

mock.module('expo', () => ({ requireOptionalNativeModule: () => null }));
mock.module('react-native', () => ({
  View: host('view'),
  Text: host('text'),
  Pressable: host('pressable'),
  Image: host('image'),
  NativeModules: {},
  StyleSheet: { create: (s: unknown) => s, flatten: (s: unknown) => s, absoluteFill: {} },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: 'android', select: (o: Record<string, unknown>) => o.android ?? o.default },
  I18nManager: { isRTL: false },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
}));
mock.module('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  },
}));
mock.module('expo-router', () => ({
  DarkTheme: { colors: {} },
  DefaultTheme: { colors: {} },
  usePathname: () => '/',
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
}));
mock.module('expo-router/react-navigation', () => ({
  DarkTheme: { colors: {} },
  DefaultTheme: { colors: {} },
}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: { out: (f: unknown) => f, quad: (f: unknown) => f, inOut: (f: unknown) => f, cubic: (f: unknown) => f },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  useReducedMotion: () => false,
  useSharedValue: (v: unknown) => ({ value: v }),
  useAnimatedStyle: () => ({}),
  withTiming: (v: unknown) => v,
  withRepeat: (v: unknown) => v,
  withSequence: (v: unknown) => v,
  cancelAnimation: () => {},
}));
mock.module('lottie-react-native', () => ({ default: host('lottie') }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('loader') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/ui/icon', () => ({ Icon: host('icon') }));
mock.module('@/contexts', () => ({ useLanguage: () => ({ currentLanguage: 'en' }) }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: () => {}, light: () => {} } }));
mock.module('@/lib/icons', () => ({
  FileCodeIcon: host('icon-file'),
  GlobeIcon: host('icon-globe'),
  LightningIcon: host('icon-lightning'),
  MonitorIcon: host('icon-monitor'),
  PlugIcon: host('icon-plug'),
  WarningCircleIcon: host('icon-warning'),
  WifiSlashIcon: host('icon-wifi-slash'),
}));
mock.module('@/lib/network/use-online-status', () => ({ useOnlineStatus: () => true }));
mock.module('@/lib/projects/projects-client', () => ({ startProjectSession: async () => ({}) }));
mock.module('@/stores/computer-sheet-store', () => ({
  useComputerSheetStore: () => ({ open: () => {}, isOpen: false }),
}));
mock.module('@/hooks/useSandboxReachability', () => ({
  useSandboxReachability: () => ({ status: 'reachable', isOffline: false, isWaking: false }),
}));
mock.module('./ManusLiveStatusOrb', () => ({
  ManusLiveStatusOrb: host('orb'),
}));
mock.module('./useDesktopThumbnail', () => ({
  useDesktopThumbnail: () => ({ uri: null, loading: false }),
}));

let ComputerDockShell: typeof import('./ComputerDock').ComputerDockShell;
let clearComposerDraft: typeof import('@/stores/composer-draft-store').clearComposerDraft;
let readComposerDraft: typeof import('@/stores/composer-draft-store').readComposerDraft;
let scheduleComposerDraftWrite: typeof import('@/stores/composer-draft-store').scheduleComposerDraftWrite;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ ComputerDockShell } = await import('./ComputerDock'));
  ({ clearComposerDraft, readComposerDraft, scheduleComposerDraftWrite } = await import(
    '@/stores/composer-draft-store'
  ));
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

describe('ComputerDockShell fiber stability & draft clear', () => {
  test('toggling active false -> true -> false never unmounts or remounts child composer', () => {
    let mounts = 0;
    let unmounts = 0;

    function ChildComposer() {
      useEffect(() => {
        mounts += 1;
        return () => {
          unmounts += 1;
        };
      }, []);
      return React.createElement('composer-child');
    }

    const renderWith = (active: boolean) =>
      React.createElement(
        ComputerDockShell,
        { active },
        active ? React.createElement('dock-banner', { key: 'dock' }) : null,
        React.createElement('composer-wrapper', { key: 'composer' }, React.createElement(ChildComposer)),
      );

    act(() => {
      tree = create(renderWith(false));
    });
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);

    // Send starts a turn -> dock turns active
    act(() => {
      tree!.update(renderWith(true));
    });
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);

    // Turn finishes -> dock disappears cleanly without remounting composer
    act(() => {
      tree!.update(renderWith(false));
    });
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
  });

  test('clearComposerDraft synchronously cancels pending write and clears stored draft', async () => {
    const key = 'session:test-clear-sync';
    clearComposerDraft(key);
    scheduleComposerDraftWrite(key, 'sent message text');
    // Immediately clear on submit before 400 ms debounce fires
    clearComposerDraft(key);
    expect(readComposerDraft(key)).toBe('');

    // Wait past debounce window to ensure no delayed write resurrects sent text
    await new Promise((r) => setTimeout(r, 460));
    expect(readComposerDraft(key)).toBe('');
  });
});
