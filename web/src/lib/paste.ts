// Pasted formatted text (copied from a web page, e.g. an AI's reply) as
// Markdown, so its formatting is kept in the message.
//
// A page puts two things on the clipboard: plain text (no markers: the bold
// is just gone) and HTML. The HTML is parsed into a document that is never
// shown or attached (DOMParser: no script runs, nothing loads), read as a
// tree, and written out as Markdown text. No HTML is ever inserted anywhere.
// Only tags count (strong, em, code, h1…): a style="font-weight" does not,
// or code copied from an editor would come out full of stars.

import { joinLines } from './text.ts';

/** The part of a DOM node that is read here (so a test can hand in a plain object). */
export interface HNode {
  nodeType: number;
  nodeName: string;
  childNodes: ArrayLike<HNode>;
  textContent: string | null;
  getAttribute?(name: string): string | null;
}

/** Larger HTML is not read (the plain text is pasted). */
const MAX_HTML = 2_000_000;

const SKIP = new Set(['SCRIPT', 'STYLE', 'HEAD', 'TITLE', 'META', 'LINK', 'BUTTON', 'SVG', 'TEMPLATE', 'NOSCRIPT', 'SELECT', 'TEXTAREA', 'IFRAME', 'OBJECT', 'VIDEO', 'AUDIO', 'CANVAS']);
/** Tags that are formatting: with none of them in the HTML, the plain text is pasted as always. */
const FORMAT = new Set(['STRONG', 'B', 'EM', 'I', 'DEL', 'S', 'STRIKE', 'CODE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'BLOCKQUOTE', 'TABLE', 'HR']);
/** Blocks that are a paragraph of their own (an empty line around them). */
const HEADING_RE = /^H([1-6])$/;
/** Containers that only start a new line. */
const LINE = new Set(['DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY', 'LI', 'DL', 'DT', 'DD', 'FORM', 'ADDRESS', 'BODY', 'HTML', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'TD', 'TH', 'CENTER']);

/** What is already switched on around a node (bold inside bold adds nothing). */
interface Cx {
  b?: boolean;
  i?: boolean;
  s?: boolean;
}

const tag = (n: HNode) => (n.nodeType === 1 ? n.nodeName.toUpperCase() : '');
const kids = (n: HNode): HNode[] => Array.from(n.childNodes);
const attr = (n: HNode, name: string) => n.getAttribute?.(name) ?? null;
const LINK_RE = /^(?:https?:\/\/|mailto:)/i;
/** Google Docs wraps everything it copies in <b style="font-weight:normal">. */
const notBold = (n: HNode) => /font-weight:\s*(?:normal|400)/i.test(attr(n, 'style') ?? '');
const isCheckbox = (n: HNode) => tag(n) === 'INPUT' && (attr(n, 'type') ?? '').toLowerCase() === 'checkbox';

function hasFormat(n: HNode): boolean {
  for (const c of kids(n)) {
    const t = tag(c);
    if (!t || SKIP.has(t)) continue;
    if (FORMAT.has(t) && !(t === 'B' && notBold(c))) return true;
    if (t === 'A' && LINK_RE.test(attr(c, 'href') ?? '')) return true;
    if (isCheckbox(c)) return true;
    if (hasFormat(c)) return true;
  }
  return false;
}

/** Text as HTML shows it: runs of white space are one space. */
const squash = (s: string) => s.replace(/[ \t\r\n\f]+/g, ' ');
/** Lines without spaces at their ends, and no double spaces. */
const tidy = (s: string) =>
  s
    .split('\n')
    .map((l) => l.replace(/ {2,}/g, ' ').trim())
    .join('\n')
    .trim();
const oneLine = (s: string) => tidy(s).replace(/\n+/g, ' ');

/** `**x**`, with the white space around x left outside the marks (they must touch the word), line by line. */
function wrap(mark: string, inner: string): string {
  if (!inner.trim()) return inner;
  if (inner.includes('\n')) return inner.split('\n').map((l) => wrap(mark, l)).join('\n');
  const core = inner.trim();
  const lead = inner.slice(0, inner.length - inner.trimStart().length);
  const trail = inner.slice(inner.trimEnd().length);
  return `${lead}${mark}${core}${mark}${trail}`;
}

/** The longest run of `ch` in the text. */
function longestRun(s: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of s) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

function codeSpan(raw: string): string {
  const t = joinLines(raw);
  if (!t.trim()) return t;
  const ticks = '`'.repeat(longestRun(t, '`') + 1);
  const pad = t.startsWith('`') || t.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${t}${pad}${ticks}`;
}

function link(n: HNode, cx: Cx): string {
  const href = (attr(n, 'href') ?? '').trim();
  const label = oneLine(inlineMd(n, cx));
  if (!LINK_RE.test(href) || !label) return label;
  const same = (x: string) => x.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  if (same(label) === same(href)) return href;
  const dest = href.replace(/[\s()<>]/g, (c) => encodeURIComponent(c).replace(/\(/g, '%28').replace(/\)/g, '%29'));
  return `[${label.replace(/[[\]]/g, '\\$&')}](${dest})`;
}

/** The children of a node as one run of text with its marks. */
function inlineMd(n: HNode, cx: Cx): string {
  let out = '';
  for (const c of kids(n)) {
    if (c.nodeType === 3) {
      out += squash(c.textContent ?? '');
      continue;
    }
    const t = tag(c);
    if (!t || SKIP.has(t)) continue;
    if (t === 'BR') out += '\n';
    else if (t === 'STRONG' || t === 'B') out += cx.b || notBold(c) ? inlineMd(c, cx) : wrap('**', inlineMd(c, { ...cx, b: true }));
    else if (t === 'EM' || t === 'I') out += cx.i ? inlineMd(c, cx) : wrap('*', inlineMd(c, { ...cx, i: true }));
    else if (t === 'DEL' || t === 'S' || t === 'STRIKE') out += cx.s ? inlineMd(c, cx) : wrap('~~', inlineMd(c, { ...cx, s: true }));
    else if (t === 'CODE' || t === 'KBD' || t === 'SAMP' || t === 'TT' || t === 'PRE') out += codeSpan(c.textContent ?? '');
    else if (t === 'A') out += link(c, cx);
    else if (t === 'IMG') out += squash(attr(c, 'alt') ?? '');
    else if (t === 'INPUT') out += isCheckbox(c) ? (attr(c, 'checked') !== null ? '[x] ' : '[ ] ') : '';
    else out += inlineMd(c, cx);
  }
  return out;
}

/** A code block: the text of its <code> (a page may put a title bar and a Copy button around it), fenced. */
function fence(pre: HNode): string {
  const find = (n: HNode): HNode | null => {
    for (const c of kids(n)) {
      if (tag(c) === 'CODE') return c;
      const deep = find(c);
      if (deep) return deep;
    }
    return null;
  };
  const code = find(pre);
  const text = ((code ?? pre).textContent ?? '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
  if (!text.trim()) return '';
  const lang = /(?:^|\s)lang(?:uage)?-([\w+#.-]+)/.exec(`${attr(code ?? pre, 'class') ?? ''} ${attr(pre, 'class') ?? ''}`)?.[1] ?? '';
  const ticks = '`'.repeat(Math.max(3, longestRun(text, '`') + 1));
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

const prefix = (md: string, first: string, rest: string) =>
  md
    .split('\n')
    .map((l, k) => (k === 0 ? first + l : l ? rest + l : l))
    .join('\n');

function list(n: HNode, cx: Cx): string {
  const ordered = tag(n) === 'OL';
  let num = parseInt(attr(n, 'start') ?? '', 10);
  if (!Number.isFinite(num)) num = 1;
  const out: string[] = [];
  for (const li of kids(n)) {
    if (tag(li) !== 'LI') continue;
    const body = blockMd(li, cx, true);
    if (!body) continue;
    const mark = ordered ? `${num++}. ` : '- ';
    out.push(prefix(body, mark, ' '.repeat(mark.length)));
  }
  return out.join('\n');
}

function table(n: HNode, cx: Cx): string {
  const rows: string[][] = [];
  const aligns: string[] = [];
  const walk = (p: HNode) => {
    for (const c of kids(p)) {
      const t = tag(c);
      if (t === 'TR') {
        const cells = kids(c).filter((x) => tag(x) === 'TD' || tag(x) === 'TH');
        if (!rows.length) {
          for (const x of cells) {
            const a = `${attr(x, 'align') ?? ''} ${/text-align:\s*(\w+)/i.exec(attr(x, 'style') ?? '')?.[1] ?? ''}`.toLowerCase();
            aligns.push(a.includes('center') ? ':-:' : a.includes('right') ? '--:' : '---');
          }
        }
        rows.push(cells.map((x) => oneLine(inlineMd(x, cx)).replace(/\|/g, '\\|')));
      } else if (t === 'THEAD' || t === 'TBODY' || t === 'TFOOT') walk(c);
    }
  };
  walk(n);
  if (!rows.length || !aligns.length) return '';
  const row = (cells: string[]) => `| ${aligns.map((_, k) => cells[k] ?? '').join(' | ')} |`;
  return [row(rows[0]), `| ${aligns.join(' | ')} |`, ...rows.slice(1).map(row)].join('\n');
}

const BLOCKS = new Set(['P', 'DIV', 'UL', 'OL', 'LI', 'PRE', 'BLOCKQUOTE', 'TABLE', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
/** Does a node hold a block somewhere inside? (A <span> or Google Docs' <b> around paragraphs is a container, not text.) */
function hasBlock(n: HNode): boolean {
  for (const c of kids(n)) {
    const t = tag(c);
    if (t && !SKIP.has(t) && (BLOCKS.has(t) || hasBlock(c))) return true;
  }
  return false;
}

/**
 * The children of a node as blocks: paragraphs an empty line apart, plain
 * containers a line apart. `tight`: inside a list item, where a nested list
 * follows its item's text on the next line.
 */
function blockMd(n: HNode, cx: Cx, tight = false): string {
  let out = '';
  /** Line breaks owed after the last piece. */
  let gap = 0;
  let cur = '';
  const emit = (text: string, g: number) => {
    if (!text) return;
    if (out) out += '\n'.repeat(Math.max(gap, g));
    out += text;
    gap = g;
  };
  const flush = () => {
    emit(tidy(cur), 1);
    cur = '';
  };
  for (const c of kids(n)) {
    if (c.nodeType === 3) {
      cur += squash(c.textContent ?? '');
      continue;
    }
    const t = tag(c);
    if (!t || SKIP.has(t)) continue;
    const h = HEADING_RE.exec(t);
    let block: string | null = null;
    let g = 2;
    if (h) {
      // A heading is bold already.
      const title = oneLine(inlineMd(c, { ...cx, b: true }));
      block = title ? `${'#'.repeat(Number(h[1]))} ${title}` : '';
    } else if (t === 'P') block = blockMd(c, cx);
    else if (t === 'HR') block = '---';
    else if (t === 'PRE') block = fence(c);
    else if (t === 'BLOCKQUOTE') {
      const inner = blockMd(c, cx);
      block = inner ? prefix(inner, '> ', '> ').replace(/^$/gm, '>') : '';
    } else if (t === 'UL' || t === 'OL') {
      block = list(c, cx);
      if (tight) g = 1;
    } else if (t === 'TABLE') block = table(c, cx);
    else if (LINE.has(t) || (t !== 'A' && t !== 'CODE' && hasBlock(c))) {
      block = blockMd(c, cx);
      g = 1;
    }
    if (block === null) {
      // Inline: part of the line being written.
      if (t === 'BR') cur += '\n';
      else cur += inlineMd({ nodeType: 1, nodeName: 'SPAN', childNodes: [c], textContent: null }, cx);
      continue;
    }
    flush();
    emit(block, g);
  }
  flush();
  return out;
}

/** The Markdown of a parsed fragment, or null when it has no formatting (the plain text is pasted then). */
export function mdFromNode(root: HNode): string | null {
  if (!hasFormat(root)) return null;
  const md = blockMd(root, {})
    .replace(/ /g, ' ')
    .trim();
  return md || null;
}

/** The clipboard's HTML as Markdown, or null: no formatting in it, too large, or no DOMParser. */
export function htmlToMarkdown(html: string): string | null {
  if (!html || html.length > MAX_HTML || typeof DOMParser === 'undefined') return null;
  try {
    return mdFromNode(new DOMParser().parseFromString(html, 'text/html').body);
  } catch {
    return null;
  }
}
