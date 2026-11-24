// IndexedDB: key-value store (identity), contacts, messages, seen ids, media.

import type { BlobRef, GroupState, MediaKind, OnceKind, Quote } from '@cha7/shared';
import { linkify } from './text.ts';
import { diag, diagClear } from './diag.ts';
import { emptyState, rowKey, type BatchNeeds, type BatchState, type BatchWrites } from './batch.ts';

const DB_NAME = 'cha7';
const VERSION = 4;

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
}

/** How far a group message of mine got with one member. `d` / `r`: when they got / read it; `o`: when they opened it (view once). */
export interface MemberState {
  st: 'sending' | 'sent' | 'failed';
  d?: number;
  r?: number;
  o?: number;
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
  t: 'create' | 'add' | 'invite' | 'join' | 'remove' | 'leave' | 'rename' | 'owner';
  who?: string;
  by?: string;
  name?: string;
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
  unread: number;
  /** Pinned chats sort above the rest (local to this device). */
  pinned?: boolean;
  /** Muted chats make no notifications and don't count in the badge. */
  muted?: boolean;
  /** Set on a group chat. */
  group?: GroupInfo;
}

/**
 * Outgoing: sending -> sent (server took it) -> delivered -> read, or failed.
 * Incoming: received -> seen (a read receipt was sent).
 */
export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'received' | 'seen';

