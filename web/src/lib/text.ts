// Message text helpers. Pure, so they can be tested in node.
//
// Only http(s) links are made: an absolute http(s) URL, or a bare address
// like `cha7.pages.dev/x` (opened as https://). Anything else (javascript:,
// data:, relative paths, emails) stays text. The server never sees or rewrites message text,
// so this is the only place links are made.

export type TextPart = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string };

/**
 * Top-level domains a bare address may end in. A short list on purpose: a
 * bare word.word becomes a link only when it really looks like an address,
 * so `file.js`, `readme.md`, `e.g.` or `v1.2` stay text.
 */
const TLDS =
  'com|net|org|dev|app|io|ai|co|me|fi|es|de|uk|eu|us|ca|fr|it|nl|se|no|dk|ch|at|be|pl|pt|ie|ee|lv|lt|cz|gr|ru|ua|tr|jp|cn|kr|in|br|mx|ar|cl|au|nz|za|info|biz|edu|gov|tv|xyz|page|site|online|store|shop|tech|blog|news|cloud|link|ly|gg|to|so|sh|is|im|fm|work|art|design|studio|wiki';

/**
 * An http(s) URL, or a bare address: labels joined by dots, ending in one of
 * TLDS, then an optional path. `\b` keeps `xhttps://…` as text.
 */
const URL_RE = new RegExp(
  String.raw`\bhttps?:\/\/[^\s<>"'` + '`' + String.raw`]+|\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:` +
    TLDS +
    String.raw`)(?![a-z0-9-])(?:[/?#][^\s<>"'` + '`' + String.raw`]*)?`,
  'gi',
);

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

/**
 * Invisible characters that change the direction text is drawn in (embeddings,
 * overrides, isolates, the direction marks). In a message they could show a
 * link's letters in another order than its address really has, so the text is
 * drawn, linked and summed up without them. (Names and file names lose them
 * too: cleanName, cleanFileName.) Letters of right-to-left scripts are not
 * touched: they still read right to left by themselves.
 */
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
export const stripBidi = (text: string): string => text.replace(BIDI_RE, '');

