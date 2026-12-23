// Media: shrink images (an animated GIF goes as it is), wrap other files, encrypt files in chunks, upload to the recipient's
// inbox, download and decrypt from my own inbox. A fresh random key per file;
// the key travels only inside the end-to-end encrypted message.
// Group media is uploaded once, to my own inbox, with the other members as
// readers; they download it from there (`BlobRef.at` says whose inbox).

import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  blobKey,
  AUDIO_MIMES,
  AVATAR_SIDE,
  MAX_AVATAR_BYTES,
  isAvatar,
  FILE_MIME,
  H_FROM,
  routeHeaders,
  routeLearned,
  routeHost,
  type FedRoute,
  FED_REASON_HEADER,
  fedReasonText,
  fedRetryable,
  H_NONCE,
  H_READERS,
  H_SIG,
  H_TS,
  MAX_BLOB_READERS,
  blobSharePutSigningBytes,
  IMAGE_MIMES,
  MAX_MEDIA_BYTES,
  MEMBER_HEADER,
  blobAD,
  blobGetSigningBytes,
  blobPutSigningBytes,
  chunkNonce,
  cleanFileName,
  fromB64url,
  randomBytes,
  toB64url,
  type BlobRef,
} from '@cha7/shared';
import type { Identity } from './identity.ts';
import { SendError, heldError, refusedError } from './inbox.ts';
import { HeldError, RefusedError, signedFetch } from './clock.ts';
import { CertError, certRefused, memberCert } from './cert.ts';
import { HUGE_IMAGE, isHugeImage, thumbOk } from './imagesize.ts';

export const MAX_IMAGE_SIDE = 1600;
const THUMB_SIDE = 40;

export interface PreparedImage {
  data: Blob;
  mime: string;
  w: number;
  h: number;
  thumb: string;
}

export interface PreparedAudio {
  data: Blob;
  mime: string;
  dur: number;
  fname?: string;
}

/** An animated GIF wider or taller than this is sent as a still photo instead (shrunk like any photo). */
export const MAX_GIF_SIDE = 4096;

export const isAudioMime = (m: string): boolean => (AUDIO_MIMES as readonly string[]).includes(m);
export const isImageFile = (f: File): boolean => f.type.startsWith('image/') && f.type !== 'image/svg+xml';

/** Normalizes recorder/file types ("audio/webm;codecs=opus" -> "audio/webm", "audio/m4a" -> "audio/x-m4a"). */
export function normalizeAudioMime(t: string): string | null {
  const base = t.split(';')[0].trim().toLowerCase();
  const m = base === 'audio/m4a' ? 'audio/x-m4a' : base === 'audio/mp3' ? 'audio/mpeg' : base;
  return isAudioMime(m) ? m : null;
}

/**
 * Any other file, as it goes into a chat: its bytes unchanged, typed
 * application/octet-stream (its real type is neither sent nor kept, so no
 * browser shows or runs it), under a cleaned name.
 */
export function fileAttachment(f: File): { kind: 'file'; data: Blob; mime: string; fname: string } {
  return { kind: 'file', data: new Blob([f], { type: FILE_MIME }), mime: FILE_MIME, fname: cleanFileName(f.name) };
}

function canvasBlob(c: HTMLCanvasElement, type: string, q: number): Promise<Blob | null> {
  return new Promise((r) => c.toBlob(r, type, q));
}

/**
 * Gives a canvas's pixel memory back at once. iOS Safari has a hard limit on
 * the total canvas memory of a page and keeps a canvas's backing store until
 * it is collected, which can be long after the photo was sent.
 */
export function freeCanvas(c: HTMLCanvasElement): void {
  c.width = 0;
  c.height = 0;
}

/** Can this browser encode WebP from a canvas? Asked once (Safari can't: it answers with a PNG). */
let webpEncode: boolean | null = null;
function canEncodeWebp(): boolean {
  if (webpEncode === null) {
    try {
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      webpEncode = c.toDataURL('image/webp').startsWith('data:image/webp');
      freeCanvas(c);
    } catch {
      webpEncode = false;
    }
  }
  return webpEncode;
}

