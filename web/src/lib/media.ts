// Media: shrink images, wrap other files, encrypt files in chunks, upload to the recipient's
// inbox, download and decrypt from my own inbox. A fresh random key per file;
// the key travels only inside the end-to-end encrypted message.
// Group media is uploaded once, to my own inbox, with the other members as
// readers; they download it from there (`BlobRef.at` says whose inbox).

import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  AUDIO_MIMES,
  CHUNK_BYTES,
  FILE_MIME,
  H_FROM,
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
import { SendError } from './inbox.ts';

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
function freeCanvas(c: HTMLCanvasElement): void {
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

/** Shrinks to 1600 px on the long side and re-encodes (drops metadata like GPS too). */
export async function prepareImage(file: Blob): Promise<PreparedImage> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error("Can't read that image.");
  }
  const c = document.createElement('canvas');
  const t = document.createElement('canvas');
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    c.width = w;
    c.height = h;
    c.getContext('2d')!.drawImage(bmp, 0, 0, w, h);
    // The thumbnail is drawn now, so the decoded photo can go before the slow encodes.
    const ts = THUMB_SIDE / Math.max(w, h);
    t.width = Math.max(1, Math.round(w * ts));
    t.height = Math.max(1, Math.round(h * ts));
    t.getContext('2d')!.drawImage(bmp, 0, 0, t.width, t.height);
    bmp.close();

    // Where WebP can't be encoded (Safari) the photo goes straight to JPEG, not through a wasted first encode.
    let data = canEncodeWebp() ? await canvasBlob(c, 'image/webp', 0.82) : null;
    if (data && data.type !== 'image/webp') {
      webpEncode = false; // the one-pixel check was wrong: don't try again
      data = null;
    }
    data ??= await canvasBlob(c, 'image/jpeg', 0.85);
    freeCanvas(c);
    if (!data || !(IMAGE_MIMES as readonly string[]).includes(data.type)) throw new Error("Can't encode that image.");
    if (data.size > MAX_MEDIA_BYTES) throw new Error('Image is too big.');

    const tb = await canvasBlob(t, 'image/jpeg', 0.5);
    const thumb = tb ? toB64url(new Uint8Array(await tb.arrayBuffer())) : '';
    return { data, mime: data.type, w, h, thumb };
  } finally {
    // Every way out, errors too: the decoded photo and both canvases are released.
    bmp.close();
    freeCanvas(c);
    freeCanvas(t);
  }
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

export async function prepareAudio(file: Blob, fname?: string): Promise<PreparedAudio> {
  const mime = normalizeAudioMime(file.type);
  if (!mime) throw new Error('That audio format is not supported.');
  if (file.size > MAX_MEDIA_BYTES) throw new Error('Audio is over 10 MB.');
  return { data: file, mime, dur: await audioDuration(file), fname };
}

// ---------- Encryption + transfer ----------

/** A fresh id, key and nonce prefix for a file of `size` bytes. */
export function newBlobRef(size: number): BlobRef {
  if (size <= 0 || size > MAX_MEDIA_BYTES) throw new Error('File is empty or over 10 MB.');
  return {
    id: toB64url(randomBytes(16)),
    key: toB64url(randomBytes(32)),
    nb: toB64url(randomBytes(16)),
    n: Math.ceil(size / CHUNK_BYTES),
    size,
  };
}

/**
 * Encrypts a file into chunks. Deterministic for a given ref and content, so
 * a retry after a crash re-creates exactly the same chunks (no nonce reuse
 * with different data).
 */
export function encryptChunks(ref: BlobRef, bytes: Uint8Array): Uint8Array[] {
  const key = fromB64url(ref.key);
  const prefix = fromB64url(ref.nb);
  if (!key || !prefix || bytes.length !== ref.size) throw new Error('File changed since it was queued.');
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < ref.n; i++) {
    const part = bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
    chunks.push(xchacha20poly1305(key, chunkNonce(prefix, i), blobAD(ref.id, i, ref.n)).encrypt(part));
  }
  return chunks;
}

/**
 * Uploads every chunk to the recipient's inbox. Idempotent: safe to retry.
 * `readers` (only to my own inbox): a shared upload, which these members may
 * download from there (group media: one upload for the whole group).
 */
export async function uploadChunks(me: Identity, to: string, ref: BlobRef, chunks: Uint8Array[], readers?: string[]): Promise<void> {
  const share = readers?.length ? readers : null;
  if (share && (to !== me.pub || share.length > MAX_BLOB_READERS)) throw new SendError('Too many people for one file.', false);
  for (let i = 0; i < chunks.length; i++) {
    const body = chunks[i];
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body as Uint8Array<ArrayBuffer>)));
    const ts = Date.now();
    let res: Response;
    try {
      res = await fetch(`/inbox/${to}/blob/${ref.id}/${i}?n=${ref.n}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          [H_FROM]: me.pub,
          [H_TS]: String(ts),
          [H_SIG]: me.sign(share ? blobSharePutSigningBytes(to, ref.id, i, ref.n, ts, hash, share) : blobPutSigningBytes(to, ref.id, i, ref.n, ts, hash)),
          [MEMBER_HEADER]: me.cert,
          ...(share ? { [H_READERS]: share.join(',') } : {}),
        },
        body: body as Uint8Array<ArrayBuffer>,
      });
    } catch {
      throw new SendError('No connection.', true);
    }
    if (res.status === 202) continue;
    throw new SendError(
      res.status === 429 ? (to === me.pub ? 'Your file space on the server is full for now; will retry.' : 'Their inbox is full for now; will retry.') : `Upload failed (${res.status}).`,
      res.status >= 500 || res.status === 429,
      res.status,
    );
  }
}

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
  let off = 0;
  for (let i = 0; i < ref.n; i++) {
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    const res = await fetch(`/inbox/${at}/blob/${ref.id}/${i}`, {
      headers: {
        [H_TS]: String(ts), [H_NONCE]: nonce, [H_SIG]: me.sign(blobGetSigningBytes(at, ref.id, i, ts, nonce)),
        ...(at !== me.pub ? { [H_FROM]: me.pub, [MEMBER_HEADER]: me.cert } : {}),
      },
    });
    if (res.status === 404) throw new GoneError('This file is no longer on the server.');
    if (!res.ok) throw new Error(`Download failed (${res.status}).`);
    const ct = new Uint8Array(await res.arrayBuffer());
    const part = xchacha20poly1305(key, chunkNonce(prefix, i), blobAD(ref.id, i, ref.n)).decrypt(ct);
    if (off + part.length > out.length) throw new Error('File is larger than announced.');
    out.set(part, off);
    off += part.length;
  }
  if (off !== ref.size) throw new Error('File is incomplete.');
  return out;
}

export const thumbUrl = (thumb?: string) => (thumb ? `data:image/jpeg;base64,${thumb.replace(/-/g, '+').replace(/_/g, '/')}` : '');

export const fmtDur = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
