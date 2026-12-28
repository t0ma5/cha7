// The painter: a grid of cells, and the few escape sequences that put it on
// the terminal. The only code of the chat screen that writes to the terminal.
//
// Nothing gets past it unchecked. A cell holds one letter; whatever is put
// into a cell loses every control character and direction mark on the way in
// (`safeCell`), so no text, however it got here, can send the terminal a
// command. The sequences written are the ones built in this file, from
// numbers only.
//
// Every line is positioned absolutely, and so is every block of text put on
// it and the cell after every letter whose width terminals don't agree on.
// A terminal that draws an emoji narrower or wider than expected gets that one
// cell wrong, never the columns next to it or another line.
//
// Only lines that changed are written, all in one write, inside "synchronized
// output" marks where the terminal knows them: no flicker.

import { BAD, BOLD, CYAN, DIM, GREEN, ITALIC, RED, REV, STRIKE, UNDER, graphemes, hasRtl, sureWidth, widthOf } from './text.ts';

/** A piece of text at a column of a row. `w`: the columns it may take (cut there). `fill`: the rest of `w` gets the style too. */
export interface Seg {
  x: number;
  text: string;
  s?: number;
  w?: number;
  fill?: boolean;
}

/** A whole screen as the view describes it: for every row its pieces, and where the cursor stands (null: hidden). */
export interface Frame {
  rows: Seg[][];
  cursor: { x: number; y: number } | null;
}

const isBidiCp = (cp: number): boolean =>
  cp === 0x061c || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);

/**
 * One letter, as it may stand in a cell: without control characters (C0, DEL,
 * C1), direction marks and line separators. Nothing left: U+FFFD.
 */
export function safeCell(g: string): string {
  let ok = true;
  for (let i = 0; i < g.length; i++) {
    const c = g.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || isBidiCp(c) || (c >= 0xd800 && c <= 0xdfff)) {
      ok = false;
      break;
    }
  }
  if (ok) return g;
  let out = '';
  for (const ch of g) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029 || isBidiCp(cp) || (cp >= 0xd800 && cp <= 0xdfff)) continue;
    out += ch;
  }
  return out === '' ? BAD : out;
}

/** Cell marks: the cursor is positioned before this cell; a run of right-to-left text starts / ends here. */
const ANCHOR = 1;
const ISO_OPEN = 2;
const ISO_CLOSE = 4;

/** The grid. A wide letter takes two cells: the letter, then '' for its second half. */
export class Screen {
  readonly cols: number;
  readonly rows: number;
  private g: string[][];
  private s: number[][];
  private a: number[][];

  constructor(cols: number, rows: number) {
    this.cols = Math.max(1, cols);
    this.rows = Math.max(1, rows);
    this.g = Array.from({ length: this.rows }, () => new Array<string>(this.cols).fill(' '));
    this.s = Array.from({ length: this.rows }, () => new Array<number>(this.cols).fill(0));
    this.a = Array.from({ length: this.rows }, () => new Array<number>(this.cols).fill(0));
  }

  /** Makes one cell free: half a wide letter never stays behind. */
  private free(y: number, x: number): void {
    const g = this.g[y];
    if (g[x] === '' && x > 0) {
      g[x - 1] = ' ';
      this.a[y][x - 1] = 0;
    } else if (x + 1 < this.cols && g[x + 1] === '') g[x + 1] = ' ';
    g[x] = ' ';
    this.a[y][x] = 0;
  }

  /**
   * Writes a text at a row and column, in at most `max` columns. What doesn't
   * fit is left out (a wide letter never half). Returns the columns used.
   */
  put(y: number, x: number, text: string, style = 0, max = this.cols - x, fill = false): number {
    if (y < 0 || y >= this.rows || x < 0 || x >= this.cols) return 0;
    const room = Math.min(max, this.cols - x);
    if (room <= 0) return 0;
    let at = x;
    let lastCell = -1;
    const rtl = hasRtl(text);
    for (const raw of graphemes(text)) {
      const g = safeCell(raw);
      const w = g === BAD ? 1 : widthOf(g);
      if (w === 0) {
        // Nothing of its own to draw (a mark, a joiner left alone): it stays with the letter before it.
        if (lastCell >= 0) this.g[y][lastCell] += g;
        continue;
      }
      if (at + w > x + room) break;
      for (let k = 0; k < w; k++) this.free(y, at + k);
      this.g[y][at] = g;
      this.s[y][at] = style;
      this.a[y][at] = at === x ? ANCHOR : 0;
      if (w === 2) {
        this.g[y][at + 1] = '';
        this.s[y][at + 1] = style;
        this.a[y][at + 1] = 0;
      }
      lastCell = at;
      at += w;
    }
    if (rtl && lastCell >= 0) {
      this.a[y][x] |= ISO_OPEN;
      this.a[y][lastCell] |= ISO_CLOSE;
    }
    if (fill) {
      for (; at < x + room; at++) {
        this.free(y, at);
        this.s[y][at] = style;
      }
    }
    return at - x;
  }

  /** A row as plain text (for tests and screen dumps). */
  text(y: number): string {
    return this.g[y].join('').replace(/\s+$/, '');
  }

