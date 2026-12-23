// How large a picture is in pixels, read from the first bytes of its file,
// before any of it is decoded. Pure (no DOM), so it can be tested in node.
//
// A small file can claim a huge picture: decoding 40,000 x 40,000 pixels
// takes gigabytes of memory and freezes or closes the tab. So a picture is
// measured first, where its format says its size near the start (PNG, GIF,
// BMP, WebP, JPEG, and HEIC / AVIF), and one over MAX_IMAGE_PIXELS is never
// decoded: not to be sent, and not to be shown.

/**
 * The most pixels (width x height) a picture may have to be decoded here.
 * Above the largest phone photos (200 megapixels: 16,320 x 12,240), below
 * what no device decodes (1 gigabyte of memory at 4 bytes a pixel).
 */
export const MAX_IMAGE_PIXELS = 250_000_000;
/** A small preview that travels inside a message is never larger than this on a side (the app makes them 40 px). */
export const MAX_THUMB_SIDE = 512;

/** What the screen says when a picture is over the limit. */
export const HUGE_IMAGE = `That picture is too large to open here (over ${MAX_IMAGE_PIXELS / 1_000_000} megapixels).`;
/** On a picture that is on this device but is not shown. */
export const HUGE_SHOWN = 'Too large to show';

export interface ImageSize {
  w: number;
  h: number;
}

/** How much of a file is read first: the size is nearly always in there. */
export const SIZE_HEAD_BYTES = 256 * 1024;
/** A file whose size was not in the first part is read whole to find it, up to this many bytes. */
const SIZE_SCAN_MAX = 64 * 1024 * 1024;

const u16be = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const u32be = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u16le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u24le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const i32le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
const ascii = (b: Uint8Array, at: number, s: string): boolean => {
  if (at < 0 || at + s.length > b.length) return false;
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
};

const isJpeg = (b: Uint8Array) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
/** HEIC, AVIF and their relatives: a box file that starts with "ftyp". */
const isBoxFile = (b: Uint8Array) => ascii(b, 4, 'ftyp');

/** A JPEG's size from its frame header (the first SOF marker). undefined: the bytes end before it. null: no frame header where one must be. */
function jpegSize(b: Uint8Array): ImageSize | null | undefined {
  let i = 2;
  for (;;) {
    if (i + 4 > b.length) return undefined;
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) {
      i++; // a fill byte
      continue;
    }
    // Markers without a length: restart markers, start of image, TEM.
    if ((m >= 0xd0 && m <= 0xd8) || m === 0x01) {
      i += 2;
      continue;
    }
    const len = u16be(b, i + 2);
    if (len < 2) return null;
    // SOF0 to SOF15, but not DHT (c4), JPG (c8) or DAC (cc).
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (i + 9 > b.length) return undefined;
      return { h: u16be(b, i + 5), w: u16be(b, i + 7) };
    }
    if (m === 0xda || m === 0xd9) return null; // picture data before any frame header
    i += 2 + len;
  }
}

/** A WebP's size from its first chunk: lossy, lossless, or extended (the canvas, also of an animation). */
function webpSize(b: Uint8Array): ImageSize | null {
  if (b.length < 30) return null;
  if (ascii(b, 12, 'VP8 ')) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { w: u16le(b, 26) & 0x3fff, h: u16le(b, 28) & 0x3fff };
  }
  if (ascii(b, 12, 'VP8L')) {
    if (b[20] !== 0x2f) return null;
    const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
    return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (ascii(b, 12, 'VP8X')) return { w: u24le(b, 24) + 1, h: u24le(b, 27) + 1 };
  return null;
}

/**
 * HEIC / AVIF: the largest "ispe" (image spatial extents) box among the
 * bytes given. A picture made of tiles has one for each tile and one for the
 * whole: the largest is the whole. undefined: none among these bytes.
 */
