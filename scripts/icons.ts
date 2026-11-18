// Renders the PNG app icons from the same shapes as the SVG icons.
// No dependencies: point-in-shape tests with 4x4 supersampling + zlib PNG.
// Run: node scripts/icons.ts          -> ring logo into web/public (current)
//      node scripts/icons.ts bubble   -> old speech bubble into design/icon-bubble (alternative)

import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const VARIANT = process.argv[2] === 'bubble' ? 'bubble' : 'ring';
const BG = VARIANT === 'bubble' ? [0x0f, 0x11, 0x15] : [0x0b, 0x0d, 0x12];
const FG = [0x4f, 0xb3, 0x8a];
const RED = [0xd8, 0x1e, 0x05];
const GREEN = [0x22, 0xb2, 0x6a]; // the app's one green (--green)
const YELLOW = [0xfc, 0xd1, 0x16];
const BLUE = [0x6c, 0x8f, 0xeb]; // the app's one blue (--blue)

type Pt = [number, number];
const seven: Pt[] = [[200, 182], [316, 182], [258, 322], [218, 322], [270, 218], [200, 218]];
const tail: Pt[] = [[132, 412], [160, 320], [236, 368]];

function inPoly(x: number, y: number, p: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i];
    const [xj, yj] = p[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inRoundRect(x: number, y: number, r: number): boolean {
  const cx = Math.min(Math.max(x, r), 512 - r);
  const cy = Math.min(Math.max(y, r), 512 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= 0 && y >= 0 && x <= 512 && y <= 512;
}

/** The logo's circle: green and yellow stripes inside (background elsewhere), ring blue left / red right.
 *  Proportions: ring = 1/6 of the radius, green and yellow 0.28 R each. */
const R = 196;
function ring(x: number, y: number): number[] {
  const dx = x - 256;
  const d = Math.hypot(dx, y - 256);
  if (d > R) return BG;
  if (d > R * (5 / 6)) return dx < 0 ? BLUE : RED;
  if (dx < -0.28 * R) return BG;
  if (dx < 0) return GREEN;
  if (dx < 0.28 * R) return YELLOW;
  return BG;
}

/** Returns [r,g,b,a] in 512-unit icon space. */
function sample(x: number, y: number, maskable: boolean): number[] {
  if (maskable) {
    // Full-bleed background, artwork scaled to 80% (safe zone).
    x = (x - 51.2) / 0.8;
    y = (y - 51.2) / 0.8;
  } else if (!inRoundRect(x, y, 112)) return [0, 0, 0, 0];
  if (VARIANT === 'ring') return [...ring(x, y), 255];
  const bubble = ((x - 256) / 168) ** 2 + ((y - 242) / 138) ** 2 <= 1 || inPoly(x, y, tail);
  if (bubble && !inPoly(x, y, seven)) return [...FG, 255];
  return [...BG, 255];
}

function render(size: number, maskable: boolean): Buffer {
  const SS = 4;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let py = 0; py < size; py++) {
    raw[py * (size * 4 + 1)] = 0; // filter: none
    for (let px = 0; px < size; px++) {
      const acc = [0, 0, 0, 0];
      for (let sy = 0; sy < SS; sy++)
        for (let sx = 0; sx < SS; sx++) {
          const c = sample(((px + (sx + 0.5) / SS) * 512) / size, ((py + (sy + 0.5) / SS) * 512) / size, maskable);
          acc[0] += c[0] * c[3];
          acc[1] += c[1] * c[3];
          acc[2] += c[2] * c[3];
          acc[3] += c[3];
        }
      const o = py * (size * 4 + 1) + 1 + px * 4;
      const a = acc[3];
      raw[o] = a ? Math.round(acc[0] / a) : 0;
      raw[o + 1] = a ? Math.round(acc[1] / a) : 0;
      raw[o + 2] = a ? Math.round(acc[2] / a) : 0;
      raw[o + 3] = Math.round(a / (SS * SS));
    }
  }
  return png(size, raw);
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size: number, raw: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = new URL(VARIANT === 'bubble' ? '../design/icon-bubble/' : '../web/public/', import.meta.url);
writeFileSync(new URL('icon-192.png', out), render(192, false));
writeFileSync(new URL('icon-512.png', out), render(512, false));
writeFileSync(new URL('icon-maskable-512.png', out), render(512, true));
console.log(`${VARIANT} icons written to ${out.pathname}`);
