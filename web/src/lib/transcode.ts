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
