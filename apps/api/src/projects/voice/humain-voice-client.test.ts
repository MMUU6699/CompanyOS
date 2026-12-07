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
  VoiceTurnError,
  checkVoiceStartRateLimit,
  consumeSessionVoiceStream,
  consumeVoiceWsTicket,
  createVoiceCall,
  endVoiceCall,
  extractAssistantTextFromBlocks,
  extractNextSpeechChunk,
  extractToolActivityFromBlocks,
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

  test('extractAssistantTextFromBlocks excludes reasoning, tool_call, and synthetic blocks', () => {
    const extracted = extractAssistantTextFromBlocks([
      { id: 'b1', type: 'reasoning', text: 'internal chain of thought' },
      { id: 'b2', type: 'tool_call', name: 'bash' },
      { id: 'b3', type: 'text', text: 'Done checking the repository.' },
      { id: 'b4', type: 'text', text: 'internal harness note', synthetic: true },
    ]);
    expect(extracted.text).toBe('Done checking the repository.');
    expect([...extracted.textBlockIds]).toEqual(['b3']);
    expect([...extracted.excludedBlockIds]).toEqual(['b1', 'b2', 'b4']);
  });
});

describe('HUMAIN Realtime ASR stream UUID lifecycle & language switch invariants', () => {
  type SentFrame = { streamId: string; isStart: boolean; isFinal: boolean; langByte: number; pcmBytes: number };

  function makeFakeSocket() {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const frames: SentFrame[] = [];
    const socket = {
      isConnected: true,
      on(event: string, fn: (payload: unknown) => void) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(fn);
        return () => set?.delete(fn);
      },
      emitBinary(_event: string, raw: Uint8Array) {
        frames.push({
          streamId: bytesToUuid(raw.subarray(0, 16)),
          isStart: (raw[16]! & 1) === 1,
          isFinal: (raw[16]! & 2) === 2,
          langByte: raw[17]!,
          pcmBytes: raw.byteLength - 18,
        });
      },
      emitJson() {},
      close() {},
      dispatch(event: string, payload: unknown) {
        for (const fn of listeners.get(event) ?? []) fn(payload);
      },
    };
    return { socket: socket as any, frames };
  }

  test('switching language mid-stream closes old UUID with is_final + old lang byte and opens fresh UUID with is_start=1', () => {
    const { socket, frames } = makeFakeSocket();
    const errors: unknown[] = [];
    const asr = createHumainRealtimeAsrStream({
      socket,
      language: 'codeswitch',
      onTranscript: () => {},
      onError: (err) => errors.push(err),
    });

    const firstId = asr.streamId;
    asr.sendAudio(new Uint8Array(64));
    asr.sendAudio(new Uint8Array(64));

    // Switch to Arabic mid-stream — previously mutated langByte without rotating UUID -> "missing is_start flag".
    asr.setLanguage('ar');
    const secondId = asr.streamId;
    expect(secondId).not.toBe(firstId);

    asr.sendAudio(new Uint8Array(64));
    asr.sendAudio(new Uint8Array(64));

    expect(frames).toEqual([
      { streamId: firstId, isStart: true, isFinal: false, langByte: 2, pcmBytes: 64 },
      { streamId: firstId, isStart: false, isFinal: false, langByte: 2, pcmBytes: 64 },
      { streamId: firstId, isStart: false, isFinal: true, langByte: 2, pcmBytes: 2 },
      { streamId: secondId, isStart: true, isFinal: false, langByte: 0, pcmBytes: 64 },
      { streamId: secondId, isStart: false, isFinal: false, langByte: 0, pcmBytes: 64 },
    ]);
    expect(errors).toEqual([]);
    asr.dispose();
  });

  test('retires failed UUID permanently on upstream error and never reuses it', () => {
    const { socket, frames } = makeFakeSocket();
    const errors: Array<{ code: string }> = [];
    const asr = createHumainRealtimeAsrStream({
      socket,
      language: 'ar',
      onTranscript: () => {},
      onError: (err) => errors.push(err),
    });

    const failedId = asr.streamId;
    asr.sendAudio(new Uint8Array(32));
    socket.dispatch('error', { id: failedId, code: 'INVALID_STREAM_FORMAT', message: 'missing is_start flag' });

    expect(errors).toHaveLength(1);
    const freshId = asr.streamId;
    expect(freshId).not.toBe(failedId);

    asr.sendAudio(new Uint8Array(32));
    expect(frames.at(-1)).toEqual({
      streamId: freshId,
      isStart: true,
      isFinal: false,
      langByte: 0,
      pcmBytes: 32,
    });
    asr.dispose();
  });

  test('finishUtterance rotates UUID immediately while still accepting the closing stream final transcript', () => {
    const { socket, frames } = makeFakeSocket();
    const transcripts: HumainTranscriptionEvent[] = [];
    const asr = createHumainRealtimeAsrStream({
      socket,
      language: 'ar',
      onTranscript: (ev) => transcripts.push(ev),
      onError: () => {},
    });

    const id1 = asr.streamId;
    asr.sendAudio(new Uint8Array(32));
    asr.finishUtterance();
    const id2 = asr.streamId;
    expect(id2).not.toBe(id1);

    // Late final result for id1 still arrives cleanly after rotation
    socket.dispatch('transcription_result', {
      id: id1,
      seq: 2,
      transcription: 'مرحبا',
      words: [],
      is_final: true,
      is_speech_final: true,
    });
    expect(transcripts.map((t) => [t.id, t.transcription])).toEqual([[id1, 'مرحبا']]);

    // Next audio frame starts id2 with is_start=1
    asr.sendAudio(new Uint8Array(32));
    expect(frames).toEqual([
      { streamId: id1, isStart: true, isFinal: false, langByte: 0, pcmBytes: 32 },
      { streamId: id1, isStart: false, isFinal: true, langByte: 0, pcmBytes: 2 },
      { streamId: id2, isStart: true, isFinal: false, langByte: 0, pcmBytes: 32 },
    ]);
    asr.dispose();
  });
});

