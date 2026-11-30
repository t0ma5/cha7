// InboxDO: one per member, keyed by the member's Ed25519 public key.
// Stores signed envelopes until the owner acknowledges them, then deletes
// them. Undelivered envelopes are deleted after RETENTION_MS.
//
// An inbox does nothing until the registry activates it (invite redeemed).
// Senders must present a membership certificate. The owner's accept/block
// list (mirrored from the client) decides what happens to a message:
// accepted -> delivered; blocked -> dropped; stranger -> delivered as a
// request, at most `strangerMessages` (server setting) until the owner accepts them.
//
// The inbox also holds the owner's signed rotating keys (forward secrecy,
// shared/src/rkey.ts): the owner's app publishes a few weeks of them over its
// socket, and a member who wants to write gets the current one (GET .../key).
// The inbox can't make or change one (each is signed by the owner's key); it
// only refuses envelopes sealed to a key that is too old to be used.
//
// Group chats are invisible here: a group message is one ordinary envelope per
// member. Two things exist for them. A sender may be listed as `group` (a
// member of a group the owner is in, not a contact): treated like `accepted`.
// And the owner may upload a file to this inbox with a list of readers (group
// media, uploaded once): each reader downloads it with a GET signed by their
// own key, and it is deleted a little after every reader was given every
// chunk and the owner's devices have it (or with the retention).
//
// Rows this inbox reads for someone else's request (a send, an upload, a
// download by a reader, a key lookup) are counted for that sender: each has a
// daily budget, a share of the inbox's own daily limit. Past it the sender
// gets 429 until 00:00 UTC, before anything is read; the owner and everyone
// else go on. Senders on the owner's block list are turned away the same way,
// from a list kept outside the tables.

import { DurableObject } from 'cloudflare:workers';
import {
  DAY_MS,
  MB,
  CHUNK_BYTES,
  parseConfig,
  type ServerConfig,
  AUTH_SKEW_MS,
  BLOB_RATE_PER_MINUTE,
  DEVICE_RE,
  unlinkSigningBytes,
  PUSH_HEADER,
  PUSH_MIN_GAP_MS,
  PUSH_RING,
  RINGS_PER_MINUTE,
  budgetCharge,
  budgetStep,
  senderBudget,
  H_FROM,
  H_NONCE,
  H_READERS,
  H_SIG,
  H_TS,
  SHARE_GRACE_MS,
  blobSharePutSigningBytes,
  chunkMaskAdd,
  chunkMaskAll,
  parseReaders,
  readersDone,
  MAX_BLOB_BYTES_PER_SENDER,
  MAX_BLOB_BYTES_TOTAL,
  MAX_CHUNKS,
  MAX_CHUNK_BODY,
  blobGetSigningBytes,
  blobPutSigningBytes,
  toB64url,
  MAX_BATCH,
  MAX_BATCH_BODY_BYTES,
  MAX_FUTURE_MS,
  MAX_STORED_PER_SENDER,
  MAX_STORED_TOTAL,
  MAX_STRANGERS,
  MEMBER_HEADER,
  NONCE16_RE,
  PUBKEY_RE,
  RETENTION_MS,
  SIG_RE,
  authSigningBytes,
  envelopeSigningBytes,
  parseClientFrame,
  parseEnvelope,
  parseInboxPath,
  MAX_RKEYS,
  RKEY_AHEAD,
  RKEY_GRACE_MS,
  ROTATE_MS,
  currentRkey,
  envKeyOk,
  epochOf,
  rkeyGetSigningBytes,
  rkeySigningBytes,
  LOCK_MAX_TRIES,
  LOCK_OPENS_PER_MINUTE,
  MAX_LOCKS,
  MAX_LOCK_BODY,
  lockAckStep,
  lockOpenStep,
  lockSigningBytes,
  parseLockRequest,
  randomBytes,
  sameB64,
  type LockOpenResponse,
  type LockRequest,
  type LockRow,
  type LockSetResponse,
  type ContactState,
  type Envelope,
  type Rkey,
  type RkeyState,
  type ServerFrame,
} from '@cha7/shared';
import { SAFE_HEADERS, json, noContent, readBodyCapped, readBytesCapped, sha256b64, text, verifyCert, verifyEd25519 } from './util.ts';
import { pushEndpointOk, sendPush } from './push.ts';
import { meteredSql, type Metered } from './meter.ts';


interface Attachment {
  inbox: string;
  since: number;
  device: string;
  /** The last delivery to this socket was a full batch: send more after its ack. */
  more?: boolean;
  /** Highest message seq sent to this socket: the next batch starts after it. */
  cur?: number;
  /** The app is hidden (frozen on phones): count this device as offline. */
  away?: boolean;
}

/** Bump when ensureSchema changes; checked with one KV read on every wake. */
const SCHEMA_VERSION = 14;
/** Small tables that are rewritten without a rowid (v8). Same columns as in ensureSchema. */
const SMALL_TABLES: [string, string][] = [
  ['meta', 'k TEXT PRIMARY KEY, v TEXT NOT NULL'],
  ['contacts', 'pub TEXT PRIMARY KEY, state TEXT NOT NULL'],
  ['strangers', 'sender TEXT PRIMARY KEY, n INTEGER NOT NULL'],
  ['devices', 'id TEXT PRIMARY KEY, added INTEGER NOT NULL, seen INTEGER NOT NULL'],
  ['push', 'device TEXT PRIMARY KEY, endpoint TEXT NOT NULL, last INTEGER NOT NULL'],
  ['blob_done', 'id TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (id, device)'],
];
/**
 * Below this many stored messages the count is taken with a capped COUNT (at
 * most HEAVY rows read, once per wake) and kept in memory. At or above it the
 * exact total (and per-sender counts, when needed) live in KV, so a wake costs
 * one read instead of a COUNT over every row, at one extra write per change.
 */
const HEAVY = 100;
/** File bytes a stranger (not accepted yet) may have waiting in this inbox: one photo. */

/**
 * Hold-and-forward: when every device of the inbox is connected, a message is
 * pushed live and the sender's request waits this long for all acks. Acked in
 * time = nothing is ever written to SQLite. Otherwise it is stored as before,
 * and only then does the sender get its 202, so nothing can be lost.
 */
const LIVE_ACK_WAIT_MS = 1500;
/** A test push waits this long, so the person can leave the app (one in front shows none). */
const PUSH_TEST_DELAY_MS = 5_000;
/**
 * "This inbox can't take more from you right now" (507 Insufficient Storage):
 * too many messages waiting that none of the owner's devices has received.
 * Retryable, and told apart from 429 so the sender's app can say why.
 */
const INBOX_FULL = 507;
/** How long a forgotten device stays turned away (given the signed proof, it wipes itself on its next connect). */
const GONE_KEEP_DAYS = 365;

const MAX_WS_FRAME_CHARS = 64 * 1024;
const MAX_DELIVERY_BATCH = 200;
/** Keep each delivery frame well under the WebSocket message limit. */
const MAX_DELIVERY_BYTES = 512 * 1024;
/**
 * How long an inbox trusts the registry's "is a member" answer. Kept in the
 * inbox's own storage, so a sleeping inbox doesn't ask again on every wake;
 * the registry tells every inbox at once when a member is removed.
 */
const MEMBER_CACHE_MS = 24 * 60 * 60 * 1000;
/** Rows a duplicate lookup may read (a few per retry, never the backlog). */
const DUP_SCAN_ROWS = 50;
/** Device "last seen" is rewritten at most this often. */
const DEVICE_SEEN_GRANULARITY_MS = 60 * 60 * 1000;
/** Rotating-key lookups one member may make per minute at one inbox (the app needs one per contact and week at most). */
const KEY_LOOKUPS_PER_MINUTE = 20;
/** `rkeys` frames an owner may send per minute (the app sends about one a week). */
const KEY_PUBLISHES_PER_MINUTE = 12;

/** Signed lock changes (set, panic PIN, remove) an owner may make per minute. */
const LOCK_CHANGES_PER_MINUTE = 12;

/**
 * KV "gate": who is turned away before a row is read. `blk`: the owner's
 * block list (a copy of the `blocked` rows of `contacts`). `over`: senders
 * past their read budget on UTC day `day`.
 */
interface Gate {
  blk: string[];
  day: number;
  over: string[];
}
const utcDay = (now = Date.now()) => Math.floor(now / 86_400_000);
/** A number in [0, 1), for the budget's sampled count (not a secret, but nobody should be able to predict it). */
const rand01 = () => crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
const OVER_BUDGET = 'You reached the daily limit for this inbox. It takes your messages again after 00:00 UTC.';

