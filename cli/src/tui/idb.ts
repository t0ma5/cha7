// The terminal client's storage: the part of IndexedDB that the app's own
// database code (web/src/lib/db.ts) uses, on one SQLite file (node:sqlite),
// encrypted at rest. db.ts itself runs unchanged on top of this, so every
// query, every ordering rule and `batchTx` are the app's, not a second copy.
//
// What is in the file (format 1):
//   idb_meta(k, v)            the object stores and indexes, the database's
//                             IndexedDB version, and a check value of the key
//   s_<store>(pk, v)          one row per record
//   i_<store>_<index>(ik, pk) one row per index entry
//
// Every record is sealed whole (XChaCha20-Poly1305, a random nonce) under a
// key made from the profile's database key; the associated data names the
// store and the record's key column, so a sealed record can't be moved to
// another place. Its real key is inside the sealed part.
//
// The key columns (`pk`, `ik`) are what SQLite looks rows up and orders by.
// In them a number (a time) is kept as it is, so ranges and "newest first"
// work; a text (an account key, a message id, a setting's name, a file id)
// is replaced by a keyed hash (HMAC-SHA-256, 16 bytes), so the same text
// always gives the same value and nothing about it can be read. IndexedDB
// orders texts too; a hash doesn't keep that order, so wherever the order
// between two texts decides (rows of the same millisecond, a walk over a
// whole store), the rows are opened and ordered here by their real keys.
// A range between two different texts is the one thing not offered (db.ts
// has no such range on an index; on a store it is done by opening the keys).
//
// Transactions run one after another, each inside a SQLite transaction:
// all of it is kept, or none, also when the process is killed in the middle.

import { createHmac } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { deserialize, serialize } from 'node:v8';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8 } from '@cha7/shared';
import { seal, unseal } from '../../../web/src/lib/lockcrypto.ts';

/** The file format. A file with a higher number was made by a newer cha7 and is refused. */
export const STORE_FORMAT = 1;

export class NewerStoreError extends Error {
  constructor() {
    super('This profile was made by a newer cha7. Update cha7, then try again.');
    this.name = 'NewerStoreError';
  }
}
export class InUseError extends Error {
  constructor() {
    super('The database is in use by another program.');
    this.name = 'InUseError';
  }
}
export class WrongKeyError extends Error {
  constructor() {
    super("The database does not open with this profile's key (it was replaced or damaged).");
    this.name = 'WrongKeyError';
  }
}

// ---------- Keys ----------

export type Key = number | string | Key[];

const err = (name: string, message: string) => new DOMException(message, name);

/** SQLite's own error number of a failure, if it is one of SQLite's. */
const sqliteCode = (e: unknown): number => (typeof (e as { errcode?: unknown } | null)?.errcode === 'number' ? (e as { errcode: number }).errcode & 0xff : 0);
/** SQLITE_BUSY: another connection has the file. */
const busy = (e: unknown): boolean => sqliteCode(e) === 5;
/** A failure as the app's code knows it from a browser: no space left is a QuotaExceededError. */
const asIdbError = (e: unknown): unknown => (sqliteCode(e) === 13 ? err('QuotaExceededError', 'No space left for the database.') : e);

function validKey(k: unknown): k is Key {
  if (typeof k === 'number') return !Number.isNaN(k);
  if (typeof k === 'string') return true;
  return Array.isArray(k) && k.every(validKey);
}

/** IndexedDB's order of keys: numbers, then texts (by UTF-16 code unit), then arrays (item by item, a shorter one first). */
export function cmpKeys(a: Key, b: Key): number {
  const rank = (k: Key) => (typeof k === 'number' ? 0 : typeof k === 'string' ? 1 : 2);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < a.length && i < b.length; i++) {
      const c = cmpKeys(a[i], b[i]);
      if (c) return c;
    }
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  }
  return a === b ? 0 : (a as number | string) < (b as number | string) ? -1 : 1;
}

const T_NUM = 0x10;
const T_TEXT = 0x30;
const T_LIST = 0x50;
const TEXT_BYTES = 16;

export class KeyRange {
  readonly lower: Key | undefined;
  readonly upper: Key | undefined;
  readonly lowerOpen: boolean;
  readonly upperOpen: boolean;
  constructor(lower: Key | undefined, upper: Key | undefined, lowerOpen: boolean, upperOpen: boolean) {
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = lowerOpen;
    this.upperOpen = upperOpen;
  }
  static only(k: Key): KeyRange {
    return KeyRange.bound(k, k);
  }
  static lowerBound(k: Key, open = false): KeyRange {
    if (!validKey(k)) throw err('DataError', 'Not a valid key.');
    return new KeyRange(k, undefined, open, true);
  }
  static upperBound(k: Key, open = false): KeyRange {
    if (!validKey(k)) throw err('DataError', 'Not a valid key.');
    return new KeyRange(undefined, k, true, open);
  }
  static bound(lower: Key, upper: Key, lowerOpen = false, upperOpen = false): KeyRange {
    if (!validKey(lower) || !validKey(upper)) throw err('DataError', 'Not a valid key.');
    const c = cmpKeys(lower, upper);
    if (c > 0 || (c === 0 && (lowerOpen || upperOpen))) throw err('DataError', 'The lower bound is above the upper bound.');
    return new KeyRange(lower, upper, lowerOpen, upperOpen);
  }
  includes(k: Key): boolean {
    if (this.lower !== undefined) {
      const c = cmpKeys(k, this.lower);
      if (c < 0 || (c === 0 && this.lowerOpen)) return false;
    }
    if (this.upper !== undefined) {
      const c = cmpKeys(k, this.upper);
      if (c > 0 || (c === 0 && this.upperOpen)) return false;
    }
    return true;
  }
}