function boxSize(b: Uint8Array): ImageSize | undefined {
  let best: ImageSize | undefined;
  for (let i = 4; i + 16 <= b.length; i++) {
    // "ispe", then version and flags (4 bytes, all 0), width, height.
    if (b[i] !== 0x69 || b[i + 1] !== 0x73 || b[i + 2] !== 0x70 || b[i + 3] !== 0x65) continue;
    if (u32be(b, i - 4) !== 20 || u32be(b, i + 4) !== 0) continue;
    const s = { w: u32be(b, i + 8), h: u32be(b, i + 12) };
    if (!best || s.w * s.h > best.w * best.h) best = s;
  }
  return best;
}

/**
 * The picture's size as its file states it, from the file's first bytes (or
 * all of them). null: not a format read here, or the size is not among
 * these bytes. Told by the bytes alone, never by a name or a type.
 */
export function imageSize(b: Uint8Array): ImageSize | null {
  // PNG: the signature, then the IHDR chunk.
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 'PNG') && ascii(b, 12, 'IHDR')) return { w: u32be(b, 16), h: u32be(b, 20) };
  if (b.length >= 10 && (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a'))) return { w: u16le(b, 6), h: u16le(b, 8) };
  if (b.length >= 26 && ascii(b, 0, 'BM')) {
    // The old 12-byte header has 16-bit sizes; every later one 32-bit ones (a negative height: top row first).
    if (i32le(b, 14) === 12) return { w: u16le(b, 18), h: u16le(b, 20) };
    return { w: Math.abs(i32le(b, 18)), h: Math.abs(i32le(b, 22)) };
  }
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return webpSize(b);
  if (isJpeg(b)) return jpegSize(b) ?? null;
  if (isBoxFile(b)) return boxSize(b) ?? null;
  return null;
}

/** Is a picture of this size over the limit? */
export const tooManyPixels = (s: ImageSize, max = MAX_IMAGE_PIXELS): boolean => s.w * s.h > max;

/**
 * The size of the picture in a file: its first part is read, and for a JPEG
 * or a HEIC / AVIF whose size is further in, the rest (never more than 64
 * MB). null: not a picture format read here.
 */
export async function imageSizeOf(file: Blob): Promise<ImageSize | null> {
  const head = new Uint8Array(await file.slice(0, SIZE_HEAD_BYTES).arrayBuffer());
  const s = imageSize(head);
  if (s || file.size <= head.length || file.size > SIZE_SCAN_MAX) return s;
  // Only where more bytes can tell more: a JPEG that ran out before its frame header, a box file without its size yet.
  if (!(isJpeg(head) && jpegSize(head) === undefined) && !isBoxFile(head)) return null;
  return imageSize(new Uint8Array(await file.arrayBuffer()));
}

/** Is the picture in this file over the limit? false also for what is not a picture read here. */
export async function isHugeImage(file: Blob, max = MAX_IMAGE_PIXELS): Promise<boolean> {
  const s = await imageSizeOf(file);
  return !!s && tooManyPixels(s, max);
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * May this small preview (base64url, as it travels in a message) be shown?
 * Not one that states a side over MAX_THUMB_SIDE. One whose size can't be
 * read here is shown as before.
 */
export function thumbOk(thumb: string): boolean {
  const n = thumb.length - (thumb.length % 4);
  const b = new Uint8Array((n / 4) * 3);
  for (let i = 0, o = 0; i < n; i += 4) {
    const v = (B64URL.indexOf(thumb[i]) << 18) | (B64URL.indexOf(thumb[i + 1]) << 12) | (B64URL.indexOf(thumb[i + 2]) << 6) | B64URL.indexOf(thumb[i + 3]);
    b[o++] = (v >> 16) & 255;
    b[o++] = (v >> 8) & 255;
    b[o++] = v & 255;
  }
  const s = imageSize(b);
  return !s || (s.w <= MAX_THUMB_SIDE && s.h <= MAX_THUMB_SIDE);
}
