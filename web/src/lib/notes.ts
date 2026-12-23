// Notes as a collection: what the list view shows of each note (a card), the
// tags used in Notes, and the caption a long note travels with. Pure, so it
// can be tested in node.
//
// A note is a message of the chat with my own key. Its text is the note; its
// first line is the title. Photos sent together (an album) are one note.

import { MAX_CAPTION_BYTES, MAX_TEXT_BYTES, utf8 } from '@cha7/shared';
import type { Message } from './db.ts';
import { linksOf, plainText, taskSummary } from './markdown.ts';
import { tagsOf } from './tags.ts';

/** A title is at most this long (the caption of a long note carries it). */
export const NOTE_TITLE_MAX = 200;
/** The preview under a card's title: about two lines. */
export const NOTE_PREVIEW_MAX = 220;
/** The chat view and the list draw at most this much of a note; the rest is on its page ("Open note"). */
export const NOTE_CUT = 4096;
/** A note stays in the trash this long, then it is deleted for good (on every device, by its own clock). */
export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * 24 * 3600_000;

/** What the list view shows of one message of the notes chat. */
export interface NoteCard {
  id: string;
  /** When it was written. */
  ts: number;
  /** When it last changed (the last edit, else `ts`): the list is ordered by it. */
  at: number;
  title: string;
  /** Plain text after the title, '' when there is none. */
  preview: string;
  /** Tag keys, in the order they stand in the note. */
  tags: string[];
  arch?: true;
  /** In the trash since this time (shown only under "Trash"). */
  trash?: number;
  /** Its text has a web link. */
  link?: true;
  /** A photo's (or video's) small preview, base64url. */
  thumb?: string;
  kind?: Message['kind'];
  /** A checklist: how far it is. */
  tasks?: { done: number; total: number };
  /** An album's id: its photos are one card. */
  al?: string;
  /** How many photos the card stands for (an album). */
  n?: number;
  /** More text than the card and the chat view draw: the note's page has the rest. */
  more?: true;
  /** A long note whose text is still on its way to this device (only its caption is here). */
  wait?: true;
}

// ---------- A note's draft: text typed on its page and not saved yet ----------
// Kept in kv while it is typed (sealed by the app lock like every kv row), so
// a reload, the app lock, a closed tab or a crash loses nothing. Gone once
// the note is saved or deleted.

export interface NoteDraft {
  /** What was in the text box. */
  text: string;
  /** The note's saved text when the typing started ('' for a new note). */
  base: string;
  at: number;
}

/** Where a note's draft is kept; `null`: the new note's (one at a time). */
export const noteDraftKey = (id: string | null): string => `noteDraft:${id ?? 'new'}`;

/**
 * What a kept draft means for the note as it is saved now (`saved` null: a
 * new note). `none`: nothing in it that isn't saved. `resume`: the note is as
 * it was when the draft was typed, so the page goes on where it stopped.
 * `changed`: the note was saved since (on another device of mine): the page
 * shows the saved note and asks; the draft never takes its place by itself.
 */
export function draftState(draft: NoteDraft | null | undefined, saved: string | null): 'none' | 'resume' | 'changed' {
  if (!draft || typeof draft.text !== 'string' || typeof draft.base !== 'string') return 'none';
  if (draft.text.trim() === (saved ?? '').trim()) return 'none';
  if (saved === null) return 'resume';
  return draft.base.trim() === saved.trim() ? 'resume' : 'changed';
}

/** The start of a text: enough for a title and a preview, without parsing a whole long note. */
const head = (text: string) => (text.length > NOTE_CUT ? text.slice(0, NOTE_CUT) : text);

/** A line without its heading marks, list marker or other formatting, cut to the title's length. */
const titleLine = (line: string) => plainText(line).replace(/\s+/g, ' ').trim().slice(0, NOTE_TITLE_MAX);

/**
 * A note's title: its first line with text, formatting taken out (`# Plans`
 * is "Plans"). '' for a note without text.
 */