/**
 * Why a picked picture could not be made into a photo. 'huge': over
 * MAX_IMAGE_PIXELS (lib/imagesize.ts), never decoded. 'unreadable': not a
 * picture this browser can decode (HEIC on most, a camera raw file).
 */
export class PhotoError extends Error {
  code: 'huge' | 'unreadable';
  constructor(code: PhotoError['code'], message: string) {
    super(message);
    this.name = 'PhotoError';
    this.code = code;
  }
}

/**
 * Decodes a picture onto a canvas, at most 1600 px on its long side: the
 * photo's working size. The caller owns the canvas and gives it back with
 * `freeCanvas` (the photo editor works on it in between).
 */
export async function decodeToCanvas(file: Blob): Promise<HTMLCanvasElement> {
  // Measured before it is decoded: a picture over the limit would freeze or close the tab.
  if (await isHugeImage(file)) throw new PhotoError('huge', HUGE_IMAGE);
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new PhotoError('unreadable', "Can't read that image.");
  }
  const c = document.createElement('canvas');
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bmp.width, bmp.height));
    c.width = Math.max(1, Math.round(bmp.width * scale));
    c.height = Math.max(1, Math.round(bmp.height * scale));
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
    return c;
  } catch (e) {
    freeCanvas(c);
    throw e;
  } finally {
    // Every way out: the decoded photo is released right after it is drawn.
    bmp.close();
  }
}

/**
 * Encodes a canvas as the photo that is sent (WebP, or JPEG where WebP can't
 * be encoded) with its small preview. Nothing but pixels goes in, so no
 * metadata comes out. The canvas stays the caller's (it is not freed here).
 */
export async function encodeCanvas(c: HTMLCanvasElement): Promise<PreparedImage> {
  const w = c.width;
  const h = c.height;
  if (!w || !h) throw new Error("Can't encode that image.");
  const t = document.createElement('canvas');
  try {
    const ts = THUMB_SIDE / Math.max(w, h);
    t.width = Math.max(1, Math.round(w * ts));
    t.height = Math.max(1, Math.round(h * ts));
    t.getContext('2d')!.drawImage(c, 0, 0, t.width, t.height);

    // Where WebP can't be encoded (Safari) the photo goes straight to JPEG, not through a wasted first encode.
    let data = canEncodeWebp() ? await canvasBlob(c, 'image/webp', 0.82) : null;
    if (data && data.type !== 'image/webp') {
      webpEncode = false; // the one-pixel check was wrong: don't try again
      data = null;
    }
    data ??= await canvasBlob(c, 'image/jpeg', 0.85);
    if (!data || !(IMAGE_MIMES as readonly string[]).includes(data.type)) throw new Error("Can't encode that image.");
    if (data.size > MAX_MEDIA_BYTES) throw new Error('Image is too big.');

    const tb = await canvasBlob(t, 'image/jpeg', 0.5);
    const thumb = tb ? toB64url(new Uint8Array(await tb.arrayBuffer())) : '';
    return { data, mime: data.type, w, h, thumb };
  } finally {
    freeCanvas(t);
  }
}

/** The steps a profile photo is tried at until it is small enough: its side in px, then the encoder's quality. */
const AVATAR_SIDES = [AVATAR_SIDE, 192, 128, 96];
const AVATAR_QUALITIES = [0.8, 0.65, 0.5, 0.35];

/**
 * Makes a profile photo from the square part `r` of a canvas: 256 x 256 px
 * (smaller if the part is), WebP, or JPEG where WebP can't be encoded, as
 * base64url. It must fit one envelope (MAX_AVATAR_BYTES): the quality goes
 * down first, then the size. Only pixels go in, so no metadata comes out.
 */
