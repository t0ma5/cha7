// A small terminal for the tests: it takes what a program writes and keeps
// the screen that results, the way a real terminal would. It knows the main
// screen and the alternate one, the cursor, the few modes the chat screen
// uses, and records every escape sequence and control character it was sent,
// so a test can say "nothing but these ever arrived".
//
// `widthOf` can be swapped for one that disagrees with the program about how
// wide a letter is: the columns next to that letter must still come out right.

import { widthOf as realWidth } from '../src/tui/text.ts';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export interface Cell {
  /** The letter ('' for the second half of a wide one). */
  g: string;
  /** The SGR parameters it was written with. */
  s: string;
}

export class VTerm {
  cols: number;
  rows: number;
  private main: Cell[][];
  private alt: Cell[][];
  /** The alternate screen is on. */
  altOn = false;
  cx = 0;
  cy = 0;
  cursorShown = true;
  paste = false;
  focus = false;
  sync = false;
  private sgr = '0';
  /** Every escape sequence received, whole. */
  seqs: string[] = [];
  /** Control characters received outside a sequence (there should be none). */
  controls: number[] = [];
  /** Lines pushed off the top of the main screen. */
  scrollback: string[] = [];
  /** Text that ran past the right edge. */
  overflow = 0;
  private pending = '';
  private readonly width: (g: string) => number;

  /** Direction isolates (U+2066 to U+2069) are drawn as a cell of their own, as the Windows console does. */
  private readonly isoCells: boolean;

  constructor(cols: number, rows: number, width: (g: string) => number = realWidth, isoCells = false) {
    this.isoCells = isoCells;
    this.cols = cols;
    this.rows = rows;
    this.width = width;
    this.main = this.blank();
    this.alt = this.blank();
  }

  private blank(): Cell[][] {
    return Array.from({ length: this.rows }, () => Array.from({ length: this.cols }, () => ({ g: ' ', s: '0' })));
  }

  private get scr(): Cell[][] {
    return this.altOn ? this.alt : this.main;
  }

  resize(cols: number, rows: number): void {
    const fit = (old: Cell[][]): Cell[][] =>
      Array.from({ length: rows }, (_, y) => Array.from({ length: cols }, (_, x) => old[y]?.[x] ?? { g: ' ', s: '0' }));
    this.main = fit(this.main);
    this.alt = fit(this.alt);
    this.cols = cols;
    this.rows = rows;
    this.cx = Math.min(this.cx, cols - 1);
    this.cy = Math.min(this.cy, rows - 1);
  }

