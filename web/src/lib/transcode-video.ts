// The heavy half of video sending, split out like transcode-opus.ts so that
// Mediabunny's video parts are loaded only when someone attaches a video.
// Runs in this browser only: Mediabunny is a library (no service, no
// network); it drives the browser's own WebCodecs decoders and encoders.
//
// A clip is always re-encoded, never passed through: that is what drops its
// metadata (where and when it was filmed, the camera, extra tracks) and what
// makes it fit the file-size limit. Only the first video and the first audio
// track are read; nothing else of the file reaches the output.

import {
  BlobSource,
  BufferTarget,
  CanvasSink,
  Conversion,
  ConversionCanceledError,
  Input,
  MATROSKA,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  Quality,
  WEBM,
  WebMOutputFormat,
  canEncodeAudio,
  canEncodeVideo,
  type InputAudioTrack,
  type InputVideoTrack,
} from 'mediabunny';
import { toB64url } from '@cha7/shared';
import { VIDEO_THUMB_BYTES, VIDEO_THUMB_SIDES, VideoError, planVideo, secondsText, type VideoPlan } from './videoplan.ts';
import type { PreparedVideo } from './transcode.ts';

interface Codecs {
  mime: 'video/mp4' | 'video/webm';
  video: 'avc' | 'vp9' | 'vp8';
  audio: 'aac' | 'opus';
}

/**
 * What this browser can encode, best first: H.264 + AAC in MP4 (plays
 * everywhere, Safari included), else VP9 or VP8 + Opus in WebM. null: none.
 */
async function pickCodecs(p: VideoPlan): Promise<Codecs | null> {
  const size = { width: p.w, height: p.h, quality: new Quality({ bitrate: p.video }) };
  const sound = (codec: 'aac' | 'opus') => !p.audio || canEncodeAudio(codec, { numberOfChannels: p.mono ? 1 : 2, sampleRate: 48_000, quality: new Quality({ bitrate: p.audio }) });
  if ((await canEncodeVideo('avc', size)) && (await sound('aac'))) return { mime: 'video/mp4', video: 'avc', audio: 'aac' };
  if (!(await sound('opus'))) return null;
  for (const video of ['vp9', 'vp8'] as const) if (await canEncodeVideo(video, size)) return { mime: 'video/webm', video, audio: 'opus' };
  return null;
}

function canvasJpeg(c: HTMLCanvasElement, q: number): Promise<Blob | null> {
  return new Promise((r) => c.toBlob(r, 'image/jpeg', q));
}

/** The clip's first frame as a small JPEG (base64url) that fits the message; '' when it can't be made. */
async function firstFrame(track: InputVideoTrack, w: number, h: number): Promise<string> {
  const c = document.createElement('canvas');
  try {
    const big = VIDEO_THUMB_SIDES[0] / Math.max(w, h);
    const sink = new CanvasSink(track, { width: Math.max(2, Math.round(w * big)), height: Math.max(2, Math.round(h * big)), fit: 'fill' });
    const got = await sink.getCanvas(await track.getFirstTimestamp());
    if (!got) return '';
    const src = got.canvas;
    try {
      for (const side of VIDEO_THUMB_SIDES) {
        const s = side / Math.max(w, h);
        c.width = Math.max(1, Math.round(w * s));
        c.height = Math.max(1, Math.round(h * s));
        c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height);
        const b = await canvasJpeg(c, 0.6);
        if (b && b.size <= VIDEO_THUMB_BYTES) return toB64url(new Uint8Array(await b.arrayBuffer()));
      }
    } finally {
      // The decoded frame's canvas goes back at once (see media.ts).
      src.width = 0;
      src.height = 0;
    }
    return '';
  } catch {
    return ''; // the preview is optional: the video is sent without one
  } finally {
    c.width = 0;
    c.height = 0;
  }
}

