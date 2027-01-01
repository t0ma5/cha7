// Received messages are applied a batch at a time: everything one WebSocket
// frame brought (up to 200 waiting messages, or 1 live one) becomes ONE
// IndexedDB transaction and ONE screen update, instead of several
// transactions and updates per message.
//
// This file is the pure part (no storage, no network, no clock): from the
// decrypted messages it says which rows the decision needs (`batchNeeds`) and,
// given those rows, what to write and what to do after the commit
// (`planBatch`). db.ts (`batchTx`) reads, plans and writes inside one
// transaction; chats.svelte.ts applies the result to the screen and runs the
// side effects. Messages are handled in order against the planned state, so a
// text and a later edit, delete or reaction to it in the same batch work.
//
// Group chats (lib/groups.ts): a group's row is in the contact list under the
// group's id and its messages under that id as `peer`, so the same rules and
// the same transaction serve them. A payload with `g` belongs to that group;
// it counts only from a member of a group this device is in.
//
// Out of a group (I left, or was removed) is final here: its messages,
// reactions, edits, deletes, receipts, leaves and states are dropped, and so
// are the copies of what another device of mine did in it. One thing still
// gets through: a state that adds me again. It is not taken; it is kept as an
// invitation on the chat's row (`group.invite`) until I tap Join or Ignore.
// (While it waits, the "yes" of someone else it names as pending is noted on it.)

import {
  AUTH_SKEW_MS,
  CALL_MIN_RING_MS,
  CALL_RING_MS,
  DELETE_WINDOW_MS,
  DEVICE_NAMES_KEY,
  EDIT_WINDOW_MS,
  MAX_SNIPPET_CHARS,
  P2P_SIGNAL_TTL_MS,
  RETENTION_MS,
  applyDeviceName,
  blobKey,
  cleanDeviceNames,
  cleanName,
  judgeGroupState,
  validMentions,
  type AvatarPayload,
  type ClientFrame,
  type DeviceNames,
  type GroupCallPayload,
  type GroupJoinPayload,
  type GroupState,
  type GroupStatePayload,
  type HelloPayload,
  type MediaPayload,
  type P2pPayload,
  type Payload,
  type Quote,
  type Reaction,
  type ReceiptKind,
  type SyncPayload,
} from '@cha7/shared';
import type { Contact, FileBy, GroupInfo, GroupInvite, MediaMeta, Message, SysLine } from './db.ts';
import type { Incoming } from './inbox.ts';
import { BOX_DONE, plainText, taskSummary } from './markdown.ts';
import {
  acceptInvite, applyState, countedMem, earlyJoin, groupStatus, isGroupId, joinTag, listedMembers, memberJoined, memberName, memberReceipt, otherMembers,
  sysPreview, sysRow,
} from './groups.ts';
import { MISSING_QUOTE, ONCE_PREVIEW, missingQuote, onceKindOf, onceQuote, onceScrub } from './once.ts';
import { EXP_PREVIEW, expQuote, expiryOf } from './expire.ts';
import { isMuted } from './mute.ts';
import { applyStar } from './star.ts';
import { receiptTimes } from './receipts.ts';
import { LATER_KEY, REMINDERS_KEY, applyLater, applyRemind, cleanLater, cleanReminders, remKey, reminderFired } from './held.ts';