  write(data: string): void {
    let s = this.pending + data;
    this.pending = '';
    let i = 0;
    let text = '';
    const flush = () => {
      if (text) this.print(text);
      text = '';
    };
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if (c === 0x1b) {
        flush();
        if (i + 1 >= s.length) {
          this.pending = s.slice(i);
          return;
        }
        if (s[i + 1] !== '[') {
          this.seqs.push(s.slice(i, i + 2));
          i += 2;
          continue;
        }
        let j = i + 2;
        while (j < s.length && !(s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e)) j++;
        if (j >= s.length) {
          this.pending = s.slice(i);
          return;
        }
        const seq = s.slice(i, j + 1);
        this.seqs.push(seq);
        this.csi(s.slice(i + 2, j), s[j]);
        i = j + 1;
        continue;
      }
      if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) {
        flush();
        this.controls.push(c);
        if (c === 0x0a) this.lineFeed();
        else if (c === 0x0d) this.cx = 0;
        i++;
        continue;
      }
      text += s[i];
      i++;
    }
    flush();
  }

  private lineFeed(): void {
    if (this.cy < this.rows - 1) {
      this.cy++;
      return;
    }
    const scr = this.scr;
    const gone = scr.shift();
    if (gone && !this.altOn) this.scrollback.push(gone.map((c) => c.g).join('').replace(/\s+$/, ''));
    scr.push(Array.from({ length: this.cols }, () => ({ g: ' ', s: '0' })));
  }

  private csi(params: string, fin: string): void {
    if (params.startsWith('?')) {
      const on = fin === 'h';
      if (fin !== 'h' && fin !== 'l') return;
      for (const p of params.slice(1).split(';')) {
        if (p === '1049') {
          if (on && !this.altOn) this.alt = this.blank();
          this.altOn = on;
        } else if (p === '25') this.cursorShown = on;
        else if (p === '2004') this.paste = on;
        else if (p === '1004') this.focus = on;
        else if (p === '2026') this.sync = on;
      }
      return;
    }
    const p = params === '' ? [] : params.split(';').map(Number);
    if (fin === 'H') {
      this.cy = Math.max(0, Math.min(this.rows - 1, (p[0] || 1) - 1));
      this.cx = Math.max(0, Math.min(this.cols - 1, (p[1] || 1) - 1));
    } else if (fin === 'K') {
      for (let x = this.cx; x < this.cols; x++) this.scr[this.cy][x] = { g: ' ', s: '0' };
      this.heal(this.cy);
    } else if (fin === 'J') {
      if (p[0] === 2) {
        if (this.altOn) this.alt = this.blank();
        else this.main = this.blank();
      }
    } else if (fin === 'm') this.sgr = params || '0';
  }

  /** Half a wide letter is no letter: the other half becomes a blank. */
  private heal(y: number): void {
    const row = this.scr[y];
    for (let x = 0; x < this.cols; x++) {
      if (row[x].g === '' && (x === 0 || this.width(row[x - 1].g) !== 2 || row[x - 1].g === '')) row[x] = { g: ' ', s: '0' };
    }
  }

  private print(text: string): void {
    for (const { segment } of segmenter.segment(text)) {
      // Direction isolates take no room (or, as in the Windows console, a cell each).
      const iso = this.isoCells && /^[\u2066-\u2069]$/.test(segment);
      const g = iso ? segment : segment.replace(/[\u2066-\u2069]/g, '');
      if (g === '') continue;
      const w = iso ? 1 : this.width(g);
      const row = this.scr[this.cy];
      if (w === 0) {
        if (this.cx > 0 && row[this.cx - 1].g !== '') row[this.cx - 1].g += g;
        continue;
      }
      if (this.cx + w > this.cols) {
        this.overflow++;
        continue;
      }
      // Writing over half of a wide letter blanks its other half.
      if (row[this.cx].g === '' && this.cx > 0) row[this.cx - 1] = { g: ' ', s: '0' };
      const endX = this.cx + w - 1;
      if (endX + 1 < this.cols && row[endX + 1].g === '') row[endX + 1] = { g: ' ', s: '0' };
      if (w === 1 && this.cx + 1 < this.cols && row[this.cx].g !== '' && row[this.cx + 1].g === '') row[this.cx + 1] = { g: ' ', s: '0' };
      row[this.cx] = { g, s: this.sgr };
      if (w === 2) row[this.cx + 1] = { g: '', s: this.sgr };
      this.cx = Math.min(this.cols - 1, this.cx + w);
      if (this.cx === this.cols - 1 && endX === this.cols - 1) this.cx = this.cols - 1;
    }
  }

  /** A row of the screen that is showing, as text. */
  text(y: number): string {
    return this.scr[y].map((c) => c.g).join('').replace(/\s+$/, '');
  }

  /** The screen that is showing, rows joined by line breaks. */
  dump(): string {
    return Array.from({ length: this.rows }, (_, y) => this.text(y)).join('\n');
  }

  /** The main screen (what the shell had, and has again after the program). */
  mainText(): string {
    return this.main.map((r) => r.map((c) => c.g).join('').replace(/\s+$/, '')).join('\n');
  }

  /** The showing screen with every cell's style: two terminals that show the same thing give the same string. */
  state(): string {
    return this.scr.map((r) => r.map((c) => (c.g === ' ' && c.s === '0' ? ' ' : `${c.g}\u0001${c.s}`)).join('\u0002')).join('\n') + `\n${this.cursorShown ? `${this.cx},${this.cy}` : 'hidden'}`;
  }
}

/** The only escape sequences the chat screen may ever send. */
export const ALLOWED: readonly RegExp[] = [
  /^\x1b\[\d+;\d+H$/,
  /^\x1b\[H$/,
  /^\x1b\[K$/,
  /^\x1b\[2J$/,
  /^\x1b\[0(;[123479])*(;3[126])?m$/,
  /^\x1b\[\?(1049|25|2004|1004|2026)[hl]$/,
];

export const notAllowed = (t: VTerm): string[] => t.seqs.filter((s) => !ALLOWED.some((re) => re.test(s)));
