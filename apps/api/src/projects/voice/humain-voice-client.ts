/**
 * Server-side HUMAIN Voice client (Realtime ASR, Fast HTTP STT, Nebula TTS).
 *
 * Implements the published HUMAIN Voice contract (`docs.voice.humain.com`):
 * - Socket.IO over WebSocket (`/socket.io`, headers `x-api-key` + `Origin`)
 * - `audio_stream` binary packet: 16-byte UUID + 1-byte flags + 1-byte language_id + PCM16 LE 16 kHz mono
 * - `transcription_result`: `{ id, seq, transcription, words, is_final, is_speech_final }`
 * - `tts_voice_list` -> `tts_voice_list_result` (cached profile discovery; never guesses voice UUIDs)
 * - `tts` (`model: "nebula"`) -> `tts_audio` binary packet: 16-byte UUID + 1-byte header (bit 0 end_of_stream) + PCM16 LE 24 kHz mono
 * - HTTP Fast Transcription: `POST /v1/transcribe/{codeswitch|ar|en}` with `x-api-key`
 *
 * SECURITY: `HUMAIN_VOICE_API_KEY` is read strictly on the server and is NEVER
 * returned to clients, logged, or placed in query parameters.
 */

import { randomUUID } from 'node:crypto';
import { config } from '../../config';
import { SocketIoWsClient } from './socketio-ws';

export type VoiceLanguage = 'codeswitch' | 'ar' | 'en' | 'auto';

export const HUMAIN_ARABIC_DIALECTS = ['ars', 'apc', 'arz', 'ary'] as const;
export type VoiceDialect = (typeof HUMAIN_ARABIC_DIALECTS)[number];

export const HUMAIN_VOICE_EMOTIONS = [
  'neutral',
  'happy',
  'sad',
  'angry',
  'fearful',
  'surprised',
  'whisper',
] as const;
export type VoiceEmotion = (typeof HUMAIN_VOICE_EMOTIONS)[number];

export const HUMAIN_ASR_SAMPLE_RATE = 16_000;
export const HUMAIN_TTS_SAMPLE_RATE = 24_000;
export const HUMAIN_TTS_MAX_CODE_POINTS = 1_200; // safely under HUMAIN's 1,500 inclusive default

const LANGUAGE_BYTE: Record<VoiceLanguage, number> = {
  ar: 0,
  en: 1,
  codeswitch: 2,
  auto: 255,
};

export interface HumainVoiceProfile {
  id: string;
  label: string;
  gender?: string;
  dialect?: string;
  languages: string[];
  emotions: string[];
  styles: string[];
}

export function normalizeVoiceEmotion(
  raw: unknown,
  voice?: HumainVoiceProfile | null,
): VoiceEmotion | undefined {
  if (typeof raw !== 'string') return undefined;
  const candidate = raw.trim().toLowerCase();
  if (!candidate) return undefined;
  const allowed: readonly string[] =
    voice && voice.emotions.length > 0 ? voice.emotions : HUMAIN_VOICE_EMOTIONS;
  const match = allowed.find((item) => item.toLowerCase() === candidate);
  if (!match) return undefined;
  return match.toLowerCase() as VoiceEmotion;
}

export interface HumainTranscriptionEvent {
  id: string;
  seq: number;
  transcription: string;
  words: Array<{ start_time: number; end_time: number; word: string }>;
  is_final: boolean;
  is_speech_final: boolean;
}

export interface HumainErrorInfo {
  code: string;
  httpStatus: number;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  reason?: string;
  retryScope?: string;
}

export class HumainVoiceError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly reason?: string;
  readonly retryScope?: string;

  constructor(info: HumainErrorInfo) {
    super(info.message);
    this.name = 'HumainVoiceError';
    this.code = info.code;
    this.httpStatus = info.httpStatus;
    this.retryable = info.retryable;
    this.retryAfterSeconds = info.retryAfterSeconds;
    this.reason = info.reason;
    this.retryScope = info.retryScope;
  }
}

export interface HumainVoiceRuntimeConfig {
  apiKey: string;
  apiUrl: string;
  apiPath: string;
  origin: string;
  defaultVoice?: string;
}

