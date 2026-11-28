// Shrinks attached audio files by re-encoding them to Opus in WebM, in the
// browser, before encryption. Uses WebCodecs through Mediabunny (loaded only
// when needed). Decoding is streamed, so long files don't fill phone memory.
//
// Every attached audio file is re-encoded, whatever its size: besides making
// big files small, it drops tags (artist, album, cover art, comments, which
// can say a lot about the sender). Skipped only when the browser has no Opus
// encoder, the file can't be read, or the result would be bigger than the
// original; then the original is sent (mp3s with their ID3 tags stripped).
// The original file name is never sent.

import { VideoError } from './videoplan.ts';

/** Stereo music; mono sources get the lower rate. */
const STEREO_BITRATE = 64_000;
const MONO_BITRATE = 40_000;
/** Longer than this and phones take too long; send as is (if it fits). */
const MAX_SECONDS = 60 * 60;


export function canShrinkAudio(): boolean {
  return typeof AudioEncoder !== 'undefined' && typeof AudioDecoder !== 'undefined';
}

/** Re-encode every attached audio file the browser can (size and privacy). */
export function wantsShrink(_file: Blob): boolean {
  return canShrinkAudio();
}

export type Shrunk = { data: Blob; mime: 'audio/webm'; dur: number };

/** Re-encodes to Opus/WebM. Returns null when it can't or it wouldn't help. */
export async function shrinkAudio(file: Blob, onProgress?: (p: number) => void): Promise<Shrunk | null> {
  if (!canShrinkAudio()) return null;
  try {
    // Loaded only when needed (about 130 KB gzipped): most chats never use it.
    const { encodeOpus } = await import('./transcode-opus.ts');
    return await encodeOpus(file, { stereo: STEREO_BITRATE, mono: MONO_BITRATE, maxSeconds: MAX_SECONDS }, onProgress);
  } catch {
    return null;
  }
}

// ---------- Video ----------
// A picked video is re-encoded on the device (lib/transcode-video.ts) to a
// short clip that fits the file-size limit: H.264 + AAC in MP4 where the
// browser can encode that, else VP9 / VP8 + Opus in WebM; at most 720p and
// 30 frames a second. It is never sent as a video without that step: a
// browser that can't do it offers the file as a plain file instead.

export interface PreparedVideo {
  data: Blob;
  mime: 'video/mp4' | 'video/webm';
  w: number;
  h: number;
  dur: number;
  /** The first frame, a small JPEG (base64url); '' when it couldn't be made. */
  thumb: string;
}

/** Does this browser have what re-encoding a video needs (WebCodecs)? Which codecs it has is asked when a video is picked. */
export function canConvertVideo(): boolean {
  return typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

/** One video is encoded at a time (an encoder and a decoder each hold a lot of memory): the next waits for the one before. */
let videoLine: Promise<unknown> = Promise.resolve();

/**
 * Re-encodes a video so that it fits `maxBytes`. Throws a VideoError
 * (lib/videoplan.ts) with a line for the screen; `signal` cancels.
 */
export function convertVideo(file: Blob, maxBytes: number, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<PreparedVideo> {
  const run = videoLine.then(async () => {
    if (signal?.aborted) throw new VideoError('cancelled', 'Cancelled.');
    if (!canConvertVideo()) throw new VideoError('unsupported', "This browser can't convert video.");
    let mod: typeof import('./transcode-video.ts');
    try {
      // Loaded only when a video is picked.
      mod = await import('./transcode-video.ts');
    } catch {
      throw new VideoError('failed', "The video converter couldn't be loaded. Check the connection and try again.");
    }
    return mod.encodeVideo(file, maxBytes, onProgress, signal);
  });
  videoLine = run.catch(() => {});
  return run;
}
