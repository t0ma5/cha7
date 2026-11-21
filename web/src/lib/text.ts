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

/** Splits text into plain runs and http(s) links, preserving everything else. */
export function linkify(text: string): TextPart[] {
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
  const all = QUERY_FREE.test(host);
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
