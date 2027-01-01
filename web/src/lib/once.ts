// View once, the pure part (no storage, no network, no clock): what such a
// message row looks like in each state, and what is left of it afterwards.
//
// A view-once message is a text, photo, audio or file whose payload carries
// `once: true`. The receiving app keeps it closed ("Photo · view once"), shows
// it one time, and deletes the content from the device: the text from the
// row, the file from the media store. What stays is a row that says what it
// was and that it was opened. The sender's app does the same to its own copy
// once every copy has left. See DOCS.md "View once".
//
// This is the app keeping a promise, not a lock: whoever sees a message can
// photograph the screen, and a modified app can keep what it was sent.

import type { OnceKind, Quote } from '@cha7/shared';
import type { MemberState, Message, OnceInfo } from './db.ts';
import { EXP_PREVIEW } from './expire.ts';

/** An unopened view-once message is deleted from the receiving device after this long. */
export const ONCE_TTL_MS = 14 * 24 * 3600_000;

/** What the chat list, a notification, a reply quote and an export say instead of the content. */
export const ONCE_PREVIEW = 'View once message';

/**
 * The quote of a view-once message (a reply to it): which message, whose,
 * what kind, and nothing of what it said. No snippet, never a file's name.
 */
export function onceQuote(id: string, author: string, kind: Quote['kind']): Quote {
  return { id, author, kind, snippet: '', once: true };
}

/**
 * What a reply quote shows. A quote marked `once`, or one that points to a
 * message this device knows as view once (`knownOnce`), shows "View once
 * message" whatever snippet came with it. A quote of a disappearing message
 * (`exp`) has no snippet either: it shows "Disappearing message".
 */
export function quoteText(q: Pick<Quote, 'snippet' | 'once' | 'exp' | 'miss'>, knownOnce = false): string {
  return q.miss ? MISSING_QUOTE : q.once || knownOnce ? ONCE_PREVIEW : q.exp ? EXP_PREVIEW : q.snippet;
}

/** What a reply shows when the message it answers is not in this chat on this device. */
export const MISSING_QUOTE = 'Message not on this device';

/**
 * The quote kept for a reply to a message this device does not have: which
 * id was meant, and nothing the reply said about it. (`author` is what the
 * reply named; it is never shown.)
 */
export function missingQuote(id: string, author: string): Quote {
  return { id, author, kind: 'text', snippet: '', miss: true };
}

/** Shown once, the first time the toggle is switched on. */
export const ONCE_HINT = "View once: cha7 deletes it after one view. It can't stop a screenshot or another camera.";

/** What kind of view-once message a payload (or a message about to be sent) is. */
export function onceKindOf(kind: Message['kind'], fname?: string): OnceKind {
  if (kind === 'image' || kind === 'video' || kind === 'file') return kind;
  // An audio file has a label ("Audio"); a recorded voice note has none.
  if (kind === 'audio') return fname ? 'audio' : 'voice';
  return 'text';
}

const NAMES: Record<OnceKind, string> = { text: 'Message', image: 'Photo', voice: 'Voice message', audio: 'Audio', video: 'Video', file: 'File' };
export const onceName = (k: OnceKind): string => NAMES[k] ?? 'Message';

/** The icon of a closed bubble (names of lib/icons.ts). */
export function onceIcon(k: OnceKind): 'image' | 'music' | 'mic' | 'video' | 'file' | 'eye' {
  return k === 'image' ? 'image' : k === 'audio' ? 'music' : k === 'voice' ? 'mic' : k === 'video' ? 'video' : k === 'file' ? 'file' : 'eye';
}

/** A received view-once message nobody opened in time. */
export function onceExpired(m: Pick<Message, 'out' | 'once' | 'ts'>, now: number): boolean {
  return !m.out && m.once?.st === 'closed' && now - m.ts > ONCE_TTL_MS;
}

/** The state to show: a closed message past its time is expired, even before the sweep got to it. */
export function onceState(m: Pick<Message, 'out' | 'once' | 'ts'>, now: number): OnceInfo['st'] | null {
  if (!m.once) return null;
  return onceExpired(m, now) ? 'expired' : m.once.st;
}

