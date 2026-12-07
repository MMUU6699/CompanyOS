import { DUCK_GAIN } from './voice-call-state';

/**
 * A call's audio, ported from the voice lab's call page. `Mic` cuts the microphone into 20 ms Int16 frames at
 * the context's rate. `Spk` plays the voice's Int16 frames from a queue: `clear` drops it, `pause` holds it, and
 * `resume` goes on from the last pause in the speech (a run of 160 ms below 300), so a held sentence restarts
 * at a word, not mid-word.
 */
const WORKLET = `
  class Mic extends AudioWorkletProcessor {
    // rate: the relay's, when this context runs at the device's own (Firefox); each output sample averages the input
    // samples of its period, a box filter against aliasing. Unset, the context already runs at the relay's rate.
    constructor(o) { super(); this.r = o?.processorOptions?.rate || sampleRate; this.step = sampleRate / this.r; this.t = 0; this.a = 0; this.c = 0
      this.b = new Int16Array(this.r / 50); this.n = 0 }
    put(x) { this.b[this.n++] = Math.max(-1, Math.min(1, x)) * 0x7fff
      if (this.n === this.b.length) { this.port.postMessage(this.b.buffer, [this.b.buffer]); this.b = new Int16Array(this.r / 50); this.n = 0 } }
    process([i]) { const c = i[0]; if (!c) return true
      if (this.step === 1) { for (let k = 0; k < c.length; k++) this.put(c[k]); return true }
      for (let k = 0; k < c.length; k++) { this.a += c[k]; this.c++; if (++this.t >= this.step) { this.t -= this.step; this.put(this.a / this.c); this.a = 0; this.c = 0 } }
      return true }
  }
  class Spk extends AudioWorkletProcessor {
    constructor() { super(); this.q = []; this.o = 0; this.p = false; this.h = new Int16Array(sampleRate * 0.6); this.n = 0; this.active = false
      this.port.onmessage = (e) => {
        if (e.data === 'clear') { this.q = []; this.o = 0; this.p = false; this.n = 0; if (this.active) { this.active = false; this.port.postMessage('drained') } }
        else if (e.data === 'pause') { this.p = true }
        else if (e.data === 'resume') { this.rewind(); this.p = false }
        else if (e.data && typeof e.data === 'object' && e.data.type === 'marker') { this.q.push(e.data) }
        else { this.q.push(new Int16Array(e.data)) }
      } }
    rewind() { const H = this.h.length, n = Math.min(this.n, H), at = (k) => this.h[(this.n - k) % H]
      let back = 0; for (let k = 1, quiet = 0; k <= n; k++) { quiet = Math.abs(at(k)) < 300 ? quiet + 1 : 0; if (quiet >= sampleRate * 0.16) { back = k - quiet; break } }
      if (!back) return; const r = new Int16Array(back); for (let k = 0; k < back; k++) r[k] = at(back - k)
      if (this.q[0] instanceof Int16Array) this.q[0] = this.q[0].subarray(this.o); this.o = 0; this.q.unshift(r); this.n -= back }
    process(_, [out]) { const o = out[0]
      let wroteAudio = false
      for (let k = 0; k < o.length; k++) {
        if (this.p) { o[k] = 0; continue }
        while (this.q[0] && !(this.q[0] instanceof Int16Array)) {
          const m = this.q.shift()
          if (m && m.type === 'marker') this.port.postMessage({ type: 'segment', segmentIndex: m.segmentIndex })
        }
        const h = this.q[0]
        if (!h) { o[k] = 0; continue }
        const s = h[this.o++]; o[k] = s / 0x8000; this.h[this.n++ % this.h.length] = s; wroteAudio = true
        if (this.o >= h.length) { this.q.shift(); this.o = 0 }
      }
      if (wroteAudio && !this.active) { this.active = true; this.port.postMessage('playing') }
      if (this.active && !this.p && this.q.length === 0) { this.active = false; this.port.postMessage('drained') }
      return true }
  }
  registerProcessor('mic', Mic); registerProcessor('spk', Spk)`;

