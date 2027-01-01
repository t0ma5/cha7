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

const TLD_SET = new Set(TLDS.split('|'));

// What linkify looks for: an http(s) URL, or a bare address (labels joined by
// dots, ending in one of TLDS, then an optional path). Both start at a word's
// start, so `xhttps://…` stays text. Found by one walk over the text
// (urlsIn) and not by one pattern with both in it: a pattern that tries every
// number of labels from every label's start takes time with the square of the
// text's length (`a.a.a.a.…`), and one message must never take that long.
const HTTP_AT = new RegExp(String.raw`https?:\/\/[^\s<>"'` + '`' + ']+', 'iy');
const PATH_AT = new RegExp(String.raw`[/?#][^\s<>"'` + '`' + ']*', 'y');
/** The longest a label between two dots may be. */
const LABEL_MAX = 63;

const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
const isWord = (c: number) => isAlnum(c) || c === 95;
const isLabel = (c: number) => isAlnum(c) || c === 45;

/**
 * A bare address that starts at `s` (a letter or digit at a word's start):
 * where its last ending in TLDS ends, the path not counted. No address: a
 * negative number, -1 minus the next place one could start at. Every label
 * walked over here could only lead to the same end, so none is tried again.
 */
function bareEnd(text: string, s: number): number {
  const n = text.length;
  let at = s;
  let end = -1;
  for (;;) {
    let e = at;
    while (e < n && e - at <= LABEL_MAX && isLabel(text.charCodeAt(e))) e++;
    const len = e - at;
    const whole = len <= LABEL_MAX && (e >= n || !isLabel(text.charCodeAt(e)));
    if (at > s && whole && TLD_SET.has(text.slice(at, e).toLowerCase())) end = e;
    // A label and its dot: the address may go on.
    if (!whole || len === 0 || text[e] !== '.' || !isAlnum(text.charCodeAt(at)) || !isAlnum(text.charCodeAt(e - 1))) break;
    at = e + 1;
  }
  if (end >= 0) return end;
  return -1 - (at > s ? at : s + 1);
}

/** Every URL and bare address in the text, in order, none overlapping: [start, end). */
function urlsIn(text: string): [number, number][] {
  const out: [number, number][] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (!isAlnum(c) || (i > 0 && isWord(text.charCodeAt(i - 1)))) {
      i++;
      continue;
    }
    if (c === 104 || c === 72) {
      HTTP_AT.lastIndex = i;
      const m = HTTP_AT.exec(text);
      if (m) {
        out.push([i, i + m[0].length]);
        i += m[0].length;
        continue;
      }
    }
    let end = bareEnd(text, i);
    if (end < 0) {
      i = -1 - end;
      continue;
    }
    PATH_AT.lastIndex = end;
    const path = PATH_AT.exec(text);
    if (path) end += path[0].length;
    out.push([i, end]);
    i = end;
  }
  return out;
}

/**
 * Punctuation that ends a sentence far more often than it ends a URL. `*` and
 * `~` too: after a link they close Markdown (`**https://a.example**`).
 */
const TRAILING = `.,;:!?'"»”’]}*~`;

