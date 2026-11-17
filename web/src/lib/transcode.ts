// Shrinks attached audio files by re-encoding them to Opus in WebM, in the
// browser, before encryption. Uses WebCodecs through Mediabunny (loaded only
// when needed). Decoding is streamed, so long files don't fill phone memory.
//
// Skipped (the file is sent as it is) when:
// - the browser has no Opus encoder (no WebCodecs AudioEncoder),
// - the file is small already (under SHRINK_FROM_BYTES) and not raw PCM,
// - the file can't be read, or the result wouldn't be clearly smaller.
// Tags (artist, cover art, comments) are dropped: they're metadata the
// recipient doesn't need.

export const SHRINK_FROM_BYTES = 1024 * 1024;
/** Stereo music; mono sources get the lower rate. */
const STEREO_BITRATE = 64_000;
const MONO_BITRATE = 40_000;
/** Longer than this and phones take too long; send as is (if it fits). */
const MAX_SECONDS = 60 * 60;

const RAW = new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/aiff', 'audio/x-aiff', 'audio/flac', 'audio/x-flac']);

export function canShrinkAudio(): boolean {
  return typeof AudioEncoder !== 'undefined' && typeof AudioDecoder !== 'undefined';
}

/** Worth trying: big enough, or uncompressed/lossless at any size. */
export function wantsShrink(file: Blob): boolean {
  return canShrinkAudio() && (file.size >= SHRINK_FROM_BYTES || RAW.has(file.type));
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
