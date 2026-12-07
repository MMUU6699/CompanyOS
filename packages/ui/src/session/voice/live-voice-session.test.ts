import { describe, expect, test } from 'bun:test';
import {
  PARTICLES_ORB_STATES,
  blendOrbParams,
  createFibonacciParticles,
} from './particles-orb';
import {
  formatWebVoiceToolStatus,
  localizeWebVoiceError,
  mapPhaseToOrbState,
  splitSpokenTranscript,
  upsertLiveTranscript,
} from './use-live-voice-session';

describe('Web Live Voice ParticlesOrb & session transcript reducer', () => {
  test('maps every live voice phase and mute state cleanly to ParticlesOrb states', () => {
    expect(mapPhaseToOrbState('connecting', false)).toBe('connecting');
    expect(mapPhaseToOrbState('reconnecting', false)).toBe('connecting');
    expect(mapPhaseToOrbState('listening', false)).toBe('listening');
    expect(mapPhaseToOrbState('listening', true)).toBe('idle');
    expect(mapPhaseToOrbState('thinking', false)).toBe('thinking');
    expect(mapPhaseToOrbState('speaking', false)).toBe('speaking');
    expect(mapPhaseToOrbState('permission_denied', false)).toBe('error');
    expect(mapPhaseToOrbState('error', false)).toBe('error');
    expect(mapPhaseToOrbState('ended', false)).toBe('disabled');
  });

  test('creates 720 deterministic Fibonacci sphere particles across 6 gradient tones and blends state params', () => {
    const a = createFibonacciParticles(720);
    const b = createFibonacciParticles(720);
    expect(a).toHaveLength(720);
    expect(a[10]!.bx).toBe(b[10]!.bx);
    const tones = new Set(a.map((p) => p.toneIdx));
    expect(tones.size).toBe(6);

    const cur = { ...PARTICLES_ORB_STATES.connecting };
    blendOrbParams(cur, PARTICLES_ORB_STATES.listening, 1);
    expect(cur.ringBlend).toBe(0);
    expect(cur.ripple).toBe(PARTICLES_ORB_STATES.listening.ripple);
  });

  test('localizes Web voice timeout and audio errors cleanly in Arabic and English', () => {
    expect(localizeWebVoiceError('AGENT_TURN_TIMEOUT', 'Timed out.', true)).toContain('استغرق المساعد');
    expect(localizeWebVoiceError('TTS_FAILED', 'TTS failed.', true)).toContain('تعذر توليد الصوت');
    expect(localizeWebVoiceError('AGENT_TURN_TIMEOUT', 'Timed out.', false)).toBe('Timed out.');
  });

  test('deduplicates partial and final transcript updates across Arabic & English turns', () => {
    let entries = upsertLiveTranscript([], {
      role: 'user',
      turnId: 'asr_a',
      text: 'Hello كيف',
      isFinal: false,
    });
    entries = upsertLiveTranscript(entries, {
      role: 'user',
      turnId: 'turn_1',
      text: 'Hello كيف أتحقق من السيرفر؟',
      isFinal: true,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.isFinal).toBe(true);

    entries = upsertLiveTranscript(entries, {
      role: 'assistant',
      turnId: 'turn_1',
      text: 'Checking now',
      isFinal: false,
    });
    entries = upsertLiveTranscript(entries, {
      role: 'assistant',
      turnId: 'turn_1',
      text: 'Checking now — everything is healthy.',
      isFinal: true,
    });
    expect(entries).toHaveLength(2);
    expect(entries[1]!.text).toBe('Checking now — everything is healthy.');
  });

  test('splits arrived-and-queued assistant text vs currently spoken segments accurately', () => {
    const full = 'أهلاً بك يا صديقي، تم فحص الموقع بنجاح. هل تريد المتابعة؟';
    const segments = [
      { index: 0, text: 'أهلاً بك يا صديقي،' },
      { index: 1, text: 'تم فحص الموقع بنجاح.' },
      { index: 2, text: 'هل تريد المتابعة؟' },
    ];

    // Before playback starts, full text is visible immediately as queued.
    expect(splitSpokenTranscript(full, segments, -1, false)).toEqual({
      spoken: '',
      queued: full,
    });

    // When segment 0 begins audible playback, only segment 0 is marked spoken.
    const at0 = splitSpokenTranscript(full, segments, 0, false);
    expect(at0.spoken.trim()).toBe('أهلاً بك يا صديقي،');
    expect(at0.queued.trim()).toBe('تم فحص الموقع بنجاح. هل تريد المتابعة؟');

    // When segment 1 begins audible playback, segments 0 + 1 are spoken.
    const at1 = splitSpokenTranscript(full, segments, 1, false);
    expect(at1.spoken.trim()).toBe('أهلاً بك يا صديقي، تم فحص الموقع بنجاح.');
    expect(at1.queued.trim()).toBe('هل تريد المتابعة؟');

    // Once audio finishes, entire reply is spoken with zero queued remainder.
    expect(splitSpokenTranscript(full, segments, 1, true)).toEqual({
      spoken: full,
      queued: '',
    });
  });

  test('formats web search and tool statuses cleanly in Arabic and English', () => {
    expect(formatWebVoiceToolStatus('web_search', true)).toBe('يبحث على الويب…');
    expect(formatWebVoiceToolStatus('web_search', false)).toBe('Searching the web…');
    expect(formatWebVoiceToolStatus('fetch_url', true)).toBe('يتصفح الويب…');
    expect(formatWebVoiceToolStatus('bash', false)).toBe('Running a task…');
    expect(formatWebVoiceToolStatus(null, true)).toBe('يستخدم أداة…');
  });
});