/** Reads server-side HUMAIN Voice configuration (supports runtime env overrides in tests). */
export function resolveHumainVoiceConfig(): HumainVoiceRuntimeConfig | null {
  const apiKey = (process.env.HUMAIN_VOICE_API_KEY ?? config.HUMAIN_VOICE_API_KEY ?? '').trim();
  if (!apiKey) return null;
  const apiUrl = (process.env.HUMAIN_VOICE_API_URL ?? config.HUMAIN_VOICE_API_URL ?? 'https://api.voice.humain.com')
    .trim()
    .replace(/\/+$/, '');
  const apiPath = (process.env.HUMAIN_VOICE_API_PATH ?? config.HUMAIN_VOICE_API_PATH ?? '/socket.io').trim() || '/socket.io';
  const parsed = new URL(apiUrl);
  const origin = `${parsed.protocol}//${parsed.host}`;
  const defaultVoice = (process.env.HUMAIN_VOICE_DEFAULT_VOICE ?? config.HUMAIN_VOICE_DEFAULT_VOICE ?? '').trim() || undefined;
  return { apiKey, apiUrl, apiPath, origin, defaultVoice };
}

export function isHumainVoiceConfigured(): boolean {
  return resolveHumainVoiceConfig() !== null;
}

/** Maps HUMAIN structured error payloads to HTTP status + retry semantics (branch on code, never message). */
export function classifyHumainError(raw: unknown, fallbackStatus = 502): HumainErrorInfo {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : 'HUMAIN_VOICE_ERROR';
  const rawMessage = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : 'Voice provider request failed';
  const retryAfterSeconds =
    typeof rec.retry_after_seconds === 'number' && Number.isFinite(rec.retry_after_seconds)
      ? Math.max(1, Math.ceil(rec.retry_after_seconds))
      : undefined;
  const reason = typeof rec.reason === 'string' ? rec.reason : undefined;
  const retryScope = typeof rec.retry_scope === 'string' ? rec.retry_scope : undefined;
  const retryable = typeof rec.retryable === 'boolean' ? rec.retryable : false;

  switch (code) {
    case 'CREDITS_EXHAUSTED':
      return { code, httpStatus: 402, message: 'Voice service credits are exhausted.', retryable: false };
    case 'CONCURRENCY_LIMIT_EXCEEDED':
    case 'RATE_LIMIT_EXCEEDED':
    case 'SESSION_BYTE_RATE_EXCEEDED':
      return {
        code,
        httpStatus: 429,
        message: 'Voice service is busy right now. Please try again shortly.',
        retryable: true,
        retryAfterSeconds: retryAfterSeconds ?? 5,
      };
    case 'AUTH_UNAUTHORIZED':
      return { code, httpStatus: 503, message: 'Voice provider authentication failed on server.', retryable: false };
    case 'AUTH_FORBIDDEN':
    case 'AUTH_SCOPE_MISSING':
      return { code, httpStatus: 503, message: 'Voice provider capability is not enabled for this server key.', retryable: false };
    case 'BILLING_AUTHORIZATION_UNAVAILABLE':
    case 'SERVER_DEPENDENCY_FAILURE':
    case 'TTS_MODERATION_UNAVAILABLE':
    case 'TTS_DEADLINE_EXCEEDED':
      return {
        code,
        httpStatus: 503,
        message: 'Voice service is temporarily unavailable. Please retry.',
        retryable: true,
        retryAfterSeconds,
      };
    case 'ASR_STREAM_EXPIRED':
      return {
        code,
        httpStatus: 408,
        message: 'Voice stream expired due to inactivity.',
        retryable: true,
        reason,
        retryScope: retryScope ?? 'new_stream',
      };
    case 'PAYLOAD_TOO_LARGE':
    case 'AUDIO_DURATION_EXCEEDED':
    case 'CHARACTER_COUNT_EXCEEDED':
      return { code, httpStatus: 413, message: rawMessage, retryable: false };
    case 'VALIDATION_INVALID_FORMAT':
    case 'VALIDATION_INVALID_PARAM':
    case 'VALIDATION_REQUIRED_FIELD':
    case 'VALIDATION_INVALID_UUID':
    case 'TTS_VOICE_NOT_FOUND':
    case 'TTS_INPUT_NOT_ALLOWED':
      return { code, httpStatus: 400, message: rawMessage, retryable: false };
    default:
      return {
        code,
        httpStatus: fallbackStatus,
        message: rawMessage,
        retryable,
        retryAfterSeconds,
        reason,
        retryScope,
      };
  }
}