/** The path of a record's key, or of an index's: one field, or several (an array key). */
type KeyPath = string | string[];

function keyAt(value: unknown, path: KeyPath): unknown {
  const one = (p: string) => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[p] : undefined);
  return typeof path === 'string' ? one(path) : path.map(one);
}

// ---------- Records ----------

/** How a Blob (a stored file) is kept inside a record: its type and its bytes. Only as a field of the record itself. */
const BLOB = '\u0000blob';
interface Packed {
  /** The record, serialized at the moment of the call (what IndexedDB's structured clone does): later changes by the caller are not stored. */
  bytes: Uint8Array | null;
  /** A record with files in it: serialized once their bytes are read. */
  late: unknown;
  /** The files' bytes, still being read. */
  wait: Promise<void>[];
}

function pack(value: unknown): Packed {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array)) {
    const wait: Promise<void>[] = [];
    let copy: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(value)) {
      if (!(v instanceof Blob)) continue;
      copy ??= { ...(value as Record<string, unknown>) };
      const box: Record<string, unknown> = { [BLOB]: v.type, bytes: null };
      copy[k] = box;
      wait.push(v.arrayBuffer().then((b) => void (box.bytes = new Uint8Array(b))));
    }
    if (copy) return { bytes: null, late: copy, wait };
  }
  return { bytes: serialize(value), late: undefined, wait: [] };
}
const packed = (p: Packed): Uint8Array => p.bytes ?? serialize(p.late);

function unpack(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof Uint8Array) return value;
  const o = value as Record<string, unknown>;
  for (const k in o) {
    const v = o[k];
    if (v !== null && typeof v === 'object' && BLOB in v) {
      const b = v as { [BLOB]: string; bytes: Uint8Array<ArrayBuffer> };
      o[k] = new Blob([b.bytes], { type: b[BLOB] });
    }
  }
  return o;
}

// ---------- Requests and transactions ----------

type Handler = ((ev: { target: unknown; oldVersion?: number; newVersion?: number }) => void) | null;

class Request<T = unknown> {
  onsuccess: Handler = null;
  onerror: Handler = null;
  onupgradeneeded: Handler = null;
  onblocked: Handler = null;
  result: T = undefined as T;
  error: unknown = null;
  readyState: 'pending' | 'done' = 'pending';
  transaction: Transaction | null = null;
  /** The work, done when its turn comes. Set again by a cursor that moves on. */
  run: (() => T | Promise<T>) | null = null;
}

type Mode = 'readonly' | 'readwrite' | 'versionchange';

class Transaction {
  oncomplete: Handler = null;
  onerror: Handler = null;
  onabort: Handler = null;
  error: unknown = null;
  queue: Request[] = [];
  state: 'waiting' | 'active' | 'done' = 'waiting';
  aborted = false;

  readonly idb: SqliteIdb;
  readonly scope: readonly string[];
  readonly mode: Mode;
  constructor(idb: SqliteIdb, scope: readonly string[], mode: Mode) {
    this.idb = idb;
    this.scope = scope;
    this.mode = mode;
  }

  objectStore(name: string): ObjectStore {
    if (this.state === 'done') throw err('InvalidStateError', 'The transaction is over.');
    if (!this.scope.includes(name)) throw err('NotFoundError', `No object store "${name}" in this transaction.`);
    return new ObjectStore(this, this.idb.storeOf(name));
  }

  abort(): void {
    if (this.state === 'done' || this.aborted) throw err('InvalidStateError', 'The transaction is over.');
    this.aborted = true;
  }

  /** A request of this transaction: queued, and answered in its turn. */
  request<T>(run: () => T | Promise<T>): Request<T> {
    if (this.state === 'done' || this.aborted) throw err('TransactionInactiveError', 'The transaction is over.');
    const r = new Request<T>();
    r.transaction = this;
    r.run = run;
    this.queue.push(r as Request);
    return r;
  }
}

interface IndexDef {
  name: string;
  path: KeyPath;
  table: string;
}
interface StoreDef {
  name: string;
  path: KeyPath | null;
  table: string;
  indexes: Map<string, IndexDef>;
  /** Every record's real key with its key column, in IndexedDB's order; null: not worked out (or the keys changed since). */
  order: { key: Key; pk: Uint8Array }[] | null;
}
interface Schema {
  name: string;
  version: number;
  stores: Record<string, { path: KeyPath | null; indexes: Record<string, KeyPath> }>;
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,30}$/;

class NameList {
  private names: () => string[];
  constructor(names: () => string[]) {
    this.names = names;
  }
  contains(name: string): boolean {
    return this.names().includes(name);
  }
  get length(): number {
    return this.names().length;
  }
}

class ObjectStore {
  private tx: Transaction;
  private def: StoreDef;
  constructor(tx: Transaction, def: StoreDef) {
    this.tx = tx;
    this.def = def;
  }
  private get idb(): SqliteIdb {
    return this.tx.idb;
  }
  get name(): string {
    return this.def.name;
  }
  get keyPath(): KeyPath | null {
    return this.def.path;
  }
  get indexNames(): NameList {
    return new NameList(() => [...this.def.indexes.keys()]);
  }

  private keyOf(value: unknown, key: unknown): Key {
    const k = this.def.path === null ? key : keyAt(value, this.def.path);
    if (this.def.path !== null && key !== undefined) throw err('DataError', 'This object store takes its key from the record.');
    if (!validKey(k)) throw err('DataError', 'The record has no valid key.');
    return k;
  }