export interface MediaMeta extends BlobRef {
  kind: MediaKind;
  /** Always application/octet-stream for a file. */
  mime: string;
  w?: number;
  h?: number;
  dur?: number;
  thumb?: string;
  /** A file's name (cleaned); a label for audio files. */
  fname?: string;
  /** The decrypted file is in the local `media` store. */
  have: boolean;
  /** Mine: all chunks uploaded to the recipient. */
  uploaded?: boolean;
  /** Theirs: download failed with this reason. */
  error?: string;
  /** Not here and gone from the server: when I asked my other devices to send it again. */
  asked?: number;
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
  /** Group chat: the other members' reactions (key -> one of REACTIONS). */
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
  /** Deleted for everyone: no text, no media, a placeholder in the chat. */
  deleted?: boolean;
  /** Kept in the chat's starred list on this device only (never synced). */
  starred?: boolean;
  /** Forwarded from another chat. */
  fwd?: boolean;
  /** A view-once message: shown closed, opened one time, then only this is left. */
  once?: OnceInfo;
  /** Imported from a WhatsApp or Telegram export: only on my devices, never sent. */
  imported?: 'whatsapp' | 'telegram';
  /** My reaction (one of REACTIONS), synced to my devices and sent to the other side. */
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

let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const opening = performance.now();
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
      // Every message id ever received, kept even when a chat is deleted, so a
      // replayed old envelope never shows up again.
      if (!d.objectStoreNames.contains('seen')) d.createObjectStore('seen', { keyPath: ['peer', 'id'] });
      // Decrypted photos and audio, keyed by blob id. Not part of backups.
      if (!d.objectStoreNames.contains('media')) d.createObjectStore('media', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const d = req.result;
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
    req.onblocked = () => reject(new Error('Close other cha7 tabs and reload.'));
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

export const kvGet = <T>(key: string) => run<T | undefined>('kv', 'readonly', (s) => s.get(key));

/**
 * Read-modify-write of one kv key in a single IndexedDB transaction. IndexedDB
 * serializes overlapping readwrite transactions, so this is safe across tabs
 * (an in-memory lock is not). `fn` must be synchronous, and safe to apply
 * twice: after a lost connection the update is retried once, and the first try
 * may have been saved already.
 */
export function kvUpdate<T>(key: string, fn: (v: T | undefined) => T): Promise<T> {
  return withDb(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const tx = d.transaction('kv', 'readwrite');
        const st = tx.objectStore('kv');
        let next: T;
        const g = st.get(key);
        g.onsuccess = () => {
          next = fn(g.result as T | undefined);
          st.put(next, key);
        };
        tx.oncomplete = () => resolve(next);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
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
export const kvSet = (key: string, value: unknown) => run('kv', 'readwrite', (s) => s.put(value, key)).then(() => {});
export const kvDel = (key: string) => run('kv', 'readwrite', (s) => s.delete(key)).then(() => {});

export const listContacts = () => run<Contact[]>('contacts', 'readonly', (s) => s.getAll());
export const getContact = (pub: string) => run<Contact | undefined>('contacts', 'readonly', (s) => s.get(pub));
export const putContact = (c: Contact) => run('contacts', 'readwrite', (s) => s.put($plain(c))).then(() => {});
export const deleteContact = (pub: string) => run('contacts', 'readwrite', (s) => s.delete(pub)).then(() => {});

export const putMessage = (m: Message) => run('messages', 'readwrite', (s) => s.put($plain(m))).then(() => {});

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
            const cur = get.result as Message | undefined;
            const next = fn(cur);
            out = next ?? cur;
            if (next) st.put($plain(next));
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

export const putMedia = (id: string, data: Blob) => run('media', 'readwrite', (s) => s.put({ id, data })).then(() => {});
export const getMedia = (id: string) =>
  run<{ id: string; data: Blob } | undefined>('media', 'readonly', (s) => s.get(id)).then((r) => r?.data);
export const deleteMedia = (id: string) => run('media', 'readwrite', (s) => s.delete(id)).then(() => {});
export const deleteMessage = (peer: string, id: string) =>
  run('messages', 'readwrite', (s) => s.delete([peer, id])).then(() => {});
export const getMessage = (peer: string, id: string) =>
  run<Message | undefined>('messages', 'readonly', (s) => s.get([peer, id]));

/** Messages with one peer, oldest first, at most `limit` (newest kept). Reads only those rows. */
export async function listMessages(peer: string, limit = 500): Promise<Message[]> {
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'prev', (v) => {
    out.push(v as Message);
    return out.length < limit;
  });
  return out.reverse();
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
    const m = v as Message;
    if (m.ts === cursor.ts && m.id >= cursor.id) return true; // the cursor row and its later twins
    out.push(m);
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
    const m = v as Message;
    if (m.ts === cursor.ts && m.id <= cursor.id) return true; // the cursor row and its earlier twins
    out.push(m);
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
    hit = v as Message;
    return false;
  });
  return hit;
}

/**
 * The stored files of one chat (clearing or removing it): the file's id, and
 * whether it is an incoming one never loaded here. Cursor walk: the chat's
 * messages are not all held in memory at once.
 */
export async function listMediaRefs(peer: string): Promise<{ id: string; unloaded: boolean }[]> {
  const out: { id: string; unloaded: boolean }[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'next', (v) => {
    const m = v as Message;
    if (m.media) out.push({ id: m.media.id, unloaded: !m.out && !m.media.have });
    return true;
  });
  return out;
}

export const listAllMessages = () => run<Message[]>('messages', 'readonly', (s) => s.getAll());

/** Does this message match a (lower-case) search? Its text or caption, or a shared file's name. */
export function searchHit(m: Message, q: string): boolean {
  // A view-once message is never found: not its text, not its file's name.
  if (m.deleted || m.sys || m.once) return false;
  if (m.text && m.text.toLowerCase().includes(q)) return true;
  return m.media?.kind === 'file' && !!m.media.fname && m.media.fname.toLowerCase().includes(q);
}

/**
 * Ids of every non-deleted message with one peer whose text (or file name) contains `query`,
 * oldest first, over the whole stored history (not just the loaded window).
 * The chat view pages history in until the hit it needs is rendered. Extremely
 * broad queries keep the newest `limit` hits, which are the useful ones.
 */
export async function searchMessages(peer: string, query: string, limit = 5000): Promise<string[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  // Cursor, newest first: no full-history array in memory, stops at `limit` hits.
  const hits: string[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'prev', (v) => {
    const m = v as Message;
    if (searchHit(m, q)) hits.push(m.id);
    return hits.length < limit;
  });
  return hits.reverse();
}

/**
 * Starred messages with one peer, newest first, over the whole stored history.
 * Stars are local to this device; deleted rows are skipped.
 */
export async function listStarred(peer: string, limit = 200): Promise<Message[]> {
  // Cursor, newest first: no whole-chat array in memory, stops at `limit`.
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'prev', (v) => {
    const m = v as Message;
    if (m.starred && !m.deleted) out.push(m);
    return out.length < limit;
  });
  return out;
}

