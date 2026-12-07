import { describe, expect, test } from 'bun:test';
import {
  MOBILE_ORB_STATES,
  MOBILE_PARTICLE_COUNT,
  MOBILE_TONE_BUCKETS,
  applyPcm16EdgeFade,
  blendMobileOrbParams,
  buildPcm16AmplitudeEnvelope,
  computePcm16Rms,
  createMobileFibonacciParticles,
  createProjectedOrbBuffers,
  encodePcm16MonoWav,
  formatMobileVoiceToolStatus,
  projectMobileOrbFrame,
  resamplePcm16ToMono16k,
  splitMobileSpokenTranscript,
  takeProgressivePcmChunk,
  upsertMobileTranscript,
} from './orb-math';

describe('Mobile ParticlesOrb 3D Fibonacci projection & audio reactivity', () => {
  test('generates 720 unit-sphere Fibonacci particles with 6 gradient tones and distinct ring scatter targets', () => {
    const particles = createMobileFibonacciParticles();
    expect(particles).toHaveLength(MOBILE_PARTICLE_COUNT);
    const seenTones = new Set<number>();
    for (const p of particles) {
      const len = Math.sqrt(p.bx * p.bx + p.by * p.by + p.bz * p.bz);
      expect(Math.abs(len - 1)).toBeLessThan(1e-5);
      expect(p.toneIdx).toBeGreaterThanOrEqual(0);
      expect(p.toneIdx).toBeLessThan(MOBILE_TONE_BUCKETS);
      seenTones.add(p.toneIdx);
    }
    expect(seenTones.size).toBe(MOBILE_TONE_BUCKETS);
  });

  test('audioLevel expands projected particle spread and connecting ringBlend changes geometry', () => {
    const particles = createMobileFibonacciParticles(120);
    const quiet = createProjectedOrbBuffers(120);
    const loud = createProjectedOrbBuffers(120);
    const connecting = createProjectedOrbBuffers(120);

    projectMobileOrbFrame({
      particles,
      stateParams: { ...MOBILE_ORB_STATES.speaking },
      size: 252,
      time: 1.5,
      rotY: 0.4,
      rotX: 0.28,
      audioLevel: 0,
      out: quiet,
    });
    projectMobileOrbFrame({
      particles,
      stateParams: { ...MOBILE_ORB_STATES.speaking },
      size: 252,
      time: 1.5,
      rotY: 0.4,
      rotX: 0.28,
      audioLevel: 0.9,
      out: loud,
    });
    projectMobileOrbFrame({
      particles,
      stateParams: { ...MOBILE_ORB_STATES.connecting },
      size: 252,
      time: 1.5,
      rotY: 0.4,
      rotX: 0.28,
      audioLevel: 0,
      out: connecting,
    });

    const meanDist = (buf: typeof quiet) => {
      let sum = 0;
      for (let i = 0; i < 120; i += 1) {
        sum += Math.hypot(buf.x[i]! - 126, buf.y[i]! - 126);
      }
      return sum / 120;
    };

    expect(meanDist(loud)).toBeGreaterThan(meanDist(quiet));
    expect(Math.abs(meanDist(connecting) - meanDist(quiet))).toBeGreaterThan(1);

    const cur = { ...MOBILE_ORB_STATES.idle };
    blendMobileOrbParams(cur, MOBILE_ORB_STATES.speaking, 0.5);
    expect(cur.swirl).toBeCloseTo((MOBILE_ORB_STATES.idle.swirl + MOBILE_ORB_STATES.speaking.swirl) / 2, 5);
  });
});

