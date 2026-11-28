// How a video is re-encoded so that it fits the file-size limit: the size on
// screen, the bitrates, and whether it can fit at all. Pure (no DOM): the
// unit test runs it in Node. The encoding itself is in transcode-video.ts.
//
// The bitrate follows from the clip's length: (limit - a margin) / seconds,
// minus the sound. The longer the clip, the smaller the picture: 720p while
// there is room for it, then 480p, then 360p. Under 360p's lowest bitrate
// the clip is refused, with how many seconds would fit.

export interface VideoTier {
  /** Longest and shortest side of the picture, at most. */
  long: number;
  short: number;
  /** Video bitrate that looks good at this size, and the least it is encoded with (bits per second). */
  target: number;
  min: number;
}

/** Best first. */
export const VIDEO_TIERS: readonly VideoTier[] = [
  { long: 1280, short: 720, target: 1_800_000, min: 900_000 },
  { long: 854, short: 480, target: 1_000_000, min: 500_000 },
  { long: 640, short: 360, target: 600_000, min: 250_000 },
];

export const VIDEO_MAX_FPS = 30;
/** Sound: stereo normally; mono at the low rate when the picture needs the room. */
export const VIDEO_AUDIO_BITRATE = 64_000;
export const VIDEO_AUDIO_LOW = 32_000;
/** A clip that came with less than this is still encoded with it (bits per second). */
const VIDEO_MIN_RATE = 150_000;
/** Part of the limit that is not planned for: the container's own bytes, and encoders that run a little over. */
const SAFETY = 0.92;
/** Longest clip that is looked at, whatever the limit (decoding takes real time on a phone). */
export const VIDEO_MAX_SECONDS = 10 * 60;

export interface VideoPlan {
  /** The encoded picture's size: even numbers, never larger than the source. */
  w: number;
  h: number;
  /** Bits per second. */
  video: number;
  /** 0: the source has no sound. */
  audio: number;
  /** Mono sound (the low rate). */
  mono: boolean;
  fps: number;
}

export type VideoPlanResult = { ok: true; plan: VideoPlan } | { ok: false; why: 'too-long'; fits: number } | { ok: false; why: 'bad' };

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** The source's size scaled down (never up) to fit a tier, sides even. */
export function fitSize(w: number, h: number, t: Pick<VideoTier, 'long' | 'short'>): { w: number; h: number } {
  const scale = Math.min(1, t.long / Math.max(w, h), t.short / Math.min(w, h));
  return { w: even(w * scale), h: even(h * scale) };
}

/** Seconds of video that fit `maxBytes` at the lowest quality the app sends. */
export function videoSecondsThatFit(maxBytes: number, hasAudio: boolean): number {
  const floor = VIDEO_TIERS[VIDEO_TIERS.length - 1].min + (hasAudio ? VIDEO_AUDIO_LOW : 0);
  return Math.floor((maxBytes * 8 * SAFETY) / floor);
}

/**
 * Plans the encode of a clip of `dur` seconds and `w` x `h` (as shown, after
 * rotation) into at most `maxBytes`. `srcBytes`: the picked file's size; a
 * clip is never encoded at a higher rate than it came with. `scale` (0..1]:
 * a second try after a result that came out too big asks for less.
 */
export function planVideo(o: { dur: number; w: number; h: number; hasAudio: boolean; maxBytes: number; srcBytes?: number; fps?: number; scale?: number }): VideoPlanResult {
  const { dur, w, h, hasAudio, maxBytes } = o;
  if (!(dur > 0) || !(w >= 2) || !(h >= 2) || !(maxBytes > 0) || !Number.isFinite(dur + w + h + maxBytes)) return { ok: false, why: 'bad' };
  const fits = videoSecondsThatFit(maxBytes, hasAudio);
  if (dur > VIDEO_MAX_SECONDS) return { ok: false, why: 'too-long', fits: Math.min(fits, VIDEO_MAX_SECONDS) };
  // Bits per second for everything, sound included.
  const total = ((maxBytes * 8 * SAFETY) / dur) * Math.min(1, Math.max(0.1, o.scale ?? 1));
  // What the source itself had: more than that only makes the file bigger, not better.
  const srcRate = o.srcBytes && o.srcBytes > 0 ? (o.srcBytes * 8) / dur : Infinity;
  const fps = Math.min(VIDEO_MAX_FPS, o.fps && o.fps > 1 ? o.fps : VIDEO_MAX_FPS);
  const last = VIDEO_TIERS.length - 1;
  for (let i = 0; i <= last; i++) {
    const t = VIDEO_TIERS[i];
    // The sound steps down to mono only on the smallest picture, and only when that is what makes it fit.
    for (const audio of hasAudio ? (i === last ? [VIDEO_AUDIO_BITRATE, VIDEO_AUDIO_LOW] : [VIDEO_AUDIO_BITRATE]) : [0]) {
      const room = total - audio;
      if (room < t.min) continue;
      const video = Math.round(Math.min(t.target, room, Math.max(VIDEO_MIN_RATE, srcRate - audio)));
      return { ok: true, plan: { ...fitSize(w, h, t), video, audio, mono: audio === VIDEO_AUDIO_LOW, fps } };
    }
  }
  return { ok: false, why: 'too-long', fits };
}

/** "about 4 minutes" / "about 45 seconds", for "too long: about N fit". */
export function secondsText(s: number): string {
  if (s >= 120) return `about ${Math.floor(s / 60)} minutes`;
  if (s >= 60) return 'about a minute';
  return `about ${Math.max(1, Math.floor(s / 5) * 5 || Math.floor(s))} seconds`;
}

/** Is this picked file a video, by its type or (when the browser gives none) its name? */
export function looksLikeVideo(type: string, name: string): boolean {
  if (type.startsWith('video/')) return true;
  return type === '' && /\.(mp4|m4v|mov|webm|mkv|3gp)$/i.test(name);
}

/** Size of the first-frame preview that travels with a video: tried from the largest down until it fits the payload. */
export const VIDEO_THUMB_SIDES = [160, 128, 96, 64] as const;
/** Bytes a preview may have (its base64url text must fit MAX_THUMB_CHARS). */
export const VIDEO_THUMB_BYTES = 5_900;

/**
 * Why a video can't be sent as a video. `unsupported`: this browser has no
 * video encoder; `unreadable`: it can't read or decode the file; `too-long`:
 * it can't fit the size limit; `cancelled`: the person stopped it; `failed`:
 * anything else. The message is a line for the screen.
 */
export class VideoError extends Error {
  code: 'unsupported' | 'unreadable' | 'too-long' | 'cancelled' | 'failed';
  constructor(code: VideoError['code'], message: string) {
    super(message);
    this.name = 'VideoError';
    this.code = code;
  }
}
