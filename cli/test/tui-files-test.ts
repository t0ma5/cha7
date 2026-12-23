// Files in the terminal client (cli/src/tui/strip.ts, files.ts): hidden data
// taken out of photos, what a file is by its bytes, names that come from
// other people, saving, the Downloads folder, the readable copies for
// "open" and the command a viewer is started with. No terminal, no server,
// and nothing is ever started: the starter is not called here at all.
// Run: npm run test:tui

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { HIDDEN_NOTE, cleanMp3, mp3Seconds, photoKind, planFile, sniff, stripPhoto } from '../src/tui/strip.ts';
import { FileError, Opened, io, clearOpened, downloadsDir, numbered, openCommand, realSys, regValue, safeName, saveBytes, saveTarget, shownName, typedPath, type Sys } from '../src/tui/files.ts';
import { textWidth } from '../src/tui/text.ts';

let failures = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
  }
};
const eq = (name: string, got: unknown, want: unknown) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const A = (s: string): number[] => [...s].map((x) => x.charCodeAt(0));
const cat = (...parts: (number[] | Uint8Array)[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));
const has = (b: Uint8Array, s: string): boolean => Buffer.from(b).includes(Buffer.from(s, 'latin1'));
const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

// =====================================================================
// Hidden data in photos
// =====================================================================

/** Texts that stand for what must never leave the computer. */
const SECRETS = ['SECRET-GPS-48.8584N-2.2945E', 'SECRET-CAMERA', 'SECRET-XMP', 'SECRET-COMMENT', 'SECRET-THUMB', 'SECRET-IPTC', 'SECRET-TRAIL', 'SECRET-TEXT', 'SECRET-MAKER'];
const clean = (b: Uint8Array): boolean => !SECRETS.some((s) => has(b, s)) && !has(b, 'SECRET');

// ---------- EXIF ----------

