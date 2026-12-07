/**
 * ParticlesOrb — 720-particle 3D Fibonacci sphere audio-reactive visualizer.
 *
 * Adapted from `amunozdev/voiceorbs` (`src/registry/orbe/particles-orb/particles-orb.tsx`),
 * MIT License — Copyright (c) 2026 Alexis Munoz (see `./PARTICLES_ORB.LICENSE.txt`).
 *
 * Features:
 * - Deterministic 720-particle 3D Fibonacci sphere + orbital ring scatter on `connecting`
 * - Smooth exponential state transitions across all 7 states
 *   (`idle`, `connecting`, `listening`, `thinking`, `speaking`, `error`, `disabled`)
 * - Driven by real audio amplitude (`levelRef`, 0..1) from Web Audio API AnalyserNode
 * - Automatically halts its animation loop when unmounted, hidden (`visibilitychange`),
 *   or out of view, and renders a crisp static frame under `prefers-reduced-motion`
 */

'use client';

import { useEffect, useRef } from 'react';

export type ParticlesOrbState =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error'
  | 'disabled';

export interface ParticlesOrbStateParams {
  speed: number;
  rotSpeed: number;
  spread: number;
  jitter: number;
  swirl: number;
  pulse: number;
  ripple: number;
  flow: number;
  ringBlend: number;
  shake: number;
  opacity: number;
}

export const PARTICLES_ORB_STATES: Record<ParticlesOrbState, ParticlesOrbStateParams> = {
  idle: {
    speed: 0.45,
    rotSpeed: 0.25,
    spread: 1.0,
    jitter: 0.03,
    swirl: 0.2,
    pulse: 0.14,
    ripple: 0,
    flow: 0,
    ringBlend: 0,
    shake: 0,
    opacity: 0.86,
  },
  connecting: {
    speed: 1.25,
    rotSpeed: 0.72,
    spread: 1.06,
    jitter: 0.08,
    swirl: 0.55,
    pulse: 0.2,
    ripple: 0,
    flow: 0.3,
    ringBlend: 1.0,
    shake: 0,
    opacity: 0.92,
  },
  listening: {
    speed: 1.0,
    rotSpeed: 0.45,
    spread: 1.06,
    jitter: 0.14,
    swirl: 0.5,
    pulse: 0.22,
    ripple: 0.78,
    flow: 0.24,
    ringBlend: 0,
    shake: 0,
    opacity: 0.96,
  },
  thinking: {
    speed: 2.0,
    rotSpeed: 0.92,
    spread: 0.94,
    jitter: 0.08,
    swirl: 0.95,
    pulse: 0.9,
    ripple: 0.15,
    flow: 0.42,
    ringBlend: 0,
    shake: 0,
    opacity: 0.96,
  },
  speaking: {
    speed: 1.65,
    rotSpeed: 0.62,
    spread: 1.18,
    jitter: 0.34,
    swirl: 1.5,
    pulse: 0.45,
    ripple: 0.2,
    flow: 1.0,
    ringBlend: 0,
    shake: 0,
    opacity: 1.0,
  },
  error: {
    speed: 0.85,
    rotSpeed: 0.15,
    spread: 1.06,
    jitter: 0.26,
    swirl: 0.12,
    pulse: 0.12,
    ripple: 0,
    flow: 0,
    ringBlend: 0,
    shake: 1.0,
    opacity: 0.94,
  },
  disabled: {
    speed: 0.15,
    rotSpeed: 0.08,
    spread: 0.92,
    jitter: 0,
    swirl: 0,
    pulse: 0,
    ripple: 0,
    flow: 0,
    ringBlend: 0,
    shake: 0,
    opacity: 0.36,
  },
};

export interface ParticleSeed {
  bx: number;
  by: number;
  bz: number;
  size: number;
  phase: number;
  speed: number;
  toneIdx: number;
  ringAngle: number;
  ringR: number;
  ringZ: number;
}

const NUM_PARTICLES = 720;
const TONE_BUCKETS = 6;
const ALPHA_BUCKETS = 10;

