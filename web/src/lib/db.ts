// IndexedDB: key-value store (identity), contacts, messages, seen ids, media.
//
// With the app lock on (lib/lock.ts) the sensitive part of every row is
// sealed with the database key on its way in and opened on its way out, right
// here, so the rest of the app reads and writes rows as it always did. What
// stays readable: the keys the database orders by (see lockcrypto.ts). With
// the lock off nothing is sealed and the rows are exactly as before.

import { blobKey, type BlobRef, type CardInfo, type GroupState, type LocInfo, type MediaKind, type OnceKind, type Quote } from '@cha7/shared';
import { MAX_FORMAT_TEXT, linksOf, plainText } from './markdown.ts';
import { hasTag, tagQuery } from './tags.ts';
import { canStar } from './star.ts';
import { diag, diagClear } from './diag.ts';
import { AUTO_BACKUP_DIR_KEY } from './autobackup.ts';
import { emptyState, fileStep, ownFile, rowKey, type BatchNeeds, type BatchState, type BatchWrites } from './batch.ts';
import {
  isSealedRow,
  isSealedValue,
  openContact,
  openMedia,
  openMessage,
  openValue,
  sealContact,
  sealMedia,
  sealMessage,
  sealValue,
  type SealedContact,
  type SealedMessage,
} from './lockcrypto.ts';

const DB_NAME = 'cha7';
/**
 * 6: the `byMedia` index on messages (rows whose file is stored here: the old-media clean-up, the storage page).
 * 7: the `byTs` index on messages (every row by time: the search across all chats).
 * 8: nothing new in the stores. A received file is now stored under an id of its row's own
 *    (`MediaMeta.id`; `ownFiles` puts the older rows right). The new number closes the database
 *    for a tab that still runs the older app, which would go on writing rows the old way.
 * 9: the `byStar` index on messages (the starred ones: the "Starred" tab of the chat list).
 */
const VERSION = 9;

export type ContactStatus = 'accepted' | 'blocked' | 'request';

/**
 * What a group chat's row holds on top of a contact's (see lib/groups.ts).
 * The row's `pub` is the group id, `name` the group's name, `status` 'accepted'.
 */
export interface GroupInfo {
  /** The signed member list (account keys, owner included). */
  members: string[];
  owner: string;
  ver: number;
  /** The owner's signature over this version (shared/src/groups.ts). */
  sig: string;
  /** Members who said they left since this version (the owner's next version drops them). */
  gone?: string[];
  /**
   * I am not in it: the chat is read-only, and nothing that arrives for the
   * group changes it. `invited`: I never was (someone added me to an existing
   * group and I haven't said yes); the row then mirrors the state in `invite`.
   */
  out?: 'left' | 'removed' | 'invited';
  /** Members of the signed list who were added but haven't said yes yet (`gjoin`): nothing is sent to them. */
  pending?: string[];
  /** People whose "yes" came before the state that lists them (at most 10): they are not pending when it arrives. */
  early?: string[];
  /** While I am out: a state that adds me, waiting for my Join or Ignore. */
  invite?: GroupInvite;
  /** The highest version of an invitation I ignored: only a later one asks again. */
  declined?: number;
  /** Names the members gave themselves (from their messages, or the owner): for members who aren't my contacts. */
  names?: Record<string, string>;
  /** Unread messages that mention me. */
  mentions?: number;
  /** The state that made the current owner the owner; an owner sends it along with later states. */
  via?: GroupState;
  /**
   * A group with members on several servers: the key of each member's
   * server, in the order of `members` (part of the signed state,
   * shared/src/groups.ts). Without it everyone lives on one server.
   */
  homes?: string[];
  /** The addresses of those servers (server key -> host), as the owner said or my own server told: for showing, and as a fallback for finding. */
  hosts?: Record<string, string>;
}

/** A checked group state that adds me while I am out of the group: applied only when I tap Join. */
export interface GroupInvite {
  state: GroupState;
  /** Who sent it (the group's owner). */
  by: string;
  /** When it arrived. */
  at: number;
  /** What came along with the state (see GroupStatePayload). */
  names?: Record<string, string>;
  pending?: string[];
  hosts?: Record<string, string>;
}

/** How far a group message of mine got with one member. `d` / `r`: when they got / read it; `o`: when they opened it (view once). */
export interface MemberState {
  st: 'sending' | 'sent' | 'failed';
  d?: number;
  r?: number;
  o?: number;
  /** A member on another server: their own copy of this message's file is uploaded (into their inbox there). */
  up?: true;
  /** A request with their copy was started and has not been answered for good: it may be with them (see `tried` on the message). */
  tried?: true;
}

/**
 * A view-once message (lib/once.ts). `k`: what it is, for the closed bubble.
 *   closed   received, not opened yet: the row still holds its content
 *   opened   opened on one of my devices: content deleted
 *   expired  never opened within 14 days: content deleted
 *   none     came with a backup or a device link: its content never does
 *   out      mine: content deleted here once every copy has left
 * `at`: when it was opened / expired here; on a 1:1 message of mine, when they opened it.
 */
export interface OnceInfo {
  st: 'closed' | 'opened' | 'expired' | 'none' | 'out';
  k: OnceKind;
  at?: number;
}

/** A line in a group chat about the group itself (nobody wrote it). `who`: whom it is about; `by`: who did it. */
export interface SysLine {
  /**
   * `timer` (also in a 1:1 chat): `by` changed the disappearing-messages timer to `ttl` seconds (none: off).
   * `pin` (also in a 1:1 chat): `by` pinned a message.
   */
  t: 'create' | 'add' | 'invite' | 'join' | 'remove' | 'leave' | 'rename' | 'owner' | 'timer' | 'pin';
  who?: string;
  by?: string;
  name?: string;
  ttl?: number;
}

export interface Contact {
  /** A contact's account key; for a group chat, the group id. */
  pub: string;
  /** Name the contact gave themselves (untrusted, cleaned). */
  name: string;
  /** Name I chose for them; wins over `name`. */
  alias: string;
  status: ContactStatus;
  added: number;
  lastTs: number;
  lastText: string;
  /** I sent the newest message (`lastText` is shown as "You: …"). */
  lastOut?: boolean;
  /** The newest message is a photo of this album, the `lastAlN`th in a row: the chat list says "3 photos". */
  lastAl?: string;
  lastAlN?: number;
  unread: number;
  /** Pinned chats sort above the rest (at most MAX_PINNED; synced to my devices). */
  pinned?: boolean;
  /** Archived chats are out of the chat list, behind "Archived" (synced to my devices). */
  archived?: boolean;
  /** Disappearing messages: the chat's timer in seconds (none: off). New messages carry it. */
  ttl?: number;
  /** When the timer was last changed (the changer's clock): an older change that arrives late is ignored. */
  ttlAt?: number;
  /** I compared the safety number with this contact and marked it verified (synced to my devices). */
  verified?: boolean;
  /**
   * The timer came from my "default timer for new chats" and the other side
   * may not have heard of it (it didn't know me yet): my first message tells it again.
   */
  ttlTell?: boolean;
  /** I marked the chat as unread: a dot in the chat list until it is opened (synced to my devices). */
  marked?: boolean;
  /** The chat's pinned message (one per chat): its id and who pinned it. Shown in a bar at the top of the chat. */
  pinMsg?: { id: string; by: string };
  /** When the pinned message was last changed (pinned or unpinned; the changer's clock): an older change that arrives late is ignored. */
  pinMsgAt?: number;
  /** Muted chats make no notifications and don't count in the badge. Asked through lib/mute.ts `isMuted`: it may have ended. */
  muted?: boolean;
  /** When the mute ends (none: when it is taken off). */
  mutedUntil?: number;
  /**
   * The server this person lives on, if it is another one than mine (a host,
   * shared/src/fed.ts). Set when they are added. What arrives in their name
   * through another server is dropped; the address itself changes only when
   * my own server says that server moved (it is known by its key).
   * With it, everything for them goes through my server.
   */
  home?: string;
  /** That server's public key, once my server told it (with any answer about that server). A group names servers by it. */
  hk?: string;
  /** Addresses that server had before it moved (at most 3): a message that waited since then is still theirs. */
  hwas?: string[];
  /**
   * Their profile photo as they last sent it: `img`, a small WebP or JPEG as
   * base64url (shared/src/avatar.ts); without it, they removed their photo.
   * `at`: when they changed it (their clock); an older change that arrives
   * late is ignored. On the row of the chat with myself: my own photo.
   */
  av?: { at: number; img?: string };
  /** The `at` of my profile photo this contact was last sent (none: never). */
  avSent?: number;
  /**
   * My profile photo waits for this contact. I added them and they may not
   * have accepted me yet (their app takes a photo only from an accepted
   * contact): it goes once they show they know me (anything of theirs
   * arrives here).
   */
  avWait?: boolean;
  /**
   * With `avWait`: it waits only because their inbox had no keys to seal to
   * (they know me). Then it also goes right behind my next message to them.
   */
  avKeys?: boolean;
  /** When I last asked them for their profile photo, because I have none (batch.ts `wantAvatar`). */
  avAsk?: number;
  /** When I last sent them mine because they asked. */
  avTold?: number;
  /** Set on a group chat. */
  group?: GroupInfo;
}

