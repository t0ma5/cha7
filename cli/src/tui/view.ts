// The chat screen as a function: what is to be shown goes in (a plain model,
// built from the app's state by screen.svelte.ts), rows of text with their
// columns and styles come out (a Frame for the painter). Pure: no terminal,
// no app, no clock.
//
// Wide terminals (WIDE_COLS and more) show the chat list on the left and the
// open chat on the right; narrower ones show one of the two. Under
// MIN_COLS x MIN_ROWS there is only a line that says so.
//
// Every text in the model was cleaned (text.ts `clean`) by whoever built it;
// the painter checks each cell again.

import type { Block, Span } from '../../../web/src/lib/markdown.ts';
import { boxRows, caretAt, type Edit } from './edit.ts';
import type { Frame, Seg } from './paint.ts';
import { BOLD, CYAN, DIM, GREEN, ITALIC, RED, REV, STRIKE, UNDER, cellsOf, cellsText, cellsWidth, clean, fit, textWidth, wrapCells, type Cell } from './text.ts';

export const WIDE_COLS = 80;
export const MIN_COLS = 30;
export const MIN_ROWS = 9;
/** The message box grows to this many rows; a longer text scrolls inside it. */
export const BOX_MAX = 5;
/** Where a message's text starts in the chat pane: a mark, the time, a gap. */
const TEXT_X = 9;

// ---------- The model ----------

export interface ListItem {
  kind: 'head' | 'chat' | 'request' | 'archived' | 'empty';
  /** The chat's key; for the other kinds a fixed word. */
  key: string;
  name: string;
  /** Second line: the newest message, or what is asked. */
  preview: string;
  time: string;
  /** Right end of the second line: "pin", "mute", "(2)" … */
  marks: string;
  /** Something is unread: the name is bold. */
  fresh?: boolean;
  /** The chat that is open. */
  open?: boolean;
}

export interface Notice {
  text: string;
  /** Style bits (text.ts). */
  s: number;
}

export type LogItem =
  | { kind: 'day'; key: string; text: string }
  | { kind: 'unread'; key: string }
  | { kind: 'sys'; key: string; text: string }
  | { kind: 'note'; key: string; text: string }
  | {
      kind: 'msg';
      key: string;
      own: boolean;
      /** The sender's line above the first message of a run (null inside a run). */
      head: string | null;
      time: string;
      /** The quoted message of a reply. */
      quote?: string;
      /** Lines above the text: "Forwarded", "Reminder". */
      labels: string[];
      /** The formatted text (the app's own parser made it; drawn here). */
      blocks: Block[];
      /** Lines for what is no text: a photo, a file, a contact, a place, view once, deleted. */
      extra: string[];
      reacts: string;
      /** Small words after the text: "edited", "delivered", "NOT SENT". */
      tail: string;
      /** The tail says that something went wrong. */
      bad?: boolean;
    };

export interface ChatModel {
  notices: Notice[];
  items: LogItem[];
  /** The message the keyboard is on (focus 'log'), by key. */
  sel: string | null;
  /** The first row shown: `off` rows into the item `key`. Null: the newest message stays at the bottom. */
  anchor: { key: string; off: number } | null;
  /** Messages from this key on arrived while the reader was further up. */
  freshFrom: string | null;
  /** Why no message can be sent here ('' when one can); commands still work. */
  closed: string;
}

export interface Model {
  /** "online", "connecting…" … */
  status: string;
  /** The open chat's name and what stands with it (members, timer, verified). */
  title: string;
  sub: string;
  unread: number;
  focus: 'list' | 'box' | 'log';
  list: { items: ListItem[]; sel: number; top: number; filter: string };
  chat: ChatModel | null;
  box: Edit;
  /** Above the box: "Reply to Ann: …", "Editing your message". */
  boxHead: string;
  /** Lines under the top bar: what is wrong with the connection, an error. */
  alerts: Notice[];
  /** The bottom line: what the keys do here. */
  hint: string;
  /** In place of the hint for a moment: what just happened. */
  flash: Notice | null;
  /** In place of both: a question that waits for a key. */
  ask: string;
  /** A page over everything (help, members, a list to pick from, a line to type in, one message to read). */
  overlay: Page | null;
}