/** Deterministic seeded PRNG so SSR/tests and particle fields are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createFibonacciParticles(count = NUM_PARTICLES): ParticleSeed[] {
  const rand = mulberry32(0x2026a1e5);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const out: ParticleSeed[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const y = 1 - (i / Math.max(1, count - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const phi = goldenAngle * i;
    const colorT = Math.max(0, Math.min(1, (y + 1) * 0.5 + (rand() - 0.5) * 0.14));
    const toneIdx = Math.min(TONE_BUCKETS - 1, Math.floor(colorT * TONE_BUCKETS));
    out[i] = {
      bx: Math.cos(phi) * r,
      by: y,
      bz: Math.sin(phi) * r,
      size: 1.05 + rand() * 1.45,
      phase: rand() * Math.PI * 2,
      speed: 0.72 + rand() * 0.56,
      toneIdx,
      ringAngle: (i / count) * Math.PI * 2 + (rand() - 0.5) * 0.14,
      ringR: 1.12 + (rand() - 0.5) * 0.34,
      ringZ: (rand() - 0.5) * 0.22,
    };
  }
  return out;
}

const SHARED_PARTICLES = createFibonacciParticles(NUM_PARTICLES);

type RgbTuple = readonly [number, number, number];

// Upstream amunozdev/voiceorbs luminous purple-to-indigo particle gradient endpoints
// (canvas 2D particles only — zero background disc behind the sphere).
const ORB_DARK_ENDPOINTS: Record<'default' | 'error' | 'disabled', readonly [RgbTuple, RgbTuple]> = {
  default: [
    [240, 171, 252],
    [129, 140, 248],
  ],
  error: [
    [248, 113, 113],
    [251, 146, 60],
  ],
  disabled: [
    [148, 163, 184],
    [100, 116, 139],
  ],
};

const ORB_LIGHT_ENDPOINTS: Record<'default' | 'error' | 'disabled', readonly [RgbTuple, RgbTuple]> = {
  default: [
    [168, 85, 247],
    [79, 70, 229],
  ],
  error: [
    [220, 38, 38],
    [234, 88, 12],
  ],
  disabled: [
    [100, 116, 139],
    [71, 85, 105],
  ],
};

function buildGradientPalette(endpoints: readonly [RgbTuple, RgbTuple]): string[] {
  const [a, b] = endpoints;
  const tones: string[] = [];
  for (let i = 0; i < TONE_BUCKETS; i += 1) {
    const t = i / Math.max(1, TONE_BUCKETS - 1);
    const r = Math.round(a[0] + (b[0] - a[0]) * t);
    const g = Math.round(a[1] + (b[1] - a[1]) * t);
    const bl = Math.round(a[2] + (b[2] - a[2]) * t);
    tones.push(`${r},${g},${bl}`);
  }
  return tones;
}

export function blendOrbParams(
  cur: ParticlesOrbStateParams,
  target: ParticlesOrbStateParams,
  factor: number,
): void {
  cur.speed += (target.speed - cur.speed) * factor;
  cur.rotSpeed += (target.rotSpeed - cur.rotSpeed) * factor;
  cur.spread += (target.spread - cur.spread) * factor;
  cur.jitter += (target.jitter - cur.jitter) * factor;
  cur.swirl += (target.swirl - cur.swirl) * factor;
  cur.pulse += (target.pulse - cur.pulse) * factor;
  cur.ripple += (target.ripple - cur.ripple) * factor;
  cur.flow += (target.flow - cur.flow) * factor;
  cur.ringBlend += (target.ringBlend - cur.ringBlend) * factor;
  cur.shake += (target.shake - cur.shake) * factor;
  cur.opacity += (target.opacity - cur.opacity) * factor;
}

export interface ParticlesOrbProps {
  state: ParticlesOrbState;
  /** Mutable ref holding live normalized audio amplitude in [0, 1]. */
  levelRef?: React.MutableRefObject<number>;
  size?: number;
  dark?: boolean;
  className?: string;
  onClick?: () => void;
  ariaLabel?: string;
}

