// IndexedDB: key-value store (identity), contacts, messages, seen ids, media.

import type { BlobRef, Quote } from '@cha7/shared';

const DB_NAME = 'cha7';
const VERSION = 4;

export type ContactStatus = 'accepted' | 'blocked' | 'request';

export interface Contact {
  pub: string;
  /** Name the contact gave themselves (untrusted, cleaned). */
  name: string;
  /** Name I chose for them; wins over `name`. */
  alias: string;
  status: ContactStatus;
  added: number;
  lastTs: number;
  lastText: string;
  unread: number;
}

/**
 * Outgoing: sending -> sent (server took it) -> delivered -> read, or failed.
 * Incoming: received -> seen (a read receipt was sent).
 */
export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'received' | 'seen';

export interface MediaMeta extends BlobRef {
  kind: 'image' | 'audio';
  mime: string;
  w?: number;
  h?: number;
  dur?: number;
  thumb?: string;
  fname?: string;
  /** The decrypted file is in the local `media` store. */
  have: boolean;
  /** Mine: all chunks uploaded to the recipient. */
  uploaded?: boolean;
  /** Theirs: download failed with this reason. */
  error?: string;
}

export interface Message {
  peer: string;
  id: string;
  out: boolean;
  /** Text, or the caption of a photo/audio. */
  text: string;
  kind?: 'text' | 'image' | 'audio';
  media?: MediaMeta;
  reply?: Quote;
  /** Time of the last edit. */
  edited?: number;
  /** Deleted for everyone: no text, no media, a placeholder in the chat. */
  deleted?: boolean;
  /** Local time: send time for mine, arrival time for theirs (orders the chat). */
  ts: number;
  /** Sender's clock for received messages (shown only as a hint). */
  sts?: number;
  status: MessageStatus;
}

let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Close other cha7 tabs and reload.'));
  });
  return dbp;
}

function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return db().then(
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
export const kvSet = (key: string, value: unknown) => run('kv', 'readwrite', (s) => s.put(value, key)).then(() => {});
export const kvDel = (key: string) => run('kv', 'readwrite', (s) => s.delete(key)).then(() => {});

export const listContacts = () => run<Contact[]>('contacts', 'readonly', (s) => s.getAll());
export const getContact = (pub: string) => run<Contact | undefined>('contacts', 'readonly', (s) => s.get(pub));
export const putContact = (c: Contact) => run('contacts', 'readwrite', (s) => s.put($plain(c))).then(() => {});
export const deleteContact = (pub: string) => run('contacts', 'readwrite', (s) => s.delete(pub)).then(() => {});

export const putMessage = (m: Message) => run('messages', 'readwrite', (s) => s.put($plain(m))).then(() => {});

export const putMedia = (id: string, data: Blob) => run('media', 'readwrite', (s) => s.put({ id, data })).then(() => {});
export const getMedia = (id: string) =>
  run<{ id: string; data: Blob } | undefined>('media', 'readonly', (s) => s.get(id)).then((r) => r?.data);
export const deleteMedia = (id: string) => run('media', 'readwrite', (s) => s.delete(id)).then(() => {});
export const deleteMessage = (peer: string, id: string) =>
  run('messages', 'readwrite', (s) => s.delete([peer, id])).then(() => {});
export const getMessage = (peer: string, id: string) =>
  run<Message | undefined>('messages', 'readonly', (s) => s.get([peer, id]));

/** Messages with one peer, oldest first, at most `limit` (newest kept). */
export async function listMessages(peer: string, limit = 500): Promise<Message[]> {
  const range = IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]);
  const all = await run<Message[]>('messages', 'readonly', (s) => s.index('byPeerTs').getAll(range));
  return all.length > limit ? all.slice(all.length - limit) : all;
}

export const listAllMessages = () => run<Message[]>('messages', 'readonly', (s) => s.getAll());

export async function seenBefore(peer: string, id: string): Promise<boolean> {
  return (await run<unknown>('seen', 'readonly', (s) => s.get([peer, id]))) !== undefined;
}
export const markSeen = (peer: string, id: string) =>
  run('seen', 'readwrite', (s) => s.put({ peer, id, at: Date.now() })).then(() => {});

/** Drops seen-ids older than `maxAgeMs` (the server refuses envelopes that old anyway). */
export async function pruneSeen(maxAgeMs: number): Promise<void> {
  const d = await db();
  const cutoff = Date.now() - maxAgeMs;
  await new Promise<void>((resolve, reject) => {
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
  });
}

export async function deleteMessages(peer: string): Promise<void> {
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const tx = d.transaction('messages', 'readwrite');
    const range = IDBKeyRange.bound([peer, ''], [peer, '￿']);
    tx.objectStore('messages').delete(range);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Strips Svelte state proxies before structured cloning. */
function $plain<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

/** Deletes everything this app stored in this browser (account, chats, cache). */
export async function wipeLocal(): Promise<void> {
  if (dbp) (await dbp).close();
  dbp = null;
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve(); // other tabs: deleted once they close
  });
  for (const key of (await caches?.keys?.()) ?? []) await caches.delete(key);
}
