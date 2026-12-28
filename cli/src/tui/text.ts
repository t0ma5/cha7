// Text for the terminal screen: cleaning what other people control, how wide
// a letter is drawn, and breaking text into lines. Pure: no terminal, no app.
//
// `clean` is the one function every text from outside passes before it is laid
// out (messages, names, group names, file names, captions, contact cards,
// quotes, a server's error text). The painter (paint.ts) checks every cell
// once more, so nothing that reaches the terminal can carry a control code.
//
// Widths: `Intl.Segmenter` cuts a text into the pieces a person sees as one
// letter (an emoji with its joiners, a letter with its accents). How many
// columns such a piece takes comes from a small table of the East Asian wide
// ranges written here, and from the Unicode data Node already has (the
// `\p{…}` classes of its regular expressions) for emoji and combining marks.
// A terminal may still disagree about a rare one; the painter positions the
// cursor again after every piece it is not sure of, so a wrong guess stays
// inside its own cell.

// ---------- Styles (bit flags; the painter turns them into SGR codes) ----------

export const BOLD = 1;
export const DIM = 2;
export const ITALIC = 4;
export const UNDER = 8;
export const REV = 16;
export const STRIKE = 32;
/** Colours: at most one of them in a style. Never the only sign of a meaning. */
export const RED = 64;
export const GREEN = 128;
export const CYAN = 256;

// ---------- Cleaning ----------

/** What a control character is shown as: it can't hide, and can't do anything. */
export const BAD = '\uFFFD';

/** Combining marks kept on one letter (Vietnamese needs 2, Thai 3). The rest of a stack is dropped. */
export const MAX_MARKS = 4;

const MARK_RE = /^\p{M}$/u;
const PICTO_RE = /\p{Extended_Pictographic}/u;
/** Emoji modifiers and the marks that may stand between an emoji and a joiner. */
const EMOJI_TAIL_RE = /^[\uFE0F\u{1F3FB}-\u{1F3FF}]$/u;

/** Direction marks, embeddings, overrides and isolates: they can reorder the text around them. */
const isBidi = (cp: number): boolean =>
  cp === 0x061c || cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);

/** Invisible characters with no use in a line of chat: they can hide a difference between two names, or a text in a text. */
const isInvisible = (cp: number): boolean =>
  cp === 0x00ad || // soft hyphen
  cp === 0x034f || // combining grapheme joiner
  cp === 0x115f || cp === 0x1160 || cp === 0x3164 || cp === 0xffa0 || // Hangul fillers
  cp === 0x17b4 || cp === 0x17b5 || // Khmer inherent vowels (invisible)
  cp === 0x180b || cp === 0x180c || cp === 0x180d || cp === 0x180e || cp === 0x180f || // Mongolian selectors
  cp === 0x200b || cp === 0x200c || // zero width space, non-joiner
  (cp >= 0x2060 && cp <= 0x2065) || // word joiner, invisible operators
  (cp >= 0x206a && cp <= 0x206f) || // deprecated format characters
  cp === 0xfeff || // byte order mark
  (cp >= 0xfff9 && cp <= 0xfffb) || // interlinear annotation
  cp === 0xfffc || // object replacement
  (cp >= 0xfe00 && cp <= 0xfe0d) || // variation selectors 1-14
  (cp >= 0xe0100 && cp <= 0xe01ef) || // variation selectors 17-256
  (cp >= 0x1bca0 && cp <= 0x1bca3) || // shorthand format controls
  (cp >= 0x1d173 && cp <= 0x1d17a) || // musical format controls
  cp === 0xe0001; // language tag

const isNonChar = (cp: number): boolean => (cp >= 0xfdd0 && cp <= 0xfdef) || (cp & 0xfffe) === 0xfffe;
const isTag = (cp: number): boolean => cp >= 0xe0020 && cp <= 0xe007f;
const isControl = (cp: number): boolean => cp < 0x20 || (cp >= 0x7f && cp <= 0x9f);

/**
 * A text from outside, made safe to lay out and to draw.
 *
 *   - every control character (C0, DEL, C1: so ESC and CSI in any form) becomes
 *     a visible U+FFFD; what is left of an escape sequence is plain letters;
 *   - line breaks: kept as "\n" with `multiline`, else a space; a tab is two spaces;
 *   - direction marks, embeddings, overrides and isolates are removed;
 *   - invisible characters are removed; a zero width joiner stays only between
 *     two emoji, tag characters only in a flag sequence, a variation selector
 *     (text or emoji style) only right after a visible character;
 *   - at most MAX_MARKS combining marks on one letter;
 *   - half a surrogate pair and noncharacters become U+FFFD.
 *
 * Anything that is not a string is shown as the empty string.
 */
