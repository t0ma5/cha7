// Importing notes into the notes chat. Pure (no IndexedDB, no DOM), so it can
// be tested in node. Everything happens on this device: the files are read
// here; the notes then go to my other devices like any note.
//
// Formats:
// - A folder (or a .zip, or picked files) of Markdown or plain-text files:
//   Obsidian, a Joplin export, Bear, cha7's own "Export notes". Each file is
//   a note. A front-matter block (`---` … `---`) may give `title`, `date`,
//   `edited`, `tags`, `pinned`, `archived`. Pictures the note links to
//   (`![](pics/a.jpg)`, `![[a.jpg]]`) are attached when they are among the
//   picked files.
// - Google Keep, from Google Takeout (.zip): one JSON per note: title, text,
//   checklist items, labels (they become tags), pinned, archived, pictures.

import { MSG_ID_RE } from '@cha7/shared';
import { imageMime, isZip, readZip } from './importer.ts';
import { noteTitle } from './notes.ts';
import { fileBase } from './notesexport.ts';
import { tagFromLabel, tagsOf } from './tags.ts';
import { joinLines } from './text.ts';

/** A file the person picked: its path (as in the folder or the zip) and how to read it. */
export interface PickedFile {
  path: string;
  read: () => Promise<Uint8Array>;
  /** When it was last changed, if the picker says (a note without a date gets this one). */
  mtime?: number;
}

/** One note as read from a file, before it is put into the notes chat. */
export interface NoteDraft {
  /** What names it for good (where it came from): the same note imported again adds nothing twice. */
  key: string;
  /** A note cha7 exported: the id it had. It gets that id again, so it is never there twice. */
  id?: string;
  /** The note as Markdown: the title as its first line, tags as `#tags`. */
  text: string;
  /** When it was written. */
  ts: number;
  /** When it was last edited, if the file says. */
  edited?: number;
  archived?: boolean;
  /** Pinned in the other app (shown in the preview; cha7 has one pinned note, so nothing is pinned by an import). */
  pinned?: boolean;
  /** Its pictures, in order. */
  images: { name: string; read: () => Promise<Uint8Array> }[];
}

export type NoteSource = 'markdown' | 'keep';

const textOf = (b: Uint8Array) => {
  const s = new TextDecoder().decode(b);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
};
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const stem = (p: string) => baseOf(p).replace(/\.[^.]+$/, '');

// ---------- Front matter ----------

/** The value of a front-matter line without its quotes. */
const unquote = (v: string) => {
  const t = v.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
};

/**
 * A line that starts as `head` says: its groups, and the rest of the line as
 * one more (what `(.*)$` at the pattern's end would give, also in that a rest
 * with a line separator in it is no match). The rest is cut off here: looked
 * for by the pattern, a line of many spaces would be walked once per space.
 */
function lineRest(head: RegExp, line: string): string[] | null {
  const m = head.exec(line);
  if (!m) return null;
  const rest = line.slice(m[0].length);
  return /[\n\r\u2028\u2029]/.test(rest) ? null : [...m, rest];
}

/**
 * A text's front-matter block (the small part of YAML notes apps write):
 * `key: value`, `key: [a, b]`, and a list under a key (`- a`). Keys are
 * lower case. `body`: the text without the block.
 */