describe('consumeSessionVoiceStream (v2 wrapped SSE envelopes, multi-step turns, fallback & timeouts)', () => {
  function streamFromFrames(frames: Array<{ event: string; data: Record<string, unknown> }>): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const f of frames) {
          controller.enqueue(enc.encode(`event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`));
        }
        controller.close();
      },
    });
  }

  test('unwraps real openSessionEventStream v2 runtime/control envelopes with ISO timestamps and message_id', async () => {
    const nowMs = Date.now();
    const isoNow = new Date(nowMs + 150).toISOString();
    const deltas: string[] = [];
    const sentences: string[] = [];

    const stream = streamFromFrames([
      {
        event: 'kortix.hello',
        data: { channel: 'runtime', type: 'kortix.hello', epoch: 'ep1', head_seq: 10 },
      },
      // Historical replay frame (seq <= head_seq) MUST be ignored
      {
        event: 'log.message',
        data: {
          channel: 'runtime',
          type: 'log.message',
          seq: 9,
          epoch: 'ep1',
          payload: {
            rev: 1,
            message: {
              message_id: 'old_msg',
              role: 'assistant',
              kind: 'turn',
              status: 'complete',
              finish: 'stop',
              created_at: new Date(nowMs - 60_000).toISOString(),
              blocks: [{ id: 'old_b', type: 'text', text: 'Old message that must be ignored.' }],
            },
          },
        },
      },
      {
        event: 'kortix.control.turn',
        data: { channel: 'control', type: 'kortix.control.turn', payload: { working: true } },
      },
      {
        event: 'log.message',
        data: {
          channel: 'runtime',
          type: 'log.message',
          seq: 11,
          epoch: 'ep1',
          payload: {
            rev: 1,
            message: {
              message_id: 'msg_ar_1',
              role: 'assistant',
              kind: 'turn',
              status: 'streaming',
              finish: null,
              created_at: isoNow,
              blocks: [
                { id: 'r1', type: 'reasoning', text: 'thinking privately' },
                { id: 't1', type: 'text', text: '' },
              ],
            },
          },
        },
      },
      // Reasoning delta must be excluded
      {
        event: 'log.block.delta',
        data: {
          channel: 'runtime',
          type: 'log.block.delta',
          seq: 12,
          epoch: 'ep1',
          payload: { thread_id: 'th1', message_id: 'msg_ar_1', block_id: 'r1', delta: 'secret thought' },
        },
      },
      {
        event: 'log.block.delta',
        data: {
          channel: 'runtime',
          type: 'log.block.delta',
          seq: 13,
          epoch: 'ep1',
          payload: { thread_id: 'th1', message_id: 'msg_ar_1', block_id: 't1', delta: 'مرحباً! ' },
        },
      },
      {
        event: 'log.block.delta',
        data: {
          channel: 'runtime',
          type: 'log.block.delta',
          seq: 14,
          epoch: 'ep1',
          payload: { thread_id: 'th1', message_id: 'msg_ar_1', block_id: 't1', delta: 'كيف يمكنني مساعدتك اليوم؟' },
        },
      },
      {
        event: 'log.message',
        data: {
          channel: 'runtime',
          type: 'log.message',
          seq: 15,
          epoch: 'ep1',
          payload: {
            rev: 2,
            message: {
              message_id: 'msg_ar_1',
              role: 'assistant',
              kind: 'turn',
              status: 'complete',
              finish: 'stop',
              created_at: isoNow,
              blocks: [
                { id: 'r1', type: 'reasoning', text: 'thinking privately' },
                { id: 't1', type: 'text', text: 'مرحباً! كيف يمكنني مساعدتك اليوم؟' },
              ],
            },
          },
        },
      },
    ]);

    const res = await consumeSessionVoiceStream({
      stream,
      turnId: 't-ar-1',
      nowMs,
      wireMessageId: 'wire-1',
      onAssistantDelta: (full) => deltas.push(full),
      onAssistantSentence: (s) => sentences.push(s),
    });

    expect(res.assistantText).toBe('مرحباً! كيف يمكنني مساعدتك اليوم؟');
    expect(res.source).toBe('sse');
    expect(sentences).toEqual(['مرحباً!', 'كيف يمكنني مساعدتك اليوم؟']);
    expect(deltas.at(-1)).toBe('مرحباً! كيف يمكنني مساعدتك اليوم؟');
  });

  test('continues past intermediate finish=tool_calls step to speak final reply', async () => {
    const nowMs = Date.now();
    const isoNow = new Date(nowMs + 100).toISOString();
    const stream = streamFromFrames([
      {
        event: 'log.message',
        data: {
          channel: 'runtime',
          type: 'log.message',
          seq: 20,
          payload: {
            rev: 1,
            message: {
              message_id: 'step_1',
              role: 'assistant',
              kind: 'turn',
              status: 'complete',
              finish: 'tool_calls',
              created_at: isoNow,
              blocks: [{ id: 'tc1', type: 'tool_call', name: 'search' }],
            },
          },
        },
      },
      {
        event: 'log.message',
        data: {
          channel: 'runtime',
          type: 'log.message',
          seq: 21,
          payload: {
            rev: 2,
            message: {
              message_id: 'step_2',
              role: 'assistant',
              kind: 'turn',
              status: 'complete',
              finish: 'stop',
              created_at: isoNow,
              blocks: [{ id: 'txt2', type: 'text', text: 'تم العثور على النتيجة بنجاح.' }],
            },
          },
        },
      },
    ]);

    const res = await consumeSessionVoiceStream({
      stream,
      turnId: 't-tool',
      nowMs,
      wireMessageId: 'wire-tool',
    });
    expect(res.assistantText).toBe('تم العثور على النتيجة بنجاح.');
  });

  test('recovers assistant text from journal fallback when turn settles before SSE text arrives', async () => {
    const nowMs = Date.now();
    const sentences: string[] = [];
    const stream = streamFromFrames([
      {
        event: 'kortix.control.turn',
        data: { channel: 'control', type: 'kortix.control.turn', payload: { working: true } },
      },
      {
        event: 'kortix.control.turn',
        data: { channel: 'control', type: 'kortix.control.turn', payload: { working: false } },
      },
    ]);

    const res = await consumeSessionVoiceStream({
      stream,
      turnId: 't-fallback',
      nowMs,
      wireMessageId: 'wire-fb',
      onAssistantSentence: (s) => sentences.push(s),
      readJournalFallback: async () => 'أهلاً بك! أنا جاهز للمساعدة.',
    });

    expect(res.source).toBe('journal_fallback');
    expect(res.assistantText).toBe('أهلاً بك! أنا جاهز للمساعدة.');
    expect(sentences).toEqual(['أهلاً بك!', 'أنا جاهز للمساعدة.']);
  });

  test('throws explicit AGENT_TURN_TIMEOUT instead of silently hanging or returning empty text', async () => {
    const neverEnding = new ReadableStream<Uint8Array>({
      start() {},
    });

    await expect(
      consumeSessionVoiceStream({
        stream: neverEnding,
        turnId: 't-timeout',
        nowMs: Date.now(),
        wireMessageId: 'wire-to',
        timeoutMs: 40,
      }),
    ).rejects.toMatchObject({
      name: 'VoiceTurnError',
      code: 'AGENT_TURN_TIMEOUT',
      status: 504,
    } satisfies Partial<VoiceTurnError>);
  });

  test('extractNextSpeechChunk flushes early on first clause or word boundary while keeping later chunks sentence-sized', () => {
    expect(extractNextSpeechChunk('أهلاً بك يا صديقي، كيف حالك', true)).toEqual({
      chunk: 'أهلاً بك يا صديقي،',
      consumed: 18,
    });
    expect(extractNextSpeechChunk('Sure thing, I checked the logs', true)).toEqual({
      chunk: 'Sure thing,',
      consumed: 11,
    });
    // Subsequent chunks do NOT split on short commas; they wait for full sentences.
    expect(extractNextSpeechChunk('Sure thing, I checked the logs', false)).toBeNull();
    // Unpunctuated long opening splits on a clean word boundary at 48-64 chars.
    const longOpening = 'هذه جملة عربية طويلة جدا بلا أي علامات ترقيم في بدايتها ولكن يجب نطقها بسرعة';
    const split = extractNextSpeechChunk(longOpening, true);
    expect(split).not.toBeNull();
    expect(split!.chunk.length).toBeGreaterThanOrEqual(28);
    expect(split!.chunk.length).toBeLessThanOrEqual(64);
    // Bare numbered list prefix does not flush prematurely.
    expect(extractNextSpeechChunk('1. مرحباً', true)).toBeNull();
  });

  test('tracks web_search tool lifecycle, ignores intermediate kortix.turn while tool runs, and resets inactivity timer on progress', async () => {
    const nowMs = Date.now();
    const isoNow = new Date(nowMs + 10).toISOString();
    const enc = new TextEncoder();
    const activities: Array<{ active: boolean; toolName: string | null; status: string }> = [];

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const push = (event: string, data: unknown) => {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };
        push('kortix.hello', { channel: 'runtime', type: 'kortix.hello', head_seq: 1 });
        push('session.status', { channel: 'runtime', type: 'session.status', seq: 2, payload: { status: { type: 'busy' } } });
        await new Promise((r) => setTimeout(r, 35));
        push('log.message', {
          channel: 'runtime',
          type: 'log.message',
          seq: 3,
          payload: {
            message: {
              message_id: 'step_search',
              role: 'assistant',
              kind: 'turn',
              status: 'complete',
              finish: 'tool_calls',
              created_at: isoNow,
              blocks: [{ id: 'tc_web', type: 'tool_call', name: 'web_search', status: 'running' }],
            },
          },
        });
        // Intermediate kortix.turn while toolInFlight must NOT terminate the turn early!
        push('kortix.turn', { channel: 'runtime', type: 'kortix.turn', seq: 4, payload: {} });
        await new Promise((r) => setTimeout(r, 35));
        push('session.status', { channel: 'runtime', type: 'session.status', seq: 5, payload: { status: 'busy' } });
        await new Promise((r) => setTimeout(r, 35));
        push('log.message', {
          channel: 'runtime',
          type: 'log.message',
          seq: 6,
          payload: {
            message: {
              message_id: 'step_final',
              role: 'assistant',
              kind: 'turn',
              status: 'complete',
              finish: 'stop',
              created_at: isoNow,
              blocks: [{ id: 'txt_final', type: 'text', text: 'الطقس اليوم معتدل ومشمس.' }],
            },
          },
        });
        controller.close();
      },
    });

    // Total elapsed (~105 ms) > timeoutMs (65 ms), yet succeeds because each frame resets inactivity!
    const res = await consumeSessionVoiceStream({
      stream,
      turnId: 't-web-search',
      nowMs,
      wireMessageId: 'wire-search',
      timeoutMs: 65,
      maxDurationMs: 2_000,
      onToolActivity: (a) => activities.push(a),
    });

    expect(res.assistantText).toBe('الطقس اليوم معتدل ومشمس.');
    expect(res.toolCallsSeen).toBe(1);
    expect(activities[0]).toEqual({ active: true, toolName: 'web_search', status: 'running' });
    expect(activities.at(-1)).toEqual({ active: false, toolName: null, status: 'completed' });
    expect(extractToolActivityFromBlocks([{ type: 'tool_call', name: 'web_search', status: 'failed' }])).toEqual({
      active: false,
      toolName: 'web_search',
      status: 'error',
    });
  });
});