export function clean(raw: unknown, multiline = false): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cps: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) {
        cps.push(((c - 0xd800) << 10) + (d - 0xdc00) + 0x10000);
        i++;
      } else cps.push(0xfffd);
    } else if (c >= 0xdc00 && c <= 0xdfff) cps.push(0xfffd);
    else cps.push(c);
  }
  const out: number[] = [];
  let marks = 0;
  /** Inside a flag's tag sequence (a black flag, then tag characters). */
  let tagging = false;
  const last = (): number => (out.length ? out[out.length - 1] : 0);
  const afterEmoji = (): boolean => {
    for (let k = out.length - 1; k >= 0; k--) {
      const s = String.fromCodePoint(out[k]);
      if (EMOJI_TAIL_RE.test(s)) continue;
      return PICTO_RE.test(s);
    }
    return false;
  };
  for (let i = 0; i < cps.length; i++) {
    let cp = cps[i];
    if (cp === 0x0d) {
      if (cps[i + 1] === 0x0a) continue;
      cp = 0x0a;
    }
    if (cp === 0x2028 || cp === 0x2029 || cp === 0x85 || cp === 0x0b || cp === 0x0c) cp = 0x0a;
    if (cp === 0x0a) {
      out.push(multiline ? 0x0a : 0x20);
      marks = 0;
      tagging = false;
      continue;
    }
    if (cp === 0x09) {
      out.push(0x20, 0x20);
      marks = 0;
      tagging = false;
      continue;
    }
    if (isControl(cp) || isNonChar(cp)) {
      out.push(0xfffd);
      marks = 0;
      tagging = false;
      continue;
    }
    if (isBidi(cp) || isInvisible(cp)) continue;
    if (isTag(cp)) {
      // Only as part of a flag: a black flag, tag letters, the cancel tag.
      if (tagging) {
        out.push(cp);
        if (cp === 0xe007f) tagging = false;
      }
      continue;
    }
    if (cp === 0x200d) {
      // A joiner: only between two emoji (a family, a profession, a flag).
      const next = cps[i + 1];
      if (afterEmoji() && next !== undefined && PICTO_RE.test(String.fromCodePoint(next))) out.push(cp);
      continue;
    }
    if (cp === 0xfe0e || cp === 0xfe0f) {
      const p = last();
      if (p > 0x20 && p !== 0xfe0e && p !== 0xfe0f && p !== 0x200d && p !== 0xfffd && !MARK_RE.test(String.fromCodePoint(p))) out.push(cp);
      continue;
    }
    if (MARK_RE.test(String.fromCodePoint(cp))) {
      if (marks >= MAX_MARKS) continue;
      marks++;
      out.push(cp);
      continue;
    }
    marks = 0;
    tagging = cp === 0x1f3f4;
    out.push(cp);
  }
  let s = '';
  for (let i = 0; i < out.length; i += 4096) s += String.fromCodePoint(...out.slice(i, i + 4096));
  return s;
}

/**
 * What a person typed or pasted, before it goes into the message box: their
 * own text, so nothing of its letters is changed; only what a terminal sends
 * that is no text (control characters) goes. Line breaks become "\n", a tab
 * two spaces.
 */
export function cleanTyped(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x0d) {
      if (raw.charCodeAt(i + 1) !== 0x0a) out += '\n';
    } else if (c === 0x0a) out += '\n';
    else if (c === 0x09) out += '  ';
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) continue;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = raw.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        out += raw[i] + raw[i + 1];
        i++;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) continue;
    else out += raw[i];
  }
  return out;
}

// ---------- Letters as a person sees them, and their widths ----------

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The text cut into what a person sees as single letters (an emoji with its parts, a letter with its accents). */
export function graphemes(s: string): string[] {
  // Plain ASCII, the usual case: one letter each (CR LF never gets here: `clean`).
  if (/^[\x20-\x7e]*$/.test(s)) return s.split('');
  const out: string[] = [];
  for (const g of segmenter.segment(s)) out.push(g.segment);
  return out;
}

/** East Asian wide and fullwidth ranges (Unicode's EastAsianWidth W and F, the blocks that matter). */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1],
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55],
  [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff01, 0xff60], [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4], [0x17000, 0x18cff], [0x1aff0, 0x1b2ff], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e], [0x1f191, 0x1f19a], [0x1f200, 0x1f202], [0x1f210, 0x1f23b], [0x1f240, 0x1f248],
  [0x1f250, 0x1f251], [0x1f260, 0x1f265], [0x20000, 0x3fffd],
];