export function parseFrontMatter(input: string): { meta: Record<string, string | string[]>; body: string } {
  const text = input.replace(/\r\n?/g, '\n');
  const meta: Record<string, string | string[]> = {};
  if (!text.startsWith('---\n')) return { meta, body: text };
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { meta, body: text };
  const after = text.indexOf('\n', end + 1);
  const tail = text.slice(end + 4, after < 0 ? undefined : after);
  if (tail.trim()) return { meta, body: text }; // a line that only starts with ---: not the end of a block
  let key = '';
  for (const line of text.slice(4, end).split('\n')) {
    const item = lineRest(/^\s*-\s+/, line);
    if (item && key) {
      const cur = meta[key];
      meta[key] = [...(Array.isArray(cur) ? cur : cur ? [cur] : []), unquote(item[1])];
      continue;
    }
    const kv = lineRest(/^([A-Za-z_][\w -]*):\s*/, line);
    if (!kv) continue;
    key = kv[1].trim().toLowerCase();
    const v = kv[2].trim();
    if (v.startsWith('[') && v.endsWith(']')) meta[key] = v.slice(1, -1).split(',').map(unquote).filter(Boolean);
    else meta[key] = unquote(v);
  }
  return { meta, body: after < 0 ? '' : text.slice(after + 1).replace(/^\n+/, '') };
}

const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? '') : (v ?? ''));
const yes = (v: string | string[] | undefined): boolean => /^(?:true|yes|on|1)$/i.test(one(v).trim());
/** A date as a file writes it (ISO, or anything Date reads; a bare number: seconds or milliseconds). 0: none. */
function dateOf(v: string | string[] | undefined): number {
  const s = one(v).trim();
  if (!s) return 0;
  if (/^\d{9,13}$/.test(s)) return s.length <= 10 ? Number(s) * 1000 : Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) && t > 0 ? t : 0;
}
/** Tags as a file lists them: a list, or one line with commas or spaces. */
function listOf(v: string | string[] | undefined): string[] {
  if (Array.isArray(v)) return v;
  return (v ?? '').split(/[,\s]+/).filter(Boolean);
}

/** The text with the labels it doesn't carry yet added as `#tags` on a last line. */
function withTags(text: string, labels: string[]): string {
  const have = new Set(tagsOf(text));
  const add: string[] = [];
  for (const l of labels) {
    const t = tagFromLabel(l);
    const key = t.normalize('NFC').toLowerCase();
    if (!t || have.has(key)) continue;
    have.add(key);
    add.push(`#${t}`);
  }
  if (!add.length) return text;
  return text ? `${text.trimEnd()}\n\n${add.join(' ')}` : add.join(' ');
}

// ---------- Markdown files ----------

/** `![alt](path)` (not a web address) and Obsidian's `![[file]]`, each on whatever line it stands. */
// As patterns they would be
//   !\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)   and   !\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]
// but a file of many `![` with no end would be walked to its end from every
// one of them. So they are read by hand, and a stretch that was walked once
// (an alt text, a link, a name) is not walked again from a later start.

/** Where the run of characters `re` (sticky) takes from `p` ends. Asked for rising `p`: a run found once is not walked again. */
function runs(text: string, re: RegExp): (p: number) => number {
  let from = 0;
  let stop = -1;
  return (p) => {
    if (p >= from && p <= stop) return stop;
    re.lastIndex = p;
    re.exec(text);
    from = p;
    stop = Math.max(p, re.lastIndex);
    return stop;
  };
}

type Take = (all: string, link: string) => string;