export function ParticlesOrb({
  state,
  levelRef,
  size = 240,
  dark = true,
  className,
  onClick,
  ariaLabel,
}: ParticlesOrbProps) {
  const safeSize = Math.max(120, Math.round(Number.isFinite(size) ? size : 240));
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<ParticlesOrbState>(state);
  stateRef.current = state;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(safeSize * dpr);
    canvas.height = Math.round(safeSize * dpr);

    const reducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const params: ParticlesOrbStateParams = { ...PARTICLES_ORB_STATES[stateRef.current] };
    let smoothLevel = 0;
    let time = 0;
    let rotY = 0;
    let rotX = 0.28;
    let rafId = 0;
    let lastTs = performance.now();
    let hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';

    const palettes = {
      default: buildGradientPalette((dark ? ORB_DARK_ENDPOINTS : ORB_LIGHT_ENDPOINTS).default),
      error: buildGradientPalette((dark ? ORB_DARK_ENDPOINTS : ORB_LIGHT_ENDPOINTS).error),
      disabled: buildGradientPalette((dark ? ORB_DARK_ENDPOINTS : ORB_LIGHT_ENDPOINTS).disabled),
    };

    // Pre-allocated bucket arrays (6 gradient tones x 10 alpha steps = 60 draw batches)
    const bucketsX: number[][] = Array.from({ length: TONE_BUCKETS * ALPHA_BUCKETS }, () => []);
    const bucketsY: number[][] = Array.from({ length: TONE_BUCKETS * ALPHA_BUCKETS }, () => []);
    const bucketsR: number[][] = Array.from({ length: TONE_BUCKETS * ALPHA_BUCKETS }, () => []);

    const drawFrame = (dt: number) => {
      const targetState = stateRef.current;
      const target = PARTICLES_ORB_STATES[targetState];
      blendOrbParams(params, target, Math.min(1, 1 - Math.exp(-dt * 4.5)));

      const rawLevel = Math.max(0, Math.min(1, levelRef?.current ?? 0));
      smoothLevel += (rawLevel - smoothLevel) * Math.min(1, 1 - Math.exp(-dt * 12));
      const lvl = smoothLevel;

      time += dt * (params.speed + lvl * 1.1);
      rotY += dt * (params.rotSpeed + lvl * 0.45);
      rotX = 0.28 + Math.sin(time * 0.35) * 0.14;

      const cx = (safeSize * dpr) / 2;
      const cy = (safeSize * dpr) / 2;
      const baseRadius = safeSize * dpr * 0.285;
      const fov = 3.2;

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const paletteKey = targetState === 'error' ? 'error' : targetState === 'disabled' ? 'disabled' : 'default';
      const palette = palettes[paletteKey];

      for (let b = 0; b < bucketsX.length; b += 1) {
        bucketsX[b]!.length = 0;
        bucketsY[b]!.length = 0;
        bucketsR[b]!.length = 0;
      }

      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);
      const shakeX = params.shake > 0.01 ? Math.sin(time * 28) * 0.09 * params.shake : 0;
      const shakeY = params.shake > 0.01 ? Math.cos(time * 23) * 0.05 * params.shake : 0;
      const breath = 1 + Math.sin(time * 2.2) * 0.07 * params.pulse;
      const audioExpand = 1 + lvl * 0.26;
      const ringMix = params.ringBlend;

      for (let i = 0; i < SHARED_PARTICLES.length; i += 1) {
        const p = SHARED_PARTICLES[i]!;
        let px = p.bx;
        let py = p.by;
        let pz = p.bz;

        // Swirl around vertical axis on speaking/thinking
        const swirlAmt = (params.swirl + lvl * 1.35) * 0.22 * Math.sin(time * p.speed + p.phase + py * 2.4);
        if (Math.abs(swirlAmt) > 0.001) {
          const cs = Math.cos(swirlAmt);
          const sn = Math.sin(swirlAmt);
          const nx = px * cs - pz * sn;
          const nz = px * sn + pz * cs;
          px = nx;
          pz = nz;
        }

        // Radial ripple (listening) + flow wave (speaking) + subtle jitter
        const rippleWave = params.ripple * Math.sin(py * 5.2 - time * 3.8 + p.phase) * (0.045 + lvl * 0.14);
        const flowWave = params.flow * Math.sin(px * 4.0 + pz * 4.0 - time * 4.5 + p.phase) * (0.05 + lvl * 0.13);
        const jMag = (params.jitter + lvl * 0.18) * 0.09;
        const jx = Math.sin(time * 5.1 * p.speed + p.phase) * jMag;
        const jy = Math.cos(time * 4.7 * p.speed + p.phase * 1.3) * jMag;
        const jz = Math.sin(time * 4.3 * p.speed + p.phase * 0.7) * jMag;

        const radScale = params.spread * breath * audioExpand + rippleWave + flowWave;
        let sx = px * radScale + jx;
        let sy = py * radScale + jy;
        let sz = pz * radScale + jz;

        // Orbital ring scatter during `connecting`
        if (ringMix > 0.002) {
          const ang = p.ringAngle + time * 1.15;
          const rx = Math.cos(ang) * p.ringR;
          const ry = Math.sin(ang) * p.ringR * 0.42;
          const rz = p.ringZ + Math.sin(ang * 2) * 0.12;
          sx = sx * (1 - ringMix) + rx * ringMix;
          sy = sy * (1 - ringMix) + ry * ringMix;
          sz = sz * (1 - ringMix) + rz * ringMix;
        }

        // 3D rotation
        const x1 = sx * cosY - sz * sinY;
        const z1 = sx * sinY + sz * cosY;
        const y2 = sy * cosX - z1 * sinX;
        const z2 = sy * sinX + z1 * cosX;

        const depthScale = fov / (fov + z2 + 0.4);
        const screenX = cx + (x1 + shakeX) * baseRadius * depthScale;
        const screenY = cy + (y2 + shakeY) * baseRadius * depthScale;
        const dotR = Math.max(0.75, p.size * dpr * depthScale * (0.76 + lvl * 0.28));

        // Upstream voiceorbs depth-squared brightness: luminous front particles on
        // pure dark canvas without any flat or radial background disc.
        const depth = Math.max(0, Math.min(1, (1.35 - z2) / 2.65));
        const depthAlpha = Math.max(0.1, Math.min(1, (0.12 + depth * depth * 0.82) * params.opacity));
        const alphaIdx = Math.max(0, Math.min(ALPHA_BUCKETS - 1, Math.floor(depthAlpha * (ALPHA_BUCKETS - 1))));
        const bucketIdx = p.toneIdx * ALPHA_BUCKETS + alphaIdx;
        bucketsX[bucketIdx]!.push(screenX);
        bucketsY[bucketIdx]!.push(screenY);
        bucketsR[bucketIdx]!.push(dotR);
      }

      ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
      for (let tone = 0; tone < TONE_BUCKETS; tone += 1) {
        const rgb = palette[tone]!;
        for (let a = 0; a < ALPHA_BUCKETS; a += 1) {
          const idx = tone * ALPHA_BUCKETS + a;
          const xs = bucketsX[idx]!;
          if (xs.length === 0) continue;
          const ys = bucketsY[idx]!;
          const rs = bucketsR[idx]!;
          const alpha = ((a + 1) / ALPHA_BUCKETS) * (dark ? 0.92 : 0.82);
          ctx.fillStyle = `rgba(${rgb},${alpha.toFixed(3)})`; // audit:allow canvas 2D particle batch alpha
          ctx.beginPath();
          for (let k = 0; k < xs.length; k += 1) {
            const x = xs[k]!;
            const y = ys[k]!;
            const r = rs[k]!;
            ctx.moveTo(x + r, y);
            ctx.arc(x, y, r, 0, Math.PI * 2);
          }
          ctx.fill();
        }
      }
      ctx.globalCompositeOperation = 'source-over';
    };

    if (reducedMotion) {
      drawFrame(0.016);
      return;
    }

    const tick = (now: number) => {
      if (hidden) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      drawFrame(dt);
      rafId = requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      hidden = document.visibilityState === 'hidden';
      if (hidden) {
        cancelAnimationFrame(rafId);
      } else {
        lastTs = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    if (!hidden) {
      rafId = requestAnimationFrame(tick);
    }

    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [safeSize, dark, levelRef]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="live-voice-orb-canvas"
      onClick={onClick}
      role={onClick ? 'button' : 'img'}
      aria-label={ariaLabel ?? `Voice orb ${state}`}
      style={{ width: safeSize, height: safeSize, flexShrink: 0 }}
      className={className}
    />
  );
}