export async function encodeAvatar(src: HTMLCanvasElement, r: { x: number; y: number; w: number; h: number }): Promise<string> {
  if (r.w < 1 || r.h < 1) throw new Error("Can't use that picture.");
  const c = document.createElement('canvas');
  try {
    for (const max of AVATAR_SIDES) {
      const side = Math.max(1, Math.min(max, Math.round(Math.min(r.w, r.h))));
      c.width = side;
      c.height = side;
      const ctx = c.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, side, side);
      for (const mime of canEncodeWebp() ? ['image/webp', 'image/jpeg'] : ['image/jpeg']) {
        for (const q of AVATAR_QUALITIES) {
          const data = await canvasBlob(c, mime, q);
          if (!data || data.type !== mime) break; // this browser doesn't write that type
          if (data.size > MAX_AVATAR_BYTES) continue;
          const img = toB64url(new Uint8Array(await data.arrayBuffer()));
          if (isAvatar(img)) return img;
        }
      }
    }
    throw new Error("Can't make that picture small enough.");
  } finally {
    freeCanvas(c);
  }
}

/** Shrinks to 1600 px on the long side and re-encodes (drops metadata like GPS too). */
export async function prepareImage(file: Blob): Promise<PreparedImage> {
  const c = await decodeToCanvas(file);
  try {
    return await encodeCanvas(c);
  } finally {
    // Every way out, errors too: the canvas's pixel memory goes back at once.
    freeCanvas(c);
  }
}

// ---------- Animated GIFs ----------
// A photo is re-encoded (1600 px, WebP or JPEG), which keeps one frame of a
// GIF. An animated GIF is sent as the file it is instead, minus what isn't
// picture: comments, text, and application blocks other than the loop count
// (XMP and the like), and anything after the end marker.

const GIF_LOOP_APPS = ['NETSCAPE2.0', 'ANIMEXTS1.0'];

export interface GifInfo {
  w: number;
  h: number;
  /** Number of pictures in the file: more than one means it is animated. */
  frames: number;
  /** The file's bytes without its metadata blocks, in order (views into the input, nothing copied). */
  parts: Uint8Array[];
}

/** Does it start like a GIF ("GIF87a" / "GIF89a")? The first six bytes are enough. */
export function isGifHead(b: Uint8Array): boolean {
  return b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61;
}

/**
 * Walks a GIF's blocks: its size, how many pictures it holds, and the bytes
 * worth keeping. null: not a GIF, or not one this reader follows to its end
 * marker (cut off, or with a block it doesn't know); such a file is never
 * sent as it is.
 */
export function readGif(b: Uint8Array): GifInfo | null {
  if (b.length < 14 || !isGifHead(b)) return null;
  const w = b[6] | (b[7] << 8);
  const h = b[8] | (b[9] << 8);
  let p = 13;
  if (b[10] & 0x80) p += 3 * (1 << ((b[10] & 7) + 1)); // global colour table
  /** The index after a run of data sub-blocks (each: a length byte and that many bytes; 0 ends the run). -1: cut off. */
  const afterBlocks = (at: number): number => {
    for (;;) {
      if (at >= b.length) return -1;
      const n = b[at];
      at += 1 + n;
      if (n === 0) return at;
    }
  };
  const keep: [number, number][] = [[0, p]];
  let frames = 0;
  for (;;) {
    if (p >= b.length) return null; // no end marker
    const start = p;
    const kind = b[p];
    if (kind === 0x3b) {
      keep.push([p, p + 1]); // the end marker; what follows it is dropped
      break;
    }
    if (kind === 0x2c) {
      // A picture: descriptor (10 bytes), its own colour table if any, the code size, the data.
      if (p + 10 > b.length) return null;
      const flags = b[p + 9];
      p += 10;
      if (flags & 0x80) p += 3 * (1 << ((flags & 7) + 1));
      p = afterBlocks(p + 1);
      if (p < 0) return null;
      frames++;
      keep.push([start, p]);
      continue;
    }
    if (kind !== 0x21 || p + 2 > b.length) return null;
    const label = b[p + 1];
    const end = afterBlocks(p + 2);
    if (end < 0) return null;
    // Kept: the timing of a frame (graphic control), and the loop count. Dropped: comments, text, every other application block.
    let wanted = label === 0xf9;
    if (label === 0xff && b[p + 2] === 11) {
      let id = '';
      for (let i = p + 3; i < p + 14 && i < b.length; i++) id += String.fromCharCode(b[i]);
      wanted = GIF_LOOP_APPS.includes(id);
    }
    if (wanted) keep.push([start, end]);
    p = end;
  }
  // Neighbouring ranges become one piece.
  const parts: Uint8Array[] = [];
  let from = keep[0][0];
  let to = keep[0][1];
  for (const [a, z] of keep.slice(1)) {
    if (a === to) {
      to = z;
      continue;
    }
    parts.push(b.subarray(from, to));
    from = a;
    to = z;
  }
  parts.push(b.subarray(from, to));
  return { w, h, frames, parts };
}

