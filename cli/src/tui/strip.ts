// Photos without their hidden data, and what a file really is by its bytes.
//
// The app redraws a photo on a canvas before it is sent, which drops where
// and when it was taken and with what. There is no canvas in a terminal. So
// a photo is taken apart here instead, and put together again from only the
// parts that are needed to show it:
//
//   JPEG  the picture's own segments, the JFIF header, the colour profile
//         and Adobe's colour marker. Every other APPn segment (EXIF, XMP,
//         IPTC, maker notes, a second picture) and every comment goes. If
//         the picture is stored turned, a new EXIF block of 26 bytes says
//         so and nothing else.
//   PNG   the chunks that hold the picture, its colours and its animation.
//   WebP  the picture, alpha, colour profile and animation chunks; the
//         header's flags are set to what is left.
//   GIF   everything but comments, plain text and application blocks other
//         than the loop count.
//
// What follows the picture's end is dropped in all four.
//
// It fails closed: a file that is not understood all the way to its end is
// not changed and not passed as a photo (`ok: false`). The result is read
// again by the same reader before it is handed out; if anything that should
// be gone is still found, it fails too.
//
// Pure: bytes in, bytes out.

export type PhotoKind = 'jpeg' | 'png' | 'webp' | 'gif';

export type Stripped =
  | {
      ok: true;
      kind: PhotoKind;
      mime: string;
      bytes: Uint8Array;
      /** The picture's size as it is shown (a picture stored turned on its side: already swapped). */
      w: number;
      h: number;
      /** How many bytes were left out. */
      removed: number;
    }
  | { ok: false; why: string };

const MIME: Record<PhotoKind, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };

const ascii = (b: Uint8Array, at: number, s: string): boolean => {
  if (at < 0 || at + s.length > b.length) return false;
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
};
const u16be = (b: Uint8Array, at: number): number => (b[at] << 8) | b[at + 1];
const u32be = (b: Uint8Array, at: number): number => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const u16le = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8);
const u24le = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
const u32le = (b: Uint8Array, at: number): number => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

function join(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

class Bad extends Error {}
const bad = (why: string): never => {
  throw new Bad(why);
};

// ---------- EXIF: only the turn of the picture ----------

/**
 * The orientation (1 to 8) an EXIF block states (TIFF bytes, without the
 * "Exif\0\0" a JPEG puts before them). 1: none stated. Throws if the block
 * can not be read: then nobody knows how the picture is meant to be turned.
 */
function exifOrientation(t: Uint8Array): number {
  if (t.length < 8) bad('its EXIF block is cut off');
  const le = t[0] === 0x49 && t[1] === 0x49;
  if (!le && !(t[0] === 0x4d && t[1] === 0x4d)) bad('its EXIF block is not readable');
  const r16 = (at: number) => (le ? u16le(t, at) : u16be(t, at));
  const r32 = (at: number) => (le ? u32le(t, at) : u32be(t, at));
  if (r16(2) !== 42) bad('its EXIF block is not readable');
  const ifd = r32(4);
  if (ifd < 8 || ifd + 2 > t.length) bad('its EXIF block is not readable');
  const n = r16(ifd);
  if (ifd + 2 + n * 12 > t.length) bad('its EXIF block is cut off');
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (r16(e) !== 0x0112) continue;
    // A SHORT, one of them; some writers store it as a LONG.
    const type = r16(e + 2);
    const v = type === 3 ? r16(e + 8) : type === 4 ? r32(e + 8) : 0;
    if (r32(e + 4) !== 1 || v < 1 || v > 8) bad('its EXIF block states a turn that is not readable');
    return v;
  }
  return 1;
}

/** An EXIF block (TIFF bytes) that holds the orientation and nothing else: 26 bytes. */
function orientationExif(o: number): Uint8Array {
  // prettier-ignore
  return Uint8Array.from([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // big-endian TIFF, first directory at 8
    0x00, 0x01,                                     // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, o, 0x00, 0x00, // Orientation, SHORT, 1, value
    0x00, 0x00, 0x00, 0x00,                         // no further directory
  ]);
}
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const turned = (o: number): boolean => o >= 5 && o <= 8;

// ---------- JPEG ----------