  /** The escape sequences and text that draw row `y` (0-based) from scratch. */
  line(y: number, color: boolean): string {
    const g = this.g[y];
    const s = this.s[y];
    const a = this.a[y];
    let end = this.cols;
    while (end > 0 && g[end - 1] === ' ' && s[end - 1] === 0) end--;
    let out = `\x1b[${y + 1};1H\x1b[0m`;
    let style = 0;
    /** Is the terminal's cursor surely where the next cell starts? */
    let placed = true;
    for (let x = 0; x < end; x++) {
      const ch = g[x];
      if (ch === '') continue;
      if (s[x] !== style) {
        style = s[x];
        out += sgr(style, color);
      }
      const w = x + 1 < this.cols && g[x + 1] === '' ? 2 : 1;
      const sure = sureWidth(ch);
      const here = `\x1b[${y + 1};${x + 1}H`;
      if (!placed || a[x] & ANCHOR || !sure) out += here;
      // Right-to-left text is isolated, so a terminal that reorders it leaves its neighbours alone.
      // Some terminals (the Windows console) draw the isolate marks as a cell of their own: the
      // opening one is therefore written where the first letter goes and then written over.
      if (a[x] & ISO_OPEN) out += '\u2068' + here;
      if (!sure) {
        // A letter the terminal may draw wider or narrower than its cells: the cells are emptied first, so nothing old shows through.
        out += (w === 2 ? '  ' : ' ') + here;
      }
      out += ch;
      // The closing one would land on the cell after the last letter: that cell is written right after it
      // (or cleared, past the end of the row). In the last column there is no such cell, and a mark drawn
      // there would wrap to the next row: none is written (the isolate ends with the row anyway).
      const closes = !!(a[x] & ISO_CLOSE) && x + w < this.cols;
      if (closes) out += `\x1b[${y + 1};${x + w + 1}H\u2069`;
      placed = sure && !closes && !(a[x] & ISO_OPEN);
    }
    if (style !== 0) out += '\x1b[0m';
    if (end < this.cols) out += `\x1b[${y + 1};${end + 1}H\x1b[K`;
    return out;
  }
}

/** The SGR sequence of a style: always from a reset, so no attribute leaks into the next cell. */
function sgr(style: number, color: boolean): string {
  let out = '\x1b[0';
  if (style & BOLD) out += ';1';
  if (style & DIM) out += ';2';
  if (style & ITALIC) out += ';3';
  if (style & UNDER) out += ';4';
  if (style & REV) out += ';7';
  if (style & STRIKE) out += ';9';
  if (color) {
    if (style & RED) out += ';31';
    else if (style & GREEN) out += ';32';
    else if (style & CYAN) out += ';36';
  }
  return out + 'm';
}

/** The view's frame, put into a grid. */
export function draw(frame: Frame, cols: number, rows: number): Screen {
  const sc = new Screen(cols, rows);
  for (let y = 0; y < Math.min(rows, frame.rows.length); y++) {
    for (const seg of frame.rows[y] ?? []) sc.put(y, seg.x, seg.text, seg.s ?? 0, seg.w ?? cols - seg.x, seg.fill === true);
  }
  return sc;
}

/**
 * On: the alternate screen (the shell's own screen and scrollback stay as they
 * were), bracketed paste, focus reports. No mouse mode: selecting and copying
 * with the mouse stays the terminal's.
 */
export const ENTER = '\x1b[?1049h\x1b[?25l\x1b[0m\x1b[2J\x1b[H\x1b[?2004h\x1b[?1004h';
/** Everything back, in reverse: the alternate screen is emptied before it is left, so nothing of a chat stays anywhere. */
export const LEAVE = '\x1b[?2026l\x1b[0m\x1b[?1004l\x1b[?2004l\x1b[2J\x1b[H\x1b[?1049l\x1b[?25h';

export class Painter {
  private prev: string[] | null = null;
  private prevCursor = '';
  private size = '';
  private readonly write: (s: string) => void;
  private readonly color: boolean;
  private on = false;

  constructor(write: (s: string) => void, color: boolean) {
    this.write = write;
    this.color = color;
  }

  get active(): boolean {
    return this.on;
  }

  enter(): void {
    if (this.on) return;
    this.on = true;
    this.prev = null;
    this.write(ENTER);
  }

  /** Gives the terminal back. Safe to call twice, and when `enter` never ran. */
  leave(): void {
    if (!this.on) return;
    this.on = false;
    this.prev = null;
    this.write(LEAVE);
  }

  /** The terminal's own short sound (/sound on). Nothing is shown, and nothing says what it is for. */
  bell(): void {
    if (this.on) this.write('\x07');
  }

  /** Everything is drawn again with the next frame (after a resize, or when the terminal may have lost its content). */
  reset(): void {
    this.prev = null;
  }

  paint(frame: Frame, cols: number, rows: number): void {
    if (!this.on) return;
    const sc = draw(frame, cols, rows);
    const size = `${cols}x${rows}`;
    const full = this.prev === null || this.size !== size;
    const lines: string[] = [];
    let out = '';
    for (let y = 0; y < sc.rows; y++) {
      const l = sc.line(y, this.color);
      lines.push(l);
      if (full || this.prev?.[y] !== l) out += l;
    }
    const c = frame.cursor;
    const cursor = c && c.y >= 0 && c.y < sc.rows && c.x >= 0 && c.x < sc.cols ? `\x1b[${c.y + 1};${c.x + 1}H\x1b[?25h` : '';
    if (!out && cursor === this.prevCursor && !full) return;
    this.prev = lines;
    this.size = size;
    this.prevCursor = cursor;
    this.write(`\x1b[?2026h\x1b[?25l${full ? '\x1b[0m\x1b[2J' : ''}${out}${cursor}\x1b[?2026l`);
  }
}