async function convert(
  input: Input,
  at: InputAudioTrack | null,
  plan: VideoPlan,
  codecs: Codecs,
  srcFps: number,
  onProgress: ((p: number) => void) | undefined,
  signal: AbortSignal | undefined,
): Promise<ArrayBuffer> {
  const target = new BufferTarget();
  const output = new Output({
    // The index at the start of an MP4, so it plays from the first byte on.
    format: codecs.mime === 'video/mp4' ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(),
    target,
  });
  const conv = await Conversion.init({
    input,
    output,
    // The first video and the first audio track, nothing else (no subtitles, no data tracks).
    tracks: 'primary',
    video: {
      width: plan.w,
      height: plan.h,
      fit: 'fill',
      // A phone clip's rotation is baked into the frames: the size sent with the message is the size on screen.
      allowTransformationMetadata: false,
      ...(srcFps > plan.fps + 0.5 ? { frameRate: plan.fps } : {}),
      codec: codecs.video,
      quality: new Quality({ bitrate: plan.video }),
      keyFrameInterval: 3,
      forceTranscode: true,
    },
    audio: at && plan.audio
      ? { codec: codecs.audio, numberOfChannels: plan.mono ? 1 : Math.min(2, at.numberOfChannels || 2), sampleRate: 48_000, quality: new Quality({ bitrate: plan.audio }), forceTranscode: true }
      : { discard: true },
    tags: {}, // no title, no location, no creation time
    showWarnings: false,
  });
  if (!conv.isValid || !conv.utilizedTracks.some((t) => t.isVideoTrack())) throw new VideoError('unreadable', "This browser can't convert that video.");
  // The sound was planned for but didn't make it into the conversion: never silent without saying so.
  if (at && plan.audio && !conv.utilizedTracks.some((t) => t.isAudioTrack())) throw new VideoError('unsupported', "This browser can't convert that video's sound.");
  if (onProgress) conv.onProgress = (p) => onProgress(p);
  const abort = () => void conv.cancel().catch(() => {});
  if (signal?.aborted) throw new VideoError('cancelled', 'Cancelled.');
  signal?.addEventListener('abort', abort);
  try {
    await conv.execute();
  } catch (e) {
    if (e instanceof ConversionCanceledError || signal?.aborted) throw new VideoError('cancelled', 'Cancelled.');
    throw e;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  const buf = target.buffer;
  if (!buf || !buf.byteLength) throw new VideoError('failed', 'The video could not be converted.');
  return buf;
}

export async function encodeVideo(file: Blob, maxBytes: number, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<PreparedVideo> {
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF, WEBM, MATROSKA] });
  try {
    let vt: InputVideoTrack | null;
    let dur: number;
    try {
      vt = await input.getPrimaryVideoTrack();
      dur = vt ? await input.computeDuration() : 0;
    } catch {
      throw new VideoError('unreadable', "Can't read that video file.");
    }
    if (!vt || !(dur > 0)) throw new VideoError('unreadable', "Can't read that video file.");
    if (!(await vt.canDecode())) throw new VideoError('unreadable', "This browser can't play that kind of video, so it can't convert it.");
    let at: InputAudioTrack | null = null;
    try {
      at = await input.getPrimaryAudioTrack();
    } catch {
      at = null;
    }
    // A clip is never sent silent without saying so: sound this browser can't decode means no video message.
    if (at && !(typeof AudioDecoder !== 'undefined' && typeof AudioEncoder !== 'undefined' && (await at.canDecode())))
      throw new VideoError('unsupported', "This browser can't convert that video's sound.");
    const w = vt.displayWidth;
    const h = vt.displayHeight;
    let srcFps = 0;
    try {
      srcFps = (await vt.computePacketStats(90)).averagePacketRate || 0;
    } catch {
      srcFps = 0;
    }

    let scale = 1;
    for (let attempt = 0; ; attempt++) {
      const res = planVideo({ dur, w, h, hasAudio: !!at, maxBytes, srcBytes: file.size, fps: srcFps || undefined, scale });
      if (!res.ok) {
        if (res.why === 'too-long') throw new VideoError('too-long', `That video is too long: ${secondsText(res.fits)} fit.`);
        throw new VideoError('unreadable', "Can't read that video file.");
      }
      const plan = res.plan;
      const codecs = await pickCodecs(plan);
      if (!codecs) throw new VideoError('unsupported', at ? "This browser can't encode video with sound." : "This browser can't encode video.");
      // The second pass shows as the second half of the bar.
      const buf = await convert(input, at, plan, codecs, srcFps, onProgress && ((p) => onProgress(attempt ? 0.5 + p / 2 : p)), signal);
      if (buf.byteLength <= maxBytes) {
        if (signal?.aborted) throw new VideoError('cancelled', 'Cancelled.');
        const thumb = await firstFrame(vt, plan.w, plan.h);
        return { data: new Blob([buf], { type: codecs.mime }), mime: codecs.mime, w: plan.w, h: plan.h, dur: Math.max(1, Math.round(dur)), thumb };
      }
      // The encoder ran over the limit: once more, asking for less by as much as it was over (and a little).
      if (attempt >= 1) throw new VideoError('too-long', `That video is too long: ${secondsText(Math.floor((dur * maxBytes) / buf.byteLength))} fit.`);
      scale = (maxBytes / buf.byteLength) * 0.9;
    }
  } catch (e) {
    if (e instanceof VideoError) throw e;
    throw new VideoError('failed', 'The video could not be converted.');
  } finally {
    input.dispose(); // every way out: the reader and its decoders are released
  }
}
