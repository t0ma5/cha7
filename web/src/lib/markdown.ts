// Message formatting: Markdown (CommonMark with the usual GitHub extras), plus
// cha7's ||spoilers||. Pure, so it can be tested in node.
//
// Only the app draws it: the text sent is exactly what was typed. The result
// is a tree of blocks holding plain strings with flags; the views draw them
// as text nodes (never as HTML), so markup typed in a message stays text.
//
// A chat is not a document, so a few rules differ from CommonMark on purpose:
//   - every line break is a line break (lines are not merged into paragraphs);
//   - four spaces do not make a code block (only fences do);
//   - bold / italic / strike and inline code never span a line break;
//   - a single `*` between two letters or digits is text (2*3*4);
//   - `>` needs a space after it to quote (">:(" stays text);
//   - a list item shows the number it was typed with.
// Hand-written, no library: the known small parsers either build HTML strings
// or bring 30 KB and more, and none has the chat rules above or spoilers.

import { linkify, stripBidi } from './text.ts';

export interface Span {
  text: string;
  href?: string;
  /**
   * Last span of a `[text](address)` link: the host the address really has
   * (or the mail address), drawn small after the text, so a link can't pose
   * as another site.
   */
  host?: string;
  b?: boolean;
  i?: boolean;
  s?: boolean;
  /** Inline code: monospace, as typed. */
  code?: boolean;
  /**
   * Part of a spoiler: hidden until tapped. The number is which spoiler of the
   * message it is (0, 1, …): a spoiler with a link or bold text inside is
   * several spans with the same number, shown together.
   */
  sp?: number;
}

/** How a table column is aligned: left, centre, right, or not said. */
export type Align = '' | 'l' | 'c' | 'r';

export interface Item {
  /** An ordered item: the number it was typed with. */
  num?: number;
  /** A task: `- [ ] milk` (open) or `- [x] milk` (done); also a line that starts with the box alone. */
  box?: 'open' | 'done';
  blocks: Block[];
}

export type Block =
  /** Lines of text. Line breaks (and empty lines) are inside the spans. */
  | { kind: 'p'; spans: Span[] }
  | { kind: 'h'; level: number; spans: Span[] }
  /** A code block: monospace, whitespace kept, scrolls sideways. */
  | { kind: 'pre'; text: string; lang: string }
  | { kind: 'hr' }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'list'; ordered: boolean; items: Item[] }
  | { kind: 'table'; align: Align[]; head: Span[][]; rows: Span[][][] };

/** What one plain line (chat list, quote, notification) shows instead of a spoiler. */
export const SPOILER_MASK = '▒▒▒';
export const BOX_OPEN = '☐';
/** ✓, not ☑: the app's font (Inter) draws ☑ as a speaker-like shape. */
export const BOX_DONE = '✓';

/** A longer line keeps its `*` `_` `~` as typed: pairing them is not linear. */
export const MAX_FORMAT_LINE = 2048;
/** A longer text is shown as typed (links only). Messages are far shorter (10 KB). */
export const MAX_FORMAT_TEXT = 32_768;
/** The same limit on a note's own page (Notes only): a long note is up to 1 MB of text. */
export const MAX_FORMAT_NOTE = 1_048_576;
/** Quotes and lists nested deeper than this are shown as typed. */
const MAX_DEPTH = 6;
/** A table with more columns is shown as typed. */
const MAX_COLS = 16;
const MAX_LABEL = 500;
const MAX_DEST = 2048;

/** Spoilers are numbered through the whole message. */
interface Ctx {
  sp: number;
}

// ---------- Inline: code, spoilers, links, bold / italic / strike ----------

type StyleKey = 'b' | 'i' | 's';

interface Delim {
  t: 'delim';
  ch: string;
  /** Length of the run as typed, and how much of it is still unused. */
  n: number;
  left: number;
  open: boolean;
  close: boolean;
  opens: StyleKey[];
  closes: StyleKey[];
}
type Tok = { t: 'text'; text: string } | { t: 'span'; span: Span } | Delim;