/**
 * Outgoing: sending -> sent (server took it) -> delivered -> read, or failed.
 * Incoming: received -> seen (a read receipt was sent).
 */
export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'received' | 'seen';

/**
 * A message's file. `id` is what the file is stored under on THIS device (the
 * `media` store), and belongs to this row alone: for a message of mine made
 * here it is the id I gave the file; for a received one (also my own from
 * another device) it is the row's own (`BatchCtx.fileId`), never the sender's.
 * What the server knows the file by is `blobKey()`: `src`, or `id` without one.
 */
export interface MediaMeta extends BlobRef {
  kind: MediaKind;
  /** Always application/octet-stream for a file. */
  mime: string;
  w?: number;
  h?: number;
  dur?: number;
  /** A recorded voice note's waveform (MediaPayload.wave). */
  wave?: string;
  thumb?: string;
  /** A file's name (cleaned); a label for audio files. */
  fname?: string;
  /** The decrypted file is in the local `media` store. */
  have: boolean;
  /** Mine: all chunks uploaded to the recipient. */
  uploaded?: boolean;
  /** Mine, until it is uploaded: the readers of a shared upload that is for several chats (a forward), not only of this message. */
  rd?: string[];
  /** Theirs: download failed with this reason. */
  error?: string;
  /** Not here and gone from the server: when I asked my other devices to send it again. */
  asked?: number;
  /** I removed the file from this device ("Clean up" in the chat's media): the message stays, the file is gone here. */
  removed?: boolean;
}

/** The file a long note's text travels in (Message.note). `error`: the download failed with this reason. */
export interface NoteRef extends BlobRef {
  error?: string;
}

export interface Message {
  /** The chat: a contact's key, or a group id. */
  peer: string;
  id: string;
  out: boolean;
  /** Group chat: who sent it (received messages only). */
  from?: string;
  /** Group chat: the members this message mentions with @. */
  mentions?: string[];
  /** Group chat, my message: how far it got, per member it went to. `status` is the summary (groupStatus). */
  mem?: Record<string, MemberState>;
  /** 1:1 chat, my message: when their receipts came (`d` delivered, `r` read; the server's stamp, like `mem` in a group). */
  rc?: { d?: number; r?: number };
  /** Group chat: the other members' reactions (key -> one emoji, shared/src/emoji.ts). */
  reacts?: Record<string, string>;
  /** Group chat: a line about the group itself, not a message. */
  sys?: SysLine;
  /** Text, or the caption of a photo/audio/file. */
  text: string;
  kind?: 'text' | MediaKind;
  media?: MediaMeta;
  reply?: Quote;
  /** Time of the last edit. */
  edited?: number;
  /** A received message its writer edited: their stamp on the edit this row shows (their newest edit wins, in whatever order edits arrive). */
  ets?: number;
  /** Deleted for everyone: no text, no media, a placeholder in the chat. */
  deleted?: boolean;
  /**
   * 1:1 chat, my message, still `sending`: a request with it was started, so it
   * may be at the other side although no answer said so (set in the same
   * transaction that looks at the row for the last time before the request).
   * A delete for everyone or an edit then goes to them too. Gone once it is
   * sent or refused for good. In a group: per member, in `mem`.
   */
  tried?: true;
  /** Starred (on all my devices; nobody else learns of it): it is in the chat list's "Starred" tab, and keeps its file when old files are cleaned up. */
  starred?: boolean;
  /**
   * When I last starred or unstarred it (the changer's clock): an older choice
   * that arrives late from another device of mine is ignored (lib/star.ts
   * `applyStar`). It stays when the star goes. Not readable on a sealed row.
   */
  starAt?: number;
  /** Forwarded from another chat. */
  fwd?: boolean;
  /** A view-once message: shown closed, opened one time, then only this is left. */
  once?: OnceInfo;
  /** A photo of an album: the id its photos share (they were picked and sent together). */
  al?: string;
  /** A shared contact (the message has no text): the key and the name that came with it. */
  card?: CardInfo;
  /** A shared place (the message has no text). */
  loc?: LocInfo;
  /** A disappearing message: the timer it was sent under, in seconds (it goes out again with a retry). */
  ttl?: number;
  /** A disappearing message: when this device deletes it (the row and its file). Indexed (`byExp`). */
  exp?: number;
  /**
   * Set by this file on every write, never by the app: the message's `ts`
   * while its file is stored on this device (`media.have`), else absent.
   * Indexed (`byMedia`), and readable on a sealed row like `exp`.
   */
  mts?: number;
  /**
   * Set by this file on every write, never by the app: the message's `ts`
   * while it is starred and can be (lib/star.ts `canStar`), else absent.
   * Indexed (`byStar`), and readable on a sealed row like `mts`: it tells
   * which rows are starred, and nothing of what they say.
   */
  star?: number;
  /** Imported from a WhatsApp or Telegram export: only on my devices, never sent. */
  imported?: 'whatsapp' | 'telegram' | 'cha7';
  /** A note (my notes chat) I archived: out of the list view and the chat view, behind "Archived" (synced to my devices). */
  arch?: true;
  /** When the note was last archived or unarchived (the changer's clock): an older change that arrives late is ignored. */
  archAt?: number;
  /** A note (my notes chat) in the trash: shown only under "Trash", deleted for good 30 days after `trashAt` (synced to my devices). */
  trash?: true;
  /** When the note was last moved to the trash or taken back (the changer's clock): the newest change wins, and the 30 days count from it. */
  trashAt?: number;
  /**
   * A long note (over 10 KB) another device of mine wrote or edited, whose
   * text has not arrived here yet: the encrypted file it travels in (in my
   * own inbox). Until then `text` is the note's caption (title and tags), or
   * the text from before the edit. Gone from the row once the text is in.
   */
  note?: NoteRef;
  /**
   * A reminder that arrived (my notes chat only): the message I wanted to be
   * reminded of. The row is on the incoming side (`out` false) and unread
   * until I see it; its `reply` is the quote of that message. It is no note:
   * not a card in the list view, not counted, not exported.
   */
  rmd?: { peer: string; id: string };
  /** My reaction (one emoji, shared/src/emoji.ts), synced to my devices and sent to the other side. */
  reactMe?: string;
  /** Their reaction. */
  reactThem?: string;
  /** Local time: send time for mine, arrival time for theirs (orders the chat). */
  ts: number;
  /** Sender's clock for received messages (shown only as a hint). */
  sts?: number;
  /**
   * Received messages: when this device got it (its own clock). With `sts`
   * (sender) and `ts` (server) it shows where a delay was: the sender's phone,
   * or this device's connection.
   */
  rcv?: number;
  status: MessageStatus;
}

// ---------- App lock: sealing rows ----------

/**
 * kv keys that are never sealed: the lock's own record, lock ids still to be
 * removed from the server, and the folder handle of automatic backups (a
 * handle can only be stored as the browser gives it; it names a folder, no secret).
 */
export const LOCK_KEY = 'lock';
export const LOCK_DROP_KEY = 'lockDrop';
const PLAIN_KV = new Set([LOCK_KEY, LOCK_DROP_KEY, AUTO_BACKUP_DIR_KEY]);

/** A sealed row was read while the app is locked (nothing should read then). */
export class LockedError extends Error {
  constructor() {
    super('cha7 is locked.');
    this.name = 'LockedError';
  }
}

/** The database key while unlocked; null with the lock off, and while locked. */
let dk: Uint8Array | null = null;
/** New rows are sealed. Off while the lock is being removed: rows are then written plain, sealed ones still open. */
let sealing = false;