/** Every `![alt](link)` or `![alt](link "title")` of the text, handed to `take`; what it returns stands in its place. */
function eachMdImage(text: string, take: Take): string {
  const n = text.length;
  const altEnd = runs(text, /[^\]\n]*/y);
  const linkEnd = runs(text, /[^)\s>]*/y);
  const space = runs(text, /\s*/y);
  const titleEnd = runs(text, /[^"\n]*/y);
  // What follows a link that ends at `stop`: the place after the closing `)`, or -1. (The same for every link that ends there.)
  let tailOf = -1;
  let tailEnd = -1;
  const tail = (stop: number): number => {
    if (stop === tailOf) return tailEnd;
    tailOf = stop;
    const k = text[stop] === '>' ? stop + 1 : stop;
    const w = space(k);
    tailEnd = -1;
    if (w > k && text[w] === '"') {
      const q = titleEnd(w + 1);
      if (text[q] === '"') {
        const c = space(q + 1);
        if (text[c] === ')') tailEnd = c + 1;
      }
    } else if (text[w] === ')') tailEnd = w + 1;
    return tailEnd;
  };
  let out = '';
  let done = 0;
  let at = 0;
  while (at < n) {
    const s = text.indexOf('![', at);
    if (s < 0) break;
    const j = altEnd(s + 2);
    // No `](` after the alt text: nor for any `![` inside it.
    at = j;
    if (text[j] !== ']' || text[j + 1] !== '(') continue;
    const p = space(j + 2);
    // `<link>`: the `<` is not part of the link, unless nothing else is.
    const lt = text[p] === '<' && linkEnd(p + 1) > p + 1 ? 1 : 0;
    const stop = linkEnd(p + lt);
    if (stop === p + lt) continue;
    const end = tail(stop);
    if (end < 0) continue;
    out += text.slice(done, s) + take(text.slice(s, end), text.slice(p + lt, stop));
    done = at = end;
  }
  return done ? out + text.slice(done) : text;
}

/** The same for Obsidian's `![[file]]` and `![[file|size]]`. */
function eachWikiImage(text: string, take: Take): string {
  const n = text.length;
  const nameEnd = runs(text, /[^\]|\n]*/y);
  const restEnd = runs(text, /[^\]\n]*/y);
  let out = '';
  let done = 0;
  let at = 0;
  while (at < n) {
    const s = text.indexOf('![[', at);
    if (s < 0) break;
    const j = nameEnd(s + 3);
    at = Math.max(j, s + 3);
    if (j === s + 3) continue;
    const k = text[j] === '|' ? restEnd(j + 1) : j;
    if (text[k] !== ']' || text[k + 1] !== ']') continue;
    out += text.slice(done, s) + take(text.slice(s, k + 2), text.slice(s + 3, j));
    done = at = k + 2;
  }
  return done ? out + text.slice(done) : text;
}

export interface ParsedMdNote {
  text: string;
  ts: number;
  edited?: number;
  archived?: boolean;
  pinned?: boolean;
  /** The note's own id, if cha7 exported it. */
  id?: string;
  /** The pictures it links to, as the file writes them (paths, not yet looked up). */
  links: string[];
}

/**
 * One Markdown (or plain text) file as a note. The title is the text's own
 * first line when that is a heading, or when the file is named after it;
 * else the front matter's `title`, else the file's name, put on top as a
 * heading. `has`: is this linked picture among the picked files? Only those
 * are taken out of the text (they are attached instead).
 */
export function parseMarkdownNote(path: string, input: string, has: (link: string) => boolean = () => false): ParsedMdNote {
  const { meta, body } = parseFrontMatter(input);
  const links: string[] = [];
  const take = (all: string, link: string) => {
    let l = link.trim();
    try {
      l = decodeURIComponent(l);
    } catch {
      // not encoded: as written
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(l) || !imageMime(l) || !has(l)) return all;
    links.push(l);
    return '';
  };
  let text = eachWikiImage(eachMdImage(body, take), take);
  // Lines that only held a picture leave no hole.
  if (links.length) text = text.replace(/\n{3,}/g, '\n\n');
  text = text.trim();
  const name = stem(norm(path));
  const first = text.split('\n').find((l) => l.trim()) ?? '';
  const own = noteTitle(text);
  const titled = /^ {0,3}#{1,6}[ \t]+\S/.test(first) || (!!own && fileBase(name).toLowerCase().startsWith(fileBase(own).toLowerCase()));
  if (!titled) {
    const title = one(meta.title).trim() || name;
    if (title) text = text ? `# ${title}\n\n${text}` : `# ${title}`;
  }
  text = withTags(text, [...listOf(meta.tags), ...listOf(meta.tag)]);
  const ts = dateOf(meta.date) || dateOf(meta.created) || dateOf(meta['created_at']) || dateOf(meta['date created']);
  const edited = dateOf(meta.edited) || dateOf(meta.updated) || dateOf(meta.modified) || dateOf(meta['date modified']);
  const id = one(meta.id).trim();
  return {
    text,
    ts,
    ...(edited ? { edited } : {}),
    ...(yes(meta.archived) ? { archived: true } : {}),
    ...(yes(meta.pinned) ? { pinned: true } : {}),
    ...(MSG_ID_RE.test(id) ? { id } : {}),
    links,
  };
}