/** Is this file a GIF by its first bytes (whatever its name or type says)? */
export async function isGifFile(file: Blob): Promise<boolean> {
  if (file.size < 14) return false;
  return isGifHead(new Uint8Array(await file.slice(0, 6).arrayBuffer()));
}

/**
 * An animated GIF as it goes into a chat: the file itself (so it still
 * moves), without its metadata blocks, with a small preview of its first
 * frame. null: not an animated GIF this app sends as it is (a single picture,
 * a damaged file, one that is too large on screen); the caller then treats it
 * as any photo. Throws when it is animated but over `maxBytes`.
 */
export async function prepareGif(file: Blob, maxBytes: number): Promise<PreparedImage | null> {
  if (!(await isGifFile(file))) return null;
  // Read only what could be sent anyway (a GIF many times the limit is not parsed to find out).
  if (file.size > maxBytes * 2) throw new Error(`That GIF is too big (at most ${Math.round(maxBytes / 1048576)} MB).`);
  const info = readGif(new Uint8Array(await file.arrayBuffer()));
  if (!info || info.frames < 2 || !info.w || !info.h || info.w > MAX_GIF_SIDE || info.h > MAX_GIF_SIDE) return null;
  const data = new Blob(info.parts as Uint8Array<ArrayBuffer>[], { type: 'image/gif' });
  if (data.size > maxBytes) throw new Error(`That GIF is ${(data.size / 1048576).toFixed(1)} MB (at most ${Math.round(maxBytes / 1048576)} MB).`);
  let thumb = '';
  try {
    // The first frame, for the small blurred preview.
    const bmp = await createImageBitmap(data);
    const t = document.createElement('canvas');
    try {
      const ts = THUMB_SIDE / Math.max(bmp.width, bmp.height);
      t.width = Math.max(1, Math.round(bmp.width * ts));
      t.height = Math.max(1, Math.round(bmp.height * ts));
      t.getContext('2d')!.drawImage(bmp, 0, 0, t.width, t.height);
      const tb = await canvasBlob(t, 'image/jpeg', 0.5);
      if (tb) thumb = toB64url(new Uint8Array(await tb.arrayBuffer()));
    } finally {
      bmp.close();
      freeCanvas(t);
    }
  } catch {
    // A browser that can't decode it here still sends it: the preview is optional.
  }
  return { data, mime: 'image/gif', w: info.w, h: info.h, thumb };
}

/** Reads an audio file's length in seconds (0 if the browser can't tell). */
export function audioDuration(data: Blob): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(data);
    const a = new Audio();
    let over = false;
    const done = (d: number) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      a.onloadedmetadata = a.onerror = null;
      // Safari keeps a media element's decoder (and the file behind it) until its source is taken away.
      a.removeAttribute('src');
      a.load();
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(d) ? Math.round(d) : 0);
    };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(0);
    const timer = setTimeout(() => done(0), 5000);
    a.src = url;
  });
}

/**
 * Removes ID3 tags (artist, album, cover art, comments) from an mp3: the ID3v2
 * block at the start and the 128-byte ID3v1 block at the end. Other formats
 * are returned unchanged. Used when the browser can't re-encode.
 */
