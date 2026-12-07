/**
 * Pure TypeScript 3D Fibonacci particle sphere math & PCM16 audio DSP utilities
 * for Mobile Live Voice (`ParticlesOrb` + `useLiveVoiceCall`).
 *
 * Orb physics adapted from `amunozdev/voiceorbs` (`particles-orb.tsx`),
 * MIT License — Copyright (c) 2026 Alexis Munoz (see `./PARTICLES_ORB.LICENSE.txt`).
 */

export type MobileOrbState =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error'
  | 'disabled';

export interface MobileOrbParams {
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

export const MOBILE_ORB_STATES: Record<MobileOrbState, MobileOrbParams> = {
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

export interface MobileParticleSeed {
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

export const MOBILE_PARTICLE_COUNT = 720;
export const MOBILE_TONE_BUCKETS = 6;
export const MOBILE_ALPHA_BUCKETS = 10;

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

export function createMobileFibonacciParticles(count = MOBILE_PARTICLE_COUNT): MobileParticleSeed[] {
  const rand = mulberry32(0x2026a1e5);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const out: MobileParticleSeed[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const y = 1 - (i / Math.max(1, count - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const phi = goldenAngle * i;
    const colorT = Math.max(0, Math.min(1, (y + 1) * 0.5 + (rand() - 0.5) * 0.14));
    const toneIdx = Math.min(MOBILE_TONE_BUCKETS - 1, Math.floor(colorT * MOBILE_TONE_BUCKETS));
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

export function blendMobileOrbParams(cur: MobileOrbParams, target: MobileOrbParams, factor: number): void {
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

export interface ProjectedOrbBuffers {
  x: Float32Array;
  y: Float32Array;
  r: Float32Array;
  bucket: Uint8Array;
}

export function createProjectedOrbBuffers(count = MOBILE_PARTICLE_COUNT): ProjectedOrbBuffers {
  return {
    x: new Float32Array(count),
    y: new Float32Array(count),
    r: new Float32Array(count),
    bucket: new Uint8Array(count),
  };
}

export function projectMobileOrbFrame(params: {
  particles: readonly MobileParticleSeed[];
  stateParams: MobileOrbParams;
  size: number;
  time: number;
  rotY: number;
  rotX: number;
  audioLevel: number;
  out: ProjectedOrbBuffers;
}): void {
  const { particles, stateParams, size, time, rotY, rotX, audioLevel, out } = params;
  const cx = size / 2;
  const cy = size / 2;
  const baseRadius = size * 0.285;
  const fov = 3.2;

  const cosY = Math.cos(rotY);
  const sinY = Math.sin(rotY);
  const cosX = Math.cos(rotX);
  const sinX = Math.sin(rotX);

  const lvl = Math.max(0, Math.min(1, audioLevel));
  const shakeX = stateParams.shake > 0.01 ? Math.sin(time * 28) * 0.09 * stateParams.shake : 0;
  const shakeY = stateParams.shake > 0.01 ? Math.cos(time * 23) * 0.05 * stateParams.shake : 0;
  const breath = 1 + Math.sin(time * 2.2) * 0.07 * stateParams.pulse;
  const audioExpand = 1 + lvl * 0.26;
  const ringMix = stateParams.ringBlend;

  for (let i = 0; i < particles.length; i += 1) {
    const p = particles[i]!;
    let px = p.bx;
    let py = p.by;
    let pz = p.bz;

    const swirlAmt = (stateParams.swirl + lvl * 1.35) * 0.22 * Math.sin(time * p.speed + p.phase + py * 2.4);
    if (Math.abs(swirlAmt) > 0.001) {
      const cs = Math.cos(swirlAmt);
      const sn = Math.sin(swirlAmt);
      const nx = px * cs - pz * sn;
      const nz = px * sn + pz * cs;
      px = nx;
      pz = nz;
    }

    const rippleWave = stateParams.ripple * Math.sin(py * 5.2 - time * 3.8 + p.phase) * (0.045 + lvl * 0.14);
    const flowWave = stateParams.flow * Math.sin(px * 4.0 + pz * 4.0 - time * 4.5 + p.phase) * (0.05 + lvl * 0.13);
    const jMag = (stateParams.jitter + lvl * 0.18) * 0.09;
    const jx = Math.sin(time * 5.1 * p.speed + p.phase) * jMag;
    const jy = Math.cos(time * 4.7 * p.speed + p.phase * 1.3) * jMag;
    const jz = Math.sin(time * 4.3 * p.speed + p.phase * 0.7) * jMag;

    const radScale = stateParams.spread * breath * audioExpand + rippleWave + flowWave;
    let sx = px * radScale + jx;
    let sy = py * radScale + jy;
    let sz = pz * radScale + jz;

    if (ringMix > 0.002) {
      const ang = p.ringAngle + time * 1.15;
      const rx = Math.cos(ang) * p.ringR;
      const ry = Math.sin(ang) * p.ringR * 0.42;
      const rz = p.ringZ + Math.sin(ang * 2) * 0.12;
      sx = sx * (1 - ringMix) + rx * ringMix;
      sy = sy * (1 - ringMix) + ry * ringMix;
      sz = sz * (1 - ringMix) + rz * ringMix;
    }

    const x1 = sx * cosY - sz * sinY;
    const z1 = sx * sinY + sz * cosY;
    const y2 = sy * cosX - z1 * sinX;
    const z2 = sy * sinX + z1 * cosX;

    const depthScale = fov / (fov + z2 + 0.4);
    out.x[i] = cx + (x1 + shakeX) * baseRadius * depthScale;
    out.y[i] = cy + (y2 + shakeY) * baseRadius * depthScale;
    out.r[i] = Math.max(0.8, p.size * depthScale * (0.76 + lvl * 0.28));

    // Upstream voiceorbs depth-squared alpha curve: front particles glow brightly
    // while back-hemisphere particles recede softly without any background disc.
    const depth = Math.max(0, Math.min(1, (1.35 - z2) / 2.65));
    const depthAlpha = Math.max(0.1, Math.min(1, (0.12 + depth * depth * 0.82) * stateParams.opacity));
    const alphaIdx = Math.max(0, Math.min(MOBILE_ALPHA_BUCKETS - 1, Math.floor(depthAlpha * (MOBILE_ALPHA_BUCKETS - 1))));
    out.bucket[i] = p.toneIdx * MOBILE_ALPHA_BUCKETS + alphaIdx;
  }
}

// ─── Mobile PCM16 Audio DSP Utilities ────────────────────────────────────────

/** Computes normalized RMS amplitude in [0, 1] from raw little-endian PCM16 samples. */
export function computePcm16Rms(pcmBytes: Uint8Array): number {
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  if (sampleCount <= 0) return 0;
  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const s = view.getInt16(i * 2, true) / 32768;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / sampleCount);
  return Math.min(1, rms * 4.2);
}

/**
 * Downmixes and resamples raw little-endian PCM16 from hardware sampleRate/channels
 * (e.g. Android 48 kHz mono/stereo) to HUMAIN's exact 16 kHz mono PCM16 LE contract.
 */
export function resamplePcm16ToMono16k(
  pcmBytes: Uint8Array,
  srcSampleRate: number,
  srcChannels = 1,
): Uint8Array {
  const ch = Math.max(1, Math.floor(srcChannels));
  const totalFrames = Math.floor(pcmBytes.byteLength / (2 * ch));
  if (totalFrames <= 0) return new Uint8Array(0);
  if (srcSampleRate === 16_000 && ch === 1) {
    const even = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
    return pcmBytes.subarray(0, even);
  }

  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, totalFrames * 2 * ch);
  const ratio = srcSampleRate / 16_000;
  const outFrames = Math.max(1, Math.floor(totalFrames / ratio));
  const out = new Uint8Array(outFrames * 2);
  const outView = new DataView(out.buffer);

  for (let o = 0; o < outFrames; o += 1) {
    const start = Math.floor(o * ratio);
    const end = Math.min(totalFrames, Math.max(start + 1, Math.floor((o + 1) * ratio)));
    let acc = 0;
    let count = 0;
    for (let f = start; f < end; f += 1) {
      let frameSum = 0;
      for (let c = 0; c < ch; c += 1) {
        frameSum += view.getInt16((f * ch + c) * 2, true);
      }
      acc += frameSum / ch;
      count += 1;
    }
    const val = Math.max(-32768, Math.min(32767, Math.round(acc / Math.max(1, count))));
    outView.setInt16(o * 2, val, true);
  }
  return out;
}

/** Builds a canonical RIFF/WAVE mono 16-bit PCM file from raw PCM16 LE bytes. */
export function encodePcm16MonoWav(pcm16: Uint8Array, sampleRate = 24_000): Uint8Array {
  const dataBytes = pcm16.byteLength - (pcm16.byteLength % 2);
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      wav[offset + i] = str.charCodeAt(i);
    }
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  wav.set(pcm16.subarray(0, dataBytes), 44);
  return wav;
}

/**
 * Extracts per-window normalized RMS amplitude (e.g. every 40 ms) from raw
 * 24 kHz mono PCM16 bytes so `ParticlesOrb` reacts in lockstep with real
 * Nebula TTS playback (`player.currentTime`).
 */
export function buildPcm16AmplitudeEnvelope(
  pcm16: Uint8Array,
  sampleRate = 24_000,
  windowMs = 40,
): Float32Array {
  const samplesPerWindow = Math.max(1, Math.floor((sampleRate * windowMs) / 1000));
  const totalSamples = Math.floor(pcm16.byteLength / 2);
  if (totalSamples <= 0) return new Float32Array(0);
  const windows = Math.max(1, Math.ceil(totalSamples / samplesPerWindow));
  const env = new Float32Array(windows);
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, totalSamples * 2);

  for (let w = 0; w < windows; w += 1) {
    const start = w * samplesPerWindow;
    const end = Math.min(totalSamples, start + samplesPerWindow);
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      const s = view.getInt16(i * 2, true) / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    env[w] = Math.min(1, rms * 4.5);
  }
  return env;
}

export interface MobileTranscriptEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  isFinal: boolean;
}

/** Deduplicated live transcript upsert by `(role, turnId)` for Mobile voice UI. */
export function upsertMobileTranscript(
  entries: MobileTranscriptEntry[],
  incoming: { role: 'user' | 'assistant'; turnId: string; text: string; isFinal: boolean },
): MobileTranscriptEntry[] {
  const cleaned = incoming.text.trim();
  if (!cleaned) return entries;
  const key = `${incoming.role}:${incoming.turnId}`;
  const idx = entries.findIndex((e) => e.id === key);
  if (idx !== -1) {
    const next = [...entries];
    next[idx] = { id: key, role: incoming.role, text: cleaned, isFinal: incoming.isFinal };
    return next;
  }
  if (incoming.isFinal && incoming.role === 'user') {
    const lastIdx = entries.length - 1;
    if (lastIdx >= 0 && entries[lastIdx]!.role === 'user' && !entries[lastIdx]!.isFinal) {
      const next = [...entries];
      next[lastIdx] = { id: key, role: 'user', text: cleaned, isFinal: true };
      return next;
    }
  }
  return [...entries.slice(-39), { id: key, role: incoming.role, text: cleaned, isFinal: incoming.isFinal }];
}

/**
 * Applies a short linear fade-in/fade-out (default 4 ms) to PCM16 mono bytes
 * so progressive streaming WAV clip boundaries never click or pop.
 */
export function applyPcm16EdgeFade(
  pcm16: Uint8Array,
  sampleRate = 24_000,
  fadeMs = 4,
): Uint8Array {
  const evenBytes = pcm16.byteLength - (pcm16.byteLength % 2);
  const out = new Uint8Array(evenBytes);
  out.set(pcm16.subarray(0, evenBytes));
  const totalSamples = evenBytes / 2;
  if (totalSamples < 8) return out;

  const fadeSamples = Math.min(
    Math.floor(totalSamples / 4),
    Math.max(1, Math.floor((sampleRate * fadeMs) / 1000)),
  );
  const view = new DataView(out.buffer);
  for (let i = 0; i < fadeSamples; i += 1) {
    const gain = (i + 1) / (fadeSamples + 1);
    const head = Math.round(view.getInt16(i * 2, true) * gain);
    view.setInt16(i * 2, head, true);

    const tailIdx = totalSamples - 1 - i;
    const tail = Math.round(view.getInt16(tailIdx * 2, true) * gain);
    view.setInt16(tailIdx * 2, tail, true);
  }
  return out;
}

/**
 * Slices a single even-aligned PCM16 chunk of `targetBytes` from the front of
 * `pending` (mutating `pending` in place and leaving any remainder intact), or
 * returns `null` when fewer than `targetBytes` are currently buffered.
 */
export function takeProgressivePcmChunk(
  pending: Uint8Array[],
  targetBytes: number,
): Uint8Array | null {
  const alignedTarget = Math.max(2, targetBytes - (targetBytes % 2));
  let total = 0;
  for (const chunk of pending) total += chunk.byteLength;
  if (total < alignedTarget) return null;

  const out = new Uint8Array(alignedTarget);
  let written = 0;
  while (written < alignedTarget && pending.length > 0) {
    const head = pending[0]!;
    const need = alignedTarget - written;
    if (head.byteLength <= need) {
      out.set(head, written);
      written += head.byteLength;
      pending.shift();
    } else {
      out.set(head.subarray(0, need), written);
      pending[0] = head.subarray(need);
      written += need;
    }
  }
  return out;
}

export interface MobileAudioSegment {
  index: number;
  text: string;
}

export interface MobileSpokenProgress {
  turnId: string;
  activeSegmentIndex: number;
  segments: MobileAudioSegment[];
  audioDone: boolean;
}

/**
 * Splits a live assistant reply into the already-speaking prefix (`spoken`)
 * and the arrived-and-queued remainder (`queued`) without ever delaying text.
 */
export function splitMobileSpokenTranscript(
  fullText: string,
  segments: readonly MobileAudioSegment[],
  activeSegmentIndex: number,
  audioDone = false,
): { spoken: string; queued: string } {
  if (!fullText) return { spoken: '', queued: '' };
  if (audioDone) return { spoken: fullText, queued: '' };
  if (activeSegmentIndex < 0) return { spoken: '', queued: fullText };

  const reached = segments
    .filter((s) => s.index <= activeSegmentIndex)
    .sort((a, b) => a.index - b.index);
  if (reached.length === 0) return { spoken: '', queued: fullText };

  let cursor = 0;
  let matchedChars = 0;
  for (const seg of reached) {
    const cleanSeg = seg.text.trim();
    if (!cleanSeg) continue;
    const direct = fullText.indexOf(cleanSeg, cursor);
    if (direct !== -1) {
      cursor = direct + cleanSeg.length;
    } else {
      const lead = cleanSeg.slice(0, Math.min(cleanSeg.length, 18)).trim();
      const near = lead.length >= 4 ? fullText.indexOf(lead, cursor) : -1;
      if (near !== -1) {
        cursor = Math.min(fullText.length, near + cleanSeg.length);
      } else {
        matchedChars += cleanSeg.length + 1;
        cursor = Math.min(fullText.length, Math.max(cursor, matchedChars));
      }
    }
  }
  while (cursor < fullText.length && /[\s.!؟?,،؛:]/.test(fullText[cursor]!)) {
    cursor += 1;
  }
  return {
    spoken: fullText.slice(0, cursor),
    queued: fullText.slice(cursor),
  };
}

/** Localized human-readable label while a web search or other agent tool runs. */
export function formatMobileVoiceToolStatus(toolName: string | null | undefined, isAr: boolean): string {
  const n = (toolName ?? '').toLowerCase();
  if (/(search|tavily|exa|google|bing|duckduckgo|perplexity|web_search)/.test(n)) {
    return isAr ? 'يبحث على الويب…' : 'Searching the web…';
  }
  if (/(fetch|browse|browser|open_url|scrape|crawl|http)/.test(n)) {
    return isAr ? 'يتصفح الويب…' : 'Browsing the web…';
  }
  if (/(bash|shell|terminal|exec|command|code|file|read|write|edit)/.test(n)) {
    return isAr ? 'ينفذ مهمة…' : 'Running a task…';
  }
  return isAr ? 'يستخدم أداة…' : 'Working…';
}