export interface Page {
  title: string;
  lines: string[];
  top: number;
  sel?: number;
  /** A line to type in, under the title. */
  input?: { label: string; edit: Edit };
  /** Formatted text in place of `lines` (they stand under it, dim). `box`: the task the keyboard is on (-1: none); `follow`: bring it into view. */
  text?: { blocks: Block[]; box: number; follow: boolean };
}

/** What the layout worked out, for the keys that scroll and select. */
export interface Info {
  small: boolean;
  wide: boolean;
  /** Rows of the chat list on screen, and its first row after keeping the selection in view. */
  listH: number;
  listTop: number;
  /** For each row of the whole chat (not only what is on screen): the key of its item. */
  logKeys: string[];
  logH: number;
  logTop: number;
  /** Columns of the message box (rows of text are broken at it). */
  boxW: number;
  overlayH: number;
  overlayRows: number;
  /** The page's first row after keeping the chosen task in view, and how many tasks its text has. */
  overlayTop: number;
  overlayBoxes: number;
}

// ---------- Formatted text ----------

function spanCells(spans: readonly Span[], base: number): Cell[] {
  const out: Cell[] = [];
  let lastSpoiler = -1;
  for (const sp of spans) {
    if (sp.sp !== undefined) {
      // A spoiler stays hidden here (nothing can be tapped): one mask for the whole of it.
      if (sp.sp !== lastSpoiler) out.push(...cellsOf('\u2592\u2592\u2592', base | DIM));
      lastSpoiler = sp.sp;
      continue;
    }
    lastSpoiler = -1;
    let s = base;
    if (sp.b) s |= BOLD;
    if (sp.i) s |= ITALIC;
    if (sp.s) s |= STRIKE;
    if (sp.href !== undefined) s |= UNDER;
    const text = clean(sp.text, true);
    out.push(...cellsOf(sp.code ? '`' + text + '`' : text, s));
    // A link with a text of its own: the whole address stands behind it, so it can't pose as another one.
    if (sp.href !== undefined && sp.host !== undefined) out.push(...cellsOf(' <' + clean(sp.href) + '>', base | UNDER));
  }
  return out;
}

function prefixed(lines: Cell[][], first: Cell[], rest: Cell[]): Cell[][] {
  return lines.map((l, i) => [...(i === 0 ? first : rest), ...l]);
}

/** Formatted text as rows of cells, at most `width` columns wide. */
export function richLines(blocks: readonly Block[], width: number, base = 0, boxes = { n: 0 }): Cell[][] {
  const w = Math.max(4, width);
  const out: Cell[][] = [];
  for (const b of blocks) {
    switch (b.kind) {
      case 'p':
        out.push(...wrapCells(spanCells(b.spans, base), w));
        break;
      case 'h':
        out.push(...wrapCells(spanCells(b.spans, base | BOLD), w));
        break;
      case 'pre':
        for (const line of clean(b.text, true).split('\n')) out.push(...prefixed(wrapCells(cellsOf(line, base), w - 2), cellsOf('  '), cellsOf('  ')));
        break;
      case 'hr':
        out.push(cellsOf('\u2500'.repeat(Math.min(w, 12)), base | DIM));
        break;
      case 'quote':
        out.push(...prefixed(richLines(b.blocks, w - 2, base, boxes), cellsOf('\u2502 ', DIM), cellsOf('\u2502 ', DIM)));
        break;
      case 'list':
        for (const it of b.items) {
          const mark = it.box ? (it.box === 'done' ? '[x] ' : '[ ] ') : b.ordered ? `${it.num ?? 1}. ` : '\u2022 ';
          const cells = cellsOf(mark, base);
          // (Boxes are counted in reading order, a task before the ones under it: the app's own order, lib/markdown.ts `boxesOf`.)
          if (it.box) cells[0] = { ...cells[0], box: boxes.n++ };
          const inner = richLines(it.blocks, w - textWidth(mark), base, boxes);
          out.push(...prefixed(inner.length ? inner : [[]], cells, cellsOf(' '.repeat(textWidth(mark)))));
        }
        break;
      case 'table': {
        const row = (cells: Span[][], s: number): Cell[] => {
          const r: Cell[] = [];
          cells.forEach((c, i) => {
            if (i) r.push(...cellsOf(' \u2502 ', DIM));
            r.push(...spanCells(c, s).filter((x) => x.g !== '\n'));
          });
          return r;
        };
        out.push(...wrapCells(row(b.head, base | BOLD), w));
        for (const r of b.rows) out.push(...wrapCells(row(r, base), w));
        break;
      }
    }
  }
  return out;
}

