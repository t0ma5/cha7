// Voice notes with MediaRecorder. Opus in WebM where supported (Chrome,
// Firefox, Edge); AAC in MP4 on Safari. Mono at 24 kbps: clear speech at
// about 180 KB a minute. The browser's echo cancelling, noise suppression and
// auto gain clean the signal first, which also helps the codec.

import { MAX_MEDIA_BYTES, WAVE_BARS, WAVE_LEVELS, encodeWave } from '@cha7/shared';
import { normalizeAudioMime } from './media.ts';

export const MAX_RECORD_SECONDS = 10 * 60;
/** Voice bitrate (bits/s). Opus is clear for speech well below this. */
export const VOICE_BITRATE = 24_000;

export function recordingSupported(): boolean {
  return typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
}

function pickMime(): string {
  for (const m of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

/** Sample rate the recording is decoded at for its waveform: plenty for loudness, little memory. */
const WAVE_RATE = 16_000;

/**
 * A voice note's waveform (MediaPayload.wave): the recording is decoded once
 * on this device and cut into WAVE_BARS parts; each part's loudness (RMS),
 * relative to the loudest, becomes one level. Nothing of it reaches the
 * server except inside the sealed message. undefined if the browser can't
 * decode it, or doesn't get it done within `waitMs` (a decoder that never
 * answers must not keep the note from being sent): then the note simply has
 * no waveform.
 */
export function waveOf(data: Blob, waitMs = WAVE_WAIT_MS): Promise<string | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), waitMs);
    void readWave(data).then((w) => {
      clearTimeout(timer);
      resolve(w);
    });
  });
}

/** How long a voice note waits for its waveform before it is sent without one. */
const WAVE_WAIT_MS = 3_000;

async function readWave(data: Blob): Promise<string | undefined> {
  try {
    const ctx = new OfflineAudioContext(1, 1, WAVE_RATE);
    const buf = await ctx.decodeAudioData(await data.arrayBuffer());
    const s = buf.getChannelData(0);
    if (s.length < WAVE_BARS) return undefined;
    const rms: number[] = [];
    for (let b = 0; b < WAVE_BARS; b++) {
      const from = Math.floor((b * s.length) / WAVE_BARS);
      const to = Math.floor(((b + 1) * s.length) / WAVE_BARS);
      let sum = 0;
      for (let i = from; i < to; i++) sum += s[i] * s[i];
      rms.push(Math.sqrt(sum / Math.max(1, to - from)));
    }
    const top = Math.max(...rms);
    // Silence throughout: flat, not noise blown up to full height.
    if (top < 1e-4) return encodeWave(rms.map(() => 0));
    // A gentle curve: quiet speech still shows, the loudest part is full height.
    return encodeWave(rms.map((r) => Math.pow(r / top, 0.7) * (WAVE_LEVELS - 1)));
  } catch {
    return undefined;
  }
}

export class VoiceRecorder {
  private rec: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private parts: Blob[] = [];
  private bytes = 0;
  private started = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private done: ((b: Blob | null) => void) | null = null;
  /** `cancel` was called: a microphone that opens after that (the prompt was still up) is closed again at once. */
  private cancelled = false;
  /** A recording the browser ended by itself, kept until `stop` asks for it. */
  private finished: { blob: Blob; dur: number } | null = null;

  /** `maxBytes`: the largest file where the recording goes (the instance's limit in a chat). */
  constructor(private maxBytes: number = MAX_MEDIA_BYTES) {}

  /** Called when the recording stops on its own (time or size limit). */
  onAutoStop: (() => void) | null = null;
  /**
   * Called when the browser ended the recording (the microphone was taken
   * away: a phone call, Siri, the app put aside on an iPhone). What was
   * recorded until then is kept: `stop` returns it.
   */
  onInterrupted: (() => void) | null = null;

  get seconds(): number {
    return this.started ? Math.floor((Date.now() - this.started) / 1000) : 0;
  }

  /** Opens the microphone and starts. false: cancelled while the browser was still asking (nothing is open, nothing runs). */
  async start(): Promise<boolean> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      const name = (e as DOMException)?.name;
      throw new Error(
        name === 'NotAllowedError'
          ? 'Microphone blocked. Allow it for this site in the browser settings.'
          : 'No microphone found.',
      );
    }
    if (this.cancelled) {
      // Cancelled while the permission prompt was open: the microphone must not stay open.
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    this.stream = stream;
    const mime = pickMime();
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: VOICE_BITRATE } : undefined);
    } catch {
      this.cleanup(); // the microphone must not stay open
      throw new Error("This browser can't record audio.");
    }
    this.rec = rec;
    this.parts = [];
    this.bytes = 0;
    rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      this.parts.push(e.data);
      this.bytes += e.data.size;
      if (this.bytes > this.maxBytes * 0.95) this.autoStop();
    };
    rec.onstop = () => {
      const type = rec.mimeType || mime || 'audio/webm';
      const blob = new Blob(this.parts, { type });
      const dur = this.seconds;
      this.parts = []; // the recording lives on in `blob` only
      this.cleanup();
      const done = this.done;
      this.done = null;
      if (done) return done(blob);
      // Nobody asked for the stop: the browser ended it. The recording waits for `stop`.
      this.finished = { blob, dur };
      this.onInterrupted?.();
    };
    // The microphone went away, or the recorder failed: end with what there is (the browser may not do it itself).
    const ended = () => {
      if (this.rec === rec && rec.state !== 'inactive') rec.stop();
    };
    rec.onerror = ended;
    for (const t of stream.getAudioTracks()) t.onended = ended;
    rec.start(1000);
    this.started = Date.now();
    this.timer = setTimeout(() => this.autoStop(), MAX_RECORD_SECONDS * 1000);
    return true;
  }

  private autoStop(): void {
    if (this.rec?.state !== 'recording') return;
    if (this.onAutoStop) this.onAutoStop();
    else this.rec.stop(); // nobody listens any more: the microphone still goes off
  }

  /** Stops and returns the recording as a Blob with a supported audio type. */
  stop(): Promise<{ data: Blob; mime: string; dur: number } | null> {
    const pack = (b: Blob | null, dur: number) => {
      const mime = b ? normalizeAudioMime(b.type) : null;
      return b && mime && b.size > 0 ? { data: new Blob([b], { type: mime }), mime, dur } : null;
    };
    // Ended by the browser before: what was recorded until then.
    const f = this.finished;
    if (f) {
      this.finished = null;
      return Promise.resolve(pack(f.blob, f.dur));
    }
    const dur = this.seconds;
    return new Promise((resolve) => {
      if (!this.rec || this.rec.state !== 'recording') return resolve(null);
      this.done = (b) => resolve(pack(b, dur));
      this.rec.stop();
    });
  }

  cancel(): void {
    this.cancelled = true;
    this.done = null;
    this.finished = null;
    if (this.rec) this.rec.ondataavailable = this.rec.onstop = this.rec.onerror = null;
    if (this.rec?.state === 'recording') this.rec.stop();
    this.parts = [];
    this.cleanup();
  }

  private cleanup(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    this.stream = null;
    this.rec = null;
    this.started = 0;
  }
}