  put(value: unknown, key?: unknown): Request<Key> {
    if (this.tx.mode === 'readonly') throw err('ReadOnlyError', 'The transaction is read-only.');
    const k = this.keyOf(value, key);
    const p = pack(value);
    return this.tx.request(async () => {
      if (p.wait.length) await Promise.all(p.wait);
      this.idb.write(this.def, k, packed(p));
      return k;
    });
  }

  get(key: unknown): Request<unknown> {
    if (!validKey(key)) throw err('DataError', 'Not a valid key.');
    return this.tx.request(() => this.idb.read(this.def, this.idb.encode(key))?.v);
  }

  getKey(key: unknown): Request<Key | undefined> {
    if (!validKey(key)) throw err('DataError', 'Not a valid key.');
    return this.tx.request(() => this.idb.read(this.def, this.idb.encode(key))?.k);
  }

  getAll(): Request<unknown[]> {
    return this.tx.request(() => this.idb.all(this.def).map((r) => r.v));
  }

  getAllKeys(): Request<Key[]> {
    return this.tx.request(() => this.idb.ordered(this.def).map((r) => r.key));
  }

  count(): Request<number> {
    return this.tx.request(() => this.idb.count(this.def));
  }

  delete(key: unknown): Request<undefined> {
    if (this.tx.mode === 'readonly') throw err('ReadOnlyError', 'The transaction is read-only.');
    if (key instanceof KeyRange) {
      return this.tx.request(() => {
        for (const pk of this.idb.inRange(this.def, key)) this.idb.remove(this.def, pk);
        return undefined;
      });
    }
    if (!validKey(key)) throw err('DataError', 'Not a valid key.');
    return this.tx.request(() => {
      this.idb.remove(this.def, this.idb.encode(key));
      return undefined;
    });
  }

  clear(): Request<undefined> {
    if (this.tx.mode === 'readonly') throw err('ReadOnlyError', 'The transaction is read-only.');
    return this.tx.request(() => {
      this.idb.clear(this.def);
      return undefined;
    });
  }

  openCursor(range?: KeyRange | null, dir: 'next' | 'prev' = 'next'): Request<Cursor | null> {
    if (dir !== 'next' && dir !== 'prev') throw err('NotSupportedError', `Cursor direction "${String(dir)}" is not offered.`);
    let list: Uint8Array[] | null = null;
    let at = 0;
    const cursor = new Cursor(this.tx, this.def, null);
    const req: Request<Cursor | null> = this.tx.request(() => {
      // The keys in the range, fixed when the cursor opens; a record deleted meanwhile is passed over.
      if (!list) {
        list = range ? this.idb.inRange(this.def, range) : this.idb.ordered(this.def).map((r) => r.pk);
        if (dir === 'prev') list.reverse();
      }
      while (at < list.length) {
        const row = this.idb.read(this.def, list[at++]);
        if (row) return cursor.at(req, row.k, row.k, row.v);
      }
      return null;
    });
    return req;
  }

  index(name: string): Index {
    const def = this.def.indexes.get(name);
    if (!def) throw err('NotFoundError', `No index "${name}".`);
    return new Index(this.tx, this.def, def);
  }

  createIndex(name: string, path: KeyPath): Index {
    if (this.tx.mode !== 'versionchange') throw err('InvalidStateError', 'Indexes are made while the database is upgraded.');
    return new Index(this.tx, this.def, this.idb.addIndex(this.def, name, path));
  }
}

class Index {
  private tx: Transaction;
  private store: StoreDef;
  private def: IndexDef;
  constructor(tx: Transaction, store: StoreDef, def: IndexDef) {
    this.tx = tx;
    this.store = store;
    this.def = def;
  }

  openCursor(range?: KeyRange | null, dir: 'next' | 'prev' = 'next'): Request<Cursor | null> {
    if (dir !== 'next' && dir !== 'prev') throw err('NotSupportedError', `Cursor direction "${String(dir)}" is not offered.`);
    const idb = this.tx.idb;
    const walk = new IndexWalk(idb, this.store, this.def, range ?? null, dir === 'prev');
    const cursor = new Cursor(this.tx, this.store, this.def);
    const req: Request<Cursor | null> = this.tx.request(() => {
      for (;;) {
        const pk = walk.next();
        if (!pk) return null;
        const row = idb.read(this.store, pk);
        if (!row) continue; // deleted since the entry was read
        const ik = keyAt(row.v, this.def.path);
        if (!validKey(ik)) continue; // changed since, and no longer in this index
        return cursor.at(req, ik, row.k, row.v);
      }
    });
    return req;
  }
}

class Cursor {
  key: Key = 0;
  primaryKey: Key = 0;
  value: unknown = undefined;
  private req: Request<Cursor | null> | null = null;
  private run: (() => Cursor | null | Promise<Cursor | null>) | null = null;

  private tx: Transaction;
  private store: StoreDef;
  private index: IndexDef | null;
  constructor(tx: Transaction, store: StoreDef, index: IndexDef | null) {
    this.tx = tx;
    this.store = store;
    this.index = index;
  }

  at(req: Request<Cursor | null>, key: Key, primaryKey: Key, value: unknown): this {
    this.req = req;
    // The request's own work finds the next record: kept, to be queued again by `continue`.
    this.run ??= req.run;
    this.key = key;
    this.primaryKey = primaryKey;
    this.value = value;
    return this;
  }

  continue(): void {
    const req = this.req;
    if (!req || this.tx.state !== 'active' || this.tx.aborted) throw err('TransactionInactiveError', 'The transaction is over.');
    req.readyState = 'pending';
    req.run = this.run;
    this.tx.queue.push(req as Request);
  }

