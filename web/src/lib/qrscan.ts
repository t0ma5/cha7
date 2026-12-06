// Reads a QR code with the camera (the safety-number check). The browser's
// own BarcodeDetector where there is one; elsewhere jsQR, a decoder that runs
// in this page and is loaded only when a scan starts. Frames never leave the
// device, and nothing is recorded: one frame at a time is looked at and dropped.

/** Longest side of the frame handed to the bundled decoder (it reads every pixel). */
const DECODE_SIDE = 720;
const SCAN_EVERY_MS = 180;

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}
type DetectorCtor = { new (o: { formats: string[] }): Detector; getSupportedFormats?: () => Promise<string[]> };

export const cameraSupported = (): boolean => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

/** Is there a camera at all? (Asked without a permission prompt: only the kind of each device is read.) */
export async function hasCamera(): Promise<boolean> {
  if (!cameraSupported()) return false;
  try {
    const list = await navigator.mediaDevices.enumerateDevices();
    return list.some((d) => d.kind === 'videoinput');
  } catch {
    return false;
  }
}

async function nativeDetector(): Promise<Detector | null> {
  const Ctor = (globalThis as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
  if (!Ctor) return null;
  try {
    const formats = (await Ctor.getSupportedFormats?.()) ?? [];
    return formats.includes('qr_code') ? new Ctor({ formats: ['qr_code'] }) : null;
  } catch {
    return null;
  }
}

/** `alt`: what to do without a camera, as the end of a sentence. */
export function cameraError(e: unknown, alt = 'compare the digits'): Error {
  const n = e instanceof DOMException ? e.name : '';
  if (n === 'NotAllowedError' || n === 'SecurityError') return new Error(`cha7 isn't allowed to use the camera. Allow it in the browser's site settings, or ${alt}.`);
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return new Error(`No camera found. ${alt[0]!.toUpperCase()}${alt.slice(1)} instead.`);
  if (n === 'NotReadableError' || n === 'AbortError') return new Error('The camera is in use by something else.');
  return new Error("Can't open the camera.");
}

/**
 * Holds the camera open for a moment, showing nothing: while a page uses
 * the camera (Chrome: once it may), a WebRTC connection made then gets the
 * device's real local addresses, where it otherwise gets a made-up ".local"
 * name, or nothing at all on a network without a default route (a hotspot
 * with no internet). Nearby needs those (lib/p2p.svelte.ts). Hands back what
 * closes it again. Never fails and never waits long: no camera, a refusal or
 * an unanswered question just means nothing was opened.
 */
export async function warmCamera(waitMs = 8000): Promise<() => void> {
  if (!(await hasCamera())) return () => {};
  let stream: MediaStream | null = null;
  let over = false;
  const stop = () => {
    over = true;
    for (const t of stream?.getTracks() ?? []) t.stop();
    stream = null;
  };
  const opening = navigator.mediaDevices
    .getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 320 }, height: { ideal: 240 } } })
    .then((s) => {
      stream = s;
      if (over) stop(); // answered after the wait was over
    })
    .catch(() => {});
  await Promise.race([opening, new Promise((r) => setTimeout(r, waitMs))]);
  return stop;
}

/** One scan: the camera is on from `start` until `stop` (or the first code `onText` accepts). */
export class QrScanner {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  /** `alt`: what the error messages offer in place of scanning. */
  constructor(private alt = 'compare the digits') {}

  /**
   * Opens the camera (the back one on a phone) into `video` and looks for a
   * QR code a few times a second. `onText`: called with each code read;
   * return true to end the scan (the camera is then off before it returns to the caller).
   */
  async start(video: HTMLVideoElement, onText: (text: string) => boolean): Promise<void> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
    } catch (e) {
      throw cameraError(e, this.alt);
    }
    if (this.stopped) {
      // Cancelled while the permission prompt was open.
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    this.stream = stream;
    this.video = video;
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    try {
      await video.play();
    } catch {
      // Autoplay refused: the frames still arrive once the person taps the picture.
    }
    const native = await nativeDetector();
    let decode: typeof import('jsqr').default | null = null;
    if (!native) {
      try {
        // Loaded only now, and only where the browser can't read a QR code itself.
        decode = (await import('jsqr')).default;
      } catch {
        this.stop();
        throw new Error(`The scanner couldn't be loaded. Check the connection and try again, or ${this.alt}.`);
      }
    }
    if (this.stopped) return;

    const look = async (): Promise<void> => {
      this.timer = null;
      if (this.stopped || !this.video) return;
      const v = this.video;
      let text = '';
      try {
        if (v.readyState >= 2 && v.videoWidth > 0) {
          if (native) {
            text = (await native.detect(v))[0]?.rawValue ?? '';
          } else if (decode) {
            const scale = Math.min(1, DECODE_SIDE / Math.max(v.videoWidth, v.videoHeight));
            const w = Math.max(1, Math.round(v.videoWidth * scale));
            const h = Math.max(1, Math.round(v.videoHeight * scale));
            const c = (this.canvas ??= document.createElement('canvas'));
            if (c.width !== w || c.height !== h) {
              c.width = w;
              c.height = h;
            }
            const ctx = c.getContext('2d', { willReadFrequently: true })!;
            ctx.drawImage(v, 0, 0, w, h);
            const img = ctx.getImageData(0, 0, w, h);
            text = decode(img.data, w, h, { inversionAttempts: 'dontInvert' })?.data ?? '';
          }
        }
      } catch {
        // A frame that can't be read: the next one is tried.
      }
      if (this.stopped) return;
      if (text && onText(text)) return this.stop();
      this.timer = setTimeout(() => void look(), SCAN_EVERY_MS);
    };
    void look();
  }

  /** Camera off, everything released. Safe to call more than once, and before `start` has finished. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    if (this.video) {
      this.video.pause();
      this.video.srcObject = null;
      this.video.removeAttribute('src');
      this.video.load();
    }
    this.video = null;
    if (this.canvas) {
      // Its pixel memory goes back at once (see media.ts).
      this.canvas.width = 0;
      this.canvas.height = 0;
    }
    this.canvas = null;
  }
}
