// Profile photos: a small square picture a member sets for themselves. It
// travels inside one sealed envelope (an `avatar` payload, see payload.ts),
// to accepted contacts and to the member's own devices; the server never
// sees it. This file is the check both sides use: only a small still WebP or
// JPEG of a sane size is ever kept or shown.

import { fromB64url } from './bytes.ts';

/** The side the app encodes a profile photo at, in px (a square). */
export const AVATAR_SIDE = 256;
/** No side of a profile photo may be larger than this: a tiny file must not unpack into a huge picture. */
export const MAX_AVATAR_SIDE = 512;
/**
 * The largest profile photo, in bytes. As base64url (4 characters for 3
 * bytes) it is 13,654 characters: with the rest of the payload it stays
 * under MAX_PAYLOAD_BYTES (14 KB), so it always fits one envelope.
 */
export const MAX_AVATAR_BYTES = 10 * 1024;
export const MAX_AVATAR_CHARS = Math.ceil((MAX_AVATAR_BYTES * 4) / 3);

export interface AvatarInfo {
  mime: 'image/webp' | 'image/jpeg';
  w: number;
  h: number;
}

const ascii = (b: Uint8Array, at: number, s: string): boolean => {
  if (at + s.length > b.length) return false;
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
};

/** A WebP's size from its first chunk. Null: not a still WebP this reads. */
function webpInfo(b: Uint8Array): AvatarInfo | null {
  if (b.length < 30 || !ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WEBP')) return null;
  let w = 0;
  let h = 0;
  if (ascii(b, 12, 'VP8 ')) {
    // Lossy: a key frame starts with 9d 01 2a, then width and height (14 bits each).
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    w = (b[26] | (b[27] << 8)) & 0x3fff;
    h = (b[28] | (b[29] << 8)) & 0x3fff;
  } else if (ascii(b, 12, 'VP8L')) {
    // Lossless: 2f, then width - 1 and height - 1 (14 bits each).
    if (b[20] !== 0x2f) return null;
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    w = (bits & 0x3fff) + 1;
    h = ((bits >>> 14) & 0x3fff) + 1;
  } else if (ascii(b, 12, 'VP8X')) {
    // Extended: flags (bit 1: animated, never a profile photo), then the canvas, each side - 1 in 24 bits.
    if (b[20] & 0x02) return null;
    w = (b[24] | (b[25] << 8) | (b[26] << 16)) + 1;
    h = (b[27] | (b[28] << 8) | (b[29] << 16)) + 1;
  } else return null;
  return { mime: 'image/webp', w, h };
}

/** A JPEG's size from its frame header (the first SOF marker). Null: not a JPEG, or none found. */
function jpegInfo(b: Uint8Array): AvatarInfo | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) {
      i++; // fill byte
      continue;
    }
    // Markers without a length: restart markers, start of image.
    if ((m >= 0xd0 && m <= 0xd8) || m === 0x01) {
      i += 2;
      continue;
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2) return null;
    // SOF0 to SOF15, but not DHT (c4), JPG (c8) or DAC (cc).
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { mime: 'image/jpeg', h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    }
    if (m === 0xda || m === 0xd9) return null; // picture data before any frame header
    i += 2 + len;
  }
  return null;
}

/**
 * What a profile photo's bytes are: a still WebP or a JPEG, told by its
 * first bytes (never by a name or a type that came with it), no larger than
 * MAX_AVATAR_BYTES and MAX_AVATAR_SIDE on either side. Null: anything else.
 */
export function avatarInfo(b: Uint8Array): AvatarInfo | null {
  if (b.length === 0 || b.length > MAX_AVATAR_BYTES) return null;
  const info = webpInfo(b) ?? jpegInfo(b);
  if (!info || info.w < 1 || info.h < 1 || info.w > MAX_AVATAR_SIDE || info.h > MAX_AVATAR_SIDE) return null;
  return info;
}

/** A profile photo as it travels and is stored (base64url), checked: its bytes and what they are, or null. */
export function readAvatar(img: unknown): { bytes: Uint8Array<ArrayBuffer>; info: AvatarInfo } | null {
  if (typeof img !== 'string' || img.length === 0 || img.length > MAX_AVATAR_CHARS) return null;
  const bytes = fromB64url(img);
  const info = bytes && avatarInfo(bytes);
  return bytes && info ? { bytes, info } : null;
}

/** Is this a profile photo the app would keep? */
export const isAvatar = (img: unknown): img is string => readAvatar(img) !== null;