  update(value: unknown): Request<Key> {
    if (this.tx.mode === 'readonly') throw err('ReadOnlyError', 'The transaction is read-only.');
    const k = this.store.path === null ? this.primaryKey : keyAt(value, this.store.path);
    if (!validKey(k) || cmpKeys(k, this.primaryKey) !== 0) throw err('DataError', "The record's key was changed.");
    const p = pack(value);
    const key = this.primaryKey;
    return this.tx.request(async () => {
      if (p.wait.length) await Promise.all(p.wait);
      this.tx.idb.write(this.store, key, packed(p));
      return key;
    });
  }

  delete(): Request<undefined> {
    if (this.tx.mode === 'readonly') throw err('ReadOnlyError', 'The transaction is read-only.');
    const pk = this.tx.idb.encode(this.primaryKey);
    return this.tx.request(() => {
      this.tx.idb.remove(this.store, pk);
      return undefined;
    });
  }
}

/**
 * Walks an index in IndexedDB's order: by the index key, and among entries
 * with the same index key by the record's real key. Reads the entries in
 * small pages; only a page's worth is held.
 */
class IndexWalk {
  private ready: Uint8Array[] = [];
  private last: Uint8Array | null = null;
  private done = false;
  private page = 16;
  private lo: Uint8Array | null;
  private hi: Uint8Array | null;
  private loOpen: boolean;
  private hiOpen: boolean;

  private idb: SqliteIdb;
  private store: StoreDef;
  private def: IndexDef;
  private back: boolean;
  constructor(idb: SqliteIdb, store: StoreDef, def: IndexDef, range: KeyRange | null, back: boolean) {
    this.idb = idb;
    this.store = store;
    this.def = def;
    this.back = back;
    this.lo = range?.lower !== undefined ? idb.encode(range.lower) : null;
    this.hi = range?.upper !== undefined ? idb.encode(range.upper) : null;
    this.loOpen = !!range?.lowerOpen;
    this.hiOpen = !!range?.upperOpen;
    if (range) idb.checkRange(range);
  }

  next(): Uint8Array | null {
    if (!this.ready.length && !this.done) this.fill();
    return this.ready.shift() ?? null;
  }

  private fill(): void {
    const t = this.def.table;
    const where: string[] = [];
    const args: Uint8Array[] = [];
    if (this.lo) {
      where.push(`ik ${this.loOpen ? '>' : '>='} ?`);
      args.push(this.lo);
    }
    if (this.hi) {
      where.push(`ik ${this.hiOpen ? '<' : '<='} ?`);
      args.push(this.hi);
    }
    if (this.last) {
      where.push(`ik ${this.back ? '<' : '>'} ?`);
      args.push(this.last);
    }
    const sql = `SELECT ik, pk FROM ${t}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ik ${this.back ? 'DESC' : 'ASC'} LIMIT ${this.page}`;
    const rows = this.idb.sql(sql).all(...args) as { ik: Uint8Array; pk: Uint8Array }[];
    const full = rows.length === this.page;
    if (!full) this.done = true;
    if (this.page < 256) this.page *= 2;
    for (let i = 0; i < rows.length; ) {
      let j = i + 1;
      while (j < rows.length && same(rows[j].ik, rows[i].ik)) j++;
      let group = rows.slice(i, j).map((r) => r.pk);
      // The page may have cut the last group: read that one whole.
      if (j === rows.length && full) group = (this.idb.sql(`SELECT pk FROM ${t} WHERE ik = ?`).all(rows[i].ik) as { pk: Uint8Array }[]).map((r) => r.pk);
      if (group.length > 1) group = this.idb.byRealKey(this.store, group, this.back);
      this.ready.push(...group);
      this.last = rows[i].ik;
      i = j;
    }
  }
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

class Database {
  onclose: Handler = null;
  onversionchange: Handler = null;
  private idb: SqliteIdb;
  readonly name: string;
  readonly version: number;
  private upgrade: Transaction | null;
  constructor(idb: SqliteIdb, name: string, version: number, upgrade: Transaction | null) {
    this.idb = idb;
    this.name = name;
    this.version = version;
    this.upgrade = upgrade;
  }

  get objectStoreNames(): NameList {
    return new NameList(() => this.idb.storeNames());
  }

  createObjectStore(name: string, options: { keyPath?: KeyPath | null } = {}): ObjectStore {
    if (!this.upgrade || this.upgrade.state !== 'active') throw err('InvalidStateError', 'Object stores are made while the database is upgraded.');
    return new ObjectStore(this.upgrade, this.idb.addStore(name, options.keyPath ?? null));
  }

  transaction(stores: string | string[], mode: 'readonly' | 'readwrite' = 'readonly', _options?: { durability?: string }): Transaction {
    const scope = typeof stores === 'string' ? [stores] : [...stores];
    for (const s of scope) if (!this.idb.storeNames().includes(s)) throw err('NotFoundError', `No object store "${s}".`);
    if (mode !== 'readonly' && mode !== 'readwrite') throw new TypeError('Bad transaction mode.');
    const tx = new Transaction(this.idb, scope, mode);
    this.idb.enqueue(() => this.idb.runTx(tx));
    return tx;
  }

