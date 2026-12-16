// Tags: `#plans` in a message's text. Pure, so it can be tested in node.
//
// A tag is `#`, then a letter (of any script), then letters, digits, `_` or
// `-`: at most TAG_MAX characters, upper and lower case the same (`#Plans` is
// `#plans`). Not a tag: `# Title` (a heading), `#1`, `C#`, a `#` inside a
// link, inline code, a code block or a spoiler. A tag is only text: it is
// sent, synced, exported and backed up like the rest of the message.

import { MAX_FORMAT_NOTE, formatText, type Block, type Span } from './markdown.ts';

/** The most characters a tag has after its `#`. */
export const TAG_MAX = 32;

/**
 * A tag in a stretch of plain text. Before the `#`: the start, or anything
 * but a letter, a digit, `_`, `#`, `&` or `/` (so `C#`, `a#b`, `##x`, `&#39;`
 * and `/#top` are no tags). The name ends on a letter or digit (`#plans-` is
 * `#plans` and a hyphen), and a longer word is no tag at all.
 */
const TAG_SRC = `(^|[^\\p{L}\\p{N}\\p{M}_#&/])#(\\p{L}(?:[\\p{L}\\p{N}\\p{M}_-]{0,${TAG_MAX - 2}}[\\p{L}\\p{N}\\p{M}_])?)(?![\\p{L}\\p{N}\\p{M}_])`;
const tagRe = () => new RegExp(TAG_SRC, 'gu');
/** A whole string that is one tag name (no `#`). */
const NAME_RE = new RegExp(`^\\p{L}(?:[\\p{L}\\p{N}\\p{M}_-]{0,${TAG_MAX - 2}}[\\p{L}\\p{N}\\p{M}_])?$`, 'u');

/** A tag as it is compared and listed: one form of each letter, lower case. */
export const tagKey = (name: string): string => name.normalize('NFC').toLowerCase();

/** A piece of plain text: words as they are, or a tag (`text` is `#Plans`, `tag` is `plans`). */
export interface TagPart {
  text: string;
  tag?: string;
}

/**
 * A stretch of plain text (no link, no code) cut at its tags, for drawing.
 * `before`: the character right before the stretch, if it goes on from
 * another one (a `#` after a letter is no tag).
 */
export function tagParts(text: string, before = ''): TagPart[] {
  if (!text.includes('#')) return [{ text }];
  const out: TagPart[] = [];
  let at = 0;
  for (const m of text.matchAll(tagRe())) {
    const start = (m.index ?? 0) + m[1].length;
    // At the very start of the stretch: what stood before it decides.
    if (start === 0 && before && !/^[^\p{L}\p{N}\p{M}_#&/]$/u.test(before)) continue;
    if (start > at) out.push({ text: text.slice(at, start) });
    out.push({ text: `#${m[2]}`, tag: tagKey(m[2]) });
    at = start + 1 + m[2].length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out.length ? out : [{ text }];
}

/**
 * The tags of a message's text, each once, in the order they first stand in
 * it, as keys (lower case, no `#`). What the chat draws as a link, as code
 * or as a spoiler holds no tag.
 */
export function tagsOf(text: string): string[] {
  if (!text || !text.includes('#')) return [];
  const out: string[] = [];
  /** The spans of one line of blocks (a paragraph, a heading, a table cell): a `#` right after another span's letter is no tag. */
  const line = (spans: Span[]) => {
    let before = '';
    for (const p of spans) {
      if (!p.href && !p.code && p.sp === undefined && p.text.includes('#')) {
        for (const t of tagParts(p.text, before)) if (t.tag && !out.includes(t.tag)) out.push(t.tag);
      }
      before = p.text.slice(-1);
    }
  };
  const walk = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.kind === 'p' || b.kind === 'h') line(b.spans);
      else if (b.kind === 'quote') walk(b.blocks);
      else if (b.kind === 'list') for (const it of b.items) walk(it.blocks);
      else if (b.kind === 'table') for (const row of [b.head, ...b.rows]) for (const cell of row) line(cell);
    }
  };
  walk(formatText(text, MAX_FORMAT_NOTE));
  return out;
}

/** Does this text carry the tag (a key, as tagKey gives it)? */
export const hasTag = (text: string, tag: string): boolean => text.includes('#') && tagsOf(text).includes(tag);

/**
 * A search that is exactly one tag (`#plans`): its key. Null for anything
 * else (words, two tags, `#1`): that is a search for words.
 */
export function tagQuery(query: string): string | null {
  const q = query.trim();
  if (q[0] !== '#') return null;
  const name = q.slice(1);
  return NAME_RE.test(name) ? tagKey(name) : null;
}

/**
 * A label from another app (a Keep label, a front-matter tag) as a tag name:
 * spaces become `_`, what a tag can't hold goes. '' when nothing is left
 * that starts with a letter.
 */
export function tagFromLabel(label: string): string {
  let t = label.normalize('NFC').trim().replace(/^#+/, '').replace(/\s+/g, '_');
  t = t.replace(/[^\p{L}\p{N}\p{M}_-]/gu, '').replace(/^[^\p{L}]+/u, '');
  t = [...t].slice(0, TAG_MAX).join('').replace(/[-]+$/, '');
  // (Cut by code points above: a name may still be over TAG_MAX UTF-16 units.)
  while (t && !NAME_RE.test(t)) t = t.slice(0, -1);
  return t;
}