interface Walk {
  parts: Uint8Array[];
  w: number;
  h: number;
  orientation: number;
  /** Something that is not needed to show the picture was found (and left out of `parts`). */
  extra: boolean;
}

const EXIF_HEAD = 'Exif\0\0';

function walkJpeg(b: Uint8Array): Walk {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) bad('it is not a JPEG');
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  let p = 2;
  let w = 0;
  let h = 0;
  let orientation = 0;
  let extra = false;
  let frames = 0;
  let scans = 0;
  /** Where the new EXIF block goes: behind the JFIF header if the file starts with one. */
  let exifAt = 1;
  for (;;) {
    // A marker: FF (any number of them: fill bytes are allowed), then its code.
    if (p >= b.length) bad('it ends before its end marker');
    if (b[p] !== 0xff) bad('it holds bytes that belong to no part of a JPEG');
    while (p < b.length && b[p] === 0xff) p++;
    if (p >= b.length) bad('it ends before its end marker');
    const m = b[p++];
    if (m === 0xd9) {
      if (!frames || !scans) bad('it holds no picture');
      parts.push(Uint8Array.from([0xff, 0xd9]));
      if (p < b.length) extra = true; // whatever follows the end marker
      break;
    }
    if (m === 0x00 || m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) bad('its parts are out of order');
    if (p + 2 > b.length) bad('it is cut off');
    const len = u16be(b, p);
    if (len < 2 || p + len > b.length) bad('it is cut off');
    const body = b.subarray(p + 2, p + len);
    /** The segment as it is written out: one FF, the code, the length, the bytes. */
    const seg = () => join([Uint8Array.from([0xff, m]), b.subarray(p, p + len)]);
    const afterSeg = p + len;

    if (m >= 0xe0 && m <= 0xef) {
      // An application segment: three kinds are needed to show the picture right; one may say how it is turned.
      const jfif = m === 0xe0 && ascii(body, 0, 'JFIF\0');
      const icc = m === 0xe2 && ascii(body, 0, 'ICC_PROFILE\0');
      const adobe = m === 0xee && ascii(body, 0, 'Adobe');
      if (jfif || icc || adobe) {
        // (A JFIF header may carry a small copy of the picture: 14 bytes of it are the header.)
        if (jfif && body.length < 14) bad('its JFIF header is cut off');
        if (jfif && body.length > 14) {
          const head = Uint8Array.from([0xff, 0xe0, 0x00, 0x10, ...body.subarray(0, 12), 0, 0]);
          parts.push(head);
          extra = true;
        } else parts.push(seg());
        if (jfif && parts.length === 2) exifAt = 2;
      } else if (m === 0xe1 && ascii(body, 0, EXIF_HEAD)) {
        const tiff = body.subarray(EXIF_HEAD.length);
        const o = exifOrientation(tiff);
        // (Two EXIF blocks that disagree: nobody knows which one counts.)
        if (orientation && orientation !== o) bad('it states two different turns');
        orientation = o;
        if (!sameBytes(tiff, orientationExif(o)) || o === 1) extra = true;
      } else extra = true;
      p = afterSeg;
      continue;
    }
    if (m === 0xfe) {
      extra = true; // a comment
      p = afterSeg;
      continue;
    }
    // Tables, the frame header, restart interval, number of lines.
    const sof = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
    if (sof) {
      if (body.length < 6) bad('its frame header is cut off');
      if (frames++) bad('it holds more than one picture');
      h = u16be(body, 1);
      w = u16be(body, 3);
      if (!w || !h) bad('it does not state its size');
    } else if (m !== 0xc4 && m !== 0xcc && m !== 0xdb && m !== 0xdd && m !== 0xda) bad('it holds a part this program does not know');
    parts.push(seg());
    p = afterSeg;
    if (m !== 0xda) continue;
    // A scan: the compressed picture runs up to the next marker (FF00 is a data byte, FFD0 to FFD7 restart marks).
    if (!frames) bad('its parts are out of order');
    scans++;
    const from = p;
    for (;;) {
      const at = b.indexOf(0xff, p);
      if (at < 0 || at + 1 >= b.length) bad('it ends before its end marker');
      const next = b[at + 1];
      if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
        p = at + 2;
        continue;
      }
      if (next === 0xff) {
        p = at + 1;
        continue;
      }
      p = at;
      break;
    }
    parts.push(b.subarray(from, p));
  }
  if (orientation > 1) parts.splice(exifAt, 0, Uint8Array.from([0xff, 0xe1, 0x00, 2 + EXIF_HEAD.length + 26, ...cc(EXIF_HEAD)]), orientationExif(orientation));
  return { parts, w, h, orientation: orientation || 1, extra };
}