/** Outgoing statuses in order: a receipt only ever moves a message forward. */
export const RANK: Record<string, number> = { sending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
/** Slack for clock differences when checking edit/delete windows. */
export const WINDOW_SLACK_MS = 60_000;
/** A contact's missing profile photo (see `wantAvatar`): how long after they became one it is asked for, and how often. */
export const AVATAR_ASK_AFTER_MS = 10 * 60_000;
export const AVATAR_ASK_EVERY_MS = 7 * 86_400_000;
/** One contact is sent mine again at most this often when they ask. */
export const AVATAR_TELL_EVERY_MS = 60 * 60_000;

export const displayName = (c: Pick<Contact, 'alias' | 'name' | 'pub'>) =>
  c.alias || c.name || `${c.pub.slice(0, 6)}…${c.pub.slice(-4)}`;

/** What stands for a shared contact / a shared place in one line (chat list, quote, notification). Never the coordinates. */
export const cardPreview = (name: string): string => (name ? `Contact: ${name}` : 'Contact');
export const LOC_PREVIEW = 'Location';

/** A message, as a received payload carries one. */
export type MsgPayload = Extract<Payload, { t: 'text' | 'media' | 'contact' | 'loc' }>;

/** What a message payload says, as the row holds it. `cardHome`: for a shared contact, the server they live on as seen from here (`cardHomeFor`). */
export function contentOf(
  p: MsgPayload, file: string, cardHome: Pick<NonNullable<Message['card']>, 'h' | 'hk'> = {},
): Pick<Message, 'kind' | 'text' | 'media' | 'al' | 'card' | 'loc'> {
  if (p.t === 'text') return { kind: 'text', text: p.text };
  if (p.t === 'media') return { kind: p.kind, text: p.caption ?? '', media: metaFrom(p, file), ...(p.al ? { al: p.al } : {}) };
  if (p.t === 'contact') return { kind: 'text', text: '', card: { pub: p.pub, name: p.cname, ...cardHome } };
  return { kind: 'text', text: '', loc: { lat: p.lat, lon: p.lon, acc: p.acc } };
}

/**
 * A file's chunks lie in the recipient's own inbox, or in the SENDER's (a
 * group's file, or one forwarded to several chats: `blob.at` then names the
 * sender). Never anywhere else: a message whose file names a third inbox is
 * read as naming none, so this device asks nobody else for it (the file then
 * shows as not found). Returns the payload as it is, or without that name.
 */
export function fileAtSender<T extends Payload | null>(p: T, from: string): T {
  if (!p || p.t !== 'media' || p.blob.at === undefined || p.blob.at === from) return p;
  const { at: _at, ...blob } = p.blob;
  return { ...p, blob };
}

/**
 * Where a shared contact lives, as seen from this device. The card names a
 * server only when it is another one than its SENDER's (`ch`, `chk`); else
 * the contact lives where the sender lives (`senderHome`: the server the
 * message came through, '' for my own; `senderKey`: that server's key, if
 * this device knows it). {}: on my own server (`selfHost`, `selfKey`).
 */
export function cardHomeFor(
  p: { ch?: string; chk?: string }, senderHome: string, senderKey: string | undefined, selfHost: string | undefined, selfKey: string | undefined,
): { h?: string; hk?: string } {
  if (!p.ch) return senderHome ? { h: senderHome, ...(senderKey ? { hk: senderKey } : {}) } : {};
  if ((p.chk && selfKey && p.chk === selfKey) || (!p.chk && selfHost && p.ch === selfHost)) return {};
  return { h: p.ch, ...(p.chk ? { hk: p.chk } : {}) };
}

/** May this message be the chat's pinned one? Not a deleted one, a line about the chat, or a view-once message. */
export const pinnable = (m: Pick<Message, 'deleted' | 'sys' | 'once'>): boolean => !m.deleted && !m.sys && !m.once;

/** What a reminder that arrived is called: in the pop-up, and above its quote. */
export const REMINDER_TITLE = 'Reminder';

/**
 * What my inbox is told when this device has a message's file, or will never
 * fetch it. The frame names who uploaded the file, and my inbox lets a file go
 * only for the key that did: so what a message says about a file concerns
 * its sender's own file, never another one that has the same id. A file of a
 * message of mine: me. One I asked my other devices for (`asked`) may have
 * been uploaded again by one of them, under my key: said for both.
 */
export function fileDone(m: Pick<Message, 'out' | 'from' | 'peer' | 'media'>, me: string): ClientFrame[] {
  if (!m.media) return [];
  const id = blobKey(m.media);
  return m.out ? [{ t: 'blobdone', id, by: me }] : fileDoneBy(id, { from: m.from ?? m.peer, asked: !!m.media.asked }, me);
}

/** The same for a received file whose row is gone already (db.ts `FileBy`). */
export function fileDoneBy(id: string, by: FileBy, me: string): ClientFrame[] {
  return [...new Set([by.from, ...(by.asked ? [me] : [])])].map((k) => ({ t: 'blobdone', id, by: k }));
}

/** What a quote says in one line: its text, or what kind of message it was. Nothing of a view-once or a disappearing one. */
export function quoteLine(q: Quote | undefined): string {
  if (!q) return '';
  if (q.miss) return MISSING_QUOTE;
  if (q.exp) return EXP_PREVIEW;
  if (q.once) return ONCE_PREVIEW;
  return q.snippet || (q.kind === 'image' ? 'Photo' : q.kind === 'audio' ? 'Voice message' : q.kind === 'video' ? 'Video' : q.kind === 'file' ? 'File' : '');
}

/**
 * The quote of a message, from its stored row: who wrote it, what kind it
 * is, its first words (a file: its name). `me`: my own key (the author of a
 * message I sent). A view-once or a disappearing message is quoted by
 * nothing of its own.
 */
export function quoteOfRow(m: Message, me: string): Quote {
  const author = m.out ? me : (m.from ?? m.peer);
  // A view-once message is quoted by nothing of its own: no snippet, only what kind it was.
  if (m.once && !m.deleted) return onceQuote(m.id, author, m.kind ?? 'text');
  // Nor is a disappearing message: a reply would keep a piece of it past its time.
  if (m.exp !== undefined) return expQuote(m.id, author, m.kind ?? 'text');
  return {
    id: m.id,
    author,
    kind: m.kind ?? 'text',
    // A file is quoted by its name (the icon says it's a file).
    snippet: (m.kind === 'file' && !m.deleted ? (m.media?.fname ?? 'File') : preview(m)).slice(0, MAX_SNIPPET_CHARS),
  };
}

/** The line of a reminder that arrived: "Reminder: <what it is about>". */
export function reminderLine(q: Quote | undefined): string {
  const what = quoteLine(q);
  return what ? `${REMINDER_TITLE}: ${what}` : REMINDER_TITLE;
}

/** One-line summary for the chat list, notifications and quotes (formatting markers taken out, spoilers hidden). */
export function preview(m: Pick<Message, 'text' | 'kind' | 'media' | 'deleted' | 'sys' | 'once' | 'card' | 'loc' | 'rmd' | 'reply'>): string {
  if (m.sys) return sysPreview(m.sys);
  if (m.deleted) return 'Message deleted';
  if (m.rmd) return reminderLine(m.reply);
  // View once: never its text, its caption or a file's name.
  if (m.once) return ONCE_PREVIEW;
  if (m.card) return cardPreview(m.card.name);
  if (m.loc) return LOC_PREVIEW;
  if (m.kind === 'image') return m.text ? `Photo: ${plainText(m.text)}` : 'Photo';
  if (m.kind === 'audio') return m.media?.fname ? `Audio: ${m.media.fname}` : 'Voice message';
  if (m.kind === 'video') return m.text ? `Video: ${plainText(m.text)}` : 'Video';
  if (m.kind === 'file') return m.media?.fname ? `File: ${m.media.fname}` : 'File';
  // A checklist: how far it is, and what it is ("✓ 3/5 · Packing list").
  const todo = taskSummary(m.text);
  if (todo) return `${BOX_DONE} ${todo.done}/${todo.total}${todo.first ? ` · ${todo.first}` : ''}`;
  // (One line is wanted: of a long note, its start is enough.)
  return plainText(m.text.length > 4096 ? m.text.slice(0, 4096) : m.text);
}

/**
 * The chat-list line for a new newest message, and the album count behind it:
 * photos of one album count up ("3 photos") instead of each saying "Photo".
 */
export function lastLine(
  c: Pick<Contact, 'lastAl' | 'lastAlN'>,
  m: Pick<Message, 'text' | 'kind' | 'media' | 'deleted' | 'sys' | 'once' | 'card' | 'loc' | 'al' | 'rmd' | 'reply'>,
): Pick<Contact, 'lastText' | 'lastAl' | 'lastAlN'> {
  if (m.al && m.kind === 'image' && !m.deleted && !m.once) {
    const n = c.lastAl === m.al ? (c.lastAlN ?? 1) + 1 : 1;
    return { lastText: (n > 1 ? `${n} photos` : preview(m)).slice(0, 120), lastAl: m.al, lastAlN: n };
  }
  return { lastText: preview(m).slice(0, 120), lastAl: undefined, lastAlN: undefined };
}

export function blankContact(pub: string, name: string, status: Contact['status'], now: number): Contact {
  return { pub, name: cleanName(name), alias: '', status, added: now, lastTs: 0, lastText: '', lastOut: false, unread: 0 };
}

/**
 * A received file, as its row holds it. `id` is the row's own (`file`, from
 * `BatchCtx.fileId`): what the stored file is kept under on this device, so
 * it belongs to this row and to no other. The id the sender gave names the
 * file on the server only, and is kept as `src` (`blobKey` reads it).
 */
export function metaFrom(p: MediaPayload, file: string): MediaMeta {
  return {
    ...p.blob, id: file, src: blobKey(p.blob), kind: p.kind, mime: p.mime, have: false,
    ...(p.w !== undefined ? { w: p.w } : {}),
    ...(p.h !== undefined ? { h: p.h } : {}),
    ...(p.dur !== undefined ? { dur: p.dur } : {}),
    ...(p.wave ? { wave: p.wave } : {}),
    ...(p.thumb ? { thumb: p.thumb } : {}),
    ...(p.fname ? { fname: p.fname } : {}),
  };
}

/**
 * What `ownFiles` (db.ts) does with one row from before a received file had an id of its row's own. `own`: the row's own file id. `held`:
 * the ids of the stored files rows before it keep.
 * `rekey`: its file is not here, the row gets its own id; `copy`: another row
 * holds the file it names, it gets a copy under its own id; `keep`: it is the
 * (first) row of its file; `none`: nothing to do.
 */
export function fileStep(m: Pick<Message, 'media'>, own: string, held: Pick<ReadonlySet<string>, 'has'>): 'none' | 'rekey' | 'copy' | 'keep' {
  if (!m.media) return 'none';
  if (!m.media.have) return m.media.id === own ? 'none' : 'rekey';
  if (!held.has(m.media.id)) return 'keep';
  return m.media.id === own ? 'none' : 'copy';
}

/** The row with its file under the row's own id; the id the server knows the file by stays what it was (`src`). */
export function ownFile<M extends Pick<Message, 'media'>>(m: M, own: string): M {
  if (!m.media || m.media.id === own) return m;
  return { ...m, media: { ...m.media, id: own, src: blobKey(m.media) } };
}

/**
 * The chat-list line for a chat's newest message. In a group, someone else's
 * message starts with their name ("Ann: see you").
 */
export function chatLine(m: Message, c: Pick<Contact, 'group'>, contactOf: (pub: string) => Pick<Contact, 'alias' | 'name'> | undefined): string {
  const who = c.group && !m.out && m.from && !m.sys ? `${memberName(m.from, contactOf(m.from), c.group)}: ` : '';
  return (who + preview(m)).slice(0, 120);
}

/** Key of a message row (and of a seen marker) in the planned state. */
export const rowKey = (peer: string, id: string) => `${peer} ${id}`;

/** What the app looks like while the batch is planned (taken once, before the transaction). */
export interface BatchCtx {
  /** My own key. */
  me: string;
  /** One clock reading for the whole batch: a second run plans the same. */
  now: number;
  /** The open chat, or null. */
  active: string | null;
  /** The app is in the background. */
  hidden: boolean;
  /** May this photo/audio download without a tap? */
  autoOk(media: MediaMeta): boolean;
  /**
   * The id a received message's file is stored under on this device: one per
   * row (chat and message id), always the same for the same row (a second run
   * plans the same), and not something a sender can work out or choose.
   */
  fileId(peer: string, id: string): string;
  /** kv key of the invites this device created (a `hello` is checked against them). */
  invitesKey: string;
  /** Is this group state signed by `signer`? (Ed25519 over groupSigningBytes; synchronous.) */
  groupSigOk(signer: string, state: GroupState): boolean;
  /** My own server: its address and (once a hello told it) its key. A shared contact card may name it. */
  selfHost?: string;
  selfKey?: string;
}

/** What `planBatch` will look at; `batchTx` reads exactly this at the start of the transaction. */
export interface BatchNeeds {
  stores: string[];
  /** false: nothing in the batch can write (only P2P signaling, unknown types), so a read-only transaction will do. */
  write: boolean;
  /** Seen markers to look up: [peer, id]. */
  seen: [string, string][];
  /** Message rows to look up: [peer, id]. */
  rows: [string, string][];
  /** Peers whose newest row is needed (the chat-list preview after an edit or delete). */
  last: string[];
  /** Peers whose unread received rows are all needed (another device of mine read the chat). */
  unread: string[];
  /** Peers whose stored files are all needed (another device of mine removed the chat). */
  files: string[];
  kv: string[];
}

/**
 * The part of the database a batch works on, changed in place while planning.
 * `messages` holds every row the needs asked for: one that isn't there isn't
 * in the database.
 */
export interface BatchState {
  contacts: Map<string, Contact>;
  messages: Map<string, Message>;
  seen: Set<string>;
  /** Blob ids of the stored rows with a file, for the peers in `needs.files`. */
  files: Map<string, string[]>;
  kv: Map<string, unknown>;
}

export const emptyState = (): BatchState => ({ contacts: new Map(), messages: new Map(), seen: new Set(), files: new Map(), kv: new Map() });

/**
 * Final values only (a row changed five times is one put), keyed by id, so
 * writing them twice gives the same database. Written in this order.
 */
export interface BatchWrites {
  /** Stored files (media store) to delete. */
  files: string[];
  /** Peers whose rows all go (before `rows` is written). */
  cleared: string[];
  /** Single rows that go: [peer, id] (a note deleted on another device of mine). */
  dropped: [string, string][];
  rows: Message[];
  seen: { peer: string; id: string; at: number }[];
  /** Contacts to delete. */
  gone: string[];
  contacts: Contact[];
  kv: [string, unknown][];
}

/** What happens outside the database, after the commit, in this order. */
export type Effect =
  /** `g`: the message is in this group chat (the receipt still goes to `peer`, its sender). */
  /** `got`: another device of mine has the message already and told the sender "delivered": only a "read" still goes (see receiptEffect). */
  | { t: 'receipt'; peer: string; kind: 'delivered' | 'read'; id: string; g?: string; got?: true }
  /** The members of a group changed: tell my inbox how to treat each of these people now. */
  | { t: 'members'; pubs: string[] }
  /** A member left a group I own: publish a state without them. */
  | { t: 'gdrop'; g: string; who: string }
  | { t: 'notify'; title: string; body: string; pub: string }
  /** Download this row's file (the row as it is at the end of the batch). */
  | { t: 'fetch'; msg: Message }
  /** A long note from another device of mine: download its text (the row's `note`, as it is then). */
  | { t: 'fetchNote'; peer: string; id: string }
  | { t: 'frame'; frame: ClientFrame }
  /** The file of a deleted message: let go of its object URL. */
  | { t: 'dropUrl'; id: string }
  /** A row of this chat went: work out the chat list's line again. */
  | { t: 'relast'; peer: string }
  /** Another device of mine wants this message's file. */
  | { t: 'share'; peer: string; id: string }
  /** Tell my other devices about this contact. */
  | { t: 'syncContact'; pub: string }
  /** Another device of mine named a device (itself, or one I renamed there): the names as they are now. */
  | { t: 'devnames'; names: DeviceNames }
  /** My reminders or scheduled messages changed (another device of mine, or a reminder arrived): the lists are read again. */
  | { t: 'held' }
  /** A message with a reminder was deleted by whoever sent it: the reminders of it that arrived already (rows of my notes) lose its words. */
  | { t: 'unquote'; peer: string; id: string }
  /** Someone joined a group I own: tell them its disappearing-messages timer. */
  | { t: 'gtimer'; g: string; who: string }
  /** A chat with this contact began on this device (they joined with my invite): it gets my default timer, if I set one. */
  | { t: 'started'; pub: string }
  /** Someone may be missing my profile photo (a new contact, or one I added who now knows me): send it where it is due. */
  | { t: 'avatar' }
  /** I have no profile photo of this contact: ask for it. */
  | { t: 'avatarAsk'; pub: string }
  /**
   * Signaling of a P2P chat or a voice call. `age`: how long ago the server took it, ms.
   * `late`: too old to act on, passed on only so a call that rang while this
   * device was away shows as missed (`call`), unless it was answered on
   * another device of mine (`taken`).
   */
  | { t: 'p2p'; from: string; payload: P2pPayload; age: number; late: boolean }
  /**
   * Signaling of a group call, from a member of a group I am in, or from
   * another device of mine (it answered or declined: this one stops ringing).
   * `late`: too old to act on; passed on for `ring` (a missed call, which may
   * still be on) and `end` (it is not).
   */
  | { t: 'gcall'; from: string; payload: GroupCallPayload; age: number; late: boolean };

export interface BatchPlan {
  writes: BatchWrites;
  /**
   * Per message: true = of a type this app doesn't know, from someone I trust
   * (it may wait on the server for an app update; the caller applies the
   * limits). Everything else is done with once the writes are committed.
   */
  unknown: boolean[];
  /** Per message: it would have made a pop-up, but its chat is muted here (so no push for it either). */
  quiet: boolean[];
  /** Rows written, as they are at the end, in the order they were first touched (for the open chat). */
  rows: Message[];
  /** Contacts written, and removed, for the chat list. */
  contacts: Contact[];
  gone: string[];
  /** Rows deleted: [peer, id] (off the open chat's list). */
  dropped: [string, string][];
  /** The open chat was removed by another device of mine: close it. */
  closed: string | null;
  effects: Effect[];
}

/** Lists what `planBatch` will read for these messages. Must cover every lookup it makes. */
export function batchNeeds(items: Incoming[], ctx: BatchCtx): BatchNeeds {
  const seen = new Map<string, [string, string]>();
  const rows = new Map<string, [string, string]>();
  const last = new Set<string>();
  const unread = new Set<string>();
  const files = new Set<string>();
  let write = false;
  let media = false;
  let hello = false;
  let devname = false;
  let rem = false;
  let lat = false;
  const row = (peer: string, id: string) => rows.set(rowKey(peer, id), [peer, id]);
  for (const m of items) {
    const p = m.payload;
    if (!p) continue; // decided from the contact list alone
    if (p.t === 'receipt') {
      write = true;
      for (const id of p.ids) row(p.g ?? m.from, id);
      continue;
    }
    seen.set(rowKey(m.from, m.id), [m.from, m.id]);
    if ((p.t === 'p2p' && m.from !== ctx.me) || p.t === 'gcall') continue; // signaling writes nothing
    write = true;
    if (p.t === 'star') {
      // Stars set or taken on another device of mine: the rows they are about, of whatever chat.
      if (m.from === ctx.me) for (const x of p.stars) row(x.p, x.id);
      continue;
    }
    if (p.t === 'sync') {
      if (m.from !== ctx.me) continue;
      // A device's name: only the names kept on this device are read (and written).
      if (p.op === 'devname') {
        devname = true;
        continue;
      }
      // A reminder set or removed, a message scheduled: only the list kept on this device.
      if (p.op === 'remind') {
        rem = true;
        continue;
      }
      if (p.op === 'later') {
        lat = true;
        continue;
      }
      // A reminder that is due: a row in my notes under the envelope's id (is it free?), and the list.
      if (p.op === 'reminder') {
        rem = true;
        row(ctx.me, m.id);
        // The message it is about: one that was deleted meanwhile is not quoted.
        row(p.peer, p.id);
        continue;
      }
      if (p.op === 'msg') {
        row(p.peer, p.msg.id);
        // A reply: its quote is built from the stored row of the quoted message (see Planner.quote).
        if (p.msg.reply) row(p.peer, p.msg.reply.id);
      }
      else if (p.op === 'read') unread.add(p.peer);
      else if (p.op === 'remove') files.add(p.peer);
      // The line "You set disappearing messages to …" takes the envelope's id: is it free?
      else if (p.op === 'timer') row(p.peer, m.id);
      // "You pinned a message": the same, and the message itself (can it be pinned?).
      else if (p.op === 'pinmsg') {
        row(p.peer, m.id);
        if (p.id) row(p.peer, p.id);
      }
      else if (p.op !== 'contact' && p.op !== 'gignore' && p.op !== 'verify' && p.op !== 'chat' && p.op !== 'unread') row(p.peer, p.id);
      if (p.op === 'edit' || p.op === 'delete') last.add(p.peer);
      if (p.op === 'delete' || p.op === 'remove' || p.op === 'opened') media = true;
      // A deleted message's words leave the reminder set for it.
      if (p.op === 'delete') rem = true;
    } else if (m.from === ctx.me) continue;
    else if (p.t === 'edit' || p.t === 'delete') {
      row(p.g ?? m.from, p.id);
      last.add(p.g ?? m.from);
      if (p.t === 'delete') {
        media = true;
        rem = true; // its words leave the reminder set for it
      }
    } else if (p.t === 'react') row(p.g ?? m.from, p.id);
    else if (p.t === 'hello') hello = true;
    else if (p.t === 'timer') row(p.g ?? m.from, m.id);
    else if (p.t === 'pin') {
      row(p.g ?? m.from, m.id);
      if (p.id) row(p.g ?? m.from, p.id);
    }
    // A message must not reuse an id its chat already has (theirs, another member's, or mine).
    else if (p.t === 'text' || p.t === 'media' || p.t === 'contact' || p.t === 'loc') {
      row(p.g ?? m.from, m.id);
      // A reply: its quote is built from the stored row of the quoted message. One more row read, for replies only (see Planner.quote).
      if (p.reply) row(p.g ?? m.from, p.reply.id);
    }
  }
  return {
    stores: write ? ['messages', 'seen', 'contacts', ...(media ? ['media'] : []), ...(hello || devname || rem || lat ? ['kv'] : [])] : ['seen', 'contacts'],
    write,
    seen: [...seen.values()],
    rows: [...rows.values()],
    last: [...last],
    unread: [...unread],
    files: [...files],
    kv: [...(hello ? [ctx.invitesKey] : []), ...(devname ? [DEVICE_NAMES_KEY] : []), ...(rem ? [REMINDERS_KEY] : []), ...(lat ? [LATER_KEY] : [])],
  };
}

/**
 * Decides what a batch of received messages does, in order. Synchronous on
 * purpose: it runs inside the IndexedDB transaction, between its reads and
 * its writes, where nothing may be awaited.
 */
export function planBatch(state: BatchState, items: Incoming[], ctx: BatchCtx): BatchPlan {
  const plan = new Planner(state, ctx);
  const quiet: boolean[] = [];
  const unknown = items.map((m) => {
    plan.hushed = false;
    const u = plan.take(m);
    quiet.push(plan.hushed);
    return u;
  });
  return plan.finish(unknown, quiet);
}

/** The rules of each message type. They read and change the planned state, never the database. */
class Planner {
  private s: BatchState;
  private ctx: BatchCtx;
  /** The open chat; null once it was removed in this batch. */
  private active: string | null;
  private closed: string | null = null;
  /** Keys of the rows to write, in the order first touched. */
  private rows = new Set<string>();
  private contacts = new Set<string>();
  private gone = new Set<string>();
  private cleared = new Set<string>();
  private dropped = new Map<string, [string, string]>();
  private files = new Set<string>();
  private seen: BatchWrites['seen'] = [];
  private kv = new Set<string>();
  private effects: Effect[] = [];
  /** The message being taken makes no pop-up because its chat is muted (see `popUp`). */
  hushed = false;

  constructor(s: BatchState, ctx: BatchCtx) {
    this.s = s;
    this.ctx = ctx;
    this.active = ctx.active;
  }

  private row(peer: string, id: string): Message | undefined {
    return this.s.messages.get(rowKey(peer, id));
  }

  private store(m: Message): void {
    const k = rowKey(m.peer, m.id);
    this.s.messages.set(k, m);
    this.rows.add(k);
    this.dropped.delete(k);
  }

  private save(c: Contact): void {
    this.s.contacts.set(c.pub, c);
    this.contacts.add(c.pub);
    this.gone.delete(c.pub);
  }

  /**
   * A reply's quote as it is stored: built here from this device's own row
   * of the quoted message (who wrote it, what kind, its first words), never
   * from what the reply says about it. Of what arrived only the id is used.
   * A view-once or a disappearing message gives a quote without content. No
   * such message in this chat on this device (never arrived, deleted here, a
   * line about the chat): the quote says so and shows nothing else. Decided
   * when the reply arrives, so it holds for a quoted message that isn't in
   * the loaded part of the chat too.
   */
  private quote(peer: string, q: Quote): Quote {
    const row = this.row(peer, q.id);
    return row && !row.sys ? quoteOfRow(row, this.ctx.me) : missingQuote(q.id, q.author);
  }

  /** The status of a group message of mine, from the members who count now (in the group, not blocked by me). */
  private gstatus(gid: string, mem: Parameters<typeof groupStatus>[0]): Message['status'] {
    return groupStatus(countedMem(mem, this.s.contacts.get(gid)?.group, (p) => this.s.contacts.get(p)?.status === 'blocked'));
  }

  private markSeen(m: Incoming): void {
    this.s.seen.add(rowKey(m.from, m.id));
    this.seen.push({ peer: m.from, id: m.id, at: this.ctx.now });
  }

  /** For a shared contact that arrived: where they live, as seen from here. */
  private cardHome(m: Incoming, p: MsgPayload): { h?: string; hk?: string } {
    if (p.t !== 'contact') return {};
    const s = this.s.contacts.get(m.from);
    const home = m.from === this.ctx.me ? '' : (m.home ?? '');
    return cardHomeFor(p, home, home && s?.home === home ? s.hk : undefined, this.ctx.selfHost, this.ctx.selfKey);
  }

  /** A pop-up for something new in the chat `c`, if the app is in the background: not while the chat is muted, unless `always` (a mention). */
  private popUp(c: Contact, title: string, body: string, always = false): void {
    if (!this.ctx.hidden) return;
    if (isMuted(c, this.ctx.now) && !always) this.hushed = true;
    else this.effects.push({ t: 'notify', title, body, pub: c.pub });
  }

  /** One received message. Returns true if it is of an unknown type from someone I trust. */
  take(m: Incoming): boolean {
    const p = fileAtSender(m.payload, m.from);
    const { me, now } = this.ctx;
    // Only people I trust can make a message wait for an app update.
    if (!p) return m.from === me || this.s.contacts.get(m.from)?.status === 'accepted';
    if (p.t === 'keys') return false; // key handoff between my devices: inbox.ts answers it, nothing is stored
    if (p.t === 'receipt') {
      this.receipt(m, p.kind, p.ids, p.g, Math.min(m.at, now));
      return false;
    }
    // Replays: the server refuses old envelopes, but don't trust it. (The
    // future side is the server's job: the message is stored with my clock.)
    if (m.ts < now - RETENTION_MS - 24 * 3600_000) return false;
    if (this.s.seen.has(rowKey(m.from, m.id))) return false; // duplicate or replayed delivery (also inside this batch)
    if (p.t === 'sync') {
      if (m.from === me) this.sync(p, m); // only my own key may sync
      this.markSeen(m);
      return false;
    }
    if (p.t === 'gstate' || p.t === 'gleave' || p.t === 'gjoin') {
      // A group's state from its owner, a member leaving, or an added member
      // saying yes. Also from my own key: what I did to a group on another
      // device of mine arrives this way.
      if (p.t === 'gstate') this.gstate(m, p);
      else if (p.t === 'gjoin') this.gjoin(m, p);
      else this.gleave(m, p.g);
      this.markSeen(m);
      return false;
    }
    if (m.from !== me && p.t === 'p2p') {
      // Setting up a P2P chat. Not a message: no row, no receipt, no pop-up,
      // nothing written (not even a seen marker; the session id stops repeats).
      // Only from accepted contacts, and only fresh: one that waited on the
      // server for a device that was away is dropped (`at` is the server's
      // stamp; the sender's own clock gets the usual allowance).
      // A call's offer has its own limit: it rings until it is CALL_RING_MS old,
      // also on an app that was closed and is opened from the "Incoming call" push.
      const ttl = p.kind === 'call' ? CALL_RING_MS - CALL_MIN_RING_MS : P2P_SIGNAL_TTL_MS;
      const age = Math.max(0, now - m.at);
      const fresh = age <= ttl && now - m.ts <= ttl + AUTH_SKEW_MS;
      const late = !fresh && (p.kind === 'call' || p.kind === 'taken');
      if ((fresh || late) && this.s.contacts.get(m.from)?.status === 'accepted') this.effects.push({ t: 'p2p', from: m.from, payload: p, age, late });
      return false;
    }
    if (p.t === 'gcall') {
      // Setting up a group call: like the signaling above, nothing is written.
      // From a member of the group (a contact or not), or from my own key:
      // what another device of mine did about a call that rings here too.
      const ttl = p.kind === 'ring' ? CALL_RING_MS - CALL_MIN_RING_MS : P2P_SIGNAL_TTL_MS;
      const age = Math.max(0, now - m.at);
      const fresh = age <= ttl && now - m.ts <= ttl + AUTH_SKEW_MS;
      const late = !fresh && (p.kind === 'ring' || p.kind === 'end');
      if ((fresh || late) && (m.from === me ? !!this.s.contacts.get(p.g)?.group : !!this.member(p.g, m.from)))
        this.effects.push({ t: 'gcall', from: m.from, payload: p, age, late });
      return false;
    }
    if (p.t === 'star') {
      // Messages starred or unstarred on another device of mine (only my own key has a say): per
      // message the newest choice wins (lib/star.ts). One this device doesn't hold (deleted here,
      // gone with its timer, never arrived) is passed over: a star is a mark on a row.
      if (m.from === me) {
        for (const x of p.stars) {
          const row = this.row(x.p, x.id);
          const next = row && applyStar(row, x.on, x.at, now);
          if (next) this.store(next);
        }
      }
      this.markSeen(m);
      return false;
    }
    if (p.t === 'avatar') {
      // A profile photo: a contact's, or my own, changed on another device of mine.
      this.avatar(m, p);
      this.markSeen(m);
      return false;
    }
    // Anything else from my own key does nothing; from others:
    if (m.from === me || p.t === 'p2p') {
      // nothing
    } else if (p.t === 'hello') this.hello(m.from, p);
    else if (p.t === 'timer') this.timer(p.g ?? m.from, m.from, p.ttl, p.at, m, !!p.g);
    else if (p.t === 'pin') this.pin(p.g ?? m.from, m.from, p.id, p.at, m, !!p.g);
    else if (p.t === 'edit' || p.t === 'delete') this.change(m.from, m.ts, p, m.at);
    else if (p.t === 'react') {
      if (p.g) this.groupReact(m.from, p.g, p.id, p.e);
      // Only accepted contacts can react (a stranger's reaction is dropped).
      else if (this.s.contacts.get(m.from)?.status === 'accepted') this.react(m.from, p.id, 'reactThem', p.e);
    } else this.message(m, p);
    this.markSeen(m);
    return false;
  }

  /** A text, photo, audio, file, shared contact or shared place from someone else. */
  /**
   * The receipt for a message that just arrived: "read" if its chat is open,
   * else "delivered". A stored message another device of mine already has
   * (`got`, the inbox says so) was reported as delivered by that device: this
   * one doesn't say it a second time (an envelope, a request and up to two
   * rows at the sender's inbox, for nothing). Its "read" still goes, marked,
   * so it is dropped too where read receipts are off and it would go out as
   * "delivered" (noteReceipt).
   */
  private receiptEffect(m: Incoming, viewing: boolean, g?: string): void {
    if (m.got && !viewing) return;
    this.effects.push({ t: 'receipt', peer: m.from, kind: viewing ? 'read' : 'delivered', id: m.id, ...(g ? { g } : {}), ...(m.got ? { got: true as const } : {}) });
  }

  private message(m: Incoming, p: MsgPayload): void {
    if (p.g) return this.groupMessage(m, p, p.g);
    const { now, hidden } = this.ctx;
    const known = this.s.contacts.get(m.from);
    if (known?.status === 'blocked') return;
    // An id this chat already has (a message of mine, or an older one of theirs) is never written over.
    if (this.row(m.from, m.id)) return;
    const c = { ...(known ?? blankContact(m.from, p.name, 'request', now)) };
    // Accepted contacts keep the name you know them by: they can't rename
    // themselves into someone else.
    if (p.name && c.status === 'request') c.name = p.name;
    const viewing = this.active === m.from && !hidden;
    const accepted = c.status === 'accepted';
    if (accepted) {
      this.wantAvatar(c, m);
      this.heard(c);
    }
    // Ordered by arrival time at the SERVER (its queue key; "now" for a live
    // delivery): a sender can't backdate a message into the past, and a device
    // catching up after a while places the waiting messages where they belong
    // among my own (synced) ones, not all at the bottom.
    // No receipts to people you haven't accepted: they don't learn you're active.
    const arrived = Math.min(m.at, now);
    // A disappearing message counts from when it was sent. One that is past
    // its time already (it waited too long on the way) is never shown.
    const exp = expiryOf(m.ts, p.ttl, now);
    if (exp !== undefined && exp <= now) return this.late(p, m.from);
    const msg: Message = {
      peer: m.from, id: m.id, out: false, ts: arrived, sts: m.ts, rcv: now,
      ...(exp !== undefined ? { ttl: p.ttl, exp } : {}),
      ...(p.t !== 'loc' && p.fwd ? { fwd: true } : {}),
      status: viewing && accepted ? 'seen' : 'received',
      ...contentOf(p, this.ctx.fileId(m.from, m.id), this.cardHome(m, p)),
      ...(p.reply ? { reply: this.quote(m.from, p.reply) } : {}),
      // View once: kept closed until it is opened (lib/once.ts).
      ...this.onceOf(p),
    };
    c.lastTs = Math.max(c.lastTs, arrived);
    Object.assign(c, lastLine(c, msg));
    c.lastOut = false;
    // Counted on the contact as it is in this transaction: a second run can't count twice.
    if (!viewing) c.unread++;
    this.store(msg);
    this.save(c);
    if (accepted) this.receiptEffect(m, viewing);
    // Photos, audio and files from contacts download by themselves (if the setting allows); requests wait for a tap.
    if (msg.media && accepted && this.ctx.autoOk(msg.media)) this.effects.push({ t: 'fetch', msg });
    // Strangers don't get to choose what pops up on your screen.
    this.popUp(c, accepted ? displayName(c) : 'cha7', accepted ? preview(msg) : '');
  }

  /**
   * A disappearing message that arrived after its time: nothing is stored or
   * shown. Its file, if it lies in my own inbox, is let go (this device will
   * never fetch it).
   */
  private late(p: MsgPayload, from: string): void {
    if (p.t === 'media' && (!p.blob.at || p.blob.at === this.ctx.me)) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: blobKey(p.blob), by: from } });
  }

  /** The `once` part of a received message's row (only a text, photo, audio or file can be view once). */
  private onceOf(p: MsgPayload): Pick<Message, 'once'> {
    if ((p.t !== 'text' && p.t !== 'media') || !p.once) return {};
    return { once: { st: 'closed', k: onceKindOf(p.t === 'text' ? 'text' : p.kind, p.t === 'media' ? p.fname : undefined) } };
  }

  /**
   * The pinned message of a chat was changed (`pin`, or the copy of my own
   * change from another device of mine). `id`: the message pinned now; none:
   * unpinned. The newest change wins (`at`, never one from this device's
   * future). Writes the chat's row and, for a pin, a line in the chat
   * ("X pinned a message"). A message this device holds and that can't be
   * pinned (deleted, view once, a line) is not pinned, whatever the other
   * app says; one this device doesn't hold is (the bar then says so).
   * `m`: the envelope (its id becomes the line's id).
   */
  private pin(peer: string, by: string, id: string | undefined, at: number, m: Incoming, inGroup: boolean): void {
    const { me, now } = this.ctx;
    const c = this.s.contacts.get(peer);
    if (!c) return;
    if (by !== me) {
      // From the other side of a 1:1 chat I accepted (a stranger pins nothing), or a member of a group I am in.
      if (inGroup ? !this.member(peer, by) : !!c.group || c.status !== 'accepted') return;
    } else if (c.group?.out) return;
    if (!!c.group !== inGroup && by !== me) return;
    const when = Math.min(at, now);
    if (when <= (c.pinMsgAt ?? 0)) return;
    const { pinMsg: old, ...rest } = c;
    if (!id) {
      this.save({ ...rest, pinMsgAt: when });
      return;
    }
    const target = this.row(peer, id);
    if (target && !pinnable(target)) return;
    if (old?.id === id) {
      this.save({ ...c, pinMsgAt: when });
      return;
    }
    if (this.row(peer, m.id)) return; // never over a row the chat already has
    const arrived = Math.min(m.at, now);
    const line: SysLine = { t: 'pin', by };
    this.save({ ...rest, pinMsg: { id, by }, pinMsgAt: when, lastTs: Math.max(c.lastTs, arrived), lastText: sysPreview(line), lastOut: false });
    this.store({ peer, id: m.id, out: false, kind: 'text', text: '', sys: line, ts: arrived, status: 'seen' });
  }

  /** A message is gone (deleted for everyone): if it was the chat's pinned one, the chat has none now. */
  private unpinIf(peer: string, id: string): void {
    const c = this.s.contacts.get(peer);
    if (c?.pinMsg?.id !== id) return;
    const { pinMsg: _p, ...rest } = c;
    this.save(rest);
  }

  /**
   * The disappearing-messages timer of a chat was changed (`timer`, or the
   * copy of my own change from another device of mine). The newest change
   * wins (`at`, never one from this device's future); one that changes
   * nothing only moves the stamp. Writes the chat's row and a line in the chat.
   * `m`: the envelope (its id becomes the line's id, so a second run writes the same row).
   */
  private timer(peer: string, by: string, ttl: number, at: number, m: Incoming, inGroup: boolean): void {
    const { me, now } = this.ctx;
    let c = this.s.contacts.get(peer);
    if (!c) return;
    if (by !== me) {
      // From the other side of a 1:1 chat (accepted, or still a request: the
      // timer of someone who just added me comes right behind their first
      // message; never from someone I blocked), or a member of a group I am in.
      if (inGroup ? !this.member(peer, by) : !!c.group || c.status === 'blocked') return;
    } else if (c.group?.out || peer === me) return;
    if (!!c.group !== inGroup && by !== me) return;
    const when = Math.min(at, now);
    if (when <= (c.ttlAt ?? 0)) return;
    const { ttl: old, ...rest } = c;
    if ((old ?? 0) === ttl) {
      this.save({ ...c, ttlAt: when });
      return;
    }
    if (this.row(peer, m.id)) return; // never over a row the chat already has
    const arrived = Math.min(m.at, now);
    const line: SysLine = { t: 'timer', by, ...(ttl ? { ttl } : {}) };
    c = { ...rest, ...(ttl ? { ttl } : {}), ttlAt: when, lastTs: Math.max(c.lastTs, arrived), lastText: sysPreview(line), lastOut: false };
    this.save(c);
    this.store({ peer, id: m.id, out: false, kind: 'text', text: '', sys: line, ts: arrived, status: 'seen' });
  }

  /**
   * Is `from` someone whose group payloads count here: on the list (not
   * blocked by me) of a group I am in? Never for a group I am out of: leaving
   * is final. (Someone still pending counts: writing to the group is a "yes".)
   */
  private member(gid: string, from: string): { c: Contact; g: GroupInfo } | null {
    const c = this.s.contacts.get(gid);
    const g = c?.group;
    if (!c || !g || g.out || !listedMembers(g).includes(from)) return null;
    if (this.s.contacts.get(from)?.status === 'blocked') return null; // block always wins
    return { c, g };
  }

  private line(m: Message, c: Contact): string {
    return chatLine(m, c, (pub) => this.s.contacts.get(pub));
  }

  /** A text, photo, audio, file, shared contact or shared place in a group chat, from another member. */
  private groupMessage(m: Incoming, p: MsgPayload, gid: string): void {
    const { now, hidden, me } = this.ctx;
    const hit = this.member(gid, m.from);
    // Not a group of mine, or not from one of its members: dropped without a word.
    if (!hit) return;
    // An id this chat already has (someone else's message, or mine) is never written over.
    if (this.row(gid, m.id)) return;
    const viewing = this.active === gid && !hidden;
    const arrived = Math.min(m.at, now);
    const exp = expiryOf(m.ts, p.ttl, now);
    if (exp !== undefined && exp <= now) return this.late(p, m.from); // a disappearing message past its time (see `message`)
    // Their "yes" didn't get here (or comes later): a message says the same.
    const known = hit.g.pending?.includes(m.from) ? this.joined(hit.c, m.from, arrived - 1) : hit.c;
    const g = known.group!;
    const mentions = validMentions(p.t === 'text' || p.t === 'media' ? p.mentions : undefined, g.members);
    const msg: Message = {
      peer: gid, id: m.id, out: false, from: m.from, ts: arrived, sts: m.ts, rcv: now,
      ...(exp !== undefined ? { ttl: p.ttl, exp } : {}),
      ...(p.t !== 'loc' && p.fwd ? { fwd: true } : {}),
      status: viewing ? 'seen' : 'received',
      ...contentOf(p, this.ctx.fileId(gid, m.id), this.cardHome(m, p)),
      ...(p.reply ? { reply: this.quote(gid, p.reply) } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...this.onceOf(p),
    };
    const mine = mentions.includes(me);
    // The name they give themselves: shown where they are no contact of mine.
    const names = p.name && g.names?.[m.from] !== p.name ? { ...g.names, [m.from]: p.name } : g.names;
    const c: Contact = {
      ...known,
      group: { ...g, ...(names ? { names } : {}), ...(mine && !viewing ? { mentions: (g.mentions ?? 0) + 1 } : {}) },
    };
    c.lastTs = Math.max(c.lastTs, arrived);
    // An album: "Ann: 3 photos" (the count from lastLine, the name from line).
    const al = lastLine(c, msg);
    c.lastText = al.lastAlN && al.lastAlN > 1 ? this.line(msg, c).replace(/Photo(: .*)?$/, al.lastText) : this.line(msg, c);
    c.lastAl = al.lastAl;
    c.lastAlN = al.lastAlN;
    c.lastOut = false;
    if (!viewing) c.unread++;
    this.store(msg);
    this.save(c);
    // Receipts go to the sender alone, like in any chat (and say which group the message is in).
    this.receiptEffect(m, viewing, gid);
    if (msg.media && this.ctx.autoOk(msg.media)) this.effects.push({ t: 'fetch', msg });
    // A muted group stays quiet, except when the message mentions me.
    this.popUp(c, displayName(c), `${memberName(m.from, this.s.contacts.get(m.from), c.group)}: ${preview(msg)}`, mine);
  }

  /** Another member's reaction in a group chat (one per member and message; '' takes it back). */
  private groupReact(from: string, gid: string, id: string, e: Reaction | ''): void {
    if (!this.member(gid, from)) return;
    const cur = this.row(gid, id);
    if (!cur || cur.deleted || cur.sys) return;
    const { reacts: old, ...rest } = cur;
    const reacts = { ...old };
    if (e) reacts[from] = e;
    else delete reacts[from];
    this.store(Object.keys(reacts).length ? { ...rest, reacts } : rest);
  }

  /**
   * A group's state arrived (`gstate`): taken only if the rules of
   * judgeGroupState hold (signed by the owner, a higher version, sent by the
   * signer; a first one only if I am a member). Writes the group's row and
   * the lines for the chat.
   */
  private gstate(m: Incoming, p: GroupStatePayload): void {
    const { me, now, hidden } = this.ctx;
    const next = p.state;
    const c = this.s.contacts.get(next.id);
    if (c && !c.group) return;
    const g = c?.group;
    if (m.from !== me && this.s.contacts.get(m.from)?.status === 'blocked') return;
    const at = Math.min(m.at, now);
    // Out of it: nothing a state says is taken. (One that adds me again asks first.)
    if (c && g?.out) return this.gstateOut(m, p, c, g, at);
    const v = judgeGroupState({
      have: g ? { owner: g.owner, ver: g.ver, members: g.members } : undefined,
      next, via: p.via, me, from: m.from, sigOk: this.ctx.groupSigOk,
    });
    if (!v.ok) return;
    if (!g && m.from !== me) {
      // Into a group only by someone I accepted as a contact: otherwise anyone
      // who knows my key could put me in a group and write to me around the
      // message-request limits.
      if (this.s.contacts.get(m.from)?.status !== 'accepted') return;
      // A group that already existed (not its first version): I am asked first.
      // Only a group made with me in it is joined at once.
      if (next.ver > 1) return this.invite(m, p, undefined, at);
    }
    const before = g ? g.members : [];
    const { contact, lines } = applyState(c, next, { me, now: at, out: v.out, names: p.names, pending: p.pending, hosts: p.hosts });
    this.save(contact);
    lines.forEach((line, i) => this.store(sysRow(next.id, next.ver, String(i), line, at)));
    // People who became (or stopped being) members of a group of mine: my inbox treats them differently now.
    this.effects.push({ t: 'members', pubs: [...new Set([...before, ...next.members])].filter((x) => x !== me) });
    if (!g && !v.out && hidden && m.from !== me) {
      this.effects.push({ t: 'notify', title: displayName(contact), body: 'You were added to a group', pub: next.id });
    }
  }

  /**
   * A state for a group I am out of (I left, was removed, or was invited and
   * haven't answered). The chat doesn't change: no line, no new name, no
   * member list. Only two things can happen, both to the invitation:
   * - a valid state that has me as a member becomes the invitation (the
   *   newest one replaces an older one), from an accepted contact only, and
   *   not one I already ignored;
   * - a later state by whoever invited me that no longer has me takes the
   *   invitation back.
   * "Valid" is judgeGroupState, against the state I held when I went out, or
   * against the invitation's own state (so the inviter's next version counts).
   */
  private gstateOut(m: Incoming, p: GroupStatePayload, c: Contact, g: GroupInfo, at: number): void {
    const { me } = this.ctx;
    if (m.from === me) return; // I can't own a group I am out of
    const next = p.state;
    const inv = g.invite;
    const judge = (have: { owner: string; ver: number; members: string[]; out?: boolean }) =>
      judgeGroupState({ have, next, via: p.via, me, from: m.from, sigOk: this.ctx.groupSigOk }).ok;
    const onInvite = !!inv && judge({ owner: inv.state.owner, ver: inv.state.ver, members: inv.state.members });
    if (!next.members.includes(me)) {
      if (onInvite) this.uninvite(c, g);
      return;
    }
    // An invited row holds nothing but its invitation: only that chain counts.
    const onHeld = g.out !== 'invited' && judge({ owner: g.owner, ver: g.ver, members: g.members, out: true });
    if (!onInvite && !onHeld) return;
    if (next.ver <= Math.max(g.declined ?? 0, inv?.state.ver ?? 0)) return;
    if (this.s.contacts.get(m.from)?.status !== 'accepted') return;
    this.invite(m, p, c, at);
  }

  /** Keeps a checked state that adds me as an invitation: on the group's row if I was in it before, else on a new row that is nothing but the invitation. */
  private invite(m: Incoming, p: GroupStatePayload, c: Contact | undefined, at: number): void {
    const next = p.state;
    const invite: GroupInvite = { state: next, by: m.from, at, ...(p.names ? { names: p.names } : {}), ...(p.pending ? { pending: p.pending } : {}), ...(p.hosts ? { hosts: p.hosts } : {}) };
    const back = !!c?.group && c.group.out !== 'invited';
    const row: Contact = back
      ? { ...c!, group: { ...c!.group!, invite } }
      : {
          ...(c ?? { ...blankContact(next.id, next.name, 'accepted', at), lastTs: at }),
          name: next.name,
          group: { members: next.members, owner: next.owner, ver: next.ver, sig: next.sig, ...(next.homes ? { homes: next.homes } : {}), out: 'invited', invite },
        };
    this.save(row);
    this.popUp(row, next.name, `${memberName(m.from, this.s.contacts.get(m.from), { names: p.names })} added you${back ? ' back' : ''}. Join?`);
  }

  /** An invitation is gone (taken back, or ignored on another device of mine). A row that was only the invitation goes with it. */
  private uninvite(c: Contact, g: GroupInfo, declined?: number): void {
    if (g.out === 'invited') {
      this.s.contacts.delete(c.pub);
      this.contacts.delete(c.pub);
      this.gone.add(c.pub);
      if (this.active === c.pub) {
        this.closed = c.pub;
        this.active = null;
      }
      return;
    }
    const { invite: _i, ...rest } = g;
    this.save({ ...c, group: { ...rest, ...(declined ? { declined: Math.max(rest.declined ?? 0, declined) } : {}) } });
  }

  /** A member is no longer pending: the row says so and the chat gets "X joined". Returns the row as it is now. */
  private joined(c: Contact, who: string, at: number): Contact {
    const next = memberJoined(c, who);
    if (next === c) return c;
    const line: SysLine = { t: 'join', who };
    const row = { ...next, lastTs: Math.max(next.lastTs, at), lastText: sysPreview(line), lastOut: false };
    this.save(row);
    this.store(sysRow(c.pub, c.group!.ver, joinTag(who), line, at));
    // The group's timer isn't part of its signed state: its owner tells whoever comes in.
    if (row.group?.owner === this.ctx.me && row.ttlAt) this.effects.push({ t: 'gtimer', g: c.pub, who });
    return row;
  }

  /**
   * "Yes" to being added (`gjoin`). From a member who was pending: they are
   * in, and the chat says so. From my own key: another device of mine tapped
   * Join, so the invitation this device holds is accepted here too. From
   * someone the list doesn't name yet: remembered for the state that adds them.
   */
  private gjoin(m: Incoming, p: GroupJoinPayload): void {
    const { me, now } = this.ctx;
    const c = this.s.contacts.get(p.g);
    const g = c?.group;
    if (!c || !g) return;
    const at = Math.min(m.at, now);
    if (m.from === me) {
      const done = acceptInvite(c, { me, now: at });
      if (!done) return;
      this.save(done.contact);
      for (const line of done.lines) this.store(sysRow(c.pub, done.contact.group!.ver, joinTag(me), line, at));
      this.effects.push({ t: 'members', pubs: done.contact.group!.members.filter((x) => x !== me) });
      return;
    }
    if (g.out) {
      // Out of it: final. Only the waiting invitation learns that someone
      // else who was added has said yes meanwhile. Their "yes" went to
      // everyone on the list once, me included; dropped here, they would
      // stay "invited" for this device after my own Join, and nothing I
      // write would go to them.
      const inv = g.invite;
      if (inv?.pending?.includes(m.from) && inv.state.members.includes(m.from)) {
        const { pending: _p, ...rest } = inv;
        const pending = inv.pending.filter((x) => x !== m.from);
        this.save({ ...c, group: { ...g, invite: { ...rest, ...(pending.length ? { pending } : {}) } } });
      }
      return;
    }
    if (this.s.contacts.get(m.from)?.status === 'blocked') return;
    if (!g.members.includes(m.from)) {
      const row = earlyJoin(c, m.from);
      if (row !== c) this.save(row);
      return;
    }
    if (!g.gone?.includes(m.from)) this.joined(c, m.from, at);
  }

  /** A member says they left (`gleave`), or another device of mine left for me. */
  private gleave(m: Incoming, gid: string): void {
    const { me, now } = this.ctx;
    const c = this.s.contacts.get(gid);
    const g = c?.group;
    const who = m.from;
    if (!c || !g || g.out || !listedMembers(g).includes(who)) return;
    // An owner hands the group over before leaving; only my own device may say I (the owner, alone) left.
    if (who === g.owner && who !== me) return;
    const at = Math.min(m.at, now);
    const line: SysLine = { t: 'leave', who };
    const { mentions: _mn, ...rest } = g;
    const group: GroupInfo = who === me ? { ...rest, out: 'left' } : { ...g, gone: [...(g.gone ?? []), who] };
    this.save({ ...c, group, lastTs: Math.max(c.lastTs, at), lastText: sysPreview(line), lastOut: false });
    this.store(sysRow(gid, g.ver, `L${who.slice(0, 11)}`, line, at));
    this.effects.push({ t: 'members', pubs: g.members.filter((x) => x !== me) });
    // Mine to keep in order: the next version of the state drops them for everyone.
    if (g.owner === me && who !== me) this.effects.push({ t: 'gdrop', g: gid, who });
  }

  /** The other side (in a group: the member who wrote it) edited or deleted one of their own messages. */
  private change(from: string, ts: number, p: Extract<Payload, { t: 'edit' | 'delete' }>, at: number): void {
    const peer = p.g ?? from;
    const c = this.s.contacts.get(peer);
    if (!c || c.status === 'blocked') return;
    if (p.g ? !this.member(p.g, from) : !!c.group) return;
    const orig = this.row(peer, p.id);
    // Only their own messages, only inside the window (by their clock: both stamps are theirs).
    if (!orig || orig.out || orig.deleted || orig.sys) return;
    if (p.g && orig.from !== from) return; // in a group: only whoever wrote it
    const age = ts - (orig.sts ?? orig.ts);
    // Also by times the sender can't set: when the server got the change, after
    // the original arrived here. (A late delivery of both is never refused: the
    // original then arrived late too.) Stops a modified app backdating its stamps.
    const realAge = at - orig.ts;
    if (p.t === 'edit') {
      const max = EDIT_WINDOW_MS + WINDOW_SLACK_MS;
      // A view-once message is never edited: what was sent is what is shown, once.
      // Nor is a shared contact or place: there is no text to edit.
      if (orig.once || orig.card || orig.loc) return;
      if (age > max || realAge > max || (!p.text && !orig.media)) return;
      // Their newest edit wins, whatever order the edits arrive in (by their own stamp on each).
      // Two with the same stamp: every device keeps the same one.
      const had = orig.ets ?? 0;
      if (ts < had || (ts === had && p.text <= orig.text)) return;
      this.store({ ...orig, text: p.text, edited: this.ctx.now, ets: ts });
    } else {
      const max = DELETE_WINDOW_MS + WINDOW_SLACK_MS;
      if (age > max || realAge > max) return;
      this.wipe(orig);
    }
    this.refreshLast(peer);
  }

  /** This device has the message's file, or won't ask for it any more. */
  private done(m: Message): void {
    for (const frame of fileDone(m, this.ctx.me)) this.effects.push({ t: 'frame', frame });
  }

  /** Turns a message into a "deleted" placeholder and drops its file. */
  private wipe(m: Message): void {
    if (m.media) {
      this.files.add(m.media.id);
      // (The server knows the file by the id it is stored under there, not by this row's own.)
      if (!m.out && !m.media.have) this.done(m);
      this.effects.push({ t: 'dropUrl', id: m.media.id });
    }
    // Reactions go with the message: a pill on a placeholder couldn't be taken back.
    const { media: _m, reply: _r, edited: _e, reactMe: _rm, reactThem: _rt, reacts: _rs, mentions: _mn, once: _o, al: _al, card: _cd, loc: _lc, ...rest } = m;
    const gone: Message = { ...rest, text: '', deleted: true };
    this.store(gone);
    this.unpinIf(m.peer, m.id);
    this.unquote(gone);
  }

  /**
   * A message was deleted by whoever sent it: a reminder I set for it stays,
   * without the message's words. The quote kept with the reminder becomes
   * the one of the deleted row; one that arrived already is put right after
   * the commit (its row in my notes); one still held is put right when it
   * arrives (see `reminder`).
   */
  private unquote(gone: Message): void {
    const all = cleanReminders(this.s.kv.get(REMINDERS_KEY));
    const key = remKey(gone.peer, gone.id);
    const cur = all[key];
    if (!cur) return;
    if (cur.q) this.held(REMINDERS_KEY, { ...all, [key]: { ...cur, q: quoteOfRow(gone, this.ctx.me) } });
    this.effects.push({ t: 'unquote', peer: gone.peer, id: gone.id });
  }

  /**
   * A view-once message is done with on this device (opened on another
   * device of mine): its content goes, the row stays as "Opened".
   */
  private consume(m: Message): void {
    if (m.media) {
      this.files.add(m.media.id);
      // Never loaded here: this device won't ask for it any more.
      if (!m.media.have) this.done(m);
      this.effects.push({ t: 'dropUrl', id: m.media.id });
    }
    this.store(onceScrub(m, 'opened', this.ctx.now));
  }

  /**
   * Recomputes the chat-list preview from the newest message: the newest
   * stored row was read for this peer (`needs.last`), and the rows this batch
   * added are in the state too. Same order as the byPeerTs index: time, then id.
   */
  private refreshLast(peer: string): void {
    const c = this.s.contacts.get(peer);
    if (!c) return;
    let last: Message | undefined;
    for (const m of this.s.messages.values()) {
      if (m.peer === peer && (!last || m.ts > last.ts || (m.ts === last.ts && m.id > last.id))) last = m;
    }
    this.save({ ...c, lastText: last ? this.line(last, c) : '', lastOut: last?.out ?? false });
  }

  private react(peer: string, id: string, who: 'reactMe' | 'reactThem', e: Reaction | ''): void {
    const cur = this.row(peer, id);
    if (!cur || cur.deleted) return;
    const { [who]: _old, ...rest } = cur;
    this.store(e ? { ...rest, [who]: e } : rest);
  }

  /**
   * Ticks for my own messages: only ever forward (delivered, then read). In a
   * group (`g`) each member's receipt is noted with its time, and the
   * message's one status is worked out from all of them. In a 1:1 chat the
   * times go into the row's `rc`.
   */
  private receipt(m: Incoming, kind: ReceiptKind, ids: string[], g: string | undefined, at: number): void {
    const peer = m.from;
    // Out of the group: its receipts are dropped like everything else.
    if (g && this.s.contacts.get(g)?.group?.out !== undefined) return;
    // A receipt in a 1:1 chat only comes from someone who accepted me.
    const who = g ? undefined : this.s.contacts.get(peer);
    if (who?.status === 'accepted') {
      const c = { ...who };
      this.wantAvatar(c, m);
      this.heard(c);
      if (c.avWait !== who.avWait || c.avAsk !== who.avAsk) this.save(c);
    }
    for (const id of ids) {
      const msg = this.row(g ?? peer, id);
      if (!msg || !msg.out) continue;
      // "Opened" is only ever said of a view-once message of mine.
      if (kind === 'opened' && msg.once?.st !== 'out') continue;
      if (g) {
        const mem = memberReceipt(msg.mem, peer, kind, at);
        if (mem && mem !== msg.mem) this.store({ ...msg, mem, status: this.gstatus(g, mem) });
        continue;
      }
      if (kind === 'opened') {
        // Opened means it arrived; whether it shows as "read" stays with the read receipt.
        if (!msg.once!.at) this.store({ ...msg, once: { ...msg.once!, at }, status: RANK[msg.status] >= RANK.delivered ? msg.status : 'delivered', rc: receiptTimes(msg.rc, 'delivered', at) });
        continue;
      }
      if (RANK[msg.status] >= RANK[kind]) continue;
      // The time is kept with it: the ticks say "Read 21:07".
      this.store({ ...msg, status: kind, rc: receiptTimes(msg.rc, kind, at) });
    }
  }

  /**
   * A contact I added shows they know me (a message, a receipt, their own
   * photo), or my first message to them left: my profile photo no longer
   * waits (`avWait`, see db.ts). Changes `c` in place; the caller saves it.
   */
  private heard(c: Contact): void {
    if (!c.avWait) return;
    delete c.avWait;
    delete c.avKeys;
    this.effects.push({ t: 'avatar' });
  }

  /**
   * This contact knows me, and I have no photo of theirs, not even a removed
   * one: they may have none, or it got lost on the way (they think I have it).
   * Their app is asked, once a week at most. Not right after they became a
   * contact, nor at the first sign that they know me (`avWait`, so before
   * `heard`): then it is on its way by itself. Changes `c` in place.
   */
  private wantAvatar(c: Contact, m: Incoming): void {
    const { now } = this.ctx;
    // (`got`: another device of mine has this one already, and asks if needed.)
    // (`at` 1: this app was older when they asked for mine, and took that for a removed photo.)
    if ((c.av && c.av.at > 1) || c.avWait || m.got || now - c.added < AVATAR_ASK_AFTER_MS) return;
    if (c.avAsk !== undefined && c.avAsk <= now && now - c.avAsk < AVATAR_ASK_EVERY_MS) return;
    c.avAsk = now;
    this.effects.push({ t: 'avatarAsk', pub: c.pub });
  }

  /**
   * A profile photo was set or removed (`img` empty). Taken only from a
   * contact I accepted, and kept on their row: nothing of it is stored from
   * a request, a blocked person or someone without a row here. (Whoever adds
   * me sends theirs once I accepted: their app waits until it hears from
   * me, and mine sends my photo when I accept.) My own, changed on another
   * device of mine, is kept on the row of the chat with myself; that device
   * sends it to my contacts, so here they count as sent. The newest change
   * wins (`at`, never one from this device's future).
   * `ask`: a contact has no photo of mine. It is sent again, once an hour at most.
   */
  private avatar(m: Incoming, p: AvatarPayload): void {
    const from = m.from;
    const { me, now } = this.ctx;
    const had = this.s.contacts.get(from);
    if (!had || had.group || had.status !== 'accepted') return;
    const c = { ...had };
    if (from !== me) this.heard(c);
    if (p.ask) {
      if (from === me) return;
      const again = c.avTold === undefined || c.avTold > now || now - c.avTold >= AVATAR_TELL_EVERY_MS;
      if (again && !m.got) {
        c.avTold = now;
        delete c.avSent;
        this.effects.push({ t: 'avatar' });
      }
      return this.save(c);
    }
    const at = Math.min(p.at, now);
    if ((c.av?.at ?? 0) >= at) {
      if (c.avWait !== had.avWait) this.save(c);
      return;
    }
    c.av = { at, ...(p.img ? { img: p.img } : {}) };
    this.save(c);
    if (from !== me) return;
    for (const x of [...this.s.contacts.values()]) {
      if (x.group || x.pub === me || x.status !== 'accepted' || x.avWait || x.avSent === at) continue;
      // Never had a photo of mine and there is none now: nothing was sent to them.
      if (!p.img && x.avSent === undefined) continue;
      this.save({ ...x, avSent: at });
    }
  }

  /**
   * Someone joined with one of my invites: add them as a contact. Only a
   * proof from an invite this device created counts; anything else is
   * dropped silently (a stranger can't use "hello" to skip the request list).
   */
  private hello(from: string, p: HelloPayload): void {
    const { now, invitesKey } = this.ctx;
    const mine = (this.s.kv.get(invitesKey) as Record<string, number> | undefined) ?? {};
    if (!(mine[p.inv] > now)) return;
    const left = { ...mine };
    delete left[p.inv]; // single use
    this.s.kv.set(invitesKey, left);
    this.kv.add(invitesKey);
    const existing = this.s.contacts.get(from);
    if (existing?.status === 'blocked') return;
    const c = { ...(existing ?? blankContact(from, p.name, 'accepted', now)) };
    if (c.status === 'request' || !c.name) c.name = p.name;
    c.status = 'accepted';
    delete c.avWait;
    delete c.avKeys;
    c.lastTs = Math.max(c.lastTs, now);
    c.lastText = 'Joined with your invite';
    c.lastOut = false;
    this.save(c);
    this.effects.push({ t: 'frame', frame: { t: 'contact', pub: from, state: 'accepted' } });
    this.effects.push({ t: 'syncContact', pub: from });
    if (existing?.status !== 'accepted') this.effects.push({ t: 'started', pub: from });
    // They know me (they joined with my invite): my profile photo goes to them.
    this.effects.push({ t: 'avatar' });
    this.popUp(c, displayName(c), 'Joined with your invite');
  }

  /** Something I did on another device of mine. `m`: the envelope it came in. */
  private sync(p: SyncPayload, m: Incoming): void {
    const peer = p.peer;
    const { me, now } = this.ctx;
    if (p.op === 'devname') {
      // The name of one of my devices: the newest wins (devices.ts). Kept for a
      // device this one doesn't know yet too; nothing for the server, no row, no chat.
      if (peer !== me) return;
      const next = applyDeviceName(cleanDeviceNames(this.s.kv.get(DEVICE_NAMES_KEY)), p, now);
      if (!next) return;
      this.s.kv.set(DEVICE_NAMES_KEY, next);
      this.kv.add(DEVICE_NAMES_KEY);
      // One per batch is enough: the last one has every change.
      this.effects = this.effects.filter((e) => e.t !== 'devnames');
      this.effects.push({ t: 'devnames', names: next });
      return;
    }
    if (p.op === 'remind') {
      // A reminder set, changed or removed on another device of mine: the newest change wins (lib/held.ts).
      this.held(REMINDERS_KEY, applyRemind(cleanReminders(this.s.kv.get(REMINDERS_KEY)), { peer, id: p.id, rid: p.rid, at: p.at, set: p.set }, now));
      return;
    }
    if (p.op === 'later') {
      // A message scheduled, changed or taken back on another device of mine. Never one to myself.
      if (peer !== me) this.held(LATER_KEY, applyLater(cleanLater(this.s.kv.get(LATER_KEY)), { peer, id: p.id, at: p.at, set: p.set, ...(p.msg ? { msg: p.msg } : {}) }, now));
      return;
    }
    if (p.op === 'reminder') return this.reminder(p, m);
    if (peer === me) {
      // My notes chat: its messages and their changes sync, and the name I gave
      // it. From a `contact` op only the alias is taken: no status, no name,
      // nothing for the server. Read and remove ops don't apply to it.
      if (p.op === 'contact') {
        const c = this.s.contacts.get(peer);
        if (c && c.alias !== p.alias) this.save({ ...c, alias: p.alias });
        return;
      }
      // (`read`: a reminder that arrived is the one thing in my notes that can be unread.)
      if (p.op !== 'msg' && p.op !== 'edit' && p.op !== 'delete' && p.op !== 'react' && p.op !== 'want' && p.op !== 'ready' && p.op !== 'chat' && p.op !== 'pinmsg' && p.op !== 'note' && p.op !== 'read') return;
    }
    // Only my notes have long notes and archived ones.
    if (peer !== me && (p.op === 'note' || (p.op === 'msg' && p.msg.note) || (p.op === 'edit' && p.note))) return;
    if (p.op === 'note') {
      // A note archived or unarchived, trashed or taken back, on another device of mine:
      // the newest change of its kind wins (never one from this device's future).
      const row = this.row(peer, p.id);
      const when = Math.min(p.at, now);
      if (!row || !row.out || row.sys || row.deleted) return;
      if (p.trash !== undefined) {
        if (when <= (row.trashAt ?? 0)) return;
        const { trash: _t, ...rest } = row;
        this.store({ ...rest, ...(p.trash ? { trash: true as const } : {}), trashAt: when });
        // In the trash it is no longer the pinned note, and the chat list's line is another note's.
        if (p.trash) this.unpinIf(peer, p.id);
        this.effects.push({ t: 'relast', peer });
        return;
      }
      if (when <= (row.archAt ?? 0)) return;
      const { arch: _a, ...rest } = row;
      this.store({ ...rest, ...(p.arch ? { arch: true as const } : {}), archAt: when });
      return;
    }
    // A group chat: only one this device holds (its state comes as `gstate`, never through sync).
    const grp = isGroupId(peer) ? this.s.contacts.get(peer) : undefined;
    if (isGroupId(peer) && !grp?.group && p.op !== 'remove') return;
    if (p.op === 'gignore') {
      // Another device of mine ignored the invitation: it goes here too (unless a newer one came since).
      const g = grp?.group;
      if (grp && g?.out && g.invite && g.invite.state.ver <= p.ver) this.uninvite(grp, g, p.ver);
      return;
    }
    // Out of the group: nothing is added to the chat or changed in it, also not by a copy from another device of mine.
    if (grp?.group?.out && (p.op === 'msg' || p.op === 'edit' || p.op === 'react' || p.op === 'pinmsg')) return;
    if (p.op === 'timer') return this.timer(peer, me, p.ttl, p.at, m, isGroupId(peer));
    if (p.op === 'pinmsg') return this.pin(peer, me, p.id, p.at, m, isGroupId(peer));
    if (p.op === 'verify') {
      const c = this.s.contacts.get(peer);
      if (!c || c.group || !!c.verified === p.on) return;
      const { verified: _v, ...rest } = c;
      this.save(p.on ? { ...rest, verified: true } : rest);
      return;
    }
    if (p.op === 'chat') {
      const c = this.s.contacts.get(peer);
      if (!c || (!!c.pinned === p.pin && !!c.archived === p.arch)) return;
      const { pinned: _p, archived: _a, ...rest } = c;
      this.save({ ...rest, ...(p.pin ? { pinned: true } : {}), ...(p.arch ? { archived: true } : {}) });
      return;
    }
    if (p.op === 'unread') {
      // Marked as unread on another device of mine. Not a chat that is open in front here.
      const c = this.s.contacts.get(peer);
      if (!c || c.marked || c.status !== 'accepted' || (this.active === peer && !this.ctx.hidden)) return;
      this.save({ ...c, marked: true });
      return;
    }
    if (p.op === 'opened') {
      const m = this.row(peer, p.id);
      if (m && !m.out && !m.deleted && m.once?.st === 'closed') this.consume(m);
      return;
    }
    if (p.op === 'want') {
      this.effects.push({ t: 'share', peer, id: p.id });
      return;
    }
    if (p.op === 'ready') {
      const m = this.row(peer, p.id);
      if (!m?.media || m.media.have || m.deleted) return;
      // Removed here with "Clean up", and another device of mine asked for it: it stays away, and the server need not keep it for this one.
      if (m.media.removed && !m.media.asked) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: blobKey(m.media), by: this.ctx.me } });
      else this.effects.push({ t: 'fetch', msg: m });
      return;
    }
    if (p.op === 'react') return this.react(peer, p.id, 'reactMe', p.e);
    if (p.op === 'contact') {
      if (isGroupId(peer)) return;
      const had = this.s.contacts.get(peer);
      const c = had ?? blankContact(peer, p.name, p.status, now);
      // Newly a contact, on another device of mine: that device sends them my profile photo, this one counts it as sent.
      const mine = this.s.contacts.get(me)?.av?.at;
      // (`aw`: it hasn't yet, they may not know me. Then it waits here too, and goes from whichever of my devices hears from them.)
      const fresh = p.status === 'accepted' && had?.status !== 'accepted';
      const sent = !fresh ? {} : p.aw ? { avWait: true } : mine !== undefined ? { avSent: mine } : {};
      // The server they live on, if another one than mine: taken from my own device for a contact
      // new here; one this device has already keeps the server it has (see shared/src/fed.ts `homeMatches`).
      // (Its key, once one device learned it, is taken for the same server.)
      const home = !had && p.h ? { home: p.h, ...(p.hk ? { hk: p.hk } : {}) } : had && p.h && p.hk && had.home === p.h && !had.hk ? { hk: p.hk } : {};
      this.save({ ...c, status: p.status, name: c.name || p.name, alias: p.alias, ...sent, ...home });
      // Tell the server too (idempotent): the device that made the change may have been offline.
      this.effects.push({ t: 'frame', frame: { t: 'contact', pub: peer, state: p.status } });
      return;
    }
    if (p.op === 'remove') return this.remove(peer);
    if (p.op === 'read') {
      const c = this.s.contacts.get(peer);
      if (c && (c.unread || c.group?.mentions || c.marked)) {
        const { marked: _mk, ...rest } = c;
        this.save({ ...rest, unread: 0, ...(c.group ? { group: { ...c.group, mentions: 0 } } : {}) });
      }
      // Every unread row of this chat is in the state (`needs.unread`), and the ones this batch added.
      for (const m of this.s.messages.values()) {
        if (m.peer === peer && !m.out && m.status === 'received') this.store({ ...m, status: 'seen' });
      }
      return;
    }
    if (p.op === 'msg') {
      const existing = this.row(peer, p.msg.id);
      if (existing) {
        // My own copy: tell my inbox this device has the file.
        if (existing.media?.have) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: blobKey(existing.media), by: me } });
        return;
      }
      // A disappearing message of mine that is past its time already: not kept here either.
      const exp = expiryOf(p.msg.ts, p.msg.ttl, now);
      if (exp !== undefined && exp <= now) {
        if (p.msg.blob) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: p.msg.blob, by: me } });
        else if (p.msg.media) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: blobKey(p.msg.media.blob), by: me } });
        return;
      }
      const c = { ...(this.s.contacts.get(peer) ?? blankContact(peer, '', 'accepted', now)) };
      // A message of mine to them went out from another device of mine: a profile photo that waited
      // here only for their keys follows from this one. (One that waits for them to accept me stays waiting.)
      if (!c.group && peer !== me && c.status === 'accepted' && c.avKeys) this.heard(c);
      // In a group: who it went to (the members now), so their receipts can be noted here too.
      const mem = c.group ? Object.fromEntries(otherMembers(c.group, me).map((x) => [x, { st: 'sent' as const }])) : undefined;
      const mentions = c.group ? validMentions(p.msg.mentions, c.group.members) : [];
      const msg: Message = {
        // Its clock may run ahead of mine: never place it in my future.
        peer, id: p.msg.id, out: true, kind: p.msg.kind, text: p.msg.text, ts: Math.min(p.msg.ts, now), status: mem ? this.gstatus(peer, mem) : 'sent',
        ...(mem ? { mem } : {}),
        ...(exp !== undefined ? { ttl: p.msg.ttl, exp } : {}),
        ...(mentions.length ? { mentions } : {}),
        ...(p.msg.fwd ? { fwd: true } : {}),
        ...(p.msg.reply ? { reply: this.quote(peer, p.msg.reply) } : {}),
        ...(p.msg.media
          ? { media: { ...metaFrom({ ...p.msg.media, t: 'media', name: '' } as MediaPayload, this.ctx.fileId(peer, p.msg.id)), uploaded: true } }
          : {}),
        // A view-once message I sent: the copy has no content, only what it was.
        ...(p.msg.once ? { once: { st: 'out' as const, k: p.msg.once } } : {}),
        ...(p.msg.al && p.msg.media ? { al: p.msg.al } : {}),
        ...(p.msg.card ? { card: p.msg.card } : {}),
        ...(p.msg.loc ? { loc: p.msg.loc } : {}),
        // A long note: `text` is its caption until the text itself has come (its file is fetched after the commit).
        ...(p.msg.note ? { note: p.msg.note } : {}),
      };
      // Its file lies in my own inbox for the group's readers: this device will never fetch it.
      if (p.msg.blob) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: p.msg.blob, by: me } });
      this.store(msg);
      this.save({ ...c, lastTs: Math.max(c.lastTs, msg.ts), ...lastLine(c, msg), lastOut: true });
      if (msg.media && this.ctx.autoOk(msg.media)) this.effects.push({ t: 'fetch', msg });
      if (msg.note) this.effects.push({ t: 'fetchNote', peer, id: msg.id });
      return;
    }
    const orig = this.row(peer, p.id);
    if (orig?.rmd && peer === me && p.op === 'delete') {
      // A reminder that arrived, deleted on another device of mine: it goes here too.
      // (The one row of my notes that is not mine to have sent; only there, never in another chat.)
      const c = this.s.contacts.get(me);
      if (orig.status === 'received' && c?.unread) this.save({ ...c, unread: c.unread - 1 });
      return this.drop(orig);
    }
    if (!orig || !orig.out || orig.sys) return;
    if (p.op === 'edit') {
      if (orig.once || orig.card || orig.loc) return; // never edited
      // The newest edit wins, whatever order they arrive in (never one from this device's future).
      // Two in the same millisecond: every device keeps the same one.
      const when = Math.min(p.at, now);
      const had = orig.edited ?? 0;
      const newer = when > had || (when === had && !p.note && p.text > orig.text);
      if (!newer) {
        // The file of a long note's edit that lost: this device will never fetch it.
        if (p.note) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: p.note.id, by: me } });
        return;
      }
      // A file this row still waited for is not needed any more.
      if (orig.note && orig.note.id !== p.note?.id) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: orig.note.id, by: me } });
      const { note: _n, ...rest } = orig;
      if (p.note) {
        // A long note: the text from before stays (or the caption, if this device never had more)
        // until the new text is here; its file is fetched after the commit.
        this.store({ ...rest, text: orig.text || p.text, edited: when, note: p.note });
        this.effects.push({ t: 'fetchNote', peer, id: orig.id });
      } else this.store({ ...rest, text: p.text, edited: when });
    } else if (peer === me) return this.drop(orig);
    else this.wipe(orig);
    this.refreshLast(peer);
  }

  /** One of the two lists of lib/held.ts changed (null: it did not): written, and the screen is told once. */
  private held(key: string, next: object | null): void {
    if (!next) return;
    this.s.kv.set(key, next);
    this.kv.add(key);
    if (!this.effects.some((e) => e.t === 'held')) this.effects.push({ t: 'held' });
  }

  /**
   * A reminder is due: the envelope my own inbox held until now. It becomes a
   * message in my notes, on the incoming side and unread (the one thing there
   * that can be), with the quote of what I wanted to be reminded of. The row's
   * id is the envelope's, so a second delivery writes nothing. The bell on the
   * original goes. `m`: the envelope.
   */
  private reminder(p: Extract<SyncPayload, { op: 'reminder' }>, m: Incoming): void {
    const { me, now, hidden } = this.ctx;
    if (this.row(me, m.id)) return; // never over a row my notes already have
    const c = { ...(this.s.contacts.get(me) ?? blankContact(me, 'Notes', 'accepted', now)) };
    const viewing = this.active === me && !hidden;
    const arrived = Math.min(m.at, now);
    // The envelope was sealed when the reminder was set. A message deleted since then is not quoted with its words.
    const orig = this.row(p.peer, p.id);
    const q = orig?.deleted ? quoteOfRow(orig, me) : p.q;
    const msg: Message = {
      peer: me, id: m.id, out: false, kind: 'text', text: '', ts: arrived, sts: m.ts, rcv: now,
      status: viewing ? 'seen' : 'received', reply: q, rmd: { peer: p.peer, id: p.id },
    };
    c.lastTs = Math.max(c.lastTs, arrived);
    Object.assign(c, lastLine(c, msg));
    c.lastOut = false;
    if (!viewing) c.unread++;
    this.store(msg);
    this.save(c);
    this.held(REMINDERS_KEY, reminderFired(cleanReminders(this.s.kv.get(REMINDERS_KEY)), p.peer, p.id, m.id, m.ts));
    this.popUp(c, REMINDER_TITLE, quoteLine(q).slice(0, 140) || REMINDER_TITLE);
  }

  /**
   * A note I deleted on another device of mine: the row goes here too, with
   * its file (no "deleted" placeholder: nobody else ever had it). The chat
   * list's line is put right after the commit (the row before it isn't read here).
   */
  private drop(m: Message): void {
    if (m.media) {
      this.files.add(m.media.id);
      this.effects.push({ t: 'dropUrl', id: m.media.id });
    }
    // A long note whose text never got here: its file is let go.
    if (m.note) this.effects.push({ t: 'frame', frame: { t: 'blobdone', id: m.note.id, by: this.ctx.me } });
    const k = rowKey(m.peer, m.id);
    this.s.messages.delete(k);
    this.rows.delete(k);
    this.dropped.set(k, [m.peer, m.id]);
    this.unpinIf(m.peer, m.id);
    this.effects.push({ t: 'relast', peer: m.peer });
  }

  /** Another device of mine removed this chat: its rows and files go, and the contact unless blocked. */
  private remove(peer: string): void {
    for (const id of this.s.files.get(peer) ?? []) this.files.add(id);
    for (const [k, m] of this.s.messages) {
      if (m.peer !== peer) continue;
      if (m.media) this.files.add(m.media.id);
      this.s.messages.delete(k);
      this.rows.delete(k);
    }
    this.s.files.set(peer, []);
    this.cleared.add(peer);
    const c = this.s.contacts.get(peer);
    if (c && c.status !== 'blocked') {
      this.s.contacts.delete(peer);
      this.contacts.delete(peer);
      this.gone.add(peer);
      // A group chat that is gone: its members may be strangers to my inbox again.
      if (c.group) this.effects.push({ t: 'members', pubs: c.group.members.filter((x) => x !== this.ctx.me) });
    }
    if (this.active === peer) {
      this.closed = peer;
      this.active = null;
    }
  }

  finish(unknown: boolean[], quiet: boolean[]): BatchPlan {
    const rows = [...this.rows].map((k) => this.s.messages.get(k)!);
    const contacts = [...this.contacts].map((pub) => this.s.contacts.get(pub)!);
    const effects: Effect[] = [];
    for (const e of this.effects) {
      if (e.t !== 'fetch') {
        effects.push(e);
        continue;
      }
      // A file is fetched for the row as the batch left it: not for one deleted or removed further on.
      const m = this.row(e.msg.peer, e.msg.id);
      if (m?.media && !m.media.have && !m.deleted) effects.push({ t: 'fetch', msg: { ...m, media: { ...m.media, error: undefined } } });
    }
    return {
      writes: {
        files: [...this.files],
        cleared: [...this.cleared],
        dropped: [...this.dropped.values()],
        rows,
        seen: this.seen,
        gone: [...this.gone],
        contacts,
        kv: [...this.kv].map((k) => [k, this.s.kv.get(k)]),
      },
      unknown,
      quiet,
      rows,
      contacts,
      gone: [...this.gone],
      dropped: [...this.dropped.values()],
      closed: this.closed,
      effects,
    };
  }
}
