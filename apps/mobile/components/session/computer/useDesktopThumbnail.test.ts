import React from 'react';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import TestRenderer, { act } from 'react-test-renderer';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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

mock.module('@/api/config', () => ({
  API_URL: 'https://api.example.com/v1',
}));

mock.module('@/lib/utils/html-embed', () => ({
  isTrustedProxyUrl: (url: string) => url.startsWith('https://api.example.com/v1/p/'),
}));

mock.module('@kortix/sdk', () => ({
  authenticatedRequest: async (url: string) => ({
    url,
    headers: { Authorization: 'Bearer test-jwt' },
  }),
}));

import { detectValidImageMime } from './base64';
const { useDesktopThumbnail } = await import('./useDesktopThumbnail');

function makeBuffer(magic: number[], totalLen: number): ArrayBuffer {
  const arr = new Uint8Array(totalLen);
  for (let i = 0; i < magic.length; i++) arr[i] = magic[i];
  return arr.buffer;
}

describe('detectValidImageMime & useDesktopThumbnail stale-frame clearing', () => {
  beforeEach(() => {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => makeBuffer([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 512),
    })) as unknown as typeof fetch;
  });

  test('accepts valid PNG, JPEG, and WEBP payloads above minimum size', () => {
    expect(detectValidImageMime(makeBuffer([0x89, 0x50, 0x4e, 0x47], 512), 'image/png')).toBe('image/png');
    expect(detectValidImageMime(makeBuffer([0xff, 0xd8, 0xff, 0xe0], 512), 'image/jpeg')).toBe('image/jpeg');
    expect(
      detectValidImageMime(
        makeBuffer([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 512),
        'image/webp',
      ),
    ).toBe('image/webp');
  });

  test('rejects HTML error pages, empty/tiny payloads, and non-image buffers', () => {
    const html = new TextEncoder().encode('<!DOCTYPE html><html><body>502 Bad Gateway' + ' '.repeat(300) + '</body></html>').buffer;
    expect(detectValidImageMime(html, 'text/html')).toBeNull();
    expect(detectValidImageMime(html, 'image/png')).toBeNull();
    expect(detectValidImageMime(makeBuffer([0x89, 0x50, 0x4e, 0x47], 64), 'image/png')).toBeNull();
    expect(detectValidImageMime(makeBuffer([0x00, 0x00, 0x00, 0x00], 512), 'image/png')).toBeNull();
  });

  test('clears cached thumbnail immediately when polling stops (enabled=false) or turn changes (resetKey)', async () => {
    let latestUri: string | null = null;
    function Harness({
      url,
      enabled,
      resetKey,
    }: {
      url: string | null;
      enabled: boolean;
      resetKey: string | null;
    }) {
      latestUri = useDesktopThumbnail(url, enabled, resetKey);
      return React.createElement('View', { testID: 'thumb-harness' });
    }

    const url = 'https://api.example.com/v1/p/ext-1/6901/screenshot';
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(Harness, { url, enabled: true, resetKey: 'turn-1' }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestUri).toStartWith('data:image/png;base64,');

    // Polling disables on task completion -> MUST clear immediately to null
    act(() => {
      renderer.update(React.createElement(Harness, { url, enabled: false, resetKey: 'turn-1' }));
    });
    expect(latestUri).toBeNull();

    // New turn begins while fetch hasn't resolved -> MUST start as null (no Turn 1 bleed!)
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Promise(() => {})) as unknown as typeof fetch;
    act(() => {
      renderer.update(React.createElement(Harness, { url, enabled: true, resetKey: 'turn-2' }));
    });
    expect(latestUri).toBeNull();

    act(() => renderer.unmount());
  });
});