/** An EXIF block as a camera writes it: the turn, the camera's name, a GPS part and a small picture. */
function exif(orientation: number, o: { le?: boolean; long?: boolean } = {}): number[] {
  const le = o.le ?? true;
  const w16 = (n: number) => (le ? [n & 255, n >> 8] : [n >> 8, n & 255]);
  const w32 = (n: number) => (le ? [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255] : [(n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  const make = A('SECRET-CAMERA\0');
  const entries = [
    [...w16(0x010f), ...w16(2), ...w32(make.length), ...w32(8 + 2 + 3 * 12 + 4)],
    o.long ? [...w16(0x0112), ...w16(4), ...w32(1), ...w32(orientation)] : [...w16(0x0112), ...w16(3), ...w32(1), ...w16(orientation), 0, 0],
    [...w16(0x8825), ...w16(4), ...w32(1), ...w32(200)],
  ];
  return [...(le ? A('II') : A('MM')), ...w16(42), ...w32(8), ...w16(entries.length), ...entries.flat(), ...w32(0), ...make, ...A('SECRET-GPS-48.8584N-2.2945E'), 0xff, 0xd8, ...A('SECRET-THUMB'), 0xff, 0xd9, ...A('SECRET-MAKER')];
}
/** The only EXIF block that may be left: 26 bytes that state the turn. */
const tinyExif = (o: number): number[] => [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0];

// ---------- JPEG ----------

const seg = (marker: number, body: number[]): number[] => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];
const SOI = [0xff, 0xd8];
const EOI = [0xff, 0xd9];
const JFIF = seg(0xe0, [...A('JFIF\0'), 1, 1, 0, 0, 72, 0, 72, 0, 0]);
const ICC = seg(0xe2, [...A('ICC_PROFILE\0'), 1, 1, ...A('colour-profile-bytes')]);
const ADOBE = seg(0xee, [...A('Adobe'), 0, 100, 0, 0, 0, 0, 1]);
const DQT = seg(0xdb, [0, ...Array.from({ length: 64 }, (_, i) => i + 1)]);
const DHT = seg(0xc4, [0, ...Array.from({ length: 16 }, (_, i) => (i === 0 ? 1 : 0)), 7]);
const sof = (w: number, h: number, marker = 0xc0): number[] => seg(marker, [8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
/** A scan with everything a scan may hold: stuffed FF bytes, restart marks, bytes that look like markers. */
const SCAN = [...seg(0xda, [1, 1, 0, 0, 63, 0]), 0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0x00, 0xff, 0xd1, 0xe1, 0x45, 0x78, 0x69, 0x66, 0x9a];
const exifSeg = (tiff: number[]): number[] => seg(0xe1, [...A('Exif\0\0'), ...tiff]);
const XMP = seg(0xe1, [...A('http://ns.adobe.com/xap/1.0/\0'), ...A('<x:xmpmeta>SECRET-XMP</x:xmpmeta>')]);
const IPTC = seg(0xed, [...A('Photoshop 3.0\0'), ...A('8BIM'), ...A('SECRET-IPTC')]);
const COM = seg(0xfe, A('SECRET-COMMENT'));
const MPF = seg(0xe2, [...A('MPF\0'), ...A('SECRET-THUMB second picture')]);
const TRAIL = A('SECRET-TRAIL after the end');

/** The segments of a JPEG up to its first scan, by an independent small reader: [marker, body]. */
function jpegSegs(b: Uint8Array): [number, Uint8Array][] {
  const out: [number, Uint8Array][] = [];
  let p = 2;
  while (p + 4 <= b.length && b[p] === 0xff) {
    const m = b[p + 1];
    const len = (b[p + 2] << 8) | b[p + 3];
    out.push([m, b.subarray(p + 4, p + 2 + len)]);
    p += 2 + len;
    if (m === 0xda) break;
  }
  return out;
}
/** Is everything before the scan one of the kinds that may stay? */
function jpegOnlyNeeded(b: Uint8Array): string {
  for (const [m, body] of jpegSegs(b)) {
    const s = Buffer.from(body).toString('latin1');
    if (m === 0xfe) return 'a comment';
    if (m === 0xe0 && !(s.startsWith('JFIF\0') && body.length === 14)) return 'an APP0 that is not a plain JFIF header';
    if (m === 0xe1 && !(s.startsWith('Exif\0\0') && body.length === 32)) return 'an APP1 that is not the 26-byte turn';
    if (m === 0xe2 && !s.startsWith('ICC_PROFILE\0')) return 'an APP2 that is no colour profile';
    if (m === 0xee && !s.startsWith('Adobe')) return 'an APP14 that is not Adobe';
    if (m >= 0xe3 && m <= 0xef && m !== 0xee) return `APP${m - 0xe0}`;
  }
  return '';
}

{
  // A photo as a phone writes it.
  const picture = [...DQT, ...sof(640, 480), ...DHT, ...SCAN];
  const full = cat(SOI, JFIF, exifSeg(exif(6)), XMP, ICC, MPF, IPTC, COM, ADOBE, picture, EOI, TRAIL);
  const r = stripPhoto(full);
  check('JPEG: a phone photo is cleaned', r.ok, r.ok ? '' : r.why);
  if (r.ok) {
    check('JPEG: nothing of the hidden texts is left', clean(r.bytes));
    eq('JPEG: what is left is exactly the header, the turn, the colour profile, the Adobe marker and the picture', hex(r.bytes), hex(cat(SOI, JFIF, exifSeg(tinyExif(6)), ICC, ADOBE, picture, EOI)));
    eq('JPEG: the kind and type', [r.kind, r.mime], ['jpeg', 'image/jpeg']);
    eq('JPEG: turned on its side, so the size is given as it is shown', [r.w, r.h], [480, 640]);
    eq('JPEG: the bytes taken out are counted', r.removed, full.length - r.bytes.length);
    check('JPEG: only needed kinds of segments before the scan', !jpegOnlyNeeded(r.bytes), jpegOnlyNeeded(r.bytes));
    const again = stripPhoto(r.bytes);
    check('JPEG: cleaning a cleaned photo changes nothing', again.ok && same(again.bytes, r.bytes) && again.removed === 0);
  }
  for (const o of [1, 2, 3, 4, 5, 6, 7, 8]) {
    for (const how of [{ le: true }, { le: false }, { le: true, long: true }, { le: false, long: true }]) {
      const x = stripPhoto(cat(SOI, JFIF, exifSeg(exif(o, how)), picture, EOI));
      const want = o === 1 ? cat(SOI, JFIF, picture, EOI) : cat(SOI, JFIF, exifSeg(tinyExif(o)), picture, EOI);
      check(`JPEG: turn ${o} (${how.le ? 'II' : 'MM'}${'long' in how ? ', as a LONG' : ''}) survives, and only it`, x.ok && same(x.bytes, want) && clean(x.bytes) && x.w === (o >= 5 ? 480 : 640), x.ok ? hex(x.bytes).slice(0, 120) : x.why);
    }
  }
  // Odd, but allowed.
  const legal: [string, Uint8Array, Uint8Array][] = [
    ['no JFIF header, EXIF first', cat(SOI, exifSeg(exif(3)), picture, EOI), cat(SOI, exifSeg(tinyExif(3)), picture, EOI)],
    ['nothing to take out', cat(SOI, JFIF, picture, EOI), cat(SOI, JFIF, picture, EOI)],
    ['fill bytes before a marker', cat(SOI, JFIF, [0xff, 0xff], COM, [0xff], picture, EOI), cat(SOI, JFIF, picture, EOI)],
    ['progressive: two scans', cat(SOI, JFIF, COM, DQT, sof(8, 8, 0xc2), DHT, SCAN, DHT, SCAN, EOI), cat(SOI, JFIF, DQT, sof(8, 8, 0xc2), DHT, SCAN, DHT, SCAN, EOI)],
    ['a restart interval', cat(SOI, COM, DQT, seg(0xdd, [0, 4]), sof(8, 8), DHT, SCAN, EOI), cat(SOI, DQT, seg(0xdd, [0, 4]), sof(8, 8), DHT, SCAN, EOI)],
    ['a JFIF header with a small picture in it', cat(SOI, seg(0xe0, [...A('JFIF\0'), 1, 1, 0, 0, 72, 0, 72, 1, 1, ...A('SECRET-THUMB')]), picture, EOI), cat(SOI, JFIF, picture, EOI)],
    ['a JFXX extension', cat(SOI, JFIF, seg(0xe0, [...A('JFXX\0'), 0x10, ...A('SECRET-THUMB')]), picture, EOI), cat(SOI, JFIF, picture, EOI)],
    ['a colour profile in two parts', cat(SOI, JFIF, ICC, ICC, COM, picture, EOI), cat(SOI, JFIF, ICC, ICC, picture, EOI)],
    ['two EXIF blocks that agree', cat(SOI, exifSeg(exif(8)), exifSeg(exif(8, { le: false })), picture, EOI), cat(SOI, exifSeg(tinyExif(8)), picture, EOI)],
    ['extended XMP and every other APPn', cat(SOI, JFIF, ...[0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xeb, 0xec, 0xed, 0xef].map((m) => seg(m, A('SECRET-MAKER'))), seg(0xe1, [...A('http://ns.adobe.com/xmp/extension/\0'), ...A('SECRET-XMP')]), picture, EOI), cat(SOI, JFIF, picture, EOI)],
    ['an Adobe-looking APP14 that is something else', cat(SOI, seg(0xee, A('SECRET-MAKER')), picture, EOI), cat(SOI, picture, EOI)],
    ['a comment between the tables', cat(SOI, DQT, COM, sof(8, 8), COM, DHT, COM, SCAN, EOI), cat(SOI, DQT, sof(8, 8), DHT, SCAN, EOI)],
  ];
  for (const [name, input, want] of legal) {
    const x = stripPhoto(input);
    check(`JPEG, odd but legal: ${name}`, x.ok && same(x.bytes, want) && clean(x.bytes), x.ok ? hex(x.bytes) : x.why);
  }
  const broken: [string, Uint8Array][] = [
    ['no end marker', cat(SOI, JFIF, picture)],
    ['cut off inside a segment', cat(SOI, JFIF, exifSeg(exif(6))).subarray(0, 40)],
    ['cut off inside the scan', cat(SOI, JFIF, picture).subarray(0, -4)],
    ['bytes between two segments', cat(SOI, JFIF, [1, 2, 3], picture, EOI)],
    ['two frame headers', cat(SOI, DQT, sof(8, 8), sof(8, 8), DHT, SCAN, EOI)],
    ['a scan before the frame header', cat(SOI, DQT, DHT, SCAN, sof(8, 8), EOI)],
    ['no scan at all', cat(SOI, DQT, sof(8, 8), DHT, EOI)],
    ['a segment length below 2', cat(SOI, [0xff, 0xe1, 0, 1], picture, EOI)],
    ['a segment that runs past the end', cat(SOI, [0xff, 0xe1, 0xff, 0xff], picture, EOI)],
    ['a marker nobody knows', cat(SOI, seg(0xf0, [1, 2]), picture, EOI)],
    ['the number of lines given later (DNL)', cat(SOI, DQT, sof(8, 8), DHT, SCAN, seg(0xdc, [0, 8]), EOI)],
    ['a size of zero', cat(SOI, DQT, sof(0, 8), DHT, SCAN, EOI)],
    ['an EXIF block that can not be read', cat(SOI, exifSeg(A('XX*\0garbage SECRET-GPS-48.8584N-2.2945E')), picture, EOI)],
    ['an EXIF block cut off in its list', cat(SOI, exifSeg(exif(6).slice(0, 20)), picture, EOI)],
    ['an EXIF block with a turn of 9', cat(SOI, exifSeg(exif(9)), picture, EOI)],
    ['two EXIF blocks that state different turns', cat(SOI, exifSeg(exif(6)), exifSeg(exif(8)), picture, EOI)],
    ['a second picture where the first should start', cat(SOI, SOI, JFIF, picture, EOI)],
    ['only the first two bytes', cat(SOI)],
    ['a restart mark outside a scan', cat(SOI, [0xff, 0xd0], picture, EOI)],
  ];
  for (const [name, input] of broken) {
    const x = stripPhoto(input);
    check(`JPEG, broken: ${name} is refused`, !x.ok && x.why.length > 5, x.ok ? 'passed as a photo' : '');
  }
}

// ---------- PNG ----------

const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function pngChunk(type: string, data: number[] | Uint8Array, badCrc = false): number[] {
  const body = [...A(type), ...data];
  return [...be32(data.length), ...body, ...be32((crc32(Uint8Array.from(body)) ^ (badCrc ? 1 : 0)) >>> 0)];
}
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = pngChunk('IHDR', [...be32(2), ...be32(3), 8, 2, 0, 0, 0]);
const IDAT = pngChunk('IDAT', deflateSync(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 0, 7, 8, 9, 10, 11, 12, 0, 1, 1, 1, 2, 2, 2])));
const IEND = pngChunk('IEND', []);
const TEXT = pngChunk('tEXt', A('Comment\0SECRET-TEXT'));
const ITXT = pngChunk('iTXt', A('XML:com.adobe.xmp\0\0\0\0\0SECRET-XMP'));
const ZTXT = pngChunk('zTXt', A('Location\0\0SECRET-GPS-48.8584N-2.2945E'));
const EXIF_PNG = (o: number) => pngChunk('eXIf', exif(o));
const TIME = pngChunk('tIME', [7, 232, 5, 1, 12, 0, 0]);
const GAMA = pngChunk('gAMA', be32(45455));
const SRGB = pngChunk('sRGB', [0]);

{
  const full = cat(PNG_SIG, IHDR, GAMA, SRGB, TEXT, ITXT, ZTXT, EXIF_PNG(1), TIME, pngChunk('pHYs', [...be32(2835), ...be32(2835), 1]), pngChunk('prVt', A('SECRET-MAKER')), IDAT, TEXT, IEND, TRAIL);
  const r = stripPhoto(full);
  check('PNG: a screenshot with texts, times and a position is cleaned', r.ok, r.ok ? '' : r.why);
  if (r.ok) {
    eq('PNG: only the picture and its colours are left', hex(r.bytes), hex(cat(PNG_SIG, IHDR, GAMA, SRGB, IDAT, IEND)));
    check('PNG: nothing of the hidden texts is left', clean(r.bytes));
    eq('PNG: size and type', [r.w, r.h, r.mime], [2, 3, 'image/png']);
    const again = stripPhoto(r.bytes);
    check('PNG: cleaning a cleaned picture changes nothing', again.ok && same(again.bytes, r.bytes));
  }
  const two = pngChunk('IDAT', [1, 2, 3]);
  const legal: [string, Uint8Array, Uint8Array][] = [
    ['the picture in several parts', cat(PNG_SIG, IHDR, TEXT, IDAT, two, IEND), cat(PNG_SIG, IHDR, IDAT, two, IEND)],
    ['a palette and transparency', cat(PNG_SIG, IHDR, pngChunk('PLTE', [1, 2, 3]), pngChunk('tRNS', [0]), TIME, IDAT, IEND), cat(PNG_SIG, IHDR, pngChunk('PLTE', [1, 2, 3]), pngChunk('tRNS', [0]), IDAT, IEND)],
    ['an animation (APNG)', cat(PNG_SIG, IHDR, pngChunk('acTL', [...be32(1), ...be32(0)]), pngChunk('fcTL', Array(26).fill(0)), IDAT, pngChunk('fdAT', [0, 0, 0, 1, 9]), ITXT, IEND), cat(PNG_SIG, IHDR, pngChunk('acTL', [...be32(1), ...be32(0)]), pngChunk('fcTL', Array(26).fill(0)), IDAT, pngChunk('fdAT', [0, 0, 0, 1, 9]), IEND)],
    ['a colour profile', cat(PNG_SIG, IHDR, pngChunk('iCCP', A('p\0\0zz')), TEXT, IDAT, IEND), cat(PNG_SIG, IHDR, pngChunk('iCCP', A('p\0\0zz')), IDAT, IEND)],
    ['texts after the picture', cat(PNG_SIG, IHDR, IDAT, ZTXT, ITXT, IEND), cat(PNG_SIG, IHDR, IDAT, IEND)],
  ];
  for (const [name, input, want] of legal) {
    const x = stripPhoto(input);
    check(`PNG, odd but legal: ${name}`, x.ok && same(x.bytes, want) && clean(x.bytes), x.ok ? hex(x.bytes) : x.why);
  }
  const broken: [string, Uint8Array][] = [
    ['a damaged part (checksum)', cat(PNG_SIG, IHDR, pngChunk('tEXt', A('x\0y'), true), IDAT, IEND)],
    ['cut off inside the picture', cat(PNG_SIG, IHDR, IDAT).subarray(0, -6)],
    ['no end mark', cat(PNG_SIG, IHDR, IDAT)],
    ['no picture', cat(PNG_SIG, IHDR, IEND)],
    ['a needed part nobody knows', cat(PNG_SIG, IHDR, pngChunk('ABCD', [1]), IDAT, IEND)],
    ['a part before the header', cat(PNG_SIG, TEXT, IHDR, IDAT, IEND)],
    ['two headers', cat(PNG_SIG, IHDR, IHDR, IDAT, IEND)],
    ['a part with an impossible name', cat(PNG_SIG, IHDR, pngChunk('a1b2', []), IDAT, IEND)],
    ['a length past the end', cat(PNG_SIG, IHDR, [0x7f, 0xff, 0xff, 0xff], A('IDAT'), [1, 2, 3])],
    ['stored turned (its EXIF block says so)', cat(PNG_SIG, IHDR, EXIF_PNG(6), IDAT, IEND)],
    ['an EXIF block that can not be read', cat(PNG_SIG, IHDR, pngChunk('eXIf', A('junk')), IDAT, IEND)],
    ['a size of zero', cat(PNG_SIG, pngChunk('IHDR', [...be32(0), ...be32(3), 8, 2, 0, 0, 0]), IDAT, IEND)],
    ['only the signature', cat(PNG_SIG)],
  ];
  for (const [name, input] of broken) {
    const x = stripPhoto(input);
    check(`PNG, broken: ${name} is refused`, !x.ok, x.ok ? 'passed as a photo' : '');
  }
}

// ---------- WebP ----------

const le32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const wchunk = (name: string, body: number[]): number[] => [...A(name), ...le32(body.length), ...body, ...(body.length & 1 ? [0] : [])];
const riff = (...chunks: number[][]): Uint8Array => cat(A('RIFF'), le32(4 + chunks.reduce((n, c) => n + c.length, 0)), A('WEBP'), ...chunks);
/** A lossless picture of 5 x 7. */
const VP8L = wchunk('VP8L', [0x2f, 4, 0x80, 0x01, 0x00, 0x11, 0x22, 0x33]);
/** A lossy one of 16 x 9. */
const VP8 = wchunk('VP8 ', [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 16, 0, 9, 0, 1, 2, 3]);
const vp8x = (flags: number, w = 5, h = 7): number[] => wchunk('VP8X', [flags, 0, 0, 0, (w - 1) & 255, (w - 1) >> 8, 0, (h - 1) & 255, (h - 1) >> 8, 0]);
const ICCP = wchunk('ICCP', A('profile'));
const WEXIF = (o: number) => wchunk('EXIF', exif(o));
const WXMP = wchunk('XMP ', A('<x:xmpmeta>SECRET-XMP</x:xmpmeta>'));

{
  const full = cat(riff(vp8x(0x20 | 0x08 | 0x04), ICCP, VP8L, WEXIF(1), WXMP, wchunk('JUNK', A('SECRET-MAKER'))), TRAIL);
  const r = stripPhoto(full);
  check('WebP: a picture with EXIF, XMP and more is cleaned', r.ok, r.ok ? '' : r.why);
  if (r.ok) {
    eq('WebP: the header says what is left: a colour profile, no EXIF, no XMP', hex(r.bytes), hex(riff(vp8x(0x20), ICCP, VP8L)));
    check('WebP: nothing of the hidden texts is left', clean(r.bytes));
    eq('WebP: size and type', [r.w, r.h, r.mime], [5, 7, 'image/webp']);
    const again = stripPhoto(r.bytes);
    check('WebP: cleaning a cleaned picture changes nothing', again.ok && same(again.bytes, r.bytes));
  }
  const frame = (inner: number[][]): number[] => wchunk('ANMF', [...Array(16).fill(0), ...inner.flat()]);
  const ANIM = wchunk('ANIM', [0, 0, 0, 0, 0, 0]);
  const legal: [string, Uint8Array, Uint8Array, number[]][] = [
    ['the simple form, lossless', riff(VP8L), riff(VP8L), [5, 7]],
    ['the simple form, lossy, with data behind the file', cat(riff(VP8), TRAIL), riff(VP8), [16, 9]],
    ['the simple form with chunks behind the picture', riff(VP8L, WXMP), riff(VP8L), [5, 7]],
    ['alpha', riff(vp8x(0x10 | 0x04, 16, 9), wchunk('ALPH', [0, 1, 2]), VP8, WXMP), riff(vp8x(0x10, 16, 9), wchunk('ALPH', [0, 1, 2]), VP8), [16, 9]],
    ['an animation, with XMP inside a frame', riff(vp8x(0x02 | 0x04), ANIM, frame([VP8L, WXMP]), frame([VP8L]), WXMP), riff(vp8x(0x02), ANIM, frame([VP8L]), frame([VP8L])), [5, 7]],
    ['flags that promise what is not there', riff(vp8x(0x2c), VP8L), riff(vp8x(0), VP8L), [5, 7]],
    ['a lossless picture that says it has transparency', riff(vp8x(0x10 | 0x08), VP8L, WEXIF(1)), riff(vp8x(0x10), VP8L), [5, 7]],
  ];
  for (const [name, input, want, size] of legal) {
    const x = stripPhoto(input);
    check(`WebP, odd but legal: ${name}`, x.ok && same(x.bytes, want) && clean(x.bytes) && x.w === size[0] && x.h === size[1], x.ok ? hex(x.bytes) : x.why);
  }
  const broken: [string, Uint8Array][] = [
    ['a length past the end of the file', cat(A('RIFF'), le32(5000), A('WEBP'), VP8L)],
    ['a chunk cut off', riff(vp8x(0), VP8L).subarray(0, -3)],
    ['a header and no picture', riff(vp8x(0x04), WXMP)],
    ['two pictures that are no animation', riff(vp8x(0), VP8L, VP8L)],
    ['frames without an animation header', riff(vp8x(0x02), frame([VP8L]))],
    ['a frame with no picture in it', riff(vp8x(0x02), ANIM, frame([WXMP]))],
    ['a first chunk nobody knows', riff(wchunk('ABCD', [1, 2]), VP8L)],
    ['a picture that is not readable', riff(wchunk('VP8L', [0x00, 1, 2, 3, 4]))],
    ['stored turned (its EXIF block says so)', riff(vp8x(0x08), VP8L, WEXIF(6))],
    ['an EXIF block that can not be read', riff(vp8x(0x08), VP8L, wchunk('EXIF', A('junk-junk-junk')))],
    ['only the first bytes', riff().subarray(0, 12)],
  ];
  for (const [name, input] of broken) {
    const x = stripPhoto(input);
    check(`WebP, broken: ${name} is refused`, !x.ok, x.ok ? 'passed as a photo' : '');
  }
}

// ---------- GIF ----------

const GIF_HEAD = [...A('GIF89a'), 4, 0, 3, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255];
const GCE = [0x21, 0xf9, 4, 0, 10, 0, 0, 0];
const GIMG = [0x2c, 0, 0, 0, 0, 4, 0, 3, 0, 0, 2, 2, 0x4c, 0x01, 0];
const LOOP = [0x21, 0xff, 11, ...A('NETSCAPE2.0'), 3, 1, 0, 0, 0];
const GCOM = [0x21, 0xfe, 14, ...A('SECRET-COMMENT'), 0];
const GXMP = [0x21, 0xff, 11, ...A('XMP DataXMP'), 10, ...A('SECRET-XMP'), 0];
const GTEXT = [0x21, 0x01, 12, 0, 0, 0, 0, 4, 0, 3, 0, 1, 1, 1, 0, 11, ...A('SECRET-TEXT'), 0];

{
  const full = cat(GIF_HEAD, GCOM, LOOP, GXMP, GCE, GIMG, GTEXT, GCE, GIMG, GCOM, [0x3b], TRAIL);
  const r = stripPhoto(full);
  check('GIF: an animation with comments and XMP is cleaned', r.ok, r.ok ? '' : r.why);
  if (r.ok) {
    eq('GIF: the frames, their timing and the loop count are left', hex(r.bytes), hex(cat(GIF_HEAD, LOOP, GCE, GIMG, GCE, GIMG, [0x3b])));
    check('GIF: nothing of the hidden texts is left', clean(r.bytes));
    eq('GIF: size and type', [r.w, r.h, r.mime], [4, 3, 'image/gif']);
  }
  const legal: [string, Uint8Array, Uint8Array][] = [
    ['the old kind (87a), one picture', cat(A('GIF87a'), GIF_HEAD.slice(6), GIMG, [0x3b]), cat(A('GIF87a'), GIF_HEAD.slice(6), GIMG, [0x3b])],
    ['no colour table of its own', cat(A('GIF89a'), [4, 0, 3, 0, 0, 0, 0], GCOM, GIMG, [0x3b]), cat(A('GIF89a'), [4, 0, 3, 0, 0, 0, 0], GIMG, [0x3b])],
    ['a frame with its own colours', cat(GIF_HEAD, [0x2c, 0, 0, 0, 0, 4, 0, 3, 0, 0x80, 1, 2, 3, 4, 5, 6, 2, 1, 0x44, 0], [0x3b]), cat(GIF_HEAD, [0x2c, 0, 0, 0, 0, 4, 0, 3, 0, 0x80, 1, 2, 3, 4, 5, 6, 2, 1, 0x44, 0], [0x3b])],
    ['a loop block with more in it than the count', cat(GIF_HEAD, [0x21, 0xff, 11, ...A('NETSCAPE2.0'), 3, 1, 0, 0, 14, ...A('SECRET-COMMENT'), 0], GIMG, [0x3b]), cat(GIF_HEAD, GIMG, [0x3b])],
    ['an application block nobody knows', cat(GIF_HEAD, [0x21, 0xff, 11, ...A('SECRETAPP1.'), 12, ...A('SECRET-MAKER'), 0], GIMG, [0x3b]), cat(GIF_HEAD, GIMG, [0x3b])],
  ];
  for (const [name, input, want] of legal) {
    const x = stripPhoto(input);
    check(`GIF, odd but legal: ${name}`, x.ok && same(x.bytes, want) && clean(x.bytes), x.ok ? hex(x.bytes) : x.why);
  }
  const broken: [string, Uint8Array][] = [
    ['no end mark', cat(GIF_HEAD, GIMG)],
    ['cut off inside a frame', cat(GIF_HEAD, GIMG).subarray(0, -3)],
    ['no picture', cat(GIF_HEAD, GCOM, [0x3b])],
    ['a block nobody knows', cat(GIF_HEAD, [0x55, 1, 2], GIMG, [0x3b])],
    ['a comment that runs past the end', cat(GIF_HEAD, [0x21, 0xfe, 200, 1, 2])],
    ['a timing block of the wrong length', cat(GIF_HEAD, [0x21, 0xf9, 2, 0, 0, 0], GIMG, [0x3b])],
    ['a colour table that runs past the end', cat(A('GIF89a'), [4, 0, 3, 0, 0x87, 0, 0], [1, 2, 3])],
    ['a size of zero', cat(A('GIF89a'), [0, 0, 3, 0, 0, 0, 0], GIMG, [0x3b])],
  ];
  for (const [name, input] of broken) {
    const x = stripPhoto(input);
    check(`GIF, broken: ${name} is refused`, !x.ok, x.ok ? 'passed as a photo' : '');
  }
}

// ---------- Not a photo at all ----------

for (const [name, bytes] of [
  ['a HEIC photo', cat([0, 0, 0, 24], A('ftypheic'), [0, 0, 0, 0], A('mif1heic'))],
  ['a TIFF', cat(A('II'), [42, 0, 8, 0, 0, 0])],
  ['a BMP', cat(A('BM'), Array(30).fill(0))],
  ['an SVG', A('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
  ['an empty file', []],
  ['a text', A('hello')],
] as [string, number[] | Uint8Array][]) {
  const x = stripPhoto(Uint8Array.from(bytes));
  check(`${name} is not passed as a photo`, !x.ok && photoKind(Uint8Array.from(bytes)) === null);
}

// ---------- Random damage: never an error thrown, never hidden data in what passes ----------

/** What a cleaned picture may hold, by readers written for this test alone. */
function onlyNeeded(kind: string, b: Uint8Array): string {
  if (kind === 'jpeg') return jpegOnlyNeeded(b);
  if (kind === 'png') {
    const keep = ['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'cICP', 'acTL', 'fcTL', 'fdAT'];
    let p = 8;
    let last = '';
    while (p + 12 <= b.length) {
      const len = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
      last = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      if (!keep.includes(last)) return `chunk ${last}`;
      p += 12 + len;
    }
    return p === b.length && last === 'IEND' ? '' : 'bytes after the end';
  }
  if (kind === 'webp') {
    const size = (b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0;
    if (size + 8 !== b.length) return 'bytes after the end';
    let p = 12;
    while (p + 8 <= b.length) {
      const name = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
      const n = (b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24)) >>> 0;
      if (!['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ICCP', 'ANIM', 'ANMF'].includes(name)) return `chunk ${name}`;
      if (name === 'VP8X' && b[p + 8] & 0x0c) return 'a header that promises EXIF or XMP';
      p += 8 + n + (n & 1);
    }
    return '';
  }
  // GIF: no comment, no text, no application block but the loop count.
  let p = 13 + (b[10] & 0x80 ? 3 * (1 << ((b[10] & 7) + 1)) : 0);
  for (;;) {
    if (p >= b.length) return 'no end mark';
    if (b[p] === 0x3b) return p + 1 === b.length ? '' : 'bytes after the end';
    if (b[p] === 0x2c) {
      const f = b[p + 9];
      p += 10 + (f & 0x80 ? 3 * (1 << ((f & 7) + 1)) : 0) + 1;
    } else if (b[p] === 0x21) {
      if (b[p + 1] === 0xfe || b[p + 1] === 0x01) return 'a comment or text';
      if (b[p + 1] === 0xff && !['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(String.fromCharCode(...b.subarray(p + 3, p + 14)))) return 'an application block';
      p += 2;
    } else return 'an unknown block';
    while (b[p]) p += 1 + b[p];
    p++;
  }
}
{
  const seeds: Uint8Array[] = [
    cat(SOI, JFIF, exifSeg(exif(6)), XMP, ICC, IPTC, COM, ADOBE, DQT, sof(640, 480), DHT, SCAN, EOI, TRAIL),
    cat(PNG_SIG, IHDR, GAMA, TEXT, ITXT, EXIF_PNG(1), IDAT, IEND, TRAIL),
    cat(riff(vp8x(0x2c), ICCP, VP8L, WEXIF(1), WXMP), TRAIL),
    cat(GIF_HEAD, GCOM, LOOP, GXMP, GCE, GIMG, GTEXT, [0x3b], TRAIL),
  ];
  // A small generator with a fixed start: the same damage on every run.
  let state = 0x1234abcd;
  const rnd = (n: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  };
  const until = Date.now() + 2500;
  let runs = 0;
  let okRuns = 0;
  let bad = '';
  while (Date.now() < until && !bad && runs < 400000) {
    const seed = seeds[rnd(seeds.length)];
    let b: Uint8Array = Uint8Array.from(seed);
    for (let k = 1 + rnd(3); k > 0; k--) {
      const how = rnd(6);
      const at = rnd(b.length);
      if (how === 0) b[at] = rnd(256);
      else if (how === 1) b[at] ^= 1 << rnd(8);
      else if (how === 2) b = b.subarray(0, at);
      else if (how === 3) b = cat(b.subarray(0, at), b.subarray(at + 1 + rnd(8)));
      else if (how === 4) b = cat(b.subarray(0, at), Array.from({ length: 1 + rnd(6) }, () => rnd(256)), b.subarray(at));
      else {
        const from = rnd(b.length);
        b = cat(b.subarray(0, at), b.subarray(from, from + 1 + rnd(40)), b.subarray(at));
      }
      if (!b.length) break;
    }
    runs++;
    let r;
    try {
      r = stripPhoto(b);
    } catch (e) {
      bad = `threw ${e instanceof Error ? e.message : e} on ${hex(b)}`;
      break;
    }
    if (!r.ok) continue;
    okRuns++;
    const left = onlyNeeded(r.kind, r.bytes);
    if (left) bad = `${r.kind} passed with ${left}: ${hex(b)}`;
    else if (r.bytes.length > b.length) bad = `grew: ${hex(b)}`;
    else {
      const again = stripPhoto(r.bytes);
      if (!again.ok || !same(again.bytes, r.bytes)) bad = `not stable: ${hex(b)}`;
    }
  }
  check(`random damage, ${runs} files (${okRuns} still passed as photos): nothing thrown, nothing but the picture in what passed`, !bad && runs > 2000 && okRuns > 50, bad || `${runs} runs, ${okRuns} passed`);
}

// =====================================================================
// What a file is, by its bytes
// =====================================================================

{
  const mp3frame = [0xff, 0xfb, 0x90, 0x00, ...Array(413).fill(0)];
  const kinds: [string, number[] | Uint8Array, unknown][] = [
    ['a JPEG', cat(SOI, JFIF), { kind: 'image', ext: 'jpg' }],
    ['a PNG', cat(PNG_SIG, IHDR), { kind: 'image', ext: 'png' }],
    ['a GIF', GIF_HEAD, { kind: 'image', ext: 'gif' }],
    ['a WebP', riff(VP8L), { kind: 'image', ext: 'webp' }],
    ['an MP4', cat([0, 0, 0, 24], A('ftypisom'), [0, 0, 2, 0], A('isomiso2')), { kind: 'video', ext: 'mp4' }],
    ['an MP4 (mp42)', cat([0, 0, 0, 24], A('ftypmp42'), [0, 0, 0, 0]), { kind: 'video', ext: 'mp4' }],
    ['a QuickTime film', cat([0, 0, 0, 20], A('ftypqt  '), [0, 0, 0, 0]), { kind: 'video', ext: 'mov' }],
    ['an M4A', cat([0, 0, 0, 24], A('ftypM4A '), [0, 0, 0, 0]), { kind: 'audio', ext: 'm4a' }],
    ['a WebM', cat([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84], A('webm')), { kind: 'video', ext: 'webm' }],
    ['a Matroska film', cat([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88], A('matroska')), { kind: 'video', ext: 'mkv' }],
    ['an Ogg', A('OggS\0\x02'), { kind: 'audio', ext: 'ogg' }],
    ['a FLAC', A('fLaC\0\0\0\x22'), { kind: 'audio', ext: 'flac' }],
    ['a WAV', cat(A('RIFF'), le32(100), A('WAVEfmt ')), { kind: 'audio', ext: 'wav' }],
    ['an MP3 with tags', cat(A('ID3'), [3, 0, 0, 0, 0, 0, 10], Array(10).fill(0), mp3frame), { kind: 'audio', ext: 'mp3' }],
    ['an MP3 without', cat(mp3frame, mp3frame), { kind: 'audio', ext: 'mp3' }],
    // Never opened, whatever they are called.
    ['a Windows program', cat(A('MZ'), [0x90, 0, 3, 0, 0, 0, 4, 0, 0, 0, 0xff, 0xff]), null],
    ['a Linux program', cat([0x7f], A('ELF'), [2, 1, 1, 0]), null],
    ['a shell script', A('#!/bin/sh\necho hi\n'), null],
    ['a batch file', A('@echo off\r\n'), null],
    ['an SVG', A('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'), null],
    ['an SVG with an XML line first', A('<?xml version="1.0"?><svg/>'), null],
    ['an HTML page', A('<!DOCTYPE html><html><body>'), null],
    ['a PDF', A('%PDF-1.7\n'), null],
    ['a ZIP (an office file, an app package)', cat(A('PK'), [3, 4, 20, 0]), null],
    ['a shortcut file', cat([0x4c, 0, 0, 0, 1, 0x14, 2, 0]), null],
    ['a HEIC photo', cat([0, 0, 0, 24], A('ftypheic'), [0, 0, 0, 0]), null],
    ['a TIFF', cat(A('II'), [42, 0, 8, 0, 0, 0]), null],
    ['an EBML file that is neither WebM nor Matroska', cat([0x1a, 0x45, 0xdf, 0xa3], A('other-doctype')), null],
    ['one MP3-looking frame start in a text', cat([0xff, 0xfb, 0x90, 0x00], A('hello world, this is text')), null],
    ['an empty file', [], null],
    ['one byte', [0xff], null],
  ];
  for (const [name, bytes, want] of kinds) eq(`by its bytes: ${name}`, sniff(Uint8Array.from(bytes)), want);
  // The name and the claimed type are never asked: the function does not even take them.
  eq('a program named photo.jpg is told by its bytes (the function takes nothing else)', sniff.length, 1);
  eq('an MP3 of 100 frames at 44.1 kHz is 3 seconds', mp3Seconds(cat(...Array.from({ length: 100 }, () => mp3frame))), 3);
  eq('...also behind its tags', mp3Seconds(cat(A('ID3'), [3, 0, 0, 0, 0, 0, 10], Array(10).fill(0), ...Array.from({ length: 100 }, () => mp3frame))), 3);
  eq('what is no MP3 has no length', mp3Seconds(Uint8Array.from(A('hello'))), 0);
}

// =====================================================================
// What a picked file is sent as
// =====================================================================

{
  const MAXPX = 250_000_000;
  const picture = [...DQT, ...sof(640, 480), ...DHT, ...SCAN];
  const jpeg = cat(SOI, JFIF, exifSeg(exif(6)), XMP, COM, picture, EOI, TRAIL);
  const p = planFile(jpeg, 'IMG_1.jpg', MAXPX);
  check('a JPEG goes as a photo, cleaned, with the size as it is shown', p.as === 'photo' && p.mime === 'image/jpeg' && p.w === 480 && p.h === 640 && clean(p.bytes) && /hidden data removed/.test(p.note), JSON.stringify({ ...p, bytes: 0 }));
  const again = planFile(p.bytes, 'x.jpg', MAXPX);
  check('one with nothing hidden says so', again.as === 'photo' && /no hidden data/.test(again.note));
  check('a PNG named .txt is still a photo (by its bytes)', planFile(cat(PNG_SIG, IHDR, TEXT, IDAT, IEND), 'notes.txt', MAXPX).as === 'photo');
  const fileOnly = (name: string, bytes: Uint8Array, label: string, ask = true) => {
    const x = planFile(bytes, name, MAXPX);
    check(`${label}: only as a plain file, unchanged${ask ? ', after a clear yes' : ''}`, x.as === 'file' && x.ask === ask && same(x.bytes, bytes) && x.note === HIDDEN_NOTE && (!ask || x.why.length > 10), JSON.stringify({ ...x, bytes: 0 }));
  };
  fileOnly('cut.jpg', jpeg.subarray(0, jpeg.length - 40), 'a JPEG that is cut off');
  fileOnly('odd.png', cat(PNG_SIG, IHDR, pngChunk('ABCD', [1]), IDAT, IEND), 'a PNG with a part nobody knows');
  fileOnly('turned.png', cat(PNG_SIG, IHDR, EXIF_PNG(6), IDAT, IEND), 'a PNG that is stored turned');
  fileOnly('IMG_1.HEIC', cat([0, 0, 0, 24], A('ftypheic'), [0, 0, 0, 0]), 'a HEIC photo');
  fileOnly('photo.dat', cat([0, 0, 0, 24], A('ftypheic'), [0, 0, 0, 0]), 'a HEIC photo under another name');
  fileOnly('scan.tif', cat(A('II'), [42, 0, 8, 0, 0, 0]), 'a TIFF');
  fileOnly('scan.bin', cat(A('MM'), [0, 42, 0, 0, 0, 8]), 'a TIFF under another name');
  fileOnly('IMG_1.CR2', cat(A('II'), [42, 0, 16, 0, 0, 0], A('CR')), 'a camera raw file');
  fileOnly('raw.dng', Uint8Array.from(A('whatever is in it')), 'a file with a raw ending');
  fileOnly('clip.mp4', cat([0, 0, 0, 24], A('ftypisom'), [0, 0, 2, 0]), 'a film');
  fileOnly('clip.bin', cat([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84], A('webm')), 'a film under another name');
  fileOnly('voice.m4a', cat([0, 0, 0, 24], A('ftypM4A '), [0, 0, 0, 0]), 'a sound file that is no MP3');
  fileOnly('song.ogg', Uint8Array.from(A('OggS\0\x02')), 'an Ogg');
  fileOnly('drawing.svg', Uint8Array.from(A('<svg/>')), 'an SVG');
  fileOnly('big.png', cat(PNG_SIG, pngChunk('IHDR', [...be32(20000), ...be32(20000), 8, 2, 0, 0, 0]), IDAT, IEND), 'a picture over the pixel limit');
  fileOnly('wide.png', cat(PNG_SIG, pngChunk('IHDR', [...be32(30000), ...be32(10), 8, 2, 0, 0, 0]), IDAT, IEND), 'a picture with a side a message can not state');
  fileOnly('notes.txt', Uint8Array.from(A('hello')), 'a text', false);
  fileOnly('report.pdf', Uint8Array.from(A('%PDF-1.7')), 'a PDF', false);
  fileOnly('tool.exe', Uint8Array.from(A('MZ\x90\0')), 'a program', false);
  // Sound.
  const frame = [0xff, 0xfb, 0x90, 0x00, ...Array(413).fill(0)];
  const tagged = cat(A('ID3'), [3, 0, 0, 0, 0, 0, 30], A('TIT2 SECRET-TEXT title 1234567'), ...Array.from({ length: 100 }, () => frame), A('TAG'), A('SECRET-COMMENT'), Array(111).fill(0));
  const a = planFile(tagged, 'My Song.mp3', MAXPX);
  check('an MP3 goes as sound, without its tags, with its length', a.as === 'audio' && a.mime === 'audio/mpeg' && a.dur === 3 && clean(a.bytes) && a.bytes.length === 100 * 417 && /tags removed/.test(a.note), JSON.stringify({ ...a, bytes: 0 }));
  check('...and what is left is the sound, byte for byte', a.as === 'audio' && same(a.bytes, tagged.subarray(40, 40 + 100 * 417)));
  check('an MP3 without tags is left as it is', same(cleanMp3(cat(frame, frame))?.bytes ?? cat([]), cat(frame, frame)));
  // What programs put behind the sound.
  const sound = cat(...Array.from({ length: 100 }, () => frame));
  const id3v1 = cat(A('TAG'), A('SECRET-TITLE'), Array(113).fill(0));
  const item = cat(le32(13), le32(0), A('Artist'), [0], A('SECRET-ARTIST'));
  const apeEnd = (flags: number): Uint8Array => cat(A('APETAGEX'), le32(2000), le32(item.length + 32), le32(1), le32(flags), Array(8).fill(0));
  const ape = cat(apeEnd(0xa0000000), item, apeEnd(0x80000000));
  const lyr = 'IND0000200LYR00013SECRET-LYRICS';
  const lyrics2 = cat(A('LYRICSBEGIN'), A(lyr), A(String(lyr.length + 11).padStart(6, '0')), A('LYRICS200'));
  const lyrics1 = cat(A('LYRICSBEGIN'), A('SECRET-LYRICS of the old kind'), A('LYRICSEND'));
  const id3 = cat(A('ID3'), [4, 0, 0, 0, 0, 0, 20], A('TPE1 SECRET-ARTIST 1'));
  const soundOnly = (label: string, bytes: Uint8Array) => {
    const x = planFile(bytes, 'song.mp3', MAXPX);
    check(`an MP3 with ${label}: sent as the sound alone, byte for byte`, x.as === 'audio' && same(x.bytes, sound) && clean(x.bytes) && x.dur === 3 && /tags removed/.test(x.note), JSON.stringify({ ...x, bytes: x.bytes.length }));
  };
  soundOnly('an APEv2 block behind it', cat(sound, ape));
  soundOnly('an APEv2 block and ID3v1 behind it', cat(sound, ape, id3v1));
  soundOnly('ID3v2 in front, APEv2 and ID3v1 behind', cat(id3, sound, ape, id3v1));
  soundOnly('a Lyrics3v2 block and ID3v1 behind it', cat(sound, lyrics2, id3v1));
  soundOnly('a Lyrics3 block of the old kind', cat(sound, lyrics1, id3v1));
  soundOnly('Lyrics3, APEv2 and ID3v1 behind it', cat(sound, lyrics2, ape, id3v1));
  soundOnly('an ID3v2 block appended', cat(sound, id3));
  soundOnly('the extended ID3v1 block ("TAG+") and ID3v1', cat(sound, A('TAG+'), A('SECRET-LONG-TITLE'), Array(206).fill(0), id3v1));
  soundOnly('zero bytes between the sound and its tag', cat(sound, Array(300).fill(0), id3v1));
  soundOnly('a last frame that was cut off, and a tag in front', cat(id3, sound, frame.slice(0, 200)));
  const notSound = (label: string, bytes: Uint8Array) => {
    const x = planFile(bytes, 'song.mp3', MAXPX);
    check(`an MP3 with ${label}: not sent as sound; only as a plain file after a clear yes, with the warning`, x.as === 'file' && x.ask === true && same(x.bytes, bytes) && x.note === HIDDEN_NOTE && cleanMp3(bytes) === null, JSON.stringify({ ...x, bytes: 0 }));
  };
  notSound('bytes nobody knows behind it', cat(sound, A('SECRET-JUNK of some program')));
  notSound('bytes nobody knows behind its APEv2 block', cat(sound, ape, A('SECRET-JUNK')));
  notSound('a tag in the middle of the sound', cat(sound, id3, sound));
  notSound('an ID3v1 block in the middle of the sound', cat(sound, id3v1, sound));
  notSound('an APE block whose length does not fit', cat(sound, cat(apeEnd(0xa0000000), item), id3v1));
  notSound('an APE footer without its header', cat(sound, item, apeEnd(0x80000000)));
  notSound('a Lyrics3 block that never ends', cat(sound, A('LYRICSBEGIN'), A('SECRET-LYRICS and no end')));
  notSound('an ID3v2 block longer than the file', cat(sound, A('ID3'), [4, 0, 0, 0, 0, 0x7f, 0x7f], A('SECRET')));
  notSound('one frame only', cat(frame, id3v1));
  fileOnly('broken.mp3', cat(A('ID3'), [3, 0, 0, 0, 0, 0, 10], A('0123456789'), A('not frames at all, SECRET-TEXT')), 'an MP3 that is not understood');
}

// =====================================================================
// Names that come from other people
// =====================================================================

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cha7-files-test-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

/** Everything a safe name must be, on every system. */
function nameFault(s: string): string {
  if (!s) return 'empty';
  if (/[\\/]/.test(s)) return 'a path part';
  if (/[<>:"|?*]/.test(s)) return 'a character Windows refuses (or a second stream)';
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(s)) return 'a control, invisible or direction character';
  if (/^[. ]|[. ]$/.test(s)) return 'a dot or space at an end';
  if (/^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i.test(s.split('.')[0].trim())) return 'a device name';
  if ([...s].length > 120) return 'too long';
  if (Buffer.byteLength(s) > 200) return 'too many bytes';
  if (s === '.' || s === '..') return 'a folder';
  return '';
}

const HOSTILE: [string, string?][] = [
  ['../../etc/passwd', 'passwd'],
  ['..\\..\\Windows\\System32\\drivers\\etc\\hosts', 'hosts'],
  ['/etc/shadow', 'shadow'],
  ['C:\\Users\\victim\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\run.bat', 'run.bat'],
  ['\\\\server\\share\\x.exe', 'x.exe'],
  ['..', 'file'],
  ['.', 'file'],
  ['...', 'file'],
  ['', 'file'],
  ['   ', 'file'],
  ['.bashrc', 'bashrc'],
  ['.ssh/authorized_keys', 'authorized_keys'],
  ['invoice.pdf:Zone.Identifier', 'invoice.pdf_Zone.Identifier'],
  ['notes.txt:hidden.exe', 'notes.txt_hidden.exe'],
  ['file.txt::$DATA', 'file.txt__$DATA'],
  ['CON', '_CON'],
  ['con.txt', '_con.txt'],
  ['NUL.tar.gz', '_NUL.tar.gz'],
  ['aux', '_aux'],
  ['COM1', '_COM1'],
  ['com\u00b9.txt', '_com\u00b9.txt'],
  ['LPT9.pdf', '_LPT9.pdf'],
  ['prn .txt', '_prn.txt'],
  ['CONIN$', '_CONIN$'],
  ['report.pdf.', 'report.pdf'],
  ['report.pdf...   ', 'report.pdf'],
  ['report.pdf ', 'report.pdf'],
  ['photo.jpg                                                  .exe', 'photo.jpg.exe'],
  ['photo\u202egpj.exe', 'photogpj.exe'],
  ['in\u2066voice\u2069.pd\u200ff', 'invoice.pdf'],
  ['a\u0000b.txt', 'ab.txt'],
  ['line\nbreak\r.txt', 'linebreak.txt'],
  ['tab\there.txt', 'tabhere.txt'],
  ['esc\x1b[2Jape.txt', 'esc[2Jape.txt'],
  ['bell\x07.txt', 'bell.txt'],
  ['c1\x9b31m.txt', 'c131m.txt'],
  ['zero\u200bwidth\ufeff.txt', 'zerowidth.txt'],
  ['soft\u00adhyphen.txt', 'softhyphen.txt'],
  ['nbsp\u00a0name.txt', 'nbsp name.txt'],
  ['line\u2028sep\u2029.txt', 'linesep.txt'],
  ['a<b>c"d|e?f*g.txt', 'a_b_c_d_e_f_g.txt'],
  ['lone\ud800half.txt', 'lonehalf.txt'],
  ['private\ue000use.txt', 'privateuse.txt'],
  ['~', '~'],
  ['-rf', '-rf'],
  ['--help.txt', '--help.txt'],
  ['$(reboot).txt', '$(reboot).txt'],
  ['`id`.txt', '`id`.txt'],
  ['a;b&c.txt', 'a;b&c.txt'],
  ['%USERPROFILE%.txt', '%USERPROFILE%.txt'],
  ['desktop.ini', 'desktop.ini'],
  ['e\u0301te\u0301.txt', '\u00e9t\u00e9.txt'],
  ['\u05e9\u05dc\u05d5\u05dd.pdf', '\u05e9\u05dc\u05d5\u05dd.pdf'],
  ['\ud83d\udcc4 report.pdf', '\ud83d\udcc4 report.pdf'],
  ['x'.repeat(500) + '.pdf'],
  ['\u4f60'.repeat(300) + '.docx'],
  ['\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67'.repeat(60) + '.png'],
  ['a.' + 'b'.repeat(400)],
  ['.'.repeat(300)],
  ['a/'.repeat(200) + 'deep.txt', 'deep.txt'],
  ['ends with slash/', 'file'],
  ['name.exe\u202e\u202e\u202e', 'name.exe'],
  ['  spaced  out  .txt', 'spaced out.txt'],
  ['dots..in...name.txt', 'dots.in.name.txt'],
];
for (const [raw, want] of HOSTILE) {
  const s = safeName(raw);
  const label = JSON.stringify(raw.length > 40 ? raw.slice(0, 40) + '\u2026' : raw);
  check(`name ${label} is made safe`, !nameFault(s), `${JSON.stringify(s)}: ${nameFault(s)}`);
  if (want !== undefined) eq(`name ${label}`, s, want);
  eq(`name ${label}: made safe twice is the same`, safeName(s), s);
}
check('a long name keeps its ending', safeName('x'.repeat(500) + '.pdf').endsWith('.pdf') && safeName('\u4f60'.repeat(300) + '.docx').endsWith('.docx'));
eq('a second file of the same name', [numbered('a.pdf', 2), numbered('a', 3), numbered('a.tar.gz', 2), numbered('.x', 2), numbered('a.pdf', 1)], ['a (2).pdf', 'a (3)', 'a.tar (2).gz', '.x (2)', 'a.pdf']);
{
  const long = 'holiday-pictures-from-the-summer-of-last-year.jpg.exe';
  const s = shownName(long, 24);
  check('a name too long for its line loses its middle, never its ending', s.endsWith('.jpg.exe') && s.includes('\u2026') && textWidth(s) <= 24, s);
  eq('a short name is shown whole', shownName('a.pdf', 24), 'a.pdf');
  check('...also a wide one', shownName('\u4f60'.repeat(40) + '.docx', 20).endsWith('.docx') && textWidth(shownName('\u4f60'.repeat(40) + '.docx', 20)) <= 20);
}

// ---------- Saving ----------

{
  const dir = path.join(TMP, 'downloads');
  fs.mkdirSync(dir);
  const outside = () => fs.readdirSync(TMP).sort().join(',');
  const before = outside();
  const data = Uint8Array.from(A('the file'));
  let fault = '';
  const seen = new Set<string>();
  for (const [raw] of HOSTILE) {
    const r = saveBytes(dir, raw, data);
    if (path.dirname(r.path) !== dir) fault ||= `${JSON.stringify(raw)} left the folder: ${r.path}`;
    if (seen.has(r.path)) fault ||= `${JSON.stringify(raw)} wrote over ${r.path}`;
    seen.add(r.path);
    if (!same(fs.readFileSync(r.path), data)) fault ||= `${JSON.stringify(raw)}: other bytes on the disk`;
    if (nameFault(path.basename(r.path))) fault ||= `${JSON.stringify(raw)} was saved as ${path.basename(r.path)}`;
  }
  check(`saving under each of the ${HOSTILE.length} hostile names stays in the folder, with the bytes as they were`, !fault, fault);
  eq('...and nothing appeared beside the folder', outside(), before);
  eq('...as many files as were saved, none written over', fs.readdirSync(dir).length, HOSTILE.length);
  check('...no temporary file is left', !fs.readdirSync(dir).some((n) => n.endsWith('.part')));

  const d2 = path.join(TMP, 'again');
  fs.mkdirSync(d2);
  const a = saveBytes(d2, 'report.pdf', Uint8Array.from(A('first')));
  const b = saveBytes(d2, 'report.pdf', Uint8Array.from(A('second')));
  const c = saveBytes(d2, 'report.pdf', Uint8Array.from(A('third')));
  eq('the same name three times: three files', [a, b, c].map((x) => path.basename(x.path)), ['report.pdf', 'report (2).pdf', 'report (3).pdf']);
  eq('...each with its own bytes', [a, b, c].map((x) => fs.readFileSync(x.path, 'latin1')), ['first', 'second', 'third']);
  fs.mkdirSync(path.join(d2, 'folder.txt'));
  eq('a folder of that name is not written into', path.basename(saveBytes(d2, 'folder.txt', data).path), 'folder (2).txt');
  fs.writeFileSync(path.join(d2, 'REPORT.PDF.bak'), 'x');
  if (process.platform === 'win32') {
    eq('Windows: a name that differs only in upper and lower case is taken too', path.basename(saveBytes(d2, 'Report.PDF', data).path), 'Report (4).PDF');
    const zone = fs.readFileSync(`${a.path}:Zone.Identifier`, 'latin1');
    check('Windows: the saved file is marked as coming from the internet', a.marked === true && /\[ZoneTransfer\]\r\nZoneId=3/.test(zone), JSON.stringify(zone));
    check('Windows: ...also the second one of the same name', fs.readFileSync(`${b.path}:Zone.Identifier`, 'latin1').includes('ZoneId=3'));
    eq('Windows: a device name is saved as a plain file', path.basename(saveBytes(d2, 'NUL', data).path), '_NUL');
  } else {
    check('the mark of a download is reported honestly', process.platform === 'darwin' ? typeof a.marked === 'boolean' : a.marked === null);
  }
  let err = '';
  try {
    saveBytes(path.join(TMP, 'no-such-folder'), 'a.txt', data);
  } catch (e) {
    err = e instanceof FileError ? e.message : 'another error';
  }
  check('a folder that is not there: a plain sentence, nothing made', /There is no folder/.test(err) && !fs.existsSync(path.join(TMP, 'no-such-folder')), err);
  try {
    err = '';
    saveBytes(a.path, 'a.txt', data);
  } catch (e) {
    err = e instanceof FileError ? e.message : 'another error';
  }
  check('a file given as the folder: refused', /is not a folder/.test(err), err);

  eq('/save with a folder: the file keeps its name', saveTarget(d2), { dir: d2, name: null });
  eq('/save with a new file name in a folder that is there', saveTarget(path.join(d2, 'mine.pdf')), { dir: d2, name: 'mine.pdf' });
  for (const p of [path.join(TMP, 'nowhere', 'x.pdf'), path.join(TMP, 'nowhere') + path.sep]) {
    try {
      err = '';
      saveTarget(p);
    } catch (e) {
      err = e instanceof FileError ? e.message : 'another error';
    }
    check(`/save into a folder that is not there is refused (${path.basename(p) || 'folder'})`, /There is no folder/.test(err), err);
  }
}

// ---------- Paths that were typed ----------

{
  const files = new Set(['/home/u/my file.png', '/home/u/a.png', 'C:\\Users\\u\\my file.png', '/home/u/back\\slash.png']);
  const ex = (p: string) => files.has(p);
  const P = (s: string) => typedPath(s, 'linux', '/home/u', ex);
  const W = (s: string) => typedPath(s, 'win32', 'C:\\Users\\u', ex);
  eq('a plain path', P('/home/u/a.png'), '/home/u/a.png');
  eq('double quotes (a dragged file)', P('"/home/u/my file.png"'), '/home/u/my file.png');
  eq('single quotes', P("'/home/u/my file.png'"), '/home/u/my file.png');
  eq('a space written the shell way', P('/home/u/my\\ file.png'), '/home/u/my file.png');
  eq('a real backslash in a name is kept when that file exists', P('/home/u/back\\slash.png'), '/home/u/back\\slash.png');
  eq('the home folder', P('~/a.png'), '/home/u/a.png');
  eq('a file:// address', P('file:///home/u/my%20file.png'), '/home/u/my file.png');
  eq('spaces around it', P('  /home/u/a.png  '), '/home/u/a.png');
  eq('Windows: quotes', W('"C:\\Users\\u\\my file.png"'), 'C:\\Users\\u\\my file.png');
  eq('Windows: no quotes, with spaces', W('C:\\Users\\u\\my file.png'), 'C:\\Users\\u\\my file.png');
  eq('Windows: the home folder', W('~\\my file.png'), 'C:\\Users\\u\\my file.png');
  eq('Windows: as PowerShell writes a dragged file', W("& 'C:\\Users\\u\\my file.png'"), 'C:\\Users\\u\\my file.png');
  eq('Windows: a file:// address', W('file:///C:/Users/u/my%20file.png'), 'C:\\Users\\u\\my file.png');
  eq('Windows: backslashes are never an escape', W('C:\\Users\\u\\a\\ b.png'), 'C:\\Users\\u\\a\\ b.png');
  eq('nothing typed', P('   '), '');
}

// ---------- The Downloads folder ----------

{
  const sys = (o: Partial<Sys>): Sys => ({ platform: 'linux', env: {}, home: '/home/u', readFile: () => null, shellFolder: () => null, isDir: () => true, ...o });
  eq('Linux: nothing set', downloadsDir(sys({})), '/home/u/Downloads');
  eq('Linux: what the desktop wrote down (XDG)', downloadsDir(sys({ readFile: (f) => (f === '/home/u/.config/user-dirs.dirs' ? '# comment\nXDG_DESKTOP_DIR="$HOME/Schreibtisch"\nXDG_DOWNLOAD_DIR="$HOME/Herunter geladen"\n' : null) })), '/home/u/Herunter geladen');
  eq('Linux: an absolute folder, config elsewhere', downloadsDir(sys({ env: { XDG_CONFIG_HOME: '/cfg' }, readFile: (f) => (f === '/cfg/user-dirs.dirs' ? 'XDG_DOWNLOAD_DIR="/mnt/big/dl"\n' : null) })), '/mnt/big/dl');
  eq('Linux: "no Downloads folder" (the home folder itself) is not taken', downloadsDir(sys({ readFile: () => 'XDG_DOWNLOAD_DIR="$HOME/"\n' })), '/home/u/Downloads');
  eq('Linux: a line that is not understood', downloadsDir(sys({ readFile: () => 'XDG_DOWNLOAD_DIR="$(rm -rf x)/dl"\n' })), '/home/u/Downloads');
  eq('Linux: a folder that is not there', downloadsDir(sys({ readFile: () => 'XDG_DOWNLOAD_DIR="/gone"\n', isDir: () => false })), '/home/u/Downloads');
  eq('macOS', downloadsDir(sys({ platform: 'darwin', home: '/Users/u' })), '/Users/u/Downloads');
  const win = (o: Partial<Sys>): Sys => sys({ platform: 'win32', home: 'C:\\Users\\u', env: { USERPROFILE: 'C:\\Users\\u' }, ...o });
  eq('Windows: nothing known', downloadsDir(win({})), 'C:\\Users\\u\\Downloads');
  eq('Windows: where it is by default', downloadsDir(win({ shellFolder: () => '%USERPROFILE%\\Downloads' })), 'C:\\Users\\u\\Downloads');
  eq('Windows: moved to another drive', downloadsDir(win({ shellFolder: (v) => (v === '{374DE290-123F-4565-9164-39C4925E467B}' ? 'D:\\T\u00e9l\u00e9chargements' : null) })), 'D:\\T\u00e9l\u00e9chargements');
  eq('Windows: a %NAME% nobody set', downloadsDir(win({ shellFolder: () => '%NOPE%\\dl' })), 'C:\\Users\\u\\Downloads');
  eq('Windows: a moved folder that is gone (a drive not plugged in)', downloadsDir(win({ shellFolder: () => 'E:\\dl', isDir: () => false })), 'C:\\Users\\u\\Downloads');
  eq('CHA7_DOWNLOADS wins', downloadsDir(win({ env: { CHA7_DOWNLOADS: 'D:\\x' }, shellFolder: () => 'E:\\dl' })), 'D:\\x');
  eq('...but not a relative one', downloadsDir(sys({ env: { CHA7_DOWNLOADS: 'x' } })), '/home/u/Downloads');
  // A registry export as reg.exe writes it.
  const utf16 = (s: string) => [...Buffer.from(s + '\0', 'utf16le')].map((x) => x.toString(16).padStart(2, '0'));
  const hexLine = utf16('D:\\T\u00e9l\u00e9chargements');
  const reg = [
    'Windows Registry Editor Version 5.00', '', '[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders]',
    '"Desktop"=hex(2):25,00,55,00,53,00,45,00,52,00,50,00,52,00,4f,00,46,00,49,00,4c,\\', '  00,45,00,25,00,5c,00,44,00,65,00,73,00,6b,00,74,00,6f,00,70,00,00,00',
    `"{374DE290-123F-4565-9164-39C4925E467B}"=hex(2):${hexLine.slice(0, 20).join(',')},\\`, `  ${hexLine.slice(20).join(',')}`,
    '"Plain"="C:\\\\Some \\"quoted\\" folder"', '"Number"=dword:00000001', '',
  ].join('\r\n');
  eq('a registry export: a value with %NAMES%, over two lines', regValue(reg, 'Desktop'), '%USERPROFILE%\\Desktop');
  eq('...the Downloads folder, with letters outside ASCII', regValue(reg, '{374DE290-123F-4565-9164-39C4925E467B}'), 'D:\\T\u00e9l\u00e9chargements');
  eq('...a plain text value', regValue(reg, 'Plain'), 'C:\\Some "quoted" folder');
  eq('...what is no text, and what is not there', [regValue(reg, 'Number'), regValue(reg, 'Nope')], [null, null]);
  const real = downloadsDir({ ...realSys(), env: { ...process.env, CHA7_DOWNLOADS: undefined } });
  check('on this computer: an absolute folder (nothing is written to it here)', path.isAbsolute(real), real);
}

// ---------- Opening: the command, and the readable copies ----------

{
  eq('Windows: the file is handed to Explorer, by its full path', openCommand('C:\\p\\open\\photo-1.jpg', 'win32', { SystemRoot: 'C:\\Windows' }), { cmd: 'C:\\Windows\\explorer.exe', args: ['C:\\p\\open\\photo-1.jpg'] });
  eq('macOS', openCommand('/p/open/photo-1.jpg', 'darwin', {}), { cmd: '/usr/bin/open', args: ['/p/open/photo-1.jpg'] });
  eq('Linux', openCommand('/p/open/photo-1.jpg', 'linux', {}), { cmd: 'xdg-open', args: ['/p/open/photo-1.jpg'] });

  const dir = path.join(TMP, 'profile', 'open');
  const o = new Opened(dir);
  check('no folder before anything is opened', !fs.existsSync(dir));
  const f1 = o.put('chat msg1', 'image', 'jpg', Uint8Array.from(A('jpeg bytes')));
  eq('the copy has a name that says nothing', path.relative(dir, f1), 'photo-1.jpg');
  eq('...and the bytes', fs.readFileSync(f1, 'latin1'), 'jpeg bytes');
  eq('the same message again: the same copy', o.put('chat msg1', 'image', 'jpg', Uint8Array.from(A('jpeg bytes'))), f1);
  const f2 = o.put('chat msg2', 'video', 'mp4', Uint8Array.from(A('film')));
  const f3 = o.put('chat msg3', 'audio', 'ogg', Uint8Array.from(A('sound')));
  eq('one name per kind', [path.basename(f2), path.basename(f3)], ['video-2.mp4', 'audio-3.ogg']);
  if (process.platform !== 'win32') eq('only this user reads the copy and its folder', [fs.statSync(f1).mode & 0o777, fs.statSync(dir).mode & 0o777], [0o600, 0o700]);
  for (const ext of ['exe', '../x', 'j pg', '', 'jpg.exe', 'JPG', 'a']) {
    let refused = false;
    try {
      o.put('k' + ext, 'image', ext, Uint8Array.from([1]));
    } catch {
      refused = true;
    }
    if (ext !== 'exe') check(`an ending like ${JSON.stringify(ext)} is never written`, refused);
  }
  eq('the copies of this run', o.keys().filter((k) => k.startsWith('chat')).sort(), ['chat msg1', 'chat msg2', 'chat msg3']);
  check('a message goes: its copy goes', o.drop('chat msg2') && !fs.existsSync(f2) && fs.existsSync(f1));
  check('a message without a copy: nothing to do', o.drop('nobody'));
  eq('the end of the program: all copies and the folder go', [o.clear(), fs.existsSync(dir)], [[], false]);
  // What a killed run left behind.
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'photo-7.jpg'), 'left');
  fs.writeFileSync(path.join(dir, 'video-8.mp4'), 'left');
  eq('leftovers of a killed run are cleared', [clearOpened(dir), fs.existsSync(dir)], [[], false]);
  eq('nothing there: nothing to clear', clearOpened(dir), []);
  // A name that is taken (a leftover that could not be deleted) is never written over.
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'photo-1.jpg'), 'in use');
  // A write that takes fewer bytes than asked (a nearly full disk, a network drive).
  const realWrite = io.write;
  const big = Uint8Array.from({ length: 5000 }, (_, i) => i % 251);
  let calls = 0;
  io.write = (fd, bytes, from) => (calls++, fs.writeSync(fd, bytes, from, Math.min(7 + calls, bytes.length - from)));
  const shortDir = path.join(TMP, 'short');
  fs.mkdirSync(shortDir);
  const whole = saveBytes(shortDir, 'whole.bin', big, process.platform);
  check(`a save whose writes come up short (${calls} of them) still writes all of it`, calls > 50 && same(new Uint8Array(fs.readFileSync(whole.path)), big), String(calls));
  const o3 = new Opened(dir);
  const whole2 = o3.put('short', 'image', 'png', big);
  check('...and so does the copy to open', same(new Uint8Array(fs.readFileSync(whole2)), big));
  // The disk fills up half way: nothing is reported as saved, and no half file stays.
  calls = 0;
  io.write = (fd, bytes, from) => (++calls > 3 ? 0 : fs.writeSync(fd, bytes, from, 100));
  let said = '';
  try {
    saveBytes(shortDir, 'cut.bin', big, process.platform);
  } catch (e) {
    said = e instanceof FileError ? e.message : 'another error';
  }
  check('a save that can not be finished: refused with a plain sentence, nothing left in the folder', /disk is full/.test(said) && fs.readdirSync(shortDir).join() === 'whole.bin', `${said} ${fs.readdirSync(shortDir).join()}`);
  calls = 0;
  said = '';
  try {
    o3.put('cut', 'image', 'png', big);
  } catch (e) {
    said = e instanceof FileError ? e.message : 'another error';
  }
  check('a copy to open that can not be finished: refused, no half copy left, the message has no copy', /Could not write the copy/.test(said) && fs.readdirSync(dir).filter((n) => n !== 'photo-1.jpg').join() === path.basename(whole2) && !o3.keys().includes('cut'), `${said} ${fs.readdirSync(dir).join()}`);
  calls = 0;
  io.write = (fd, bytes, from) => {
    if (++calls > 2) throw Object.assign(new Error('gone'), { code: 'EIO' });
    return fs.writeSync(fd, bytes, from, 100);
  };
  said = '';
  try {
    o3.put('cut2', 'image', 'png', big);
  } catch (e) {
    said = e instanceof FileError ? e.message : 'another error';
  }
  check('...the same when the write fails outright', /Could not write the copy/.test(said) && fs.readdirSync(dir).filter((n) => n !== 'photo-1.jpg').join() === path.basename(whole2));
  io.write = realWrite;
  o3.clear();
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, 'photo-1.jpg'))) fs.writeFileSync(path.join(dir, 'photo-1.jpg'), 'in use');
  const o2 = new Opened(dir);
  const g = o2.put('k', 'image', 'jpg', Uint8Array.from(A('new')));
  check('a name that is taken is never written over', path.basename(g) === 'photo-2.jpg' && fs.readFileSync(path.join(dir, 'photo-1.jpg'), 'latin1') === 'in use');
  o2.clear();
}

console.log(failures ? `\ntui-files: ${failures} FAILED (${passed} passed)` : `tui-files: all ${passed} passed`);
process.exit(failures ? 1 : 0);