/** An answer to an unlock try: always 200 and never cached. */
const lockAnswer = (r: LockOpenResponse) =>
  new Response(JSON.stringify(r), { status: 200, headers: { ...SAFE_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/** A `push` frame from an app that doesn't send the subscription's keys yet (it does after a reload)? */
function stalePush(message: string): boolean {
  try {
    const o = JSON.parse(message) as { t?: unknown; endpoint?: unknown } | null;
    return o?.t === 'push' && typeof o.endpoint === 'string';
  } catch {
    return false;
  }
}

/** The id of a `self` frame whose envelope isn't one this server reads (an older format), or null. */
function staleSelfId(message: string): string | null {
  try {
    const o = JSON.parse(message) as { t?: unknown; env?: { id?: unknown } } | null;
    const id = o?.t === 'self' ? o.env?.id : null;
    return typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export class InboxDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private meter: Metered['flush'];
  /** Runs a synchronous piece of work with its rows counted for a sender (null: for nobody). */
  private as: Metered['as'];
  /** KV "gate", loaded once per wake. */
  private gateCache: { blk: Set<string>; day: number; over: Set<string> } | undefined;
  /** Server settings from the registry (admin-editable); defaults until known. */
  private cfgCache: ServerConfig | undefined;
  /** Rows read today (UTC), for the daily cap. Saved to KV every 10,000. */
  private reads: { day: number; n: number; saved: number } | undefined;
  /** Tables exist only after activation, so random ids leave no stored DO behind. */
  private hasSchema: boolean;

  // In-memory caches (rebuilt lazily after a wake; they save SQL rows read,
  // which the Free plan limits to 5 million per day).
  private ownerCache: string | null | undefined;
  private devIds: Set<string> | undefined;
  /** The owner's published rotating keys (KV "rk"), oldest first. */
  private rkCache: Rkey[] | undefined;
  /** Exact stored count once known this wake (persisted in KV when >= HEAVY). */
  private total: number | undefined;
  /** Last seq handed out (seqs are time-based, so they keep rising across wakes). */
  private lastSeq = 0;
  /** seq of messages stored during this wake, by "<sender> <id>" (late acks, duplicates). */
  private seqOf = new Map<string, number>();
  /** When this instance woke: anything stored before is not in `seqOf`. */
  private readonly wokeAt = Date.now();
  private blobBytes: number | undefined;
  private alarmSet = false;
  /** Live deliveries waiting for acks, by "<sender> <id>". */
  private inflight = new Map<string, { need: Set<string>; got: Set<string>; done: () => void }>();
  /** Live deliveries still being decided (held, then maybe stored), by "<sender> <id>". */
  private accepting = new Map<string, Promise<number>>();
  private members = new Map<string, { ok: boolean; exp: number }>();
  private rates = new Map<string, { win: number; n: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const m = meteredSql(ctx.storage.sql, env);
    this.sql = m.sql;
    this.meter = m.flush;
    this.as = m.as;
    queueMicrotask(() => this.meter('inbox:wake'));
    const v = ctx.storage.kv.get<number>('schema') ?? 0;
    if (v >= SCHEMA_VERSION) {
      this.hasSchema = true;
    } else {
      // First wake after an upgrade (or never activated): look once.
      this.hasSchema =
        this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
      if (this.hasSchema) this.ensureSchema(v);
    }
    // Keepalive pings are answered without waking the DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private ensureSchema(from = 0): void {
    this.hasSchema = true;
    // v10: the persisted counts could drift upward (acks right after a wake
    // weren't subtracted) and now mean "not received by any device": forget
    // them, they are rebuilt on demand.
    if (from < 10) {
      this.ctx.storage.kv.delete('n');
      for (const [k] of this.ctx.storage.kv.list({ prefix: 'c:' })) this.ctx.storage.kv.delete(k);
    }
    // v8: the small tables without a hidden rowid (one write per change, not two). Data copied.
    for (const [name, cols] of SMALL_TABLES) {
      const def = this.sql
        .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", name)
        .toArray()[0]?.sql;
      if (!def || /WITHOUT ROWID/i.test(def)) continue;
      this.sql.exec(`CREATE TABLE ${name}_v8 (${cols}) WITHOUT ROWID`);
      this.sql.exec(`INSERT OR IGNORE INTO ${name}_v8 SELECT * FROM ${name}`);
      this.sql.exec(`DROP TABLE ${name}`);
      this.sql.exec(`ALTER TABLE ${name}_v8 RENAME TO ${name}`);
    }
    // v7: auth nonces without rowid/index (rows only live a few minutes: just recreate).
    const nonceSql = this.sql
      .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auth_nonces'")
      .toArray()[0]?.sql;
    if (nonceSql && !/WITHOUT ROWID/i.test(nonceSql)) {
      this.sql.exec('DROP INDEX IF EXISTS auth_nonces_exp');
      this.sql.exec('DROP TABLE auth_nonces');
    }
    // v6: messages keyed by a time-based seq (cursor delivery, range retention). Old rows are test data.
    const msgCols = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('msgs')").toArray();
    if (msgCols.length && !msgCols.some((c) => c.name === 'seq')) {
      this.sql.exec('DROP TABLE msgs');
      this.sql.exec('DROP TABLE IF EXISTS acks');
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
      -- seq = arrival time in microseconds (+1 on ties): insert order, and expiry by range.
      CREATE TABLE IF NOT EXISTS msgs (
        seq INTEGER PRIMARY KEY, sender TEXT NOT NULL, id TEXT NOT NULL, env TEXT NOT NULL
      ) WITHOUT ROWID;
      -- The owner's accept/block list, mirrored from the client.
      CREATE TABLE IF NOT EXISTS contacts (pub TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
      -- Messages accepted from each stranger so far (reset on accept/remove).
      CREATE TABLE IF NOT EXISTS strangers (sender TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
      -- Encrypted media chunks, deleted after the owner has the whole file.
      CREATE TABLE IF NOT EXISTS blobs (
        id TEXT NOT NULL, idx INTEGER NOT NULL, sender TEXT NOT NULL, total INTEGER NOT NULL,
        size INTEGER NOT NULL, created INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (id, idx)
      );
      CREATE INDEX IF NOT EXISTS blobs_created ON blobs (created);
      -- Devices of the owner (same key). Messages stay until every device acked.
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, added INTEGER NOT NULL, seen INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS acks (seq INTEGER NOT NULL, device TEXT NOT NULL, PRIMARY KEY (seq, device)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS blob_done (id TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (id, device)) WITHOUT ROWID;
      -- v11: readers of a file the owner uploaded here for a group (shared upload), and
      -- which of its chunks each was given (bits). No rows: a file only the owner reads.
      CREATE TABLE IF NOT EXISTS blob_share (id TEXT NOT NULL, reader TEXT NOT NULL, got INTEGER NOT NULL, PRIMARY KEY (id, reader)) WITHOUT ROWID;
      -- One Web Push subscription per device. v14: p256dh, auth: its public key and auth secret
      -- (base64url), for the one push with a payload, a call ringing (NULL: a row from before).
      CREATE TABLE IF NOT EXISTS push (
        device TEXT PRIMARY KEY, endpoint TEXT NOT NULL, last INTEGER NOT NULL, p256dh TEXT, auth TEXT
      ) WITHOUT ROWID;
      -- v9: devices forgotten by another device of the owner. They are turned away
      -- on connect (close 4003). Kept GONE_KEEP_DAYS.
      -- v13: ts, sig: the statement signed by the owner's key that the device was
      -- forgotten (shared/src/devices.ts); the app wipes itself only for that. NULL: forgotten
      -- by the panic PIN (that device wiped itself already; nobody signed anything).
      CREATE TABLE IF NOT EXISTS gone (id TEXT PRIMARY KEY, at INTEGER NOT NULL, ts INTEGER, sig TEXT) WITHOUT ROWID;
      -- Single-use auth nonces, so a captured WS URL cannot be replayed.
      -- No rowid and no index: one write per connect; the few live rows are scanned to expire.
      CREATE TABLE IF NOT EXISTS auth_nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL) WITHOUT ROWID;
      -- v12: app lock (shared/src/lock.ts), one row per locked device. s: this inbox's half of
      -- the key that opens the device's data (NULL: deleted after too many wrong PINs).
      -- proof / panic: SHA-256 of the PIN proof and of the panic PIN's. tries: wrong PINs in a row.
      -- v14: tok, next: SHA-256 of the unlock token the device has confirmed, and of the one handed
      -- out with the last right PIN (see lockOpenStep). tok NULL: a row from before, no token yet.
      CREATE TABLE IF NOT EXISTS locks (
        id TEXT PRIMARY KEY, device TEXT NOT NULL, s TEXT, proof TEXT NOT NULL, panic TEXT,
        tries INTEGER NOT NULL, at INTEGER NOT NULL, tok TEXT, next TEXT
      ) WITHOUT ROWID;
    `);
    // v14: the token columns of `locks`, the key columns of `push`, and the block list outside the tables.
    if (from < 14) {
      const cols = (table: string) => this.sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((c) => c.name);
      if (!cols('locks').includes('tok')) {
        this.sql.exec('ALTER TABLE locks ADD COLUMN tok TEXT');
        this.sql.exec('ALTER TABLE locks ADD COLUMN next TEXT');
      }
      if (!cols('push').includes('p256dh')) {
        this.sql.exec('ALTER TABLE push ADD COLUMN p256dh TEXT');
        this.sql.exec('ALTER TABLE push ADD COLUMN auth TEXT');
      }
      const blk = this.sql.exec<{ pub: string }>("SELECT pub FROM contacts WHERE state = 'blocked'").toArray().map((r) => r.pub);
      if (blk.length) this.ctx.storage.kv.put('gate', { blk, day: 0, over: [] } satisfies Gate);
    }
    // v13: the proof columns of `gone`. Rows from before have none (those devices are turned away, not wiped).
    if (from < 13 && !this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('gone')").toArray().some((c) => c.name === 'sig')) {
      this.sql.exec('ALTER TABLE gone ADD COLUMN ts INTEGER');
      this.sql.exec('ALTER TABLE gone ADD COLUMN sig TEXT');
    }
    this.ctx.storage.kv.put('schema', SCHEMA_VERSION);
  }

  /** Forget cached counts after bulk deletes. */
  private invalidate(): void {
    this.devIds = undefined;
    this.total = undefined;
    // Bulk deletes: drop the heavy-regime counts too; they are rebuilt on demand.
    if (this.ctx.storage.kv.get<number>('n') !== undefined) this.dropHeavy();
    this.blobBytes = undefined;
  }

  /** RPC from the registry when a member is removed or deletes themselves. */
  async wipe(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4001, 'account removed');
      } catch {
        // already closing
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll(); // drops the tables (and the schema key): the inbox is inert again
    this.hasSchema = false;
    this.ownerCache = undefined;
    this.rkCache = undefined;
    this.gateCache = undefined;
    this.alarmSet = false;
    this.invalidate();
  }

  /**
   * Is `pub` a current member? Memory first, then this inbox's storage (it
   * survives sleep), then the registry. One registry call per sender and day
   * at most; removals reach us right away through `forgetMember`.
   */
  private async memberOk(pub: string): Promise<boolean> {
    const now = Date.now();
    const hit = this.members.get(pub);
    if (hit && hit.exp > now) return hit.ok;
    if (this.members.size > 1000) this.members.clear();
    const saved = this.hasSchema ? this.ctx.storage.kv.get<{ ok: boolean; exp: number }>(`mem:${pub}`) : undefined;
    if (saved && saved.exp > now && saved.exp <= now + MEMBER_CACHE_MS) {
      this.members.set(pub, saved);
      return saved.ok;
    }
    const reg = this.env.REGISTRY.get(this.env.REGISTRY.idFromName('registry'));
    const { ok, cfg } = await reg.memberCheck(pub);
    this.setCfg(cfg);
    const entry = { ok, exp: now + MEMBER_CACHE_MS };
    this.members.set(pub, entry);
    if (this.hasSchema) this.ctx.storage.kv.put(`mem:${pub}`, entry);
    return ok;
  }

  /** RPC from the registry: `pub` was removed (or deleted their account). */
  async forgetMember(pub: string): Promise<void> {
    this.members.set(pub, { ok: false, exp: Date.now() + MEMBER_CACHE_MS });
    if (this.hasSchema) this.ctx.storage.kv.delete(`mem:${pub}`);
  }

  /** RPC from the registry: the admin changed the server settings. */
  async configChanged(cfg: ServerConfig): Promise<void> {
    if (this.hasSchema) this.setCfg(cfg);
  }

  /** Counts one event under `key`; false if over `limit` per minute. */
  private rateOk(key: string, limit = this.cfg().sendsPerMinute): boolean {
    // Counted in memory per one-minute window. An inbox that slept (about 10 s
    // idle) would forget the count, so the count is also saved at a few
    // checkpoints (half, three quarters, full): at most 3 writes per busy
    // sender and minute, and a slow burst can't get much past the limit.
    const win = Math.floor(Date.now() / 60_000);
    let r = this.rates.get(key);
    if (!r || r.win !== win) {
      const saved = this.ctx.storage.kv.get<{ win: number; n: number }>(`rate:${key}`);
      r = saved && saved.win === win ? { win, n: saved.n } : { win, n: 0 };
      if (this.rates.size > 1000) this.rates.clear();
      this.rates.set(key, r);
    }
    if (r.n >= limit) return false;
    r.n++;
    if (r.n === Math.ceil(limit / 2) || r.n === Math.ceil((limit * 3) / 4) || r.n === limit) {
      this.ctx.storage.kv.put(`rate:${key}`, { win, n: r.n });
    }
    return true;
  }

  private contactState(pub: string): string | undefined {
    return this.sql.exec<{ state: string }>('SELECT state FROM contacts WHERE pub = ?', pub).toArray()[0]?.state;
  }

  private async ensureAlarm(at: number): Promise<void> {
    if (this.alarmSet) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(at);
    this.alarmSet = true;
  }

  /** Makes sure the alarm runs by `at` (an alarm already set for later is moved up). */
  private async alarmBy(at: number): Promise<void> {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
    this.alarmSet = true;
  }

  // ---------- Media chunks ----------

  /**
   * PUT: a member uploads one encrypted chunk for this inbox's owner. With a
   * readers header (only the owner, to their own inbox): a shared upload, the
   * file of a group message, which those readers may download from here.
   */
  private async handleBlobPut(req: Request, url: URL, inbox: string, id: string, idx: number): Promise<Response> {
    const from = req.headers.get(H_FROM) ?? '';
    const tsRaw = req.headers.get(H_TS) ?? '';
    const sig = req.headers.get(H_SIG) ?? '';
    const totalRaw = url.searchParams.get('n') ?? '';
    if (!PUBKEY_RE.test(from) || !/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig) || !/^\d{1,2}$/.test(totalRaw)) return text(400);
    const ts = Number(tsRaw);
    const total = Number(totalRaw);
    // The admin's file-size limit (at most the protocol's 25 MB = MAX_CHUNKS chunks).
    const maxChunks = Math.min(MAX_CHUNKS, Math.ceil((this.cfg().maxFileMB * MB) / CHUNK_BYTES));
    if (total < 1 || total > maxChunks || idx >= total) return text(total > maxChunks ? 413 : 400);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return text(401);
    const body = await readBytesCapped(req, MAX_CHUNK_BODY);
    if (body === null) return text(413);
    if (body.length < 17) return text(400);
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
    // Readers: at most MAX_BLOB_READERS different keys, and only on the owner's own upload.
    const readers = parseReaders(req.headers.get(H_READERS), inbox);
    if (readers === null || (readers && from !== inbox)) return text(400);
    const signed = readers ? blobSharePutSigningBytes(inbox, id, idx, total, ts, hash, readers) : blobPutSigningBytes(inbox, id, idx, total, ts, hash);
    if (!(await verifyEd25519(from, sig, signed))) return text(401);
    if (!(await verifyCert(this.env, from, req.headers.get(MEMBER_HEADER)))) return text(403);
    // Blocked by the owner, or past today's read budget: turned away before a row is read.
    // Blocked gets the same answer as a stored chunk: blocked senders learn nothing.
    const gate = this.gateFor(from, inbox);
    if (gate === 'blocked') return text(202);
    if (gate === 'over') return text(429, OVER_BUDGET);
    const who = from === inbox ? null : from;
    if (this.as(who, () => this.owner()) !== inbox) return text(202); // inactive inbox: write nothing
    // Removed or deleted: dropped with the usual answer, so an ex-member can't
    // tell active accounts from inactive ones (audit L7).
    if (!(await this.memberOk(from))) return text(202);
    if (!this.rateOk(`blob:${from}`, BLOB_RATE_PER_MINUTE)) return text(429);
    let stored = false;
    // One synchronous piece: its rows are counted for the sender.
    const status = this.as(who, () => {
      // Same answer as a stored chunk: blocked senders learn nothing.
      const state = from === inbox ? 'accepted' : this.contactState(from);
      if (state === 'blocked') return 202;
      // Strangers (message requests) get a small file budget, enough for a photo,
      // so nobody can fill this inbox's file quota with files nobody asked for.
      // A member of one of the owner's groups is no stranger. The owner's own
      // uploads (copies for their devices, group media) may use the whole inbox.
      const senderCap =
        from === inbox ? MAX_BLOB_BYTES_TOTAL : state === 'accepted' || state === 'group' ? MAX_BLOB_BYTES_PER_SENDER : this.cfg().strangerFileMB * MB;
      if (senderCap === 0) return 202; // strangers may send no files at all
      const existing = this.sql
        .exec<{ sender: string; total: number }>('SELECT sender, total FROM blobs WHERE id = ? LIMIT 1', id)
        .toArray()[0];
      if (existing && (existing.sender !== from || existing.total !== total)) return 202; // not yours: ignore
      this.blobBytes ??= this.sql.exec<{ n: number | null }>('SELECT SUM(size) AS n FROM blobs').one().n ?? 0;
      if (this.blobBytes + body.length > MAX_BLOB_BYTES_TOTAL) return 429;
      // A sender can't exceed their share while the whole inbox is below it.
      if (this.blobBytes + body.length > senderCap) {
        const mine = this.sql.exec<{ n: number | null }>('SELECT SUM(size) AS n FROM blobs WHERE sender = ?', from).one().n ?? 0;
        if (mine + body.length > senderCap) return 429;
      }
      // Chunks are deterministic: a re-upload (retry) is the same bytes, keep the first.
      const put = this.sql.exec(
        'INSERT INTO blobs (id, idx, sender, total, size, created, data) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id, idx) DO NOTHING',
        id, idx, from, total, body.length, now, body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
      );
      if (put.rowsWritten) this.blobBytes += body.length;
      // The readers are taken from the first chunk stored (every chunk carries the same signed list).
      if (readers && !existing) {
        for (const r of readers) this.sql.exec('INSERT OR IGNORE INTO blob_share (id, reader, got) VALUES (?, ?, 0)', id, r);
      }
      stored = true;
      return 202;
    });
    if (stored) await this.ensureAlarm(now + this.retention());
    return text(status);
  }

  /**
   * GET: the owner downloads one chunk. With a From header that isn't the
   * owner: a reader of a shared file (group media) does, signed with their
   * own key the same way.
   */
  private async handleBlobGet(req: Request, inbox: string, id: string, idx: number): Promise<Response> {
    const tsRaw = req.headers.get(H_TS) ?? '';
    const nonce = req.headers.get(H_NONCE) ?? '';
    const sig = req.headers.get(H_SIG) ?? '';
    if (!/^\d{1,16}$/.test(tsRaw) || !NONCE16_RE.test(nonce) || !SIG_RE.test(sig)) return text(401);
    const ts = Number(tsRaw);
    if (Math.abs(Date.now() - ts) > AUTH_SKEW_MS) return text(401);
    const from = req.headers.get(H_FROM);
    if (from !== null && from !== inbox) return this.readerGet(req, inbox, from, id, idx, ts, nonce, sig);
    if (!(await verifyEd25519(inbox, sig, blobGetSigningBytes(inbox, id, idx, ts, nonce)))) return text(401);
    if (this.owner() !== inbox) return text(401);
    const row = this.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM blobs WHERE id = ? AND idx = ?', id, idx).toArray()[0];
    if (!row) return text(404);
    return new Response(row.data, {
      status: 200,
      headers: { ...SAFE_HEADERS, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
    });
  }

  /**
   * A reader downloads one chunk of a file the owner shared with them. 404
   * for everything that isn't theirs to read (no such file, not a reader, no
   * longer a member): nobody learns from the answer what this inbox holds.
   * Costs a few rows read and, the first time a chunk is given, one written.
   */
  private async readerGet(
    req: Request, inbox: string, from: string, id: string, idx: number, ts: number, nonce: string, sig: string,
  ): Promise<Response> {
    if (!PUBKEY_RE.test(from)) return text(400);
    if (!(await verifyEd25519(from, sig, blobGetSigningBytes(inbox, id, idx, ts, nonce)))) return text(401);
    if (!(await verifyCert(this.env, from, req.headers.get(MEMBER_HEADER)))) return text(403);
    // Past today's read budget: turned away before a row is read.
    if (this.gateFor(from, inbox) === 'over') return text(429, OVER_BUDGET);
    // The reader list first (one row): only a real reader can make this inbox ask the registry about them.
    const share = this.as(from, () =>
      this.owner() !== inbox ? undefined : this.sql.exec<{ got: number }>('SELECT got FROM blob_share WHERE id = ? AND reader = ?', id, from).toArray()[0],
    );
    if (!share) return text(404);
    if (!(await this.memberOk(from))) return text(404);
    if (!this.rateOk(`bget:${from}`, BLOB_RATE_PER_MINUTE)) return text(429);
    // Synchronous pieces, so the rows are counted for the reader (shareSettle reads before its first await).
    let settling: Promise<void> | undefined;
    const row = this.as(from, () => {
      const r = this.sql
        .exec<{ data: ArrayBuffer; total: number }>('SELECT data, total FROM blobs WHERE id = ? AND idx = ?', id, idx)
        .toArray()[0];
      if (!r) return undefined;
      const got = chunkMaskAdd(share.got, idx);
      if (got !== share.got) {
        this.sql.exec('UPDATE blob_share SET got = ? WHERE id = ? AND reader = ?', got, id, from);
        // This reader now has every chunk: maybe the last one the file waited for.
        if (got === chunkMaskAll(r.total)) settling = this.shareSettle(id, r.total);
      }
      return r;
    });
    if (!row) return text(404);
    await settling;
    return new Response(row.data, {
      status: 200,
      headers: { ...SAFE_HEADERS, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
    });
  }

  /** Shared files that everyone has, by id: when to delete them (KV "bdrop"). */
  private drops(): Record<string, number> {
    return this.ctx.storage.kv.get<Record<string, number>>('bdrop') ?? {};
  }

  /**
   * A shared file is let go once every reader was given every chunk and the
   * owner's devices have it: not at once, but SHARE_GRACE_MS later (the alarm
   * deletes it), so an answer lost on the way can still be asked for again.
   */
  private async shareSettle(id: string, total?: number): Promise<void> {
    total ??= this.sql.exec<{ total: number }>('SELECT total FROM blobs WHERE id = ? LIMIT 1', id).toArray()[0]?.total;
    if (total === undefined) return;
    const masks = this.sql.exec<{ got: number }>('SELECT got FROM blob_share WHERE id = ?', id).toArray().map((r) => r.got);
    if (!masks.length || !readersDone(masks, total)) return;
    const have = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM blob_done b JOIN devices d ON d.id = b.device WHERE b.id = ?', id).one().n;
    if (have < Math.max(1, this.deviceCount())) return;
    const drops = this.drops();
    if (drops[id]) return;
    const at = Date.now() + SHARE_GRACE_MS;
    drops[id] = at;
    this.ctx.storage.kv.put('bdrop', drops);
    await this.alarmBy(at);
  }

  /** RPC from the registry when an invite (or the bootstrap) is redeemed. */
  async activate(pub: string): Promise<void> {
    if (!PUBKEY_RE.test(pub)) throw new Error('bad pub');
    const current = this.owner();
    if (current && current !== pub) throw new Error('inbox owned by another key');
    this.ensureSchema();
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('owner', ?)", pub);
    this.ownerCache = pub;
  }

  /** The member this inbox belongs to, or null if never activated. */
  private owner(): string | null {
    if (!this.hasSchema) return null;
    if (this.ownerCache === undefined)
      this.ownerCache = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'owner'").toArray()[0]?.v ?? null;
    return this.ownerCache;
  }

  async fetch(req: Request): Promise<Response> {
    // Daily read cap: a runaway inbox stops itself, never the whole app.
    if (this.overReadCap()) return text(503, 'This inbox reached its daily limit. It works again after 00:00 UTC.');
    try {
      return await this.route(req);
    } finally {
      this.settle(`inbox:${new URL(req.url).pathname.split('/')[3] ?? '?'}`);
    }
  }

  /** After an event: the rows read since the last time go on the day's total, and on each sender's count. */
  private settle(label: string): void {
    const m = this.meter(label);
    this.countReads(m.read);
    for (const [who, rows] of m.by) this.charge(who, rows);
  }

  // ---------- Turned away before a row is read: blocked senders, senders past their budget ----------

  private gate(): { blk: Set<string>; day: number; over: Set<string> } {
    if (!this.gateCache) {
      const g = this.ctx.storage.kv.get<Gate>('gate');
      this.gateCache = { blk: new Set(g?.blk), day: g?.day ?? 0, over: new Set(g?.over) };
    }
    return this.gateCache;
  }

  private saveGate(): void {
    const g = this.gate();
    this.ctx.storage.kv.put('gate', { blk: [...g.blk], day: g.day, over: [...g.over] } satisfies Gate);
  }

  /**
   * Asked before anything is read for `from`'s request. `blocked`: on the
   * owner's block list. `over`: past today's read budget. Costs one KV read
   * per wake and no SQL row. The owner's own requests are never limited.
   */
  private gateFor(from: string, inbox: string): 'blocked' | 'over' | null {
    if (from === inbox || !this.hasSchema) return null;
    const g = this.gate();
    if (g.blk.has(from)) return 'blocked';
    return g.day === utcDay() && g.over.has(from) ? 'over' : null;
  }

  /**
   * `rows` were read for `who`'s requests. The count is kept in KV
   * ("sr:<sender>": the day and the rows), and written about once per step
   * (1/50 of the budget), not per request: see budgetCharge. Nothing about it
   * lives in memory, so an inbox that sleeps between a sender's requests
   * loses no count. Past the budget the sender goes on today's `over` list.
   */
  private charge(who: string, rows: number): void {
    if (!this.hasSchema || who === this.ownerCache) return;
    const budget = senderBudget(this.cfg());
    const add = budgetCharge(rows, budgetStep(budget), rand01());
    if (!add) return;
    const day = utcDay();
    const saved = this.ctx.storage.kv.get<{ day: number; n: number }>(`sr:${who}`);
    const n = (saved && saved.day === day ? saved.n : 0) + add;
    this.ctx.storage.kv.put(`sr:${who}`, { day, n });
    if (n < budget) return;
    const g = this.gate();
    if (g.day !== day) {
      g.day = day;
      g.over.clear();
    }
    if (g.over.has(who)) return;
    g.over.add(who);
    this.saveGate();
  }

  // ---------- Settings and the daily read cap ----------

  /** How long undelivered messages and files wait (admin setting, at most 30 days). */
  private retention(): number {
    return Math.min(RETENTION_MS, this.cfg().retentionDays * DAY_MS);
  }

  private cfg(): ServerConfig {
    this.cfgCache ??= parseConfig(this.ctx.storage.kv.get('cfg') ?? {});
    return this.cfgCache;
  }

  /** New settings came with a membership check: keep them (KV only when they changed). */
  private setCfg(cfg: ServerConfig): void {
    const next = parseConfig(cfg);
    if (JSON.stringify(next) === JSON.stringify(this.cfg())) return;
    this.cfgCache = next;
    this.ctx.storage.kv.put('cfg', next);
  }

  private today(): { day: number; n: number; saved: number } {
    const day = Math.floor(Date.now() / 86_400_000);
    if (!this.reads || this.reads.day !== day) {
      const saved = this.ctx.storage.kv.get<{ day: number; n: number }>('reads');
      const n = saved && saved.day === day ? saved.n : 0;
      this.reads = { day, n, saved: n };
    }
    return this.reads;
  }

  private overReadCap(): boolean {
    return this.today().n >= this.cfg().inboxDailyReads;
  }

  private countReads(n: number): void {
    if (!n) return;
    const r = this.today();
    r.n += n;
    if (r.n - r.saved >= 10_000 || r.n >= this.cfg().inboxDailyReads) {
      r.saved = r.n;
      this.ctx.storage.kv.put('reads', { day: r.day, n: r.n });
    }
  }

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const seg = url.pathname.split('/').filter(Boolean);
    const route = seg[0] === 'inbox' ? parseInboxPath(seg.slice(1)) : null;
    if (!route) return text(404);
    if (route.action === 'ws') return this.handleWs(req, url, route.inbox);
    if (route.action === 'key') return this.handleKey(req, route.inbox);
    if (route.action === 'lock') return this.handleLock(req, route.inbox);
    if (route.action === 'blob') {
      if (req.method === 'PUT') return this.handleBlobPut(req, url, route.inbox, route.blobId, route.idx);
      if (req.method === 'GET') return this.handleBlobGet(req, route.inbox, route.blobId, route.idx);
      return text(405);
    }
    return this.handleSend(req, route.inbox);
  }

  // ---------- WebSocket: the owner of this inbox connects ----------

  private async handleWs(req: Request, url: URL, inbox: string): Promise<Response> {
    if (req.method !== 'GET') return text(405);
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return text(426);

    const origin = req.headers.get('Origin') ?? '';
    const allowed = this.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim());
    if (!allowed.includes(origin)) return text(403);
    const tsRaw = url.searchParams.get('ts') ?? '';
    const nonce = url.searchParams.get('n') ?? '';
    const sig = url.searchParams.get('s') ?? '';
    if (!/^\d{1,16}$/.test(tsRaw) || !NONCE16_RE.test(nonce) || !SIG_RE.test(sig)) return text(401);
    const ts = Number(tsRaw);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return text(401);

    // Verify first, so unauthenticated callers cannot write anything.
    if (!(await verifyEd25519(inbox, sig, authSigningBytes(inbox, origin, ts, nonce)))) return text(401);
    if (this.owner() !== inbox) return text(401); // not a member (yet)
    // Each connect costs requests and rows: a reconnect loop can't burn the
    // quota. Counted only after the signature, so strangers without the key
    // can't use up the owner's connects (or write anything here).
    if (!this.rateOk('connect', this.cfg().connectsPerMinute)) return text(429);

    this.sql.exec('DELETE FROM auth_nonces WHERE exp < ?', now);
    const ins = this.sql.exec('INSERT OR IGNORE INTO auth_nonces (nonce, exp) VALUES (?, ?)', nonce, now + 2 * AUTH_SKEW_MS);
    if (ins.rowsWritten === 0) return text(401); // replayed URL

    const device = url.searchParams.get('d') ?? '';
    if (!DEVICE_RE.test(device)) return text(400); // every app sends its device id
    const gone = this.sql.exec<{ ts: number | null; sig: string | null }>('SELECT ts, sig FROM gone WHERE id = ?', device).toArray()[0];
    if (gone) {
      // Forgotten by another device: tell it (a refused upgrade carries no reason), write nothing.
      // With the owner's signed statement, if there is one: only that makes the app wipe itself.
      const pair = new WebSocketPair();
      pair[1].accept();
      if (gone.ts !== null && gone.sig !== null)
        pair[1].send(JSON.stringify({ t: 'unlinked', id: device, ts: gone.ts, sig: gone.sig } satisfies ServerFrame));
      pair[1].close(4003, 'device forgotten');
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const up = this.sql.exec(
      `INSERT INTO devices (id, added, seen) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET seen = excluded.seen WHERE devices.seen < excluded.seen - ?`,
      device, now, now, DEVICE_SEEN_GRANULARITY_MS,
    );
    if (up.rowsWritten) this.devIds = undefined;

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    // Survives hibernation; only authenticated sockets are ever accepted.
    server.serializeAttachment({ inbox, since: now, device } satisfies Attachment);
    server.send(JSON.stringify(this.hello(device)));
    this.deliverPending(server, device);
    return new Response(null, { status: 101, webSocket: client });
  }

  private hello(device: string): ServerFrame {
    const devices = this.sql
      .exec<{ id: string; added: number; seen: number; push: number }>(
        'SELECT d.id, d.added, d.seen, (p.device IS NOT NULL) AS push FROM devices d LEFT JOIN push p ON p.device = d.id ORDER BY d.added',
      )
      .toArray()
      .map((r) => ({ id: r.id, added: r.added, seen: r.seen, push: r.push === 1 }));
    return {
      t: 'hello', device, devices, vapid: this.env.VAPID_PUBLIC ?? '', maxFile: this.cfg().maxFileMB * MB, keep: this.retention(),
      maxGroup: this.cfg().maxGroupSize,
      rk: this.rkState(Date.now()),
    };
  }

  // ---------- Rotating keys (published by the owner, read by senders) ----------

  private rkeys(): Rkey[] {
    this.rkCache ??= this.ctx.storage.kv.get<Rkey[]>('rk') ?? [];
    return this.rkCache;
  }

  /** What the owner's app is told: the record senders get now (else the newest held) and the last epoch held. */
  private rkState(now: number): RkeyState | null {
    const list = this.rkeys();
    const last = list[list.length - 1];
    if (!last) return null;
    return { ...(currentRkey(list, now) ?? last), to: last.e };
  }

  /**
   * The owner publishes signed keys for the coming epochs. 200 stored, 409
   * refused: `first` when keys are already here (another device of the
   * account started the chain), `add` when a key differs from the one held
   * for the same epoch (two chains for one account). 400: not signed by the
   * owner, or epochs outside what an app publishes.
   */
  private async publishRkeys(mode: 'first' | 'add' | 'reset', keys: Rkey[], now: number): Promise<number> {
    const owner = this.owner();
    if (!owner) return 400;
    const cur = epochOf(now);
    const held = mode === 'reset' ? [] : this.rkeys();
    if (mode === 'first' && held.length) return 409;
    const byEpoch = new Map(held.map((r) => [r.e, r]));
    for (const r of keys) {
      if (r.e < cur - 1 || r.e > cur + RKEY_AHEAD + 2) return 400;
      const have = byEpoch.get(r.e);
      if (have && have.x !== r.x) return 409;
      if (have) continue;
      if (!(await verifyEd25519(owner, r.sig, rkeySigningBytes(owner, r.e, r.x)))) return 400;
      byEpoch.set(r.e, { e: r.e, x: r.x, sig: r.sig });
    }
    // Keys nobody may seal to any more go (the newest always stays, so the owner's apps can recognise their chain).
    const oldest = cur - Math.ceil(RKEY_GRACE_MS / ROTATE_MS) - 1;
    const all = [...byEpoch.values()].sort((a, b) => a.e - b.e);
    const next = all.filter((r, i) => r.e >= oldest || i === all.length - 1).slice(-MAX_RKEYS);
    if (JSON.stringify(next) !== JSON.stringify(this.rkeys())) {
      this.rkCache = next;
      this.ctx.storage.kv.put('rk', next);
    }
    return 200;
  }

  /** GET: a member asks for the owner's current rotating key, to write to them. */
  private async handleKey(req: Request, inbox: string): Promise<Response> {
    if (req.method !== 'GET') return text(405);
    const from = req.headers.get(H_FROM) ?? '';
    const tsRaw = req.headers.get(H_TS) ?? '';
    const sig = req.headers.get(H_SIG) ?? '';
    if (!PUBKEY_RE.test(from) || !/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig)) return text(400);
    const ts = Number(tsRaw);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return text(401);
    if (!(await verifyEd25519(from, sig, rkeyGetSigningBytes(inbox, from, ts)))) return text(401);
    if (!(await verifyCert(this.env, from, req.headers.get(MEMBER_HEADER)))) return text(403);
    if (this.gateFor(from, inbox) === 'over') return text(429, OVER_BUDGET);
    // No such inbox, or the asker was removed: nothing to hand out.
    if (this.as(from === inbox ? null : from, () => this.owner()) !== inbox || !(await this.memberOk(from))) return text(404);
    if (!this.rateOk(`key:${from}`, KEY_LOOKUPS_PER_MINUTE)) return text(429);
    const r = currentRkey(this.rkeys(), now);
    if (!r) return text(404);
    return new Response(JSON.stringify(r), {
      status: 200,
      headers: { ...SAFE_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  // ---------- App lock: this inbox's half of a device's key ----------

  /**
   * POST: the app lock of one of the owner's devices (shared/src/lock.ts).
   * `open` and `ack` are the only requests here that aren't signed (the
   * account key is locked on that device): `open` names a lock record by its
   * random id and shows a proof of the PIN and the record's token; `ack` says
   * the device stored the token it was just handed. What is done with them is
   * decided in lockOpenStep / lockAckStep. Everything between reading a record
   * and writing it back runs without an await (every hash is made before), so
   * parallel guesses can't share one try.
   */
  private async handleLock(req: Request, inbox: string): Promise<Response> {
    if (req.method !== 'POST') return text(405);
    const body = await readBodyCapped(req, MAX_LOCK_BODY);
    if (body === null) return text(413);
    let r: LockRequest | null = null;
    try {
      r = parseLockRequest(JSON.parse(body));
    } catch {
      // not JSON
    }
    if (!r) return text(400);
    const now = Date.now();

    if (r.op === 'ack') {
      const tokHash = await sha256b64(r.tok);
      if (this.owner() !== inbox) return noContent();
      const row = this.sql.exec<{ next: string | null }>('SELECT next FROM locks WHERE id = ?', r.id).toArray()[0];
      // An id nobody registered: nothing is counted or written. The answer never says what happened.
      if (!row || !this.rateOk(`lockack:${r.id}`, LOCK_OPENS_PER_MINUTE)) return noContent();
      const tok = lockAckStep(row, tokHash);
      // The device has the new token: the one before stops working.
      if (tok !== null) this.sql.exec('UPDATE locks SET tok = ?, next = NULL WHERE id = ?', tok, r.id);
      return noContent();
    }

    if (r.op === 'open') {
      const hash = await sha256b64(r.proof);
      const tokHash = r.tok === null ? null : await sha256b64(r.tok);
      // The token a right PIN is answered with, made (and hashed) before the record is read.
      const fresh = toB64url(randomBytes(32));
      const freshHash = await sha256b64(fresh);
      if (this.owner() !== inbox) return lockAnswer({ r: 'gone' });
      const row = this.sql
        .exec<LockRow & { device: string }>('SELECT device, s, proof, panic, tries, tok, next FROM locks WHERE id = ?', r.id)
        .toArray()[0];
      // An id nobody registered: nothing is counted or written.
      if (!row) return lockAnswer({ r: 'gone' });
      if (!this.rateOk(`lock:${r.id}`, LOCK_OPENS_PER_MINUTE)) return text(429);
      const step = lockOpenStep(row, hash, tokHash, freshHash);
      if (step.r === 'wiped') {
        // The panic PIN: the record goes, and the device is forgotten as by "Forget device".
        this.sql.exec('DELETE FROM locks WHERE id = ?', r.id);
        this.forgetDevice(row.device);
        return lockAnswer({ r: 'wiped' });
      }
      if (step.r === 'gone' || row.s === null) return lockAnswer({ r: 'gone' });
      if (step.r === 'ok') {
        // One write per right PIN: the count back to 0 and the new token on the record.
        this.sql.exec('UPDATE locks SET tries = 0, tok = ?, next = ? WHERE id = ?', step.tok, step.next, r.id);
        return lockAnswer({ r: 'ok', s: row.s, next: fresh });
      }
      // A wrong PIN, or a token that isn't this record's (the PIN wasn't looked at): one try less.
      this.sql.exec(
        'UPDATE locks SET s = CASE WHEN ? THEN NULL ELSE s END, tries = ?, tok = ?, next = ? WHERE id = ?',
        step.drop ? 1 : 0, step.tries, step.tok, step.next, r.id,
      );
      return lockAnswer({ r: step.r, left: Math.max(0, LOCK_MAX_TRIES - step.tries) });
    }

    // Set, panic PIN, remove: signed by the account key, each request good once.
    if (Math.abs(now - r.ts) > AUTH_SKEW_MS) return text(401);
    if (!(await verifyEd25519(inbox, r.sig, lockSigningBytes(inbox, r)))) return text(401);
    if (this.owner() !== inbox) return text(401);
    if (!this.rateOk('lockset', LOCK_CHANGES_PER_MINUTE)) return text(429);
    const proof = r.op === 'set' ? await sha256b64(r.proof) : '';
    const panic = r.op !== 'del' && r.panic !== null ? await sha256b64(r.panic) : null;
    // A new record's first token (hashed here: nothing is awaited once the tables are touched).
    const firstTok = toB64url(randomBytes(32));
    const firstTokHash = await sha256b64(firstTok);
    this.sql.exec('DELETE FROM auth_nonces WHERE exp < ?', now);
    if (this.sql.exec('INSERT OR IGNORE INTO auth_nonces (nonce, exp) VALUES (?, ?)', r.nonce, now + 2 * AUTH_SKEW_MS).rowsWritten === 0)
      return text(401); // replayed

    if (r.op === 'del') {
      this.sql.exec('DELETE FROM locks WHERE id = ?', r.id);
      return noContent();
    }
    if (r.op === 'panic') {
      const cur = this.sql.exec<{ proof: string }>('SELECT proof FROM locks WHERE id = ?', r.id).toArray()[0];
      if (!cur) return text(404);
      if (panic !== null && sameB64(panic, cur.proof)) return text(409, 'The panic PIN must differ from the PIN.');
      this.sql.exec('UPDATE locks SET panic = ? WHERE id = ?', panic, r.id);
      return noContent();
    }
    // set: a new record, with a fresh secret made here.
    if (this.sql.exec('SELECT 1 FROM locks WHERE id = ?', r.id).toArray().length) return text(409);
    // A changed PIN is a new record: the panic PIN of the one it replaces comes along.
    const kept = r.from === null ? null : (this.sql.exec<{ panic: string | null }>('SELECT panic FROM locks WHERE id = ?', r.from).toArray()[0]?.panic ?? null);
    const panicHash = panic ?? kept;
    if (panicHash !== null && sameB64(panicHash, proof)) return text(409, 'The panic PIN must differ from the PIN.');
    if (this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM locks').one().n >= MAX_LOCKS) {
      // Full: the oldest record of a device this inbox no longer knows makes room.
      const old = this.sql
        .exec<{ id: string }>('SELECT id FROM locks WHERE device NOT IN (SELECT id FROM devices) ORDER BY at LIMIT 1')
        .toArray()[0];
      if (!old) return text(429, 'Too many locked devices on this account.');
      this.sql.exec('DELETE FROM locks WHERE id = ?', old.id);
    }
    const secret = toB64url(randomBytes(32));
    this.sql.exec(
      'INSERT INTO locks (id, device, s, proof, panic, tries, at, tok, next) VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL)',
      r.id, r.device, secret, proof, panicHash, now, firstTokHash,
    );
    return new Response(JSON.stringify({ s: secret, tok: firstTok } satisfies LockSetResponse), {
      status: 200,
      headers: { ...SAFE_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  /**
   * Forgets one device of the owner for good: its sockets are closed, it holds
   * no messages any more, it is turned away when it connects again, and its
   * app lock records go. The other devices get the new list.
   * `proof`: the owner's signed statement (checked by the caller). The device
   * is shown it, now and on every later connect, and wipes itself for it. None
   * (the panic PIN): that device has wiped itself; it is only turned away.
   */
  private forgetDevice(id: string, proof?: { ts: number; sig: string }): void {
    for (const s of this.ctx.getWebSockets()) {
      if (this.deviceOf(s) !== id) continue;
      try {
        if (proof) s.send(JSON.stringify({ t: 'unlinked', id, ts: proof.ts, sig: proof.sig } satisfies ServerFrame));
        s.close(4003, 'device forgotten');
      } catch {
        // already closing
      }
    }
    this.dropDevice(id);
    this.sql.exec('DELETE FROM locks WHERE device = ?', id);
    // Remembered, so it can't just reconnect as a new device of this inbox.
    // A proof already kept stays (a later panic PIN, or a second "Forget", doesn't lose it).
    if (DEVICE_RE.test(id))
      this.sql.exec(
        `INSERT INTO gone (id, at, ts, sig) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET at = excluded.at, ts = COALESCE(excluded.ts, gone.ts), sig = COALESCE(excluded.sig, gone.sig)`,
        id, Date.now(), proof?.ts ?? null, proof?.sig ?? null,
      );
    this.sweep();
    for (const s of this.ctx.getWebSockets()) {
      try {
        s.send(JSON.stringify(this.hello(this.deviceOf(s))));
      } catch {
        // closing
      }
    }
  }

  private deviceOf(ws: WebSocket): string {
    return (ws.deserializeAttachment() as Attachment | null)?.device ?? '';
  }

  private deviceIds(): Set<string> {
    this.devIds ??= new Set(this.sql.exec<{ id: string }>('SELECT id FROM devices').toArray().map((r) => r.id));
    return this.devIds;
  }

  private deviceCount(): number {
    return this.deviceIds().size;
  }

  /**
   * One device acked one stored message (by seq): delete it once every device
   * has it. A PK lookup or two; no scans.
   */
  private ackOne(device: string, seq: number, sender: string, id: string): boolean {
    // An ack from a device this inbox no longer knows (forgotten) counts for nothing.
    if (!this.deviceIds().has(device)) return false;
    this.storedCount(); // load the count before a row goes, so it's subtracted from the right number
    const devs = this.deviceCount();
    if (devs <= 1) {
      // The common case: no per-device bookkeeping at all.
      const del = this.sql.exec('DELETE FROM msgs WHERE seq = ? AND sender = ? AND id = ?', seq, sender, id).rowsWritten;
      // A row kept with acks from a time with more devices was already reached.
      if (del) this.removed(sender, !this.hadAcks(seq));
      if (del) this.sql.exec('DELETE FROM acks WHERE seq = ?', seq);
      return del > 0;
    }
    const ins = this.sql.exec(
      'INSERT OR IGNORE INTO acks (seq, device) SELECT seq, ? FROM msgs WHERE seq = ? AND sender = ? AND id = ?',
      device, seq, sender, id,
    ).rowsWritten;
    if (!ins) return false;
    const n = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM acks WHERE seq = ?', seq).one().n;
    if (n === 1) this.reached(sender); // the first device has it: no longer "waiting"
    if (n >= devs) {
      const del = this.sql.exec('DELETE FROM msgs WHERE seq = ?', seq).rowsWritten;
      this.sql.exec('DELETE FROM acks WHERE seq = ?', seq);
      if (del) this.removed(sender, false);
    }
    return true;
  }

  /** Does this stored row have an ack from some device? (PK lookup) */
  private hadAcks(seq: number): boolean {
    return this.sql.exec('SELECT 1 FROM acks WHERE seq = ? LIMIT 1', seq).toArray().length > 0;
  }

  // ---------- Counts: cheap when small, persisted when large ----------

  /** Stored messages, exact. Light: one capped COUNT per wake. Heavy: one KV read. */
  private storedCount(): number {
    if (this.total !== undefined) return this.total;
    const kvN = this.ctx.storage.kv.get<number>('n');
    if (kvN !== undefined) return (this.total = kvN);
    const few = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM (SELECT 1 FROM msgs LIMIT ?)', HEAVY).one().n;
    if (few < HEAVY) return (this.total = few);
    const n = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM msgs').one().n; // once, then KV
    this.ctx.storage.kv.put('n', n);
    return (this.total = n);
  }

  /**
   * Messages from one sender that no device of the owner has received yet,
   * only asked near the caps (kept in KV). One a device already has doesn't
   * count: an old device the owner never opens again keeps those for 30 days,
   * and they must not block the sender.
   */
  private senderCount(sender: string): number {
    const k = `c:${sender}`;
    let c = this.ctx.storage.kv.get<number>(k);
    if (c === undefined) {
      c = this.sql
        .exec<{ n: number }>('SELECT COUNT(*) AS n FROM msgs m WHERE m.sender = ? AND NOT EXISTS (SELECT 1 FROM acks a WHERE a.seq = m.seq)', sender)
        .one().n;
      this.ctx.storage.kv.put(k, c);
    }
    return c;
  }

  /** A row was stored. `waiting`: no device has it yet (counts toward the sender's cap). */
  private added(sender: string, waiting: boolean): void {
    this.storedCount(); // know the regime (after a wake the count isn't loaded yet)
    this.total = (this.total ?? 0) + 1;
    if (this.total < HEAVY) return; // light: memory only
    this.ctx.storage.kv.put('n', this.total);
    if (waiting) this.bumpSender(sender, 1);
  }

  /**
   * A row was deleted. `waiting`: it still counted toward the sender's cap.
   * The count is loaded first: skipping this right after a wake (as before)
   * left the persisted counts too high, until a sender was refused for good.
   */
  private removed(sender: string, waiting: boolean): void {
    this.storedCount();
    this.total = Math.max(0, (this.total ?? 1) - 1);
    if (this.total < HEAVY) {
      if (this.total === HEAVY - 1) this.dropHeavy(); // just left the heavy regime
      return;
    }
    this.ctx.storage.kv.put('n', this.total);
    if (waiting) this.bumpSender(sender, -1);
  }

  /** The first device got a stored row: it no longer counts toward the sender's cap. */
  private reached(sender: string): void {
    this.storedCount();
    if ((this.total ?? 0) >= HEAVY) this.bumpSender(sender, -1);
  }

  private bumpSender(sender: string, d: number): void {
    const c = this.ctx.storage.kv.get<number>(`c:${sender}`);
    if (c !== undefined) this.ctx.storage.kv.put(`c:${sender}`, Math.max(0, c + d));
  }

  /** Leaves the heavy regime: forget the persisted counts. */
  private dropHeavy(): void {
    this.ctx.storage.kv.delete('n');
    for (const [k] of this.ctx.storage.kv.list({ prefix: 'c:' })) this.ctx.storage.kv.delete(k);
  }

  /** Next seq: microseconds of arrival, strictly rising (also across wakes). */
  private nextSeq(now: number): number {
    if (!this.lastSeq) {
      this.lastSeq = this.sql.exec<{ seq: number }>('SELECT seq FROM msgs ORDER BY seq DESC LIMIT 1').toArray()[0]?.seq ?? 0;
    }
    this.lastSeq = Math.max(now * 1000, this.lastSeq + 1);
    return this.lastSeq;
  }

  /**
   * One device has a file: delete its chunks once every device has it. A
   * shared file (group media) also waits for its readers (see shareSettle).
   */
  private async blobDoneOne(device: string, id: string): Promise<void> {
    if (!this.deviceIds().has(device)) return;
    const devs = this.deviceCount();
    const shared = this.sql.exec('SELECT 1 FROM blob_share WHERE id = ? LIMIT 1', id).toArray().length > 0;
    let done = devs <= 1 && !shared;
    if (!done) {
      this.sql.exec('INSERT OR IGNORE INTO blob_done (id, device) VALUES (?, ?)', id, device);
      done = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM blob_done WHERE id = ?', id).one().n >= devs;
    }
    if (done && shared) return this.shareSettle(id);
    if (done) {
      this.sql.exec('DELETE FROM blobs WHERE id = ?', id);
      this.sql.exec('DELETE FROM blob_done WHERE id = ?', id);
      this.blobBytes = undefined;
    }
  }

  /** Deletes messages and files every current device has. */
  private sweep(): void {
    if (this.deviceCount() === 0) return;
    this.sql.exec(`
      DELETE FROM msgs WHERE (SELECT COUNT(*) FROM acks a JOIN devices d ON d.id = a.device
        WHERE a.seq = msgs.seq) >= (SELECT COUNT(*) FROM devices)`);
    this.sql.exec('DELETE FROM acks WHERE NOT EXISTS (SELECT 1 FROM msgs m WHERE m.seq = acks.seq)');
    // Not shared files: those also wait for their readers (settleShared, then the grace time).
    this.sql.exec(`
      DELETE FROM blobs WHERE (SELECT COUNT(*) FROM blob_done b JOIN devices d ON d.id = b.device
        WHERE b.id = blobs.id) >= (SELECT COUNT(*) FROM devices)
        AND NOT EXISTS (SELECT 1 FROM blob_share s WHERE s.id = blobs.id)`);
    this.sql.exec('DELETE FROM blob_done WHERE NOT EXISTS (SELECT 1 FROM blobs WHERE blobs.id = blob_done.id)');
    this.invalidate();
  }

  /**
   * Shared files, on the alarm: the ones whose grace time is over go; reader
   * lists of files that are gone go; and the rest are looked at again (a
   * forgotten device may have been the last thing one waited for). Returns
   * when the next one is due, or null.
   */
  private async sweepShared(now: number): Promise<number | null> {
    const drops = this.drops();
    let changed = false;
    for (const [id, at] of Object.entries(drops)) {
      if (at > now) continue;
      this.sql.exec('DELETE FROM blobs WHERE id = ?', id);
      this.sql.exec('DELETE FROM blob_done WHERE id = ?', id);
      delete drops[id];
      changed = true;
    }
    if (changed) {
      if (Object.keys(drops).length) this.ctx.storage.kv.put('bdrop', drops);
      else this.ctx.storage.kv.delete('bdrop');
      this.blobBytes = undefined;
    }
    this.sql.exec('DELETE FROM blob_share WHERE NOT EXISTS (SELECT 1 FROM blobs WHERE blobs.id = blob_share.id)');
    for (const r of this.sql.exec<{ id: string }>('SELECT DISTINCT id FROM blob_share').toArray()) {
      if (!drops[r.id]) await this.shareSettle(r.id);
    }
    const left = Object.values(this.drops());
    return left.length ? Math.min(...left) : null;
  }

  private dropDevice(id: string): void {
    this.sql.exec('DELETE FROM devices WHERE id = ?', id);
    this.sql.exec('DELETE FROM push WHERE device = ?', id);
    this.sql.exec('DELETE FROM acks WHERE device = ?', id);
    this.sql.exec('DELETE FROM blob_done WHERE device = ?', id);
    this.devIds = undefined;
  }

  /**
   * Pushes to devices that are not connected-and-here (closed, hidden, or a
   * socket that didn't ack a live delivery: `missed`), throttled per device.
   * `ring`: a call is ringing. Devices whose subscription keys are known get
   * the push with the "Incoming call" payload, whatever was pushed a moment
   * ago (the sender's rings are limited instead), and nothing is written for
   * it. The others get the usual empty push.
   */
  private async pushAll(now: number, missed?: Set<string>, ring = false): Promise<void> {
    const here = this.hereDevices();
    const rows = this.sql
      .exec<{ device: string; endpoint: string; last: number; p256dh: string | null; auth: string | null }>(
        ring ? 'SELECT device, endpoint, last, p256dh, auth FROM push' : 'SELECT device, endpoint, last, p256dh, auth FROM push WHERE last < ?',
        ...(ring ? [] : [now - PUSH_MIN_GAP_MS]),
      )
      .toArray()
      .filter((r) => !here.has(r.device) || missed?.has(r.device));
    for (const r of rows) {
      const keys = ring && r.p256dh !== null && r.auth !== null ? { p256dh: r.p256dh, auth: r.auth } : undefined;
      if (!keys) {
        if (r.last >= now - PUSH_MIN_GAP_MS) continue;
        this.sql.exec('UPDATE push SET last = ? WHERE device = ?', now, r.device);
      }
      const status = await sendPush(this.env, r.endpoint, keys).catch((e: unknown) => {
        console.error('push failed', e instanceof Error ? e.message : e);
        return 0;
      });
      this.pushResult(r.device, r.endpoint, status);
    }
  }

  /**
   * After a push: a subscription the service says is gone is dropped, and any
   * other refusal is logged (wrangler tail) with the service's host and the
   * status, never the endpoint (it identifies the device at that service).
   */
  private pushResult(device: string, endpoint: string, status: number): void {
    if (status >= 200 && status < 300) return;
    let host = '?';
    try {
      host = new URL(endpoint).hostname;
    } catch {
      // stored endpoints are checked, so this doesn't happen
    }
    if (status === 404 || status === 410) {
      this.sql.exec('DELETE FROM push WHERE device = ?', device);
      console.warn(`push: ${host} says the subscription is gone (${status}); removed`);
      return;
    }
    console.warn(`push: ${host} refused with ${status || 'no answer'}`);
  }

  /**
   * A test push to every device of this account with push set up, after a
   * few seconds (so the person can leave the app first: an app in front shows
   * no push). At most twice a minute. Answers with each service's status.
   */
  private async pushTest(ws: WebSocket): Promise<void> {
    if (!this.rateOk('pushtest', 2)) {
      ws.send(JSON.stringify({ t: 'pushtest', s: 429, results: [] } satisfies ServerFrame));
      return;
    }
    await new Promise((r) => setTimeout(r, PUSH_TEST_DELAY_MS));
    const rows = this.sql.exec<{ device: string; endpoint: string }>('SELECT device, endpoint FROM push').toArray();
    const results: { device: string; host: string; status: number }[] = [];
    for (const r of rows) {
      const status = await sendPush(this.env, r.endpoint).catch(() => 0);
      this.pushResult(r.device, r.endpoint, status);
      let host = '?';
      try {
        host = new URL(r.endpoint).hostname;
      } catch {
        // checked when stored
      }
      results.push({ device: r.device, host, status });
    }
    try {
      ws.send(JSON.stringify({ t: 'pushtest', s: 200, results } satisfies ServerFrame));
    } catch {
      // the app closed meanwhile (it may have been put away for the test)
    }
  }

  /**
   * Sends the next batch of stored messages to one socket, after its cursor:
   * reads only what it sends (seq is the key), never the whole backlog, and an
   * un-acked message can't hold the ones behind it.
   */
  private deliverPending(ws: WebSocket, device = this.deviceOf(ws)): void {
    const att = ws.deserializeAttachment() as Attachment | null;
    const cur = att?.cur ?? 0;
    const rows = (
      this.deviceCount() <= 1
        ? this.sql.exec<{ seq: number; env: string }>('SELECT seq, env FROM msgs WHERE seq > ? ORDER BY seq LIMIT ?', cur, MAX_DELIVERY_BATCH)
        : this.sql.exec<{ seq: number; env: string }>(
            `SELECT seq, env FROM msgs m WHERE seq > ? AND NOT EXISTS
               (SELECT 1 FROM acks a WHERE a.seq = m.seq AND a.device = ?)
             ORDER BY seq LIMIT ?`,
            cur, device, MAX_DELIVERY_BATCH,
          )
    ).toArray();
    const envs: Envelope[] = [];
    const ks: number[] = [];
    let bytes = 0;
    for (const r of rows) {
      if (envs.length && bytes + r.env.length > MAX_DELIVERY_BYTES) break;
      envs.push(JSON.parse(r.env) as Envelope);
      ks.push(r.seq);
      bytes += r.env.length;
    }
    const more = rows.length === MAX_DELIVERY_BATCH || envs.length < rows.length;
    const next = ks.length ? ks[ks.length - 1] : cur;
    if (att && (!!att.more !== more || next !== cur)) ws.serializeAttachment({ ...att, more, cur: next });
    if (envs.length === 0) return;
    ws.send(JSON.stringify({ t: 'msgs', envs, ks } satisfies ServerFrame));
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.overReadCap()) {
      try {
        ws.close(1013, 'daily limit'); // "try again later": the app backs off
      } catch {
        // closing
      }
      return;
    }
    try {
      await this.onFrame(ws, message);
    } finally {
      this.settle('inbox:frame');
    }
  }

  private async onFrame(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (!this.hasSchema) {
      ws.close(4001, 'account removed');
      return;
    }
    if (typeof message !== 'string' || message.length > MAX_WS_FRAME_CHARS) {
      ws.close(1009, 'bad frame');
      return;
    }
    const frame = parseClientFrame(message);
    if (!frame) {
      // An app still running a build from before the envelope format changed
      // sends its sync copies in the old format. Closing the socket would make
      // it reconnect and try again in a loop (requests); a plain "refused"
      // makes it give that copy up until the app is reloaded.
      const id = staleSelfId(message);
      if (id) ws.send(JSON.stringify({ t: 'sent', id, s: 400 } satisfies ServerFrame));
      // The same for its push frame (sent on every connect): not taken, and not worth a reconnect loop.
      else if (!stalePush(message)) ws.close(1008, 'bad frame');
      return;
    }
    const device = this.deviceOf(ws);
    if (frame.t === 'ack') {
      let any = false;
      for (const k of frame.keys) {
        const key = `${k.from} ${k.id}`;
        const live = this.inflight.get(key);
        if (live) {
          live.got.add(device);
          if ([...live.need].every((d) => live.got.has(d))) live.done();
          continue;
        }
        // Stored ones carry their seq; a late ack for one stored this wake is looked up.
        const seq = k.k || this.seqOf.get(key);
        if (seq) any = this.ackOne(device, seq, k.from, k.id) || any;
      }
      // Only if the last delivery to this socket was cut at the batch limit.
      if (any && (ws.deserializeAttachment() as Attachment | null)?.more) this.deliverPending(ws, device);
      return;
    }
    if (frame.t === 'blobdone') {
      if (this.sql.exec('SELECT 1 FROM blobs WHERE id = ? LIMIT 1', frame.id).toArray().length) await this.blobDoneOne(device, frame.id);
      return;
    }
    if (frame.t === 'push') {
      if (frame.endpoint === null) this.sql.exec('DELETE FROM push WHERE device = ?', device);
      else if (pushEndpointOk(this.env, frame.endpoint))
        // The app re-sends it on every connect: write only when it changed
        // (`IS NOT`: a row from before the keys were stored has none).
        this.sql.exec(
          `INSERT INTO push (device, endpoint, last, p256dh, auth) VALUES (?, ?, 0, ?, ?)
           ON CONFLICT(device) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth,
             last = CASE WHEN push.endpoint <> excluded.endpoint THEN 0 ELSE push.last END
           WHERE push.endpoint <> excluded.endpoint OR push.p256dh IS NOT excluded.p256dh OR push.auth IS NOT excluded.auth`,
          device, frame.endpoint, frame.p256dh, frame.auth,
        );
      else ws.send(JSON.stringify({ t: 'error', code: 'push-endpoint' } satisfies ServerFrame));
      return;
    }
    if (frame.t === 'pushtest') {
      await this.pushTest(ws);
      return;
    }
    if (frame.t === 'unlink') {
      // Only with the owner's signed statement: the forgotten device asks to see it before it wipes itself.
      const owner = this.owner();
      if (frame.id === device || !owner || frame.ts > Date.now() + AUTH_SKEW_MS) return;
      if (!(await verifyEd25519(owner, frame.sig, unlinkSigningBytes(owner, frame.id, frame.ts)))) {
        ws.send(JSON.stringify({ t: 'error', code: 'unlink-proof' } satisfies ServerFrame));
        return;
      }
      this.forgetDevice(frame.id, { ts: frame.ts, sig: frame.sig });
      return;
    }
    if (frame.t === 'self') {
      // My sync copy for my other devices, over this socket: 1/20 of a request.
      const env = frame.env;
      const now = Date.now();
      let st = 400;
      if (
        env.from === this.owner() &&
        env.ts <= now + MAX_FUTURE_MS &&
        env.ts >= now - RETENTION_MS &&
        (await verifyEd25519(env.from, env.sig, envelopeSigningBytes(env)))
      ) {
        // 410: sealed to a key too old to be used (the owner's devices may have deleted it).
        st = !envKeyOk(env, now) ? 410 : this.rateOk(env.from) ? await this.acceptEnv(env, now, device) : 429;
      }
      try {
        ws.send(JSON.stringify({ t: 'sent', id: env.id, s: st } satisfies ServerFrame));
      } catch {
        // closed meanwhile: the app retries over HTTP
      }
      return;
    }
    if (frame.t === 'rkeys') {
      const now = Date.now();
      const s = this.rateOk('rkeys', KEY_PUBLISHES_PER_MINUTE) ? await this.publishRkeys(frame.mode, frame.keys, now) : 429;
      try {
        ws.send(JSON.stringify({ t: 'rkeys', s, rk: this.rkState(now) } satisfies ServerFrame));
      } catch {
        // closed meanwhile: the app looks again on its next connect
      }
      return;
    }
    if (frame.t === 'contacts') {
      // The full list every app sends on connect only fills in contacts the
      // server doesn't know yet. It never changes a known one: a stale device
      // (offline for a while) must not undo an unblock or a block made on
      // another device. Changes arrive as single `contact` frames.
      this.ctx.storage.transactionSync(() => {
        for (const p of frame.accepted) if (!this.contactState(p)) this.setContact(p, 'accepted');
        for (const p of frame.blocked) if (!this.contactState(p)) this.setContact(p, 'blocked');
        // Members of the owner's groups who aren't contacts (setContact never puts `group` over another state).
        for (const p of frame.group ?? []) this.setContact(p, 'group');
      });
      return;
    }
    if (frame.t === 'away' || frame.t === 'here') {
      const att = ws.deserializeAttachment() as Attachment | null;
      const away = frame.t === 'away';
      if (att && !!att.away !== away) ws.serializeAttachment({ ...att, away });
      return;
    }
    this.setContact(frame.pub, frame.state);
  }

  private setContact(pub: string, state: ContactState | null): void {
    if (state === null) {
      this.sql.exec('DELETE FROM contacts WHERE pub = ?', pub);
    } else if (state === 'group') {
      // A member of one of the owner's groups: only for someone not listed yet.
      // It never replaces `accepted` or `blocked` (block always wins), whichever device sent it.
      if (!this.sql.exec("INSERT INTO contacts (pub, state) VALUES (?, 'group') ON CONFLICT(pub) DO NOTHING", pub).rowsWritten) return;
    } else {
      // Every connect re-sends the list: write only what actually changed.
      const w = this.sql.exec(
        `INSERT INTO contacts (pub, state) VALUES (?, ?)
         ON CONFLICT(pub) DO UPDATE SET state = excluded.state WHERE contacts.state <> excluded.state`,
        pub, state,
      ).rowsWritten;
      if (!w) return;
    }
    // The block list kept outside the tables follows (written only when it changes).
    const g = this.gate();
    if (state === 'blocked' ? !g.blk.has(pub) : g.blk.has(pub)) {
      if (state === 'blocked') g.blk.add(pub);
      else g.blk.delete(pub);
      this.saveGate();
    }
    // Accepting gives a clean slate. Removing (null) keeps the stranger count,
    // so deleting a request doesn't hand the sender 10 fresh messages.
    // Blocking also discards anything from them still waiting here.
    if (state !== null) this.sql.exec('DELETE FROM strangers WHERE sender = ?', pub);
    if (state === 'blocked') {
      this.sql.exec('DELETE FROM msgs WHERE sender = ?', pub); // rare: a scan is fine
      this.sql.exec('DELETE FROM blobs WHERE sender = ?', pub);
      this.invalidate();
    }
  }

  /** Decides whether to keep a message from `from`. Counts stranger messages. */
  private admit(from: string): boolean {
    if (from === this.owner()) return true;
    const row = this.sql.exec<{ state: string }>('SELECT state FROM contacts WHERE pub = ?', from).toArray()[0];
    // `group`: a member of a group the owner is in, treated like a contact.
    if (row?.state === 'accepted' || row?.state === 'group') return true;
    if (row?.state === 'blocked') return false;
    const n = this.sql.exec<{ n: number }>('SELECT n FROM strangers WHERE sender = ?', from).toArray()[0]?.n;
    if (n === undefined) {
      const count = this.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM strangers').one().c;
      if (count >= MAX_STRANGERS) return false;
      this.sql.exec('INSERT INTO strangers (sender, n) VALUES (?, 1)', from);
      return true;
    }
    if (n >= this.cfg().strangerMessages) return false;
    this.sql.exec('UPDATE strangers SET n = n + 1 WHERE sender = ?', from);
    return true;
  }

  async webSocketClose(): Promise<void> {
    // compatibility_date >= 2026-04-07: the runtime answers the close frame.
  }

  async webSocketError(): Promise<void> {}

  // ---------- POST: a member delivers signed envelopes ----------
  // The body is one envelope (answer: its status) or an array of up to
  // MAX_BATCH from the same sender (answer: {"s": [status, ...]}): a backlog,
  // or receipts riding with a reply, costs one request instead of many.

  private async handleSend(req: Request, inbox: string): Promise<Response> {
    if (req.method !== 'POST') return text(405);
    const body = await readBodyCapped(req, MAX_BATCH_BODY_BYTES);
    if (body === null) return text(413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return text(400);
    }
    const batch = Array.isArray(parsed);
    const raw = batch ? (parsed as unknown[]) : [parsed];
    if (raw.length === 0 || raw.length > MAX_BATCH) return text(400);
    const envs = raw.map((x) => parseEnvelope(x));
    const from = envs[0]?.from;
    if (!from || envs.some((e) => e !== null && e.from !== from)) return text(400);
    if (!(await verifyCert(this.env, from, req.headers.get(MEMBER_HEADER)))) return text(403);
    const dropped = () => (batch ? json(200, { s: envs.map(() => 202) }) : text(202));
    // Blocked by the owner, or past today's read budget: turned away before a row is read.
    // Blocked gets the usual answer (they learn nothing); over budget is 429, the sender's app tries again later.
    const gate = this.gateFor(from, inbox);
    if (gate === 'blocked') return dropped();
    if (gate === 'over') return text(429, OVER_BUDGET);
    /** Whose rows these are: the sender's, or nobody's for the owner's own devices. */
    const who = from === inbox ? null : from;
    // Inactive inbox: answer like any other send, write nothing.
    if (this.as(who, () => this.owner()) !== inbox) return dropped();
    // Removed or deleted: dropped with the usual answer (see the blob PUT).
    if (!(await this.memberOk(from))) return dropped();
    const mark = req.headers.get(PUSH_HEADER);
    const push = (mark === '1' || mark === PUSH_RING) && from !== inbox;
    const now = Date.now();
    const checks = await Promise.all(
      envs.map(async (env) => {
        if (!env || env.to !== inbox) return 400;
        if (env.ts > now + MAX_FUTURE_MS || env.ts < now - RETENTION_MS) return 400;
        if (!(await verifyEd25519(env.from, env.sig, envelopeSigningBytes(env)))) return 400;
        // Sealed to a key too old to be used (the owner's devices may have deleted it): the sender asks for the current one.
        if (!envKeyOk(env, now)) return 410;
        return 0;
      }),
    );
    // Accepted ones run together (in order), so live deliveries share one ack wait.
    let stored = false;
    const missed = new Set<string>();
    // Started in one synchronous piece (each runs up to its first await), so the rows are counted for the sender.
    const out = await Promise.all(
      this.as(who, () =>
        envs.map((env, i) => {
          if (checks[i] || !env) return checks[i] || 400;
          const onStored = (m?: Set<string>) => {
            stored = true;
            for (const d of m ?? []) missed.add(d);
          };
          return this.rateOk(from) ? this.acceptEnv(env, now, undefined, onStored) : 429;
        }),
      ),
    );
    // A call's offer (the sender's app says so; the envelope can't be read
    // here): the devices that aren't open show "Incoming call" instead of
    // "New message". Only for one envelope alone, from an accepted contact,
    // and a few times a minute; anything else marked so is pushed as a message.
    const ring =
      push && stored && mark === PUSH_RING && !batch &&
      this.as(who, () => this.contactState(from)) === 'accepted' &&
      this.rateOk(`ring:${from}`, RINGS_PER_MINUTE);
    // Wake apps for real messages that had to be stored: closed or hidden
    // devices, and connected ones that didn't ack in time (frozen phones). The
    // sender marks real messages; receipts, edits and self-sync don't push.
    if (push && stored) this.ctx.waitUntil(this.pushAll(now, missed, ring));
    return batch ? json(200, { s: out }) : text(out[0]);
  }

  /**
   * Holds a verified envelope for this inbox's devices (all, or all but
   * `except`: my own sync copy needn't come back to the device that sent it).
   * 202 also for duplicates, blocked senders and strangers over the limit:
   * the sender learns nothing. 429 = full, try later.
   */
  private async acceptEnv(env: Envelope, now: number, except?: string, onStored?: (missed?: Set<string>) => void): Promise<number> {
    // Full inbox: refuse before anything is kept, so the sender can retry later.
    const stored = this.storedCount();
    if (stored >= MAX_STORED_TOTAL) return INBOX_FULL;
    // A sender can't hold more than their share (only possible in the heavy regime).
    if (stored >= MAX_STORED_PER_SENDER && this.senderCount(env.from) >= MAX_STORED_PER_SENDER) return INBOX_FULL;
    // One stored during this wake: already safe.
    const key = `${env.from} ${env.id}`;
    if (this.seqOf.has(key)) return 202;
    // A retry while the first copy is still held: answer only once that one is
    // delivered or stored. If the inbox is evicted meanwhile, both requests
    // fail and the sender retries, instead of a 202 for a copy that is gone.
    const running = this.accepting.get(key);
    if (running) return running;
    // A retry of a message written before this wake (its answer got lost and
    // the inbox slept since): look for the stored copy. Only those messages,
    // and only from accepted contacts or my own devices, pay for the lookup,
    // and it reads at most DUP_SCAN_ROWS rows. A missed duplicate is harmless
    // (the app drops it); a lookup anyone could make costly is not.
    if (env.ts < this.wokeAt + MAX_FUTURE_MS && this.trusted(env.from) && this.storedCopy(env)) return 202;
    if (!this.admit(env.from)) return 202;
    if (except && this.deviceIds().size <= 1) return 202; // no other device to sync to
    const frame = JSON.stringify({ t: 'msgs', envs: [env] } satisfies ServerFrame);
    const live = this.allDevicesOnline(except);
    if (live) {
      const p = this.acceptLive(env, now, key, live, frame, except, onStored);
      this.accepting.set(key, p);
      try {
        return await p;
      } finally {
        this.accepting.delete(key);
      }
    }
    const seq = this.storeMsg(env, now, except ? new Set([except]) : undefined);
    onStored?.(); // some device is offline: worth a push
    const stored1 = JSON.stringify({ t: 'msgs', envs: [env], ks: [seq] } satisfies ServerFrame);
    for (const ws of this.ctx.getWebSockets()) {
      if (except && this.deviceOf(ws) === except) continue;
      try {
        ws.send(stored1);
      } catch {
        // Socket is closing; the message stays stored until acked.
      }
    }
    await this.ensureAlarm(now + this.retention());
    return 202;
  }

  /** Is this envelope already stored (from an earlier wake)? */
  private storedCopy(env: Envelope): boolean {
    if (this.storedCount() === 0) return false;
    // The first copy was stored soon after the sender wrote it (their clock
    // may be up to MAX_FUTURE_MS ahead): the first rows from there hold it.
    const from = (env.ts - MAX_FUTURE_MS) * 1000;
    return (
      this.sql
        .exec(
          'SELECT 1 FROM (SELECT sender, id FROM msgs WHERE seq >= ? ORDER BY seq LIMIT ?) WHERE sender = ? AND id = ? LIMIT 1',
          from, DUP_SCAN_ROWS, env.from, env.id,
        )
        .toArray().length > 0
    );
  }

  /** My own devices, an accepted contact or a member of one of my groups (no writes, unlike `admit`). */
  private trusted(from: string): boolean {
    if (from === this.owner()) return true;
    const state = this.sql.exec<{ state: string }>('SELECT state FROM contacts WHERE pub = ?', from).toArray()[0]?.state;
    return state === 'accepted' || state === 'group';
  }

  /** Every device that needs it is connected: deliver first, store only if acks don't come. */
  private async acceptLive(
    env: Envelope,
    now: number,
    key: string,
    live: Set<string>,
    frame: string,
    except: string | undefined,
    onStored?: (missed?: Set<string>) => void,
  ): Promise<number> {
    const got = await this.deliverLive(key, live, frame, except);
    // After the wait, again one synchronous piece counted for the sender.
    const kept = this.as(env.from === this.ownerCache ? null : env.from, () => {
      // A device that registered during the hold got neither the live frame nor
      // (its connect came first) the stored copy: it still needs this one.
      const late = [...this.deviceIds()].filter((d) => d !== except && !live.has(d));
      if (got === null && !late.length) return false; // all acked: zero writes
      const acked = got ?? new Set(live);
      // Some "here" device didn't ack (frozen, or a dead socket): store it and push those.
      if (got) onStored?.(new Set([...live].filter((d) => !got.has(d))));
      if (except) acked.add(except);
      const seq = this.storeMsg(env, now, acked);
      // Everyone that hasn't acked gets the stored copy: devices new since the
      // push, and devices whose socket was replaced during the hold (a reload:
      // the live frame went to the old socket, the new one connected before the
      // store). A socket that just missed its ack gets it twice; the app
      // drops duplicates.
      const missing = new Set([...late, ...[...live].filter((d) => !acked.has(d))]);
      if (missing.size) {
        const stored = JSON.stringify({ t: 'msgs', envs: [env], ks: [seq] } satisfies ServerFrame);
        for (const ws of this.ctx.getWebSockets()) {
          if (!missing.has(this.deviceOf(ws))) continue;
          try {
            ws.send(stored);
          } catch {
            // closing: it stays stored for that device's next connect
          }
        }
      }
      return true;
    });
    if (kept) await this.ensureAlarm(now + this.retention());
    return 202;
  }

  /** Stores an envelope; `acked`: devices that already have it (only matters with several). Returns its seq. */
  private storeMsg(env: Envelope, now: number, acked?: Set<string>): number {
    this.storedCount(); // know the regime before counting this one
    const seq = this.nextSeq(now);
    this.sql.exec('INSERT INTO msgs (seq, sender, id, env) VALUES (?, ?, ?, ?)', seq, env.from, env.id, JSON.stringify(env));
    // Kept with acks (some device already has it): not "waiting" for the sender's cap.
    const someHave = !!acked && acked.size > 0 && this.deviceCount() > 1;
    this.added(env.from, !someHave);
    if (this.seqOf.size > 5000) this.seqOf.clear();
    this.seqOf.set(`${env.from} ${env.id}`, seq);
    if (acked && this.deviceCount() > 1) {
      for (const d of acked) this.sql.exec('INSERT OR IGNORE INTO acks (seq, device) VALUES (?, ?)', seq, d);
    }
    return seq;
  }

  /** Devices with an open socket whose app is in the foreground (not `away`). */
  private hereDevices(): Set<string> {
    const here = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.device && !att.away) here.add(att.device);
    }
    return here;
  }

  /** The inbox's devices (but `except`), if every one of them is connected and here right now. */
  private allDevicesOnline(except?: string): Set<string> | null {
    const ids = new Set(this.deviceIds());
    if (except) ids.delete(except);
    if (ids.size === 0) return null;
    const here = this.hereDevices();
    for (const d of ids) if (!here.has(d)) return null;
    return ids;
  }

  /**
   * Pushes a frame to every socket and waits for every device's ack.
   * Returns null if all acked in time, else the devices that did.
   */
  private deliverLive(key: string, need: Set<string>, frame: string, except?: string): Promise<Set<string> | null> {
    return new Promise((resolve) => {
      const got = new Set<string>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (all: boolean) => {
        if (!this.inflight.has(key)) return;
        this.inflight.delete(key);
        if (timer) clearTimeout(timer);
        resolve(all ? null : got);
      };
      this.inflight.set(key, { need, got, done: () => finish(true) });
      timer = setTimeout(() => finish(false), LIVE_ACK_WAIT_MS);
      for (const ws of this.ctx.getWebSockets()) {
        if (except && this.deviceOf(ws) === except) continue;
        try {
          ws.send(frame);
        } catch {
          // closing: its ack won't come, the timeout stores the message
        }
      }
    });
  }

  // ---------- Retention ----------

  async alarm(): Promise<void> {
    if (!this.hasSchema) return;
    const now = Date.now();
    if (this.overReadCap()) {
      // Cleanup waits for the new day.
      await this.ctx.storage.setAlarm((Math.floor(now / 86_400_000) + 1) * 86_400_000 + 60_000);
      return;
    }
    // "seen" is only written on connect: a socket open for weeks is not stale.
    const online = new Set(this.ctx.getWebSockets().map((ws) => this.deviceOf(ws)));
    const stale = now - this.cfg().deviceForgetDays * DAY_MS;
    for (const d of this.sql.exec<{ id: string }>('SELECT id FROM devices WHERE seen < ?', stale).toArray())
      if (!online.has(d.id)) this.dropDevice(d.id);
    this.sweep();
    // seq is the arrival time in microseconds: expiry is a range on the key.
    const keep = this.retention();
    this.sql.exec('DELETE FROM msgs WHERE seq < ?', (now - keep) * 1000);
    this.sql.exec('DELETE FROM blobs WHERE created < ?', now - keep);
    this.sql.exec('DELETE FROM auth_nonces WHERE exp < ?', now);
    this.sql.exec('DELETE FROM gone WHERE at < ?', now - GONE_KEEP_DAYS * DAY_MS);
    // Senders' read counts of earlier days (they count for nothing any more).
    for (const [k, v] of this.ctx.storage.kv.list<{ day: number }>({ prefix: 'sr:' })) if (v.day !== utcDay(now)) this.ctx.storage.kv.delete(k);
    const shareNext = await this.sweepShared(now);
    this.invalidate();
    const stored = this.sql
      .exec<{ t: number | null }>(
        `SELECT MIN(t) AS t FROM (
           SELECT MIN(seq) / 1000 + ? AS t FROM msgs
           UNION ALL SELECT MIN(created) + ? FROM blobs
         )`,
        keep,
        keep,
      )
      .one().t;
    const next = stored === null ? shareNext : shareNext === null ? stored : Math.min(stored, shareNext);
    this.alarmSet = next !== null;
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, now + 60_000));
  }
}
