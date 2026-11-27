// Is this file a picture the app shows (PNG, JPEG, GIF, WebP)? Decided by its
// first bytes, never by its name, and only if its size in pixels can be read.
// Anything else is sent as a plain file, which the app only offers to save.

export interface ImageInfo {
  mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  w: number;
  h: number;
}

/** Bigger pictures go as files: the receiving app would have to decode them whole. */
const MAX_SIDE = 8192;

const be16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const le16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const le24 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const ascii = (b: Uint8Array, o: number, s: string) => [...s].every((c, i) => b[o + i] === c.charCodeAt(0));

function size(b: Uint8Array): ImageInfo | null {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 'PNG\r\n\x1a\n') && ascii(b, 12, 'IHDR')) {
    return { mime: 'image/png', w: be16(b, 16) * 65536 + be16(b, 18), h: be16(b, 20) * 65536 + be16(b, 22) };
  }
  if (b.length >= 10 && (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a'))) return { mime: 'image/gif', w: le16(b, 6), h: le16(b, 8) };
  if (b.length >= 30 && ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) {
    if (ascii(b, 12, 'VP8 ') && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { mime: 'image/webp', w: le16(b, 26) & 0x3fff, h: le16(b, 28) & 0x3fff };
    if (ascii(b, 12, 'VP8L') && b[20] === 0x2f) {
      return { mime: 'image/webp', w: 1 + (b[21] | ((b[22] & 0x3f) << 8)), h: 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10)) };
    }
    if (ascii(b, 12, 'VP8X')) return { mime: 'image/webp', w: 1 + le24(b, 24), h: 1 + le24(b, 27) };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // JPEG: walk the segments to the frame header (SOF0..SOF15, but not DHT, JPG, DAC).
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) return null;
      const marker = b[o + 1];
      if (marker === 0xff) {
        o++;
        continue;
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        o += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: 'image/jpeg', w: be16(b, o + 7), h: be16(b, o + 5) };
      }
      const len = be16(b, o + 2);
      if (len < 2) return null;
      o += 2 + len;
    }
  }
  return null;
}

export function sniffImage(b: Uint8Array): ImageInfo | null {
  const i = size(b);
  return i && i.w >= 1 && i.h >= 1 && i.w <= MAX_SIDE && i.h <= MAX_SIDE ? i : null;
}