export async function stripId3(file: Blob): Promise<Blob> {
  if (normalizeAudioMime(file.type) !== 'audio/mpeg') return file;
  const b = new Uint8Array(await file.arrayBuffer());
  let start = 0;
  // ID3v2 (possibly repeated): "ID3", version(2), flags(1), size(4, syncsafe) [+ 10 footer]
  while (b.length - start > 10 && b[start] === 0x49 && b[start + 1] === 0x44 && b[start + 2] === 0x33) {
    const size = ((b[start + 6] & 0x7f) << 21) | ((b[start + 7] & 0x7f) << 14) | ((b[start + 8] & 0x7f) << 7) | (b[start + 9] & 0x7f);
    const footer = b[start + 5] & 0x10 ? 10 : 0;
    start += 10 + size + footer;
  }
  let end = b.length;
  if (end - start > 128 && b[end - 128] === 0x54 && b[end - 127] === 0x41 && b[end - 126] === 0x47) end -= 128; // "TAG"
  return start === 0 && end === b.length ? file : new Blob([b.subarray(Math.min(start, end), end)], { type: file.type });
}

export async function prepareAudio(file: Blob, fname?: string, maxBytes: number = MAX_MEDIA_BYTES): Promise<PreparedAudio> {
  const mime = normalizeAudioMime(file.type);
  if (!mime) throw new Error('That audio format is not supported.');
  if (file.size > maxBytes) throw new Error(`Audio is over ${Math.round(maxBytes / 1048576)} MB.`);
  return { data: file, mime, dur: await audioDuration(file), fname };
}

// ---------- Encryption + transfer ----------

// The pure half (a file's key, its encrypted chunks) is in blobcrypt.ts: the command-line sender shares it.
export { encryptChunks, newBlobRef } from './blobcrypt.ts';

/**
 * Uploads every chunk to the recipient's inbox. Idempotent: safe to retry.
 * `readers` (only to my own inbox): a shared upload, which these members may
 * download from there (group media: one upload for the whole group).
 * `far`: the server `to` lives on, if it is another one than mine
 * (shared/src/fed.ts; its address and, if known, its key): my server passes
 * each chunk on into their inbox there.
 * `signal`: stops the upload (between chunks, and the request under way) with a StoppedError.
 */
export async function uploadChunks(
  me: Identity, to: string, ref: BlobRef, chunks: Uint8Array[], readers?: string[], far: FedRoute | null = null, signal?: AbortSignal,
): Promise<void> {
  const share = readers?.length ? readers : null;
  if (share && (to !== me.pub || share.length > MAX_BLOB_READERS)) throw new SendError('Too many people for one file.', false);
  // A file shared with several readers stays on my own server.
  if (share || to === me.pub) far = null;
  const id = blobKey(ref);
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) throw new StoppedError();
    const body = chunks[i];
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body as Uint8Array<ArrayBuffer>)));
    let res: Response;
    try {
      // A membership certificate that is good now (lib/cert.ts).
      const cert = await memberCert(me);
      // The time in the signature is the app's clock; a refusal for a wrong clock is signed again (lib/clock.ts).
      res = await signedFetch(
        (ts) => ({
          url: `/inbox/${to}/blob/${id}/${i}?n=${ref.n}`,
          init: {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              [H_FROM]: me.pub,
              [H_TS]: String(ts),
              [H_SIG]: me.sign(share ? blobSharePutSigningBytes(to, id, i, ref.n, ts, hash, share) : blobPutSigningBytes(to, id, i, ref.n, ts, hash)),
              [MEMBER_HEADER]: cert,
              ...(share ? { [H_READERS]: share.join(',') } : {}),
              ...routeHeaders(far),
            },
            body: body as Uint8Array<ArrayBuffer>,
            ...(signal ? { signal } : {}),
          },
        }),
        true,
      );
    } catch (e) {
      if (signal?.aborted) throw new StoppedError();
      if (e instanceof RefusedError) throw refusedError();
      if (e instanceof HeldError) throw heldError(e.until);
      if (e instanceof CertError) throw new SendError('Checking in with the server. It goes out by itself in a moment.', true, 503);
      throw new SendError('No connection.', true);
    }
    if (res.status === 202) continue;
    // The other server could not be reached, or does not take it: say why (not trusted, paused, another version, no answer).
    const why = far ? res.headers.get(FED_REASON_HEADER) : null;
    if (why) throw new SendError(fedReasonText(why, routeLearned(res, null)?.home || routeHost(far)), fedRetryable(why), res.status);
    // The certificate was not taken: once, the next try fetches a new one first.
    if ((res.status === 401 || res.status === 403) && certRefused()) throw new SendError('Checking in with the server. It goes out by itself in a moment.', true, 503);
    throw new SendError(
      res.status === 429 ? (to === me.pub ? 'Your file space on the server is full for now; will retry.' : 'Their inbox is full for now; will retry.') : `Upload failed (${res.status}).`,
      res.status >= 500 || res.status === 429,
      res.status,
    );
  }
}