// ─── Binary Framing Helpers ──────────────────────────────────────────────────

export function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    throw new Error(`Invalid UUID: ${uuid}`);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.byteLength < 16) {
    throw new Error('UUID buffer must be at least 16 bytes');
  }
  const hex: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    hex.push(bytes[i]!.toString(16).padStart(2, '0'));
  }
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/**
 * Encodes a HUMAIN `audio_stream` binary frame:
 * - Bytes 0..15: stream UUID (16 bytes)
 * - Byte 16: flags (`bit 0 = is_start`, `bit 1 = is_final`)
 * - Byte 17: language_id (`0=ar`, `1=en`, `2=codeswitch`, `255=auto`)
 * - Bytes 18..end: PCM16 LE 16 kHz mono (even byte length)
 */
export function encodeAudioStreamFrame(params: {
  streamId: string;
  isStart: boolean;
  isFinal: boolean;
  language: VoiceLanguage;
  pcm16: Uint8Array;
}): Uint8Array {
  // Ensure even byte length per HUMAIN Realtime ASR frame validation contract.
  const audioLen = params.pcm16.byteLength - (params.pcm16.byteLength % 2);
  const frame = new Uint8Array(18 + audioLen);
  frame.set(uuidToBytes(params.streamId), 0);
  frame[16] = (params.isStart ? 1 : 0) | (params.isFinal ? 2 : 0);
  frame[17] = LANGUAGE_BYTE[params.language] ?? LANGUAGE_BYTE.codeswitch;
  if (audioLen > 0) {
    frame.set(params.pcm16.subarray(0, audioLen), 18);
  }
  return frame;
}

/**
 * Decodes a HUMAIN `tts_audio` binary frame:
 * - Bytes 0..15: request UUID
 * - Byte 16: header (`bit 0 = end_of_stream`)
 * - Bytes 17..end: PCM16 LE 24 kHz mono raw audio
 */
export function decodeTtsAudioFrame(frame: Uint8Array): {
  id: string;
  endOfStream: boolean;
  pcm16: Uint8Array;
} | null {
  if (frame.byteLength < 17) return null;
  const id = bytesToUuid(frame.subarray(0, 16));
  const endOfStream = (frame[16]! & 1) === 1;
  const pcm16 = frame.subarray(17);
  return { id, endOfStream, pcm16 };
}

/** Wraps mono PCM16 LE samples in a canonical RIFF/WAVE header. */
export function encodePcm16MonoWav(pcm16: Uint8Array, sampleRate = HUMAIN_TTS_SAMPLE_RATE): Uint8Array {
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
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate (sampleRate * 1 * 16/8)
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  wav.set(pcm16.subarray(0, dataBytes), 44);
  return wav;
}

// ─── Speech Text Sanitization & Chunking (Arabic + English) ──────────────────

const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * Strips markdown, fenced code blocks, raw URLs, and stray XML/tool tags so
 * Nebula TTS reads natural Arabic and English prose without speaking syntax.
 */