export function noteTitle(text: string): string {
  for (const line of head(text).split('\n')) {
    const t = titleLine(line);
    if (t) return t;
  }
  return '';
}

/** What follows the title, as plain text on one line (the card clamps it to two). */
export function notePreview(text: string): string {
  const lines = head(text).split('\n');
  let i = 0;
  while (i < lines.length && !titleLine(lines[i])) i++;
  const rest = lines.slice(i + 1).join('\n');
  if (!rest.trim()) return '';
  return plainText(rest.slice(0, NOTE_PREVIEW_MAX * 4)).replace(/\s+/g, ' ').trim().slice(0, NOTE_PREVIEW_MAX);
}

/** What names a note that has no text: its photo, file, contact or place. */
function mediaTitle(m: Message): string {
  if (m.card) return m.card.name ? `Contact: ${m.card.name}` : 'Contact';
  if (m.loc) return 'Location';
  if (m.kind === 'image') return 'Photo';
  if (m.kind === 'video') return 'Video';
  if (m.kind === 'audio') return m.media?.fname ?? 'Voice message';
  if (m.kind === 'file') return m.media?.fname ?? 'File';
  return 'Note';
}

/** Is this row of the notes chat a note? (Not a line like "You pinned a message", not a deleted row, not a reminder that arrived.) */
export const isNote = (m: Pick<Message, 'sys' | 'deleted' | 'once' | 'rmd'>): boolean => !m.sys && !m.deleted && !m.once && !m.rmd;

/** The card of one message. Null: the row is no note. */
export function noteCard(m: Message): NoteCard | null {
  if (!isNote(m)) return null;
  const text = m.text ?? '';
  const todo = text ? taskSummary(text) : null;
  return {
    id: m.id,
    ts: m.ts,
    at: Math.max(m.edited ?? 0, m.ts),
    title: noteTitle(text) || mediaTitle(m),
    preview: notePreview(text),
    tags: tagsOf(text),
    ...(m.arch ? { arch: true as const } : {}),
    ...(m.trash ? { trash: m.trashAt ?? m.ts } : {}),
    ...(text && linksOf(text).length ? { link: true as const } : {}),
    ...(m.media?.thumb ? { thumb: m.media.thumb } : {}),
    ...(m.kind && m.kind !== 'text' ? { kind: m.kind } : {}),
    ...(todo ? { tasks: { done: todo.done, total: todo.total } } : {}),
    ...(m.al && m.kind === 'image' ? { al: m.al } : {}),
    ...(text.length > NOTE_CUT ? { more: true as const } : {}),
    ...(m.note ? { wait: true as const } : {}),
  };
}

/**
 * The cards of the list view from one card per message: the photos of an
 * album become one card (the first photo's, with the caption, the tags and
 * the newest change of them all).
 */
export function mergeAlbums(cards: readonly NoteCard[]): NoteCard[] {
  const out: NoteCard[] = [];
  const at = new Map<string, number>();
  for (const c of [...cards].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))) {
    const i = c.al ? at.get(c.al) : undefined;
    if (i === undefined) {
      if (c.al) at.set(c.al, out.length);
      out.push(c.al ? { ...c, n: 1 } : c);
      continue;
    }
    const { arch, trash, ...first } = out[i];
    // The caption is on one of the photos (the first, as a rule): it names the card.
    const named = first.title === 'Photo' && !first.preview && c.title !== 'Photo';
    out[i] = {
      ...first,
      at: Math.max(first.at, c.at),
      n: (first.n ?? 1) + 1,
      ...(named ? { title: c.title, preview: c.preview } : {}),
      tags: [...new Set([...first.tags, ...c.tags])],
      ...(first.thumb || !c.thumb ? {} : { thumb: c.thumb }),
      // An album is archived as one: every photo carries the flag.
      ...(arch && c.arch ? { arch: true as const } : {}),
      // And trashed as one; the 30 days count from the last photo that went.
      ...(trash && c.trash ? { trash: Math.max(trash, c.trash) } : {}),
      ...(first.link || c.link ? { link: true as const } : {}),
    };
  }
  return out;
}