/** Called by lib/lock.ts on unlock, and with null when the lock is removed. */
export function setDbKey(key: Uint8Array | null, seal = true): void {
  dk = key;
  sealing = key !== null && seal;
}
const need = (): Uint8Array => {
  if (!dk) throw new LockedError();
  return dk;
};

type MessageRow = Message | SealedMessage;
type ContactRow = Contact | SealedContact;
/** A stored file: as it is (`data`), or sealed (`x`: its type and bytes together). */
type MediaRow = { id: string; data?: Blob; x?: Blob };

// Rows are told apart by their shape, not by a setting: while the lock is being
// turned on or off both kinds are in the database (see recryptAll).
/** The row with its index keys `mts` and `star` put right (see Message.mts, Message.star); the same object when they already are. */
function keyed(m: Message): Message {
  const mts = m.media?.have ? m.ts : undefined;
  const star = m.starred && canStar(m) ? m.ts : undefined;
  if (m.mts === mts && m.star === star) return m;
  const { mts: _m, star: _s, ...rest } = m;
  return { ...rest, ...(mts === undefined ? {} : { mts }), ...(star === undefined ? {} : { star }) };
}

// ---------- Told when a message row was written or deleted ----------
// The starred list of the chat list is on screen while messages come, go and
// change: it reads its few rows again when told. Nothing is said about which
// row it was; who listens reads through an index, and the read waits for the
// write (a transaction made later on the same store runs after it).
const watchers = new Set<() => void>();
let told = false;
/** A message row is being written or deleted: the watchers hear of it once, a moment later (many writes in a row are one telling). */
function changed(): void {
  if (told || !watchers.size) return;
  told = true;
  setTimeout(() => {
    told = false;
    for (const w of [...watchers]) w();
  }, 100);
}
/** Calls `fn` a moment after message rows were written or deleted here (this tab only). Returns what stops it. */
export function onMessagesChanged(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

const mIn = (m: Message): MessageRow => {
  changed();
  return sealing ? sealMessage(need(), keyed(m)) : keyed(m);
};
const mOut = (r: unknown): Message => (isSealedRow(r) ? openMessage<Message>(need(), r as SealedMessage) : (r as Message));
const mOutOpt = (r: unknown): Message | undefined => (r === undefined ? undefined : mOut(r));
const cIn = (c: Contact): ContactRow => (sealing ? sealContact(need(), c) : c);
const cOut = (r: unknown): Contact => (isSealedRow(r) ? openContact<Contact>(need(), r as SealedContact) : (r as Contact));
const vIn = (key: string, v: unknown): unknown => (sealing && !PLAIN_KV.has(key) ? sealValue(need(), key, v) : v);
const vOut = (key: string, v: unknown): unknown => (isSealedValue(v) ? openValue(need(), key, v) : v);

let dbp: Promise<IDBDatabase> | null = null;
/** Wiped for good (`wipeLocal(true)`): a write that comes late must not make a new database, with what it holds in the clear. */
let shut = false;

function db(): Promise<IDBDatabase> {
  if (shut) return Promise.reject(new Error('This device was logged out.'));
  dbp ??= new Promise((resolve, reject) => {
    const opening = performance.now();
    let blocked = false;
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, VERSION);
    } catch (e) {
      return reject(e); // dbp is reset below, so a later call may succeed
    }
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      if (!d.objectStoreNames.contains('contacts')) d.createObjectStore('contacts', { keyPath: 'pub' });
      if (!d.objectStoreNames.contains('messages')) {
        const m = d.createObjectStore('messages', { keyPath: ['peer', 'id'] });
        m.createIndex('byPeerTs', ['peer', 'ts']);
      }
      // Disappearing messages, by when they go. Only rows with `exp` are in it,
      // so the sweep reads the rows that are due and nothing else.
      const msgs = req.transaction!.objectStore('messages');
      if (!msgs.indexNames.contains('byExp')) msgs.createIndex('byExp', 'exp');
      // Rows whose file is stored on this device, by the message's time (`mts`).
      // Rows written before this index get the key from `indexRows`, once.
      if (!msgs.indexNames.contains('byMedia')) msgs.createIndex('byMedia', 'mts');
      // Every row by its time, whatever the chat (`ts` is readable on a sealed row): the search across all chats walks it.
      if (!msgs.indexNames.contains('byTs')) msgs.createIndex('byTs', 'ts');
      // The starred messages, by their time (`star`): the "Starred" tab reads them and no other row.
      // Rows starred before this index get the key from `indexRows`, once.
      if (!msgs.indexNames.contains('byStar')) msgs.createIndex('byStar', 'star');
      // Every message id ever received, kept even when a chat is deleted, so a
      // replayed old envelope never shows up again.
      if (!d.objectStoreNames.contains('seen')) d.createObjectStore('seen', { keyPath: ['peer', 'id'] });
      // Decrypted photos and audio, keyed by blob id. Not part of backups.
      if (!d.objectStoreNames.contains('media')) d.createObjectStore('media', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const d = req.result;
      // Reported as blocked before (the caller has its error, a later call opens anew): nobody would ever use or close this one.
      if (blocked) return d.close();
      // iOS can drop the connection after a long time in the background
      // ("Connection to Indexed Database server lost"): forget it, so the next
      // call opens a new one instead of failing until the app is reloaded.
      d.onclose = () => {
        diag('database connection closed by the browser');
        if (dbp === mine) dbp = null;
      };
      d.onversionchange = () => {
        d.close();
        if (dbp === mine) dbp = null;
      };
      const ms = Math.round(performance.now() - opening);
      if (ms > 300) diag(`database opened in ${ms} ms`);
      resolve(d);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => {
      blocked = true;
      reject(new Error('Close other cha7 tabs and reload.'));
    };
  });
  const mine = dbp;
  // A failed open (error, blocked, or a throw) isn't kept: the next call tries again.
  mine.catch(() => {
    if (dbp === mine) dbp = null;
  });
  return dbp;
}

/** The errors a lost connection gives (WebKit: closed handle, or the server connection gone). */
function lostConnection(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name ?? '';
  const msg = (e as { message?: string } | null)?.message ?? '';
  return name === 'InvalidStateError' || name === 'UnknownError' || /connection.*lost|database.*closed|closing/i.test(msg);
}

/**
 * Runs `fn` with the database; if the connection turned out to be lost, opens
 * a new one and tries once more.
 */
async function withDb<T>(fn: (d: IDBDatabase) => Promise<T>): Promise<T> {
  const p = db();
  // A call that neither finishes nor fails would block silently: at least log it.
  const slow = setTimeout(() => diag('database call still pending after 5 s'), 5_000);
  try {
    return await fn(await p);
  } catch (e) {
    if (!lostConnection(e)) throw e;
    diag(`database connection lost (${(e as { name?: string }).name ?? 'error'}): reopening`);
    if (dbp === p) dbp = null;
    try {
      (await p).close();
    } catch {
      // already unusable
    }
    return await fn(await db());
  } finally {
    clearTimeout(slow);
  }
}

function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return withDb(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const tx = d.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req.result as T);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export const kvGet = <T>(key: string) => run<unknown>('kv', 'readonly', (s) => s.get(key)).then((v) => vOut(key, v) as T | undefined);

/**
 * Read-modify-write of one kv key in a single IndexedDB transaction. IndexedDB
 * serializes overlapping readwrite transactions, so this is safe across tabs
 * (an in-memory lock is not). `fn` must be synchronous, and safe to apply
 * twice: after a lost connection the update is retried once, and the first try
 * may have been saved already. `strict`: resolves only once the change is on
 * the disk (IndexedDB otherwise reports success a little before that), for
 * the one value that must never fall back to an older state: the app lock's
 * unlock token.
 */
export function kvUpdate<T>(key: string, fn: (v: T | undefined) => T, strict = false): Promise<T> {
  return withDb(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const tx = d.transaction('kv', 'readwrite', strict ? { durability: 'strict' } : undefined);
        const st = tx.objectStore('kv');
        let next: T;
        let failure: unknown;
        const g = st.get(key);
        g.onsuccess = () => {
          try {
            next = fn(vOut(key, g.result) as T | undefined);
            st.put(vIn(key, next), key);
          } catch (e) {
            failure = e;
            tx.abort();
          }
        };
        tx.oncomplete = () => resolve(next);
        tx.onerror = () => reject(failure ?? tx.error);
        tx.onabort = () => reject(failure ?? tx.error);
      }),
  );
}

