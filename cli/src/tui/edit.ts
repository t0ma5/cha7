// The message box: a text and a caret, and the usual line editing. Pure.
//
// The caret always stands between two letters as a person sees them
// (`graphemes` of text.ts): an emoji, a flag or a letter with its accents is
// stepped over and deleted whole, never split.

import { cellsOf, cellsWidth, graphemes, type Cell } from './text.ts';

export interface Edit {
  text: string;
  /** Index into `text` (UTF-16), always at the edge of a letter. */
  caret: number;
}

export const EMPTY: Edit = { text: '', caret: 0 };

export const editOf = (text: string): Edit => ({ text, caret: text.length });

/** The edges a caret may stand at: 0, after each letter, the end. */
function edges(text: string): number[] {
  const out = [0];
  let at = 0;
  for (const g of graphemes(text)) out.push((at += g.length));
  return out;
}

/** The nearest edge at or before `i` (a caret that somehow got inside a letter moves to its start). */
function snap(text: string, i: number): number {
  let best = 0;
  for (const e of edges(text)) {
    if (e > i) break;
    best = e;
  }
  return best;
}

const prevEdge = (text: string, i: number): number => {
  let best = 0;
  for (const e of edges(text)) {
    if (e >= i) break;
    best = e;
  }
  return best;
};

const nextEdge = (text: string, i: number): number => {
  for (const e of edges(text)) if (e > i) return e;
  return text.length;
};

const isSpace = (g: string): boolean => /^\s+$/.test(g);

/** Where the word before `i` starts: back over spaces, then over the word. */
function wordStart(text: string, i: number): number {
  const gs = graphemes(text.slice(0, i));
  let k = gs.length;
  while (k > 0 && isSpace(gs[k - 1])) k--;
  while (k > 0 && !isSpace(gs[k - 1])) k--;
  return gs.slice(0, k).join('').length;
}

/** Where the word after `i` ends: over spaces, then over the word. */
function wordEnd(text: string, i: number): number {
  const gs = graphemes(text.slice(i));
  let k = 0;
  while (k < gs.length && isSpace(gs[k])) k++;
  while (k < gs.length && !isSpace(gs[k])) k++;
  return i + gs.slice(0, k).join('').length;
}

const lineStart = (text: string, i: number): number => text.lastIndexOf('\n', i - 1) + 1;
const lineEnd = (text: string, i: number): number => {
  const n = text.indexOf('\n', i);
  return n < 0 ? text.length : n;
};

export function insert(e: Edit, s: string): Edit {
  if (!s) return e;
  const at = snap(e.text, e.caret);
  return { text: e.text.slice(0, at) + s + e.text.slice(at), caret: at + s.length };
}

const cut = (e: Edit, from: number, to: number): Edit => (from === to ? e : { text: e.text.slice(0, from) + e.text.slice(to), caret: from });

export const left = (e: Edit): Edit => ({ ...e, caret: prevEdge(e.text, e.caret) });
export const right = (e: Edit): Edit => ({ ...e, caret: nextEdge(e.text, e.caret) });
export const wordLeft = (e: Edit): Edit => ({ ...e, caret: wordStart(e.text, e.caret) });
export const wordRight = (e: Edit): Edit => ({ ...e, caret: wordEnd(e.text, e.caret) });
export const home = (e: Edit): Edit => ({ ...e, caret: lineStart(e.text, e.caret) });
export const end = (e: Edit): Edit => ({ ...e, caret: lineEnd(e.text, e.caret) });
export const backspace = (e: Edit): Edit => cut(e, prevEdge(e.text, snap(e.text, e.caret)), snap(e.text, e.caret));
export const del = (e: Edit): Edit => cut(e, snap(e.text, e.caret), nextEdge(e.text, e.caret));
export const delWordLeft = (e: Edit): Edit => cut(e, wordStart(e.text, snap(e.text, e.caret)), snap(e.text, e.caret));
export const delWordRight = (e: Edit): Edit => cut(e, snap(e.text, e.caret), wordEnd(e.text, e.caret));
export const killToStart = (e: Edit): Edit => cut(e, lineStart(e.text, e.caret), snap(e.text, e.caret));
export const killToEnd = (e: Edit): Edit => cut(e, snap(e.text, e.caret), lineEnd(e.text, e.caret));

// ---------- The box as it is drawn ----------

/** One drawn row of the box: its cells, and where in the text it starts and ends. */
export interface BoxRow {
  cells: Cell[];
  from: number;
  to: number;
}

/**
 * The text as rows of at most `width` columns, each knowing its place in the
 * text. A row ends at a line break, or where the next word didn't fit.
 */
export function boxRows(text: string, width: number): BoxRow[] {
  const max = Math.max(2, width);
  const rows: BoxRow[] = [];
  let base = 0;
  for (const para of text.split('\n')) {
    let cells: Cell[] = [];
    let from = base;
    let at = base;
    let w = 0;
    /** How many cells, and how much text, up to the last space (-1: no space in this row yet). */
    let brk = -1;
    let brkAt = -1;
    const flush = (n: number, to: number) => {
      rows.push({ cells: cells.slice(0, n), from, to });
      cells = cells.slice(n);
      from = to;
      w = cellsWidth(cells);
      brk = -1;
    };
    for (const c of cellsOf(para)) {
      // (Spaces may hang past the edge: they are not drawn there, and the row breaks after them.)
      if (w + c.w > max && c.g !== ' ' && cells.length) {
        if (brk > 0) flush(brk, brkAt);
        else flush(cells.length, at);
      }
      cells.push(c);
      at += c.g.length;
      w += c.w;
      if (c.g === ' ') {
        brk = cells.length;
        brkAt = at;
      }
    }
    rows.push({ cells, from, to: at });
    base += para.length + 1;
  }
  return rows;
}

/** Row and column of the caret in the drawn box. */
export function caretAt(rows: readonly BoxRow[], caret: number): { row: number; col: number } {
  let row = 0;
  for (let i = 0; i < rows.length; i++) if (rows[i].from <= caret) row = i;
  const r = rows[row];
  let col = 0;
  let at = r.from;
  for (const c of r.cells) {
    if (at >= caret) break;
    col += c.w;
    at += c.g.length;
  }
  return { row, col };
}

/**
 * The caret one drawn row up (-1) or down (1), near the same column. Null
 * when there is no such row (the caller then leaves the box that way).
 */
export function moveRow(e: Edit, dir: -1 | 1, width: number): Edit | null {
  const rows = boxRows(e.text, width);
  const here = caretAt(rows, e.caret);
  const r = rows[here.row + dir];
  if (!r) return null;
  let at = r.from;
  let col = 0;
  for (const c of r.cells) {
    if (col + c.w > here.col) break;
    col += c.w;
    at += c.g.length;
  }
  return { ...e, caret: at };
}