let workletUrl: string | undefined;
const workletModule = () => (workletUrl ??= URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));

// Plain echo cancellation: Chrome's own AEC removes this page's playout from the microphone.
const MICROPHONE: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
};
/** Voice frames that arrive before the speaker is set up (the greeting) wait, up to this many. */
const PENDING_MAX = 1500;

export interface CallAudioStart {
  inRate: number;
  outRate: number;
  /** The playback state the speaker starts in (`createPlayback().current()`). */
  held: boolean;
  ducked: boolean;
  muted: () => boolean;
  /** One 20 ms microphone frame, 16-bit mono PCM at `inRate`. */
  onFrame: (pcm: ArrayBuffer) => void;
  /** Fires whenever the speaker AudioWorklet transitions between playing queued PCM and drained. */
  onPlaybackStateChange?: (playing: boolean) => void;
  /** Fires at the exact AudioWorklet frame when a marked audio segment starts audible playback. */
  onPlaybackSegmentChange?: (segmentIndex: number) => void;
}

type PendingSpeakerItem = ArrayBuffer | { type: 'marker'; segmentIndex: number };

/** One call's speaker and microphone. `stop` releases both, at any point of `start`. */
export class CallAudio {
  private output?: AudioContext;
  private input?: AudioContext;
  private stream?: MediaStream;
  private speaker?: AudioWorkletNode;
  private gain?: GainNode;
  private analyser?: AnalyserNode;
  private micAnalyser?: AnalyserNode;
  private speakerMuted = false;
  private pending: PendingSpeakerItem[] = [];
  private stopped = false;
  private readonly samples = new Float32Array(512);
  private readonly micSamples = new Float32Array(512);

  /** Resumes the output AudioContext if the browser suspended it under autoplay policy. */
  resume(): void {
    if (this.output && this.output.state === 'suspended') {
      void this.output.resume().catch(() => {});
    }
    if (this.input && this.input.state === 'suspended') {
      void this.input.resume().catch(() => {});
    }
  }

  /** The speaker first, then the microphone. Resolves false when there is no microphone to use. */
  async start(opts: CallAudioStart): Promise<boolean> {
    const output = (this.output = new AudioContext({ sampleRate: opts.outRate }));
    await output.audioWorklet.addModule(workletModule());
    if (this.stopped) return false;
    const speaker = new AudioWorkletNode(output, 'spk');
    if (opts.onPlaybackStateChange || opts.onPlaybackSegmentChange) {
      speaker.port.onmessage = (event: MessageEvent<unknown>) => {
        if (event.data === 'playing') opts.onPlaybackStateChange?.(true);
        else if (event.data === 'drained') opts.onPlaybackStateChange?.(false);
        else if (
          event.data &&
          typeof event.data === 'object' &&
          (event.data as { type?: string }).type === 'segment' &&
          typeof (event.data as { segmentIndex?: unknown }).segmentIndex === 'number'
        ) {
          opts.onPlaybackSegmentChange?.((event.data as { segmentIndex: number }).segmentIndex);
        }
      };
    }
    const gain = output.createGain();
    const analyser = output.createAnalyser();
    analyser.fftSize = 512;
    speaker.connect(gain).connect(output.destination);
    gain.connect(analyser);
    if (opts.held) {
      gain.gain.value = 0;
      speaker.port.postMessage('pause');
    } else if (opts.ducked) gain.gain.value = DUCK_GAIN;
    if (this.speakerMuted) gain.gain.value = 0;
    this.speaker = speaker;
    this.gain = gain;
    this.analyser = analyser;
    for (const item of this.pending) {
      if (item instanceof ArrayBuffer) speaker.port.postMessage(item, [item]);
      else speaker.port.postMessage(item);
    }
    this.pending = [];
    if (output.state === 'suspended') output.resume().catch(() => {});

    const stream = await navigator.mediaDevices?.getUserMedia(MICROPHONE).catch(() => null);
    if (this.stopped) {
      stream?.getTracks().forEach((track) => track.stop());
      return false;
    }
    if (!stream) return false;
    this.stream = stream;
    let input = (this.input = new AudioContext({ sampleRate: opts.inRate }));
    await input.audioWorklet.addModule(workletModule());
    if (this.stopped) return false;
    let mic = new AudioWorkletNode(input, 'mic', { numberOfOutputs: 0 });
    let source: MediaStreamAudioSourceNode;
    try {
      source = input.createMediaStreamSource(stream);
      source.connect(mic);
    } catch {
      // Firefox joins a microphone only to a context at the device's rate: there the worklet brings it to inRate.
      void input.close();
      input = this.input = new AudioContext();
      await input.audioWorklet.addModule(workletModule());
      if (this.stopped) return false;
      mic = new AudioWorkletNode(input, 'mic', { numberOfOutputs: 0, processorOptions: { rate: opts.inRate } });
      source = input.createMediaStreamSource(stream);
      source.connect(mic);
    }
    const micAnalyser = input.createAnalyser();
    micAnalyser.fftSize = 512;
    source.connect(micAnalyser);
    this.micAnalyser = micAnalyser;
    // Muted, the track sends silence: the relay keeps receiving frames.
    mic.port.onmessage = (event: MessageEvent<ArrayBuffer>) => opts.onFrame(event.data);
    this.mute(opts.muted());
    if (input.state === 'suspended') input.resume().catch(() => {});
    return true;
  }