/** Walks an index range with a cursor, newest first, until `visit` returns false. */
function walk(
  store: string,
  index: string,
  range: IDBKeyRange,
  dir: IDBCursorDirection,
  visit: (v: unknown, cur: IDBCursorWithValue) => boolean,
  mode: IDBTransactionMode = 'readonly',
): Promise<void> {
  return withDb(
    (d) =>
      new Promise<void>((resolve, reject) => {
        const tx = d.transaction(store, mode);
        const req = tx.objectStore(store).index(index).openCursor(range, dir);
        // Rows already handed to `visit` must not come twice: a failure after
        // the first one is not retried (withDb only retries untouched calls).
        let visited = false;
        const fail = () => reject(visited ? Object.assign(new Error('Database read interrupted.'), { name: 'ReadInterrupted' }) : tx.error);
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          visited = true;
          if (visit(cur.value, cur)) cur.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = fail;
        tx.onabort = fail;
      }),
  );
}
export const kvSet = (key: string, value: unknown) => run('kv', 'readwrite', (s) => s.put(vIn(key, value), key)).then(() => {});
export const kvDel = (key: string) => run('kv', 'readwrite', (s) => s.delete(key)).then(() => {});

export const listContacts = () => run<unknown[]>('contacts', 'readonly', (s) => s.getAll()).then((all) => all.map(cOut));
export const getContact = (pub: string) =>
  run<unknown>('contacts', 'readonly', (s) => s.get(pub)).then((r) => (r === undefined ? undefined : cOut(r)));
export const putContact = (c: Contact) => run('contacts', 'readwrite', (s) => s.put(cIn($plain(c)))).then(() => {});
export const deleteContact = (pub: string) => run('contacts', 'readwrite', (s) => s.delete(pub)).then(() => {});

export const putMessage = (m: Message) => run('messages', 'readwrite', (s) => s.put(mIn($plain(m)))).then(() => {});

/**
 * Read-modify-write of one message row in a single IndexedDB transaction.
 * Reading with `getMessage` and writing with `putMessage` are two
 * transactions: a batch of received messages (receipts, reactions) that
 * commits in between is silently overwritten by the stale copy. `fn` gets the
 * row as stored (undefined: no such row) and returns the row to write, or
 * undefined to leave it alone. It must be synchronous and safe to apply twice
 * (see kvUpdate). Resolves with the row as it is now.
 */
export function updateMessage(peer: string, id: string, fn: (m: Message | undefined) => Message | undefined): Promise<Message | undefined> {
  return withDb(
    (d) =>
      new Promise<Message | undefined>((resolve, reject) => {
        const tx = d.transaction('messages', 'readwrite');
        const st = tx.objectStore('messages');
        let out: Message | undefined;
        const get = st.get([peer, id]);
        get.onsuccess = () => {
          try {
            const cur = mOutOpt(get.result);
            const next = fn(cur);
            out = next ?? cur;
            if (next) st.put(mIn($plain(next)));
          } catch (e) {
            reject(e);
            tx.abort();
          }
        };
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export async function putMedia(id: string, data: Blob): Promise<void> {
  const row: MediaRow = sealing
    ? { id, x: new Blob([sealMedia(need(), id, data.type, new Uint8Array(await data.arrayBuffer()))]) }
    : { id, data };
  await run('media', 'readwrite', (s) => s.put(row));
}
export async function getMedia(id: string): Promise<Blob | undefined> {
  const r = await run<MediaRow | undefined>('media', 'readonly', (s) => s.get(id));
  if (!r?.x) return r?.data;
  const { type, bytes } = openMedia(need(), id, new Uint8Array(await r.x.arrayBuffer()));
  return new Blob([bytes as Uint8Array<ArrayBuffer>], { type });
}
export const deleteMedia = (id: string) => run('media', 'readwrite', (s) => s.delete(id)).then(() => {});
export const deleteMessage = (peer: string, id: string) =>
  run('messages', 'readwrite', (s) => (changed(), s.delete([peer, id]))).then(() => {});
export const getMessage = (peer: string, id: string) => run<unknown>('messages', 'readonly', (s) => s.get([peer, id])).then(mOutOpt);

/** Messages with one peer, oldest first, at most `limit` (newest kept). Reads only those rows. */
export async function listMessages(peer: string, limit = 500): Promise<Message[]> {
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'prev', (v) => {
    out.push(mOut(v));
    return out.length < limit;
  });
  return out.reverse();
}

/** Every message of this chat that came from an imported history (WhatsApp, Telegram, a cha7 export). */
export async function importedOf(peer: string): Promise<Message[]> {
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'next', (v) => {
    const m = mOut(v);
    if (m.imported) out.push(m);
    return true;
  });
  return out;
}

/**
 * The window of messages just before `cursor`, oldest first, at most `limit`.
 * The `byPeerTs` index is ordered by `ts` and then by primary key, the same
 * order `listMessages` returns, so the cursor splits the range exactly and
 * messages sharing a millisecond are never skipped or duplicated.
 */
export async function listMessagesBefore(
  peer: string,
  cursor: { ts: number; id: string },
  limit = 100,
): Promise<Message[]> {
  // Walk backwards from the cursor: reads only the page, not the whole history.
  // Rows sharing the cursor's millisecond are ordered by id (primary key).
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, cursor.ts]), 'prev', (v) => {
    const r = v as MessageRow;
    if (r.ts === cursor.ts && r.id >= cursor.id) return true; // the cursor row and its later twins
    out.push(mOut(r));
    return out.length < limit;
  });
  return out.reverse();
}

/**
 * The window of messages just after `cursor`, oldest first, at most `limit`
 * (the mirror image of `listMessagesBefore`, same ordering rule).
 */
export async function listMessagesAfter(
  peer: string,
  cursor: { ts: number; id: string },
  limit = 100,
): Promise<Message[]> {
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, cursor.ts], [peer, Infinity]), 'next', (v) => {
    const r = v as MessageRow;
    if (r.ts === cursor.ts && r.id <= cursor.id) return true; // the cursor row and its earlier twins
    out.push(mOut(r));
    return out.length < limit;
  });
  return out;
}

/**
 * A window around one message: up to `before` rows older, the message, up to
 * `after` rows newer, oldest first. `older` / `newer` tell whether more is
 * stored beyond each end. Null: no such message. Reads only those rows, so a
 * jump far back does not page in everything in between.
 */
export async function listMessagesAround(
  peer: string,
  id: string,
  before: number,
  after: number,
): Promise<{ rows: Message[]; older: boolean; newer: boolean } | null> {
  const at = await getMessage(peer, id);
  if (!at) return null;
  const cursor = { ts: at.ts, id: at.id };
  const [a, b] = await Promise.all([listMessagesBefore(peer, cursor, before + 1), listMessagesAfter(peer, cursor, after + 1)]);
  const older = a.length > before;
  const newer = b.length > after;
  return { rows: [...(older ? a.slice(1) : a), at, ...(newer ? b.slice(0, after) : b)], older, newer };
}

/** The first message with one peer at or after `ts` (jump to a date). One row read. */
export async function firstMessageFrom(peer: string, ts: number): Promise<Message | undefined> {
  let hit: Message | undefined;
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, ts], [peer, Infinity]), 'next', (v) => {
    hit = mOut(v);
    return false;
  });
  return hit;
}

/** Who uploaded a received message's file: its sender; also a device of mine, if I asked my devices for it (`asked`). */
export interface FileBy {
  from: string;
  asked: boolean;
}
const fileBy = (m: Message): FileBy => ({ from: m.from ?? m.peer, asked: !!m.media?.asked });

/** A stored file: its id here, the id the server knows it by, and whether it is an incoming one never loaded here. */
export interface MediaRef extends FileBy {
  id: string;
  blob: string;
  unloaded: boolean;
}

/**
 * The stored files of one chat (clearing or removing it): the file's id here,
 * the id the server knows it by (`blob`), and whether it is an incoming one
 * never loaded here, with who uploaded it (see `FileBy`). Cursor walk: the chat's messages are not all held in memory at once.
 */
export async function listMediaRefs(peer: string): Promise<MediaRef[]> {
  const out: MediaRef[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'next', (v) => {
    const m = mOut(v);
    if (m.media) out.push({ id: m.media.id, blob: blobKey(m.media), unloaded: !m.out && !m.media.have, ...fileBy(m) });
    return true;
  });
  return out;
}

export const listAllMessages = () => run<unknown[]>('messages', 'readonly', (s) => s.getAll()).then((all) => all.map(mOut));