/**
 * Photos, audio and files with one peer, newest first, over the whole stored history
 * (the chat's media gallery). Deleted rows are skipped. Cursor walk: stops at
 * `limit` without loading the whole chat into memory.
 */
export async function listMedia(peer: string, limit = 1000): Promise<Message[]> {
  const out: Message[] = [];
  await walk('messages', 'byPeerTs', IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]), 'prev', (v) => {
    const m = v as Message;
    if (m.media && !m.deleted && !m.once) out.push(m); // view once: never in the gallery
    return out.length < limit;
  });
  return out;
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
      const m = cur.value as Message;
      if (m.once?.st === 'closed' && !m.out) out.push(m);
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
    const m = v as Message;
    // The same rule as the chat: full https:// links and bare addresses (cha7.pages.dev).
    if (!m.deleted && !m.once && m.text && linkify(m.text).some((p) => p.kind === 'link')) out.push(m);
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
        read(tx.objectStore('contacts').getAll() as IDBRequest<Contact[]>, (all) => {
          for (const c of all) state.contacts.set(c.pub, c);
        });
        if (needs.seen.length) {
          const st = tx.objectStore('seen');
          for (const [peer, id] of needs.seen) {
            read(st.get([peer, id]), (r) => {
              if (r !== undefined) state.seen.add(rowKey(peer, id));
            });
          }
        }
        for (const key of needs.kv) read(tx.objectStore('kv').get(key), (v) => state.kv.set(key, v));
        if (needs.rows.length || needs.last.length || needs.unread.length || needs.files.length) {
          const st = tx.objectStore('messages');
          const byTs = st.index('byPeerTs');
          const all = (peer: string) => IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]);
          /** Every row of one chat, through a cursor (a long chat isn't loaded into memory at once). */
          const scan = (peer: string, visit: (m: Message) => void) => {
            open++;
            const req = byTs.openCursor(all(peer));
            req.onsuccess = () => {
              const cur = req.result;
              if (!cur) return settle();
              visit(cur.value as Message);
              cur.continue();
            };
          };
          for (const [peer, id] of needs.rows) {
            read(st.get([peer, id]) as IDBRequest<Message | undefined>, (m) => {
              if (m) hold(m);
            });
          }
          for (const peer of needs.last) {
            read(byTs.openCursor(all(peer), 'prev'), (cur) => {
              if (cur) hold(cur.value as Message);
            });
          }
          for (const peer of needs.unread) {
            scan(peer, (m) => {
              if (!m.out && m.status === 'received') hold(m);
            });
          }
          for (const peer of needs.files) {
            const ids: string[] = [];
            state.files.set(peer, ids);
            scan(peer, (m) => {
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
  for (const peer of w.cleared) messages.delete(peerRows(peer));
  for (const m of w.rows) messages.put(m);
  const seen = tx.objectStore('seen');
  for (const s of w.seen) seen.put(s);
  const contacts = tx.objectStore('contacts');
  for (const pub of w.gone) contacts.delete(pub);
  for (const c of w.contacts) contacts.put(c);
  for (const [key, value] of w.kv) tx.objectStore('kv').put(value, key);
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
      const m = v as Message;
      if (!m.out && m.status === 'received') {
        cur.update({ ...m, status: 'seen' });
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

/** Drops seen-ids older than `maxAgeMs` (the server refuses envelopes that old anyway). */
export async function pruneSeen(maxAgeMs: number): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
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
    tx.objectStore('messages').delete(peerRows(peer));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

/** Strips Svelte state proxies before structured cloning. */
function $plain<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

/** Deletes everything this app stored in this browser (account, chats, cache). */
export async function wipeLocal(): Promise<void> {
  if (dbp) {
    try {
      (await dbp).close();
    } catch {
      // never opened: nothing to close
    }
  }
  dbp = null;
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve(); // other tabs: deleted once they close
  });
  for (const key of (await caches?.keys?.()) ?? []) await caches.delete(key);
  diagClear(); // the connection log goes too
}
