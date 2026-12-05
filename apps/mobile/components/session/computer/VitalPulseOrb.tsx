/**
 * VitalPulseOrb — Biometric cardiac-rhythm status core for the Session Computer.
 *
 * Philosophy ("living precision instrument, not a flat dot"):
 * Rather than a static circle inside a linear fading blob, `VitalPulseOrb`
 * models a 5-layer optical core driven by physiological cadence on the UI thread:
 *
 * 1. Systolic Wave Ring (Lub)  — thin expanding pressure ring on primary beat.
 * 2. Dicrotic Echo Ring (Dub)  — phase-shifted secondary harmonic wave ring.
 * 3. Chromatic Corona          — soft internal luminosity that swells with systole.
 * 4. Containment Iris          — crisp hairline ring framing the nucleus like a
 *                                watch complication; forms a hollow ring in dormant
 *                                states so shape reinforces color (WCAG 1.4.1).
 * 5. Living Nucleus + Specular — central core with an eccentric micro-specular
 *                                point that contracts and brightens across the
 *                                asymmetric `lub-dub ... rest` cardiac cycle.
 *
 * Modes:
 * - `heartbeat` (working / blue)  : authentic asymmetric lub-dub cardiac cycle +
 *                                   dual propagating wave rings.
 * - `breathe`   (waking / amber)  : calm single-wave awakening inhale/exhale.
 * - `steady`    (ready / green)   : serene crystalline core + poised hairline iris.
 * - `dormant`   (stopped/offline) : hollow muted ring + dim micro-center (distinct shape).
 * - `alert`     (error / red)     : high-contrast core + crisp double containment ring.
 *
 * Honors `reducedMotion`: freezes transforms while preserving all optical depth.
 */

import React, { memo, useEffect } from 'react';
import { View } from 'react-native';
import Reanimated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import type { ComputerDockDotColor, ComputerPulseMode } from '@/lib/session/computer-steps';
import { THEME, withAlpha } from '@/lib/utils/theme';

export interface VitalPulseOrbProps {
  color: ComputerDockDotColor;
  mode: ComputerPulseMode;
  isDark: boolean;
  reducedMotion?: boolean;
  /** Overall square stage size in dp (default 22). */
  size?: number;
  testID?: string;
}