/**
 * Does this message match a (lower-case) search? Its text or caption, a shared file's name, or a shared contact's name.
 * A search that is exactly one tag (`#plans`) finds the messages that carry that tag, not the word in passing.
 */
export function searchHit(m: Message, q: string): boolean {
  // A view-once message is never found: not its text, not its file's name. Nor a note in the trash.
  if (m.deleted || m.sys || m.once || m.trash) return false;
  if (q[0] === '#') {
    const tag = tagQuery(q);
    if (tag !== null) return !!m.text && hasTag(m.text, tag);
  }
  if (m.text && m.text.toLowerCase().includes(q)) return true;
  // Words with formatting between them ("**big** deal"): found in the text as it is read.
  // (What a spoiler hides is found only by the text as typed, above.)
  // (Not for a long note: it is far too long to be read through the formatter for every search.)
  if (m.text && m.text.length <= MAX_FORMAT_TEXT && /[*_~`[\\|#>]/.test(m.text) && plainText(m.text).toLowerCase().includes(q)) return true;
  if (m.card?.name && m.card.name.toLowerCase().includes(q)) return true;
  return m.media?.kind === 'file' && !!m.media.fname && m.media.fname.toLowerCase().includes(q);
}

/**
 * Ids of every non-deleted message with one peer whose text (or file name) contains `query`,
 * oldest first, over the whole stored history (not just the loaded window).
 * The chat view pages history in until the hit it needs is rendered. Extremely
 * broad queries keep the newest `limit` hits, which are the useful ones.
 * `trashed`: the notes in the trash are searched instead of everything else
 * (the notes list under "Trash").
 */
export async function searchMessages(peer: string, query: string, limit = 5000, trashed = false): Promise<string[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  // Cursor, newest first: no full-history array in memory, stops at `limit` hits.
  const hits: string[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'prev', (v) => {
    const m = mOut(v);
    if (trashed ? !!m.trash && searchHit({ ...m, trash: undefined }, q) : searchHit(m, q)) hits.push(m.id);
    return hits.length < limit;
  });
  return hits.reverse();
}

/** The search across all chats stops at this many hits. */
export const SEARCH_ALL_MAX = 500;
/** Rows read per transaction of that search: short ones, so a message that arrives meanwhile is stored between two of them. */
const SEARCH_PAGE = 1000;

/**
 * The search across all chats: every stored message, newest first (the
 * `byTs` index), that matches `query` by the rules of `searchHit`: a query
 * that is exactly one `#tag` finds the messages carrying that tag, anything
 * else is words (text, caption, a file's name, a shared contact's name).
 * View-once and deleted rows are never found.
 *
 * Hits are handed over as they are found (`onHit`); it returns false to stop
 * (a new keystroke cancels the running walk). Stops by itself at `limit`
 * hits. Resolves with how many were found. `inChat`: only rows of the chats
 * it says yes to are looked at (asked before a row is opened).
 */
export async function searchAll(
  query: string,
  onHit: (m: Message) => boolean | void,
  limit = SEARCH_ALL_MAX,
  inChat?: (peer: string) => boolean,
): Promise<number> {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  let found = 0;
  let stop = false;
  // Where the next page goes on: the last row read (its time, and its key among rows of the same millisecond).
  const at: { last?: { ts: number; pk: IDBValidKey } } = {};
  for (;;) {
    const from = at.last;
    const page = { read: 0, more: false };
    await walk('messages', 'byTs', from ? IDBKeyRange.upperBound(from.ts) : IDBKeyRange.lowerBound(-Infinity), 'prev', (v, cur) => {
      const r = v as MessageRow;
      // Rows of the millisecond the last page ended in: only the ones it hadn't reached (newest first: smaller keys come later).
      if (from && r.ts === from.ts && indexedDB.cmp(cur.primaryKey, from.pk) >= 0) return true;
      at.last = { ts: r.ts, pk: cur.primaryKey };
      const m = !inChat || inChat(r.peer) ? mOut(r) : null;
      if (m && searchHit(m, q)) {
        found++;
        if (onHit(m) === false || found >= limit) {
          stop = true;
          return false;
        }
      }
      if (++page.read >= SEARCH_PAGE) {
        page.more = true;
        return false;
      }
      return true;
    });
    if (stop || !page.more) return found;
    // Between two pages: the screen draws, and what waited for the database gets its turn.
    await new Promise((r) => setTimeout(r, 0));
  }
}

/** Every message that carries this tag (its key, see lib/tags.ts), in every chat, newest first, at most `limit`. */
export async function searchTag(tag: string, limit = SEARCH_ALL_MAX): Promise<Message[]> {
  const out: Message[] = [];
  await searchAll(`#${tag}`, (m) => void out.push(m), limit);
  return out;
}

/**
 * Every row with one peer, oldest first, handed to `visit` one at a time
 * (nothing is kept here: a long chat is not loaded into memory at once).
 */
export async function scanMessages(peer: string, visit: (m: Message) => void): Promise<void> {
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'next', (v) => {
    visit(mOut(v));
    return true;
  });
}

/** The starred list stops at this many messages. */
export const STARRED_MAX = 500;

/**
 * The starred messages of every chat, newest first, at most `limit`. Reads
 * only those rows (the `byStar` index): what it costs goes by how many are
 * starred, not by how long the history is.
 * What can't be starred is not in the index (lib/star.ts). `inChat`: only
 * rows of the chats it says yes to (asked before a row is opened).
 */
export async function listStarredAll(limit = STARRED_MAX, inChat?: (peer: string) => boolean): Promise<Message[]> {
  const out: Message[] = [];
  if (limit <= 0) return out;
  await walk('messages', 'byStar', IDBKeyRange.lowerBound(-Infinity), 'prev', (v) => {
    if (inChat && !inChat((v as MessageRow).peer)) return true;
    out.push(mOut(v));
    return out.length < limit;
  });
  return out;
}

/** Starred messages with one peer, newest first, over the whole stored history. */
export const listStarred = (peer: string, limit = 200): Promise<Message[]> => listStarredAll(limit, (p) => p === peer);

/** Is any message starred (in the chats `inChat` says yes to)? No row is opened; it stops at the first one. */
export async function anyStarred(inChat?: (peer: string) => boolean): Promise<boolean> {
  let any = false;
  await walk('messages', 'byStar', IDBKeyRange.lowerBound(-Infinity), 'prev', (v) => {
    any = !inChat || inChat((v as MessageRow).peer);
    return !any;
  });
  return any;
}

/**
 * Photos, audio and files with one peer, newest first, over the whole stored history
 * (the chat's media gallery). Deleted rows are skipped. Cursor walk: stops at
 * `limit` without loading the whole chat into memory.
 */
export async function listMedia(peer: string, limit = 1000): Promise<Message[]> {
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'prev', (v) => {
    const m = mOut(v);
    if (m.media && !m.deleted && !m.once && !m.trash) out.push(m); // view once: never in the gallery; nor a note in the trash
    return out.length < limit;
  });
  return out;
}

/** What the sweep needs to know of a disappearing message it just deleted. */
export interface ExpiredRow {
  peer: string;
  id: string;
  out: boolean;
  /** It was still unread (it counted in the chat's badge). */
  unread: boolean;
  /** Its file: the id here, the id the server knows it by, and whether it is an incoming one never loaded here. */
  media?: MediaRef;
}

/**
 * Deletes every disappearing message that is due (`exp` <= `now`), with its
 * stored file, in one transaction, and says which they were. Reads only those
 * rows (the `byExp` index), at most `limit` in one go; `more`: call again.
 */
export function takeExpired(now: number, limit = 500): Promise<{ rows: ExpiredRow[]; more: boolean }> {
  return withDb(
    (d) =>
      new Promise((resolve, reject) => {
        const rows: ExpiredRow[] = []; // a retry after a lost connection starts over
        let more = false;
        let failure: unknown;
        const tx = d.transaction(['messages', 'media'], 'readwrite');
        const media = tx.objectStore('media');
        const req = tx.objectStore('messages').index('byExp').openCursor(IDBKeyRange.upperBound(now));
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          if (rows.length >= limit) {
            more = true;
            return;
          }
          try {
            const m = mOut(cur.value);
            rows.push({
              peer: m.peer, id: m.id, out: m.out, unread: !m.out && m.status === 'received',
              ...(m.media ? { media: { id: m.media.id, blob: blobKey(m.media), unloaded: !m.out && !m.media.have && !m.media.removed, ...fileBy(m) } } : {}),
            });
            if (m.media) media.delete(m.media.id);
            changed();
            cur.delete();
          } catch (e) {
            failure = e;
            tx.abort();
            return;
          }
          cur.continue();
        };
        tx.oncomplete = () => resolve({ rows, more });
        tx.onerror = () => reject(failure ?? tx.error);
        tx.onabort = () => reject(failure ?? tx.error);
      }),
  );
}

