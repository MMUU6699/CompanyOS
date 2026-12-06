import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  clearHumainVoiceCache,
  uuidToBytes,
  type HumainVoiceProfile,
} from './humain-voice-client';
import { createVoiceCall, resetVoiceBridgeStateForTests } from './session-voice-bridge';
import { prepareVoiceWsUpgrade, voiceWsHandlers, type VoiceWsSocket } from './voice-ws';

const SAMPLE_VOICES: HumainVoiceProfile[] = [
  {
    id: '42e38a63-849a-481a-b5bf-3c1b7a985de3',
    label: 'mul_nourah',
    gender: 'female',
    dialect: 'ars',
    languages: ['ar', 'en'],
    emotions: ['neutral', 'happy', 'sad', 'angry', 'fearful', 'surprised', 'whisper'],
    styles: ['conversational'],
  },
  {
    id: '2f66da2d-eb4d-4376-b2fe-5631cebe1db7',
    label: 'mul_fadi',
    gender: 'male',
    dialect: 'apc',
    languages: ['ar', 'en'],
    emotions: ['neutral', 'happy', 'sad', 'angry', 'fearful', 'surprised', 'whisper'],
    styles: ['conversational'],
  },
  {
    id: 'af52a907-1086-46f7-8f5d-72317875d7bd',
    label: 'mul_youssef',
    gender: 'male',
    dialect: 'arz',
    languages: ['ar', 'en'],
    emotions: ['neutral', 'happy', 'sad', 'angry', 'fearful', 'surprised', 'whisper'],
    styles: ['conversational'],
  },
  {
    id: 'd98f38a9-9a67-40fe-8811-29b030cbb762',
    label: 'mul_yassin',
    gender: 'male',
    dialect: 'ary',
    languages: ['ar', 'en'],
    emotions: ['neutral', 'happy', 'sad', 'angry', 'fearful', 'surprised', 'whisper'],
    styles: ['conversational'],
  },
];

describe('voice-ws live config updates for HUMAIN voice, dialect, and generation_config.emotion', () => {
  let server: ReturnType<typeof Bun.serve>;
  const prevKey = process.env.HUMAIN_VOICE_API_KEY;
  const prevUrl = process.env.HUMAIN_VOICE_API_URL;
  const prevPath = process.env.HUMAIN_VOICE_API_PATH;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req, { data: {} })) return undefined;
        return new Response('upgrade required', { status: 426 });
      },
      websocket: {
        open(ws) {
          ws.send('0{"sid":"mock-ws","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
        },
        message(ws, msg) {
          if (typeof msg !== 'string') return;
          if (msg === '40') {
            ws.send('40{"sid":"sio-ws"}');
            return;
          }
          if (msg.startsWith('42')) {
            const [event, payload] = JSON.parse(msg.slice(2)) as [string, Record<string, unknown>];
            if (event === 'tts') {
              const reqId = String(payload.id);
              const chunk = new Uint8Array(17 + 4);
              chunk.set(uuidToBytes(reqId), 0);
              chunk[16] = 1;
              ws.send('451-["tts_audio",{"_placeholder":true,"num":0}]');
              ws.send(chunk);
            }
          }
        },
      },
    });
    process.env.HUMAIN_VOICE_API_KEY = 'synthetic-voice-ws-key';
    process.env.HUMAIN_VOICE_API_URL = `http://127.0.0.1:${server.port}`;
    process.env.HUMAIN_VOICE_API_PATH = '/socket.io';
  });

  afterEach(() => {
    resetVoiceBridgeStateForTests();
    clearHumainVoiceCache();
  });

  afterAll(() => {
    server.stop(true);
    if (prevKey !== undefined) process.env.HUMAIN_VOICE_API_KEY = prevKey;
    else delete process.env.HUMAIN_VOICE_API_KEY;
    if (prevUrl !== undefined) process.env.HUMAIN_VOICE_API_URL = prevUrl;
    else delete process.env.HUMAIN_VOICE_API_URL;
    if (prevPath !== undefined) process.env.HUMAIN_VOICE_API_PATH = prevPath;
    else delete process.env.HUMAIN_VOICE_API_PATH;
  });

  test('ready carries emotion and config frame updates language, voice_id (by UUID or label), and emotion', async () => {
    const dummyLoaded = {
      userId: 'u-ws-1',
      row: { accountId: 'a-ws-1' },
    } as unknown as Parameters<typeof createVoiceCall>[0]['loaded'];

    const created = createVoiceCall({
      projectId: 'proj-ws',
      sessionId: 'sess-ws',
      accountId: 'a-ws-1',
      userId: 'u-ws-1',
      agentName: 'mykortix',
      language: 'codeswitch',
      voiceId: SAMPLE_VOICES[0]!.id,
      emotion: 'happy',
      voices: SAMPLE_VOICES,
      loaded: dummyLoaded,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const prepared = prepareVoiceWsUpgrade(new Headers({ 'x-forwarded-for': '10.0.0.42' }));
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const sent: Array<Record<string, unknown>> = [];
    const ws: VoiceWsSocket = {
      data: prepared.data,
      send(data) {
        if (typeof data === 'string') {
          sent.push(JSON.parse(data) as Record<string, unknown>);
        }
      },
      close() {},
    };

    voiceWsHandlers.open(ws);
    voiceWsHandlers.message(
      ws,
      JSON.stringify({
        type: 'auth',
        call_id: created.value.call.callId,
        ticket: created.value.ticket,
      }),
    );

    // Wait briefly for local Socket.IO handshake to complete and emit `ready`
    for (let i = 0; i < 40 && !sent.some((m) => m.type === 'ready'); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const ready = sent.find((m) => m.type === 'ready');
    expect(ready).toBeDefined();
    expect(ready!.voice_id).toBe('42e38a63-849a-481a-b5bf-3c1b7a985de3');
    expect(ready!.emotion).toBe('happy');

    // Switch dialect/voice by label (`mul_youssef`, Egyptian `arz`) + emotion (`whisper`)
    voiceWsHandlers.message(
      ws,
      JSON.stringify({
        type: 'config',
        language: 'ar',
        voice_id: 'mul_youssef',
        emotion: 'whisper',
      }),
    );

    const updated1 = sent.filter((m) => m.type === 'config_updated').at(-1);
    expect(updated1).toEqual({
      type: 'config_updated',
      language: 'ar',
      voice_id: 'af52a907-1086-46f7-8f5d-72317875d7bd',
      emotion: 'whisper',
    });
    expect(ws.data.call?.voiceId).toBe('af52a907-1086-46f7-8f5d-72317875d7bd');
    expect(ws.data.call?.emotion).toBe('whisper');

    // Invalid emotion is safely ignored while valid UUID update succeeds
    voiceWsHandlers.message(
      ws,
      JSON.stringify({
        type: 'config',
        voice_id: 'd98f38a9-9a67-40fe-8811-29b030cbb762',
        emotion: 'not_a_real_emotion',
      }),
    );
    const updated2 = sent.filter((m) => m.type === 'config_updated').at(-1);
    expect(updated2).toEqual({
      type: 'config_updated',
      language: 'ar',
      voice_id: 'd98f38a9-9a67-40fe-8811-29b030cbb762',
      emotion: 'whisper',
    });

    voiceWsHandlers.message(ws, JSON.stringify({ type: 'end' }));
  });
});