/** Splits text into plain runs and http(s) links, preserving everything else (but see stripBidi). */
export function linkify(raw: string): TextPart[] {
  const text = stripBidi(raw);
  const parts: TextPart[] = [];
  let at = 0;
  for (const m of text.matchAll(URL_RE)) {
    const shown = trimUrl(m[0]);
    const start = m.index ?? 0;
    const bare = !/^https?:\/\//i.test(shown);
    if (bare) {
      // Part of an email, a path or a longer word (no lookbehind: old iOS can't parse it).
      const before = start > 0 ? text[start - 1] : '';
      if (/[@./\\\w-]/.test(before)) continue;
      // Still an address after trimming punctuation ("ok." is not one).
      if (!/\.[a-z]{2,}(?:[/?#]|$)/i.test(shown)) continue;
    } else if (shown.length <= 'https://'.length) continue;
    if (start > at) parts.push({ kind: 'text', text: text.slice(at, start) });
    parts.push({ kind: 'link', text: shown, href: bare ? `https://${shown}` : shown });
    at = start + shown.length;
  }
  if (at < text.length) parts.push({ kind: 'text', text: text.slice(at) });
  return parts;
}

// ---------- Link cleaning (trackers, AMP) ----------
//
// Links in a message lose known tracking parameters and AMP wrappers before
// they are sent. Only parameters that are always trackers go: the rest of a
// query is often the page itself (?v= on YouTube, ?q= in a search), so it
// stays. Everything else in the message is left exactly as typed.

/** Parameters that only ever track (any site). */
const TRACKERS = new Set([
  'fbclid', 'gclid', 'gclsrc', 'gbraid', 'wbraid', 'dclid', 'msclkid', 'twclid', 'ttclid', 'li_fat_id', 'yclid',
  'igshid', 'igsh', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'mkt_tok', 'oly_anon_id', 'oly_enc_id', 'vero_id',
  'ref_src', 'ref_url', 'amp', 'amp_js_v', 'amp_gsa', 'usqp', 'outputtype',
]);
/** Parameters that track on these sites only (elsewhere they may mean something). */
const SITE_TRACKERS: [RegExp, string[]][] = [
  [/(^|\.)(youtube\.com|youtu\.be)$/, ['si', 'feature', 'pp']],
  [/(^|\.)spotify\.com$/, ['si', 'context']],
  [/(^|\.)(twitter\.com|x\.com)$/, ['s', 't']],
  [/(^|\.)amazon\.[a-z.]+$/, ['tag', 'ref', 'ref_', 'pf_rd_p', 'pf_rd_r', 'pd_rd_r', 'pd_rd_w', 'pd_rd_wg', 'psc', 'linkcode', 'th']],
];
/**
 * Sites whose shared links never need a query: the post, reel or video is in
 * the path, and every parameter is share tracking (Instagram's igsh, cnvx…,
 * TikTok's sender ids). The whole query goes, so new tracker names are caught too.
 */
const QUERY_FREE = /(^|\.)(instagram\.com|tiktok\.com)$/;
/**
 * Post links of these sites lose their whole query too (X's `?s=` / `?t=` /
 * `?a=`, Threads' `?xmt=` / `?slof=`…), but only post links: elsewhere on X a
 * query is the page (`/search?q=`).
 */
const QUERY_FREE_POSTS: [RegExp, RegExp][] = [
  [/(^|\.)(twitter\.com|x\.com)$/, /^\/[^/]+\/status\/\d+/],
  [/(^|\.)(threads\.com|threads\.net)$/, /^\/@[^/]+\/post\//],
];

/** The page behind an AMP wrapper (Google's /amp/s/… and the ampproject cache), or null. */
function unwrapAmp(u: URL): URL | null {
  const host = u.hostname.toLowerCase();
  let rest: string | null = null;
  if (/(^|\.)google\.[a-z.]+$/.test(host)) rest = /^\/amp\/s\/(.+)$/.exec(u.pathname)?.[1] ?? null;
  else if (host.endsWith('.cdn.ampproject.org')) rest = /^\/[a-z]\/s\/(.+)$/.exec(u.pathname)?.[1] ?? null;
  if (!rest) return null;
  try {
    return new URL(`https://${rest}${u.search}${u.hash}`);
  } catch {
    return null;
  }
}

/** One link without trackers and AMP, or null if nothing changes. */
export function cleanUrl(href: string): string | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  let changed = false;
  const inner = unwrapAmp(u);
  if (inner) {
    u = inner;
    changed = true;
  }
  const host = u.hostname.toLowerCase();
  const site = SITE_TRACKERS.filter(([re]) => re.test(host)).flatMap(([, names]) => names);
  const all = QUERY_FREE.test(host) || QUERY_FREE_POSTS.some(([h, path]) => h.test(host) && path.test(u.pathname));
  for (const key of [...u.searchParams.keys()]) {
    const k = key.toLowerCase();
    if (all || k.startsWith('utm_') || TRACKERS.has(k) || site.includes(k)) {
      u.searchParams.delete(key);
      changed = true;
    }
  }
  // An AMP copy of a page at …/amp or …/amp/: the page itself.
  if (/\/amp\/?$/i.test(u.pathname) && u.pathname.length > 4) {
    u.pathname = u.pathname.replace(/\/amp\/?$/i, '/');
    changed = true;
  }
  if (!changed) return null;
  let out = u.toString();
  // No "?" left over, and no "/" added where the typed link had none.
  if (!u.search) out = out.replace(/\?$/, '');
  if (u.pathname === '/' && !/^[a-z]+:\/\/[^/?#]+\//i.test(href) && !u.search && !u.hash) out = out.replace(/\/$/, '');
  return out;
}

/** The text with every link cleaned of trackers (see cleanUrl). Text around links is untouched. */
export function cleanLinks(text: string): string {
  let out = '';
  let changed = false;
  for (const p of linkify(text)) {
    if (p.kind !== 'link') {
      out += p.text;
      continue;
    }
    const clean = cleanUrl(p.href);
    if (clean === null) {
      out += p.text;
      continue;
    }
    changed = true;
    // A link typed without https:// stays without it.
    out += /^https?:\/\//i.test(p.text) ? clean : clean.replace(/^https:\/\//i, '');
  }
  return changed ? out : text;
}

// ---------- Formatting (*bold*, _italic_, ~strike~, `code`, ```block```, ||spoiler||) ----------
//
// The same light markup as WhatsApp and Telegram. Only the app draws it: the
// text sent is exactly what was typed.
// Links are found first and never formatted inside, so `https://a/_b_/` stays
// one link. Code (inline or a block) is shown exactly as typed: no links, no
// other formatting inside. The result is a list of plain strings with flags;
// the views draw them as text nodes (never as HTML).

export interface Span {
  text: string;
  href?: string;
  b?: boolean;
  i?: boolean;
  s?: boolean;
  /** Inline code: monospace, as typed. */
  code?: boolean;
  /** A code block: monospace, whitespace kept, scrolls sideways. */
  pre?: boolean;
  /**
   * Part of a spoiler: hidden until tapped. The number is which spoiler of the
   * message it is (0, 1, …): a spoiler with a link or bold text inside is
   * several spans with the same number, shown together.
   */
  sp?: number;
  /** A checklist box at the start of a line: `[ ] milk` (open) or `[x] milk` (done). `text` is ☐ / ✓. */
  box?: 'open' | 'done';
}

/** What one plain line (chat list, quote, notification) shows instead of a spoiler. */
export const SPOILER_MASK = '▒▒▒';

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

/** A checklist line: optional indent, `[ ]` or `[x]`, a space. */
const BOX_RE = /^([^\S\n]*)\[( |x|X)\][^\S\n]+/;
export const BOX_OPEN = '☐';
/** ✓, not ☑: the app's font (Inter) draws ☑ as a speaker-like shape. */
export const BOX_DONE = '✓';

/** Links and *bold* / _italic_ / ~strike~ runs of one stretch of a line. */
function inlineRun(text: string, out: Span[]): void {
  for (const p of linkify(text)) {
    if (p.kind === 'link') out.push({ text: p.text, href: p.href });
    else emphasis(p.text, {}, out);
  }
}

/**
 * Links and *bold* / _italic_ / ~strike~ runs of a stretch without code or
 * spoilers, and checklist boxes: `[ ]` / `[x]` where a line starts (a stretch
 * that starts mid-line, after inline code, has no box at its start).
 */
function inline(text: string, out: Span[]): void {
  if (!text.includes('[')) return inlineRun(text, out);
  const last = out[out.length - 1];
  let lineStart = !last || !!last.pre || last.text.endsWith('\n');
  let run = '';
  // Lines with their line break kept (no lookbehind: iOS before 16.4 can't parse it).
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = i < lines.length - 1 ? `${lines[i]}\n` : lines[i];
    if (!line) continue;
    const m = lineStart ? BOX_RE.exec(line) : null;
    if (m) {
      if (run) inlineRun(run, out);
      run = '';
      if (m[1]) out.push({ text: m[1] });
      const done = m[2] !== ' ';
      out.push({ text: `${done ? BOX_DONE : BOX_OPEN} `, box: done ? 'done' : 'open' });
      run = line.slice(m[0].length);
    } else run += line;
    lineStart = true;
  }
  if (run) inlineRun(run, out);
}

/** A stretch without code blocks or spoilers: inline code, and `inline` around it. */
function withCode(text: string, out: Span[]): void {
  let rest = text;
  for (;;) {
    const m = CODE_RE.exec(rest);
    inline(m ? rest.slice(0, m.index) : rest, out);
    if (!m) break;
    out.push({ text: m[1], code: true });
    rest = rest.slice((m.index ?? 0) + m[0].length);
  }
}

type Piece = { kind: 'text' | 'pre' | 'code' | 'sp'; text: string };

const FENCE = '```';
const BAR = '||';

/**
 * Cuts the text at code blocks, inline code and spoilers, left to right:
 * whichever starts first wins, so a `||` inside code is code and a backtick
 * inside a spoiler belongs to the spoiler. A marker without its closing twin
 * is plain text. One pass: a marker kind that has no closer left is not
 * looked for again.
 *   ```block```   anything but nothing, newlines too
 *   `code`        one line, not empty
 *   ||spoiler||   not empty, no space right inside the bars (so `a || b || c` stays text)
 */
function pieces(text: string): Piece[] {
  const out: Piece[] = [];
  let from = 0; // start of the plain stretch being collected
  let at = 0; // where the search for the next marker goes on
  let fences = true;
  let ticks = true;
  let bars = true;
  const flush = (to: number) => {
    if (to > from) out.push({ kind: 'text', text: text.slice(from, to) });
  };
  while (at < text.length) {
    const t = ticks || fences ? text.indexOf('`', at) : -1;
    const b = bars ? text.indexOf(BAR, at) : -1;
    if (t < 0) ticks = fences = false;
    if (b < 0) bars = false;
    if (t < 0 && b < 0) break;
    if (t >= 0 && (b < 0 || t < b)) {
      if (fences && text.startsWith(FENCE, t)) {
        const end = text.indexOf(FENCE, t + 3);
        if (end < 0) fences = false;
        else if (end > t + 3) {
          flush(t);
          out.push({ kind: 'pre', text: text.slice(t + 3, end) });
          from = at = end + 3;
          continue;
        }
      }
      if (ticks) {
        const end = text.indexOf('`', t + 1);
        if (end < 0) ticks = false;
        else if (end > t + 1 && !text.slice(t + 1, end).includes('\n')) {
          flush(t);
          out.push({ kind: 'code', text: text.slice(t + 1, end) });
          from = at = end + 1;
          continue;
        }
      }
      at = t + 1; // a lone backtick: text
      continue;
    }
    const end = text.indexOf(BAR, b + 2);
    if (end < 0) {
      bars = false;
      continue;
    }
    if (end > b + 2 && !/\s/.test(text[b + 2]) && !/\s/.test(text[end - 1])) {
      flush(b);
      out.push({ kind: 'sp', text: text.slice(b + 2, end) });
      from = at = end + 2;
      continue;
    }
    at = b + 2; // not an opener; the next pair of bars may be one
  }
  flush(text.length);
  return out;
}

/**
 * Splits message text into spans: code blocks, inline code, spoilers, links
 * and *bold* / _italic_ / ~strike~ runs. A code block stands on its own
 * lines: the line break right before and after it (and right inside its
 * fences) is not drawn twice.
 */
export function formatText(raw: string): Span[] {
  const text = stripBidi(raw);
  const out: Span[] = [];
  // Nothing that could be code or a spoiler: the common case.
  if (!text.includes('`') && !text.includes(BAR)) {
    inline(text, out);
    return out;
  }
  const list = pieces(text);
  let spoilers = 0;
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (p.kind === 'pre') {
      const body = p.text.replace(/^[^\S\n]*\n/, '').replace(/\n[^\S\n]*$/, '');
      // (Only spaces and line breaks between the fences: shown as typed.)
      out.push({ text: body || p.text, pre: true });
    } else if (p.kind === 'code') out.push({ text: p.text, code: true });
    else if (p.kind === 'sp') {
      const inner: Span[] = [];
      withCode(p.text, inner);
      const n = spoilers++;
      for (const s of inner) out.push({ ...s, sp: n });
    } else {
      let t = p.text;
      // The block is drawn as a block: its own line breaks would add empty lines.
      if (list[i - 1]?.kind === 'pre') t = t.replace(/^\n/, '');
      if (list[i + 1]?.kind === 'pre') t = t.replace(/\n$/, '');
      if (t) inline(t, out);
    }
  }
  return out;
}

/**
 * The links of a message as a list (the chat's "Links"): what the chat itself
 * draws as a link, so nothing inside code, and nothing inside a spoiler (a
 * list must not show what the message hides).
 */
export function linksOf(text: string): string[] {
  const out: string[] = [];
  for (const p of formatText(text)) if (p.href && p.sp === undefined) out.push(p.href);
  return out;
}

/**
 * The text without its formatting markers (`*bold*` -> `bold`), for places
 * that show one plain line: the chat list, reply quotes, notifications.
 * Same parser as `formatText`, so what is plain there keeps its characters.
 * A spoiler is not shown there: each one becomes SPOILER_MASK.
 */
export function plainText(raw: string): string {
  const text = stripBidi(raw);
  if (!/[*_~`|[]/.test(text)) return text;
  let out = '';
  let last = -1;
  for (const p of formatText(text)) {
    if (p.sp === undefined) out += p.pre && out && !out.endsWith('\n') ? `\n${p.text}` : p.text;
    else if (p.sp !== last) out += SPOILER_MASK;
    last = p.sp ?? -1;
  }
  return out;
}