// ---------- PNG ----------

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** The picture, its palette and transparency, how its colours are meant, and the animation of an APNG. */
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'cICP', 'acTL', 'fcTL', 'fdAT']);

let crcTable: Uint32Array | null = null;
function crc32(b: Uint8Array, from: number, to: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function walkPng(b: Uint8Array): Walk {
  if (b.length < 8 || !PNG_SIG.every((x, i) => b[i] === x)) bad('it is not a PNG');
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  let p = 8;
  let w = 0;
  let h = 0;
  let extra = false;
  let data = 0;
  let first = true;
  for (;;) {
    if (p + 12 > b.length) bad('it ends before its end mark');
    const len = u32be(b, p);
    if (len > 0x7fffffff || p + 12 + len > b.length) bad('it is cut off');
    let type = '';
    for (let i = 0; i < 4; i++) {
      const ch = b[p + 4 + i];
      if (!((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122))) bad('it holds a part with an impossible name');
      type += String.fromCharCode(ch);
    }
    if (crc32(b, p + 4, p + 8 + len) !== u32be(b, p + 8 + len)) bad('one of its parts is damaged');
    if (first !== (type === 'IHDR')) bad('its parts are out of order');
    first = false;
    if (type === 'IHDR') {
      if (len !== 13) bad('its header is not readable');
      w = u32be(b, p + 8);
      h = u32be(b, p + 12);
      if (!w || !h || w > 0x7fffffff || h > 0x7fffffff) bad('it does not state its size');
    }
    // A PNG that is stored turned: only its EXIF block says so, and not every program listens to it. Not taken apart here.
    if (type === 'eXIf' && exifOrientation(b.subarray(p + 8, p + 8 + len)) > 1) bad('it is stored turned on its side, which only its hidden data says');
    if (PNG_KEEP.has(type)) parts.push(b.subarray(p, p + 12 + len));
    // (A capital first letter: a part a reader must know to show the picture. One not known here: not understood.)
    else if (type.charCodeAt(0) < 97) bad('it holds a part this program does not know');
    else extra = true;
    if (type === 'IDAT') data++;
    p += 12 + len;
    if (type === 'IEND') {
      if (len !== 0 || !data) bad('it holds no picture');
      if (p < b.length) extra = true;
      break;
    }
  }
  return { parts, w, h, orientation: 1, extra };
}

// ---------- WebP ----------

const fourcc = (b: Uint8Array, at: number): string => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
const cc = (s: string): number[] => [...s].map((x) => x.charCodeAt(0));
const le32 = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
/** A chunk as it is written: its name, its length, its bytes, and a zero if their number is odd. */
const chunk = (name: string, body: Uint8Array): Uint8Array => join([Uint8Array.from([...cc(name), ...le32(body.length)]), body, body.length & 1 ? new Uint8Array(1) : new Uint8Array(0)]);

/** The chunks in b[from, to): name, payload. */
function riffChunks(b: Uint8Array, from: number, to: number): { name: string; body: Uint8Array }[] {
  const out: { name: string; body: Uint8Array }[] = [];
  let p = from;
  while (p < to) {
    if (p + 8 > to) bad('it is cut off');
    const n = u32le(b, p + 4);
    if (p + 8 + n > to) bad('it is cut off');
    out.push({ name: fourcc(b, p), body: b.subarray(p + 8, p + 8 + n) });
    p += 8 + n + (n & 1);
  }
  return out;
}

/** The size a lossy or lossless picture chunk states. */
function webpFrameSize(name: string, d: Uint8Array): { w: number; h: number } {
  if (name === 'VP8 ') {
    if (d.length < 10 || d[3] !== 0x9d || d[4] !== 0x01 || d[5] !== 0x2a || d[0] & 1) bad('its picture is not readable');
    return { w: u16le(d, 6) & 0x3fff, h: u16le(d, 8) & 0x3fff };
  }
  if (d.length < 5 || d[0] !== 0x2f) bad('its picture is not readable');
  const bits = u32le(d, 1);
  return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
}

function walkWebp(b: Uint8Array): Walk {
  if (b.length < 20 || !ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WEBP')) bad('it is not a WebP');
  const end = 8 + u32le(b, 4);
  if (end > b.length || end < 20) bad('it is cut off');
  let extra = end < b.length;
  const chunks = riffChunks(b, 12, end);
  const head = chunks[0];
  if (!head) bad('it holds no picture');
  if (head.name === 'VP8 ' || head.name === 'VP8L') {
    // The simple form: one picture chunk and nothing else.
    const s = webpFrameSize(head.name, head.body);
    if (!s.w || !s.h) bad('it does not state its size');
    if (chunks.length > 1) extra = true;
    return { parts: [chunk(head.name, head.body)], ...s, orientation: 1, extra };
  }
  if (head.name !== 'VP8X' || head.body.length !== 10) bad('it holds a part this program does not know');
  const w = u24le(head.body, 4) + 1;
  const h = u24le(head.body, 7) + 1;
  const kept: Uint8Array[] = [];
  let icc = false;
  let alpha = false;
  let anim = false;
  let stills = 0;
  let frames = 0;
  for (const c of chunks.slice(1)) {
    if (c.name === 'ICCP') {
      if (icc || kept.length) {
        extra = true; // a second one, or one where no reader looks for it
        continue;
      }
      icc = true;
      kept.push(chunk(c.name, c.body));
    } else if (c.name === 'ANIM') {
      if (c.body.length !== 6 || anim) bad('its animation is not readable');
      anim = true;
      kept.push(chunk(c.name, c.body));
    } else if (c.name === 'ANMF') {
      // A frame: 16 bytes of where and how long, then chunks of its own. Only its picture and alpha are kept.
      if (c.body.length < 16) bad('its animation is not readable');
      const inner: Uint8Array[] = [c.body.subarray(0, 16)];
      let own = 0;
      for (const f of riffChunks(c.body, 16, c.body.length)) {
        if (f.name === 'ALPH') alpha = true;
        else if (f.name === 'VP8 ' || f.name === 'VP8L') {
          webpFrameSize(f.name, f.body);
          own++;
        } else {
          extra = true;
          continue;
        }
        inner.push(chunk(f.name, f.body));
      }
      if (own !== 1) bad('its animation is not readable');
      frames++;
      kept.push(chunk(c.name, join(inner)));
    } else if (c.name === 'ALPH') {
      alpha = true;
      kept.push(chunk(c.name, c.body));
    } else if (c.name === 'VP8 ' || c.name === 'VP8L') {
      webpFrameSize(c.name, c.body);
      stills++;
      kept.push(chunk(c.name, c.body));
    } else if (c.name === 'EXIF') {
      // (Some writers put "Exif\0\0" before the TIFF bytes here too.)
      // A WebP that is stored turned: only its EXIF block says so, and not every program listens to it. Not taken apart here.
      if (exifOrientation(ascii(c.body, 0, EXIF_HEAD) ? c.body.subarray(EXIF_HEAD.length) : c.body) > 1) bad('it is stored turned on its side, which only its hidden data says');
      extra = true;
    } else extra = true; // XMP, and whatever else
  }
  if (anim ? !frames || stills > 0 : stills !== 1 || frames > 0) bad('it holds no picture');
  // A lossless picture may have transparency without an alpha chunk: the flag as the file had it is kept then.
  const flags = (icc ? 0x20 : 0) | (alpha || head.body[0] & 0x10 ? 0x10 : 0) | (anim ? 0x02 : 0);
  if ((head.body[0] & ~0x3e) !== 0 || head.body[1] || head.body[2] || head.body[3]) extra = true;
  if ((head.body[0] & 0x3e) !== flags) extra = true;
  const vp8x = new Uint8Array(10);
  vp8x[0] = flags;
  vp8x.set(head.body.subarray(4, 10), 4);
  return { parts: [chunk('VP8X', vp8x), ...kept], w, h, orientation: 1, extra };
}

// ---------- GIF ----------

const GIF_LOOP = ['NETSCAPE2.0', 'ANIMEXTS1.0'];

function walkGif(b: Uint8Array): Walk {
  if (b.length < 14 || !(ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a'))) bad('it is not a GIF');
  const w = u16le(b, 6);
  const h = u16le(b, 8);
  if (!w || !h) bad('it does not state its size');
  let p = 13;
  if (b[10] & 0x80) p += 3 * (1 << ((b[10] & 7) + 1));
  if (p > b.length) bad('it is cut off');
  /** The index after a run of data blocks (a length byte and that many bytes each; a zero ends the run). */
  const afterBlocks = (at: number): number => {
    for (;;) {
      if (at >= b.length) bad('it is cut off');
      const n = b[at];
      at += 1 + n;
      if (n === 0) return at;
    }
  };
  const parts: Uint8Array[] = [b.subarray(0, p)];
  let extra = false;
  let frames = 0;
  for (;;) {
    if (p >= b.length) bad('it ends before its end mark');
    const start = p;
    const kind = b[p];
    if (kind === 0x3b) {
      parts.push(b.subarray(p, p + 1));
      if (p + 1 < b.length) extra = true;
      break;
    }
    if (kind === 0x2c) {
      if (p + 10 > b.length) bad('it is cut off');
      const flags = b[p + 9];
      p += 10;
      if (flags & 0x80) p += 3 * (1 << ((flags & 7) + 1));
      p = afterBlocks(p + 1);
      if (p > b.length) bad('it is cut off');
      frames++;
      parts.push(b.subarray(start, p));
      continue;
    }
    if (kind !== 0x21 || p + 2 > b.length) bad('it holds a part this program does not know');
    const label = b[p + 1];
    const end = afterBlocks(p + 2);
    if (end > b.length) bad('it is cut off');
    // Kept: how long a frame shows, and how often the animation runs. Not kept: comments, text, every other application block.
    // (Only in their plain shape: a loop block with more in it than the count is not kept.)
    let wanted = label === 0xf9 && end - start === 8 && b[p + 2] === 4;
    if (label === 0xff && b[p + 2] === 11 && end - start === 19 && b[p + 14] === 3 && b[p + 15] === 1) {
      let id = '';
      for (let i = p + 3; i < p + 14; i++) id += String.fromCharCode(b[i]);
      wanted = GIF_LOOP.includes(id);
    }
    if (label === 0xf9 && !wanted) bad('its animation is not readable');
    if (wanted) parts.push(b.subarray(start, end));
    else extra = true;
    p = end;
  }
  if (!frames) bad('it holds no picture');
  return { parts, w, h, orientation: 1, extra };
}

// ---------- The one function ----------

const WALKERS: Record<PhotoKind, (b: Uint8Array) => Walk> = { jpeg: walkJpeg, png: walkPng, webp: walkWebp, gif: walkGif };

/** Which of the four photo formats a file is, by its first bytes. null: none of them. */
export function photoKind(b: Uint8Array): PhotoKind | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && PNG_SIG.every((x, i) => b[i] === x)) return 'png';
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'webp';
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return 'gif';
  return null;
}

/**
 * A photo without its hidden data. `ok: false`: not one of the four formats,
 * or not understood all the way through; `why` finishes the sentence "This
 * picture can not be cleaned: …".
 */
export function stripPhoto(b: Uint8Array): Stripped {
  const kind = photoKind(b);
  if (!kind) return { ok: false, why: 'it is not a JPEG, PNG, WebP or GIF' };
  try {
    const first = WALKERS[kind](b);
    const body = join(first.parts);
    const bytes = kind === 'webp' ? join([Uint8Array.from([...cc('RIFF'), ...le32(4 + body.length), ...cc('WEBP')]), body]) : body;
    // Read again: what comes out must be a picture of the same size and turn, with nothing left to take out.
    const again = WALKERS[kind](bytes);
    if (again.extra || again.w !== first.w || again.h !== first.h || again.orientation !== first.orientation) bad('the cleaned picture did not pass its own check');
    if (!sameBytes(join(again.parts), body)) bad('the cleaned picture did not pass its own check');
    const side = turned(first.orientation);
    return { ok: true, kind, mime: MIME[kind], bytes, w: side ? first.h : first.w, h: side ? first.w : first.h, removed: b.length - bytes.length };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, why: e.message };
    // Anything else (an index past the end in a damaged file): not understood.
    return { ok: false, why: 'it is damaged' };
  }
}

// ---------- What a file is, by its bytes ----------

export interface Sniffed {
  /** What kind of thing it is. Only these three are ever opened. */
  kind: 'image' | 'video' | 'audio';
  /** The ending that matches the bytes (without the dot). */
  ext: string;
}

/** Is there an MPEG audio frame header at `at`? Returns the frame's length, or 0. */
function mp3Frame(b: Uint8Array, at: number): number {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return 0;
  const ver = (b[at + 1] >> 3) & 3;
  const layer = (b[at + 1] >> 1) & 3;
  const br = (b[at + 2] >> 4) & 15;
  const sr = (b[at + 2] >> 2) & 3;
  // Only layer III (what an .mp3 holds), with a real bit rate and sample rate.
  if (ver === 1 || layer !== 1 || br === 0 || br === 15 || sr === 3) return 0;
  const v1 = ver === 3;
  const kbps = (v1 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[br];
  const hz = [44100, 48000, 32000][sr] >> (ver === 3 ? 0 : ver === 2 ? 1 : 2);
  return Math.floor(((v1 ? 144 : 72) * kbps * 1000) / hz) + ((b[at + 2] >> 1) & 1);
}

/**
 * A photo, a video or a sound file, told by its first bytes alone (the name
 * and the type someone claims for it are not looked at). null: none of
 * these, so it is never opened. SVG, HTML and every kind of document or
 * program are "none of these".
 */
export function sniff(b: Uint8Array): Sniffed | null {
  const photo = photoKind(b);
  if (photo) return { kind: 'image', ext: photo === 'jpeg' ? 'jpg' : photo };
  // MP4 and its family: a box named "ftyp" first, whose brand says what is inside.
  if (b.length >= 12 && ascii(b, 4, 'ftyp')) {
    const brand = fourcc(b, 8);
    if (brand === 'M4A ' || brand === 'M4B ') return { kind: 'audio', ext: 'm4a' };
    if (brand === 'qt  ') return { kind: 'video', ext: 'mov' };
    if (['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'mmp4', 'dash', '3gp4', '3gp5'].includes(brand)) return { kind: 'video', ext: 'mp4' };
    return null;
  }
  // WebM and Matroska: the EBML mark, and the document type a little further on.
  if (b.length >= 8 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    const head = String.fromCharCode(...b.subarray(0, Math.min(b.length, 64)));
    if (head.includes('webm')) return { kind: 'video', ext: 'webm' };
    if (head.includes('matroska')) return { kind: 'video', ext: 'mkv' };
    return null;
  }
  if (ascii(b, 0, 'OggS')) return { kind: 'audio', ext: 'ogg' };
  if (ascii(b, 0, 'fLaC')) return { kind: 'audio', ext: 'flac' };
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return { kind: 'audio', ext: 'wav' };
  // MP3: an ID3 block first, or two frames in a row.
  if (ascii(b, 0, 'ID3') && b.length >= 10 && b[3] < 0xff && b[4] < 0xff) return { kind: 'audio', ext: 'mp3' };
  const f = mp3Frame(b, 0);
  if (f && mp3Frame(b, f)) return { kind: 'audio', ext: 'mp3' };
  return null;
}

/**
 * An MP3's length in seconds, by walking its frames (an ID3 block before
 * them is stepped over). 0: not an MP3 that is understood frame by frame.
 */
export function mp3Seconds(b: Uint8Array): number {
  let p = 0;
  while (b.length - p > 10 && ascii(b, p, 'ID3')) p += 10 + (((b[p + 6] & 0x7f) << 21) | ((b[p + 7] & 0x7f) << 14) | ((b[p + 8] & 0x7f) << 7) | (b[p + 9] & 0x7f)) + (b[p + 5] & 0x10 ? 10 : 0);
  let seconds = 0;
  let frames = 0;
  for (;;) {
    const n = mp3Frame(b, p);
    if (!n) break;
    const ver = (b[p + 1] >> 3) & 3;
    const hz = [44100, 48000, 32000][(b[p + 2] >> 2) & 3] >> (ver === 3 ? 0 : ver === 2 ? 1 : 2);
    seconds += (ver === 3 ? 1152 : 576) / hz;
    frames++;
    p += n;
  }
  return frames > 1 ? Math.round(seconds) : 0;
}

/** The length of an ID3v2 block at `at` (its header says it), or 0. */
function id3v2(b: Uint8Array, at: number): number {
  if (b.length - at < 10 || !ascii(b, at, 'ID3') || b[at + 3] === 0xff || b[at + 4] === 0xff || (b[at + 6] | b[at + 7] | b[at + 8] | b[at + 9]) & 0x80) return 0;
  return 10 + ((b[at + 6] << 21) | (b[at + 7] << 14) | (b[at + 8] << 7) | b[at + 9]) + (b[at + 5] & 0x10 ? 10 : 0);
}

/**
 * The length of a tag block that programs put behind an MP3's sound, at
 * `at`, or 0 if what is there is none that is known: ID3v1 (128 bytes, and
 * its 227-byte "TAG+" extension), ID3v2 (appended), APEv2 (with or without
 * its header) and Lyrics3 (both versions). Each is measured by its own
 * length field or end mark and must fit in the file.
 */
function tailTag(b: Uint8Array, at: number): number {
  const left = b.length - at;
  let n = 0;
  if (left >= 227 && ascii(b, at, 'TAG+')) n = 227;
  else if (left >= 128 && ascii(b, at, 'TAG')) n = 128;
  else if (ascii(b, at, 'ID3')) n = id3v2(b, at);
  else if (left >= 32 && ascii(b, at, 'APETAGEX')) {
    // Header first (flag bit 29 says "this is the header"): the size counts the items and the footer.
    // Footer alone: a tag without header, and the items came before it; those are not taken for known.
    const size = (b[at + 12] | (b[at + 13] << 8) | (b[at + 14] << 16)) + b[at + 15] * 0x1000000;
    const isHeader = (b[at + 23] & 0x20) !== 0;
    if (isHeader && size >= 32 && size <= left - 32 && ascii(b, at + size, 'APETAGEX')) n = 32 + size;
  } else if (left >= 20 && ascii(b, at, 'LYRICSBEGIN')) {
    // Lyrics3v2 ends with six digits and "LYRICS200", version 1 with "LYRICSEND": the first end mark closes it.
    for (let p = at + 11; p + 9 <= b.length && !n; p++) {
      if (ascii(b, p, 'LYRICS200') || ascii(b, p, 'LYRICSEND')) n = p + 9 - at;
    }
  }
  return n > 0 && n <= left ? n : 0;
}

/**
 * An MP3 as its sound alone: the frames from the first to the last whole
 * one, and nothing else. The ID3v2 blocks in front (title, artist, a cover
 * picture, comments) and the tag blocks behind (ID3v1, APEv2, Lyrics3) are
 * left out. null: something in the file is not understood (other bytes
 * before, between or behind the frames, or a tag in the middle of the
 * sound); such a file is not sent as sound.
 * Behind the last whole frame only this may follow: known tag blocks, the
 * beginning of one more frame that was cut off (shorter than a frame, so no
 * sound is lost), and zero bytes.
 */
export function cleanMp3(b: Uint8Array): { bytes: Uint8Array; seconds: number } | null {
  let start = 0;
  for (let n = id3v2(b, start); n; n = id3v2(b, start)) start += n;
  if (start > b.length) return null;
  let p = start;
  let seconds = 0;
  let frames = 0;
  for (;;) {
    const n = mp3Frame(b, p);
    if (!n || p + n > b.length) break;
    const ver = (b[p + 1] >> 3) & 3;
    const hz = [44100, 48000, 32000][(b[p + 2] >> 2) & 3] >> (ver === 3 ? 0 : ver === 2 ? 1 : 2);
    seconds += (ver === 3 ? 1152 : 576) / hz;
    frames++;
    p += n;
  }
  if (frames < 2) return null;
  const end = p;
  // A frame that was cut off: its header is there, the file ends before the frame does.
  const cut = mp3Frame(b, p);
  if (cut && p + cut > b.length) p = b.length;
  while (p < b.length) {
    if (b[p] === 0) {
      p++;
      continue;
    }
    const n = tailTag(b, p);
    if (!n) return null;
    p += n;
  }
  return { bytes: b.subarray(start, end), seconds: Math.round(seconds) };
}

// ---------- What a picked file is sent as ----------

export type Plan =
  | { as: 'photo'; mime: string; bytes: Uint8Array; w: number; h: number; note: string }
  | { as: 'audio'; mime: string; bytes: Uint8Array; dur: number; note: string }
  | {
      as: 'file';
      bytes: Uint8Array;
      /** A picture, a film or a sound that could not be cleaned: it goes as it is only after a clear yes. `why` says what is in the way. */
      ask: boolean;
      why: string;
      note: string;
    };

/** Endings of pictures, films and sound: files that often say where and when they were made. */
const MEDIA_ENDINGS = /\.(jpe?g|jfif|png|apng|gif|webp|heic|heif|hif|avif|tiff?|bmp|dng|cr2|cr3|crw|nef|nrw|arw|srf|sr2|orf|rw2|raf|pef|raw|rwl|x3f|psd|jxl|jp2|svg|mp4|m4v|mov|qt|avi|mkv|webm|wmv|3gp|3g2|mts|m2ts|mpe?g|mp3|m4a|m4b|aac|ogg|oga|opus|flac|wav|wma|aiff?|amr|caf)$/i;

export const HIDDEN_NOTE = 'Sent as it is: hidden data such as the place it was taken or who made it may be inside.';

/**
 * Decides what a picked file goes as, by its bytes.
 *  - A JPEG, PNG, WebP or GIF that was understood all the way: a photo,
 *    without its hidden data, at its full size.
 *  - An MP3: sound, without its tags.
 *  - Everything else: a plain file, as it is. If it is a picture, a film or
 *    a sound (by its bytes or its name), only after a clear yes (`ask`).
 * `maxPixels`: the app's limit for a picture it will show. `maxSide`: the
 * largest side a message may state.
 */
export function planFile(bytes: Uint8Array, name: string, maxPixels: number, maxSide = 20000): Plan {
  const asFile = (ask: boolean, why: string): Plan => ({ as: 'file', bytes, ask, why, note: HIDDEN_NOTE });
  if (photoKind(bytes)) {
    const r = stripPhoto(bytes);
    if (!r.ok) return asFile(true, `This picture can not be cleaned of its hidden data: ${r.why}.`);
    if (r.w * r.h > maxPixels || r.w > maxSide || r.h > maxSide) return asFile(true, `This picture is too large to be shown as a photo (${r.w} x ${r.h}).`);
    return { as: 'photo', mime: r.mime, bytes: r.bytes, w: r.w, h: r.h, note: r.removed > 0 ? `hidden data removed (${r.removed} bytes), full size` : 'no hidden data in it, full size' };
  }
  const s = sniff(bytes);
  if (s?.ext === 'mp3') {
    // (Only the frames go; a file with anything in it that is not understood is not passed as sound.)
    const sound = cleanMp3(bytes);
    if (sound && sound.seconds > 0) {
      return { as: 'audio', mime: 'audio/mpeg', bytes: sound.bytes, dur: sound.seconds, note: sound.bytes.length < bytes.length ? 'tags removed (title, artist, cover)' : 'no tags in it' };
    }
  }
  if (s) return asFile(true, s.kind === 'image' ? 'This picture can not be cleaned of its hidden data.' : s.kind === 'video' ? 'A film can not be cleaned of its hidden data here (the app on your phone converts it; this program can not).' : 'This sound file can not be cleaned of its tags here.');
  // Other pictures and films, by their bytes (HEIC and AVIF, QuickTime's family, TIFF and the camera raw files built on it, BMP, AVI) or by their name.
  const tiff = bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 42 && bytes[3] === 0) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 42));
  if (ascii(bytes, 4, 'ftyp') || tiff || (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'AVI ')) || ascii(bytes, 0, 'BM') || MEDIA_ENDINGS.test(name)) {
    return asFile(true, 'This kind of picture, film or sound can not be cleaned of its hidden data here.');
  }
  return asFile(false, '');
}
