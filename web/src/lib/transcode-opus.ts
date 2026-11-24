// The heavy half of transcode.ts, split out so the bundler keeps only the
// audio parts of Mediabunny and loads them on demand. Runs in this browser
// only: Mediabunny is a library (no service, no network); it drives the
// browser's own WebCodecs decoder and encoder.

import {
  ADTS,
  BlobSource,
  BufferTarget,
  Conversion,
  FLAC,
  Input,
  MATROSKA,
  MP3,
  MP4,
  OGG,
  Output,
  Quality,
  WAVE,
  WEBM,
  WebMOutputFormat,
  canEncodeAudio,
} from 'mediabunny';
import type { Shrunk } from './transcode.ts';

export async function encodeOpus(
  file: Blob,
  opt: { stereo: number; mono: number; maxSeconds: number },
  onProgress?: (p: number) => void,
): Promise<Shrunk | null> {
  if (!(await canEncodeAudio('opus'))) return null;
  const input = new Input({ source: new BlobSource(file), formats: [MP3, MP4, WAVE, OGG, FLAC, ADTS, WEBM, MATROSKA] });
  try {
    return await encodeFrom(input, file, opt, onProgress);
  } finally {
    input.dispose(); // every way out: the reader and its decoders are released
  }
}

async function encodeFrom(
  input: Input,
  file: Blob,
  opt: { stereo: number; mono: number; maxSeconds: number },
  onProgress?: (p: number) => void,
): Promise<Shrunk | null> {
  const track = await input.getPrimaryAudioTrack();
  if (!track) return null;
  const dur = await input.computeDuration();
  if (!dur || dur > opt.maxSeconds) return null;
  const channels = Math.min(2, track.numberOfChannels || 2);
  const target = new BufferTarget();
  const output = new Output({ format: new WebMOutputFormat(), target });
  const conv = await Conversion.init({
    input,
    output,
    video: { discard: true },
    audio: {
      codec: 'opus',
      numberOfChannels: channels,
      sampleRate: 48_000,
      quality: new Quality({ bitrate: channels > 1 ? opt.stereo : opt.mono }),
      forceTranscode: true,
    },
    tags: {}, // drop artist, cover art, comments
    showWarnings: false,
  });
  if (!conv.isValid) return null;
  if (onProgress) conv.onProgress = (p) => onProgress(p);
  await conv.execute();
  const buf = target.buffer;
  // Smaller, or about the same (tags gone is worth it); clearly bigger: keep the original.
  if (!buf || buf.byteLength > file.size * 1.1) return null;
  return { data: new Blob([buf], { type: 'audio/webm' }), mime: 'audio/webm', dur: Math.round(dur) };
}
