// A small zip writer: files are stored as they are (no compression), with a
// CRC-32 each. Enough for "Export notes": Markdown is small and photos are
// compressed already. Pure, so it can be tested in node (lib/importer.ts
// `readZip` reads what this writes). No zip64: at most 65,535 files and 4 GB.

import { utf8 } from '@cha7/shared';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** The CRC-32 a zip keeps of each file. */
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A time as a zip stores it (local time, two seconds apart; nothing before 1980). */
function dosTime(at: number): { time: number; date: number } {
  const d = new Date(at);
  const y = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const MAX_FILES = 0xffff;
const MAX_BYTES = 0xffffffff;

/**
 * Writes a zip a file at a time. `add` takes a path inside the zip (with `/`
 * between folders) and the file's bytes; `finish` gives the zip as its parts
 * in order (for one Blob: nothing is copied together here).
 */
export class ZipWriter {
  private parts: Uint8Array[] = [];
  private central: Uint8Array[] = [];
  private at = 0;
  private count = 0;

  add(name: string, data: Uint8Array, when = Date.now()): void {
    const path = utf8(name);
    if (!path.length || path.length > 0xffff) throw new Error('Bad file name for a zip.');
    if (this.count >= MAX_FILES || this.at + data.length + path.length + 30 > MAX_BYTES) throw new Error('Too much for one zip file.');
    const crc = crc32(data);
    const { time, date } = dosTime(when);
    // Local file header: "stored" (method 0), UTF-8 name (flag bit 11).
    const head = new Uint8Array(30 + path.length);
    const h = new DataView(head.buffer);
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, 0x0800, true);
    h.setUint16(8, 0, true);
    h.setUint16(10, time, true);
    h.setUint16(12, date, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, data.length, true);
    h.setUint32(22, data.length, true);
    h.setUint16(26, path.length, true);
    h.setUint16(28, 0, true);
    head.set(path, 30);
    // Its entry in the central directory, written at the end.
    const cen = new Uint8Array(46 + path.length);
    const c = new DataView(cen.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, data.length, true);
    c.setUint16(28, path.length, true);
    c.setUint32(42, this.at, true);
    cen.set(path, 46);
    this.parts.push(head, data);
    this.central.push(cen);
    this.at += head.length + data.length;
    this.count++;
  }

  /** The zip's parts, in order: the files, the central directory, its end record. */
  finish(): Uint8Array[] {
    const size = this.central.reduce((n, x) => n + x.length, 0);
    const end = new Uint8Array(22);
    const e = new DataView(end.buffer);
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, this.count, true);
    e.setUint16(10, this.count, true);
    e.setUint32(12, size, true);
    e.setUint32(16, this.at, true);
    return [...this.parts, ...this.central, end];
  }
}

/** Some files as one zip, in memory (small exports, tests). */
export function zipStore(files: { name: string; data: Uint8Array; at?: number }[]): Uint8Array {
  const w = new ZipWriter();
  for (const f of files) w.add(f.name, f.data, f.at);
  const parts = w.finish();
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
