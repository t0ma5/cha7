// "Export notes" (a .zip): one Markdown file per note, named from its title,
// with a short front-matter block (date, edited, tags, pinned, archived) and
// the note's photos and files in `media/`, linked from the note. Made on
// this device from the rows and files already here; nothing is fetched and
// nothing goes to the server. The pure parts can be tested in node.

import { utf8 } from '@cha7/shared';
import type { Message } from './db.ts';
import { isNote, noteTitle } from './notes.ts';
import { tagsOf } from './tags.ts';
import { ZipWriter } from './zip.ts';

/** A title as a file name (no extension): nothing a file system refuses, at most 80 characters, never empty. */
export function fileBase(title: string): string {
  const t = title
    .replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '');
  return [...t].slice(0, 80).join('').replace(/[. ]+$/, '') || 'Note';
}

/** `base.ext`, or `base 2.ext`, `base 3.ext`… if that name is taken (upper and lower case count as the same name). */
export function freeName(base: string, ext: string, used: Set<string>): string {
  for (let n = 1; ; n++) {
    const name = `${n === 1 ? base : `${base} ${n}`}${ext}`;
    const key = name.toLowerCase();
    if (!used.has(key)) {
      used.add(key);
      return name;
    }
  }
}

const EXT: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'audio/webm': '.webm', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/mpeg': '.mp3', 'audio/aac': '.aac', 'audio/wav': '.wav', 'audio/x-m4a': '.m4a', 'audio/flac': '.flac',
  'video/mp4': '.mp4', 'video/webm': '.webm',
};

/** The name a note's photo, audio, video or file gets in `media/` (before it is made unique): after the note, or the file's own name. */
function mediaName(m: Message, noteBase: string): { base: string; ext: string } {
  const md = m.media!;
  if (md.kind === 'file' && md.fname) {
    const dot = md.fname.lastIndexOf('.');
    const ext = dot > 0 && md.fname.length - dot <= 9 ? md.fname.slice(dot) : '';
    return { base: fileBase(ext ? md.fname.slice(0, dot) : md.fname), ext: ext.replace(/[^.A-Za-z0-9]/g, '') };
  }
  return { base: noteBase, ext: EXT[md.mime] ?? '' };
}

const WORDS: Record<string, string> = { image: 'Photo', audio: 'Audio', video: 'Video', file: 'File' };

/** A path inside the zip as a Markdown link target (spaces and brackets encoded). */
const linkTo = (path: string) => path.split('/').map((s) => encodeURIComponent(s)).join('/');

/** A tag in a YAML list: as it is, or quoted when YAML would read it as something else. */
const yamlTag = (t: string) => (/^(?:true|false|null|yes|no|on|off)$/i.test(t) ? `"${t}"` : t);

/**
 * The front-matter block of an exported note. `id`: the note's own id, so
 * importing the export into the same account adds nothing twice.
 */
export function frontMatter(f: { id: string; date: number; edited?: number; tags: string[]; pinned?: boolean; archived?: boolean }): string {
  const lines = ['---', `id: ${f.id}`, `date: ${new Date(f.date).toISOString()}`];
  if (f.edited) lines.push(`edited: ${new Date(f.edited).toISOString()}`);
  lines.push(`tags: [${f.tags.map(yamlTag).join(', ')}]`);
  lines.push(`pinned: ${f.pinned ? 'true' : 'false'}`);
  lines.push(`archived: ${f.archived ? 'true' : 'false'}`);
  lines.push('---', '');
  return lines.join('\n');
}

/**
 * The notes of the notes chat's rows (oldest first), each as the rows it is
 * made of: one message, or the photos of an album together.
 */
export function groupNotes(rows: readonly Message[]): Message[][] {
  const out: Message[][] = [];
  const albums = new Map<string, Message[]>();
  for (const m of rows) {
    if (!isNote(m) || m.trash) continue; // (a note in the trash is not exported)
    const group = m.al && m.kind === 'image' ? albums.get(m.al) : undefined;
    if (group) {
      group.push(m);
      continue;
    }
    const g = [m];
    if (m.al && m.kind === 'image') albums.set(m.al, g);
    out.push(g);
  }
  return out;
}