// ---------- Google Keep ----------

export interface ParsedKeepNote {
  text: string;
  ts: number;
  edited?: number;
  archived?: boolean;
  pinned?: boolean;
  /** Its pictures: the file names the JSON gives (they lie next to it). */
  files: string[];
}

/** Is this JSON a note of a Google Keep export? */
export function isKeepNote(x: unknown): x is Record<string, unknown> {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const o = x as Record<string, unknown>;
  return ('textContent' in o || 'listContent' in o) && ('isTrashed' in o || 'userEditedTimestampUsec' in o || 'createdTimestampUsec' in o || 'isArchived' in o);
}

/** One Keep note. Null: it is in Keep's bin, or empty. */
export function parseKeepNote(o: Record<string, unknown>): ParsedKeepNote | null {
  if (o.isTrashed === true) return null;
  const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim() : '';
  const parts: string[] = [];
  if (title) parts.push(`# ${title}`);
  if (typeof o.textContent === 'string' && o.textContent.trim()) parts.push(o.textContent.replace(/\r\n?/g, '\n').trim());
  if (Array.isArray(o.listContent)) {
    const items = (o.listContent as { text?: unknown; isChecked?: unknown }[])
      .filter((i) => typeof i?.text === 'string' && (i.text as string).trim())
      .map((i) => `- [${i.isChecked === true ? 'x' : ' '}] ${joinLines(i.text as string).trim()}`);
    if (items.length) parts.push(items.join('\n'));
  }
  const labels = Array.isArray(o.labels) ? (o.labels as { name?: unknown }[]).map((l) => (typeof l?.name === 'string' ? l.name : '')).filter(Boolean) : [];
  const files = Array.isArray(o.attachments)
    ? (o.attachments as { filePath?: unknown; mimetype?: unknown }[])
        .filter((a) => typeof a?.filePath === 'string' && (typeof a.mimetype !== 'string' || a.mimetype.startsWith('image/')))
        .map((a) => a.filePath as string)
    : [];
  const text = withTags(parts.join('\n\n'), labels);
  if (!text && !files.length) return null;
  const usec = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v / 1000) : 0);
  const created = usec(o.createdTimestampUsec);
  const edited = usec(o.userEditedTimestampUsec);
  return {
    text,
    ts: created || edited,
    ...(edited && created && edited > created ? { edited } : {}),
    ...(o.isArchived === true ? { archived: true } : {}),
    ...(o.isPinned === true ? { pinned: true } : {}),
    files,
  };
}

// ---------- Reading what was picked ----------

/** At most this many notes in one import (a folder picked by mistake must not fill the device). */
export const MAX_IMPORT_NOTES = 10_000;
/** A note file larger than this is not a note (text of 1 MB is the most a note holds; some room for pictures' links). */
const MAX_NOTE_FILE = 4 * 1024 * 1024;

/**
 * Reads what the person picked: Markdown or text files, a folder of them, a
 * .zip of either, or a Google Takeout .zip with Keep in it. A zip among the
 * files is opened. If Keep notes are found, they are what is imported; else
 * every .md / .markdown / .txt file is a note. Oldest first.
 */
