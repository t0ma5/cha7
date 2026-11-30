// Voice notes with MediaRecorder. Opus in WebM where supported (Chrome,
// Firefox, Edge); AAC in MP4 on Safari. Mono at 24 kbps: clear speech at
// about 180 KB a minute. The browser's echo cancelling, noise suppression and
// auto gain clean the signal first, which also helps the codec.

import { MAX_MEDIA_BYTES } from '@cha7/shared';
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

export class VoiceRecorder {
  private rec: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private parts: Blob[] = [];
  private bytes = 0;
  private started = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private done: ((b: Blob | null) => void) | null = null;

  /** `maxBytes`: the largest file where the recording goes (the instance's limit in a chat). */
  constructor(private maxBytes: number = MAX_MEDIA_BYTES) {}

  /** Called when the recording stops on its own (time or size limit). */
  onAutoStop: (() => void) | null = null;

  get seconds(): number {
    return this.started ? Math.floor((Date.now() - this.started) / 1000) : 0;
  }

  async start(): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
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
    const mime = pickMime();
    try {
      this.rec = new MediaRecorder(this.stream, mime ? { mimeType: mime, audioBitsPerSecond: VOICE_BITRATE } : undefined);
    } catch {
      this.cleanup(); // the microphone must not stay open
      throw new Error("This browser can't record audio.");
    }
    this.parts = [];
    this.bytes = 0;
    this.rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      this.parts.push(e.data);
      this.bytes += e.data.size;
      if (this.bytes > this.maxBytes * 0.95) this.autoStop();
    };
    this.rec.onstop = () => {
      const type = this.rec?.mimeType || mime || 'audio/webm';
      const blob = new Blob(this.parts, { type });
      this.parts = []; // the recording lives on in `blob` only
      this.cleanup();
      this.done?.(blob);
      this.done = null;
    };
    this.rec.start(1000);
    this.started = Date.now();
    this.timer = setTimeout(() => this.autoStop(), MAX_RECORD_SECONDS * 1000);
  }

  private autoStop(): void {
    if (this.rec?.state === 'recording') {
      this.onAutoStop?.();
    }
  }

  /** Stops and returns the recording as a Blob with a supported audio type. */
  stop(): Promise<{ data: Blob; mime: string; dur: number } | null> {
    const dur = this.seconds;
    return new Promise((resolve) => {
      if (!this.rec || this.rec.state !== 'recording') return resolve(null);
      this.done = (b) => {
        const mime = b ? normalizeAudioMime(b.type) : null;
        resolve(b && mime && b.size > 0 ? { data: new Blob([b], { type: mime }), mime, dur } : null);
      };
      this.rec.stop();
    });
  }

  cancel(): void {
    this.done = null;
    if (this.rec) this.rec.ondataavailable = this.rec.onstop = null;
    if (this.rec?.state === 'recording') this.rec.stop();
    this.parts = [];
    this.cleanup();
  }

  private cleanup(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.rec = null;
    this.started = 0;
  }
}