/** Photos, audio, videos and files of one chat, as "Clean up" groups them. */
export type CleanKind = MediaKind;

/**
 * Does a message of mine still need its file here? Until it is uploaded; and in a group, until every member has their
 * copy: one on another server gets an upload of their own after the first (`MemberState.up`), also when it is tried again.
 */
const stillSending = (m: Message): boolean =>
  m.out && (m.media?.uploaded === false || Object.values(m.mem ?? {}).some((x) => x.st !== 'sent' && !x.up));

/** A stored file "Clean up" may remove: on this device, not view once, and (mine) already sent. */
export const cleanable = (m: Message): boolean => !!m.media && m.media.have && !m.deleted && !m.once && !stillSending(m);

/** The same for the old-media clean-up, which asks nobody: not a starred message, and not my notes (`notes`: that chat). Nobody else has those files. */
export const oldCleanable = (m: Message, notes: string): boolean => cleanable(m) && !m.starred && m.peer !== notes;

/**
 * How much "Clean up" would free in one chat, per kind: the number of files
 * stored on this device and their size. Cursor walk, nothing kept in memory.
 */
export async function mediaStats(peer: string): Promise<Record<CleanKind, { n: number; bytes: number }>> {
  const out: Record<CleanKind, { n: number; bytes: number }> = { image: { n: 0, bytes: 0 }, audio: { n: 0, bytes: 0 }, video: { n: 0, bytes: 0 }, file: { n: 0, bytes: 0 } };
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'next', (v) => {
    const m = mOut(v);
    if (cleanable(m) && out[m.media!.kind]) {
      out[m.media!.kind].n++;
      out[m.media!.kind].bytes += m.media!.size;
    }
    return true;
  });
  return out;
}

/**
 * "Clean up": removes the stored files of these kinds in one chat from this
 * device, in one transaction. The message rows stay and say so
 * (`media.removed`, `have` false). Returns the ids of the files removed.
 */
export function cleanMedia(peer: string, kinds: CleanKind[]): Promise<string[]> {
  return withDb(
    (d) =>
      new Promise<string[]>((resolve, reject) => {
        const ids: string[] = []; // a retry after a lost connection starts over
        let failure: unknown;
        const tx = d.transaction(['messages', 'media'], 'readwrite');
        const media = tx.objectStore('media');
        const req = tx.objectStore('messages').index('byPeerTs').openCursor(IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]));
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          try {
            const m = mOut(cur.value);
            if (cleanable(m) && kinds.includes(m.media!.kind)) {
              const { error: _e, asked: _a, ...meta } = m.media!;
              cur.update(mIn({ ...m, media: { ...meta, have: false, removed: true } }));
              media.delete(meta.id);
              ids.push(meta.id);
            }
          } catch (e) {
            failure = e;
            tx.abort();
            return;
          }
          cur.continue();
        };
        tx.oncomplete = () => resolve(ids);
        tx.onerror = () => reject(failure ?? tx.error);
        tx.onabort = () => reject(failure ?? tx.error);
      }),
  );
}

/** A file the old-media clean-up removed: its chat, its message, the file's id. */
export interface CleanedRow {
  peer: string;
  id: string;
  media: string;
}

/**
 * The old-media clean-up: removes the stored files of messages older than
 * `before` from this device, in all chats, like "Clean up" does (the rows
 * stay, `media.removed`), and by the same rules; a starred message and my
 * notes keep their files (`oldCleanable`). Reads only rows that have a file here (the `byMedia` index), from
 * `from` on, and stops after `limit` removals: `next` is where to go on
 * (undefined: done).
 */
export function cleanOldMedia(before: number, notes: string, from = -Infinity, limit = 200): Promise<{ rows: CleanedRow[]; next?: number }> {
  if (from >= before) return Promise.resolve({ rows: [] });
  return withDb(
    (d) =>
      new Promise((resolve, reject) => {
        const rows: CleanedRow[] = []; // a retry after a lost connection starts over
        let next: number | undefined;
        let failure: unknown;
        const tx = d.transaction(['messages', 'media'], 'readwrite');
        const media = tx.objectStore('media');
        const req = tx.objectStore('messages').index('byMedia').openCursor(IDBKeyRange.bound(from, before, false, true));
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          try {
            const m = mOut(cur.value);
            if (rows.length >= limit) {
              next = m.ts;
              return;
            }
            if (oldCleanable(m, notes)) {
              const { error: _e, asked: _a, ...meta } = m.media!;
              cur.update(mIn({ ...m, media: { ...meta, have: false, removed: true } }));
              media.delete(meta.id);
              rows.push({ peer: m.peer, id: m.id, media: meta.id });
            }
          } catch (e) {
            failure = e;
            tx.abort();
            return;
          }
          cur.continue();
        };
        tx.oncomplete = () => resolve({ rows, next });
        tx.onerror = () => reject(failure ?? tx.error);
        tx.onabort = () => reject(failure ?? tx.error);
      }),
  );
}

/**
 * How much room the stored photos, audio and files take, in all and per chat
 * (the sizes the messages name). Reads only rows that have a file here (the
 * `byMedia` index), one at a time: what is kept is one number per chat.
 */
export async function mediaUsage(): Promise<{ bytes: number; files: number; chats: Map<string, number> }> {
  const out = { bytes: 0, files: 0, chats: new Map<string, number>() };
  await walk('messages', 'byMedia', IDBKeyRange.lowerBound(-Infinity), 'next', (v) => {
    const m = mOut(v);
    const size = m.media?.have ? m.media.size : 0;
    if (size > 0) {
      out.bytes += size;
      out.files++;
      out.chats.set(m.peer, (out.chats.get(m.peer) ?? 0) + size);
    }
    return true;
  });
  return out;
}

/** kv: true once `ownFiles` has run through. Rows put here from a backup or another device (their file ids are not this device's) take it back. */
export const FILES_OWNED_KEY = 'filesOwned';

/**
 * Makes every stored file belong to one row. Rows from before a received file
 * got an id of its row's own (`MediaMeta.id`) are still stored under the id
 * their sender chose, and two of them may name one file. Over the whole
 * message store, in small transactions:
 *  - a row whose file is not here gets its own id now (`fileId`), with the
 *    id it had kept as `src` (what the server knows the file by);
 *  - of the rows whose file is here, the first to name a file keeps it as it
 *    is; every further row that names the same one gets a copy under its own
 *    id. So both still show their file, and deleting one leaves the other's.
 * Nothing is deleted. What is held in memory is one id per stored file, never
 * a file (a copy is made one at a time). Run once per device (the caller
 * keeps a flag); safe to stop anywhere and to run again, also in two tabs at
 * once: the same row always gets the same id, so a second run writes the same.
 */
export async function ownFiles(fileId: (peer: string, id: string) => string): Promise<void> {
  const held = new Set<string>();
  let after: IDBValidKey | undefined;
  for (;;) {
    const from = after;
    /** Rows of this page that name a file another row holds: [peer, id]. */
    const shared: [string, string][] = [];
    /** The files the rows of this page keep (counted as held once the page is written). */
    const kept = new Set<string>();
    const both = { has: (id: string) => held.has(id) || kept.has(id) };
    after = await withDb(
      (d) =>
        new Promise<IDBValidKey | undefined>((resolve, reject) => {
          // A retry after a lost connection starts the page over.
          shared.length = 0;
          kept.clear();
          const tx = d.transaction('messages', 'readwrite');
          const req = tx.objectStore('messages').openCursor(from === undefined ? undefined : IDBKeyRange.lowerBound(from, true));
          let seen = 0;
          let last: IDBValidKey | undefined;
          let more = false;
          let failure: unknown;
          req.onsuccess = () => {
            const cur = req.result;
            if (!cur) return;
            try {
              const m = mOut(cur.value);
              const step = fileStep(m, fileId(m.peer, m.id), both);
              if (step === 'rekey') cur.update(mIn(ownFile(m, fileId(m.peer, m.id))));
              else if (step === 'copy') shared.push([m.peer, m.id]);
              else if (step === 'keep') kept.add(m.media!.id);
            } catch (e) {
              failure = e;
              tx.abort();
              return;
            }
            last = cur.primaryKey;
            if (++seen < RECRYPT_PAGE) cur.continue();
            else more = true;
          };
          tx.oncomplete = () => resolve(more ? last : undefined);
          tx.onerror = () => reject(failure ?? tx.error);
          tx.onabort = () => reject(failure ?? tx.error);
        }),
    );
    for (const f of kept) held.add(f);
    for (const [peer, id] of shared) {
      const m = await getMessage(peer, id);
      const want = fileId(peer, id);
      if (!m?.media || m.media.id === want) continue;
      const was = m.media.id;
      // The copy first, the row after: stopped in between, the next run does the same again.
      const data = await getMedia(was);
      if (data) await putMedia(want, data);
      await updateMessage(peer, id, (cur) => (cur?.media?.id === was ? ownFile(cur, want) : undefined));
      // The row went meanwhile (deleted in another tab): its copy is not left behind.
      if ((await getMessage(peer, id))?.media?.id !== want) await deleteMedia(want);
    }
    if (after === undefined) return;
  }
}