/** Thrown by uploadChunks when its `signal` stopped it (the message was deleted while its file went up): nothing failed. */
export class StoppedError extends Error {}

/** Thrown by downloadFile when the server no longer has the file (404). */
export class GoneError extends Error {}

/**
 * Downloads and decrypts a file. Throws if anything is off. `at`: the inbox
 * that holds it; mine by default, another member's for group media (then the
 * request says who I am and shows my membership: I am one of its readers).
 */
export async function downloadFile(me: Identity, ref: BlobRef, at: string = me.pub): Promise<Uint8Array> {
  const key = fromB64url(ref.key);
  const prefix = fromB64url(ref.nb);
  if (!key || key.length !== 32 || !prefix || prefix.length !== 16) throw new Error('Bad media key.');
  const out = new Uint8Array(ref.size);
  const id = blobKey(ref);
  let off = 0;
  // Group media from another member's inbox: my membership certificate goes along (lib/cert.ts).
  // Without one right now the download fails like one with no connection, and can be tried again.
  const cert = at !== me.pub ? await memberCert(me) : '';
  for (let i = 0; i < ref.n; i++) {
    // (A new nonce each time it is signed: the inbox takes each one once.)
    const res = await signedFetch((ts) => {
      const nonce = toB64url(randomBytes(16));
      return {
        url: `/inbox/${at}/blob/${id}/${i}`,
        init: {
          headers: {
            [H_TS]: String(ts), [H_NONCE]: nonce, [H_SIG]: me.sign(blobGetSigningBytes(at, id, i, ts, nonce)),
            ...(at !== me.pub ? { [H_FROM]: me.pub, [MEMBER_HEADER]: cert } : {}),
          },
        },
      };
    }, true);
    if (res.status === 404) throw new GoneError('This file is no longer on the server.');
    if (!res.ok) throw new Error(`Download failed (${res.status}).`);
    const ct = new Uint8Array(await res.arrayBuffer());
    const part = xchacha20poly1305(key, chunkNonce(prefix, i), blobAD(id, i, ref.n)).decrypt(ct);
    if (off + part.length > out.length) throw new Error('File is larger than announced.');
    out.set(part, off);
    off += part.length;
  }
  if (off !== ref.size) throw new Error('File is incomplete.');
  return out;
}

/** Previews already measured (see `thumbOk`): a list redraws often, each preview is measured once. */
const thumbsOk = new Map<string, boolean>();

/** The small preview that came with a message, as a data URL. '': none, or one that states a size no preview has (it is not shown). */
export const thumbUrl = (thumb?: string): string => {
  if (!thumb) return '';
  let ok = thumbsOk.get(thumb);
  if (ok === undefined) {
    if (thumbsOk.size >= 2000) thumbsOk.clear();
    ok = thumbOk(thumb);
    thumbsOk.set(thumb, ok);
  }
  return ok ? `data:image/jpeg;base64,${thumb.replace(/-/g, '+').replace(/_/g, '/')}` : '';
};

export const fmtDur = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
