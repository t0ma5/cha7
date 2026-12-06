// Message text helpers: links. Pure, so they can be tested in node.
// (Formatting, Markdown, is in markdown.ts.)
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

/**
 * Punctuation that ends a sentence far more often than it ends a URL. `*` and
 * `~` too: after a link they close Markdown (`**https://a.example**`).
 */
const TRAILING = /[.,;:!?'"»”’\]}*~]+$/u;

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

/**
 * How a link is shown: without `https://`, `http://` and `www.`, and without
 * a lone `/` at the end, as browsers' address bars show it
 * (`https://www.tiktok.com/@x` reads `tiktok.com/@x`). Only what is drawn:
 * the message keeps the full address and the link opens it (taking these off
 * the address itself could break it: a bare address opens as https://,
 * `www.` and the bare domain can be different sites, and a bare address with
 * an uncommon ending isn't a link at all). `www.` stays when nothing with a
 * dot would be left after it.
 */
export function shortLink(text: string): string {
  let s = text.replace(/^https?:\/\//i, '');
  if (/^www\.[^/?#]*\./i.test(s)) s = s.slice(4);
  s = s.replace(/^([^/?#]+)\/$/, '$1');
  return s || text;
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
