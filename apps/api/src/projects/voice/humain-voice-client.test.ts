/**
 * Unit + local Socket.IO v4 WebSocket server tests for HUMAIN Voice integration
 * and the Kortix live voice call bridge (framing, headers, Arabic/English
 * speech sanitization, error mapping, concurrency locks, and one-time tickets).
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  HUMAIN_TTS_SAMPLE_RATE,
  bytesToUuid,
  classifyHumainError,
  clearHumainVoiceCache,
  connectHumainSocket,
  createHumainRealtimeAsrStream,
  decodeTtsAudioFrame,
  encodeAudioStreamFrame,
  encodePcm16MonoWav,
  listHumainVoices,
  pickDefaultHumainVoice,
  sanitizeTextForSpeech,
  splitIntoSpeechChunks,
  synthesizeHumainSpeechWav,
  uuidToBytes,
  type HumainTranscriptionEvent,
} from './humain-voice-client';
import {
  checkVoiceStartRateLimit,
  consumeVoiceWsTicket,
  createVoiceCall,
  endVoiceCall,
  extractAssistantTextFromBlocks,
  getActiveVoiceCall,
  resetVoiceBridgeStateForTests,
} from './session-voice-bridge';

describe('HUMAIN Voice binary framing & text sanitization', () => {
  test('encodes audio_stream binary header and enforces even PCM16 length', () => {
    const streamId = '12ab34cd-56ef-4890-92ab-34cd56ef7890';
    // Odd byte count (5) must truncate to 4 bytes per HUMAIN contract.
    const pcm = new Uint8Array([1, 2, 3, 4, 5]);
    const frame = encodeAudioStreamFrame({
      streamId,
      isStart: true,
      isFinal: false,
      language: 'codeswitch',
      pcm16: pcm,
    });
    expect(frame.byteLength).toBe(18 + 4);
    expect(bytesToUuid(frame.subarray(0, 16))).toBe(streamId);
    expect(frame[16]).toBe(1); // bit 0 = is_start
    expect(frame[17]).toBe(2); // codeswitch = 2
    expect(Array.from(frame.subarray(18))).toEqual([1, 2, 3, 4]);
  });

  test('decodes tts_audio binary frame and builds canonical 24 kHz mono RIFF/WAVE', () => {
    const reqId = '7f51f2c2-e7bc-41c8-a850-f848df2ddfc8';
    const raw = new Uint8Array(17 + 4);
    raw.set(uuidToBytes(reqId), 0);
    raw[16] = 1; // end_of_stream
    raw.set([0x10, 0x00, 0x20, 0x00], 17);

    const decoded = decodeTtsAudioFrame(raw);
    expect(decoded).not.toBeNull();
    expect(decoded!.id).toBe(reqId);
    expect(decoded!.endOfStream).toBe(true);
    expect(Array.from(decoded!.pcm16)).toEqual([0x10, 0x00, 0x20, 0x00]);

    const wav = encodePcm16MonoWav(decoded!.pcm16, HUMAIN_TTS_SAMPLE_RATE);
    expect(wav.byteLength).toBe(44 + 4);
    expect(Buffer.from(wav.subarray(0, 4)).toString('ascii')).toBe('RIFF');
    expect(Buffer.from(wav.subarray(8, 12)).toString('ascii')).toBe('WAVE');
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint32(40, true)).toBe(4);
  });

  test('sanitizes markdown/code blocks and chunks bilingual Arabic + English text', () => {
    const md = [
      '## ملخص سريع',
      'تم فحص `apps/api` بنجاح! See [details](https://example.com/x).',
      '```ts\nconst secret = 123;\n```',
      'هل تريد المتابعة الآن؟ Ready to proceed.',
    ].join('\n');
    const clean = sanitizeTextForSpeech(md);
    expect(clean).toContain('ملخص سريع');
    expect(clean).toContain('Ready to proceed.');
    expect(clean).not.toContain('```');
    expect(clean).not.toContain('https://example.com');
    expect(sanitizeTextForSpeech('... ؟؟ ---')).toBe('');

    const chunks = splitIntoSpeechChunks(`${'مرحبا بالعالم. '.repeat(25)}Hello world.`, 120);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect([...chunk].length).toBeLessThanOrEqual(120);
    }
  });

  test('classifies HUMAIN structured error codes accurately', () => {
    expect(classifyHumainError({ code: 'CREDITS_EXHAUSTED', message: 'insufficient credits', retryable: false }))
      .toMatchObject({ httpStatus: 402, retryable: false });
    expect(classifyHumainError({ code: 'CONCURRENCY_LIMIT_EXCEEDED', retry_after_seconds: 7, retryable: true }))
      .toMatchObject({ httpStatus: 429, retryable: true, retryAfterSeconds: 7 });
    expect(classifyHumainError({ code: 'BILLING_AUTHORIZATION_UNAVAILABLE', retryable: true }))
      .toMatchObject({ httpStatus: 503, retryable: true });
    expect(classifyHumainError({ code: 'AUTH_UNAUTHORIZED', retryable: false }))
      .toMatchObject({ httpStatus: 503, retryable: false });
    expect(classifyHumainError({ code: 'ASR_STREAM_EXPIRED', reason: 'audio_inactivity', retry_scope: 'new_stream', retryable: true }))
      .toMatchObject({ httpStatus: 408, retryable: true, retryScope: 'new_stream' });
  });
});

describe('HUMAIN Voice Socket.IO v4 wire protocol against mock server', () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl = '';
  let capturedApiKey = '';
  let capturedOrigin = '';
  let capturedTtsPayload: Record<string, unknown> | null = null;
  let seenPongs = 0;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        capturedApiKey = req.headers.get('x-api-key') ?? '';
        capturedOrigin = req.headers.get('origin') ?? '';
        const upgraded = srv.upgrade(req, { data: { expectingBinaryFor: null as string | null } });
        if (upgraded) return undefined;
        return new Response('upgrade required', { status: 426 });
      },
      websocket: {
        open(ws) {
          ws.send('0{"sid":"mock-sid","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
        },
        message(ws: any, msg) {
          if (typeof msg === 'string') {
            if (msg === '40') {
              ws.send('40{"sid":"sio-mock"}');
              // Test Engine.IO ping -> pong
              ws.send('2');
              return;
            }
            if (msg === '3') {
              seenPongs += 1;
              return;
            }
            if (msg.startsWith('42')) {
              const [event, payload] = JSON.parse(msg.slice(2)) as [string, Record<string, unknown>];
              if (event === 'tts_voice_list') {
                ws.send(
                  `42${JSON.stringify([
                    'tts_voice_list_result',
                    [
                      {
                        id: 'af52a907-1086-46f7-8f5d-72317875d7bd',
                        label: 'mul_youssef',
                        profile: {
                          speaker: { gender: 'male', dialect: 'arz' },
                          languages: ['ar', 'en'],
                          emotions: ['neutral', 'happy', 'whisper'],
                          styles: ['conversational'],
                        },
                      },
                    ],
                  ])}`,
                );
              } else if (event === 'tts') {
                capturedTtsPayload = payload;
                const reqId = String(payload.id);
                const chunk1 = new Uint8Array(17 + 4);
                chunk1.set(uuidToBytes(reqId), 0);
                chunk1[16] = 0;
                chunk1.set([1, 0, 2, 0], 17);
                ws.send('451-["tts_audio",{"_placeholder":true,"num":0}]');
                ws.send(chunk1);

                const chunk2 = new Uint8Array(17 + 4);
                chunk2.set(uuidToBytes(reqId), 0);
                chunk2[16] = 1; // end_of_stream
                chunk2.set([3, 0, 4, 0], 17);
                ws.send('451-["tts_audio",{"_placeholder":true,"num":0}]');
                ws.send(chunk2);
              }
              return;
            }
            if (msg.startsWith('451-')) {
              ws.data.expectingBinaryFor = 'audio_stream';
              return;
            }
            return;
          }
          if (ws.data.expectingBinaryFor === 'audio_stream') {
            ws.data.expectingBinaryFor = null;
            const bytes = msg instanceof Uint8Array ? msg : new Uint8Array(msg);
            const streamId = bytesToUuid(bytes.subarray(0, 16));
            const flags = bytes[16]!;
            const isFinal = (flags & 2) === 2;
            ws.send(
              `42${JSON.stringify([
                'transcription_result',
                {
                  id: streamId,
                  seq: isFinal ? 2 : 1,
                  transcription: isFinal ? 'مرحبا Kortix' : 'مرحبا',
                  words: [],
                  is_final: isFinal,
                  is_speech_final: isFinal,
                },
              ])}`,
            );
          }
        },
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    clearHumainVoiceCache();
    server.stop(true);
  });

  test('authenticates with x-api-key + Origin, lists voices, streams ASR + Nebula TTS binary chunks with emotion', async () => {
    clearHumainVoiceCache();
    const cfg = {
      apiKey: 'test-synthetic-server-key',
      apiUrl: baseUrl,
      apiPath: '/socket.io',
      origin: baseUrl,
    };

    const socket = await connectHumainSocket(cfg);
    try {
      expect(capturedApiKey).toBe('test-synthetic-server-key');
      expect(capturedOrigin).toBe(baseUrl);

      const voices = await listHumainVoices(socket, cfg);
      expect(voices).toHaveLength(1);
      expect(voices[0]!.label).toBe('mul_youssef');
      expect(pickDefaultHumainVoice(voices)).toBe('af52a907-1086-46f7-8f5d-72317875d7bd');

      // Realtime ASR stream test
      const events: HumainTranscriptionEvent[] = [];
      const done = new Promise<void>((resolve) => {
        const asr = createHumainRealtimeAsrStream({
          socket,
          language: 'codeswitch',
          onTranscript: (ev) => {
            events.push(ev);
            if (ev.is_final) {
              asr.dispose();
              resolve();
            }
          },
          onError: () => {},
        });
        asr.sendAudio(new Uint8Array(64));
        asr.finishUtterance();
      });
      await done;
      expect(events.map((e) => [e.transcription, e.is_final])).toEqual([
        ['مرحبا', false],
        ['مرحبا Kortix', true],
      ]);

      // Nebula TTS binary stream -> WAV with generation_config.emotion
      const synth = await synthesizeHumainSpeechWav({
        socket,
        text: 'أهلا بك في Kortix',
        voiceId: voices[0]!.id,
        emotion: 'happy',
      });
      expect(synth.pcmBytes).toBe(8);
      expect(synth.wav.byteLength).toBe(44 + 8);
      expect(capturedTtsPayload?.generation_config).toEqual({ emotion: 'happy' });
      expect(seenPongs).toBeGreaterThanOrEqual(1);
    } finally {
      socket.close();
    }
  });
});

describe('Voice call concurrency lock, one-time ticket, rate limit & block extraction', () => {
  afterEach(() => {
    resetVoiceBridgeStateForTests();
  });

  const dummyLoaded = {
    userId: 'user-1',
    row: { accountId: 'acct-1' },
  } as unknown as Parameters<typeof createVoiceCall>[0]['loaded'];

  test('enforces single active call lock, constant-time single-use ticket, and clean teardown', () => {
    const first = createVoiceCall({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      accountId: 'acct-1',
      userId: 'user-1',
      agentName: 'Mykortix',
      language: 'codeswitch',
      voices: [],
      loaded: dummyLoaded,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    // Duplicate concurrent call is refused with VOICE_CALL_ALREADY_ACTIVE
    const dup = createVoiceCall({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      accountId: 'acct-1',
      userId: 'user-1',
      agentName: 'Mykortix',
      language: 'codeswitch',
      voices: [],
      loaded: dummyLoaded,
    });
    expect(dup).toEqual({
      ok: false,
      code: 'VOICE_CALL_ALREADY_ACTIVE',
      activeCallId: first.value.call.callId,
    });

    // Wrong ticket rejected
    expect(consumeVoiceWsTicket(first.value.call.callId, 'wrong-ticket')).toBeNull();
    // Valid ticket accepted ONCE
    expect(consumeVoiceWsTicket(first.value.call.callId, first.value.ticket)?.callId).toBe(first.value.call.callId);
    // Replay of same ticket rejected
    expect(consumeVoiceWsTicket(first.value.call.callId, first.value.ticket)).toBeNull();

    // Ending releases the lock
    expect(endVoiceCall(first.value.call.callId)).toBe(true);
    expect(getActiveVoiceCall(first.value.call.callId)).toBeNull();
  });

  test('rate-limits excessive voice start bursts per user', () => {
    const now = 1_700_000_000_000;
    for (let i = 0; i < 12; i += 1) {
      expect(checkVoiceStartRateLimit('burst-user', now).allowed).toBe(true);
    }
    const blocked = checkVoiceStartRateLimit('burst-user', now);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });

  test('extractAssistantTextFromBlocks excludes reasoning and tool_call blocks', () => {
    const extracted = extractAssistantTextFromBlocks([
      { id: 'b1', type: 'reasoning', text: 'internal chain of thought' },
      { id: 'b2', type: 'tool_call', name: 'bash' },
      { id: 'b3', type: 'text', text: 'Done checking the repository.' },
    ]);
    expect(extracted.text).toBe('Done checking the repository.');
    expect([...extracted.textBlockIds]).toEqual(['b3']);
  });
});