/** Trims punctuation that belongs to the sentence, keeping balanced brackets. (One walk from the end: never a pattern tried from every character.) */
export function trimUrl(raw: string): string {
  let end = raw.length;
  while (end > 0 && TRAILING.includes(raw[end - 1])) end--;
  if (end > 0 && raw[end - 1] === ')') {
    let open = 0;
    let close = 0;
    for (let i = 0; i < end; i++) {
      const c = raw.charCodeAt(i);
      if (c === 40) open++;
      else if (c === 41) close++;
    }
    // A closing parenthesis with its opening one belongs to the URL.
    while (end > 0 && raw[end - 1] === ')' && open < close) {
      end--;
      close--;
    }
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

/**
 * Line breaks, with the white space around them, as one space each (a text
 * of several lines as one line). White space with no line break in it stays.
 */
export const joinLines = (text: string): string => text.replace(/\s+/g, (w) => (w.includes('\n') ? ' ' : w));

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

/**
 * A letter that could be part of the name next to it, but not of a bare
 * address here (only plain letters are): `españa.com` must not become a link
 * to `a.com`, another site. It stays text; with https:// it is a link. (Not
 * every script: Chinese or Japanese is written right up to an address. And of
 * the marks only accents, not the one behind an emoji.)
 */
const NAME_LETTER = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\u0300-\u036F]/u;

/** Splits text into plain runs and http(s) links, preserving everything else (but see stripBidi). */
export function linkify(raw: string): TextPart[] {
  const text = stripBidi(raw);
  const parts: TextPart[] = [];
  let at = 0;
  for (const [start, end] of urlsIn(text)) {
    const shown = trimUrl(text.slice(start, end));
    const bare = !/^https?:\/\//i.test(shown);
    if (bare) {
      // Part of an email, a path or a longer word (no lookbehind: old iOS can't parse it).
      const before = start > 0 ? text[start - 1] : '';
      if (/[@./\\\w-]/.test(before) || NAME_LETTER.test(before)) continue;
      if (NAME_LETTER.test(text[start + shown.length] ?? '')) continue;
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

/** A shown link longer than this is cut in the middle (cutLink). */
export const LINK_MAX = 48;
/** How much of a long last part (a path segment, a query) is kept at the end. */
const LINK_TAIL = 16;
/** A first path segment longer than this is not kept at the start. */
const LINK_SEG = 24;

/**
 * A long shown link (after shortLink) as start … end: the host and the first
 * path segment, `…`, and the last path segment (or the end of the query), so
 * `example.com/very/long/path/to/article-name` reads
 * `example.com/very/…/article-name`. The host is never cut: it says where
 * the link goes. A link that is short enough, or has nothing to leave out, is
 * returned as it is. Only what is drawn: the link opens the whole address.
 */
export function cutLink(shown: string, max: number = LINK_MAX): string {
  const s = shown;
  if (s.length <= max) return s;
  const firstOf = (from: number) => {
    const i = s.slice(from).search(/[/?#]/);
    return i < 0 ? s.length : from + i;
  };
  const hostEnd = firstOf(0);
  // The start: the host, and the first path segment when it is short.
  let head = hostEnd;
  if (s[hostEnd] === '/') {
    const segEnd = firstOf(hostEnd + 1);
    if (segEnd > hostEnd + 1 && segEnd - hostEnd - 1 <= LINK_SEG) head = segEnd;
  }
  // The end: the last path segment, or the last characters of a query, a hash or a very long segment.
  const q = s.slice(hostEnd).search(/[?#]/);
  let tail: number;
  if (q >= 0) tail = s.length - LINK_TAIL;
  else {
    tail = s.lastIndexOf('/', s.length - 2);
    if (tail < hostEnd || s.length - tail > LINK_SEG + 1) tail = s.length - LINK_TAIL;
  }
  // Not between the two halves of one character (an emoji in a path).
  const c = s.charCodeAt(tail);
  if (c >= 0xdc00 && c <= 0xdfff) tail++;
  // The `/`, `?` or `#` after the start stays, so it reads `host/first/…/last`.
  if (head < s.length && '/?#'.includes(s[head])) head++;
  if (tail <= head) return s;
  const out = `${s.slice(0, head)}…${s.slice(tail)}`;
  return out.length < s.length ? out : s;
}

// ---------- Site labels: a well-known link as "Site · what" ----------
//
// Made from the address alone: nothing is fetched. A label hides the address,
// so the rules are strict: the host must be exactly one of the site's own
// (never "ends with" or "contains": evil-x.com and x.com.example are not X),
// and a name taken from the path must be plain letters, digits, `.`, `_`, `-`
// (so an address can't put words of its own into a label). Anything else gets
// no label and is shown as its address.

const NAME_RE = /^[A-Za-z0-9._-]{1,30}$/;
const name = (s: string | undefined): string | null => (s !== undefined && NAME_RE.test(s) ? s : null);
/** `@name` in a path, as the name. */
const atName = (s: string | undefined): string | null => (s?.startsWith('@') ? name(s.slice(1)) : null);
/** What a site calls a video, a post, a song: the one thing that tells two such links apart, so the label shows it. */
const code = (site: string, s: string | null | undefined): string | null => (s && /^[A-Za-z0-9_-]{1,40}$/.test(s) ? `${site} · ${s}` : null);
const isNum = (s: string | undefined): boolean => s !== undefined && /^[0-9]{1,25}$/.test(s);

/** First path segments that are pages of the site, not people. */
const X_PAGES = new Set(
  'home explore search notifications messages settings i login logout signup compose hashtag intent share tos privacy about jobs download account help bookmarks lists communities premium verified'.split(' '),
);
const IG_PAGES = new Set(
  'explore accounts direct reels reel p tv stories share consent emailsignup locations qr popular web_create_account about developer legal privacy terms api web graphql challenge emails press download directory login session oauth'.split(' '),
);
const GH_PAGES = new Set(
  'settings orgs organizations features pricing login logout join signup explore topics marketplace notifications sponsors about search collections trending issues pulls new apps enterprise security site contact readme codespaces account sessions users discussions dashboard events stars watching team solutions resources copilot mobile customer-stories'.split(
    ' ',
  ),
);
const SPOTIFY_KINDS = ['track', 'album', 'playlist', 'episode', 'artist', 'show'];

/**
 * A short label for a link to a well-known site (`YouTube · dQw4w9WgXcQ`,
 * `X · @user`, `GitHub · owner/repo #12`), or null when the address is not
 * one this knows for sure. Only what is drawn: the link opens the address.
 */
export function siteLabel(href: string): string | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  // `https://x.com@evil.example/` and odd ports are not the site.
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const seg = u.pathname.split('/').filter(Boolean);
  const [a, b, c, d] = seg;
  const n = seg.length;
  switch (host) {
    case 'youtu.be':
      return n === 1 ? code('YouTube', a) : null;
    case 'youtube.com':
    case 'm.youtube.com': {
      if (a === 'watch' && n === 1) return code('YouTube', u.searchParams.get('v'));
      if ((a === 'shorts' || a === 'live') && n === 2) return code('YouTube', b);
      if (a === 'playlist' && n === 1) return code('YouTube', u.searchParams.get('list'));
      const who = atName(a);
      return who && n <= 2 ? `YouTube · @${who}` : null;
    }
    case 'x.com':
    case 'twitter.com':
    case 'mobile.x.com':
    case 'mobile.twitter.com': {
      if (!a || !/^[A-Za-z0-9_]{1,15}$/.test(a) || X_PAGES.has(a.toLowerCase())) return null;
      return n === 1 || (b === 'status' && isNum(c)) ? `X · @${a}` : null;
    }
    case 'tiktok.com':
    case 'm.tiktok.com': {
      if (a === 't' && n === 2 && name(b)) return 'TikTok';
      const who = atName(a);
      return who && (n === 1 || (n === 3 && (b === 'video' || b === 'photo') && isNum(c))) ? `TikTok · @${who}` : null;
    }
    case 'vm.tiktok.com':
    case 'vt.tiktok.com':
      return n === 1 && name(a) ? 'TikTok' : null;
    case 'instagram.com': {
      const post = (x: string | undefined) => x === 'reel' || x === 'reels' || x === 'p';
      if (post(a)) return n === 2 ? code('Instagram', b) : null;
      if (!a || !name(a) || IG_PAGES.has(a.toLowerCase())) return null;
      if (n === 1) return `Instagram · @${a}`;
      return n === 3 && post(b) ? code('Instagram', c) : null;
    }
    case 'threads.com':
    case 'threads.net': {
      // A shared post: the address doesn't say whose.
      if (a === 'share') return n === 2 ? code('Threads', b) : null;
      const who = atName(a);
      return who && (n === 1 || (n === 3 && b === 'post' && name(c))) ? `Threads · @${who}` : null;
    }
    case 'imdb.com':
    case 'm.imdb.com': {
      // imdb.com/title/tt38973703/ (a film or a show), imdb.com/name/nm0000123/ (a person).
      if (a === 'title' && n <= 3 && b && /^tt[0-9]{5,10}$/.test(b)) return code('IMDb', b);
      if (a === 'name' && n <= 3 && b && /^nm[0-9]{5,10}$/.test(b)) return code('IMDb', b);
      return null;
    }
    case 'open.spotify.com': {
      // open.spotify.com/intl-es/track/…: the language is not part of the page.
      const s = a && /^intl-[a-z]{2}$/.test(a) ? seg.slice(1) : seg;
      return s.length === 2 && SPOTIFY_KINDS.includes(s[0]) ? code('Spotify', s[1]) : null;
    }
    case 'github.com': {
      if (!a || !/^[A-Za-z0-9-]{1,39}$/.test(a) || GH_PAGES.has(a.toLowerCase())) return null;
      if (!b || !/^[A-Za-z0-9._-]{1,40}$/.test(b) || /^\.+$/.test(b)) return null;
      if (n === 2) return `GitHub · ${a}/${b}`;
      // A file, a branch, a commit: no label, the address says which.
      return n === 4 && (c === 'issues' || c === 'pull' || c === 'discussions') && d !== undefined && /^[0-9]{1,9}$/.test(d) ? `GitHub · ${a}/${b} #${d}` : null;
    }
    case 'google.com':
      return a === 'maps' ? 'Maps' : null;
    case 'goo.gl':
      return a === 'maps' && n === 2 && name(b) ? 'Maps' : null;
    case 'maps.google.com':
    case 'maps.apple.com':
    case 'maps.app.goo.gl':
      return 'Maps';
    case 'reddit.com':
    case 'old.reddit.com':
    case 'new.reddit.com': {
      if (a === 'r' && b && /^[A-Za-z0-9_]{2,21}$/.test(b)) return `Reddit · r/${b}`;
      if ((a === 'user' || a === 'u') && b && /^[A-Za-z0-9_-]{3,20}$/.test(b)) return `Reddit · u/${b}`;
      return null;
    }
  }
  return null;
}

/**
 * How a link whose text is its own address is drawn: the site's label when
 * the site is a known one, else the address short (shortLink) and, when it
 * is long, cut in the middle (cutLink).
 */
export const shownLink = (text: string, href: string): string => siteLabel(href) ?? cutLink(shortLink(text));

/**
 * One plain line (a reply quote, the chat list) with its links drawn as in a
 * bubble (shownLink). `cut`: the line may have been cut short; a link that
 * runs to its end may then be half an address, so it gets no site label, only
 * the short form. Only what is drawn: the stored line stays whole.
 */
export function shortLinks(line: string, cut = false): string {
  if (!line.includes('.')) return line;
  const parts = linkify(line);
  let out = '';
  parts.forEach((p, i) => {
    if (p.kind !== 'link') out += p.text;
    else if (i < parts.length - 1 || (!cut && !p.text.endsWith('…'))) out += shownLink(p.text, p.href);
    else {
      const cut = p.text.endsWith('…') ? '…' : '';
      out += cutLink(shortLink(cut ? p.text.slice(0, -1) : p.text)) + cut;
    }
  });
  return out;
}

// ---------- Big emoji: a message that is only one emoji ----------

/**
 * One emoji: a flag (two regional letters), a keycap (1️⃣ #️⃣), or a picture
 * with its skin tone, its tag letters (the flag of Scotland) and the pictures
 * joined to it (a family, a profession). Built at run time: a browser that
 * does not know these Unicode classes gets no big emoji instead of an error.
 */
const EMOJI = ((): { one: RegExp; all: RegExp; shown: RegExp } | null => {
  try {
    const pic = String.raw`\p{Extended_Pictographic}(?:️|[\u{1F3FB}-\u{1F3FF}])?`;
    const one =
      String.raw`[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]️?⃣|` + pic + String.raw`(?:[\u{E0020}-\u{E007E}]+\u{E007F})?(?:‍` + pic + `){0,7}`;
    return {
      one: new RegExp(`^(?:${one})$`, 'u'),
      all: new RegExp(one, 'gu'),
      // Drawn as a picture, not as a text sign: © ™ ↔ and a bare ☺ or ❤ stay small.
      shown: new RegExp(String.raw`\p{Emoji_Presentation}|️|⃣`, 'u'),
    };
  } catch {
    return null;
  }
})();
/** A longer text is never "only one emoji" (the longest, a family of seven, is far shorter). */
const EMOJI_MAX_TEXT = 120;
let graphemes: Intl.Segmenter | null | undefined;

/**
 * 1 when a text is nothing but one emoji (spaces and line breaks around it
 * allowed), else 0. Such a message is drawn large; two or three emoji are
 * ordinary text (large, they read as shouting and fill the screen).
 * An emoji with a skin tone, a joined one (a family), a flag and a keycap
 * count as one each; a digit or `#` alone is text. Counted by what the
 * browser takes for one character (Intl.Segmenter); without it (`segment`
 * false: old Firefox, and the tests) by the pattern above.
 */
export function bigEmoji(raw: string, segment = true): number {
  if (!EMOJI || !raw || raw.length > EMOJI_MAX_TEXT) return 0;
  const s = stripBidi(raw).replace(/\s+/g, '');
  // Any letter: text (the common case, answered at once).
  if (!s || /\p{L}/u.test(s)) return 0;
  let parts: string[];
  if (graphemes === undefined) graphemes = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  if (segment && graphemes) parts = Array.from(graphemes.segment(s), (x) => x.segment);
  else {
    parts = s.match(EMOJI.all) ?? [];
    if (parts.join('') !== s) return 0;
  }
  if (parts.length !== 1) return 0;
  const { one, shown } = EMOJI;
  return one.test(parts[0]) && shown.test(parts[0]) ? 1 : 0;
}

// ---------- Link cleaning (trackers, AMP) ----------
//
// Links in a message lose known tracking parameters and AMP wrappers before
// they are sent. Only parameters that are always trackers go: the rest of a
// query is often the page itself (?v= on YouTube, ?q= in a search), so it
// stays. Everything else, in the link and around it, is left exactly as typed:
// a tracker that stays is a small loss, a link that no longer works a big one.

/** Parameters that only ever track (any site). */
const TRACKERS = new Set([
  'fbclid', 'gclid', 'gclsrc', 'gbraid', 'wbraid', 'dclid', 'msclkid', 'twclid', 'ttclid', 'li_fat_id', 'yclid',
  'igshid', 'igsh', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'mkt_tok', 'oly_anon_id', 'oly_enc_id', 'vero_id',
  'ref_src', 'ref_url', 'amp_js_v', 'amp_gsa', 'usqp',
]);
/** Parameters that ask for the AMP copy of a page, but only with these values (`?outputType=pdf` and `?amp=fender` are the page's own). */
const AMP_FLAGS: Record<string, RegExp> = { amp: /^(?:1|true|yes|amp)?$/i, outputtype: /^amp$/i };
/**
 * Sites with a domain per country (google.de, amazon.co.uk, google.com.br):
 * the name, then one ending of the kinds countries use (`de`, `com`, `co.uk`,
 * `com.br`) and nothing after it. So `google.scam.com` and
 * `amazon.com.scam.net` are not Google or Amazon: only the real domain counts,
 * never a look-alike that has the name in front of someone else's.
 */
const countrySite = (name: string) => new RegExp(String.raw`(^|\.)${name}\.(?:[a-z]{2,3}|(?:co|com)\.[a-z]{2})$`);
const GOOGLE = countrySite('google');
const AMAZON = countrySite('amazon');

/** Parameters that track on these sites only (elsewhere they may mean something). */
const SITE_TRACKERS: [RegExp, string[]][] = [
  [/(^|\.)(youtube\.com|youtu\.be)$/, ['si', 'feature', 'pp']],
  [/(^|\.)spotify\.com$/, ['si', 'context']],
  [/(^|\.)(twitter\.com|x\.com)$/, ['s', 't']],
  [/(^|\.)imdb\.com$/, ['ref_']],
  [/(^|\.)instagram\.com$/, ['cnvx']],
  [/(^|\.)tiktok\.com$/, ['_r', '_t', 'is_from_webapp', 'sender_device', 'sender_web_id', 'is_copy_url', 'u_code', 'tt_from', 'share_app_id', 'share_link_id', 'social_share_type', 'ug_btm', 'web_id']],
  [AMAZON, ['tag', 'ref', 'ref_', 'pf_rd_p', 'pf_rd_r', 'pd_rd_r', 'pd_rd_w', 'pd_rd_wg', 'psc', 'linkcode', 'th']],
];
/**
 * A post, reel or story on Instagram. Not its other pages (a search, a login, a place), and not a person's: their
 * address looks like any page's (`/nasa`, `/consent`), so there only the known trackers go.
 */
function igPost(path: string): boolean {
  const seg = path.split('/').filter(Boolean);
  const [a, b] = seg;
  if (a === 'share') return true;
  if (a === 'stories') return seg.length === 3 && b !== 'highlights';
  const kind = /^(?:p|reels?|tv)$/;
  return (seg.length === 2 && kind.test(a)) || (seg.length === 3 && kind.test(b) && !IG_PAGES.has(a.toLowerCase()));
}
/**
 * Links that never need their query: the post, reel or video (on TikTok also the
 * person, `/@name`) is in the path, and every parameter is share tracking (Instagram's igsh, cnvx…,
 * TikTok's sender ids, X's `?s=` / `?t=` / `?a=`, Threads' `?xmt=` / `?slof=`).
 * The whole query goes, so new tracker names are caught too. Only these pages
 * of these hosts: elsewhere on the same sites a query is the page (a search's
 * `?q=`, the address behind `l.instagram.com/?u=`). `keep`: says which photo of a post.
 */
const QUERY_FREE: { host: RegExp; path: (p: string) => boolean; keep?: string }[] = [
  { host: /^(?:www\.|m\.)?instagram\.com$/, path: igPost, keep: 'img_index' },
  { host: /^(?:www\.|m\.)?tiktok\.com$/, path: (p) => /^\/(?:@[^/]+(?:\/|$)|t\/|v\/)/.test(p) },
  { host: /^(?:vm|vt)\.tiktok\.com$/, path: () => true },
  { host: /(^|\.)(twitter\.com|x\.com)$/, path: (p) => /^\/[^/]+\/status\/\d+/.test(p) },
  { host: /(^|\.)(threads\.com|threads\.net)$/, path: (p) => /^\/(?:@[^/]+\/post|share)\//.test(p) },
];

/** The page behind an AMP wrapper (Google's /amp/s/… and the ampproject cache), as it was written, or null. */
function unwrapAmp(u: URL, href: string): string | null {
  const host = u.hostname.toLowerCase();
  const path = href.replace(/^https?:\/\/[^/?#]*/i, '');
  let rest: string | null = null;
  if (GOOGLE.test(host)) rest = /^\/amp\/s\/(.+)$/.exec(path)?.[1] ?? null;
  else if (host.endsWith('.cdn.ampproject.org')) rest = /^\/[a-z]\/s\/(.+)$/.exec(path)?.[1] ?? null;
  if (!rest) return null;
  return `https://${rest}`;
}

/** One side of `name=value`, decoded; as it is when it can't be. */
const decoded = (x: string): string => {
  try {
    return decodeURIComponent(x.replace(/\+/g, ' '));
  } catch {
    return x;
  }
};

/**
 * One link without trackers and AMP, or null if nothing changes. The
 * parameters that go are cut out of the address as it was written: put
 * together anew, the others would change too (`%20` to `+`, `?flag` to
 * `?flag=`), and some sites, or a signed address, then say no.
 */
export function cleanUrl(href: string): string | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  let from = href;
  const inner = unwrapAmp(u, href);
  if (inner) {
    try {
      u = new URL(inner);
    } catch {
      return null;
    }
    // Behind a wrapper it surely is the AMP copy, so …/amp is the page itself. On any other link /amp may be the
    // page's own name (wikipedia.org/wiki/Amp, a project called amp) and stays.
    from = inner.replace(/^(https:\/\/[^/?#]+(?:\/[^?#]*)?)\/amp\/?(?=[?#]|$)/i, '$1/');
  }
  const hashAt = from.indexOf('#');
  const hash = hashAt < 0 ? '' : from.slice(hashAt);
  const main = hashAt < 0 ? from : from.slice(0, hashAt);
  const queryAt = main.indexOf('?');
  if (queryAt < 0) return inner ? from : null;

  const host = u.hostname.toLowerCase();
  const site = SITE_TRACKERS.filter(([re]) => re.test(host)).flatMap(([, names]) => names);
  const free = QUERY_FREE.find((x) => x.host.test(host) && x.path(u.pathname));
  const goes = (part: string): boolean => {
    // (`&amp;` instead of `&`: copied out of a page's source.)
    const p = part.replace(/^amp;/i, '');
    const eq = p.indexOf('=');
    const k = decoded(eq < 0 ? p : p.slice(0, eq)).toLowerCase();
    if (free) return k !== free.keep;
    return k.startsWith('utm_') || TRACKERS.has(k) || site.includes(k) || (Object.hasOwn(AMP_FLAGS, k) && AMP_FLAGS[k].test(eq < 0 ? '' : decoded(p.slice(eq + 1))));
  };
  const parts = main.slice(queryAt + 1).split('&');
  const kept = parts.filter((p) => !goes(p));
  if (kept.length === parts.length) return inner ? from : null;
  // (The first one left may have come behind an `&amp;`.)
  const query = kept.join('&').replace(/^amp;/i, '');
  return main.slice(0, queryAt) + (query ? `?${query}` : '') + hash;
}

/** What ends an address inside a run without spaces: the end of `[text](…`, of a spoiler, the next address. */
const URL_STOP = /\]\(|\|\||[,;]https?:\/\//i;
/**
 * Where the address at the start of `run` ends. A run has no spaces, but it
 * can hold more than one address (`[a](https://…)[b](https://…)`): a tracker's
 * value must not take what follows along. `cell`: in a table's row, a `|` ends it.
 */
function addressEnd(run: string, cell: boolean): number {
  let end = run.length;
  const stop = run.search(URL_STOP);
  if (stop >= 0) end = stop;
  if (cell) {
    const bar = run.indexOf('|');
    if (bar >= 0 && bar < end) end = bar;
  }
  let open = 0;
  for (let i = 0; i < end; i++) {
    const c = run.charCodeAt(i);
    if (c === 40) open++;
    else if (c === 41 && --open < 0) end = i;
  }
  return trimUrl(run.slice(0, end)).length;
}

/** The text with every link cleaned of trackers (see cleanUrl). Text around links is untouched. */
export function cleanLinks(text: string): string {
  let out = '';
  let changed = false;
  /** Is what comes next in a table's row (a line that starts with `|`)? */
  let cell = false;
  let fresh = true;
  const see = (s: string) => {
    const nl = s.lastIndexOf('\n');
    if (nl >= 0) fresh = true;
    const line = s.slice(nl + 1).trimStart();
    if (fresh && line) {
      cell = line[0] === '|';
      fresh = false;
    }
  };
  for (const p of linkify(text)) {
    if (p.kind !== 'link') {
      see(p.text);
      out += p.text;
      continue;
    }
    if (fresh) cell = fresh = false;
    let run = p.text;
    for (;;) {
      const end = addressEnd(run, cell);
      const own = run.slice(0, end);
      const bare = !/^https?:\/\//i.test(own);
      const clean = own ? cleanUrl(bare ? `https://${own}` : own) : null;
      if (clean === null) out += own;
      else {
        changed = true;
        // A link typed without https:// stays without it.
        out += bare ? clean.replace(/^https:\/\//i, '') : clean;
      }
      // Another address in the same run.
      const rest = run.slice(end);
      const next = rest.search(/https?:\/\//i);
      if (next < 0) {
        out += rest;
        break;
      }
      out += rest.slice(0, next);
      run = rest.slice(next);
      // (Nothing of an address in it: no step forward would be made.)
      if (addressEnd(run, cell) === 0) {
        out += run;
        break;
      }
    }
  }
  return changed ? out : text;
}