/** May this message be opened now? Only a received one, still closed, in time. */
export function canOpenOnce(m: Pick<Message, 'out' | 'once' | 'ts' | 'deleted'>, now: number): boolean {
  return !m.deleted && !m.out && onceState(m, now) === 'closed';
}

/** How many of the members a view-once message of mine went to opened it. */
export function onceOpened(mem: Record<string, MemberState> | undefined): { n: number; of: number } {
  const all = Object.values(mem ?? {});
  return { n: all.filter((x) => x.o).length, of: all.length };
}

/**
 * The words on a view-once bubble.
 *   mine, 1:1     "Photo · view once", then "Opened" once they opened it
 *   mine, group   "Photo · view once", then "Photo · view once · Opened 2/4"
 *   theirs        "Photo · view once" until opened here ("Opened"), or never in time ("Expired")
 */
export function onceLabel(m: Pick<Message, 'out' | 'once' | 'ts' | 'mem'>, now: number): string {
  const o = m.once;
  if (!o) return '';
  const closed = `${onceName(o.k)} · view once`;
  if (m.out) {
    if (m.mem) {
      const t = onceOpened(m.mem);
      return t.n ? `${closed} · Opened ${t.n}/${t.of}` : closed;
    }
    return o.at ? 'Opened' : closed;
  }
  const st = onceState(m, now);
  if (st === 'opened') return 'Opened';
  if (st === 'expired') return 'Expired';
  if (st === 'none') return `${onceName(o.k)} · view once · not on this device`;
  return closed;
}

/** Does this row still hold what the message said (a closed one, or mine before it has left)? */
export function hasOnceContent(m: Pick<Message, 'once' | 'text' | 'media' | 'kind'>): boolean {
  if (!m.once) return false;
  return m.kind && m.kind !== 'text' ? !!m.media : m.text !== '';
}

/**
 * The row without its content: no text, no file, no "edited", no mentions
 * (they point into the text). `st` is the state it goes to (as it is, for my
 * own message); `at`: when. The caller deletes the file `media.id` names.
 */
export function onceScrub(m: Message, st: OnceInfo['st'] = m.once?.st ?? 'none', at?: number): Message {
  const { media: _m, edited: _e, mentions: _mn, ...rest } = m;
  const once: OnceInfo = { st, k: m.once?.k ?? onceKindOf(m.kind, m.media?.fname), ...(at !== undefined ? { at } : m.once?.at !== undefined && st === m.once.st ? { at: m.once.at } : {}) };
  return { ...rest, text: '', once };
}

/**
 * The one step that uses a received view-once message up: given the row as
 * stored right now, the row to write instead ("Opened", no content), or null
 * when it must not be opened: not there, not a received closed one, deleted,
 * nothing in it to show, or its file is another one than the one that was
 * read for the screen (`mediaId`; undefined: a text).
 */
export function onceTake(now: Message | undefined, mediaId: string | undefined, at: number): Message | null {
  if (!now?.once || now.out || now.deleted || now.once.st !== 'closed') return null;
  if (!hasOnceContent(now) || now.media?.id !== mediaId) return null;
  return onceScrub(now, 'opened', at);
}

/**
 * A view-once row as a backup or a device link may carry it: never with its
 * content. A message not opened yet becomes "not on this device" (it can
 * still be opened on the device that has it); mine keeps only what it was.
 */
export function carryOnce(m: Message): Message {
  if (!m.once) return m;
  return onceScrub(m, m.once.st === 'closed' ? 'none' : m.once.st);
}

const ONCE_STATES: readonly string[] = ['closed', 'opened', 'expired', 'none', 'out'];
const ONCE_KINDS: readonly string[] = ['text', 'image', 'voice', 'audio', 'video', 'file'];

/** The `once` part of a row from a backup or a device link, checked (null: malformed, the row is then dropped). */
export function cleanOnce(x: unknown, out: boolean): OnceInfo | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (typeof o.st !== 'string' || !ONCE_STATES.includes(o.st) || typeof o.k !== 'string' || !ONCE_KINDS.includes(o.k)) return null;
  // Mine is always `out`, a received one never.
  if ((o.st === 'out') !== out) return null;
  return {
    st: o.st as OnceInfo['st'], k: o.k as OnceKind,
    ...(typeof o.at === 'number' && Number.isFinite(o.at) && o.at > 0 ? { at: o.at } : {}),
  };
}