/**
 * Gives the rows written before the `byMedia` and `byStar` indexes their keys
 * (`mts`, `star`), in small transactions over the whole message store, so
 * nothing waits long for it. Only a row that lacks a key is written. Run
 * once per device and index (the caller keeps a flag); safe to stop anywhere
 * and to run again.
 */
export async function indexRows(): Promise<void> {
  let after: IDBValidKey | undefined;
  for (;;) {
    const from = after;
    after = await withDb(
      (d) =>
        new Promise<IDBValidKey | undefined>((resolve, reject) => {
          const tx = d.transaction('messages', 'readwrite');
          const req = tx.objectStore('messages').openCursor(from === undefined ? undefined : IDBKeyRange.lowerBound(from, true));
          let seen = 0;
          let last: IDBValidKey | undefined;
          let more = false;
          let failure: unknown;
          req.onsuccess = () => {
            const cur = req.result;
            if (!cur) return;
            try {
              const m = mOut(cur.value);
              if (keyed(m) !== m) cur.update(mIn(m));
            } catch (e) {
              failure = e;
              tx.abort();
              return;
            }
            last = cur.primaryKey;
            if (++seen < RECRYPT_PAGE) cur.continue();
            else more = true;
          };
          tx.oncomplete = () => resolve(more ? last : undefined);
          tx.onerror = () => reject(failure ?? tx.error);
          tx.onabort = () => reject(failure ?? tx.error);
        }),
    );
    if (after === undefined) return;
  }
}

/**
 * Every received view-once message that is still closed, over all chats (the
 * expiry sweep, at most once a day: a walk over the whole message store).
 */
export async function listOnceClosed(): Promise<Message[]> {
  const out: Message[] = [];
  await withDb((d) => new Promise<void>((resolve, reject) => {
    out.length = 0; // a retry after a lost connection starts over
    const tx = d.transaction('messages', 'readonly');
    const req = tx.objectStore('messages').openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      // Only received rows are opened (`out` is readable on a sealed row too).
      const m = (cur.value as MessageRow).out ? null : mOut(cur.value);
      if (m?.once?.st === 'closed') out.push(m);
      cur.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
  return out;
}

/**
 * Messages with one peer whose text has a web address, newest first (the
 * gallery's Links tab picks the links out). Deleted rows are skipped.
 */
export async function listWithLinks(peer: string, limit = 1000): Promise<Message[]> {
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'prev', (v) => {
    const m = mOut(v);
    // The same rule as the chat: full https:// links and bare addresses (cha7.pages.dev).
    if (!m.deleted && !m.once && !m.trash && m.text && linksOf(m.text).length) out.push(m);
    return out.length < limit;
  });
  return out;
}

/**
 * A batch of received messages in ONE transaction: reads what the decision
 * needs, lets `plan` decide (synchronously), writes the result. All or
 * nothing: a message and its seen marker, its chat entry, an edit of it
 * further on in the batch. (Seen first and the message later could lose the
 * message: a redelivery would be treated as a duplicate.)
 *
 * IndexedDB commits a transaction as soon as it has nothing left to do, so
 * nothing is awaited in here: every read is issued at once, and the writes go
 * out from the callback of the last read. `plan` must not touch anything but
 * the state it is given. After a lost connection (withDb) the whole thing
 * runs again on what the database holds then: `plan` writes final values
 * keyed by id and counts from the rows it read, so a second run can't apply
 * anything twice.
 */
export function batchTx<P extends { writes: BatchWrites }>(needs: BatchNeeds, plan: (s: BatchState) => P): Promise<P> {
  return withDb(
    (d) =>
      new Promise<P>((resolve, reject) => {
        const tx = d.transaction(needs.stores, needs.write ? 'readwrite' : 'readonly');
        const state = emptyState();
        let out: P | undefined;
        let failure: unknown;
        let open = 0;
        const settle = () => {
          if (--open > 0) return;
          try {
            out = plan(state);
            if (needs.write) writeBatch(tx, out.writes);
          } catch (e) {
            failure = e; // nothing of this batch is kept
            try {
              tx.abort();
            } catch {
              // already aborted
            }
          }
        };
        const read = <R>(req: IDBRequest<R>, take: (r: R) => void) => {
          open++;
          req.onsuccess = () => {
            take(req.result);
            settle();
          };
        };
        const hold = (m: Message) => {
          const k = rowKey(m.peer, m.id);
          if (!state.messages.has(k)) state.messages.set(k, m);
        };
        read(tx.objectStore('contacts').getAll() as IDBRequest<unknown[]>, (all) => {
          for (const r of all) {
            const c = cOut(r);
            state.contacts.set(c.pub, c);
          }
        });
        if (needs.seen.length) {
          const st = tx.objectStore('seen');
          for (const [peer, id] of needs.seen) {
            read(st.get([peer, id]), (r) => {
              if (r !== undefined) state.seen.add(rowKey(peer, id));
            });
          }
        }
        for (const key of needs.kv) read(tx.objectStore('kv').get(key), (v) => state.kv.set(key, vOut(key, v)));
        if (needs.rows.length || needs.last.length || needs.unread.length || needs.files.length) {
          const st = tx.objectStore('messages');
          const byTs = st.index('byPeerTs');
          const all = (peer: string) => IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]);
          /** Every row of one chat, through a cursor (a long chat isn't loaded into memory at once). */
          const scan = (peer: string, visit: (r: MessageRow) => void) => {
            open++;
            const req = byTs.openCursor(all(peer));
            req.onsuccess = () => {
              const cur = req.result;
              if (!cur) return settle();
              visit(cur.value as MessageRow);
              cur.continue();
            };
          };
          for (const [peer, id] of needs.rows) {
            read(st.get([peer, id]) as IDBRequest<unknown>, (r) => {
              if (r !== undefined) hold(mOut(r));
            });
          }
          for (const peer of needs.last) {
            read(byTs.openCursor(all(peer), 'prev'), (cur) => {
              if (cur) hold(mOut(cur.value));
            });
          }
          for (const peer of needs.unread) {
            // `out` and `status` are readable on a sealed row: only the unread ones are opened.
            scan(peer, (r) => {
              if (!r.out && r.status === 'received') hold(mOut(r));
            });
          }
          for (const peer of needs.files) {
            const ids: string[] = [];
            state.files.set(peer, ids);
            scan(peer, (r) => {
              const m = mOut(r);
              if (m.media) ids.push(m.media.id);
            });
          }
        }
        tx.oncomplete = () => resolve(out as P);
        const fail = () => reject(failure ?? tx.error);
        tx.onerror = fail;
        tx.onabort = fail;
      }),
  );
}

/** The writes of a batch, issued in one go (no callbacks, nothing awaited). Rows come from the database or a decrypted payload: plain objects. */
function writeBatch(tx: IDBTransaction, w: BatchWrites): void {
  if (w.files.length) {
    const media = tx.objectStore('media');
    for (const id of w.files) media.delete(id);
  }
  const messages = tx.objectStore('messages');
  if (w.cleared.length || w.dropped.length) changed();
  for (const peer of w.cleared) messages.delete(peerRows(peer));
  for (const key of w.dropped) messages.delete(key);
  for (const m of w.rows) messages.put(mIn(m));
  const seen = tx.objectStore('seen');
  for (const s of w.seen) seen.put(s);
  const contacts = tx.objectStore('contacts');
  for (const pub of w.gone) contacts.delete(pub);
  for (const c of w.contacts) contacts.put(cIn(c));
  for (const [key, value] of w.kv) tx.objectStore('kv').put(vIn(key, value), key);
}