export async function readNotePick(picked: PickedFile[], now = Date.now()): Promise<{ source: NoteSource; drafts: NoteDraft[] }> {
  const files: PickedFile[] = [];
  for (const f of picked) {
    if (/\.zip$/i.test(f.path)) {
      const bytes = await f.read();
      if (!isZip(bytes)) throw new Error('That zip file is damaged.');
      for (const e of readZip(bytes)) files.push({ path: norm(e.name), read: e.read });
    } else files.push({ ...f, path: norm(f.path) });
  }
  // Pictures are looked up by their path, and (Obsidian links name only the file) by their name.
  const byPath = new Map<string, PickedFile>();
  const byName = new Map<string, PickedFile>();
  for (const f of files) {
    if (!imageMime(f.path)) continue;
    byPath.set(f.path.toLowerCase(), f);
    if (!byName.has(baseOf(f.path).toLowerCase())) byName.set(baseOf(f.path).toLowerCase(), f);
  }
  const find = (dir: string, link: string): PickedFile | undefined => {
    const parts: string[] = [];
    for (const seg of `${dir ? `${dir}/` : ''}${norm(link)}`.split('/')) {
      if (seg === '..') parts.pop();
      else if (seg && seg !== '.') parts.push(seg);
    }
    return byPath.get(parts.join('/').toLowerCase()) ?? byName.get(baseOf(norm(link)).toLowerCase());
  };

  const drafts: NoteDraft[] = [];
  // Google Keep: the JSON files that are Keep notes.
  for (const f of files) {
    if (!/\.json$/i.test(f.path) || drafts.length >= MAX_IMPORT_NOTES) continue;
    let json: unknown;
    try {
      const bytes = await f.read();
      if (bytes.length > MAX_NOTE_FILE) continue;
      json = JSON.parse(textOf(bytes));
    } catch {
      continue; // not JSON: not a Keep note
    }
    if (!isKeepNote(json)) continue;
    const n = parseKeepNote(json);
    if (!n) continue;
    const dir = dirOf(f.path);
    const images: NoteDraft['images'] = [];
    for (const name of n.files) {
      // (Takeout sometimes names a .jpg as .jpeg, or the other way round.)
      const hit = find(dir, name) ?? find(dir, name.replace(/\.jpeg$/i, '.jpg')) ?? find(dir, name.replace(/\.jpg$/i, '.jpeg'));
      if (hit) images.push({ name: baseOf(hit.path), read: hit.read });
    }
    drafts.push({
      key: `keep|${baseOf(f.path)}`, text: n.text, ts: n.ts || f.mtime || 0,
      ...(n.edited ? { edited: n.edited } : {}), ...(n.archived ? { archived: true } : {}), ...(n.pinned ? { pinned: true } : {}), images,
    });
  }
  let source: NoteSource = 'keep';
  if (!drafts.length) {
    source = 'markdown';
    for (const f of files) {
      if (!/\.(?:md|markdown|txt)$/i.test(f.path) || drafts.length >= MAX_IMPORT_NOTES) continue;
      const bytes = await f.read().catch(() => null);
      if (!bytes || bytes.length > MAX_NOTE_FILE) continue;
      const dir = dirOf(f.path);
      const n = parseMarkdownNote(f.path, textOf(bytes), (link) => !!find(dir, link));
      const images: NoteDraft['images'] = [];
      for (const link of n.links) {
        const hit = find(dir, link);
        if (hit && !images.some((x) => x.read === hit.read)) images.push({ name: baseOf(hit.path), read: hit.read });
      }
      if (!n.text && !images.length) continue;
      drafts.push({
        key: `md|${f.path}`, ...(n.id ? { id: n.id } : {}), text: n.text, ts: n.ts || f.mtime || 0,
        ...(n.edited ? { edited: n.edited } : {}), ...(n.archived ? { archived: true } : {}), ...(n.pinned ? { pinned: true } : {}), images,
      });
    }
  }
  // A note without any date: now, in the files' order.
  const undated = drafts.filter((d) => !d.ts).length;
  let k = 0;
  for (const d of drafts) if (!d.ts) d.ts = now - (undated - k++);
  drafts.sort((a, b) => a.ts - b.ts);
  return { source, drafts };
}