  /** Nothing to release: the one SQLite connection belongs to the process. */
  close(): void {}
  upgradeDone(): void {
    this.upgrade = null;
  }
}

/** One profile's database: the SQLite file, the keys, and what `indexedDB` is for the app's code. */
export class SqliteIdb {
  private db: DatabaseSync;
  private rowKey: Uint8Array;
  private textKey: Uint8Array;
  private statements = new Map<string, StatementSync>();
  private schema: Schema | null = null;
  private stores = new Map<string, StoreDef>();
  private jobs: (() => Promise<void>)[] = [];
  private working = false;
  private waiting: (() => void)[] = [];
  private hashes = new Map<string, Uint8Array>();
  private closed = false;
  /** Records were deleted since the write-ahead log was last emptied. */
  private deleted = false;
  private tidy: ReturnType<typeof setTimeout> | null = null;

  /** What the app's code gets as `indexedDB`. */
  readonly factory = {
    open: (name: string, version?: number) => this.open(name, version),
    deleteDatabase: (name: string) => this.deleteDatabase(name),
    cmp: (a: unknown, b: unknown): number => {
      if (!validKey(a) || !validKey(b)) throw err('DataError', 'Not a valid key.');
      return cmpKeys(a, b);
    },
  };

  /** `dbKey`: the profile's 32-byte database key. Throws NewerStoreError / WrongKeyError / InUseError; nothing is changed then. */
  constructor(file: string, dbKey: Uint8Array) {
    if (dbKey.length !== 32) throw new Error('Bad database key.');
    this.rowKey = hkdf(sha256, dbKey, undefined, utf8('cha7-tui-rows'), 32);
    this.textKey = hkdf(sha256, dbKey, undefined, utf8('cha7-tui-keys'), 32);
    this.db = new DatabaseSync(file);
    try {
      // The file is this process's alone for as long as it is open: the lock is taken with the first read
      // below and kept until `close` (the system lets go of it when the process dies, however it dies).
      // A second opener is refused here, before it changed anything.
      let format: number;
      try {
        this.db.exec('PRAGMA locking_mode = EXCLUSIVE');
        format = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
        if (format > STORE_FORMAT) throw new NewerStoreError();
        // The log beside the file holds sealed pages only; it is emptied when the client stops, and after deletes and overwrites.
        this.db.exec('PRAGMA journal_mode = WAL');
        this.db.exec('BEGIN IMMEDIATE');
        this.db.exec('COMMIT');
      } catch (e) {
        throw busy(e) ? new InUseError() : e;
      }
      // A commit is on the disk before it is reported: what was acknowledged to the server is never lost with the power.
      this.db.exec('PRAGMA synchronous = FULL');
      // A deleted record's bytes are overwritten, not just unlisted.
      this.db.exec('PRAGMA secure_delete = ON');
      this.db.exec('PRAGMA busy_timeout = 5000');
      if (format === 0) {
        this.db.exec('BEGIN IMMEDIATE');
        this.db.exec('CREATE TABLE IF NOT EXISTS idb_meta (k TEXT PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID');
        this.db.prepare('INSERT OR IGNORE INTO idb_meta (k, v) VALUES (?, ?)').run('check', seal(this.rowKey, utf8('cha7-tui|check'), utf8('cha7')));
        this.db.exec(`PRAGMA user_version = ${STORE_FORMAT}`);
        this.db.exec('COMMIT');
      }
      const check = this.db.prepare('SELECT v FROM idb_meta WHERE k = ?').get('check') as { v: Uint8Array } | undefined;
      try {
        if (!check) throw new Error('no check value');
        unseal(this.rowKey, utf8('cha7-tui|check'), check.v);
      } catch {
        throw new WrongKeyError();
      }
      this.loadSchema();
    } catch (e) {
      this.db.close();
      throw e;
    }
  }

  // ----- the queue: one transaction (or open, or delete) at a time -----

  enqueue(job: () => Promise<void>): void {
    if (this.closed) throw err('InvalidStateError', 'The database is closed.');
    this.jobs.push(job);
    // After the caller's own code: its requests are placed by then.
    queueMicrotask(() => void this.pump());
  }

  private async pump(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (let job = this.jobs.shift(); job; job = this.jobs.shift()) {
        try {
          await job();
        } catch {
          // A job reports its own failure to whoever asked (runTx, open, deleteDatabase); the queue goes on.
        }
      }
    } finally {
      this.working = false;
      if (!this.jobs.length) for (const done of this.waiting.splice(0)) done();
    }
  }

  /** Resolves once nothing is queued or running: every write asked for so far is in the file. */
  idle(): Promise<void> {
    if (!this.working && !this.jobs.length) return Promise.resolve();
    return new Promise((r) => this.waiting.push(r));
  }

  async runTx(tx: Transaction): Promise<void> {
    const write = tx.mode !== 'readonly';
    tx.state = 'active';
    let failure: unknown = null;
    if (!tx.aborted && write) {
      try {
        this.db.exec('BEGIN IMMEDIATE');
      } catch (e) {
        failure = asIdbError(e);
        tx.aborted = true;
        // The connection is this store's alone: whatever transaction is in the way is a leftover of its own.
        this.rollback();
      }
    }
    if (!tx.aborted) {
      while (tx.queue.length && !tx.aborted) {
        const r = tx.queue.shift()!;
        const run = r.run!;
        try {
          // Awaited also when it is not a promise: what the app's code queued as a microtask gets its turn between two requests.
          r.result = await run();
          r.readyState = 'done';
        } catch (e) {
          failure = r.error = asIdbError(e);
          r.readyState = 'done';
          tx.aborted = true;
          this.call(r.onerror, r);
          break;
        }
        try {
          r.onsuccess?.({ target: r });
        } catch (e) {
          // A handler that throws ends the transaction: nothing of it is kept.
          failure = e;
          tx.aborted = true;
        }
      }
      if (write) {
        if (!tx.aborted) {
          try {
            this.db.exec('COMMIT');
          } catch (e) {
            failure = asIdbError(e);
            tx.aborted = true;
          }
        }
        if (tx.aborted) this.rollback();
      }
    }
    tx.state = 'done';
    tx.queue = [];
    if (tx.aborted) {
      tx.error = failure;
      this.call(tx.onabort, tx);
    } else {
      this.call(tx.oncomplete, tx);
      if (write && this.deleted) this.tidySoon();
    }
  }

