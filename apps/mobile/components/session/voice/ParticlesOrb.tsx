/**
 * Native Skia `ParticlesOrb` — 720-particle 3D Fibonacci sphere reactive to
 * real live microphone & Nebula TTS playback amplitude (`levelRef`).
 *
 * Adapted from `amunozdev/voiceorbs`, MIT License — Copyright (c) 2026 Alexis Munoz
 * (see `./PARTICLES_ORB.LICENSE.txt`).
 *
 * Performance & Accessibility:
 * - Single Skia `Picture` batch per frame (`30` pre-allocated paints, zero per-frame
 *   array allocations) for smooth Android rendering.
 * - Immediately stops `requestAnimationFrame` when `active === false`, on unmount,
 *   or when `AppState` leaves `'active'`.
 * - Respects OS `AccessibilityInfo.isReduceMotionEnabled()` by rendering a single
 *   clean static frame with no animation loop.
 * - Uses only Kortix `THEME` tokens (`toHexColor`) — zero hardcoded color literals.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, AppState, Pressable, View } from 'react-native';
import { BlendMode, Canvas, Picture, Skia, createPicture, type SkPicture } from '@shopify/react-native-skia';
import { useColorScheme } from 'nativewind';
import { THEME, toHexColor } from '@/lib/utils/theme';
import {
  MOBILE_ALPHA_BUCKETS,
  MOBILE_ORB_STATES,
  MOBILE_PARTICLE_COUNT,
  MOBILE_TONE_BUCKETS,
  blendMobileOrbParams,
  createMobileFibonacciParticles,
  createProjectedOrbBuffers,
  projectMobileOrbFrame,
  type MobileOrbParams,
  type MobileOrbState,
} from './orb-math';

const SHARED_PARTICLES = createMobileFibonacciParticles(MOBILE_PARTICLE_COUNT);

interface ParticlesOrbProps {
  state: MobileOrbState;
  /** Mutable ref carrying live normalized audio amplitude in [0, 1]. */
  levelRef?: React.MutableRefObject<number>;
  /** Stops the animation loop immediately when false (screen hidden/closing). */
  active?: boolean;
  size?: number;
  onPress?: () => void;
  accessibilityLabel?: string;
}

