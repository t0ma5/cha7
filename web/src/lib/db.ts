// IndexedDB: key-value store (identity), contacts, messages.

const DB_NAME = 'cha7';
const VERSION = 2;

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

export interface Message {
  peer: string;
  id: string;
  out: boolean;
  text: string;
  ts: number;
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
export const getMessage = (peer: string, id: string) =>
  run<Message | undefined>('messages', 'readonly', (s) => s.get([peer, id]));

/** Messages with one peer, oldest first, at most `limit` (newest kept). */
export async function listMessages(peer: string, limit = 500): Promise<Message[]> {
  const range = IDBKeyRange.bound([peer, -Infinity], [peer, Infinity]);
  const all = await run<Message[]>('messages', 'readonly', (s) => s.index('byPeerTs').getAll(range));
  return all.length > limit ? all.slice(all.length - limit) : all;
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