const PUNCT_RE = /[\p{P}\p{S}]/u;
const ALNUM_RE = /[A-Za-z0-9]/;
const blank = (c: string) => c === '' || /\s/.test(c);
/** What a backslash may escape. Not `\` itself and not `.`: Windows paths (C:\Users\.config) keep theirs. */
const ESCAPABLE = '*_~`[]|#><!()+-';
const SPECIAL_RE = /[\\`|[<]/g;
const DELIM_RE = /\n|\*+|_+|~+/g;
const INLINE_RE = /[\\`|[<*_~]/;
const ANGLE_RE = /^<(https?:\/\/[^\s<>]+)>/i;

/** The stretches [start, end) of lines longer than MAX_FORMAT_LINE. */
function longLines(text: string): [number, number][] {
  const out: [number, number][] = [];
  if (text.length <= MAX_FORMAT_LINE) return out;
  for (let at = 0; at <= text.length; ) {
    const nl = text.indexOf('\n', at);
    const end = nl < 0 ? text.length : nl;
    if (end - at > MAX_FORMAT_LINE) out.push([at, end]);
    at = end + 1;
  }
  return out;
}

/**
 * Cuts text[from, to) (no code, spoiler or link in it) at line breaks and at
 * runs of `*`, `_` and `~`. A run becomes a delimiter when it may open or
 * close (CommonMark's flanking rules: it must touch a word, and `_` inside a
 * word is text, so snake_case stays plain). `~` counts only doubled.
 */
function delims(text: string, from: number, to: number, long: [number, number][], toks: Tok[]): void {
  const s = text.slice(from, to);
  let at = 0;
  for (const m of s.matchAll(DELIM_RE)) {
    const i = m.index ?? 0;
    if (i > at) toks.push({ t: 'text', text: s.slice(at, i) });
    at = i + m[0].length;
    const run = m[0];
    const ch = run[0];
    const abs = from + i;
    let open = false;
    let close = false;
    if (ch !== '\n' && (ch !== '~' || run.length === 2) && !long.some(([a, b]) => abs >= a && abs < b)) {
      const before = text[abs - 1] ?? '';
      const after = text[abs + run.length] ?? '';
      // 2*3*4, a*b: maths, not italics.
      if (!(ch === '*' && run.length === 1 && ALNUM_RE.test(before) && ALNUM_RE.test(after))) {
        const pb = PUNCT_RE.test(before);
        const pa = PUNCT_RE.test(after);
        const lf = !blank(after) && (!pa || blank(before) || pb);
        const rf = !blank(before) && (!pb || blank(after) || pa);
        open = ch === '_' ? lf && (!rf || pb) : lf;
        close = ch === '_' ? rf && (!lf || pa) : rf;
      }
    }
    if (open || close) toks.push({ t: 'delim', ch, n: run.length, left: run.length, open, close, opens: [], closes: [] });
    else toks.push({ t: 'text', text: run });
  }
  if (at < s.length) toks.push({ t: 'text', text: s.slice(at) });
}

/** A stretch without code, spoilers or `[text](address)` links: bare links first (never formatted inside), then the delimiters. */
function plain(text: string, from: number, to: number, links: boolean, long: [number, number][], toks: Tok[]): void {
  if (!links) return delims(text, from, to, long, toks);
  let at = from;
  for (const p of linkify(text.slice(from, to))) {
    if (p.kind === 'link') toks.push({ t: 'span', span: { text: p.text, href: p.href } });
    else delims(text, at, at + p.text.length, long, toks);
    at += p.text.length;
  }
}

interface MdLink {
  /** Just after the closing parenthesis. */
  end: number;
  label: string;
  href: string;
  host: string;
}

/**
 * A `[text](address)` link whose `[` is at `i`, or null. The address may be
 * in <angle brackets>, and a "title" may follow it (not shown). Only http(s)
 * and mailto addresses make a link: with anything else (javascript:, a
 * relative path) the whole thing stays as typed.
 */
function mdLink(text: string, i: number): MdLink | null {
  let p = i + 1;
  let depth = 1;
  const stop = Math.min(text.length, i + 1 + MAX_LABEL);
  let closed = false;
  for (; p < stop; p++) {
    const c = text[p];
    if (c === '\n') return null;
    if (c === '\\') p++;
    else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) {
      closed = true;
      break;
    }
  }
  if (!closed || text[p + 1] !== '(') return null;
  const label = text.slice(i + 1, p);
  let q = p + 2;
  while (text[q] === ' ') q++;
  let dest: string;
  if (text[q] === '<') {
    const e = text.indexOf('>', q + 1);
    if (e < 0 || e - q > MAX_DEST) return null;
    dest = text.slice(q + 1, e);
    if (/[\n<]/.test(dest)) return null;
    q = e + 1;
  } else {
    const start = q;
    const lim = Math.min(text.length, q + MAX_DEST);
    let par = 0;
    for (; q < lim; q++) {
      const c = text[q];
      if (c === '\\') {
        q++;
        continue;
      }
      if (c === ' ' || c === '\n' || c === '\t') break;
      if (c === '(') par++;
      else if (c === ')') {
        if (par === 0) break;
        par--;
      }
    }
    if (q >= lim) return null; // no end in sight
    dest = text.slice(start, q).replace(/\\([()])/g, '$1');
  }
  let r = q;
  while (text[r] === ' ' || text[r] === '\t') r++;
  if (r > q && (text[r] === '"' || text[r] === "'" || text[r] === '(')) {
    const e = text.indexOf(text[r] === '(' ? ')' : text[r], r + 1);
    if (e < 0 || e - r > 1000 || text.slice(r, e).includes('\n')) return null;
    r = e + 1;
    while (text[r] === ' ') r++;
  }
  if (text[r] !== ')') return null;
  if (!/^(?:https?:\/\/|mailto:)/i.test(dest)) return null;
  let u: URL;
  try {
    u = new URL(dest);
  } catch {
    return null;
  }
  const mail = u.protocol === 'mailto:';
  if (mail ? !u.pathname.includes('@') : !u.hostname) return null;
  return { end: r + 1, label, href: dest, host: mail ? u.pathname : u.hostname };
}

/** An address without what does not tell two addresses apart: the scheme, `www.`, a last `/`, upper case. */
const bare = (x: string) =>
  x
    .replace(/^(?:https?:\/\/|mailto:)/i, '')
    .replace(/^www\./i, '')
    .replace(/\/$/, '')
    .toLowerCase();

