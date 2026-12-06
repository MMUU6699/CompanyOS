/**
 * ManusLiveStatusOrb — Live status indicator for `ComputerDock`.
 *
 * - During real `Working` (`active === true`), renders the verbatim MIT-licensed
 *   Lottie animation from `Simpleyyt/ai-manus` (`live-status-loading.json`,
 *   3 morphing vector shape layers with animated radial blue/indigo/cyan
 *   gradients and Gaussian-blurred glow strokes) via `lottie-react-native` at
 *   `speed={2}` — matching `LiveStatusCanvas.vue`.
 * - On Android, uses `renderMode="SOFTWARE"` on this tiny 20x20dp view so
 *   `lottie-android` 6.7.1's `BlurMaskFilter` (ADBE Gaussian Blur 2, `ty: 29`)
 *   renders identically across all GPUs without hardware clipping.
 * - Under `reducedMotion` while `active`, freezes the authentic Lottie asset at
 *   a representative frame (`progress={0.22}`) with zero playback.
 * - In every non-working state (`ready`, `waiting`, `waking`, `dormant`,
 *   `alert`), unmounts `LottieView` completely and renders a calm, static
 *   status indicator (never showing the blue spinning working orb when idle,
 *   waiting for the user, stopped, offline, or errored).
 */

import React, { memo } from 'react';
import { Platform, View } from 'react-native';
import LottieView from 'lottie-react-native';

import type { ComputerDockDotColor, ComputerPulseMode } from '@/lib/session/computer-steps';
import { THEME, withAlpha } from '@/lib/utils/theme';

export const MANUS_LIVE_STATUS_SOURCE = require('@/components/animations/manus-live-status.json');
export const MANUS_LIVE_STATUS_SPEED = 2;

export interface ManusLiveStatusOrbProps {
  color: ComputerDockDotColor;
  mode: ComputerPulseMode;
  isDark: boolean;
  reducedMotion?: boolean;
  /**
   * Square stage size in dp (default 20dp: the Lottie vector body spans 72.6%
   * of its 100x100 canvas -> ~14.5dp core + soft blue glow halo, optically
   * matching `LiveStatusCanvas.vue` size=16 beside 15sp `Working` text).
   */
  size?: number;
  testID?: string;
}

export function resolveStatusOrbColor(color: ComputerDockDotColor, isDark: boolean): string {
  switch (color) {
    case 'blue':
      return THEME.accent.blue;
    case 'green':
      return THEME.accent.green;
    case 'amber':
      return THEME.accent.orange;
    case 'red':
      return THEME.accent.red;
    case 'grey':
    default:
      return isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground;
  }
}

export const ManusLiveStatusOrb = memo(function ManusLiveStatusOrb({
  color,
  mode,
  isDark,
  reducedMotion = false,
  size = 20,
  testID,
}: ManusLiveStatusOrbProps) {
  const isWorkingLottie = mode === 'heartbeat' && color === 'blue';

  if (isWorkingLottie) {
    return (
      <View
        testID={testID ?? 'computer-dock-orb-working'}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{
          width: size,
          height: size,
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'visible',
        }}
      >
        <LottieView
          testID="manus-live-status-lottie"
          source={MANUS_LIVE_STATUS_SOURCE}
          style={{ width: size, height: size }}
          autoPlay={!reducedMotion}
          loop={!reducedMotion}
          speed={MANUS_LIVE_STATUS_SPEED}
          progress={reducedMotion ? 0.22 : undefined}
          resizeMode="contain"
          renderMode={Platform.OS === 'android' ? 'SOFTWARE' : 'AUTOMATIC'}
        />
      </View>
    );
  }

  const orbColor = resolveStatusOrbColor(color, isDark);
  const isDormant = mode === 'dormant';
  const isWaiting = mode === 'steady' && color === 'amber';
  const isAlert = mode === 'alert';
  const coreSize = Math.max(8, Math.round(size * 0.42));
  const haloSize = Math.max(14, Math.round(size * 0.74));

  return (
    <View
      testID={testID ?? `computer-dock-orb-${color}`}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: size,
        height: size,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {isDormant ? (
        <View
          testID="status-orb-dormant-ring"
          style={{
            width: coreSize + 2,
            height: coreSize + 2,
            borderRadius: (coreSize + 2) / 2,
            borderWidth: 1.5,
            borderColor: withAlpha(orbColor, isDark ? 0.7 : 0.6),
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <View
            style={{
              width: 3,
              height: 3,
              borderRadius: 1.5,
              backgroundColor: withAlpha(orbColor, 0.5),
            }}
          />
        </View>
      ) : (
        <>
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              width: haloSize,
              height: haloSize,
              borderRadius: haloSize / 2,
              backgroundColor: withAlpha(orbColor, isDark ? 0.2 : 0.14),
              borderWidth: isWaiting || isAlert ? 1 : 0,
              borderColor: isWaiting || isAlert ? withAlpha(orbColor, 0.36) : undefined,
            }}
          />
          <View
            testID="status-orb-static-dot"
            style={{
              width: coreSize,
              height: coreSize,
              borderRadius: coreSize / 2,
              backgroundColor: orbColor,
            }}
          />
        </>
      )}
    </View>
  );
});