/** Primary-key range of every message row with one peer. */
const peerRows = (peer: string) => IDBKeyRange.bound([peer, ''], [peer, '￿']);

/**
 * Marks every unread received message with `peer` as seen, across the whole
 * history (not just the loaded window). Returns their ids for read receipts
 * (with the sender, in a group chat).
 */
export async function markAllSeen(peer: string): Promise<{ id: string; from?: string }[]> {
  const ids: { id: string; from?: string }[] = [];
  await walk(
    'messages',
    'byPeerTs',
    IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]),
    'prev',
    (v, cur) => {
      const r = v as MessageRow;
      // Read off the row as stored; only the unread ones are opened.
      if (!r.out && r.status === 'received') {
        const m = mOut(r);
        cur.update(mIn({ ...m, status: 'seen' }));
        ids.push(m.from ? { id: m.id, from: m.from } : { id: m.id });
      }
      return true;
    },
    'readwrite',
  );
  return ids;
}

export const markSeen = (peer: string, id: string) =>
  run('seen', 'readwrite', (s) => s.put({ peer, id, at: Date.now() })).then(() => {});

/**
 * Drops seen-ids older than `maxAgeMs` at `now` (the time for deleting, clock.ts `sweepNow`).
 * The caller keeps them longer than any key that opens their message exists.
 */
export async function pruneSeen(now: number, maxAgeMs: number): Promise<void> {
  const cutoff = now - maxAgeMs;
  await withDb((d) => new Promise<void>((resolve, reject) => {
    const tx = d.transaction('seen', 'readwrite');
    const req = tx.objectStore('seen').openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      if ((cur.value as { at: number }).at < cutoff) cur.delete();
      cur.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

export async function deleteMessages(peer: string): Promise<void> {
  await withDb((d) => new Promise<void>((resolve, reject) => {
    const tx = d.transaction('messages', 'readwrite');
    changed();
    tx.objectStore('messages').delete(peerRows(peer));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

// ---------- App lock: sealing or opening everything that is stored ----------

const RECRYPT_PAGE = 200;

/** One row for the lock being turned on (`sealed`) or off (`plain`); undefined: it is that way already. */
function recryptRow(store: 'kv' | 'contacts' | 'messages', key: IDBValidKey, row: unknown, to: 'sealed' | 'plain', k: Uint8Array): unknown {
  if (store === 'kv') {
    const name = String(key);
    if (PLAIN_KV.has(name)) return undefined;
    if (isSealedValue(row)) return to === 'plain' ? openValue(k, name, row) : undefined;
    return to === 'sealed' ? sealValue(k, name, row) : undefined;
  }
  if (isSealedRow(row)) {
    if (to === 'sealed') return undefined;
    return store === 'contacts' ? openContact<Contact>(k, row as SealedContact) : openMessage<Message>(k, row as SealedMessage);
  }
  if (to === 'plain') return undefined;
  return store === 'contacts' ? sealContact(k, row as Contact) : sealMessage(k, row as Message);
}

/** Up to RECRYPT_PAGE rows after `after`, in one transaction. `last`: where the next page starts (undefined: the store is done). */
function recryptPage(
  store: 'kv' | 'contacts' | 'messages',
  after: IDBValidKey | undefined,
  to: 'sealed' | 'plain',
  k: Uint8Array,
): Promise<{ last?: IDBValidKey; seen: number; changed: number }> {
  return withDb(
    (d) =>
      new Promise((resolve, reject) => {
        const tx = d.transaction(store, 'readwrite');
        const req = tx.objectStore(store).openCursor(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true));
        let seen = 0;
        let changed = 0;
        let last: IDBValidKey | undefined;
        let more = false;
        let failure: unknown;
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          try {
            const next = recryptRow(store, cur.primaryKey, cur.value, to, k);
            if (next !== undefined) {
              cur.update(next);
              changed++;
            }
          } catch (e) {
            failure = e;
            tx.abort();
            return;
          }
          seen++;
          last = cur.primaryKey;
          if (seen < RECRYPT_PAGE) cur.continue();
          else more = true;
        };
        tx.oncomplete = () => resolve({ last: more ? last : undefined, seen, changed });
        tx.onerror = () => reject(failure ?? tx.error);
        tx.onabort = () => reject(failure ?? tx.error);
      }),
  );
}

/** The stored files, one at a time (a file is read outside a transaction: reading a Blob is not a database call). */
async function recryptMedia(to: 'sealed' | 'plain', k: Uint8Array, tick: () => void): Promise<number> {
  let changed = 0;
  for (const id of await run<IDBValidKey[]>('media', 'readonly', (s) => s.getAllKeys())) {
    const row = await run<MediaRow | undefined>('media', 'readonly', (s) => s.get(id));
    tick();
    if (!row || (to === 'sealed') === !!row.x) continue;
    let next: MediaRow;
    if (row.x) {
      const { type, bytes } = openMedia(k, row.id, new Uint8Array(await row.x.arrayBuffer()));
      next = { id: row.id, data: new Blob([bytes as Uint8Array<ArrayBuffer>], { type }) };
    } else if (row.data) {
      next = { id: row.id, x: new Blob([sealMedia(k, row.id, row.data.type, new Uint8Array(await row.data.arrayBuffer()))]) };
    } else continue;
    // Only if it is still there: a chat cleared meanwhile stays cleared.
    await withDb(
      (d) =>
        new Promise<void>((resolve, reject) => {
          const tx = d.transaction('media', 'readwrite');
          const st = tx.objectStore('media');
          const has = st.getKey(id);
          has.onsuccess = () => {
            if (has.result !== undefined) st.put(next);
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        }),
    );
    changed++;
  }
  return changed;
}

/**
 * Seals (the lock was turned on) or opens (it is being removed) everything
 * stored, in small transactions, with the database key set by `setDbKey`.
 * Safe to stop anywhere and to run again: each row says by its shape which
 * way it is, and reads take both (lib/lock.ts keeps a flag until this is
 * through and runs it again after the next unlock). It goes over the data
 * until a whole pass finds nothing left, so a row another tab wrote the old
 * way in the meantime is caught too. `onProgress`: 0..1 of the first pass.
 */
export async function recryptAll(to: 'sealed' | 'plain', onProgress?: (part: number) => void): Promise<void> {
  const k = need();
  const stores = ['kv', 'contacts', 'messages'] as const;
  let total = 0;
  for (const st of [...stores, 'media'] as const) total += await run<number>(st, 'readonly', (s) => s.count());
  for (let pass = 0; pass < 5; pass++) {
    let done = 0;
    let changed = 0;
    const tick = (n: number) => {
      done += n;
      if (pass === 0) onProgress?.(total ? Math.min(1, done / total) : 1);
    };
    for (const st of stores) {
      let after: IDBValidKey | undefined;
      for (;;) {
        const r = await recryptPage(st, after, to, k);
        changed += r.changed;
        tick(r.seen);
        if (r.last === undefined) break;
        after = r.last;
      }
    }
    changed += await recryptMedia(to, k, () => tick(1));
    onProgress?.(1);
    if (!changed) return;
  }
  throw new Error('The data keeps changing. Close other cha7 tabs and try again.');
}

/** Strips Svelte state proxies before structured cloning. */
function $plain<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

/**
 * Deletes everything this app stored in this browser (account, chats, cache).
 * `last`: the page leaves right after, and nothing opens the database again.
 */
export async function wipeLocal(last = false): Promise<void> {
  if (last) shut = true;
  if (dbp) {
    try {
      (await dbp).close();
    } catch {
      // never opened: nothing to close
    }
  }
  dbp = null;
  setDbKey(null); // the database key goes with the data it opened
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve(); // other tabs: deleted once they close
  });
  for (const key of (await caches?.keys?.()) ?? []) await caches.delete(key);
  diagClear(); // the connection log goes too
  try {
    localStorage.removeItem('cha7-text-size'); // the text size (lib/textsize.ts): back to the default
    localStorage.removeItem('cha7-ring-light'); // the call light's brightness and warmth (lib/ringlight.ts)
  } catch {
    // storage blocked: nothing was kept there
  }
}