/** Does the text of a link name a site (or address) other than the one it opens? */
function poses(shown: string, host: string): boolean {
  for (const p of linkify(shown)) {
    if (p.kind !== 'link') continue;
    try {
      if (bare(new URL(p.href).hostname) !== bare(host)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * The spans of one `[text](address)` link (or `![alt](address)` image: never
 * loaded, drawn as a link).
 *   - text that is the address itself: the plain link;
 *   - text that looks like the address of another site: the real address
 *     instead of the text;
 *   - otherwise the text (bold, italic, code work in it), and the real host
 *     after it.
 */
function linkSpans(l: MdLink, img: boolean, ctx: Ctx): Span[] {
  const href = l.href;
  const inner = flatten(tokens(l.label, ctx, false, false));
  const shown = inner.map((s) => s.text).join('').trim();
  if (!shown) return img ? [{ text: 'image', href, host: l.host }] : [{ text: href, href }];
  if (bare(shown) === bare(href)) return [{ text: shown, href }];
  if (poses(shown, l.host)) return [{ text: href, href }];
  const out = inner.map((s) => ({ ...s, href }));
  out[out.length - 1].host = l.host;
  return out;
}

/**
 * Cuts the text into tokens, left to right. Whichever starts first wins, so a
 * `||` inside code is code and a backtick inside a spoiler belongs to the
 * spoiler. A marker without its closing twin is plain text.
 *   \*            the character itself (see ESCAPABLE)
 *   `code`        one line; more backticks (``a ` b``) for code with a backtick in it
 *   ||spoiler||   not empty, no space right inside the bars (so `a || b || c` stays text)
 *   [text](url)   and ![alt](url), <https://…>
 * What is left goes through `plain`.
 */
function tokens(text: string, ctx: Ctx, links: boolean, spoilers: boolean): Tok[] {
  const toks: Tok[] = [];
  const long = longLines(text);
  let from = 0; // start of the plain stretch being collected
  let at = 0; // where the search for the next marker goes on
  let bars = spoilers;
  // The backtick runs of the line being read, by length: where each starts, and how far that list
  // was looked through. Read once per line: looking for the closing run from every opening one
  // takes far longer on a line of many runs of different lengths.
  let tickLine = -1;
  const ticks = new Map<number, number[]>();
  const tickSeen = new Map<number, number>();
  const flush = (to: number) => {
    if (to > from) plain(text, from, to, links, long, toks);
  };
  for (;;) {
    SPECIAL_RE.lastIndex = at;
    const m = SPECIAL_RE.exec(text);
    if (!m) break;
    const i = m.index;
    const c = m[0];
    if (c === '\\') {
      const next = text[i + 1];
      if (next && ESCAPABLE.includes(next)) {
        flush(i);
        toks.push({ t: 'text', text: next });
        at = from = i + 2;
      } else at = i + 1;
    } else if (c === '`') {
      let n = 1;
      while (text[i + n] === '`') n++;
      const nl = text.indexOf('\n', i);
      const lineEnd = nl < 0 ? text.length : nl;
      if (tickLine !== lineEnd) {
        tickLine = lineEnd;
        ticks.clear();
        tickSeen.clear();
        for (let p = i + n; p < lineEnd; ) {
          const q = text.indexOf('`', p);
          if (q < 0 || q >= lineEnd) break;
          let len = 1;
          while (text[q + len] === '`') len++;
          const list = ticks.get(len);
          if (list) list.push(q);
          else ticks.set(len, [q]);
          p = q + len;
        }
      }
      // The closing run: the next one of the same length on this line.
      const runs = ticks.get(n) ?? [];
      let k = tickSeen.get(n) ?? 0;
      while (k < runs.length && runs[k] < i + n) k++;
      tickSeen.set(n, k);
      const end = k < runs.length ? runs[k] : -1;
      if (end < 0) {
        at = i + n; // lone backticks: text
        continue;
      }
      let code = text.slice(i + n, end);
      // `` `a` ``: one space of padding on each side is not part of the code.
      if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && /\S/.test(code)) code = code.slice(1, -1);
      flush(i);
      toks.push({ t: 'span', span: { text: code, code: true } });
      at = from = end + n;
    } else if (c === '|') {
      if (!bars || text[i + 1] !== '|') {
        at = i + 1;
        continue;
      }
      const end = text.indexOf('||', i + 2);
      if (end < 0) {
        bars = false;
        at = i + 2;
      } else if (end > i + 2 && !/\s/.test(text[i + 2]) && !/\s/.test(text[end - 1])) {
        flush(i);
        const n = ctx.sp++;
        for (const s of flatten(tokens(text.slice(i + 2, end), ctx, links, false))) toks.push({ t: 'span', span: { ...s, sp: n } });
        at = from = end + 2;
      } else at = i + 2; // not an opener; the next pair of bars may be one
    } else if (c === '[') {
      const l = links ? mdLink(text, i) : null;
      if (!l) {
        at = i + 1;
        continue;
      }
      const img = i > from && text[i - 1] === '!';
      flush(img ? i - 1 : i);
      for (const s of linkSpans(l, img, ctx)) toks.push({ t: 'span', span: s });
      at = from = l.end;
    } else {
      const a = links ? ANGLE_RE.exec(text.slice(i, i + MAX_DEST)) : null;
      if (!a) {
        at = i + 1;
        continue;
      }
      flush(i);
      toks.push({ t: 'span', span: { text: a[1], href: a[1] } });
      at = from = i + a[0].length;
    }
  }
  flush(text.length);
  return toks;
}

/** May this opener and this closer make a pair? (CommonMark's "rule of three"; `~~` pairs with `~~` only.) */
function pairs(o: Delim, c: Delim): boolean {
  if (o.ch === '~') return o.left === 2 && c.left === 2;
  return !((o.close || c.open) && (o.n + c.n) % 3 === 0 && (o.n % 3 !== 0 || c.n % 3 !== 0));
}

/**
 * Pairs the delimiters of each line: a closer takes the nearest opener of its
 * kind before it, and what stood between them unpaired stays text. Two
 * characters of a pair make bold (or strike), one makes italic.
 */
function resolve(toks: Tok[]): void {
  let stack: Delim[] = [];
  for (const k of toks) {
    if (k.t !== 'delim') {
      if ((k.t === 'text' ? k.text : k.span.text).includes('\n')) stack = [];
      continue;
    }
    if (k.close) {
      while (k.left > 0) {
        let j = stack.length - 1;
        while (j >= 0 && !(stack[j].ch === k.ch && pairs(stack[j], k))) j--;
        if (j < 0) break;
        const o = stack[j];
        const use = k.ch === '~' || (o.left >= 2 && k.left >= 2) ? 2 : 1;
        const style: StyleKey = k.ch === '~' ? 's' : use === 2 ? 'b' : 'i';
        o.left -= use;
        k.left -= use;
        o.opens.push(style);
        k.closes.push(style);
        stack.length = o.left > 0 ? j + 1 : j;
      }
    }
    if (k.open && k.left > 0) stack.push(k);
  }
}

/** Tokens to spans: styles switched on and off at the paired delimiters, neighbours of one style joined. */
function flatten(toks: Tok[]): Span[] {
  resolve(toks);
  const out: Span[] = [];
  const on = { b: 0, i: 0, s: 0 };
  const style = (): Pick<Span, StyleKey> => ({ ...(on.b ? { b: true } : {}), ...(on.i ? { i: true } : {}), ...(on.s ? { s: true } : {}) });
  const add = (text: string) => {
    if (!text) return;
    const last = out[out.length - 1];
    const joins = last && !last.href && !last.code && last.sp === undefined && !!last.b === !!on.b && !!last.i === !!on.i && !!last.s === !!on.s;
    if (joins) last.text += text;
    else out.push({ text, ...style() });
  };
  for (const k of toks) {
    if (k.t === 'text') add(k.text);
    else if (k.t === 'span') out.push({ ...k.span, ...style() });
    else {
      for (const s of k.closes) on[s]--;
      add(k.ch.repeat(k.left));
      for (const s of k.opens) on[s]++;
    }
  }
  return out;
}

/** The spans of one block's text. */
function inline(text: string, ctx: Ctx): Span[] {
  if (!text) return [];
  // Nothing that could be formatting: the common case.
  if (!INLINE_RE.test(text)) return linksOnly(text);
  return flatten(tokens(text, ctx, true, true));
}

const linksOnly = (text: string): Span[] => linkify(text).map((p) => (p.kind === 'link' ? { text: p.text, href: p.href } : { text: p.text }));

// ---------- Blocks: headings, lists, quotes, code blocks, tables ----------

const isBlank = (line: string) => !/\S/.test(line);
/** Tabs at the start of a line count as four spaces. */
const untab = (line: string) => (line.includes('\t') ? line.replace(/^[ \t]+/, (w) => w.replace(/\t/g, '    ')) : line);
const indentOf = (line: string) => line.length - line.trimStart().length;

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})[ \t]*(.*)$/;
const FENCE_END_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** What `.` in a pattern stops at. A line with one in it is no fence and no heading (and is never tried: the pattern would look for an end it can't reach from every place). */
const LINE_END_RE = /[\n\r\u2028\u2029]/;
const isGap = (c: string | undefined) => c === ' ' || c === '\t';

/**
 * `# Title` … `###### Title`: the level and the title, or null. The space is
 * needed (#hashtag stays text), and so is a title. `## Title ##`: the closing
 * #s are not part of the title. Read in one walk from each end of the line,
 * not by a pattern: a line of `#` and many spaces would take a pattern time
 * with the square of its length.
 */
function headOf(line: string): { level: number; title: string } | null {
  let i = 0;
  while (i < 3 && line[i] === ' ') i++;
  let level = 0;
  while (line[i + level] === '#') level++;
  if (level < 1 || level > 6) return null;
  let start = i + level;
  if (!isGap(line[start])) return null;
  while (isGap(line[start])) start++;
  let end = line.length;
  while (end > start && isGap(line[end - 1])) end--;
  // The title ends on something that shows.
  if (end <= start || !/\S/.test(line[end - 1])) return null;
  let title = line.slice(start, end);
  if (LINE_END_RE.test(title)) return null;
  let hashes = title.length;
  while (hashes > 0 && title[hashes - 1] === '#') hashes--;
  let cut = hashes;
  while (cut > 0 && isGap(title[cut - 1])) cut--;
  if (hashes < title.length && cut < hashes) title = title.slice(0, cut);
  return { level, title };
}
/** `> quote`. The space (or nothing, or another `>`) is needed: ">:(" stays text. */
const QUOTE_RE = /^ {0,3}>(?:[ \t]|$|(?=>))/;
const BULLET_RE = /^( *)[-*+]( +)\S/;
const ORDERED_RE = /^( *)(\d{1,9})[.)]( +)\S/;
/** A checklist line without a bullet: `[ ] milk`, `[x] bread`. */
const BOXLINE_RE = /^( *)\[[ xX]\][ \t]+\S/;
const BOX_RE = /^\[([ xX])\][ \t]+(?=\S)/;
// (Spaces between two cells are matched in one place only, before the `|`: matched in two, a row of dashes and many spaces takes time with the square of its length.)
const DELIM_ROW_RE = /^ {0,3}\|?[ \t]*:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*(?:[ \t]*\|)?[ \t]*$/;

/** `---`, `***`, `___` (three or more, spaces between allowed): a line across. */
function isRule(line: string): boolean {
  if (indentOf(line) > 3) return false;
  const t = line.replace(/[ \t]/g, '');
  return t.length >= 3 && (t[0] === '-' || t[0] === '*' || t[0] === '_') && t === t[0].repeat(t.length);
}

interface Mark {
  /** Spaces before the marker. */
  ind: number;
  /** Column where the item's text starts: deeper lines lose up to this much indent. */
  cc: number;
  ordered: boolean;
  num: number;
  rest: string;
}

/** The list marker a line starts with (`- `, `* `, `+ `, `1. `, `1) `, or a checklist box), or null. */
function markOf(line: string): Mark | null {
  let m = BULLET_RE.exec(line);
  if (m) {
    const cc = m[1].length + 1 + (m[2].length > 4 ? 1 : m[2].length);
    return { ind: m[1].length, cc, ordered: false, num: 0, rest: line.slice(cc) };
  }
  m = ORDERED_RE.exec(line);
  if (m) {
    const cc = m[1].length + m[2].length + 1 + (m[3].length > 4 ? 1 : m[3].length);
    return { ind: m[1].length, cc, ordered: true, num: Number(m[2]), rest: line.slice(cc) };
  }
  m = BOXLINE_RE.exec(line);
  if (m) return { ind: m[1].length, cc: m[1].length + 2, ordered: false, num: 0, rest: line.slice(m[1].length) };
  return null;
}

/**
 * The cells of one table row. A `|` splits, except escaped (`\|`), inside
 * inline code and as the bars of a ||spoiler|| (a table must not show what a
 * spoiler hides). The row's own first and last `|` are not cells.
 */
function cellsOf(line: string): string[] {
  const row = line.trim();
  const cells: string[] = [];
  let cur = '';
  let i = 0;
  /** Backtick run lengths that have no closing run in this row. */
  const dead = new Set<number>();
  while (i < row.length) {
    const c = row[i];
    if (c === '\\' && row[i + 1] === '|') {
      cur += '\\|';
      i += 2;
    } else if (c === '`') {
      let n = 1;
      while (row[i + n] === '`') n++;
      const run = '`'.repeat(n);
      let end = dead.has(n) ? -1 : row.indexOf(run, i + n);
      // The closing run must be exactly as long.
      while (end >= 0 && (row[end + n] === '`' || row[end - 1] === '`')) end = row.indexOf(run, end + n + 1);
      if (end < 0) dead.add(n);
      if (end < 0) cur += run;
      // Inside code a `\|` is the bar alone (the way GitHub writes a bar in a table's code).
      else cur += run + row.slice(i + n, end).replace(/\\\|/g, '|') + run;
      i = end < 0 ? i + n : end + n;
    } else if (c === '|' && row[i + 1] === '|' && /\S/.test(row[i + 2] ?? ' ') && row[i + 2] !== '|') {
      const end = row.indexOf('||', i + 3);
      if (end > 0 && /\S/.test(row[end - 1])) {
        cur += row.slice(i, end + 2);
        i = end + 2;
      } else {
        cells.push(cur);
        cur = '';
        i++;
      }
    } else if (c === '|') {
      cells.push(cur);
      cur = '';
      i++;
    } else {
      cur += c;
      i++;
    }
  }
  cells.push(cur);
  if (cells.length > 1 && isBlank(cells[0])) cells.shift();
  if (cells.length > 1 && isBlank(cells[cells.length - 1])) cells.pop();
  return cells.map((x) => x.trim());
}

/** Lines shown as typed: one paragraph. */
const para = (lines: string[], ctx: Ctx): Block => ({ kind: 'p', spans: inline(lines.join('\n'), ctx) });

/** The blocks of some lines: of the message, of a quote, of a list item. One pass; every line is read once per level. */
function blocksOf(lines: string[], depth: number, ctx: Ctx): Block[] {
  const out: Block[] = [];
  /** Lines of the paragraph being collected (empty lines inside it too). */
  let text: string[] = [];
  const flush = () => {
    while (text.length && isBlank(text[text.length - 1])) text.pop();
    if (text.length) out.push(para(text, ctx));
    text = [];
  };
  const inner = (body: string[]): Block[] => (depth + 1 < MAX_DEPTH ? blocksOf(body, depth + 1, ctx) : [para(body, ctx)]);
  const n = lines.length;
  let i = 0;
  while (i < n) {
    const raw = lines[i];
    if (isBlank(raw)) {
      // Between blocks an empty line is the gap the blocks have anyway; inside a paragraph it is kept.
      if (text.length) text.push('');
      i++;
      continue;
    }
    const line = untab(raw);

    // ``` or ~~~: a code block, to the closing fence (or to the end: like CommonMark, and one pass).
    const f = LINE_END_RE.test(line) ? null : FENCE_RE.exec(line);
    if (f && !(f[2][0] === '`' && f[3].includes('`'))) {
      const body: string[] = [];
      let j = i + 1;
      let closed = false;
      for (; j < n; j++) {
        const e = FENCE_END_RE.exec(lines[j]);
        if (e && e[1][0] === f[2][0] && e[1].length >= f[2].length) {
          closed = true;
          break;
        }
        body.push(f[1] ? lines[j].replace(new RegExp(`^ {0,${f[1].length}}`), '') : lines[j]);
      }
      // A fence with nothing after it (someone typed just ```): text.
      if (closed || body.some((l) => !isBlank(l))) {
        flush();
        out.push({ kind: 'pre', text: body.join('\n'), lang: /^[\w+#.-]{1,24}/.exec(f[3])?.[0] ?? '' });
        i = closed ? j + 1 : j;
        continue;
      }
    }

    const h = headOf(line);
    if (h && !/^#+$/.test(h.title)) {
      flush();
      out.push({ kind: 'h', level: h.level, spans: inline(h.title, ctx) });
      i++;
      continue;
    }

    if (isRule(line)) {
      flush();
      out.push({ kind: 'hr' });
      i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const body: string[] = [];
      for (; i < n && QUOTE_RE.test(untab(lines[i])); i++) body.push(untab(lines[i]).replace(/^ {0,3}>[ \t]?/, ''));
      flush();
      out.push({ kind: 'quote', blocks: inner(body) });
      continue;
    }

    // A table: a row with a `|`, then the row of dashes, one per column.
    if (line.includes('|') && i + 1 < n && lines[i + 1].includes('-') && DELIM_ROW_RE.test(lines[i + 1])) {
      const head = cellsOf(line);
      const marks = cellsOf(lines[i + 1]);
      if (head.length === marks.length && head.length <= MAX_COLS && (head.length > 1 || lines[i + 1].includes('|'))) {
        const align = marks.map((c): Align => (c.startsWith(':') && c.endsWith(':') && c.length > 1 ? 'c' : c.endsWith(':') ? 'r' : c.startsWith(':') ? 'l' : ''));
        const rows: Span[][][] = [];
        let j = i + 2;
        for (; j < n && !isBlank(lines[j]) && lines[j].includes('|'); j++) {
          const cells = cellsOf(lines[j]).slice(0, head.length);
          while (cells.length < head.length) cells.push('');
          rows.push(cells.map((c) => inline(c, ctx)));
        }
        flush();
        out.push({ kind: 'table', align, head: head.map((c) => inline(c, ctx)), rows });
        i = j;
        continue;
      }
    }

    let mk = markOf(line);
    if (mk) {
      flush();
      const items: Item[] = [];
      const ordered = mk.ordered;
      for (;;) {
        // The item: its line, and the lines after it that are indented deeper than its marker.
        const body = [mk.rest];
        let j = i + 1;
        while (j < n) {
          const l = untab(lines[j]);
          if (isBlank(l)) {
            let k = j + 1;
            while (k < n && isBlank(lines[k])) k++;
            if (k >= n || indentOf(untab(lines[k])) <= mk.ind) break;
            for (; j < k; j++) body.push('');
            continue;
          }
          const ind = indentOf(l);
          if (ind <= mk.ind) break;
          body.push(l.slice(Math.min(ind, mk.cc)));
          j++;
        }
        const item: Item = { blocks: [] };
        if (ordered) item.num = mk.num;
        const box = BOX_RE.exec(body[0]);
        if (box) {
          item.box = box[1] === ' ' ? 'open' : 'done';
          body[0] = body[0].slice(box[0].length);
        }
        item.blocks = inner(body);
        items.push(item);
        // The next item of the same list: the next line with text, if it has a marker of the same kind.
        let k = j;
        while (k < n && isBlank(lines[k])) k++;
        const next = k < n && !isRule(untab(lines[k])) ? markOf(untab(lines[k])) : null;
        if (!next || next.ordered !== ordered) {
          i = j;
          break;
        }
        i = k;
        mk = next;
      }
      out.push({ kind: 'list', ordered, items });
      continue;
    }

    text.push(raw);
    i++;
  }
  flush();
  return out;
}

/** Could a line of the text start a block (or be a table row)? If not, the text is one paragraph. */
const BLOCK_RE = /^[ \t]*(?:#|>|[-*+][ \t]|[-*_][ \t]*[-*_]|\d{1,9}[.)][ \t]|\[[ xX]\]|```|~~~)|\|/m;

/**
 * Message text as blocks: paragraphs, headings, lists, quotes, code blocks,
 * rules and tables, each holding spans (links, bold / italic / strike, inline
 * code, spoilers). Text-direction controls are taken out first (stripBidi).
 * `max`: a longer text is shown as typed (a note's page raises it).
 */
export function formatText(raw: string, max = MAX_FORMAT_TEXT): Block[] {
  let text = stripBidi(raw);
  if (!text) return [];
  if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n');
  if (text.length > max) return [{ kind: 'p', spans: linksOnly(text) }];
  const ctx: Ctx = { sp: 0 };
  if (!BLOCK_RE.test(text)) return [{ kind: 'p', spans: inline(text, ctx) }];
  return blocksOf(text.split('\n'), 0, ctx);
}

// ---------- Tidy white space: only what is drawn ----------

const rtrim = (s: string, lines: boolean): string => {
  let e = s.length;
  while (e > 0 && (s[e - 1] === ' ' || s[e - 1] === '\t' || (lines && s[e - 1] === '\n'))) e--;
  return e === s.length ? s : s.slice(0, e);
};

/** One span's text: no spaces or tabs before a line break, and never more than one empty line in a row. */
function tidyLines(text: string): string {
  if (!text.includes('\n')) return text;
  const lines = text.split('\n');
  // The last piece is not a whole line: the next span may go on in it.
  for (let k = 0; k < lines.length - 1; k++) lines[k] = rtrim(lines[k], false);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

function tidySpans(spans: Span[], lead: boolean): Span[] {
  const out: Span[] = [];
  for (const p of spans) {
    // Inline code is shown as typed.
    if (p.code) {
      out.push(p);
      continue;
    }
    let text = tidyLines(p.text);
    // Empty lines before the first line of the message (its own indent stays).
    if (lead && !out.length) text = text.replace(/^\n+/, '');
    if (text) out.push(text === p.text ? p : { ...p, text });
  }
  // The end of the block is the end of a line.
  while (out.length && !out[out.length - 1].code) {
    const last = out[out.length - 1];
    const text = rtrim(last.text, true);
    if (text === last.text) break;
    if (text) out[out.length - 1] = { ...last, text };
    else out.pop();
    if (text) break;
  }
  return out;
}

/**
 * Blocks without the white space nobody meant: spaces and tabs at the end of
 * a line, more than one empty line in a row, and empty lines before and after
 * the message. Code (blocks and inline) is never touched. Done on the parsed
 * blocks, so it can't change what the text is parsed as, and only for
 * drawing: the message, copies, quotes and search keep the text as typed.
 */
export function tidyBlocks(blocks: Block[], top = true): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    if (b.kind === 'p') {
      const spans = tidySpans(b.spans, top && !out.length);
      if (spans.length) out.push({ kind: 'p', spans });
    } else if (b.kind === 'quote') out.push({ kind: 'quote', blocks: tidyBlocks(b.blocks, false) });
    else if (b.kind === 'list') out.push({ ...b, items: b.items.map((it) => ({ ...it, blocks: tidyBlocks(it.blocks, false) })) });
    else out.push(b);
  }
  return out;
}

/**
 * Message text as it is drawn: formatText, tidied (tidyBlocks). A text too
 * long to format is shown as typed, so it is not tidied either (a code block
 * in it is not known as one).
 */
export function shownBlocks(raw: string, max = MAX_FORMAT_TEXT): Block[] {
  const blocks = formatText(raw, max);
  return raw.length > max ? blocks : tidyBlocks(blocks);
}

/** Every span of some blocks, in reading order. */
export function spansOf(blocks: Block[]): Span[] {
  const out: Span[] = [];
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (b.kind === 'p' || b.kind === 'h') out.push(...b.spans);
      else if (b.kind === 'quote') walk(b.blocks);
      else if (b.kind === 'list') for (const it of b.items) walk(it.blocks);
      else if (b.kind === 'table') for (const row of [b.head, ...b.rows]) for (const cell of row) out.push(...cell);
    }
  };
  walk(blocks);
  return out;
}

/**
 * The web links of a message as a list (the chat's "Links"): what the chat
 * itself draws as a link, so nothing inside code, and nothing inside a
 * spoiler (a list must not show what the message hides). No mail addresses.
 */
export function linksOf(text: string): string[] {
  const out: string[] = [];
  let last: Span | undefined;
  for (const p of spansOf(formatText(text))) {
    // A link with bold text inside is several spans: one link.
    const again = last?.href === p.href && !last?.host;
    if (p.href && p.sp === undefined && /^https?:/i.test(p.href) && !again) out.push(p.href);
    last = p.href ? p : undefined;
  }
  return out;
}

function plainSpans(spans: Span[]): string {
  let out = '';
  let last = -1;
  for (const p of spans) {
    if (p.sp === undefined) out += p.text;
    else if (p.sp !== last) out += SPOILER_MASK;
    last = p.sp ?? -1;
  }
  return out;
}

function plainBlocks(blocks: Block[], out: string[]): void {
  for (const b of blocks) {
    if (b.kind === 'p' || b.kind === 'h') out.push(plainSpans(b.spans));
    else if (b.kind === 'pre') out.push(b.text);
    else if (b.kind === 'quote') plainBlocks(b.blocks, out);
    else if (b.kind === 'table') for (const row of [b.head, ...b.rows]) out.push(row.map(plainSpans).join(' | '));
    else if (b.kind === 'list') {
      for (const it of b.items) {
        const lines: string[] = [];
        plainBlocks(it.blocks, lines);
        if (it.box) lines[0] = `${it.box === 'done' ? BOX_DONE : BOX_OPEN} ${lines[0] ?? ''}`;
        out.push(...lines);
      }
    }
  }
}

/** Could the text hold any formatting at all? */
const MARKED_RE = /[\\`|[<*_~]|^[ \t]*(?:#|>|[-+][ \t]|-[ \t]*-|\d{1,9}[.)][ \t])/m;

/**
 * The text without its formatting (`**bold**` -> `bold`, `# Title` -> `Title`,
 * `- item` -> `item`, `[text](address)` -> `text`, a table's cells joined), for
 * places that show one plain line: the chat list, reply quotes, notifications.
 * Same parser as `formatText`, so what is plain there keeps its characters.
 * A spoiler is not shown there: each one becomes SPOILER_MASK.
 */
export function plainText(raw: string): string {
  const text = stripBidi(raw);
  if (!MARKED_RE.test(text)) return text;
  const out: string[] = [];
  plainBlocks(formatText(text), out);
  return out.join('\n');
}

// ---------- Checklists (the todo lists of the notes chat) ----------

/** A line with a task box: `- [ ] milk`, `1. [x] milk`, `[ ] milk` (quote marks before it allowed). */
const TASK_LINE_RE = /^([ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?\[)([ xX])(\][ \t]+\S)/;
const HAS_BOX_RE = /\[[ xX]\][ \t]+\S/;

/** The task boxes these blocks draw, in reading order: true = done. */
export function boxesOf(blocks: Block[], out: boolean[] = []): boolean[] {
  for (const b of blocks) {
    if (b.kind === 'quote') boxesOf(b.blocks, out);
    else if (b.kind === 'list') {
      for (const it of b.items) {
        if (it.box) out.push(it.box === 'done');
        boxesOf(it.blocks, out);
      }
    }
  }
  return out;
}

/**
 * The text with its n-th task box (from 0, in reading order) switched between
 * `[ ]` and `[x]`; everything else stays as typed. Null when the boxes drawn
 * and the lines that hold one don't match one to one (a box typed inside a
 * code block, say): then nothing is switched.
 */
export function toggleTask(raw: string, n: number, max = MAX_FORMAT_TEXT): string | null {
  if (!HAS_BOX_RE.test(raw)) return null;
  const lines = raw.split('\n');
  const at: number[] = [];
  lines.forEach((l, i) => TASK_LINE_RE.test(l) && at.push(i));
  if (n < 0 || n >= at.length || at.length !== boxesOf(formatText(raw, max)).length) return null;
  lines[at[n]] = lines[at[n]].replace(TASK_LINE_RE, (_all, a: string, x: string, b: string) => `${a}${x === ' ' ? 'x' : ' '}${b}`);
  return lines.join('\n');
}

/**
 * A message that is a checklist: a list of tasks, with at most a title line
 * above it. How many are done, of how many, and what names it (the title, or
 * the first task). Null for any other text.
 */
export function taskSummary(raw: string): { done: number; total: number; first: string } | null {
  if (!HAS_BOX_RE.test(raw) || raw.length > MAX_FORMAT_TEXT) return null;
  const blocks = formatText(raw);
  const i = blocks.findIndex((b) => b.kind === 'list');
  const list = blocks[i];
  if (!list || list.kind !== 'list' || i > 1 || !list.items.every((it) => it.box)) return null;
  const title = i === 1 ? blocks[0] : undefined;
  if (title && title.kind !== 'p' && title.kind !== 'h') return null;
  const boxes = boxesOf(blocks);
  const lines: string[] = [];
  if (title) plainBlocks([title], lines);
  else plainBlocks(list.items[0].blocks, lines);
  return { done: boxes.filter(Boolean).length, total: boxes.length, first: (lines[0] ?? '').trim() };
}

/**
 * Typed lines as a todo list: every line with text becomes an open task
 * (`- [ ] line`). A line that is a task already stays; a bullet or a number
 * typed before the text is kept as the task's marker, not doubled.
 */
export function todoText(raw: string): string {
  return raw
    .split('\n')
    .map((line) => {
      if (isBlank(line)) return line;
      // A box already: only a bare one (`[ ] milk`) gets its bullet.
      if (TASK_LINE_RE.test(line)) return /^[ \t]*\[/.test(line) ? line.replace(/^([ \t]*)/, '$1- ') : line;
      const num = /^([ \t]*\d{1,9}[.)][ \t]+)(\S.*)$/.exec(line);
      if (num) return `${num[1]}[ ] ${num[2]}`;
      // (The rest of the line is whatever follows: a pattern for it would not match a line with a line separator in it.)
      const m = /^([ \t]*)(?:[-*+•][ \t]+)?/.exec(line)!;
      return `${m[1]}- [ ] ${line.slice(m[0].length)}`;
    })
    .join('\n');
}
