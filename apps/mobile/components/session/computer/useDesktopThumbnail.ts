/**
 * Low-rate (<= 0.5 fps) live desktop thumbnail fetcher for `ComputerDock`.
 *
 * Fetches `GET /v1/p/:externalId/6901/screenshot` with Bearer auth (gated
 * strictly by `isTrustedProxyUrl`) ONLY while:
 *   1) the agent is actively using Browser or Desktop GUI in the CURRENT turn,
 *   2) the app is in the foreground (`AppState === 'active'`), and
 *   3) the full `ComputerSheet` is NOT open.
 *
 * Clears the cached thumbnail IMMEDIATELY when polling stops (`enabled === false`)
 * or when switching turns/sandboxes (`resetKey` / `screenshotUrl`), so a finished
 * turn's screenshot can NEVER linger into idle or leak into a new run.
 */

import { useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { authenticatedRequest } from '@kortix/sdk';

import { API_URL } from '@/api/config';
import { isTrustedProxyUrl } from '@/lib/utils/html-embed';

import { arrayBufferToBase64, detectValidImageMime } from './base64';

export { detectValidImageMime };

const THUMBNAIL_POLL_MS = 2_000; // 0.5 fps (strictly <= 1 fps)
const THUMBNAIL_FETCH_TIMEOUT_MS = 3_500;

export function useDesktopThumbnail(
  screenshotUrl: string | null,
  enabled: boolean,
  resetKey?: string | null,
): string | null {
  const [uri, setUri] = useState<string | null>(null);
  const lastScopeRef = useRef<string>('');
  const [foreground, setForeground] = useState<boolean>(
    () => AppState.currentState === 'active',
  );

  // Immediately clear stale frames whenever polling disables or the turn/sandbox changes.
  useEffect(() => {
    const scope = `${screenshotUrl ?? ''}::${resetKey ?? ''}`;
    if (!enabled || lastScopeRef.current !== scope) {
      lastScopeRef.current = scope;
      setUri(null);
    }
  }, [enabled, screenshotUrl, resetKey]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      setForeground(next === 'active');
    });
    return () => sub.remove();
  }, []);

  const trusted = Boolean(screenshotUrl && isTrustedProxyUrl(screenshotUrl, API_URL));
  const active = Boolean(enabled && foreground && trusted && screenshotUrl);

  useEffect(() => {
    if (!active || !screenshotUrl) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;

    const capture = async () => {
      controller = new AbortController();
      const timeoutId = setTimeout(() => controller?.abort(), THUMBNAIL_FETCH_TIMEOUT_MS);
      try {
        const { headers } = await authenticatedRequest(screenshotUrl);
        if (!alive) return;
        const res = await fetch(screenshotUrl, {
          headers,
          signal: controller.signal,
        });
        if (!alive) return;
        if (res.ok) {
          const buf = await res.arrayBuffer();
          const mime = detectValidImageMime(buf, res.headers?.get?.('content-type'));
          if (alive && mime) {
            setUri(`data:${mime};base64,${arrayBufferToBase64(buf)}`);
          }
        }
      } catch {
        // Silent retry on next tick; card falls back to honest non-image preview.
      } finally {
        clearTimeout(timeoutId);
      }
      if (alive) {
        timer = setTimeout(() => void capture(), THUMBNAIL_POLL_MS);
      }
    };

    void capture();

    return () => {
      alive = false;
      controller?.abort();
      if (timer) clearTimeout(timer);
    };
  }, [active, screenshotUrl, resetKey]);

  return active ? uri : null;
}