export function sanitizeTextForSpeech(raw: string): string {
  if (!raw) return '';
  let text = raw
    // Replace fenced code blocks with a concise pause
    .replace(/```[\s\S]*?```/g, ' ')
    // Replace inline code backticks while keeping readable identifiers short
    .replace(/`([^`]+)`/g, '$1')
    // Markdown links `[label](url)` -> `label`
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1')
    // Bare URLs
    .replace(/https?:\/\/\S+/g, '')
    // Markdown headings, blockquotes, list markers, emphasis
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s+/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    // Strip HTML/XML-like tags that aren't HUMAIN delivery markup
    .replace(/<[^>]+>/g, ' ')
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim();

  if (!HAS_LETTER_OR_DIGIT.test(text)) return '';
  return text;
}

/**
 * Splits spoken text into natural sentence-bounded chunks under HUMAIN's
 * code-point ceiling (1,500 default; we target 1,200 for fast streaming).
 * Handles both English punctuation (`. ! ?`) and Arabic (`؟ ، ! .`).
 */
export function splitIntoSpeechChunks(text: string, maxCodePoints = HUMAIN_TTS_MAX_CODE_POINTS): string[] {
  const cleaned = sanitizeTextForSpeech(text);
  if (!cleaned) return [];
  const sentences = cleaned
    .split(/(?<=[.!?؟\n])\s+/)
    .map((s) => s.trim())
    .filter((s) => HAS_LETTER_OR_DIGIT.test(s));

  const chunks: string[] = [];
  let current = '';

  const pushChunk = (value: string) => {
    const trimmed = value.trim();
    if (trimmed && HAS_LETTER_OR_DIGIT.test(trimmed)) {
      chunks.push(trimmed);
    }
  };

  for (const sentence of sentences) {
    const sentenceLen = [...sentence].length;
    if (sentenceLen > maxCodePoints) {
      if (current) {
        pushChunk(current);
        current = '';
      }
      // Hard-split oversized sentence on word boundaries.
      const words = sentence.split(/\s+/);
      let part = '';
      for (const word of words) {
        const candidate = part ? `${part} ${word}` : word;
        if ([...candidate].length > maxCodePoints) {
          if (part) pushChunk(part);
          part = [...word].slice(0, maxCodePoints).join('');
        } else {
          part = candidate;
        }
      }
      if (part) pushChunk(part);
      continue;
    }

    const candidate = current ? `${current} ${sentence}` : sentence;
    if ([...candidate].length > maxCodePoints) {
      pushChunk(current);
      current = sentence;
    } else {
      current = candidate;
    }
  }
  if (current) pushChunk(current);
  return chunks;
}

// ─── Voice Discovery Cache ───────────────────────────────────────────────────

interface VoiceCache {
  key: string;
  fetchedAt: number;
  voices: HumainVoiceProfile[];
}

const VOICE_CACHE_TTL_MS = 10 * 60_000;
let voiceCache: VoiceCache | null = null;

export function clearHumainVoiceCache(): void {
  voiceCache = null;
}

function parseVoiceList(raw: unknown): HumainVoiceProfile[] {
  if (!Array.isArray(raw)) return [];
  const out: HumainVoiceProfile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const label = typeof rec.label === 'string' ? rec.label.trim() : id;
    if (!id) continue;
    const profile = (rec.profile && typeof rec.profile === 'object' ? rec.profile : {}) as Record<string, unknown>;
    const speaker = (profile.speaker && typeof profile.speaker === 'object' ? profile.speaker : {}) as Record<string, unknown>;
    out.push({
      id,
      label,
      gender: typeof speaker.gender === 'string' ? speaker.gender : undefined,
      dialect: typeof speaker.dialect === 'string' ? speaker.dialect : undefined,
      languages: Array.isArray(profile.languages) ? profile.languages.filter((v): v is string => typeof v === 'string') : ['ar', 'en'],
      emotions: Array.isArray(profile.emotions) ? profile.emotions.filter((v): v is string => typeof v === 'string') : ['neutral'],
      styles: Array.isArray(profile.styles) ? profile.styles.filter((v): v is string => typeof v === 'string') : [],
    });
  }
  return out;
}

/**
 * Opens an authenticated server-side Socket.IO connection to HUMAIN Voice.
 * Sends both `x-api-key` and `Origin` per HUMAIN's non-browser handshake contract.
 */
export async function connectHumainSocket(runtimeConfig?: HumainVoiceRuntimeConfig): Promise<SocketIoWsClient> {
  const cfg = runtimeConfig ?? resolveHumainVoiceConfig();
  if (!cfg) {
    throw new HumainVoiceError({
      code: 'HUMAIN_VOICE_UNCONFIGURED',
      httpStatus: 503,
      message: 'Live voice service is not configured on the server.',
      retryable: false,
    });
  }
  const client = new SocketIoWsClient({
    url: cfg.apiUrl,
    path: cfg.apiPath,
    headers: {
      'x-api-key': cfg.apiKey,
      Origin: cfg.origin,
    },
  });
  await client.connect();
  return client;
}

/**
 * Fetches available multilingual Nebula TTS voice profiles from HUMAIN Voice.
 * Never guesses a hardcoded UUID if the provider returns an empty array.
 */
export async function listHumainVoices(
  existingSocket?: SocketIoWsClient,
  runtimeConfig?: HumainVoiceRuntimeConfig,
): Promise<HumainVoiceProfile[]> {
  const cfg = runtimeConfig ?? resolveHumainVoiceConfig();
  if (!cfg) return [];
  const cacheKey = `${cfg.apiUrl}|${cfg.apiPath}`;
  if (voiceCache && voiceCache.key === cacheKey && Date.now() - voiceCache.fetchedAt < VOICE_CACHE_TTL_MS) {
    return voiceCache.voices;
  }

  const ownsSocket = !existingSocket;
  const socket = existingSocket ?? (await connectHumainSocket(cfg));
  try {
    const voices = await new Promise<HumainVoiceProfile[]>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(
          new HumainVoiceError({
            code: 'TTS_VOICE_LIST_TIMEOUT',
            httpStatus: 503,
            message: 'Timed out loading HUMAIN Voice profiles.',
            retryable: true,
          }),
        );
      }, 10_000);

      const offResult = socket.on('tts_voice_list_result', (payload) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(parseVoiceList(payload));
      });
      const offErr = socket.on('error', (errPayload) => {
        if (done) return;
        done = true;
        cleanup();
        reject(new HumainVoiceError(classifyHumainError(errPayload)));
      });
      const offDisconnect = socket.on('disconnect', () => {
        if (done) return;
        done = true;
        cleanup();
        reject(
          new HumainVoiceError({
            code: 'VOICE_PROVIDER_DISCONNECTED',
            httpStatus: 503,
            message: 'HUMAIN Voice socket disconnected while listing voices.',
            retryable: true,
          }),
        );
      });

      const cleanup = () => {
        clearTimeout(timer);
        offResult();
        offErr();
        offDisconnect();
      };

      socket.emitJson('tts_voice_list', {});
    });

    voiceCache = { key: cacheKey, fetchedAt: Date.now(), voices };
    return voices;
  } finally {
    if (ownsSocket) socket.close();
  }
}

export function pickDefaultHumainVoice(
  voices: HumainVoiceProfile[],
  requestedIdOrLabel?: string | null,
  configuredDefault?: string,
): string | undefined {
  if (voices.length === 0) return undefined;
  const matchBy = (needle?: string | null) => {
    const q = needle?.trim().toLowerCase();
    if (!q) return undefined;
    return voices.find((v) => v.id.toLowerCase() === q || v.label.toLowerCase() === q)?.id;
  };
  return (
    matchBy(requestedIdOrLabel) ??
    matchBy(configuredDefault) ??
    matchBy('mul_nourah') ??
    matchBy('mul_youssef') ??
    voices[0]?.id
  );
}

// ─── HTTP Fast Transcription (for mobile/fallback complete turns) ────────────

export async function transcribeAudioClipHttp(params: {
  audio: Uint8Array;
  filename: string;
  mimeType: string;
  language: VoiceLanguage;
  signal?: AbortSignal;
  runtimeConfig?: HumainVoiceRuntimeConfig;
}): Promise<string> {
  const cfg = params.runtimeConfig ?? resolveHumainVoiceConfig();
  if (!cfg) {
    throw new HumainVoiceError({
      code: 'HUMAIN_VOICE_UNCONFIGURED',
      httpStatus: 503,
      message: 'Live voice service is not configured on the server.',
      retryable: false,
    });
  }

  const endpoint =
    params.language === 'ar'
      ? `${cfg.apiUrl}/v1/transcribe/ar`
      : params.language === 'en'
        ? `${cfg.apiUrl}/v1/transcribe/en`
        : `${cfg.apiUrl}/v1/transcribe/codeswitch?asr=bayan_cs_ar_en`;

  const form = new FormData();
  const copy = new Uint8Array(params.audio.byteLength);
  copy.set(params.audio);
  const blob = new Blob([copy], { type: params.mimeType || 'audio/wav' });
  form.append('file', blob, params.filename || 'turn.wav');

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'x-api-key': cfg.apiKey,
    },
    body: form,
    signal: params.signal,
  });

  const bodyText = await response.text().catch(() => '');
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    if (response.status === 401) {
      throw new HumainVoiceError(classifyHumainError({ code: 'AUTH_UNAUTHORIZED', ...parsed }, 503));
    }
    if (response.status === 402) {
      throw new HumainVoiceError(classifyHumainError({ code: 'CREDITS_EXHAUSTED', ...parsed }, 402));
    }
    if (response.status === 429) {
      throw new HumainVoiceError(classifyHumainError({ code: 'RATE_LIMIT_EXCEEDED', ...parsed }, 429));
    }
    throw new HumainVoiceError(classifyHumainError(parsed ?? { message: `HUMAIN transcription failed (${response.status})` }, response.status));
  }

  const transcript =
    (typeof parsed?.transcription === 'string' && parsed.transcription) ||
    (typeof parsed?.text === 'string' && parsed.text) ||
    (typeof (parsed?.result as Record<string, unknown> | undefined)?.transcription === 'string' &&
      ((parsed?.result as Record<string, unknown>).transcription as string)) ||
    '';

  return transcript.trim();
}

// ─── Streaming Nebula TTS over Socket.IO ─────────────────────────────────────

export async function synthesizeHumainTtsStream(params: {
  socket: SocketIoWsClient;
  text: string;
  voiceId?: string;
  emotion?: string;
  onAudioChunk: (pcm16_24k: Uint8Array) => void;
  signal?: AbortSignal;
}): Promise<number> {
  const cleaned = sanitizeTextForSpeech(params.text);
  if (!cleaned) return 0;

  const chunks = splitIntoSpeechChunks(cleaned, HUMAIN_TTS_MAX_CODE_POINTS);
  let totalBytes = 0;

  for (const chunkText of chunks) {
    if (params.signal?.aborted) break;
    const reqId = randomUUID();
    const bytesForChunk = await new Promise<number>((resolve, reject) => {
      let settled = false;
      let receivedBytes = 0;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        offAudio();
        offErr();
        offDisconnect();
        params.signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(receivedBytes);
      };

      const onAbort = () => finish();
      params.signal?.addEventListener('abort', onAbort, { once: true });

      const deadline = setTimeout(() => {
        finish(
          new HumainVoiceError({
            code: 'TTS_DEADLINE_EXCEEDED',
            httpStatus: 503,
            message: 'Speech synthesis timed out.',
            retryable: true,
          }),
        );
      }, 28_000);

      const offAudio = params.socket.on('tts_audio', (framePayload) => {
        if (!(framePayload instanceof Uint8Array)) return;
        const decoded = decodeTtsAudioFrame(framePayload);
        if (!decoded || decoded.id !== reqId) return;
        if (decoded.pcm16.byteLength > 0 && !params.signal?.aborted) {
          receivedBytes += decoded.pcm16.byteLength;
          params.onAudioChunk(decoded.pcm16);
        }
        if (decoded.endOfStream) {
          finish();
        }
      });

      const offErr = params.socket.on('error', (errPayload) => {
        const rec = (errPayload && typeof errPayload === 'object' ? errPayload : {}) as Record<string, unknown>;
        if (rec.id && rec.id !== reqId) return;
        finish(new HumainVoiceError(classifyHumainError(errPayload)));
      });

      const offDisconnect = params.socket.on('disconnect', () => {
        finish(
          new HumainVoiceError({
            code: 'VOICE_PROVIDER_DISCONNECTED',
            httpStatus: 503,
            message: 'HUMAIN Voice connection closed during speech synthesis.',
            retryable: true,
          }),
        );
      });

      const body: Record<string, unknown> = {
        id: reqId,
        text: chunkText,
        model: 'nebula',
      };
      if (params.voiceId) body.voice_id = params.voiceId;
      if (params.emotion) body.generation_config = { emotion: params.emotion };

      try {
        params.socket.emitJson('tts', body);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    totalBytes += bytesForChunk;
  }

  return totalBytes;
}

/** Synthesizes spoken text into a single complete 24 kHz mono PCM16 WAV buffer. */
export async function synthesizeHumainSpeechWav(params: {
  text: string;
  voiceId?: string;
  emotion?: string;
  signal?: AbortSignal;
  socket?: SocketIoWsClient;
  runtimeConfig?: HumainVoiceRuntimeConfig;
}): Promise<{ wav: Uint8Array; pcmBytes: number; durationMs: number }> {
  const ownsSocket = !params.socket;
  const socket = params.socket ?? (await connectHumainSocket(params.runtimeConfig));
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    await synthesizeHumainTtsStream({
      socket,
      text: params.text,
      voiceId: params.voiceId,
      emotion: params.emotion,
      signal: params.signal,
      onAudioChunk: (chunk) => {
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        parts.push(copy);
        total += copy.byteLength;
      },
    });
  } finally {
    if (ownsSocket) socket.close();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  const wav = encodePcm16MonoWav(combined, HUMAIN_TTS_SAMPLE_RATE);
  const durationMs = Math.round((total / 2 / HUMAIN_TTS_SAMPLE_RATE) * 1000);
  return { wav, pcmBytes: total, durationMs };
}

// ─── Realtime ASR Stream Helper ──────────────────────────────────────────────

export interface HumainRealtimeAsrHandle {
  readonly streamId: string;
  readonly language: VoiceLanguage;
  sendAudio(pcm16_16k: Uint8Array): void;
  finishUtterance(): void;
  resetStream(): void;
  setLanguage(language: VoiceLanguage): void;
  dispose(): void;
}

const MAX_TRACKED_STREAM_IDS = 64;

function rememberStreamId(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > MAX_TRACKED_STREAM_IDS) {
    const oldest = set.values().next().value;
    if (oldest) set.delete(oldest);
  }
}

/**
 * Manages active HUMAIN Realtime ASR utterance streams over a shared Socket.IO
 * connection with strict binary framing invariants:
 * - First `audio_stream` packet of every new UUID always carries `is_start=1`.
 * - Closing or switching language always flushes `is_final=1` with the OLD
 *   stream's UUID + language byte before rotating to a fresh UUID.
 * - Any UUID that encounters an upstream error is permanently retired and
 *   never retried or reused.
 */
export function createHumainRealtimeAsrStream(params: {
  socket: SocketIoWsClient;
  language: VoiceLanguage;
  onTranscript: (ev: HumainTranscriptionEvent) => void;
  onError: (err: HumainErrorInfo) => void;
}): HumainRealtimeAsrHandle {
  let streamId = randomUUID();
  let started = false;
  let activeLanguage: VoiceLanguage = params.language;
  let targetLanguage: VoiceLanguage = params.language;
  let disposed = false;
  const closingStreamIds = new Set<string>();
  const retiredStreamIds = new Set<string>();

  const rotateToFreshStream = () => {
    streamId = randomUUID();
    started = false;
    activeLanguage = targetLanguage;
  };

  const closeCurrentStream = (mode: 'flush' | 'retire') => {
    const oldId = streamId;
    const oldLang = activeLanguage;
    const wasStarted = started;

    if (mode === 'flush') {
      if (wasStarted) rememberStreamId(closingStreamIds, oldId);
    } else {
      rememberStreamId(retiredStreamIds, oldId);
    }

    if (wasStarted && !disposed && params.socket.isConnected) {
      // Send minimal 2-byte silent PCM tail with is_final=true and the original
      // language byte so HUMAIN flushes/closes this exact stream cleanly.
      const frame = encodeAudioStreamFrame({
        streamId: oldId,
        isStart: false,
        isFinal: true,
        language: oldLang,
        pcm16: new Uint8Array(2),
      });
      try {
        params.socket.emitBinary('audio_stream', frame);
      } catch {
        // Ignore writes on a disconnecting upstream socket.
      }
    }

    rotateToFreshStream();
  };

  const offTranscript = params.socket.on('transcription_result', (payload) => {
    if (disposed || !payload || typeof payload !== 'object') return;
    const rec = payload as Record<string, unknown>;
    const evId = typeof rec.id === 'string' && rec.id ? rec.id : streamId;

    if (retiredStreamIds.has(evId)) return;
    const isClosing = closingStreamIds.has(evId);
    if (evId !== streamId && !isClosing) return;

    const ev: HumainTranscriptionEvent = {
      id: evId,
      seq: typeof rec.seq === 'number' ? rec.seq : 0,
      transcription: typeof rec.transcription === 'string' ? rec.transcription : '',
      words: Array.isArray(rec.words)
        ? (rec.words as Array<{ start_time: number; end_time: number; word: string }>)
        : [],
      is_final: Boolean(rec.is_final),
      is_speech_final: Boolean(rec.is_speech_final),
    };
    params.onTranscript(ev);
    if (ev.is_final) {
      if (isClosing) {
        closingStreamIds.delete(evId);
      }
      if (evId === streamId) {
        // Prepare fresh UUID for the next utterance on the same multiplexed socket.
        rememberStreamId(retiredStreamIds, evId);
        rotateToFreshStream();
      }
    }
  });

  const offError = params.socket.on('error', (payload) => {
    if (disposed) return;
    const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const recId = typeof rec.id === 'string' ? rec.id : '';

    if (recId) {
      if (retiredStreamIds.has(recId)) return;
      if (closingStreamIds.has(recId)) {
        closingStreamIds.delete(recId);
        rememberStreamId(retiredStreamIds, recId);
        return;
      }
      if (recId !== streamId) return;
    }

    const info = classifyHumainError(payload);
    // Permanently retire the failed UUID so subsequent audio frames ALWAYS start
    // a brand-new UUID with `is_start=1` instead of retrying a broken stream.
    rememberStreamId(retiredStreamIds, streamId);
    rotateToFreshStream();

    if (info.code === 'ASR_STREAM_EXPIRED') {
      // Seamless recovery per HUMAIN retry_scope=new_stream guidance.
      return;
    }
    params.onError(info);
  });

  return {
    get streamId() {
      return streamId;
    },
    get language() {
      return targetLanguage;
    },
    sendAudio(pcm16_16k: Uint8Array) {
      if (disposed || !params.socket.isConnected || pcm16_16k.byteLength < 2) return;
      if (retiredStreamIds.has(streamId) || closingStreamIds.has(streamId)) {
        rotateToFreshStream();
      }
      if (!started) {
        activeLanguage = targetLanguage;
      }
      const frame = encodeAudioStreamFrame({
        streamId,
        isStart: !started,
        isFinal: false,
        language: activeLanguage,
        pcm16: pcm16_16k,
      });
      started = true;
      params.socket.emitBinary('audio_stream', frame);
    },
    finishUtterance() {
      if (disposed || !params.socket.isConnected || !started) return;
      closeCurrentStream('flush');
    },
    resetStream() {
      if (disposed) return;
      if (started) {
        closeCurrentStream('retire');
      } else {
        rememberStreamId(retiredStreamIds, streamId);
        rotateToFreshStream();
      }
    },
    setLanguage(next: VoiceLanguage) {
      if (next === targetLanguage) return;
      targetLanguage = next;
      if (started) {
        // Close the previous language stream cleanly and rotate UUID so the
        // first frame in the new language carries a fresh UUID + is_start=1.
        closeCurrentStream('retire');
      } else {
        rememberStreamId(retiredStreamIds, streamId);
        rotateToFreshStream();
      }
    },
    dispose() {
      if (disposed) return;
      if (started && params.socket.isConnected) {
        closeCurrentStream('retire');
      }
      disposed = true;
      offTranscript();
      offError();
      closingStreamIds.clear();
      retiredStreamIds.clear();
    },
  };
}