/** The list view's order: the pinned note first, then the last changed first. */
export function sortCards(cards: readonly NoteCard[], pinned?: string): NoteCard[] {
  return [...cards].sort((a, b) => Number(b.id === pinned) - Number(a.id === pinned) || b.at - a.at || (a.id < b.id ? 1 : -1));
}

/** The tags used in some notes, most used first (then by name), with how many notes carry each. */
export function tagCounts(cards: readonly Pick<NoteCard, 'tags'>[]): { tag: string; n: number }[] {
  const n = new Map<string, number>();
  for (const c of cards) for (const t of c.tags) n.set(t, (n.get(t) ?? 0) + 1);
  return [...n].map(([tag, k]) => ({ tag, n: k })).sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag));
}

/** Which notes are on screen: the notes, the archived ones, or the trash. */
export type NotesShelf = 'notes' | 'arch' | 'trash';

/** Is the note on this shelf? A note in the trash is only there, archived or not. */
export const onShelf = (c: Pick<NoteCard, 'arch' | 'trash'>, shelf: NotesShelf): boolean =>
  shelf === 'trash' ? c.trash !== undefined : c.trash === undefined && !!c.arch === (shelf === 'arch');

/**
 * The cards of one shelf, the photos of an album as one card. (A photo of an
 * album trashed by itself is a card of its own in the trash, and the album
 * goes on without it.)
 */
export function shelfCards(cards: readonly NoteCard[], shelf: NotesShelf): NoteCard[] {
  const trash = shelf === 'trash';
  return mergeAlbums(cards.filter((c) => (c.trash !== undefined) === trash)).filter((c) => onShelf(c, shelf));
}

/** The same for a row of the notes chat. */
export const rowOnShelf = (m: Pick<Message, 'arch' | 'trash'>, shelf: NotesShelf): boolean =>
  shelf === 'trash' ? !!m.trash : !m.trash && !!m.arch === (shelf === 'arch');

/** The list view's filters by what a note holds (one at a time, together with a tag). */
export type NoteFilter = 'tasks' | 'media' | 'links';

/** Does the note pass the filter? `tasks`: it has a checklist; `media`: a photo, video, audio or file; `links`: a web link in its text. */
export const passesFilter = (c: Pick<NoteCard, 'tasks' | 'kind' | 'link'>, filter: NoteFilter | null): boolean =>
  !filter || (filter === 'tasks' ? !!c.tasks : filter === 'media' ? !!c.kind : !!c.link);

/** Is a trashed note's time up? (`trashAt`: when it went to the trash.) */
export const trashDue = (m: Pick<Message, 'trash' | 'trashAt'>, now: number): boolean =>
  !!m.trash && now - (m.trashAt ?? 0) >= TRASH_MS;

/** Whole days a trashed note has left (at least 0). */
export const trashDaysLeft = (trashedAt: number, now: number): number => Math.max(0, Math.ceil((trashedAt + TRASH_MS - now) / (24 * 3600_000)));

/** Is this text over what one message carries (10 KB as UTF-8)? Then it is a long note. */
export const isLongNote = (text: string): boolean => text.length * 3 > MAX_TEXT_BYTES && utf8(text).length > MAX_TEXT_BYTES;

/**
 * What a long note's sync message carries instead of the text: the title,
 * and under it the tags (as many as fit a caption), so another device shows
 * and finds the note by them before the text itself has arrived.
 */
export function noteCaption(text: string): string {
  let out = noteTitle(text);
  // (A title of 200 four-byte characters is under a caption's 2 KB.)
  let size = utf8(out).length;
  let first = true;
  for (const t of tagsOf(text)) {
    const add = `${first ? '\n' : ' '}#${t}`;
    const n = utf8(add).length;
    if (size + n > MAX_CAPTION_BYTES) break;
    out += add;
    size += n;
    first = false;
  }
  return out;
}