/** Rows of cells as segments that start at column `x` (one per run of a style). */
function cellSegs(cells: readonly Cell[], x: number, max: number): Seg[] {
  const out: Seg[] = [];
  let at = x;
  let run = '';
  let runX = x;
  let style = -1;
  for (const c of cells) {
    if (at - x + c.w > max) break;
    if (c.s !== style) {
      if (run) out.push({ x: runX, text: run, s: style });
      run = '';
      runX = at;
      style = c.s;
    }
    run += c.g;
    at += c.w;
  }
  if (run) out.push({ x: runX, text: run, s: style });
  return out;
}

// ---------- The chat's rows ----------

interface Line {
  segs: Seg[];
  key: string;
}

const richCache = new WeakMap<object, Map<number, Cell[][]>>();
function richOf(blocks: Block[], width: number): Cell[][] {
  let m = richCache.get(blocks);
  if (!m) richCache.set(blocks, (m = new Map()));
  let l = m.get(width);
  if (!l) {
    if (m.size > 4) m.clear();
    m.set(width, (l = richLines(blocks, width)));
  }
  return l;
}

const boxCache = new WeakMap<Cell[][], number[]>();
/** The row each task's box stands on. */
function boxRowsOf(rich: Cell[][]): number[] {
  let l = boxCache.get(rich);
  if (!l) {
    l = [];
    for (let y = 0; y < rich.length; y++) for (const c of rich[y]) if (c.box !== undefined) l[c.box] = y;
    boxCache.set(rich, l);
  }
  return l;
}

const centre = (text: string, w: number): number => Math.max(0, Math.floor((w - textWidth(text)) / 2));

/** Every row of the chat, top to bottom, for a pane `w` columns wide. */
export function logLines(items: readonly LogItem[], w: number, sel: string | null): Line[] {
  const out: Line[] = [];
  for (const it of items) {
    // An item's rows depend on the item, the width, whether it is chosen and whether it is the first: kept until one of them changes.
    // (The screen hands the same item in again while its message has not changed: a key press then costs no line breaking.)
    const picked = it.kind === 'msg' && it.key === sel;
    const first = out.length === 0;
    const had = lineCache.get(it);
    if (had && had.w === w && had.picked === picked && had.first === first) {
      for (const l of had.lines) out.push(l);
      continue;
    }
    const lines = itemLines(it, w, picked, first);
    lineCache.set(it, { w, picked, first, lines });
    for (const l of lines) out.push(l);
  }
  return out;
}

const lineCache = new WeakMap<LogItem, { w: number; picked: boolean; first: boolean; lines: Line[] }>();