export function resolveVitalOrbColor(color: ComputerDockDotColor, isDark: boolean): string {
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

// Asymmetric cardiac timing constants (ms) — total cycle 1,480 ms (~40.5 BPM calm work rhythm).
const LUB_RISE_MS = 130;
const LUB_RECOIL_MS = 140;
const DUB_RISE_MS = 115;
const DUB_SETTLE_MS = 225;
const DIASTOLE_REST_MS = 870;

const WAVE1_DURATION_MS = 740;
const WAVE1_REST_MS = 740;
const WAVE2_DELAY_MS = 240;
const WAVE2_DURATION_MS = 640;
const WAVE2_REST_MS = 600;

const BREATHE_HALF_MS = 950;
const BREATHE_WAVE_MS = 1_300;
const BREATHE_WAVE_REST_MS = 600;

export const VitalPulseOrb = memo(function VitalPulseOrb({
  color,
  mode,
  isDark,
  reducedMotion = false,
  size = 22,
  testID,
}: VitalPulseOrbProps) {
  const coreScale = useSharedValue(1);
  const coronaLevel = useSharedValue(0);
  const irisScale = useSharedValue(1);
  const wave1Progress = useSharedValue(0);
  const wave2Progress = useSharedValue(0);

  const isHeartbeat = mode === 'heartbeat' && !reducedMotion;
  const isBreathe = mode === 'breathe' && !reducedMotion;
  const isDormant = mode === 'dormant';
  const isAlert = mode === 'alert';

  useEffect(() => {
    cancelAnimation(coreScale);
    cancelAnimation(coronaLevel);
    cancelAnimation(irisScale);
    cancelAnimation(wave1Progress);
    cancelAnimation(wave2Progress);

    if (isHeartbeat) {
      // Nucleus: crisp asymmetric lub-dub contraction followed by calm diastole.
      coreScale.value = 1;
      coreScale.value = withRepeat(
        withSequence(
          withTiming(1.24, { duration: LUB_RISE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(0.94, { duration: LUB_RECOIL_MS, easing: Easing.inOut(Easing.quad) }),
          withTiming(1.14, { duration: DUB_RISE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(1, { duration: DUB_SETTLE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(1, { duration: DIASTOLE_REST_MS }),
        ),
        -1,
        false,
      );

      // Corona luminosity mirrors the two systolic peaks.
      coronaLevel.value = 0;
      coronaLevel.value = withRepeat(
        withSequence(
          withTiming(1, { duration: LUB_RISE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(0.32, { duration: LUB_RECOIL_MS, easing: Easing.inOut(Easing.quad) }),
          withTiming(0.76, { duration: DUB_RISE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(0.15, { duration: DUB_SETTLE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(0, { duration: DIASTOLE_REST_MS, easing: Easing.out(Easing.quad) }),
        ),
        -1,
        false,
      );

      // Containment iris flexes subtly in harmonic response.
      irisScale.value = 1;
      irisScale.value = withRepeat(
        withSequence(
          withTiming(1.1, { duration: LUB_RISE_MS + 30, easing: Easing.out(Easing.cubic) }),
          withTiming(0.96, { duration: LUB_RECOIL_MS, easing: Easing.inOut(Easing.quad) }),
          withTiming(1.05, { duration: DUB_RISE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(1, { duration: DUB_SETTLE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(1, { duration: DIASTOLE_REST_MS - 30 }),
        ),
        -1,
        false,
      );

      // Primary systolic pressure wave ring (Beat 1).
      wave1Progress.value = 0;
      wave1Progress.value = withRepeat(
        withSequence(
          withTiming(1, { duration: WAVE1_DURATION_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(0, { duration: 0 }),
          withTiming(0, { duration: WAVE1_REST_MS }),
        ),
        -1,
        false,
      );

      // Secondary dicrotic harmonic wave ring (Beat 2, phase-shifted).
      wave2Progress.value = 0;
      wave2Progress.value = withDelay(
        WAVE2_DELAY_MS,
        withRepeat(
          withSequence(
            withTiming(1, { duration: WAVE2_DURATION_MS, easing: Easing.out(Easing.cubic) }),
            withTiming(0, { duration: 0 }),
            withTiming(0, { duration: WAVE2_REST_MS }),
          ),
          -1,
          false,
        ),
      );
      return;
    }

    if (isBreathe) {
      coreScale.value = 0.94;
      coreScale.value = withRepeat(
        withSequence(
          withTiming(1.1, { duration: BREATHE_HALF_MS, easing: Easing.inOut(Easing.ease) }),
          withTiming(0.94, { duration: BREATHE_HALF_MS, easing: Easing.inOut(Easing.ease) }),
        ),
        -1,
        false,
      );
      coronaLevel.value = 0.15;
      coronaLevel.value = withRepeat(
        withSequence(
          withTiming(0.75, { duration: BREATHE_HALF_MS, easing: Easing.inOut(Easing.ease) }),
          withTiming(0.15, { duration: BREATHE_HALF_MS, easing: Easing.inOut(Easing.ease) }),
        ),
        -1,
        false,
      );
      irisScale.value = 0.96;
      irisScale.value = withRepeat(
        withSequence(
          withTiming(1.06, { duration: BREATHE_HALF_MS, easing: Easing.inOut(Easing.ease) }),
          withTiming(0.96, { duration: BREATHE_HALF_MS, easing: Easing.inOut(Easing.ease) }),
        ),
        -1,
        false,
      );
      wave1Progress.value = 0;
      wave1Progress.value = withRepeat(
        withSequence(
          withTiming(1, { duration: BREATHE_WAVE_MS, easing: Easing.out(Easing.cubic) }),
          withTiming(0, { duration: 0 }),
          withTiming(0, { duration: BREATHE_WAVE_REST_MS }),
        ),
        -1,
        false,
      );
      wave2Progress.value = 0;
      return;
    }

    coreScale.value = 1;
    coronaLevel.value = 0;
    irisScale.value = 1;
    wave1Progress.value = 0;
    wave2Progress.value = 0;
  }, [isHeartbeat, isBreathe, coreScale, coronaLevel, irisScale, wave1Progress, wave2Progress]);

  const orbColor = resolveVitalOrbColor(color, isDark);
  const specularColor = withAlpha(THEME.dark.foreground, isDark ? 0.8 : 0.72);

  // Proportional dimensions derived cleanly from `size` (default 22dp).
  const nucleusSize = Math.max(7, Math.round(size * 0.39));
  const irisSize = Math.max(11, Math.round(size * 0.62));
  const coronaSize = Math.max(14, Math.round(size * 0.8));
  const waveBaseSize = Math.max(10, Math.round(size * 0.5));
  const specularSize = Math.max(2.5, Number((nucleusSize * 0.34).toFixed(1)));
  const specularOffset = Math.max(1.2, Number((nucleusSize * 0.16).toFixed(1)));

  const wave1Style = useAnimatedStyle(() => {
    const p = wave1Progress.value;
    const active = isHeartbeat || isBreathe;
    const peakOpacity = isHeartbeat ? 0.56 : 0.38;
    const opacity = active && p > 0.01 ? (1 - p) * (1 - p) * peakOpacity : 0;
    return {
      opacity,
      transform: [{ scale: 0.72 + p * (isHeartbeat ? 1.48 : 1.15) }],
    };
  });

  const wave2Style = useAnimatedStyle(() => {
    const p = wave2Progress.value;
    const opacity = isHeartbeat && p > 0.01 ? (1 - p) * (1 - p) * 0.38 : 0;
    return {
      opacity,
      transform: [{ scale: 0.78 + p * 1.08 }],
    };
  });

  const coronaStyle = useAnimatedStyle(() => {
    if (isDormant) return { opacity: 0, transform: [{ scale: 1 }] };
    const level = coronaLevel.value;
    const baseOpacity = isHeartbeat || isBreathe ? 0.35 + level * 0.65 : isAlert ? 0.52 : 0.42;
    return {
      opacity: baseOpacity,
      transform: [{ scale: isHeartbeat || isBreathe ? 0.86 + level * 0.36 : 1 }],
    };
  });

  const irisStyle = useAnimatedStyle(() => ({
    transform: [{ scale: irisScale.value }],
  }));

  const nucleusStyle = useAnimatedStyle(() => ({
    transform: [{ scale: coreScale.value }],
  }));

  const specularStyle = useAnimatedStyle(() => ({
    opacity: isHeartbeat ? 0.55 + coronaLevel.value * 0.45 : isDormant ? 0 : 0.68,
  }));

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
        overflow: 'visible',
      }}
    >
      {/* Layer 1: Primary systolic pressure wave ring */}
      <Reanimated.View
        testID="vital-orb-wave-primary"
        pointerEvents="none"
        style={[
          {
            position: 'absolute',
            width: waveBaseSize,
            height: waveBaseSize,
            borderRadius: waveBaseSize / 2,
            borderWidth: 1.25,
            borderColor: orbColor,
          },
          wave1Style,
        ]}
      />

      {/* Layer 2: Secondary dicrotic harmonic wave ring */}
      <Reanimated.View
        testID="vital-orb-wave-secondary"
        pointerEvents="none"
        style={[
          {
            position: 'absolute',
            width: waveBaseSize,
            height: waveBaseSize,
            borderRadius: waveBaseSize / 2,
            borderWidth: 1,
            borderColor: orbColor,
          },
          wave2Style,
        ]}
      />

      {/* Layer 3: Soft chromatic corona */}
      <Reanimated.View
        pointerEvents="none"
        style={[
          {
            position: 'absolute',
            width: coronaSize,
            height: coronaSize,
            borderRadius: coronaSize / 2,
            backgroundColor: withAlpha(orbColor, isDark ? 0.24 : 0.16),
          },
          coronaStyle,
        ]}
      />

      {/* Layer 4: Precision containment iris ring */}
      <Reanimated.View
        testID="vital-orb-iris"
        pointerEvents="none"
        style={[
          {
            position: 'absolute',
            width: irisSize,
            height: irisSize,
            borderRadius: irisSize / 2,
            borderWidth: isDormant ? 1.5 : 1,
            borderColor: withAlpha(
              orbColor,
              isDormant ? (isDark ? 0.65 : 0.55) : isAlert ? 0.6 : isDark ? 0.44 : 0.34,
            ),
          },
          irisStyle,
        ]}
      />

      {/* Layer 5: Living nucleus + eccentric optical specular jewel */}
      <Reanimated.View
        testID="vital-orb-nucleus"
        style={[
          {
            width: isDormant ? Math.max(4, Math.round(nucleusSize * 0.52)) : nucleusSize,
            height: isDormant ? Math.max(4, Math.round(nucleusSize * 0.52)) : nucleusSize,
            borderRadius: nucleusSize / 2,
            backgroundColor: isDormant ? withAlpha(orbColor, 0.5) : orbColor,
            overflow: 'hidden',
          },
          nucleusStyle,
        ]}
      >
        {!isDormant ? (
          <Reanimated.View
            pointerEvents="none"
            style={[
              {
                position: 'absolute',
                top: specularOffset,
                left: specularOffset,
                width: specularSize,
                height: specularSize,
                borderRadius: specularSize / 2,
                backgroundColor: specularColor,
              },
              specularStyle,
            ]}
          />
        ) : null}
      </Reanimated.View>
    </View>
  );
});