  /** Marks the start of a TTS speech segment in FIFO order ahead of its PCM frames. */
  markSegment(segmentIndex: number): void {
    const marker = { type: 'marker' as const, segmentIndex };
    if (this.speaker) this.speaker.port.postMessage(marker);
    else if (!this.stopped && this.pending.length < PENDING_MAX) this.pending.push(marker);
  }

  /** One frame of the voice, 16-bit mono PCM at `outRate`. */
  play(pcm: ArrayBuffer): void {
    this.resume();
    if (this.speaker) this.speaker.port.postMessage(pcm, [pcm]);
    else if (!this.stopped && this.pending.length < PENDING_MAX) this.pending.push(pcm);
  }

  post(message: 'clear' | 'pause' | 'resume'): void {
    if (message === 'clear') this.pending = [];
    this.speaker?.port.postMessage(message);
  }

  level(value: number): void {
    const effective = this.speakerMuted ? 0 : value;
    this.gain?.gain.setTargetAtTime(effective, this.gain.context.currentTime, 0.03);
  }

  setSpeakerMuted(muted: boolean): void {
    this.speakerMuted = muted;
    this.level(muted ? 0 : 1);
  }

  mute(on: boolean): void {
    this.stream?.getAudioTracks().forEach((track) => (track.enabled = !on));
  }

  /** The voice's output level now (RMS of the last 512 samples). */
  voiceLevel(): number {
    if (!this.analyser || this.speakerMuted) return 0;
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (const sample of this.samples) sum += sample * sample;
    return Math.sqrt(sum / this.samples.length);
  }

  /** The microphone input level now (RMS of the last 512 samples). */
  micLevel(): number {
    if (!this.micAnalyser) return 0;
    const enabled = this.stream?.getAudioTracks().some((t) => t.enabled) ?? false;
    if (!enabled) return 0;
    this.micAnalyser.getFloatTimeDomainData(this.micSamples);
    let sum = 0;
    for (const sample of this.micSamples) sum += sample * sample;
    return Math.sqrt(sum / this.micSamples.length);
  }

  stop(): void {
    this.stopped = true;
    this.stream?.getTracks().forEach((track) => track.stop());
    if (this.input && this.input.state !== 'closed') void this.input.close().catch(() => {});
    if (this.output && this.output.state !== 'closed') void this.output.close().catch(() => {});
    this.speaker = this.gain = this.analyser = this.micAnalyser = undefined;
    this.pending = [];
  }
}