/** The rows of one item of the chat. `first`: nothing stands above it (no empty row before it). */
function itemLines(it: LogItem, w: number, picked: boolean, first: boolean): Line[] {
  const out: Line[] = [];
  const tw = Math.max(8, w - TEXT_X - 1);
  {
    if (it.kind === 'day' || it.kind === 'unread') {
      const label = it.kind === 'day' ? it.text : 'Unread messages';
      const t = `\u2500\u2500 ${fit(label, Math.max(4, w - 8))} \u2500\u2500`;
      if (!first) out.push({ segs: [], key: it.key });
      out.push({ segs: [{ x: centre(t, w), text: t, s: it.kind === 'day' ? DIM : BOLD }], key: it.key });
      return out;
    }
    if (it.kind === 'sys' || it.kind === 'note') {
      for (const l of wrapCells(cellsOf(it.text, DIM), Math.max(8, w - 4))) {
        const t = cellsText(l);
        out.push({ segs: [{ x: it.kind === 'sys' ? centre(t, w) : TEXT_X, text: t, s: DIM }], key: it.key });
      }
      return out;
    }
    const mark = (): Seg[] => (picked ? [{ x: 0, text: '>', s: BOLD }] : []);
    if (it.head !== null) {
      if (!first) out.push({ segs: [], key: it.key });
      out.push({ segs: [...mark(), { x: 1, text: fit(it.head, w - 2), s: BOLD | (it.own ? CYAN : 0) }], key: it.key });
    }
    const rows: Seg[][] = [];
    let lastW = -1;
    if (it.quote) rows.push([{ x: TEXT_X, text: '\u2502 ' + fit(it.quote, tw - 2), s: DIM }]);
    for (const l of it.labels) rows.push([{ x: TEXT_X, text: fit(l, tw), s: DIM | ITALIC }]);
    for (const l of it.extra) for (const part of wrapCells(cellsOf(l), tw)) rows.push(cellSegs(part, TEXT_X, tw));
    for (const l of richOf(it.blocks, tw)) {
      rows.push(cellSegs(l, TEXT_X, tw));
      lastW = cellsWidth(l);
    }
    if (it.reacts) {
      rows.push([{ x: TEXT_X, text: fit(it.reacts, tw) }]);
      lastW = -1;
    }
    if (!rows.length) rows.push([]);
    if (it.tail) {
      const s = it.bad ? RED | BOLD : DIM;
      const t = fit(it.tail, tw);
      if (lastW >= 0 && lastW + 2 + textWidth(t) <= tw) rows[rows.length - 1].push({ x: TEXT_X + lastW + 2, text: t, s });
      else rows.push([{ x: TEXT_X, text: t, s }]);
    }
    rows.forEach((segs, i) => {
      out.push({ segs: [...mark(), ...(i === 0 ? [{ x: 2, text: it.time, s: DIM, w: 5 }] : []), ...segs], key: it.key });
    });
  }
  return out;
}

/** The first row to show: where the anchor says, never past the end. */
export function resolveTop(keys: readonly string[], anchor: ChatModel['anchor'], h: number): number {
  const max = Math.max(0, keys.length - h);
  if (!anchor) return max;
  const i = keys.indexOf(anchor.key);
  if (i < 0) return max;
  return Math.min(max, Math.max(0, i + anchor.off));
}

/** The anchor that keeps row `top` first (null when that is the bottom anyway). */
export function anchorAt(keys: readonly string[], top: number, h: number): ChatModel['anchor'] {
  const max = Math.max(0, keys.length - h);
  if (top >= max) return null;
  const t = Math.max(0, top);
  const key = keys[t];
  let first = t;
  while (first > 0 && keys[first - 1] === key) first--;
  return { key, off: t - first };
}

/** The anchor that brings the item `key` fully into view, moving as little as possible. */
export function reveal(keys: readonly string[], top: number, h: number, key: string): ChatModel['anchor'] {
  const a = keys.indexOf(key);
  if (a < 0) return anchorAt(keys, top, h);
  const b = keys.lastIndexOf(key);
  let t = top;
  if (a < t) t = a;
  else if (b >= t + h) t = Math.min(a, b - h + 1);
  return anchorAt(keys, t, h);
}

// ---------- The chat list's rows ----------