  /**
   * Undoes the open SQLite transaction, if there is one. After some failures
   * (a full disk, no memory) SQLite has undone it by itself already, and says
   * so with an error: either way nothing of the transaction is kept.
   */
  private rollback(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      // undone already
    }
    // The orders kept in memory may name rows the rollback took away again.
    this.forgetOrder();
  }

  /** A handler's own failure is its caller's business, never this queue's. */
  private call(h: Handler, target: unknown, extra: { oldVersion?: number; newVersion?: number } = {}): void {
    if (!h) return;
    try {
      h({ target, ...extra });
    } catch (e) {
      queueMicrotask(() => {
        throw e;
      });
    }
  }

  // ----- open, upgrade, delete -----

  private loadSchema(): void {
    const row = this.db.prepare('SELECT v FROM idb_meta WHERE k = ?').get('schema') as { v: Uint8Array } | undefined;
    this.schema = row ? (JSON.parse(Buffer.from(row.v).toString('utf8')) as Schema) : null;
    this.stores.clear();
    for (const [name, s] of Object.entries(this.schema?.stores ?? {})) {
      const def: StoreDef = { name, path: s.path, table: `s_${name}`, indexes: new Map(), order: null };
      for (const [iname, path] of Object.entries(s.indexes)) def.indexes.set(iname, { name: iname, path, table: `i_${name}_${iname}` });
      this.stores.set(name, def);
    }
  }

  private saveSchema(): void {
    this.db.prepare('INSERT INTO idb_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('schema', Buffer.from(JSON.stringify(this.schema), 'utf8'));
  }

  private open(name: string, version?: number): Request<Database> {
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) throw new TypeError('Bad database version.');
    const req = new Request<Database>();
    // Closed (the client is stopping): whatever of the app's code still asks gets no answer, rather than an error to act on.
    if (this.closed) return req;
    this.enqueue(async () => {
      const fail = (e: unknown) => {
        req.error = e;
        req.readyState = 'done';
        this.call(req.onerror, req);
      };
      if (this.schema && this.schema.name !== name) return fail(err('NotSupportedError', 'One database per profile.'));
      const have = this.schema?.version ?? 0;
      const want = version ?? (have || 1);
      if (want < have) return fail(err('VersionError', 'The stored database is of a newer version of the app.'));
      if (want > have) {
        const tx = new Transaction(this, [], 'versionchange');
        // During the upgrade the transaction reaches every store, also the ones made in it.
        Object.defineProperty(tx, 'scope', { get: () => this.storeNames() });
        const d = new Database(this, name, want, tx);
        let failure: unknown = null;
        try {
          this.db.exec('BEGIN IMMEDIATE');
          this.schema ??= { name, version: 0, stores: {} };
          tx.state = 'active';
          req.result = d;
          req.transaction = tx;
          req.onupgradeneeded?.({ target: req, oldVersion: have, newVersion: want });
          // Requests placed during the upgrade (none in the app's code) would run here.
          if (tx.queue.length) throw err('NotSupportedError', 'Requests during an upgrade are not offered.');
          if (tx.aborted) throw err('AbortError', 'The upgrade was aborted.');
          this.schema.version = want;
          this.saveSchema();
          this.db.exec('COMMIT');
        } catch (e) {
          failure = e;
          this.rollback();
          this.statements.clear();
          this.loadSchema();
        }
        tx.state = 'done';
        d.upgradeDone();
        req.transaction = null;
        if (failure) {
          req.result = undefined as unknown as Database;
          return fail(failure);
        }
      } else req.result = new Database(this, name, want, null);
      req.readyState = 'done';
      this.call(req.onsuccess, req);
    });
    return req;
  }

  private deleteDatabase(name: string): Request<undefined> {
    const req = new Request<undefined>();
    if (this.closed) return req;
    this.enqueue(async () => {
      if (this.schema && this.schema.name === name) {
        try {
          // (Prepared statements would hold on to the tables that go.)
          this.statements.clear();
          this.db.exec('BEGIN IMMEDIATE');
          for (const s of this.stores.values()) {
            for (const i of s.indexes.values()) this.db.exec(`DROP TABLE IF EXISTS ${i.table}`);
            this.db.exec(`DROP TABLE IF EXISTS ${s.table}`);
          }
          this.db.prepare('DELETE FROM idb_meta WHERE k = ?').run('schema');
          this.db.exec('COMMIT');
        } catch (e) {
          // All of it stays, or none.
          this.rollback();
          this.statements.clear();
          this.loadSchema();
          req.error = e;
          req.readyState = 'done';
          this.call(req.onerror, req);
          return;
        }
        this.loadSchema();
        this.deleted = true;
        this.tidyNow();
      }
      req.readyState = 'done';
      this.call(req.onsuccess, req);
    });
    return req;
  }

  storeNames(): string[] {
    return [...this.stores.keys()];
  }

  storeOf(name: string): StoreDef {
    const s = this.stores.get(name);
    if (!s) throw err('NotFoundError', `No object store "${name}".`);
    return s;
  }

  addStore(name: string, path: KeyPath | null): StoreDef {
    if (!NAME_RE.test(name)) throw err('NotSupportedError', `Object store name "${name}" is not offered.`);
    if (this.stores.has(name)) throw err('ConstraintError', `Object store "${name}" exists.`);
    const def: StoreDef = { name, path, table: `s_${name}`, indexes: new Map(), order: null };
    this.db.exec(`CREATE TABLE ${def.table} (pk BLOB PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID`);
    this.stores.set(name, def);
    this.schema!.stores[name] = { path, indexes: {} };
    return def;
  }

  addIndex(store: StoreDef, name: string, path: KeyPath): IndexDef {
    if (!NAME_RE.test(name)) throw err('NotSupportedError', `Index name "${name}" is not offered.`);
    if (store.indexes.has(name)) throw err('ConstraintError', `Index "${name}" exists.`);
    const def: IndexDef = { name, path, table: `i_${store.name}_${name}` };
    this.db.exec(`CREATE TABLE ${def.table} (ik BLOB NOT NULL, pk BLOB NOT NULL, PRIMARY KEY (ik, pk)) WITHOUT ROWID`);
    this.db.exec(`CREATE INDEX ${def.table}_pk ON ${def.table} (pk)`);
    store.indexes.set(name, def);
    this.schema!.stores[store.name].indexes[name] = path;
    // Records that were there before the index.
    const add = this.sql(`INSERT OR IGNORE INTO ${def.table} (ik, pk) VALUES (?, ?)`);
    for (const row of this.sql(`SELECT pk, v FROM ${store.table}`).all() as { pk: Uint8Array; v: Uint8Array }[]) {
      const ik = keyAt(this.unsealRow(store, row.pk, row.v).v, path);
      if (validKey(ik)) add.run(this.encode(ik), row.pk);
    }
    return def;
  }

  // ----- records -----

  sql(text: string): StatementSync {
    let s = this.statements.get(text);
    if (!s) {
      s = this.db.prepare(text);
      this.statements.set(text, s);
    }
    return s;
  }

  private hash(text: string): Uint8Array {
    let h = this.hashes.get(text);
    if (!h) {
      // UTF-16, as the text is held: two different texts never hash the same input.
      h = createHmac('sha256', this.textKey).update(Buffer.from(text, 'utf16le')).digest().subarray(0, TEXT_BYTES);
      if (this.hashes.size >= 4096) this.hashes.clear();
      this.hashes.set(text, h);
    }
    return h;
  }

  /** A key as its key column holds it: numbers in their order, each text as its keyed hash. */
  encode(key: Key): Uint8Array {
    const out: number[] = [];
    const put = (k: Key) => {
      if (typeof k === 'number') {
        const b = Buffer.allocUnsafe(8);
        b.writeDoubleBE(k === 0 ? 0 : k);
        // Sign first, then size: the bytes order as the numbers do.
        if (b[0] & 0x80) for (let i = 0; i < 8; i++) b[i] ^= 0xff;
        else b[0] ^= 0x80;
        out.push(T_NUM, ...b);
      } else if (typeof k === 'string') out.push(T_TEXT, ...this.hash(k));
      else {
        out.push(T_LIST);
        for (const x of k) put(x);
        out.push(0);
      }
    };
    put(key);
    return Uint8Array.from(out);
  }

  /**
   * An index range is answered from the key column, so it must not depend on
   * the order of two different texts: where the two bounds first differ, they
   * differ by a number.
   */
  checkRange(r: KeyRange): void {
    const flat = (k: Key | undefined): (number | string)[] | null => (k === undefined ? null : (Array.isArray(k) ? k.flat(8) : [k]) as (number | string)[]);
    const lo = flat(r.lower);
    const hi = flat(r.upper);
    const bad = () => err('NotSupportedError', 'A range between two different texts is not offered on an index.');
    if (!lo || !hi) {
      // Open at one end: the other end must be a number (all texts are on one side of every number).
      const one = lo ?? hi;
      if (one && (one.length !== 1 || typeof one[0] !== 'number')) throw bad();
      return;
    }
    for (let i = 0; i < Math.max(lo.length, hi.length); i++) {
      if (lo[i] === hi[i]) continue;
      if (typeof lo[i] !== 'number' || typeof hi[i] !== 'number') throw bad();
      return;
    }
  }

  private ad(store: StoreDef, pk: Uint8Array): Uint8Array {
    const head = utf8(`cha7-tui|${store.name}|`);
    const out = new Uint8Array(head.length + pk.length);
    out.set(head);
    out.set(pk, head.length);
    return out;
  }

  /** A sealed record: the length of its serialized key (4 bytes), the key, the serialized value. */
  private unsealRow(store: StoreDef, pk: Uint8Array, v: Uint8Array): { k: Key; v: unknown } {
    const plain = unseal(this.rowKey, this.ad(store, pk), v);
    const n = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0);
    const k = deserialize(plain.subarray(4, 4 + n)) as Key;
    // The key inside must be the key it is stored under.
    if (!validKey(k) || !same(this.encode(k), pk)) throw new Error('A stored record is not where it belongs.');
    return { k, v: unpack(deserialize(plain.subarray(4 + n))) };
  }

  read(store: StoreDef, pk: Uint8Array): { k: Key; v: unknown } | undefined {
    const row = this.sql(`SELECT v FROM ${store.table} WHERE pk = ?`).get(pk) as { v: Uint8Array } | undefined;
    return row ? this.unsealRow(store, pk, row.v) : undefined;
  }

  /** `value`: the record, serialized (see `pack`). */
  write(store: StoreDef, key: Key, value: Uint8Array): void {
    const pk = this.encode(key);
    const k = serialize(key);
    const plain = new Uint8Array(4 + k.length + value.length);
    new DataView(plain.buffer).setUint32(0, k.length);
    plain.set(k, 4);
    plain.set(value, 4 + k.length);
    const sealed = seal(this.rowKey, this.ad(store, pk), plain);
    const had = !!this.sql(`SELECT 1 FROM ${store.table} WHERE pk = ?`).get(pk);
    if (!had) store.order = null;
    // What a record held before it was written over (an edit, a delete for everyone) must not outlive it in the log.
    else this.deleted = true;
    this.sql(`INSERT INTO ${store.table} (pk, v) VALUES (?, ?) ON CONFLICT(pk) DO UPDATE SET v = excluded.v`).run(pk, sealed);
    if (!store.indexes.size) return;
    const fixed = deserialize(value) as unknown;
    for (const i of store.indexes.values()) {
      this.sql(`DELETE FROM ${i.table} WHERE pk = ?`).run(pk);
      const ik = keyAt(fixed, i.path);
      if (validKey(ik)) this.sql(`INSERT INTO ${i.table} (ik, pk) VALUES (?, ?)`).run(this.encode(ik), pk);
    }
  }

  remove(store: StoreDef, pk: Uint8Array): void {
    const n = this.sql(`DELETE FROM ${store.table} WHERE pk = ?`).run(pk).changes;
    if (!n) return;
    for (const i of store.indexes.values()) this.sql(`DELETE FROM ${i.table} WHERE pk = ?`).run(pk);
    store.order = null;
    this.deleted = true;
  }

  clear(store: StoreDef): void {
    this.db.exec(`DELETE FROM ${store.table}`);
    for (const i of store.indexes.values()) this.db.exec(`DELETE FROM ${i.table}`);
    store.order = null;
    this.deleted = true;
  }

  count(store: StoreDef): number {
    return (this.sql(`SELECT COUNT(*) AS n FROM ${store.table}`).get() as { n: number }).n;
  }

  /** Every record, in the order of the real keys. */
  all(store: StoreDef): { k: Key; v: unknown }[] {
    const rows = (this.sql(`SELECT pk, v FROM ${store.table}`).all() as { pk: Uint8Array; v: Uint8Array }[]).map((r) => ({ pk: r.pk, ...this.unsealRow(store, r.pk, r.v) }));
    rows.sort((a, b) => cmpKeys(a.k, b.k));
    store.order ??= rows.map((r) => ({ key: r.k, pk: r.pk }));
    return rows;
  }

  /** Every record's real key with its key column, in the order of the real keys (worked out once, kept until the keys change). */
  ordered(store: StoreDef): { key: Key; pk: Uint8Array }[] {
    if (!store.order) this.all(store);
    return store.order!;
  }

  /** The key columns of the records whose real key is in `range`, in the order of the real keys. */
  inRange(store: StoreDef, range: KeyRange): Uint8Array[] {
    // One record.
    if (range.lower !== undefined && range.upper !== undefined && cmpKeys(range.lower, range.upper) === 0) return [this.encode(range.lower)];
    // Array keys that share all but their last item ("every message of this chat"): found by that shared part, then the few are opened.
    const { lower, upper } = range;
    if (Array.isArray(lower) && Array.isArray(upper) && lower.length === upper.length && lower.length > 1 && cmpKeys(lower.slice(0, -1), upper.slice(0, -1)) === 0) {
      const head = this.encode(lower.slice(0, -1)).subarray(0, -1); // without the end mark of the array
      const end = Uint8Array.from([...head, 0xff]);
      const rows = this.sql(`SELECT pk, v FROM ${store.table} WHERE pk >= ? AND pk < ?`).all(head, end) as { pk: Uint8Array; v: Uint8Array }[];
      return rows
        .map((r) => ({ pk: r.pk, k: this.unsealRow(store, r.pk, r.v).k }))
        .filter((r) => range.includes(r.k))
        .sort((a, b) => cmpKeys(a.k, b.k))
        .map((r) => r.pk);
    }
    return this.ordered(store).filter((r) => range.includes(r.key)).map((r) => r.pk);
  }

  /** These records' key columns, ordered by their real keys. */
  byRealKey(store: StoreDef, pks: Uint8Array[], back: boolean): Uint8Array[] {
    const rows = pks.map((pk) => ({ pk, k: this.read(store, pk)?.k })).filter((r): r is { pk: Uint8Array; k: Key } => r.k !== undefined);
    rows.sort((a, b) => (back ? cmpKeys(b.k, a.k) : cmpKeys(a.k, b.k)));
    return rows.map((r) => r.pk);
  }

  private forgetOrder(): void {
    for (const s of this.stores.values()) s.order = null;
  }

  // ----- the file -----

  /** Empties the write-ahead log into the file, so what was deleted is in neither. */
  private tidyNow(): void {
    if (this.closed) return;
    if (this.tidy) clearTimeout(this.tidy);
    this.tidy = null;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.deleted = false;
    } catch {
      // busy: the next time
    }
  }

  private tidySoon(): void {
    if (this.tidy || this.closed) return;
    this.tidy = setTimeout(() => {
      this.tidy = null;
      if (this.working || this.jobs.length) return this.tidySoon();
      this.tidyNow();
    }, 5_000);
    this.tidy.unref();
  }

  /** Waits for what is queued, empties the log, closes the file. Nothing can be asked of it afterwards. */
  async close(): Promise<void> {
    if (this.closed) return;
    await this.idle();
    if (this.tidy) clearTimeout(this.tidy);
    this.tidy = null;
    this.tidyNow();
    this.closed = true;
    this.statements.clear();
    this.db.close();
  }
}