function isWide(cp: number): boolean {
  if (cp < 0x1100) return false;
  let lo = 0;
  let hi = WIDE.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < WIDE[mid][0]) hi = mid - 1;
    else if (cp > WIDE[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

const EMOJI_PRES_RE = /\p{Emoji_Presentation}/u;
const REGIONAL_RE = /^[\u{1F1E6}-\u{1F1FF}]{2}/u;
const KEYCAP_RE = /\u20E3/u;
/** Nothing in it is drawn: format characters and marks without a letter to sit on. */
const ZERO_RE = /^[\p{Cf}\p{Mn}\p{Me}\u200d\ufe0e\ufe0f]+$/u;

/** How many columns one letter (as `graphemes` cuts them) takes: 0, 1 or 2. */
export function widthOf(g: string): number {
  if (g.length === 1) {
    const c = g.charCodeAt(0);
    if (c >= 0x20 && c < 0x7f) return 1;
    if (c < 0x20 || (c >= 0x7f && c < 0xa0)) return 0;
  }
  if (g === '') return 0;
  const cp = g.codePointAt(0) ?? 0;
  if (MARK_RE.test(String.fromCodePoint(cp))) return 1; // a mark alone is drawn on a space of its own
  if (ZERO_RE.test(g)) return 0;
  if (REGIONAL_RE.test(g)) return 2;
  // Text style asked for (U+FE0E): one column, whatever the picture.
  if (g.includes('\ufe0e')) return isWide(cp) ? 2 : 1;
  if (g.includes('\ufe0f') && (PICTO_RE.test(g) || KEYCAP_RE.test(g))) return 2;
  if (EMOJI_PRES_RE.test(g)) return 2;
  return isWide(cp) ? 2 : 1;
}

/** Columns a text takes on one line. */
export function textWidth(s: string): number {
  if (/^[\x20-\x7e]*$/.test(s)) return s.length;
  let w = 0;
  for (const g of graphemes(s)) w += widthOf(g);
  return w;
}

/**
 * Is the painter sure how wide every terminal draws this letter? Plain Latin,
 * Greek, Cyrillic, the box lines and a few signs. After anything else it puts
 * the cursor where the next cell starts.
 */
export function sureWidth(g: string): boolean {
  if (g.length !== 1) return false;
  const c = g.charCodeAt(0);
  return (c >= 0x20 && c < 0x7f) || (c >= 0xa1 && c < 0x300 && c !== 0xad) || (c >= 0x370 && c < 0x530) || (c >= 0x2500 && c < 0x2580);
}

/** Letters of scripts written right to left (Hebrew, Arabic, Syriac, Thaana, N'Ko and their presentation forms). */
const RTL_RE = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;
export const hasRtl = (s: string): boolean => RTL_RE.test(s);

/** The text cut to at most `width` columns; with `…` at its end when something was cut. */
export function fit(s: string, width: number, ellipsis = '\u2026'): string {
  if (width <= 0) return '';
  if (textWidth(s) <= width) return s;
  const room = width - textWidth(ellipsis);
  if (room <= 0) return ellipsis.slice(0, width);
  let out = '';
  let w = 0;
  for (const g of graphemes(s)) {
    const gw = widthOf(g);
    if (w + gw > room) break;
    out += g;
    w += gw;
  }
  return out.replace(/ +$/, '') + ellipsis;
}

// ---------- Cells and line breaking ----------

/** One letter with its width and style. `g` "\n" (width 0) is a line break. */
export interface Cell {
  g: string;
  w: number;
  s: number;
  /** The first letter of a task's box: which box of the text it is (view.ts `richLines`). */
  box?: number;
}

export function cellsOf(text: string, style = 0): Cell[] {
  const out: Cell[] = [];
  for (const g of graphemes(text)) out.push(g === '\n' ? { g, w: 0, s: style } : { g, w: widthOf(g), s: style });
  return out;
}

export const cellsWidth = (cells: readonly Cell[]): number => cells.reduce((n, c) => n + c.w, 0);

/** The cells as plain text (for tests and for cutting). */
export const cellsText = (cells: readonly Cell[]): string => cells.map((c) => c.g).join('');

/**
 * Breaks cells into lines of at most `width` columns: at a space where there
 * is one, inside a word only when the word alone is longer than a line (a
 * long address). A letter is never split; a wide letter that doesn't fit
 * moves to the next line whole. The space a line was broken at is dropped.
 */
export function wrapCells(cells: readonly Cell[], width: number): Cell[][] {
  const max = Math.max(2, width);
  const lines: Cell[][] = [];
  let line: Cell[] = [];
  let w = 0;
  /** Index in `line` right after the last space a break may happen at (-1: none). */
  let brk = -1;
  const push = () => {
    lines.push(line);
    line = [];
    w = 0;
    brk = -1;
  };
  for (const c of cells) {
    if (c.g === '\n') {
      push();
      continue;
    }
    if (c.w === 0) {
      line.push(c);
      continue;
    }
    if (w + c.w > max) {
      if (c.g === ' ') {
        // The space that would start the next line: dropped, the line ends here.
        push();
        continue;
      }
      if (brk > 0) {
        const rest = line.slice(brk);
        line = line.slice(0, brk);
        while (line.length && line[line.length - 1].g === ' ') line.pop();
        lines.push(line);
        line = rest;
        w = cellsWidth(rest);
        brk = -1;
        // (What moved down may itself leave no room for this letter.)
        if (w + c.w > max && line.length) push();
      } else push();
    }
    line.push(c);
    w += c.w;
    if (c.g === ' ') brk = line.length;
  }
  lines.push(line);
  return lines;
}

/** A plain text broken into lines of at most `width` columns. */
export function wrapText(text: string, width: number): string[] {
  return wrapCells(cellsOf(text), width).map(cellsText);
}