/**
 * The chat list's rows. With hundreds of chats only the rows on screen are
 * worked out: `count` rows in all, `first(i)` is item i's first row, `row(n)`
 * the n-th row.
 */
function listLines(items: readonly ListItem[], w: number, sel: number, focused: boolean): { count: number; first(i: number): number; last(i: number): number; row(n: number): { segs: Seg[]; item: number } } {
  const starts: number[] = [];
  const texts = new Map<number, string[]>();
  let count = 0;
  items.forEach((it, i) => {
    starts.push(count);
    if (it.kind === 'head') count += 1;
    else if (it.kind === 'empty') {
      const l = wrapCells(cellsOf(it.name, DIM), w - 3).map(cellsText);
      texts.set(i, l);
      count += l.length;
    } else count += 2;
  });
  const itemAt = (n: number): number => {
    let lo = 0;
    let hi = items.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= n) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const row = (n: number): { segs: Seg[]; item: number } => {
    const i = itemAt(n);
    const it = items[i];
    const k = n - starts[i];
    if (it.kind === 'head') return { segs: [{ x: 1, text: fit(it.name, w - 2), s: DIM | BOLD }], item: i };
    if (it.kind === 'empty') return { segs: [{ x: 2, text: texts.get(i)?.[k] ?? '', s: DIM }], item: i };
    const on = i === sel;
    const hi = on && focused ? REV : 0;
    if (k === 0) {
      const timeW = textWidth(it.time);
      const nameW = Math.max(4, w - 3 - (timeW ? timeW + 1 : 0));
      const top: Seg[] = [];
      if (hi) top.push({ x: 0, text: '', s: hi, w, fill: true });
      top.push({ x: 0, text: on ? '>' : ' ', s: hi | BOLD });
      top.push({ x: 2, text: fit(it.name, nameW), s: hi | (it.fresh ? BOLD : 0) | (it.open ? UNDER : 0), w: nameW });
      if (timeW) top.push({ x: w - 1 - timeW, text: it.time, s: hi | DIM });
      return { segs: top, item: i };
    }
    const marksW = textWidth(it.marks);
    const prevW = Math.max(4, w - 3 - (marksW ? marksW + 1 : 0));
    const low: Seg[] = [{ x: 2, text: fit(it.preview, prevW), s: DIM, w: prevW }];
    if (marksW) low.push({ x: Math.max(2, w - 1 - marksW), text: it.marks, s: it.fresh ? BOLD : DIM });
    return { segs: low, item: i };
  };
  return { count, first: (i) => starts[i] ?? 0, last: (i) => (i + 1 < starts.length ? starts[i + 1] : count) - 1, row };
}

// ---------- The whole screen ----------

const shift = (segs: readonly Seg[], dx: number, max: number): Seg[] =>
  segs.filter((s) => s.x < max).map((s) => ({ ...s, x: s.x + dx, w: Math.min(s.w ?? max - s.x, max - s.x) }));