describe('Mobile PCM16 DSP: resampler, RMS, WAV header & envelope', () => {
  test('resamples 48 kHz stereo PCM16 down to 16 kHz mono and measures RMS accurately', () => {
    const srcRate = 48_000;
    const frames = 480; // 10 ms -> 160 output frames at 16 kHz
    const stereo = new Uint8Array(frames * 4);
    const view = new DataView(stereo.buffer);
    for (let i = 0; i < frames; i += 1) {
      const sample = Math.round(Math.sin((i / frames) * Math.PI * 8) * 16_000);
      view.setInt16(i * 4, sample, true);
      view.setInt16(i * 4 + 2, sample, true);
    }

    const mono16k = resamplePcm16ToMono16k(stereo, srcRate, 2);
    expect(mono16k.byteLength).toBe(160 * 2);
    expect(computePcm16Rms(mono16k)).toBeGreaterThan(0.2);
    expect(computePcm16Rms(new Uint8Array(320))).toBe(0);

    const wav = encodePcm16MonoWav(mono16k, 24_000);
    expect(wav.byteLength).toBe(44 + mono16k.byteLength);
    expect(Buffer.from(wav.subarray(0, 4)).toString('ascii')).toBe('RIFF');
    expect(Buffer.from(wav.subarray(8, 12)).toString('ascii')).toBe('WAVE');

    const env = buildPcm16AmplitudeEnvelope(mono16k, 16_000, 5);
    expect(env.length).toBe(2);
    expect(env[0]!).toBeGreaterThan(0.2);
  });

  test('deduplicates partial and final user/assistant transcript updates without mixing', () => {
    let list = upsertMobileTranscript([], { role: 'user', turnId: 'asr_1', text: 'مرحبا', isFinal: false });
    expect(list).toHaveLength(1);
    expect(list[0]!.isFinal).toBe(false);

    // Final user turn promotes trailing provisional user line in place
    list = upsertMobileTranscript(list, { role: 'user', turnId: 'turn_1', text: 'مرحبا كيف الحال؟', isFinal: true });
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({ id: 'user:turn_1', role: 'user', text: 'مرحبا كيف الحال؟', isFinal: true });

    // Streaming assistant reply updates same entry in place
    list = upsertMobileTranscript(list, { role: 'assistant', turnId: 'turn_1', text: 'أهلاً', isFinal: false });
    list = upsertMobileTranscript(list, { role: 'assistant', turnId: 'turn_1', text: 'أهلاً بك، كيف أساعدك؟', isFinal: true });
    expect(list).toHaveLength(2);
    expect(list[1]).toEqual({ id: 'assistant:turn_1', role: 'assistant', text: 'أهلاً بك، كيف أساعدك؟', isFinal: true });
  });

  test('slices progressive PCM16 chunks in exact FIFO order without losing or duplicating bytes and smooths edges', () => {
    const a = new Uint8Array(6_000).fill(1);
    const b = new Uint8Array(10_000).fill(2);
    const pending: Uint8Array[] = [a];
    expect(takeProgressivePcmChunk(pending, 14_400)).toBeNull();

    pending.push(b);
    const first = takeProgressivePcmChunk(pending, 14_400);
    expect(first).not.toBeNull();
    expect(first!.byteLength).toBe(14_400);
    expect(first![0]).toBe(1);
    expect(first![5999]).toBe(1);
    expect(first![6000]).toBe(2);
    // Exact remainder (16,000 - 14,400 = 1,600 bytes) stays queued
    expect(pending).toHaveLength(1);
    expect(pending[0]!.byteLength).toBe(1_600);

    // Edge fade tapers head & tail while keeping middle intact
    const tone = new Uint8Array(2_000);
    const view = new DataView(tone.buffer);
    for (let i = 0; i < 1_000; i += 1) view.setInt16(i * 2, 10_000, true);
    const faded = applyPcm16EdgeFade(tone, 24_000, 4);
    const fView = new DataView(faded.buffer);
    expect(fView.getInt16(0, true)).toBeLessThan(1_000);
    expect(fView.getInt16(500 * 2, true)).toBe(10_000);
    expect(fView.getInt16(999 * 2, true)).toBeLessThan(1_000);
  });

  test('splits mobile spoken vs queued transcript and formats web search tool statuses', () => {
    const full = 'أهلاً بك، وجدت النتيجة المطلوبة الآن.';
    const segs = [
      { index: 0, text: 'أهلاً بك،' },
      { index: 1, text: 'وجدت النتيجة المطلوبة الآن.' },
    ];
    expect(splitMobileSpokenTranscript(full, segs, -1, false)).toEqual({ spoken: '', queued: full });
    const at0 = splitMobileSpokenTranscript(full, segs, 0, false);
    expect(at0.spoken.trim()).toBe('أهلاً بك،');
    expect(at0.queued.trim()).toBe('وجدت النتيجة المطلوبة الآن.');
    expect(splitMobileSpokenTranscript(full, segs, 0, true)).toEqual({ spoken: full, queued: '' });

    expect(formatMobileVoiceToolStatus('web_search', true)).toBe('يبحث على الويب…');
    expect(formatMobileVoiceToolStatus('web_search', false)).toBe('Searching the web…');
    expect(formatMobileVoiceToolStatus('open_url', false)).toBe('Browsing the web…');
  });
});
