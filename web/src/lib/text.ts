// Message text helpers. Pure, so they can be tested in node.
//
// Only absolute http(s) URLs become links: anything else (javascript:, data:,
// relative paths) stays text. The server never sees or rewrites message text,
// so this is the only place links are made.

export type TextPart = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string };

/** Runs of non-space text starting with http(s)://. `\b` keeps `xhttps://…` as text. */
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

/** Punctuation that ends a sentence far more often than it ends a URL. */
const TRAILING = /[.,;:!?'"»”’\]}]+$/u;

/** Trims punctuation that belongs to the sentence, keeping balanced brackets. */
export function trimUrl(raw: string): string {
  let url = raw.replace(TRAILING, '');
  while (url.endsWith(')')) {
    const open = (url.match(/\(/g) ?? []).length;
    const close = (url.match(/\)/g) ?? []).length;
    if (open >= close) break; // the parenthesis belongs to the URL
    url = url.slice(0, -1);
  }
  return url;
}

/** Splits text into plain runs and http(s) links, preserving everything else. */
export function linkify(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let at = 0;
  for (const m of text.matchAll(URL_RE)) {
    const href = trimUrl(m[0]);
    if (!href || href.length <= 'https://'.length) continue;
    const start = m.index ?? 0;
    if (start > at) parts.push({ kind: 'text', text: text.slice(at, start) });
    parts.push({ kind: 'link', text: href, href });
    at = start + href.length;
  }
  if (at < text.length) parts.push({ kind: 'text', text: text.slice(at) });
  return parts;
}

// ---------- Formatting (*bold*, _italic_, ~strike~, `code`) ----------
//
// The same light markup as WhatsApp and Telegram. Only the app draws it: the
// text sent is exactly what was typed, so an older app shows the markers.
// Links are found first and never formatted inside, so `https://a/_b_/` stays
// one link.

export interface Span {
  text: string;
  href?: string;
  b?: boolean;
  i?: boolean;
  s?: boolean;
  code?: boolean;
}

type Style = Pick<Span, 'b' | 'i' | 's'>;

const MARKS: Record<string, keyof Style> = { '*': 'b', _: 'i', '~': 's' };
/**
 * A marker opens after a start, space or punctuation and closes before an end,
 * space or punctuation; never around spaces. A marker next to the same marker
 * character neither opens nor closes, so `__init__`, `**kwargs` and `~~x~~`
 * stay plain. (No lookbehind: iOS before 16.4 can't parse it.)
 */
const EMPH_RE = /(^|[\s\p{P}\p{S}])([*_~])(?!\2)(?=\S)([^\n]*?(?!\2)\S)\2(?!\2)(?=$|[\s\p{P}\p{S}])/gu;
const CODE_RE = /`([^`\n]+)`/;
/** A longer line is shown as typed: the search for marker pairs is not linear. */
export const MAX_FORMAT_LINE = 2048;

function emphasisLine(text: string, style: Style, out: Span[]): void {
  let rest = text;
  let from = 0;
  for (;;) {
    EMPH_RE.lastIndex = from;
    const m = EMPH_RE.exec(rest);
    if (!m) break;
    const lead = m[1];
    if (lead === m[2]) {
      from = m.index + 1; // "**a*": the marker touches its twin, look further on
      continue;
    }
    const start = m.index + lead.length;
    if (start > 0) out.push({ text: rest.slice(0, start), ...style });
    emphasis(m[3], { ...style, [MARKS[m[2]]]: true }, out);
    rest = rest.slice(start + m[3].length + 2);
    from = 0;
  }
  if (rest) out.push({ text: rest, ...style });
}

function emphasis(text: string, style: Style, out: Span[]): void {
  if (text.length <= MAX_FORMAT_LINE) return emphasisLine(text, style, out);
  // Marks never span lines: go line by line and leave the very long ones alone.
  for (let at = 0; at < text.length; ) {
    const nl = text.indexOf('\n', at);
    const end = nl < 0 ? text.length : nl + 1;
    const line = text.slice(at, end);
    if (line.length > MAX_FORMAT_LINE) out.push({ text: line, ...style });
    else emphasisLine(line, style, out);
    at = end;
  }
}

/** Splits message text into spans: links, code and *bold* / _italic_ / ~strike~ runs. */
export function formatText(text: string): Span[] {
  const out: Span[] = [];
  let rest = text;
  for (;;) {
    const m = CODE_RE.exec(rest);
    const before = m ? rest.slice(0, m.index) : rest;
    for (const p of linkify(before)) {
      if (p.kind === 'link') out.push({ text: p.text, href: p.href });
      else emphasis(p.text, {}, out);
    }
    if (!m) break;
    out.push({ text: m[1], code: true });
    rest = rest.slice((m.index ?? 0) + m[0].length);
  }
  return out;
}

/**
 * The text without its formatting markers (`*bold*` -> `bold`), for places
 * that show one plain line: the chat list, reply quotes, notifications.
 * Same parser as `formatText`, so what is plain there keeps its characters.
 */
export function plainText(text: string): string {
  if (!/[*_~`]/.test(text)) return text;
  return formatText(text)
    .map((p) => p.text)
    .join('');
}