function parseHexChannels(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  const n = Number.parseInt(clean.length === 6 ? clean : '888888', 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function mixHexColors(hexA: string, hexB: string, t: number): string {
  const [r1, g1, b1] = parseHexChannels(hexA);
  const [r2, g2, b2] = parseHexChannels(hexB);
  const clamped = Math.max(0, Math.min(1, t));
  const r = Math.round(r1 + (r2 - r1) * clamped);
  const g = Math.round(g1 + (g2 - g1) * clamped);
  const b = Math.round(b1 + (b2 - b1) * clamped);
  const toByte = (v: number) => v.toString(16).padStart(2, '0');
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

function buildGradientEndpoints(kind: 'default' | 'error' | 'disabled', isDark: boolean): readonly [string, string] {
  if (kind === 'error') {
    return [toHexColor(THEME.accent.red), toHexColor(THEME.accent.orange)];
  }
  if (kind === 'disabled') {
    const muted = toHexColor(isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground);
    return [muted, muted];
  }
  return [toHexColor(THEME.accent.purple), toHexColor(THEME.accent.blue)];
}

export function ParticlesOrb({
  state,
  levelRef,
  active = true,
  size = 228,
  onPress,
  accessibilityLabel,
}: ParticlesOrbProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const [reduceMotion, setReduceMotion] = useState(false);
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');

  const stateRef = useRef<MobileOrbState>(state);
  stateRef.current = state;

  useEffect(() => {
    let mounted = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (mounted) setReduceMotion(Boolean(enabled));
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      setReduceMotion(Boolean(enabled));
    });
    return () => {
      mounted = false;
      sub.remove();
    };
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
    });
    return () => sub.remove();
  }, []);

  const safeSize = Math.max(120, Math.round(Number.isFinite(size) ? size : 228));

  // Pre-allocate ALL 3 palettes (default, error, disabled) once per color scheme
  // so transitioning across listening/thinking/speaking/error NEVER reallocates
  // Skia paints, restarts RAF, or flickers on Android.
  const palettes = useMemo(() => {
    const buildPalette = (kind: 'default' | 'error' | 'disabled') => {
      const [fromHex, toHex] = buildGradientEndpoints(kind, isDark);
      const list = new Array(MOBILE_TONE_BUCKETS * MOBILE_ALPHA_BUCKETS);
      for (let t = 0; t < MOBILE_TONE_BUCKETS; t += 1) {
        const hex = mixHexColors(fromHex, toHex, t / Math.max(1, MOBILE_TONE_BUCKETS - 1));
        for (let a = 0; a < MOBILE_ALPHA_BUCKETS; a += 1) {
          const paint = Skia.Paint();
          const alpha = ((a + 1) / MOBILE_ALPHA_BUCKETS) * (isDark ? 0.92 : 0.82);
          paint.setColor(Skia.Color(hex));
          paint.setAlphaf(alpha);
          paint.setAntiAlias(true);
          if (isDark) {
            paint.setBlendMode(BlendMode.Plus);
          }
          list[t * MOBILE_ALPHA_BUCKETS + a] = paint;
        }
      }
      return list;
    };
    return {
      default: buildPalette('default'),
      error: buildPalette('error'),
      disabled: buildPalette('disabled'),
    };
  }, [isDark]);

  const buffersRef = useRef(createProjectedOrbBuffers(MOBILE_PARTICLE_COUNT));
  const animParamsRef = useRef<MobileOrbParams>({ ...MOBILE_ORB_STATES[state] });
  const clockRef = useRef({ time: 0, rotY: 0, rotX: 0.28, smoothLevel: 0 });

  const renderPicture = useMemo(() => {
    return (audioLevel: number): SkPicture => {
      const clock = clockRef.current;
      const buffers = buffersRef.current;
      const curState = stateRef.current;
      const palette =
        curState === 'error' ? palettes.error : curState === 'disabled' ? palettes.disabled : palettes.default;
      projectMobileOrbFrame({
        particles: SHARED_PARTICLES,
        stateParams: animParamsRef.current,
        size: safeSize,
        time: clock.time,
        rotY: clock.rotY,
        rotX: clock.rotX,
        audioLevel,
        out: buffers,
      });
      return createPicture(
        (canvas) => {
          const xs = buffers.x;
          const ys = buffers.y;
          const rs = buffers.r;
          const buckets = buffers.bucket;
          for (let i = 0; i < MOBILE_PARTICLE_COUNT; i += 1) {
            canvas.drawCircle(xs[i]!, ys[i]!, rs[i]!, palette[buckets[i]!]!);
          }
        },
        { width: safeSize, height: safeSize },
      );
    };
  }, [safeSize, palettes]);

  const [picture, setPicture] = useState<SkPicture>(() => renderPicture(0));

  useEffect(() => {
    if (!active || !appActive) return;

    if (reduceMotion) {
      animParamsRef.current = { ...MOBILE_ORB_STATES[stateRef.current] };
      setPicture(renderPicture(0));
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let lastTs = Date.now();
    // Target ~30 fps on mobile for smooth motion with low thermal/battery cost.
    const FRAME_INTERVAL_MS = 32;
    let accumMs = 0;

    const tick = () => {
      if (cancelled) return;
      const now = Date.now();
      const elapsed = Math.min(64, Math.max(1, now - lastTs));
      lastTs = now;
      accumMs += elapsed;

      if (accumMs >= FRAME_INTERVAL_MS) {
        const dt = Math.min(0.06, accumMs / 1000);
        accumMs = 0;

        const target = MOBILE_ORB_STATES[stateRef.current];
        blendMobileOrbParams(animParamsRef.current, target, Math.min(1, 1 - Math.exp(-dt * 4.5)));

        const rawLevel = Math.max(0, Math.min(1, levelRef?.current ?? 0));
        const clock = clockRef.current;
        clock.smoothLevel += (rawLevel - clock.smoothLevel) * Math.min(1, 1 - Math.exp(-dt * 12));
        clock.time += dt * (animParamsRef.current.speed + clock.smoothLevel * 1.1);
        clock.rotY += dt * (animParamsRef.current.rotSpeed + clock.smoothLevel * 0.45);
        clock.rotX = 0.28 + Math.sin(clock.time * 0.35) * 0.14;

        setPicture(renderPicture(clock.smoothLevel));
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [active, appActive, reduceMotion, levelRef, renderPicture]);

  // Always keep ONE permanent Pressable + native Skia Canvas mounted across
  // every phase change (listening / thinking / tool calls / speaking / error).
  // Swapping Pressable <-> View when `onPress` toggled previously unmounted the
  // Android Skia SurfaceView inside <Modal>, making the orb disappear mid-call.
  return (
    <Pressable
      testID="live-voice-orb"
      disabled={!onPress}
      onPress={onPress}
      accessible
      accessibilityRole={onPress ? 'button' : 'image'}
      accessibilityLabel={accessibilityLabel ?? `Voice orb ${state}`}
      style={{
        width: safeSize,
        height: safeSize,
        flexShrink: 0,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <View
        collapsable={false}
        style={{ width: safeSize, height: safeSize, alignItems: 'center', justifyContent: 'center' }}
      >
        <Canvas collapsable={false} style={{ width: safeSize, height: safeSize }}>
          <Picture picture={picture} />
        </Canvas>
      </View>
    </Pressable>
  );
}