export function layout(m: Model, cols: number, rows: number): { frame: Frame; info: Info } {
  // (A few rows more than the screen has: a row worked out past the end on a tiny screen is cut off below, not an error.)
  const frame: Frame = { rows: Array.from({ length: Math.max(1, rows) + 16 }, () => []), cursor: null };
  const info: Info = { small: false, wide: cols >= WIDE_COLS, listH: 0, listTop: m.list.top, logKeys: [], logH: 0, logTop: 0, boxW: Math.max(4, cols - 3), overlayH: 0, overlayRows: 0, overlayTop: 0, overlayBoxes: 0 };
  if (cols < MIN_COLS || rows < MIN_ROWS) {
    info.small = true;
    const text = `Too small: cha7 needs ${MIN_COLS} x ${MIN_ROWS}.`;
    wrapCells(cellsOf(text), Math.max(2, cols)).slice(0, rows).forEach((l, i) => frame.rows[i].push({ x: 0, text: cellsText(l) }));
    frame.rows.length = Math.max(1, rows);
    return { frame, info };
  }
  const R = frame.rows;

  // The top bar: connection, the open chat, how much is unread.
  const left = ` cha7 \u00b7 ${m.status}`;
  const right = m.unread ? `${m.unread} unread ` : '';
  R[0].push({ x: 0, text: '', s: REV, w: cols, fill: true });
  R[0].push({ x: 0, text: left, s: REV | BOLD, w: cols });
  if (right) R[0].push({ x: cols - textWidth(right), text: right, s: REV | BOLD });
  const midRoom = cols - textWidth(left) - textWidth(right) - 6;
  if (m.title && midRoom > 6) {
    const t = fit(m.sub ? `${m.title} \u00b7 ${m.sub}` : m.title, midRoom);
    R[0].push({ x: textWidth(left) + 3, text: t, s: REV, w: midRoom });
  }

  // The bottom line: a question, what just happened, or what the keys do.
  // (A question or a line with a file's path in it may need more than one row: up to six, less on a low screen.)
  const said = m.ask ? { text: m.ask, s: BOLD } : m.flash;
  const saidRows = said ? wrapCells(cellsOf(said.text), cols - 2).map(cellsText) : [];
  const saidH = Math.max(1, Math.min(saidRows.length, m.ask ? 6 : 4, Math.max(1, rows - 9)));
  const last = rows - saidH;
  if (said) {
    for (let i = 0; i < saidH; i++) {
      // (What does not fit ends in "…" on the last row.)
      const text = i === saidH - 1 && saidRows.length > saidH ? fit(saidRows.slice(i).join(' '), cols - 2) : (saidRows[i] ?? '');
      R[last + i].push({ x: 1, text, s: said.s });
    }
  } else R[last].push({ x: 1, text: fit(m.hint, cols - 2), s: DIM });

  let y0 = 1;
  // What is wrong, under the top bar (never more than a third of the screen).
  const alertRows: { text: string; s: number }[] = [];
  for (const a of m.alerts) for (const l of wrapCells(cellsOf(a.text), cols - 2)) alertRows.push({ text: cellsText(l), s: a.s });
  for (const a of alertRows.slice(0, Math.max(1, Math.floor(rows / 3)))) R[y0++].push({ x: 1, text: a.text, s: a.s });

  if (m.overlay) {
    const o = m.overlay;
    R[y0].push({ x: 1, text: fit(o.title, cols - 2), s: BOLD });
    let y = y0 + 1;
    if (o.input) {
      const { label, edit } = o.input;
      const lw = textWidth(label);
      info.boxW = Math.max(4, cols - 3 - lw);
      const br = boxRows(edit.text, info.boxW);
      const at = caretAt(br, edit.caret);
      const most = Math.max(1, Math.min(BOX_MAX, last - y - 2));
      const from = Math.max(0, at.row - most + 1);
      br.slice(from, from + most).forEach((r, i) => {
        if (i === 0) R[y].push({ x: 1, text: label, s: BOLD });
        R[y + i].push(...cellSegs(r.cells, 1 + lw, info.boxW));
        if (i === at.row - from && !m.ask) frame.cursor = { x: Math.min(cols - 1, 1 + lw + at.col), y: y + i };
      });
      y += Math.min(most, br.length - from);
    }
    const h = Math.max(1, last - y);
    info.overlayH = h;
    if (o.text) {
      const rich = richOf(o.text.blocks, cols - 4);
      const boxes = boxRowsOf(rich);
      const count = rich.length + o.lines.length;
      let top = Math.max(0, Math.min(o.top, count - h));
      const on = boxes[o.text.box] ?? -1;
      if (o.text.follow && on >= 0) {
        if (on < top) top = on;
        else if (on >= top + h) top = on - h + 1;
      }
      info.overlayRows = count;
      info.overlayTop = top;
      info.overlayBoxes = boxes.length;
      for (let i = 0; i < h && top + i < count; i++) {
        const n = top + i;
        if (n >= rich.length) R[y + i].push({ x: 2, text: fit(o.lines[n - rich.length], cols - 4), s: DIM });
        else {
          if (n === on) R[y + i].push({ x: 0, text: '>', s: BOLD });
          R[y + i].push(...cellSegs(rich[n], 2, cols - 4));
        }
      }
    } else {
      // What is said under a line to type in is wrapped (and without its empty rows on a low screen): it must be read whole.
      const lines = o.input && o.sel === undefined
        ? o.lines.filter((l) => l || h > 6).flatMap((l) => (l ? wrapCells(cellsOf(l), cols - 2).map(cellsText) : ['']))
        : o.lines;
      info.overlayRows = lines.length;
      const top = Math.max(0, Math.min(o.top, lines.length - h));
      info.overlayTop = top;
      for (let i = 0; i < h && top + i < lines.length; i++) {
        // (A chosen row, in a list to pick from: bold, and marked in the text itself.)
        R[y + i].push({ x: 1, text: fit(lines[top + i], cols - 2), ...(top + i === o.sel ? { s: BOLD } : {}) });
      }
    }
    frame.rows.length = rows;
    return { frame, info };
  }

  const showList = info.wide || m.focus === 'list' || !m.chat;
  const showChat = !!m.chat && (info.wide || !showList);
  const lw = info.wide ? Math.max(28, Math.min(40, Math.floor(cols * 0.34))) : cols;
  const cx = info.wide ? lw + 1 : 0;
  const cw = info.wide ? cols - lw - 1 : cols;

  // The message box (or why there is none), under a line across the screen.
  let y1 = last; // first row that is not a pane
  if (showChat && m.chat) {
    const box: Seg[][] = [];
    let cursor: { x: number; y: number } | null = null;
    {
      const head = m.boxHead || m.chat.closed;
      if (head) {
        // (A file that waits to be sent says what it is and what goes with it: up to three rows.)
        const hr = wrapCells(cellsOf(head), cols - 2).map(cellsText);
        const most = Math.max(1, Math.min(3, rows - 12));
        hr.slice(0, most).forEach((t, i) => box.push([{ x: 1, text: i === most - 1 && hr.length > most ? fit(hr.slice(i).join(' '), cols - 2) : t, s: DIM | ITALIC }]));
      }
      const br = boxRows(m.box.text, info.boxW);
      const at = caretAt(br, m.box.caret);
      // (On a low screen the box grows less, so the chat keeps a few rows.)
      const most = Math.max(1, Math.min(BOX_MAX, rows - 10));
      const from = Math.max(0, at.row - most + 1);
      const shown = br.slice(from, from + most);
      shown.forEach((r, i) => {
        const segs: Seg[] = [{ x: 0, text: i === 0 && from === 0 ? '>' : '\u00b7', s: m.focus === 'box' ? BOLD : DIM }];
        segs.push(...cellSegs(r.cells, 2, info.boxW));
        if (i === at.row - from) cursor = { x: Math.min(cols - 1, 2 + at.col), y: box.length };
        box.push(segs);
      });
      if (!m.box.text && m.focus !== 'box') box[box.length - 1].push({ x: 2, text: fit(m.focus === 'log' ? 'Esc: write here' : 'Tab: write here', cols - 3), s: DIM });
    }
    y1 = last - box.length;
    box.forEach((segs, i) => R[y1 + i].push(...segs));
    const c = cursor as { x: number; y: number } | null;
    if (c && m.focus === 'box' && !m.ask) frame.cursor = { x: c.x, y: y1 + c.y };
    y1--;
    R[y1].push({ x: 0, text: '\u2500'.repeat(cols), s: DIM });
    if (info.wide) R[y1].push({ x: lw, text: '\u2534', s: DIM });
  }
  const ph = Math.max(1, y1 - y0);

  if (showList) {
    // The chat list: a line to find a chat, then the chats.
    const find = m.list.filter ? `Find: ${m.list.filter}` : m.focus === 'list' ? 'Type a name to find a chat' : '';
    R[y0].push({ x: 1, text: fit(find, lw - 2), s: m.list.filter ? BOLD : DIM, w: lw - 2 });
    if (m.focus === 'list' && !m.ask) frame.cursor = { x: Math.min(lw - 1, 1 + (m.list.filter ? textWidth(`Find: ${m.list.filter}`) : 0)), y: y0 };
    const lines = listLines(m.list.items, lw, m.list.sel, m.focus === 'list');
    const h = Math.max(1, ph - 1);
    info.listH = h;
    const a = m.list.sel >= 0 && m.list.sel < m.list.items.length ? lines.first(m.list.sel) : -1;
    const b = a >= 0 ? lines.last(m.list.sel) : -1;
    let top = Math.max(0, Math.min(m.list.top, lines.count - h));
    if (a >= 0) {
      // (A section's heading right above the selection stays in view with it.)
      const a0 = a > 0 && m.list.items[m.list.sel - 1]?.kind === 'head' ? a - 1 : a;
      if (a0 < top) top = a0;
      else if (b >= top + h) top = b - h + 1;
    }
    info.listTop = top;
    for (let i = 0; i < h && top + i < lines.count; i++) R[y0 + 1 + i].push(...shift(lines.row(top + i).segs, 0, lw));
    if (info.wide) for (let y = y0; y < y1; y++) R[y].push({ x: lw, text: '\u2502', s: DIM });
  }

  if (showChat && m.chat) {
    let y = y0;
    const notices: { text: string; s: number }[] = [];
    for (const n of m.chat.notices) for (const l of wrapCells(cellsOf(n.text), cw - 2)) notices.push({ text: cellsText(l), s: n.s });
    for (const n of notices.slice(0, Math.max(1, Math.floor(ph / 2)))) R[y++].push({ x: cx + 1, text: n.text, s: n.s, w: cw - 2 });
    const h = Math.max(1, y1 - y);
    const lines = logLines(m.chat.items, cw, m.focus === 'log' ? m.chat.sel : null);
    const keys = lines.map((l) => l.key);
    const top = resolveTop(keys, m.chat.anchor, h);
    info.logKeys = keys;
    info.logH = h;
    info.logTop = top;
    // The newest message stands at the bottom of the pane, like in the app.
    const pad = Math.max(0, h - lines.length);
    for (let i = 0; i < h && top + i < lines.length; i++) R[y + pad + i].push(...shift(lines[top + i].segs, cx, cw));
    if (m.chat.freshFrom && top + h < lines.length) {
      const from = keys.indexOf(m.chat.freshFrom);
      if (from >= 0) {
        const seen = new Set<string>();
        for (let i = Math.max(from, top + h); i < lines.length; i++) seen.add(keys[i]);
        const n = m.chat.items.filter((it) => it.kind === 'msg' && seen.has(it.key)).length;
        if (n) {
          const t = ` \u2193 ${n} new ${n === 1 ? 'message' : 'messages'} below \u00b7 End `;
          R[y1 - 1] = R[y1 - 1].filter((s) => s.x < cx);
          if (info.wide) R[y1 - 1].push({ x: lw, text: '\u2502', s: DIM });
          R[y1 - 1].push({ x: cx + centre(t, cw), text: t, s: REV, w: cw });
        }
      }
    }
  } else if (info.wide) {
    const t = 'Enter opens a chat.';
    R[y0 + Math.floor(ph / 2)].push({ x: cx + centre(t, cw), text: t, s: DIM, w: cw });
  }
  frame.rows.length = rows;
  return { frame, info };
}

// (The colours a style may carry: named here so the model's builders import them from one place.)
export const STYLE = { BOLD, DIM, RED, GREEN, CYAN, REV, UNDER, ITALIC };