/** What a note without text is called in the export: after its photo or file, a contact, a place. */
function plainTitle(m: Message): string {
  if (m.card) return m.card.name ? `Contact ${m.card.name}` : 'Contact';
  if (m.loc) return 'Location';
  if (m.media?.kind === 'file' && m.media.fname) return m.media.fname;
  return m.media ? WORDS[m.media.kind] : 'Note';
}

/**
 * One note as Markdown. `links`: for each of its rows with a file, the path
 * the file has in the zip (null: the file is not on this device). The text
 * is the note as typed (checklists stay `- [ ]` / `- [x]`).
 */
export function noteMarkdown(rows: readonly Message[], links: (string | null)[], pinned: boolean): string {
  const text = rows.map((m) => m.text).filter(Boolean).join('\n\n');
  const first = rows[0];
  const edited = Math.max(...rows.map((m) => m.edited ?? 0));
  const body: string[] = [];
  if (text) body.push(text);
  rows.forEach((m, k) => {
    if (m.card) body.push(`Contact: ${m.card.name || 'no name'} (${m.card.pub}${m.card.h ? ` on ${m.card.h}` : ''})`);
    if (m.loc) body.push(`Location: ${m.loc.lat}, ${m.loc.lon}`);
    if (!m.media) return;
    const link = links[k];
    const word = WORDS[m.media.kind];
    if (!link) body.push(`_${word} not on this device_`);
    else if (m.media.kind === 'image') body.push(`![](${linkTo(link)})`);
    else body.push(`[${m.media.kind === 'file' ? (m.media.fname ?? word) : word}](${linkTo(link)})`);
  });
  return (
    frontMatter({
      id: first.id,
      date: first.ts,
      ...(edited ? { edited } : {}),
      tags: tagsOf(text),
      pinned,
      archived: rows.every((m) => m.arch),
    }) +
    body.join('\n\n') +
    '\n'
  );
}

/**
 * Builds the zip. `rows`: every row of the notes chat, oldest first.
 * `file`: the stored bytes of a row's photo, audio or file (null: not on
 * this device). Resolves with the zip's parts (for one Blob) and what is in it.
 */
export async function exportNotes(
  rows: readonly Message[],
  o: { pinned?: string; file: (m: Message) => Promise<Uint8Array | null> },
): Promise<{ parts: Uint8Array[]; notes: number; files: number; missing: number }> {
  const zip = new ZipWriter();
  const names = new Set<string>();
  const mediaNames = new Set<string>();
  let files = 0;
  let missing = 0;
  const notes = groupNotes(rows);
  for (const group of notes) {
    const text = group.map((m) => m.text).filter(Boolean).join('\n\n');
    const base = fileBase(noteTitle(text) || plainTitle(group[0]));
    const name = freeName(base, '.md', names);
    const links: (string | null)[] = [];
    for (const m of group) {
      if (!m.media) {
        links.push(null);
        continue;
      }
      const bytes = m.media.have ? await o.file(m).catch(() => null) : null;
      if (!bytes) {
        missing++;
        links.push(null);
        continue;
      }
      const mn = mediaName(m, name.slice(0, -3));
      const path = `media/${freeName(mn.base, mn.ext, mediaNames)}`;
      zip.add(path, bytes, m.ts);
      files++;
      links.push(path);
    }
    const last = Math.max(...group.map((m) => Math.max(m.edited ?? 0, m.ts)));
    zip.add(name, utf8(noteMarkdown(group, links, group.some((m) => m.id === o.pinned))), last);
  }
  return { parts: zip.finish(), notes: notes.length, files, missing };
}

/** `cha7-notes-2026-12-16.zip`. */
export function notesZipName(at = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `cha7-notes-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}.zip`;
}
