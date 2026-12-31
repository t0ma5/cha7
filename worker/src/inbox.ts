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
  originAllowed,
  FED_REQUESTS_PER_DAY_PER_INBOX,
  FED_KNOWN_REQUESTS_PER_DAY_PER_INBOX,
  FED_KNOWN_SENDS_PER_MINUTE_PER_INBOX,
  FED_WAS_KEPT,
  HOST_RE,
  FED_BLOB_BYTES_PER_DAY_PER_INBOX,
  BLOB_ID_RE,
  FED_CHUNKS_PER_MINUTE_PER_INBOX,
  fedCount,
  FED_SENDS_PER_MINUTE_PER_INBOX,
  certGetSigningBytes,
  type CertResponse,
  WAIT_AUTH_S,
  untilMidnight,
  untilNextMinute,
  waitReason,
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
  CALL_RING_MS,
  PUSH_OVER,
  pushMark,
  PUSH_RING,
  RETRY_HEADER,
  RINGS_PER_MINUTE,
  budgetCharge,
  budgetStep,
  senderBudget,
  COUNT_FREE_BELOW,
  boundIsEnough,
  cursorAdvance,
  storedBound,
  haveAdd,
  haveAll,
  haveHas,
  haveOf,
  holdSet,
  type HoldKind,
  type HoldSocket,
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
  STRANGER_KEEP_DAYS,
  strangerRoom,
  MEMBER_HEADER,
  NONCE16_RE,
  PUBKEY_RE,
  RETENTION_MS,
  SIG_RE,
  authSigningBytes,
  challengeSigningBytes,
  CHALLENGE_WAIT_MS,
  CLOSE_AUTH,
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
  rkeyWithoutPq,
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
  type InboxStore,
  STORE_IDLE_DAYS,
  LATER_FRAMES_PER_MINUTE,
  LATER_PER_RUN,
  LATER_TIMED_OUT,
  SCHED_MIN_GAP_MS,
  laterFull,
  laterOutcome,
  laterPutCheck,
  laterRetryAt,
  rkeyExpiry,
  LATER_GIVE_UP_MS,
  SCHED_NO_CLEANUP,
  schedCleanupDue,
  schedEnter,
  schedKeep,
  schedStay,
  schedNext,
  type ClientFrame,
} from '@cha7/shared';
import { SAFE_HEADERS, certRefused, issueCert, json, noContent, readBodyCapped, readBytesCapped, serverKey, sha256b64, stale, text, verifyEd25519 } from './util.ts';
import { pushEndpointOk, sendPush, type PushKind } from './push.ts';
import { meteredSql, type Metered } from './meter.ts';
import { fedSendHeld } from './fed.ts';


interface Attachment {
  inbox: string;
  since: number;
  device: string;
  /**
   * The socket has not answered its challenge yet (this is it; '': an answer
   * is being checked). Such a socket is nobody's: it is in no list of
   * sockets or devices, gets no frame but the challenge, and anything it
   * sends that isn't the right answer closes it. It goes once it is answered.
   */
  ch?: string;
  /**
   * The Origin the socket came with: checked on connect, and part of what
   * the challenge's answer signs. It stays: a push subscription sent over
   * this socket is kept with it (the push `sub`, see push.ts).
   */
  o?: string;
  /** The last delivery to this socket was a full batch: send more after its ack. */
  more?: boolean;
  /** Highest message seq sent to this socket: the next batch starts after it. */
  cur?: number;
  /** The app is hidden (frozen on phones): pushed, and a new message waits for its ack only a short time. */
  away?: boolean;
  /**
   * It missed a hold (when, ms), in front or hidden: not waited for again
   * until it sends anything (any frame, or a keepalive ping). Written only
   * when it is set and when it is cleared.
   */
  lag?: number;
}

/** An app address (origin) kept with a push subscription: longer ones are not kept. */
const MAX_ORIGIN_LEN = 255;

/**
 * The server a request came through, as the Worker found it on the admin's
 * list (worker/src/fed.ts): its key, its address now, and the addresses it
 * had before it moved.
 */
interface FedFrom {
  key: string;
  host: string;
  was?: string[];
}

/** Bump when ensureSchema changes; checked with one KV read on every wake (it is part of `Hot`). */
const SCHEMA_VERSION = 19;

/** A row of `later`: an envelope held until `at` (shared/src/sched.ts). */
interface LaterRow {
  at: number;
  dest: string;
  id: string;
  env: string;
  h: string | null;
  hk: string | null;
  tries: number;
}
/**
 * Where a scheduled message that failed for good is filed (its `at`): past
 * every real time, so the range of due rows never reads it. It waits there,
 * without its envelope, until a device of the owner says it saw the failure.
 */
const LATER_FAILED_AT = 8_640_000_000_000_000;
/** At most this many failures wait for an `ack`; a further one is dropped (told only to the devices connected then). */
const MAX_LATER_FAILED = 50;
/** A reminder that found the inbox full is tried again this much later. */
const LATER_FULL_RETRY_MS = 5 * 60_000;

/**
 * KV "hot": everything an inbox needs on every wake, in one value (one row
 * read). Written whole whenever a part changes, which is as often as the
 * parts were written when each had a key of its own.
 */
interface Hot {
  /** Schema version of the tables (0: none yet). */
  v: number;
  /** The member this inbox belongs to (also in `meta`); null: never activated. */
  owner: string | null;
  /** Server settings from the registry, as last told. */
  cfg?: unknown;
  /** Who is turned away before a row is read. */
  gate?: Gate;
  /** Rows read on UTC day `day`, saved every 10,000. */
  reads?: { day: number; n: number };
  /** Exact number of stored messages, kept only while a limit could apply (see storedCount). */
  n?: number;
  /**
   * Only while an envelope is held (shared/src/sched.ts, "held mode"): when
   * the retention cleanup is due (ms; 0: nothing to clean up). The one alarm
   * may then come for a held envelope first, so the cleanup's time is kept
   * here. Not set: nothing is held, the alarm's own time is the cleanup's,
   * and no row is written for it (as before held envelopes existed).
   */
  cl?: number;
  /** Scheduled messages that failed for good and wait for an `ack` (rows at LATER_FAILED_AT). */
  lf?: number;
}
/** Small tables that are rewritten without a rowid (v8). Same columns as in ensureSchema. */
const SMALL_TABLES: [string, string][] = [
  ['meta', 'k TEXT PRIMARY KEY, v TEXT NOT NULL'],
  ['contacts', 'pub TEXT PRIMARY KEY, state TEXT NOT NULL'],
  // As it was at v8: `at` and `h` came with v19, added by ensureSchema.
  ['strangers', 'sender TEXT PRIMARY KEY, n INTEGER NOT NULL'],
  // As it was at v8 (rows are copied with SELECT *): `cur` came with v15, added by ensureSchema.
  ['devices', 'id TEXT PRIMARY KEY, added INTEGER NOT NULL, seen INTEGER NOT NULL'],
  ['push', 'device TEXT PRIMARY KEY, endpoint TEXT NOT NULL, last INTEGER NOT NULL'],
  ['blob_done', 'id TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (id, device)'],
];
/**
 * How many messages are stored is normally not counted at all: the insert
 * ordinals of the newest and the oldest row bound it (storedBound), and below
 * COUNT_FREE_BELOW no limit can apply. Only when the bound reaches that are the
 * rows counted. From HEAVY rows on, the exact total (and per-sender counts,
 * when needed) is then kept in KV, at one extra write per change, until it
 * falls below HEAVY again (or the bound says no limit can apply); a smaller
 * count (a few rows far apart) is kept in memory for the wake.
 */
const HEAVY = 100;
/** File bytes a stranger (not accepted yet) may have waiting in this inbox: one photo. */

/**
 * Hold-and-forward: a message is pushed live to the devices that are connected,
 * and the sender's request waits this long for their acks. Every device of the
 * inbox acked in time = nothing is ever written to SQLite. Otherwise it is
 * stored once, with who has it (`msgs.have`), for the devices that are offline
 * or didn't ack, and only then does the sender get its 202, so nothing can be lost.
 */
const LIVE_ACK_WAIT_MS = 1500;
/**
 * A device whose app is hidden (`away`) is waited for this long only: a hidden
 * desktop tab acks within milliseconds, a frozen phone never does.
 *
 * A socket that misses its wait, this one or the full one (a phone whose
 * screen locked with the app open is often frozen without having said
 * `away`), is not waited for again (`lag`) until it sends anything: messages
 * are stored at once and it is sent the stored copy.
 */
const AWAY_ACK_WAIT_MS = 500;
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

/** The biggest frame an app sends is an `rkeys` frame: up to MAX_RKEYS records of 1.75 KB (the ML-KEM key is most of it). */
const MAX_WS_FRAME_CHARS = 128 * 1024;
const MAX_DELIVERY_BATCH = 200;
/** Keep each delivery frame well under the WebSocket message limit. */
const MAX_DELIVERY_BYTES = 512 * 1024;
/**
 * How long an inbox trusts the registry's "is a member" answer. Kept in the
 * inbox's own storage, so a sleeping inbox doesn't ask again on every wake;
 * the registry tells every inbox at once when a member is removed.
 */
const MEMBER_CACHE_MS = 7 * DAY_MS;
/**
 * "Not a member" is trusted for a day only: nothing tells an inbox when
 * someone it turned away has become a member (again).
 */
const NOT_MEMBER_CACHE_MS = DAY_MS;
/** Rows a duplicate lookup may read (a few per retry, never the backlog). */
const DUP_SCAN_ROWS = 50;
/**
 * Device "last seen" is rewritten at most this often: it only decides when a
 * device is forgotten (days), so a day is exact enough. My other devices get
 * the exact time over their sockets on every connect (`devseen`).
 */
const DEVICE_SEEN_GRANULARITY_MS = DAY_MS;
/** After the admin saves the settings, each inbox's cleanup runs this soon (see configChanged). */
const CLEANUP_SOON_MS = 60_000;
/** Rotating-key lookups one member may make per minute at one inbox (the app needs one per contact and week at most). */
const KEY_LOOKUPS_PER_MINUTE = 20;
/** New membership certificates an owner may fetch a minute (GET /inbox/<key>/cert); a hello carries one anyway. */
const CERTS_PER_MINUTE = 6;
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

/**
 * A connect that is turned away for a reason with a known end (the inbox is
 * over its daily limit, too many connects this minute). A refused upgrade
 * carries nothing a browser shows the app, so the socket is taken and closed
 * at once with the wait as the reason: `wait <seconds>` (shared/src/wait.ts).
 * A plain pair, never handed to the Durable Object: no hibernation, no row.
 */
function refuseWs(waitS: number): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(1013, waitReason(waitS));
  return new Response(null, { status: 101, webSocket: pair[0] });
}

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

/** A `blobdone` frame from an app that doesn't say yet who uploaded the file (it does after a reload)? */
function staleDone(message: string): boolean {
  try {
    const o = JSON.parse(message) as { t?: unknown; id?: unknown; by?: unknown } | null;
    return o?.t === 'blobdone' && typeof o.id === 'string' && o.by === undefined;
  } catch {
    return false;
  }
}

/** An `rkeys` frame from an app that publishes keys without an ML-KEM key (a build from before hybrid sealing)? */
function staleRkeys(message: string): boolean {
  try {
    const o = JSON.parse(message) as { t?: unknown; keys?: unknown } | null;
    return o?.t === 'rkeys' && Array.isArray(o.keys) && o.keys.length > 0 && o.keys.length <= MAX_RKEYS && o.keys.every(rkeyWithoutPq);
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
  /** The DO's key-value store, counted by the meter like SQL (see meter.ts). */
  private kv: SyncKvStorage;
  private meter: Metered['flush'];
  /** Dev log only: rows counted after an event's flush (see meter.ts). */
  private meterTail: Metered['tail'];
  /** Runs a synchronous piece of work with its rows counted for a sender (null: for nobody). */
  private as: Metered['as'];
  /** Counts rows written outside SQL and KV (see setAlarm). */
  private wrote: Metered['wrote'];
  /** KV "hot", read once per wake. */
  private hot: Hot;
  /** The gate of `hot`, as sets. */
  private gateCache: { blk: Set<string>; day: number; over: Set<string> } | undefined;
  /** Server settings from the registry (admin-editable); defaults until known. */
  private cfgCache: ServerConfig | undefined;
  /** Rows read today (UTC), for the daily cap. Saved to KV every 10,000. */
  private reads: { day: number; n: number; saved: number } | undefined;
  /** Tables exist only after activation, so random ids leave no stored DO behind. */
  private hasSchema: boolean;

  // In-memory caches (rebuilt lazily after a wake; they save SQL rows read,
  // which the Free plan limits to 5 million per day).
  private devIds: Set<string> | undefined;
  /** Each device's connect cursor (loaded with `devIds`), and the highest of them. */
  private devCur = new Map<string, number>();
  private maxCur = 0;
  /** The owner's published rotating keys (KV "rk"), oldest first. */
  private rkCache: Rkey[] | undefined;
  /** Exact stored count, when it had to be counted this wake or is kept in `hot.n`. Otherwise the ords bound it. */
  private total: number | undefined;
  /** The newest stored row (its seq and ord) and the oldest row's ord, read once per wake and kept up on inserts. */
  private edge: { any: boolean; seq: number; last: number; first: number } | undefined;
  /** Last seq handed out (seqs are time-based, so they keep rising across wakes). */
  private lastSeq = 0;
  /** seq of messages stored during this wake, by "<sender> <id>" (late acks, duplicates). */
  private seqOf = new Map<string, number>();
  /** When this instance woke: anything stored before is not in `seqOf`. */
  private readonly wokeAt = Date.now();
  private blobBytes: number | undefined;
  /** An alarm is set that runs by the cleanup's time (`hot.cl`): nothing more to ask or set for it this wake. */
  private alarmSet = false;
  /** Held envelopes being delivered right now, by "<recipient> <id>": a `del` for one of them comes too late. */
  private firing = new Set<string>();
  /** Dev log (DEV_MODE): one line per alarm run. */
  private readonly dev: boolean;
  /**
   * Live deliveries waiting for acks, by "<sender> <id>". `ack`: a device has
   * it. `drop`: a device's last socket closed, its ack won't come.
   */
  private inflight = new Map<string, { ack: (device: string, quiet: boolean) => void; drop: (device: string) => void }>();
  /** Live deliveries still being decided (held, then maybe stored), by "<sender> <id>". */
  private accepting = new Map<string, Promise<number>>();
  private members = new Map<string, { ok: boolean; exp: number }>();
  /**
   * When each device was last pushed (a message's push), in memory only: a
   * second message within PUSH_MIN_GAP_MS pushes nothing. Forgotten when the
   * inbox sleeps (about 10 s idle), when the gap is nearly over anyway; the
   * push service replaces an undelivered push by the next one (`Topic`).
   */
  private pushed = new Map<string, number>();
  private rates = new Map<string, { win: number; n: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const m = meteredSql(ctx.storage.sql, ctx.storage.kv, env);
    this.sql = m.sql;
    this.kv = m.kv;
    this.meter = m.flush;
    this.meterTail = m.tail;
    this.as = m.as;
    this.wrote = m.wrote;
    this.dev = String(env.DEV_MODE) === '1';
    // Dev log: one line per start of an instance (cold start or back from
    // hibernation), with the start of the DO's id (not the member's key) to
    // tell inboxes apart.
    queueMicrotask(() => this.meter('inbox:wake', `id=${ctx.id.toString().slice(0, 6)}`));
    this.hot = this.kv.get<Hot>('hot') ?? { v: 0, owner: null };
    if (this.hot.v >= SCHEMA_VERSION) {
      this.hasSchema = true;
    } else {
      // First wake after an upgrade (or never activated): look once.
      // Before v15 the version had a key of its own.
      const v = this.hot.v || (this.kv.get<number>('schema') ?? 0);
      this.hasSchema =
        this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
      if (this.hasSchema) this.ensureSchema(v, true);
    }
    // Keepalive pings are answered without waking the DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /** `existed`: the tables were there already (an upgrade), not a new inbox. */
  private ensureSchema(from = 0, existed = false): void {
    this.hasSchema = true;
    // v10: the persisted counts could drift upward (acks right after a wake
    // weren't subtracted) and now mean "not received by any device": forget
    // them, they are rebuilt on demand.
    if (from < 10) {
      this.kv.delete('n');
      for (const [k] of this.kv.list({ prefix: 'c:' })) this.kv.delete(k);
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
    if (msgCols.length && !msgCols.some((c) => c.name === 'seq')) this.sql.exec('DROP TABLE msgs');
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
      -- seq = arrival time in microseconds (+1 on ties): insert order, and expiry by range.
      CREATE TABLE IF NOT EXISTS msgs (
        seq INTEGER PRIMARY KEY, sender TEXT NOT NULL, id TEXT NOT NULL, env TEXT NOT NULL,
        -- v15: insert ordinal, the newest row's + 1 (0: a row from before). Bounds the count: see storedBound.
        ord INTEGER NOT NULL DEFAULT 0,
        -- v16: the devices that have this message, their ids joined by a space ('': none yet).
        -- The row is deleted when every current device is listed (shared/src/stored.ts).
        have TEXT NOT NULL DEFAULT ''
      ) WITHOUT ROWID;
      -- The owner's accept/block list, mirrored from the client.
      CREATE TABLE IF NOT EXISTS contacts (pub TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
      -- Messages accepted from each stranger so far (reset on accept).
      -- v19: at: when the last one was kept (a row goes STRANGER_KEEP_DAYS after it).
      -- h: the key of the friend server the stranger came through ('': this server).
      CREATE TABLE IF NOT EXISTS strangers (
        sender TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL DEFAULT 0, h TEXT NOT NULL DEFAULT ''
      ) WITHOUT ROWID;
      -- Encrypted media chunks, deleted after the owner has the whole file.
      -- No index on created (v16): only the daily clean-up asks by age, and it reads one row per chunk for that.
      CREATE TABLE IF NOT EXISTS blobs (
        id TEXT NOT NULL, idx INTEGER NOT NULL, sender TEXT NOT NULL, total INTEGER NOT NULL,
        size INTEGER NOT NULL, created INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (id, idx)
      );
      -- Devices of the owner (same key). Messages stay until every device acked.
      -- v15: cur: the device has acked every stored message up to this seq (its connect starts after it).
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, added INTEGER NOT NULL, seen INTEGER NOT NULL, cur INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      -- The devices that have a file, while it is kept (for a file only the owner reads, the last device's row is never written).
      CREATE TABLE IF NOT EXISTS blob_done (id TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (id, device)) WITHOUT ROWID;
      -- v11: readers of a file the owner uploaded here for a group (shared upload), and
      -- which of its chunks each was given (bits). No rows: a file only the owner reads.
      CREATE TABLE IF NOT EXISTS blob_share (id TEXT NOT NULL, reader TEXT NOT NULL, got INTEGER NOT NULL, PRIMARY KEY (id, reader)) WITHOUT ROWID;
      -- One Web Push subscription per device. v14: p256dh, auth: its public key and auth secret
      -- (base64url), for the one push with a payload, a call ringing (NULL: a row from before).
      -- v17: origin: the app address the device subscribed from, the contact a push names
      -- (NULL: a row from before, until that device connects again).
      CREATE TABLE IF NOT EXISTS push (
        device TEXT PRIMARY KEY, endpoint TEXT NOT NULL, last INTEGER NOT NULL, p256dh TEXT, auth TEXT, origin TEXT
      ) WITHOUT ROWID;
      -- v9: devices forgotten by another device of the owner. They are turned away
      -- on connect (close 4003). Kept GONE_KEEP_DAYS.
      -- v13: ts, sig: the statement signed by the owner's key that the device was
      -- forgotten (shared/src/devices.ts); the app wipes itself only for that. NULL: forgotten
      -- by the panic PIN (that device wiped itself already; nobody signed anything).
      CREATE TABLE IF NOT EXISTS gone (id TEXT PRIMARY KEY, at INTEGER NOT NULL, ts INTEGER, sig TEXT) WITHOUT ROWID;
      -- Single-use nonces of the signed app-lock changes (POST .../lock: set, panic PIN, remove), so a
      -- captured request cannot be sent again. A connect stores none (its socket answers a challenge).
      -- No rowid and no index: one write per change; the few live rows are scanned to expire.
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
      -- v18: envelopes the owner's app sealed and signed for later (shared/src/sched.ts): held until at,
      -- then delivered. dest: the recipient (the owner: a reminder). h, hk: the recipient's server, if another one.
      -- tries: failed hand-overs so far. s: 0, or the status a scheduled message failed with (then at is
      -- LATER_FAILED_AT and env is ''). Due rows are a range on the key: no index, no scan.
      CREATE TABLE IF NOT EXISTS later (
        at INTEGER NOT NULL, dest TEXT NOT NULL, id TEXT NOT NULL, env TEXT NOT NULL, h TEXT, hk TEXT,
        tries INTEGER NOT NULL DEFAULT 0, s INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (at, dest, id)
      ) WITHOUT ROWID;
    `);
    // v14: the token columns of `locks`, the key columns of `push`, and the block list outside the tables.
    const cols = (table: string) => this.sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((c) => c.name);
    if (from < 14) {
      if (!cols('locks').includes('tok')) {
        this.sql.exec('ALTER TABLE locks ADD COLUMN tok TEXT');
        this.sql.exec('ALTER TABLE locks ADD COLUMN next TEXT');
      }
      if (!cols('push').includes('p256dh')) {
        this.sql.exec('ALTER TABLE push ADD COLUMN p256dh TEXT');
        this.sql.exec('ALTER TABLE push ADD COLUMN auth TEXT');
      }
      const blk = this.sql.exec<{ pub: string }>("SELECT pub FROM contacts WHERE state = 'blocked'").toArray().map((r) => r.pub);
      if (blk.length) this.kv.put('gate', { blk, day: 0, over: [] } satisfies Gate);
    }
    // v13: the proof columns of `gone`. Rows from before have none (those devices are turned away, not wiped).
    if (from < 13 && !this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('gone')").toArray().some((c) => c.name === 'sig')) {
      this.sql.exec('ALTER TABLE gone ADD COLUMN ts INTEGER');
      this.sql.exec('ALTER TABLE gone ADD COLUMN sig TEXT');
    }
    // v15: the ordinal of `msgs` and the cursor of `devices` (rows from before: 0), and what
    // every wake reads (version, owner, settings, gate, read count, stored count) in one KV value.
    if (from < 15) {
      if (!cols('msgs').includes('ord')) this.sql.exec('ALTER TABLE msgs ADD COLUMN ord INTEGER NOT NULL DEFAULT 0');
      if (!cols('devices').includes('cur')) this.sql.exec('ALTER TABLE devices ADD COLUMN cur INTEGER NOT NULL DEFAULT 0');
      /** A value from its old key, which goes. */
      const old = <T>(k: string): T | undefined => {
        const val = this.kv.get<T>(k);
        if (val !== undefined) this.kv.delete(k);
        return val;
      };
      this.hot.owner = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'owner'").toArray()[0]?.v ?? null;
      const cfg = old<unknown>('cfg');
      if (cfg !== undefined) this.hot.cfg = cfg;
      const gate = old<Gate>('gate');
      if (gate !== undefined) this.hot.gate = gate;
      const reads = old<{ day: number; n: number }>('reads');
      if (reads !== undefined) this.hot.reads = reads;
      // The count kept so far is exact (it was kept from HEAVY rows on).
      const n = old<number>('n');
      if (n !== undefined) this.hot.n = n;
      old<number>('schema');
      this.cfgCache = this.gateCache = this.reads = undefined;
    }
    // v16: who has a stored message is written in its own row (`msgs.have`). The `acks` table goes:
    // its rows are folded in once (only devices the inbox still knows). And `blobs` loses its index on `created`.
    if (from < 16) {
      if (!cols('msgs').includes('have')) this.sql.exec("ALTER TABLE msgs ADD COLUMN have TEXT NOT NULL DEFAULT ''");
      if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'acks'").toArray().length) {
        this.sql.exec(
          `UPDATE msgs SET have = COALESCE(
             (SELECT group_concat(a.device, ' ') FROM acks a JOIN devices d ON d.id = a.device WHERE a.seq = msgs.seq), '')
           WHERE seq IN (SELECT seq FROM acks)`,
        );
        this.sql.exec('DROP TABLE acks');
      }
      this.sql.exec('DROP INDEX IF EXISTS blobs_created');
    }
    // v17: the address a push subscription came from (`push.origin`). Rows from before have none:
    // the device's next connect fills it in, with the subscription it sends anyway.
    if (from < 17 && !cols('push').includes('origin')) this.sql.exec('ALTER TABLE push ADD COLUMN origin TEXT');
    // (v18 needs nothing more: an inbox from before holds no envelope, so its alarm is the cleanup's, as it was.)
    // v19: `strangers.at` and `strangers.h`. Rows from before count as written to now (they go
    // STRANGER_KEEP_DAYS from here) and as from this server.
    if (from < 19 && !cols('strangers').includes('at')) {
      this.sql.exec('ALTER TABLE strangers ADD COLUMN at INTEGER NOT NULL DEFAULT 0');
      this.sql.exec("ALTER TABLE strangers ADD COLUMN h TEXT NOT NULL DEFAULT ''");
      this.sql.exec('UPDATE strangers SET at = ?', Date.now());
    }
    void existed;
    this.hot.v = SCHEMA_VERSION;
    this.saveHot();
  }

  private saveHot(): void {
    this.kv.put('hot', this.hot);
  }

  /** Forget cached counts after bulk deletes. */
  private invalidate(): void {
    this.devIds = undefined;
    this.total = undefined;
    this.edge = undefined;
    // Bulk deletes: drop the kept counts too; they are rebuilt on demand.
    if (this.hot.n !== undefined) this.dropHeavy();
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
    this.hot = { v: 0, owner: null };
    this.rkCache = undefined;
    this.gateCache = undefined;
    this.cfgCache = undefined;
    this.reads = undefined;
    this.alarmSet = false;
    this.firing.clear();
    this.invalidate();
  }

  /**
   * Is `pub` a current member? Memory first, then this inbox's storage (it
   * survives sleep), then the registry. One registry call per sender and
   * week at most (per day for someone who is no member); removals reach us
   * right away through `forgetMember`.
   */
  private async memberOk(pub: string): Promise<boolean> {
    const now = Date.now();
    const hit = this.members.get(pub);
    if (hit && hit.exp > now) return hit.ok;
    if (this.members.size > 1000) this.members.clear();
    const saved = this.hasSchema ? this.kv.get<{ ok: boolean; exp: number }>(`mem:${pub}`) : undefined;
    if (saved && saved.exp > now && saved.exp <= now + MEMBER_CACHE_MS) {
      this.members.set(pub, saved);
      return saved.ok;
    }
    const reg = this.env.REGISTRY.get(this.env.REGISTRY.idFromName('registry'));
    const { ok, cfg } = await reg.memberCheck(pub);
    this.setCfg(cfg);
    const entry = { ok, exp: now + (ok ? MEMBER_CACHE_MS : NOT_MEMBER_CACHE_MS) };
    this.members.set(pub, entry);
    if (this.hasSchema) this.kv.put(`mem:${pub}`, entry);
    return ok;
  }

  /** RPC from the registry: `pub` was removed (or deleted their account). */
  async forgetMember(pub: string): Promise<void> {
    this.members.set(pub, { ok: false, exp: Date.now() + NOT_MEMBER_CACHE_MS });
    if (this.hasSchema) this.kv.delete(`mem:${pub}`);
  }

  /**
   * RPC from the registry: the admin saved the server settings. The cleanup
   * runs within a minute: its alarm was set by the old settings (a shorter
   * retention or "forget a device after" would otherwise wait for the date
   * the longer one gave). Every save comes here, changed or not, so saving
   * again is also how an admin gets a cleanup now.
   */
  async configChanged(cfg: ServerConfig): Promise<void> {
    if (!this.hasSchema) return;
    this.setCfg(cfg);
    await this.cleanupBy(Date.now() + CLEANUP_SOON_MS, true);
  }

  /**
   * RPC from the registry, for the admin's Usage card: what this inbox holds.
   * Only sizes, counts and one time: no sender, no id, nothing of a message.
   * Reads one row per stored message and file chunk, and the device list.
   */
  async storeReport(): Promise<InboxStore> {
    const db = this.ctx.storage.sql.databaseSize;
    if (!this.hasSchema) return { db, msgs: 0, msgBytes: 0, files: 0, fileBytes: 0, oldest: 0, idle: 0, idleDays: 0 };
    const now = Date.now();
    const m = this.sql.exec<{ n: number; b: number | null; t: number | null }>('SELECT COUNT(*) AS n, SUM(LENGTH(env)) AS b, MIN(seq) / 1000 AS t FROM msgs').one();
    const f = this.sql.exec<{ n: number; b: number | null; t: number | null }>('SELECT COUNT(DISTINCT id) AS n, SUM(size) AS b, MIN(created) AS t FROM blobs').one();
    // "seen" is only written on connect: a device online now is not idle, however old its "seen".
    const online = new Set(this.sockets().map((ws) => this.deviceOf(ws)));
    // (The same rows as before the days were reported: `seen` comes with each, nothing more is read.)
    const away = this.sql
      .exec<{ id: string; seen: number }>('SELECT id, seen FROM devices WHERE seen < ?', now - STORE_IDLE_DAYS * DAY_MS)
      .toArray()
      .filter((d) => !online.has(d.id));
    const idle = away.length;
    const idleDays = idle ? Math.floor((now - Math.min(...away.map((d) => d.seen))) / DAY_MS) : 0;
    const oldest = Math.min(m.t ?? Infinity, f.t ?? Infinity);
    // Held envelopes (reminders, scheduled messages) count with the messages kept: they are sealed envelopes waiting here.
    const l = this.sql.exec<{ n: number; b: number | null }>('SELECT COUNT(*) AS n, SUM(LENGTH(env)) AS b FROM later').one();
    return { db, msgs: m.n + l.n, msgBytes: (m.b ?? 0) + (l.b ?? 0), files: f.n, fileBytes: f.b ?? 0, oldest: Number.isFinite(oldest) ? Math.floor(oldest) : 0, idle, idleDays };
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
      const saved = this.kv.get<{ win: number; n: number }>(`rate:${key}`);
      r = saved && saved.win === win ? { win, n: saved.n } : { win, n: 0 };
      if (this.rates.size > 1000) this.rates.clear();
      this.rates.set(key, r);
    }
    if (r.n >= limit) return false;
    r.n++;
    if (r.n === Math.ceil(limit / 2) || r.n === Math.ceil((limit * 3) / 4) || r.n === limit) {
      this.kv.put(`rate:${key}`, { win, n: r.n });
    }
    return true;
  }

  private contactState(pub: string): string | undefined {
    return this.sql.exec<{ state: string }>('SELECT state FROM contacts WHERE pub = ?', pub).toArray()[0]?.state;
  }

  /** Sets the alarm: one row written, as Cloudflare bills it (the meter is told). */
  private async setAlarm(at: number): Promise<void> {
    this.wrote();
    await this.ctx.storage.setAlarm(at);
  }

  /** Makes sure the alarm runs by `at` (an alarm already set for later is moved up). */
  private async alarmBy(at: number): Promise<void> {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.setAlarm(at);
  }

  /**
   * The retention cleanup has to run by `at`. Without `move`: only if no
   * cleanup waits yet (something was stored; a time already set is sooner or
   * as good). With `move`: also brought forward (new settings, a shared
   * file's grace time). Everything that sets the alarm for the cleanup comes
   * through here.
   *
   * While nothing is held (`hot.cl` undefined) the alarm is the cleanup's
   * alone, as before held envelopes existed: its time is the cleanup's time
   * and no row is written for it. In held mode the cleanup's time is kept in
   * `hot.cl`, since the alarm may come for a held envelope first.
   */
  private async cleanupBy(at: number, move = false): Promise<void> {
    const cl = this.hot.cl;
    if (cl === undefined) {
      if (!move && this.alarmSet) return;
      const cur = await this.ctx.storage.getAlarm();
      // (Held mode may have begun while that was asked: then it is kept there, below.)
      if (this.hot.cl === undefined) {
        if (cur === null || (move && cur > at)) await this.setAlarm(at);
        this.alarmSet = true;
        return;
      }
    }
    const kept = this.hot.cl ?? SCHED_NO_CLEANUP;
    if (kept !== SCHED_NO_CLEANUP && !(move && kept > at)) return; // a cleanup waits already, soon enough (an alarm for it, or sooner, is set)
    this.hot.cl = at;
    this.saveHot();
    await this.alarmBy(at);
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
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    const body = await readBytesCapped(req, MAX_CHUNK_BODY);
    if (body === null) return text(413);
    if (body.length < 17) return text(400);
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
    return this.takeChunk(inbox, id, idx, total, from, ts, sig, hash, body, req.headers.get(H_READERS), req.headers.get(MEMBER_HEADER), null);
  }

  /**
   * RPC from the Worker (worker/src/fed.ts): one chunk of a file for this
   * inbox's owner, passed on by another server for one of its members. The
   * Worker has checked that server (on the admin's list, its signature over
   * the chunk's hash, its member's certificate) and made the hash; here the
   * per-server limits, the member's own signature on the chunk, and
   * everything a local upload goes through except this server's membership
   * check. The file is stored here like any other and downloaded by the
   * owner from this server. Someone the owner has not accepted may send no
   * file from another server.
   */
  async fedBlob(
    inbox: string, id: string, idx: number, total: number, from: string, ts: number, sig: string, hash: string, body: Uint8Array,
    peer: FedFrom,
  ): Promise<Response> {
    try {
      if (!this.hasSchema) return text(202); // no such inbox: the usual answer, nothing written
      const now = Date.now();
      if (this.overReadCap()) return text(503, 'This inbox reached its daily limit. It works again after 00:00 UTC.', untilMidnight(now));
      if (!PUBKEY_RE.test(from) || !SIG_RE.test(sig) || !BLOB_ID_RE.test(id) || !Number.isInteger(ts) || !Number.isInteger(idx) || !Number.isInteger(total)) return text(400);
      const maxChunks = Math.min(MAX_CHUNKS, Math.ceil((this.cfg().maxFileMB * MB) / CHUNK_BYTES));
      if (total < 1 || total > maxChunks || idx < 0 || idx >= total) return text(total > maxChunks ? 413 : 400);
      if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
      if (body.length < 17 || body.length > MAX_CHUNK_BODY) return text(body.length > MAX_CHUNK_BODY ? 413 : 400);
      const over = this.fedChunkLimit(peer.key, body.length);
      if (over) return over;
      return await this.takeChunk(inbox, id, idx, total, from, ts, sig, hash, body, null, null, peer);
    } finally {
      this.settle('inbox:fedblob');
    }
  }

  /** The per-server limits for file chunks into this inbox (in memory, like `fedLimit`). Null: go on. */
  private fedChunkLimit(serverKey: string, bytes: number): Response | null {
    const now = Date.now();
    if (this.fedOver(`fedb:${serverKey}`)) return text(429, '', untilMidnight(now));
    if (!this.rateOk(`fedblob:${serverKey}`, FED_CHUNKS_PER_MINUTE_PER_INBOX)) return text(429, '', untilNextMinute(now));
    if (!fedCount(this.fedBytes, serverKey, FED_BLOB_BYTES_PER_DAY_PER_INBOX, now, DAY_MS, 50, bytes)) {
      this.fedOverSet(`fedb:${serverKey}`);
      return text(429, '', untilMidnight(now));
    }
    return null;
  }

  /**
   * A friend server that reached a daily limit of this inbox stays over it
   * for the rest of the UTC day, also after the inbox slept: it is put on
   * the gate's `over` list (the one for senders past their budget, part of
   * what every wake reads anyway) under a name no sender's key can have.
   * One write per server and day, and only when a limit was reached: the
   * counts themselves stay in memory, no row is written for an ordinary request.
   */
  private fedOver(tag: string): boolean {
    const g = this.gate();
    return g.day === utcDay() && g.over.has(tag);
  }

  private fedOverSet(tag: string): void {
    if (!this.hasSchema) return;
    const g = this.gate();
    const day = utcDay();
    if (g.day !== day) {
      g.day = day;
      g.over.clear();
    }
    if (g.over.has(tag)) return;
    g.over.add(tag);
    this.saveGate();
  }

  /** File bytes one friend server sent to this inbox today (UTC), in memory. */
  private fedBytes = new Map<string, { win: number; n: number }>();

  /**
   * One chunk, from a member of this server (`cert`) or passed on by another
   * server (`remote`, checked by the Worker). `hash`: SHA-256 of `body`.
   */
  private async takeChunk(
    inbox: string, id: string, idx: number, total: number, from: string, ts: number, sig: string, hash: string, body: Uint8Array,
    readersRaw: string | null, cert: string | null, remote: FedFrom | null,
  ): Promise<Response> {
    const now = Date.now();
    // Readers: at most MAX_BLOB_READERS different keys, and only on the owner's own upload.
    const readers = parseReaders(readersRaw, inbox);
    if (readers === null || (readers && from !== inbox)) return text(400);
    // Nobody uploads into an inbox as its owner through another server.
    if (remote && from === inbox) return text(400);
    const signed = readers ? blobSharePutSigningBytes(inbox, id, idx, total, ts, hash, readers) : blobPutSigningBytes(inbox, id, idx, total, ts, hash);
    if (!(await verifyEd25519(from, sig, signed))) return text(401, '', WAIT_AUTH_S);
    if (!remote) {
      const noCert = await certRefused(this.env, from, cert);
      if (noCert) return noCert;
    }
    // Blocked by the owner, or past today's read budget: turned away before a row is read.
    // Blocked gets the same answer as a stored chunk: blocked senders learn nothing.
    const gate = this.gateFor(from, inbox);
    if (gate === 'blocked') return text(202);
    if (gate === 'over') return text(429, OVER_BUDGET, untilMidnight(now));
    const who = from === inbox ? null : from;
    if (this.as(who, () => this.owner()) !== inbox) return text(202); // inactive inbox: write nothing
    // Removed or deleted: dropped with the usual answer, so an ex-member can't
    // tell active accounts from inactive ones (audit L7). (Someone on another server is no
    // member here: their own server vouched for them, and the Worker checked that.)
    if (!remote && !(await this.memberOk(from))) return text(202);
    if (!this.rateOk(`blob:${from}`, BLOB_RATE_PER_MINUTE)) return text(429, '', untilNextMinute(Date.now()));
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
      // From another server only an accepted contact, or a member of one of the owner's groups (their copy of
      // a file in that group), may send files: a stranger there gets no file budget at all.
      const senderCap =
        from === inbox ? MAX_BLOB_BYTES_TOTAL : state === 'accepted' || state === 'group' ? MAX_BLOB_BYTES_PER_SENDER : remote ? 0 : this.cfg().strangerFileMB * MB;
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
    if (stored) await this.cleanupBy(now + this.retention());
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
    if (Math.abs(Date.now() - ts) > AUTH_SKEW_MS) return stale(Date.now());
    const from = req.headers.get(H_FROM);
    if (from !== null && from !== inbox) return this.readerGet(req, inbox, from, id, idx, ts, nonce, sig);
    if (!(await verifyEd25519(inbox, sig, blobGetSigningBytes(inbox, id, idx, ts, nonce)))) return text(401, '', WAIT_AUTH_S);
    if (this.owner() !== inbox) return text(401, '', WAIT_AUTH_S);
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
    if (!(await verifyEd25519(from, sig, blobGetSigningBytes(inbox, id, idx, ts, nonce)))) return text(401, '', WAIT_AUTH_S);
    const noCert = await certRefused(this.env, from, req.headers.get(MEMBER_HEADER));
    if (noCert) return noCert;
    // Past today's read budget: turned away before a row is read.
    if (this.gateFor(from, inbox) === 'over') return text(429, OVER_BUDGET, untilMidnight(Date.now()));
    // The reader list first (one row): only a real reader can make this inbox ask the registry about them.
    const share = this.as(from, () =>
      this.owner() !== inbox ? undefined : this.sql.exec<{ got: number }>('SELECT got FROM blob_share WHERE id = ? AND reader = ?', id, from).toArray()[0],
    );
    if (!share) return text(404);
    if (!(await this.memberOk(from))) return text(404);
    if (!this.rateOk(`bget:${from}`, BLOB_RATE_PER_MINUTE)) return text(429, '', untilNextMinute(Date.now()));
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
    return this.kv.get<Record<string, number>>('bdrop') ?? {};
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
    this.kv.put('bdrop', drops);
    await this.cleanupBy(at, true);
  }

  /** RPC from the registry when an invite (or the bootstrap) is redeemed. */
  async activate(pub: string): Promise<void> {
    if (!PUBKEY_RE.test(pub)) throw new Error('bad pub');
    const current = this.owner();
    if (current && current !== pub) throw new Error('inbox owned by another key');
    if (!this.hasSchema) this.ensureSchema();
    if (current === pub) return;
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('owner', ?)", pub);
    this.hot.owner = pub;
    this.saveHot();
  }

  /** The member this inbox belongs to, or null if never activated. */
  private owner(): string | null {
    return this.hasSchema ? this.hot.owner : null;
  }

  async fetch(req: Request): Promise<Response> {
    // Daily read cap: a runaway inbox stops itself, never the whole app.
    // The answer says for how long (to 00:00 UTC), so no app asks again before that.
    if (this.overReadCap()) {
      const wait = untilMidnight(Date.now());
      // A connect can't carry a header the browser shows the app: the wait goes in a close (see refuseWs).
      if (req.headers.get('Upgrade')?.toLowerCase() === 'websocket' && req.method === 'GET' && new URL(req.url).pathname.endsWith('/ws')) return refuseWs(wait);
      return text(503, 'This inbox reached its daily limit. It works again after 00:00 UTC.', wait);
    }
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
    // The cap's and the budgets' own KV work above, in the dev log.
    this.meterTail(`${label}+settle`);
  }

  // ---------- Turned away before a row is read: blocked senders, senders past their budget ----------

  private gate(): { blk: Set<string>; day: number; over: Set<string> } {
    if (!this.gateCache) {
      const g = this.hot.gate;
      this.gateCache = { blk: new Set(g?.blk), day: g?.day ?? 0, over: new Set(g?.over) };
    }
    return this.gateCache;
  }

  private saveGate(): void {
    const g = this.gate();
    this.hot.gate = { blk: [...g.blk], day: g.day, over: [...g.over] };
    this.saveHot();
  }

  /**
   * Asked before anything is read for `from`'s request. `blocked`: on the
   * owner's block list. `over`: past today's read budget. Costs no row (the
   * gate is part of what every wake reads). The owner's own requests are never limited.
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
    if (!this.hasSchema || who === this.hot.owner) return;
    const budget = senderBudget(this.cfg());
    const add = budgetCharge(rows, budgetStep(budget), rand01());
    if (!add) return;
    const day = utcDay();
    const saved = this.kv.get<{ day: number; n: number }>(`sr:${who}`);
    const n = (saved && saved.day === day ? saved.n : 0) + add;
    this.kv.put(`sr:${who}`, { day, n });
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
    this.cfgCache ??= parseConfig(this.hot.cfg ?? {});
    return this.cfgCache;
  }

  /** New settings came with a membership check: keep them (KV only when they changed). */
  private setCfg(cfg: ServerConfig): void {
    const next = parseConfig(cfg);
    if (JSON.stringify(next) === JSON.stringify(this.cfg())) return;
    this.cfgCache = next;
    this.hot.cfg = next;
    this.saveHot();
  }

  private today(): { day: number; n: number; saved: number } {
    const day = Math.floor(Date.now() / 86_400_000);
    if (!this.reads || this.reads.day !== day) {
      const saved = this.hot.reads;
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
      this.hot.reads = { day: r.day, n: r.n };
      this.saveHot();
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
    if (route.action === 'cert') return this.handleCert(req, route.inbox);
    if (route.action === 'blob') {
      if (req.method === 'PUT') return this.handleBlobPut(req, url, route.inbox, route.blobId, route.idx);
      if (req.method === 'GET') return this.handleBlobGet(req, route.inbox, route.blobId, route.idx);
      return text(405);
    }
    return this.handleSend(req, route.inbox);
  }

  // ---------- WebSocket: the owner of this inbox connects ----------

  /**
   * The connect. A signed URL (inbox, Origin, time, device) gets a socket and
   * a random challenge, nothing more: nothing is read from the tables and
   * nothing is written (no single-use nonce is stored, which cost two rows
   * per connect). The socket becomes a device's socket when the challenge
   * comes back signed (onAuth). A copied URL is good for AUTH_SKEW_MS, but
   * whoever has no key gets one random number for it.
   */
  private async handleWs(req: Request, url: URL, inbox: string): Promise<Response> {
    if (req.method !== 'GET') return text(405);
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return text(426);

    const origin = req.headers.get('Origin') ?? '';
    // ALLOWED_ORIGINS set: only those addresses. Not set: only the address this request came to.
    // No Origin at all is never let in (shared/src/origin.ts).
    if (!originAllowed(origin, this.env.ALLOWED_ORIGINS as string | undefined, url.origin)) return text(403, '', WAIT_AUTH_S);
    const tsRaw = url.searchParams.get('ts') ?? '';
    const sig = url.searchParams.get('s') ?? '';
    if (!/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig)) return text(401);
    const ts = Number(tsRaw);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    const device = url.searchParams.get('d') ?? '';
    if (!DEVICE_RE.test(device)) return text(400); // every app sends its device id

    // (A plain 401, not a socket closed with a wait: the app tells it from "no network" another way, see lib/inbox.ts `refusedConnect`.)
    if (!(await verifyEd25519(inbox, sig, authSigningBytes(inbox, origin, ts, device)))) return text(401, '', WAIT_AUTH_S);
    if (this.owner() !== inbox) return text(401, '', WAIT_AUTH_S); // not a member (yet)
    // Each connect costs requests: a reconnect loop can't burn the quota.
    // Counted only after the signature, so strangers without the key can't
    // use up the owner's connects. Over the limit: told to wait for the next
    // minute (see refuseWs), nothing written.
    if (!this.rateOk('connect', this.cfg().connectsPerMinute)) return refuseWs(untilNextMinute(now));

    // Sockets that never answered their challenge go (they hold nothing but a place in the list).
    for (const old of this.ctx.getWebSockets()) {
      const att = old.deserializeAttachment() as Attachment | null;
      if (att?.ch === undefined || now - att.since <= CHALLENGE_WAIT_MS) continue;
      try {
        old.close(CLOSE_AUTH, 'auth late');
      } catch {
        // closing
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    // In the attachment (it survives hibernation and costs no row): the socket is nobody's until this is answered.
    const ch = toB64url(randomBytes(32));
    server.serializeAttachment({ inbox, since: now, device, ch, o: origin } satisfies Attachment);
    server.send(JSON.stringify({ t: 'challenge', c: ch } satisfies ServerFrame));
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * A frame on a socket that has not answered its challenge. Only the right
   * answer, in time, is taken: the socket then becomes its device's (the
   * rest of what a connect does). Anything else closes it: another frame, a
   * wrong signature, an answer after CHALLENGE_WAIT_MS, a second frame while
   * the first is checked.
   */
  private async onAuth(ws: WebSocket, att: Attachment, message: string | ArrayBuffer): Promise<void> {
    const refuse = (reason: string) => {
      try {
        ws.close(CLOSE_AUTH, reason);
      } catch {
        // closing
      }
    };
    if (!this.hasSchema) return void ws.close(4001, 'account removed');
    const frame = typeof message === 'string' && message.length <= 256 ? parseClientFrame(message) : null;
    if (!frame || frame.t !== 'auth' || !att.ch) return refuse('auth first');
    const now = Date.now();
    if (now - att.since > CHALLENGE_WAIT_MS) return refuse('auth late');
    const { ch, o, ...rest } = att;
    // One answer per challenge: while it is checked the socket takes nothing more.
    ws.serializeAttachment({ ...att, ch: '' } satisfies Attachment);
    if (!(await verifyEd25519(att.inbox, frame.s, challengeSigningBytes(att.inbox, o ?? '', att.device, ch)))) return refuse('auth');
    if (this.owner() !== att.inbox) return void ws.close(4001, 'account removed'); // removed meanwhile
    if (ws.readyState !== WebSocket.READY_STATE_OPEN) return;
    const device = att.device;

    const gone = this.sql.exec<{ ts: number | null; sig: string | null }>('SELECT ts, sig FROM gone WHERE id = ?', device).toArray()[0];
    if (gone) {
      // Forgotten by another device: tell it, write nothing.
      // With the owner's signed statement, if there is one: only that makes the app wipe itself.
      if (gone.ts !== null && gone.sig !== null) ws.send(JSON.stringify({ t: 'unlinked', id: device, ts: gone.ts, sig: gone.sig } satisfies ServerFrame));
      ws.close(4003, 'device forgotten');
      return;
    }
    // One row for a new device, and for a known one at most once a day.
    const up = this.sql.exec(
      `INSERT INTO devices (id, added, seen) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET seen = excluded.seen WHERE devices.seen < excluded.seen - ?`,
      device, now, now, DEVICE_SEEN_GRANULARITY_MS,
    );
    if (up.rowsWritten) this.devIds = undefined;

    // From here on it is the device's socket (survives hibernation).
    ws.serializeAttachment({ ...rest, since: now, ...(o ? { o } : {}) } satisfies Attachment);
    // A membership certificate for the next 7 days goes with every hello: this inbox exists,
    // so its owner is a member (a removed member's inbox is wiped). Signed here, from the
    // server's key: no registry call, nothing read, nothing written.
    const cert = await issueCert(this.env, att.inbox, now).catch(() => '');
    // The server's public key goes along (the one that signed the certificate; derived already, nothing read).
    this.sk ??= await serverKey(this.env).then((k) => k.pub, () => undefined);
    if (ws.readyState !== WebSocket.READY_STATE_OPEN || this.owner() !== att.inbox) return;
    ws.send(JSON.stringify(this.hello(device, cert)));
    // My other open devices hold a list that calls it away, with a "last seen" up to a day old:
    // told over their sockets on every connect, from memory. Nothing is read or written for it.
    const seen = JSON.stringify({ t: 'devseen', id: device, seen: now } satisfies ServerFrame);
    for (const s of this.sockets()) {
      if (this.deviceOf(s) === device) continue;
      try {
        s.send(seen);
      } catch {
        // closing
      }
    }
    this.deliverPending(ws, device);
    // Scheduled messages that failed for good: told on every connect until a device says it saw them.
    if (this.hot.lf) this.tellFailed(ws);
  }

  /** This server's public key (shared/src/cert.ts), once a hello needed it. */
  private sk: string | undefined;

  private hello(device: string, cert = ''): ServerFrame {
    // Who is connected now (from memory, no rows): "seen" is only written on connect.
    const online = new Set(this.sockets().map((ws) => this.deviceOf(ws)));
    const devices = this.sql
      .exec<{ id: string; added: number; seen: number; push: number }>(
        'SELECT d.id, d.added, d.seen, (p.device IS NOT NULL) AS push FROM devices d LEFT JOIN push p ON p.device = d.id ORDER BY d.added',
      )
      .toArray()
      .map((r) => ({ id: r.id, added: r.added, seen: r.seen, push: r.push === 1, on: online.has(r.id) }));
    return {
      t: 'hello', device, devices, forgetDays: this.cfg().deviceForgetDays, vapid: this.env.VAPID_PUBLIC ?? '', maxFile: this.cfg().maxFileMB * MB, keep: this.retention(),
      maxGroup: this.cfg().maxGroupSize,
      rk: this.rkState(Date.now()),
      now: Date.now(),
      ...(cert ? { cert } : {}),
      ...(this.sk ? { sk: this.sk } : {}),
    };
  }

  /**
   * GET /inbox/<key>/cert: the owner asks for a new membership certificate
   * without a socket (the command line between connects, an app whose socket
   * has been open for days). Signed with the account key. This inbox
   * existing is the proof of membership (see onAuth). One Durable Object
   * request, nothing written.
   */
  private async handleCert(req: Request, inbox: string): Promise<Response> {
    if (req.method !== 'GET') return text(405);
    const tsRaw = req.headers.get(H_TS) ?? '';
    const sig = req.headers.get(H_SIG) ?? '';
    if (!/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig)) return text(400);
    const ts = Number(tsRaw);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    // Signed for this server's key: a request signed for another server is not taken here.
    const srv = await serverKey(this.env).then((k) => k.pub, () => '');
    if (!srv) return text(503);
    if (!(await verifyEd25519(inbox, sig, certGetSigningBytes(srv, inbox, ts)))) return text(401, '', WAIT_AUTH_S);
    // No such inbox (never a member, or removed): nothing to hand out.
    if (this.owner() !== inbox) return text(404, '', WAIT_AUTH_S);
    if (!this.rateOk('cert', CERTS_PER_MINUTE)) return text(429, '', untilNextMinute(now));
    return json(200, { cert: await issueCert(this.env, inbox, now) } satisfies CertResponse);
  }

  // ---------- Rotating keys (published by the owner, read by senders) ----------

  private rkeys(): Rkey[] {
    this.rkCache ??= this.kv.get<Rkey[]>('rk') ?? [];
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
    if (mode === 'first' && this.rkeys().length) return 409;
    // Records stored before hybrid sealing have no ML-KEM key: no sender can
    // use them, so they count as not there and the owner's app publishes anew.
    const held = mode === 'reset' ? [] : this.rkeys().filter((r) => typeof r.m === 'string');
    const byEpoch = new Map(held.map((r) => [r.e, r]));
    for (const r of keys) {
      if (r.e < cur - 1 || r.e > cur + RKEY_AHEAD + 2) return 400;
      const have = byEpoch.get(r.e);
      if (have && (have.x !== r.x || have.m !== r.m)) return 409;
      if (have) continue;
      // One signature over both keys of the epoch.
      if (!(await verifyEd25519(owner, r.sig, rkeySigningBytes(owner, r.e, r.x, r.m)))) return 400;
      byEpoch.set(r.e, { e: r.e, x: r.x, m: r.m, sig: r.sig });
    }
    // Keys nobody may seal to any more go (the newest always stays, so the owner's apps can recognise their chain).
    const oldest = cur - Math.ceil(RKEY_GRACE_MS / ROTATE_MS) - 1;
    const all = [...byEpoch.values()].sort((a, b) => a.e - b.e);
    const next = all.filter((r, i) => r.e >= oldest || i === all.length - 1).slice(-MAX_RKEYS);
    if (JSON.stringify(next) !== JSON.stringify(this.rkeys())) {
      this.rkCache = next;
      this.kv.put('rk', next);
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
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    if (!(await verifyEd25519(from, sig, rkeyGetSigningBytes(inbox, from, ts)))) return text(401, '', WAIT_AUTH_S);
    const noCert = await certRefused(this.env, from, req.headers.get(MEMBER_HEADER));
    if (noCert) return noCert;
    if (this.gateFor(from, inbox) === 'over') return text(429, OVER_BUDGET, untilMidnight(now));
    // No such inbox, or the asker was removed: nothing to hand out.
    if (this.as(from === inbox ? null : from, () => this.owner()) !== inbox || !(await this.memberOk(from))) return text(404);
    if (!this.rateOk(`key:${from}`, KEY_LOOKUPS_PER_MINUTE)) return text(429, '', untilNextMinute(now));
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
      if (!this.rateOk(`lock:${r.id}`, LOCK_OPENS_PER_MINUTE)) return text(429, '', untilNextMinute(now));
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
    if (Math.abs(now - r.ts) > AUTH_SKEW_MS) return stale(now);
    if (!(await verifyEd25519(inbox, r.sig, lockSigningBytes(inbox, r)))) return text(401, '', WAIT_AUTH_S);
    if (this.owner() !== inbox) return text(401, '', WAIT_AUTH_S);
    if (!this.rateOk('lockset', LOCK_CHANGES_PER_MINUTE)) return text(429, '', untilNextMinute(now));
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
    for (const s of this.sockets()) {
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
    for (const s of this.sockets()) {
      try {
        s.send(JSON.stringify(this.hello(this.deviceOf(s))));
      } catch {
        // closing
      }
    }
  }

  /**
   * The sockets of the owner's devices: those that answered their challenge.
   * Everything that sends, counts or waits goes through this, so a socket
   * that only showed a signed URL gets nothing and stands for no device.
   */
  private sockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => (ws.deserializeAttachment() as Attachment | null)?.ch === undefined);
  }

  /** The device of a socket; '' for one that has not answered its challenge. */
  private deviceOf(ws: WebSocket): string {
    const att = ws.deserializeAttachment() as Attachment | null;
    return att && att.ch === undefined ? att.device : '';
  }

  private deviceIds(): Set<string> {
    if (!this.devIds) {
      const rows = this.sql.exec<{ id: string; cur: number }>('SELECT id, cur FROM devices').toArray();
      this.devIds = new Set(rows.map((r) => r.id));
      this.devCur = new Map(rows.map((r) => [r.id, r.cur]));
      this.maxCur = rows.reduce((m, r) => Math.max(m, r.cur), 0);
    }
    return this.devIds;
  }

  private deviceCount(): number {
    return this.deviceIds().size;
  }

  /**
   * One device acked one stored message (by seq): it is deleted once every
   * device has it, else the device is added to the row's `have`. One row
   * written either way (none for a repeated ack); a PK lookup, no scans.
   */
  private ackOne(device: string, seq: number, sender: string, id: string): boolean {
    // An ack from a device this inbox no longer knows (forgotten) counts for nothing.
    const devs = this.deviceIds();
    if (!devs.has(device)) return false;
    if (devs.size <= 1) {
      // The common case: the only device has it, the row goes.
      const row = this.sql
        .exec<{ have: string }>('DELETE FROM msgs WHERE seq = ? AND sender = ? AND id = ? RETURNING have', seq, sender, id)
        .toArray()[0];
      // `have` not empty (from a time with more devices): it no longer counted toward the sender's cap.
      if (row) this.removed(sender, row.have === '');
      return !!row;
    }
    const row = this.sql.exec<{ have: string }>('SELECT have FROM msgs WHERE seq = ? AND sender = ? AND id = ?', seq, sender, id).toArray()[0];
    if (!row || haveHas(row.have, device)) return false;
    const have = haveAdd(row.have, device);
    if (haveAll(have, devs)) {
      // The last device that lacked it.
      if (this.sql.exec('DELETE FROM msgs WHERE seq = ?', seq).rowsWritten) this.removed(sender, row.have === '');
      return true;
    }
    this.sql.exec('UPDATE msgs SET have = ? WHERE seq = ?', have, seq);
    if (row.have === '') this.reached(sender); // the first device has it: no longer "waiting"
    return true;
  }

  // ---------- Counts: bounded by two rows when small, persisted when large ----------

  /** The newest and the oldest stored row: two rows read, once per wake. */
  private edges(): { any: boolean; seq: number; last: number; first: number } {
    if (this.edge) return this.edge;
    const newest = this.sql.exec<{ seq: number; ord: number }>('SELECT seq, ord FROM msgs ORDER BY seq DESC LIMIT 1').toArray()[0];
    if (!newest) return (this.edge = { any: false, seq: 0, last: 0, first: 0 });
    // seqs keep rising across wakes.
    this.lastSeq = Math.max(this.lastSeq, newest.seq);
    const first = this.sql.exec<{ ord: number }>('SELECT ord FROM msgs ORDER BY seq LIMIT 1').toArray()[0]?.ord ?? 0;
    return (this.edge = { any: true, seq: newest.seq, last: newest.ord, first });
  }

  /**
   * The newest row is from before ords (v15) and `n` rows are stored: it gets
   * ord `n`, so the rows are bounded from now on without counting them again
   * (one write, once per inbox that held messages at the upgrade).
   */
  private stamp(e: { seq: number; last: number }, n: number): void {
    this.sql.exec('UPDATE msgs SET ord = ? WHERE seq = ? AND ord = 0', n, e.seq);
    e.last = n;
  }

  /**
   * Stored messages: exact from COUNT_FREE_BELOW on, else an upper bound (the
   * limits only ask whether it is that many). Normally two rows read per wake
   * and nothing written. The rows are only counted when the bound can't say:
   * it reached COUNT_FREE_BELOW (really that many, or a few rows far apart), or
   * the newest row is from before ords.
   */
  private storedCount(): number {
    if (this.total !== undefined) return this.total;
    const e = this.edges();
    const kept = this.hot.n;
    if (kept !== undefined) {
      // Rows from before ords on top: the next ord follows their exact count.
      const old = e.any && e.last === 0;
      if (old) e.last = kept;
      const bound = storedBound(e.any ? e.last : null, e.first);
      if (!boundIsEnough(bound)) return (this.total = kept);
      // No limit can apply any more: back to the bound, and no write per message.
      if (old) this.stamp(e, kept);
      this.dropHeavy();
      return bound;
    }
    const bound = storedBound(e.any ? e.last : null, e.first);
    if (boundIsEnough(bound)) return bound;
    const n = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM msgs').one().n;
    if (e.any && e.last === 0) {
      this.stamp(e, n);
      if (n < COUNT_FREE_BELOW) return n; // bounded by the ords from here
    }
    if (n >= HEAVY) {
      this.hot.n = n;
      this.saveHot();
    }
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
    let c = this.kv.get<number>(k);
    if (c === undefined) {
      c = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM msgs WHERE sender = ? AND have = ''", sender).one().n;
      this.kv.put(k, c);
    }
    return c;
  }

  /** A row was stored. `waiting`: no device has it yet (counts toward the sender's cap). */
  private added(sender: string, waiting: boolean): void {
    if (this.total === undefined) return; // not counted: the row's ord bounds it
    this.total++;
    if (this.hot.n === undefined && this.total < HEAVY) return; // counted for this wake: memory only
    this.hot.n = this.total;
    this.saveHot();
    if (waiting) this.bumpSender(sender, 1);
  }

  /**
   * A row was deleted. `waiting`: it still counted toward the sender's cap.
   * The count is loaded first: skipping this right after a wake (as before)
   * left the persisted counts too high, until a sender was refused for good.
   */
  private removed(sender: string, waiting: boolean): void {
    if (this.hot.n === undefined) {
      // Not kept: nothing is read or written (a count made this wake follows in memory).
      if (this.total !== undefined) this.total = Math.max(0, this.total - 1);
      return;
    }
    this.storedCount();
    if (this.total === undefined) return; // the bound took over just now
    this.total = Math.max(0, this.total - 1);
    if (this.total < HEAVY) return this.dropHeavy(); // few again: memory only
    this.hot.n = this.total;
    this.saveHot();
    if (waiting) this.bumpSender(sender, -1);
  }

  /** The first device got a stored row: it no longer counts toward the sender's cap. */
  private reached(sender: string): void {
    if (this.hot.n !== undefined) this.bumpSender(sender, -1);
  }

  private bumpSender(sender: string, d: number): void {
    const c = this.kv.get<number>(`c:${sender}`);
    if (c !== undefined) this.kv.put(`c:${sender}`, Math.max(0, c + d));
  }

  /** The counts are no longer kept: forget the persisted ones. */
  private dropHeavy(): void {
    if (this.hot.n !== undefined) {
      delete this.hot.n;
      this.saveHot();
    }
    for (const [k] of this.kv.list({ prefix: 'c:' })) this.kv.delete(k);
  }

  /** Next seq: microseconds of arrival, strictly rising (also across wakes). */
  private nextSeq(now: number): number {
    this.edges(); // the newest stored seq
    this.deviceIds(); // and the devices' cursors: a new row is never at or behind one
    this.lastSeq = Math.max(now * 1000, this.lastSeq + 1, this.maxCur + 1);
    return this.lastSeq;
  }

  /**
   * One device has a file: delete its chunks once every device has it. A
   * shared file (group media) also waits for its readers (see shareSettle).
   */
  private async blobDoneOne(device: string, id: string): Promise<void> {
    const devs = this.deviceIds();
    if (!devs.has(device)) return;
    const shared = this.sql.exec('SELECT 1 FROM blob_share WHERE id = ? LIMIT 1', id).toArray().length > 0;
    if (shared) {
      // It also waits for its readers, so every device's row is kept until then (shareSettle counts them).
      this.sql.exec('INSERT OR IGNORE INTO blob_done (id, device) VALUES (?, ?)', id, device);
      if (this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM blob_done WHERE id = ?', id).one().n >= devs.size) return this.shareSettle(id);
      return;
    }
    let done = devs.size <= 1;
    if (!done) {
      // The other devices that said so already. With this one they are all: the file goes, and
      // this device's row is never written.
      const others = this.sql
        .exec<{ device: string }>('SELECT device FROM blob_done WHERE id = ?', id)
        .toArray()
        .filter((r) => r.device !== device && devs.has(r.device)).length;
      done = others + 1 >= devs.size;
      if (!done) this.sql.exec('INSERT OR IGNORE INTO blob_done (id, device) VALUES (?, ?)', id, device);
    }
    if (done) {
      this.sql.exec('DELETE FROM blobs WHERE id = ?', id);
      this.sql.exec('DELETE FROM blob_done WHERE id = ?', id);
      this.blobBytes = undefined;
    }
  }

  /**
   * Deletes messages and files every current device has. Only needed after a
   * device went: otherwise the ack that completes a row deletes it (ackOne,
   * blobDoneOne). Counts are rebuilt after it. A message only the gone device
   * had keeps that id in `have`: it is sent to every current device like any
   * other, and just no longer counts toward its sender's cap.
   */
  private sweep(): void {
    if (this.deviceCount() === 0) return;
    // Rows in which no current device is missing.
    this.sql.exec('DELETE FROM msgs WHERE NOT EXISTS (SELECT 1 FROM devices d WHERE instr(msgs.have, d.id) = 0)');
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
      if (Object.keys(drops).length) this.kv.put('bdrop', drops);
      else this.kv.delete('bdrop');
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
    // Nothing is written to `msgs`: its id in a row's `have` means nothing once it is no device (see haveAll).
    this.sql.exec('DELETE FROM blob_done WHERE device = ?', id);
    this.devIds = undefined;
  }

  /**
   * Pushes to the devices in `to` that have a subscription, throttled per
   * device: those that are not connected-and-here (closed, hidden, or a
   * socket that didn't ack a live delivery), as `holdThenStore` found them.
   * `kind` 'call': a call is ringing. Devices whose subscription keys are known get
   * the push that says "Incoming call", whatever was pushed a moment
   * ago (the sender's rings are limited instead). The others get a message's
   * push. 'over': it no longer rings; only for those whose keys are known.
   * Nothing is written for any of them.
   */
  private async pushAll(now: number, to: Set<string>, kind: PushKind = 'msg'): Promise<void> {
    // The gap between two pushes is kept in memory (`pushed`): no row is written for a push.
    // (`push.last` is no longer used; the column stays, a row is only written when a subscription changes.)
    const rows = this.sql
      .exec<{ device: string; endpoint: string; p256dh: string | null; auth: string | null; origin: string | null }>('SELECT device, endpoint, p256dh, auth, origin FROM push')
      .toArray()
      .filter((r) => to.has(r.device));
    for (const r of rows) {
      const keyed = r.p256dh !== null && r.auth !== null;
      if (kind === 'over' && !keyed) continue;
      const as: PushKind = keyed ? kind : 'msg';
      if (as === 'msg') {
        if ((this.pushed.get(r.device) ?? 0) > now - PUSH_MIN_GAP_MS) continue;
        this.pushed.set(r.device, now);
      }
      const status = await sendPush(this.env, r.endpoint, r.origin, r, as).catch((e: unknown) => {
        console.error('push failed', e instanceof Error ? e.message : e);
        return 0;
      });
      this.pushResult(r.device, r.endpoint, status);
    }
  }

  /** Pushes about calls, one after the other: "it is over" must not overtake "it rings". (A push service that hangs holds up the next one for 10 s at most.) */
  private callPushes: Promise<void> = Promise.resolve();

  private pushCall(to: Set<string>, kind: 'call' | 'over'): Promise<void> {
    this.callPushes = this.callPushes
      .then(() => Promise.race([this.pushAll(Date.now(), to, kind), new Promise<void>((r) => setTimeout(r, 10_000))]))
      .catch(() => {});
    return this.callPushes;
  }

  /** Who rings here right now, and on which devices (those that got the push). One row, written per ring and when it ends. */
  private rang(now: number, saved = this.kv.get<Record<string, { at: number; to: string[] }>>('rang')): Record<string, { at: number; to: string[] }> {
    const all = saved ?? {};
    for (const [from, r] of Object.entries(all)) if (r.at <= now - CALL_RING_MS || r.at > now) delete all[from];
    return all;
  }

  private noteRing(from: string, to: Set<string>, now: number): void {
    this.kv.put('rang', { ...this.rang(now), [from]: { at: now, to: [...to] } });
  }

  /**
   * The ringing of `from` is over (null: one of my own devices answered or
   * declined, so nothing rings any more). The devices to tell: those it rang
   * on, but not one that still rings for someone else.
   */
  private endRing(from: string | null, now: number): Set<string> {
    const saved = this.kv.get<Record<string, { at: number; to: string[] }>>('rang');
    if (saved === undefined) return new Set();
    const all = this.rang(now, saved);
    const over = new Set(Object.entries(all).filter(([f]) => from === null || f === from).flatMap(([, r]) => r.to));
    if (from === null) for (const f of Object.keys(all)) delete all[f];
    else delete all[from];
    if (Object.keys(all).length) this.kv.put('rang', all);
    else this.kv.delete('rang');
    for (const r of Object.values(all)) for (const d of r.to) over.delete(d);
    return over;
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
    const rows = this.sql.exec<{ device: string; endpoint: string; p256dh: string | null; auth: string | null; origin: string | null }>('SELECT device, endpoint, p256dh, auth, origin FROM push').toArray();
    const results: { device: string; host: string; status: number }[] = [];
    for (const r of rows) {
      const status = await sendPush(this.env, r.endpoint, r.origin, r).catch(() => 0);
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
   *
   * A new socket starts after its device's cursor (`devices.cur`). With several
   * devices a connect may read rows this device already has (they wait for
   * another device): when that was more than CURSOR_MIN_WASTE rows before the
   * first one it still needs, the cursor moves over them (one write), and the
   * next connect doesn't read them again. The cursor never passes a row the
   * device hasn't acked, and new rows always get a higher seq (nextSeq).
   */
  private deliverPending(ws: WebSocket, device = this.deviceOf(ws)): void {
    const att = ws.deserializeAttachment() as Attachment | null;
    const multi = this.deviceCount() > 1;
    const fresh = att?.cur === undefined;
    let cur = att?.cur ?? this.devCur.get(device) ?? 0;
    const envs: Envelope[] = [];
    const ks: number[] = [];
    /** Indexes into `envs`: another device of this account has that one already (it said "delivered"). */
    const got: number[] = [];
    let bytes = 0;
    let more = false;
    /** A connect's scan so far, while this device has had every row of it. */
    const lead: { seq: number; have: boolean }[] = [];
    let leading = fresh && multi;
    for (;;) {
      // env NULL: this device has that row already (it waits for another device).
      const rows = (
        multi
          ? this.sql.exec<{ seq: number; env: string | null; got?: number }>(
              // got: some device has it and this one doesn't (the same row, nothing more is read).
              "SELECT seq, CASE WHEN instr(have, ?) = 0 THEN env END AS env, have <> '' AS got FROM msgs WHERE seq > ? ORDER BY seq LIMIT ?",
              device, cur, MAX_DELIVERY_BATCH,
            )
          : this.sql.exec<{ seq: number; env: string | null; got?: number }>('SELECT seq, env FROM msgs WHERE seq > ? ORDER BY seq LIMIT ?', cur, MAX_DELIVERY_BATCH)
      ).toArray();
      let cut = false;
      for (const r of rows) {
        if (r.env === null) {
          if (leading) lead.push({ seq: r.seq, have: true });
          cur = r.seq;
          continue;
        }
        leading = false;
        if (envs.length && bytes + r.env.length > MAX_DELIVERY_BYTES) {
          cut = true;
          break;
        }
        if (r.got) got.push(envs.length);
        envs.push(JSON.parse(r.env) as Envelope);
        ks.push(r.seq);
        bytes += r.env.length;
        cur = r.seq;
      }
      more = cut || rows.length === MAX_DELIVERY_BATCH;
      // A full batch with nothing for this device (it has them all): read on.
      if (cut || envs.length || rows.length < MAX_DELIVERY_BATCH) break;
    }
    const to = cursorAdvance(lead);
    if (to !== null && to > (this.devCur.get(device) ?? 0)) {
      this.sql.exec('UPDATE devices SET cur = ? WHERE id = ?', to, device);
      this.devCur.set(device, to);
      this.maxCur = Math.max(this.maxCur, to);
    }
    if (att && (!!att.more !== more || cur !== att.cur)) ws.serializeAttachment({ ...att, more, cur });
    if (envs.length === 0) return;
    ws.send(JSON.stringify({ t: 'msgs', envs, ks, ...(got.length ? { got } : {}) } satisfies ServerFrame));
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.overReadCap()) {
      try {
        ws.close(1013, waitReason(untilMidnight(Date.now()))); // "try again later", and for how long: the app waits
      } catch {
        // closing
      }
      return;
    }
    const att = ws.deserializeAttachment() as Attachment | null;
    if (att && att.ch !== undefined) {
      // Not a device's socket yet: only the answer to its challenge is taken.
      try {
        await this.onAuth(ws, att, message);
      } finally {
        this.settle('inbox:frame:auth');
      }
      return;
    }
    // It answers (whatever it sent): a socket that missed a hold is waited for again.
    if (att?.lag !== undefined) this.clearLag(ws, att);
    try {
      await this.onFrame(ws, message);
    } finally {
      // The frame's type in the label (dev log): "inbox:frame:ack", ":self", ":contacts", ...
      const t = typeof message === 'string' ? /^\{"t":"([a-z]{1,16})"/.exec(message)?.[1] : undefined;
      this.settle(t ? `inbox:frame:${t}` : 'inbox:frame');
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
      // The same for the keys it publishes without an ML-KEM key (on every connect, once the
      // account's updated device has published): refused, and it publishes nothing more on that answer.
      else if (staleRkeys(message)) ws.send(JSON.stringify({ t: 'rkeys', s: 400, rk: this.rkState(Date.now()) } satisfies ServerFrame));
      // The same for its push frame (sent on every connect), and for "I have this file" without the
      // uploader (sent again after a reconnect): not taken, and not worth a reconnect loop.
      else if (!stalePush(message) && !staleDone(message)) ws.close(1008, 'bad frame');
      return;
    }
    if (frame.t === 'auth') {
      // The challenge was answered already: an app sends this once per socket.
      ws.close(1008, 'bad frame');
      return;
    }
    const device = this.deviceOf(ws);
    if (frame.t === 'ack') {
      let any = false;
      for (const k of frame.keys) {
        const key = `${k.from} ${k.id}`;
        const live = this.inflight.get(key);
        if (live) {
          live.ack(device, k.q === 1);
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
      // Only for a file the named key uploaded: a message that names someone else's file lets nothing go.
      const file = this.sql.exec<{ sender: string }>('SELECT sender FROM blobs WHERE id = ? LIMIT 1', frame.id).toArray()[0];
      if (file?.sender === frame.by) await this.blobDoneOne(device, frame.id);
      return;
    }
    if (frame.t === 'push') {
      if (frame.endpoint === null) this.sql.exec('DELETE FROM push WHERE device = ?', device);
      else if (pushEndpointOk(this.env, frame.endpoint)) {
        // The address this socket came from (checked on connect): the contact its pushes name.
        const o = (ws.deserializeAttachment() as Attachment | null)?.o;
        const origin = typeof o === 'string' && o.length > 0 && o.length <= MAX_ORIGIN_LEN ? o : null;
        // The app re-sends it on every connect: write only when it changed
        // (`IS NOT`: a row from before the keys or the address were stored has none,
        // so such a row is written once more, on that device's next connect).
        this.sql.exec(
          `INSERT INTO push (device, endpoint, last, p256dh, auth, origin) VALUES (?, ?, 0, ?, ?, ?)
           ON CONFLICT(device) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth,
             origin = COALESCE(excluded.origin, push.origin),
             last = CASE WHEN push.endpoint <> excluded.endpoint THEN 0 ELSE push.last END
           WHERE push.endpoint <> excluded.endpoint OR push.p256dh IS NOT excluded.p256dh OR push.auth IS NOT excluded.auth
             OR (excluded.origin IS NOT NULL AND push.origin IS NOT excluded.origin)`,
          device, frame.endpoint, frame.p256dh, frame.auth, origin,
        );
      }
      else ws.send(JSON.stringify({ t: 'error', code: 'push-endpoint' } satisfies ServerFrame));
      return;
    }
    if (frame.t === 'pushtest') {
      await this.pushTest(ws);
      return;
    }
    if (frame.t === 'unlink') {
      // Only with the owner's signed statement: the forgotten device asks to see it before it wipes itself.
      // Its own id is "Log out this device": the statement and the close (4003) are then its answer.
      const owner = this.owner();
      if (!owner || frame.ts > Date.now() + AUTH_SKEW_MS) return;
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
        st = !envKeyOk(env, now) ? 410 : this.rateOk(env.from) ? await this.acceptEnv(env, now, device, undefined, frame.retry === true) : 429;
      }
      try {
        ws.send(JSON.stringify({ t: 'sent', id: env.id, s: st } satisfies ServerFrame));
      } catch {
        // closed meanwhile: the app retries over HTTP
      }
      return;
    }
    if (frame.t === 'later') {
      await this.onLater(ws, frame);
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
      // (A missed hold was forgotten when this frame came in: it is waited for again.)
      if (att && !!att.away !== away) ws.serializeAttachment({ ...att, away } satisfies Attachment);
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
      // Rare: scans are fine. What belonged to the deleted rows goes with them.
      this.sql.exec('DELETE FROM msgs WHERE sender = ?', pub);
      if (this.sql.exec('DELETE FROM blobs WHERE sender = ?', pub).rowsWritten)
        this.sql.exec('DELETE FROM blob_done WHERE NOT EXISTS (SELECT 1 FROM blobs WHERE blobs.id = blob_done.id)');
      this.invalidate();
    }
  }

  /**
   * Decides whether to keep a message from `from`, whose row on the owner's
   * list says `state` (undefined: none, a stranger). Counts stranger messages.
   * `via`: the key of the friend server it came through ('': this server).
   */
  private admit(from: string, state: string | undefined, via = ''): boolean {
    // `group`: a member of a group the owner is in, treated like a contact.
    if (state === 'accepted' || state === 'group') return true;
    if (state === 'blocked') return false;
    const max = this.cfg().strangerMessages;
    if (max < 1) return false;
    const now = Date.now();
    const old = now - STRANGER_KEEP_DAYS * DAY_MS;
    const row = this.sql.exec<{ n: number; at: number }>('SELECT n, at FROM strangers WHERE sender = ?', from).toArray()[0];
    // Someone whose last kept message is long ago starts over.
    if (row && row.at >= old) {
      if (row.n >= max) return false;
      this.sql.exec('UPDATE strangers SET n = n + 1, at = ? WHERE sender = ?', now, from);
      return true;
    }
    if (!row) {
      const room = () => {
        const c = this.sql.exec<{ c: number; s: number | null }>('SELECT COUNT(*) AS c, SUM(h = ?) AS s FROM strangers', via).one();
        return strangerRoom(c.c, via ? (c.s ?? 0) : null);
      };
      // Full: rows past their time make room first (the cleanup may not have run: it only does while something is stored).
      if (!room() && !(this.sql.exec('DELETE FROM strangers WHERE at < ?', old).rowsWritten && room())) return false;
    }
    this.sql.exec('INSERT OR REPLACE INTO strangers (sender, n, at, h) VALUES (?, 1, ?, ?)', from, now, via);
    return true;
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    // compatibility_date >= 2026-04-07: the runtime answers the close frame.
    this.socketGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.socketGone(ws);
  }

  /**
   * A socket closed. If it was its device's last one, live deliveries stop
   * waiting for that device (its ack can't come): a message held only for it
   * is stored right away, not after the full wait.
   */
  private socketGone(ws: WebSocket): void {
    if (!this.inflight.size) return;
    const device = this.deviceOf(ws);
    if (!device) return;
    for (const s of this.sockets()) {
      if (s !== ws && s.readyState === WebSocket.READY_STATE_OPEN && this.deviceOf(s) === device) return;
    }
    for (const live of [...this.inflight.values()]) live.drop(device);
  }

  // ---------- POST: a member delivers signed envelopes ----------
  // The body is one envelope (answer: its status) or an array of up to
  // MAX_BATCH from the same sender (answer: {"s": [status, ...]}): a backlog,
  // or receipts riding with a reply, costs one request instead of many.

  private async handleSend(req: Request, inbox: string): Promise<Response> {
    if (req.method !== 'POST') return text(405);
    const body = await readBodyCapped(req, MAX_BATCH_BODY_BYTES);
    if (body === null) return text(413);
    return this.takeSend(inbox, body, req.headers.get(PUSH_HEADER), req.headers.get(RETRY_HEADER) === '1', req.headers.get(MEMBER_HEADER), null);
  }

  /**
   * RPC from the Worker (worker/src/fed.ts): envelopes for this inbox that
   * another server passed on for one of its members. The Worker has checked
   * that server (on the admin's list, its signature, its member's
   * certificate); here the per-server limits and everything a local send
   * goes through, except this server's own membership check. Each envelope
   * taken is marked with the server it came through (`peer.host`, and the
   * addresses it had before if it moved).
   */
  async fedSend(inbox: string, body: string, mark: string, retry: boolean, peer: FedFrom): Promise<Response> {
    try {
      if (!this.hasSchema) return text(202); // no such inbox: the usual answer, nothing written
      if (this.overReadCap()) return text(503, 'This inbox reached its daily limit. It works again after 00:00 UTC.', untilMidnight(Date.now()));
      // That server is over today's limit for everyone, known to the owner or not: nothing is looked at.
      if (this.fedOver(`fed:${peer.key}`) && this.fedOver(`fedk:${peer.key}`)) return text(429, '', untilMidnight(Date.now()));
      // The per-server limits are applied in takeSend, once it is known whether the owner knows the sender.
      // `mark`: '1' wakes the owner's devices, PUSH_RING is a call's offer (takeSend decides if it may ring), PUSH_OVER its end.
      return await this.takeSend(inbox, body, pushMark(mark), retry, null, peer);
    } finally {
      this.settle('inbox:fedsend');
    }
  }

  /** RPC from the Worker: a member of another server asks for this inbox's current rotating key. */
  async fedKey(inbox: string, from: string, peer: FedFrom): Promise<Response> {
    try {
      const now = Date.now();
      if (!this.hasSchema || this.owner() !== inbox) return text(404);
      if (this.overReadCap()) return text(503, 'This inbox reached its daily limit. It works again after 00:00 UTC.', untilMidnight(now));
      // (The Worker checked the member's own signature on the lookup: `from` is who asks.)
      const over = this.fedLimit(peer.key, this.as(from, () => this.fedKnows(from)));
      if (over) return over;
      if (this.gateFor(from, inbox) === 'over') return text(429, OVER_BUDGET, untilMidnight(now));
      if (!this.rateOk(`key:${from}`, KEY_LOOKUPS_PER_MINUTE)) return text(429, '', untilNextMinute(now));
      const r = currentRkey(this.rkeys(), now);
      if (!r) return text(404);
      return new Response(JSON.stringify(r), { status: 200, headers: { ...SAFE_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    } finally {
      this.settle('inbox:fedkey');
    }
  }

  /**
   * RPC from another inbox of this server: a message its owner scheduled for
   * this inbox's owner, whose time has come. Everything a send goes through
   * (member, blocked, limits, key, signature), except the certificate: only
   * the sender's own inbox, which exists because they are a member, gets
   * here. The owner's devices are woken as for any message. Returns the
   * status a send would answer with.
   */
  async heldSend(inbox: string, body: string, retry: boolean): Promise<number> {
    try {
      if (!this.hasSchema) return 202; // no such inbox: the usual answer, nothing written
      if (this.overReadCap()) return 503;
      return (await this.takeSend(inbox, body, '1', retry, null, null, true)).status;
    } finally {
      this.settle('inbox:heldsend');
    }
  }

  /** Requests one friend server made to this inbox today (UTC), in memory: a flood keeps the inbox awake, so the count holds while it matters. */
  private fedDay = new Map<string, { win: number; n: number }>();

  /**
   * Senders on other servers the owner knows (an accepted contact, or a
   * member of one of the owner's groups), as read during this wake: no row
   * is read for them again to pick their limit. Only "yes" is kept: someone
   * the owner accepts a moment later is known at once.
   */
  private fedKnown = new Set<string>();

  /** Does the owner know `from`? `state`: the sender's row, if the caller reads it anyway. At most one row read. */
  private fedKnows(from: string, state?: () => string | undefined): boolean {
    if (this.fedKnown.has(from)) return true;
    const st = state ? state() : this.contactState(from);
    if (st !== 'accepted' && st !== 'group') return false;
    if (this.fedKnown.size >= 500) this.fedKnown.clear();
    this.fedKnown.add(from);
    return true;
  }

  /**
   * The per-server limits for this inbox, in two parts. Null: go on.
   * - `known` false: a sender the owner does not know (a stranger, a blocked
   *   one, or junk in anybody's name). The tight limit: a server can make up
   *   as many such senders as it likes.
   * - `known` true: an accepted contact or a member of one of the owner's
   *   groups, whose own signature was checked. The owner chose these people
   *   and each has their own limits already (sends a minute, a daily read
   *   budget); a group with members on that server makes many requests from
   *   them (every member's copy, every member's receipt), so this limit is
   *   wide and only a backstop.
   */
  private fedLimit(serverKey: string, known: boolean): Response | null {
    const now = Date.now();
    const tag = `${known ? 'fedk' : 'fed'}:${serverKey}`;
    // Reached today's limit before (also before this inbox last slept): over for the rest of the day.
    if (this.fedOver(tag)) return text(429, '', untilMidnight(now));
    if (!fedCount(this.fedDay, tag, known ? FED_KNOWN_REQUESTS_PER_DAY_PER_INBOX : FED_REQUESTS_PER_DAY_PER_INBOX, now, DAY_MS, 50)) {
      this.fedOverSet(tag);
      return text(429, '', untilMidnight(now));
    }
    if (!this.rateOk(tag, known ? FED_KNOWN_SENDS_PER_MINUTE_PER_INBOX : FED_SENDS_PER_MINUTE_PER_INBOX)) return text(429, '', untilNextMinute(now));
    return null;
  }

  /**
   * The envelopes of one send, from a member of this server (`cert`) or
   * passed on by another server (`remote`, checked by the Worker).
   */
  private async takeSend(inbox: string, body: string, mark: string | null, retry: boolean, cert: string | null, remote: FedFrom | null, held = false): Promise<Response> {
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
    /**
     * From another server: this request counts against that server's limit for
     * this inbox (`fedLimit`). Everything that ends before the sender's own
     * signature is checked counts as a stranger's (`known` false): the name in
     * it proves nothing yet. The refusal, or null.
     */
    const fedOver = (known: boolean): Response | null => (remote ? this.fedLimit(remote.key, known) : null);
    if (!remote) {
      // (`held`: handed over by the sender's own inbox on this server, which only its member can fill: no certificate.)
      const noCert = held ? null : await certRefused(this.env, from, cert);
      if (noCert) return noCert;
    } else if (from === inbox) return fedOver(false) ?? text(400); // nobody writes to themselves through another server
    const dropped = () => (batch ? json(200, { s: envs.map(() => 202) }) : text(202));
    // Blocked by the owner, or past today's read budget: turned away before a row is read.
    // Blocked gets the usual answer (they learn nothing); over budget is 429, the sender's app tries again later.
    const gate = this.gateFor(from, inbox);
    if (gate === 'blocked') return fedOver(false) ?? dropped();
    if (gate === 'over') return fedOver(false) ?? text(429, OVER_BUDGET, untilMidnight(Date.now()));
    /** Whose rows these are: the sender's, or nobody's for the owner's own devices. */
    const who = from === inbox ? null : from;
    // Inactive inbox: answer like any other send, write nothing.
    if (this.as(who, () => this.owner()) !== inbox) return fedOver(false) ?? dropped();
    // Removed or deleted: dropped with the usual answer (see the blob PUT). (Someone on another
    // server is no member here: their own server vouched for them, and the Worker checked that.)
    if (!remote && !(await this.memberOk(from))) return dropped();
    const push = (mark === '1' || mark === PUSH_RING) && from !== inbox;
    // The sender's row on the owner's list: read once for the whole request.
    let st: string | undefined | null = null;
    const state = () => (st === null ? (st = this.contactState(from)) : st);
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
    if (remote) {
      // Which of that server's two limits this request counts against. Signed by the sender (at least one
      // envelope is theirs): the owner's list says whether they are known (the one row a send reads anyway).
      // Nothing of it signed by them: junk in their name, counted as a stranger's, and no row is read.
      const theirs = checks.some((c) => c !== 400);
      const over = this.fedLimit(remote.key, theirs && this.as(who, () => this.fedKnows(from, state)));
      if (over) return over;
    }
    // Accepted ones run together (in order), so live deliveries share one ack wait.
    // `wake`: the devices worth a push, stored or not: not in front, or no ack from them.
    const wake = new Set<string>();
    // Over the sender's sends per minute: the answer says to wait for the next minute. (A full inbox answers 429 too,
    // without a wait: nobody knows when the owner opens the app.)
    let fast = false;
    // Started in one synchronous piece (each runs up to its first await), so the rows are counted for the sender.
    const started = this.as(who, () =>
      envs.map((env, i) => {
        if (checks[i] || !env) return checks[i] || 400;
        const onWake = (to: Set<string>) => {
          for (const d of to) wake.add(d);
        };
        // From another server: the envelope is kept and handed out with that server's address (`h`),
        // so the owner's app knows where an answer goes. The sender can't set it (parseEnvelope takes no such field).
        // `hw`: the addresses that server had before it moved, so a contact the owner's app keeps under one of them is still taken.
        const was = remote?.was?.filter((x) => typeof x === 'string' && HOST_RE.test(x) && x !== remote.host).slice(0, FED_WAS_KEPT) ?? [];
        const kept = remote ? ({ ...env, h: remote.host, ...(was.length ? { hw: was } : {}) } as Envelope) : env;
        if (this.rateOk(from)) return this.acceptEnv(kept, now, undefined, onWake, retry, state, remote?.key ?? '');
        fast = true;
        return 429;
      }),
    );
    // Dev log only: what the send read before it waits (a live delivery's ack is the next event to flush).
    if (this.inflight.size) this.meterTail('inbox:send+held');
    const out = await Promise.all(started);
    // A call's offer (the sender's app says so; the envelope can't be read
    // here): the devices that aren't open show "Incoming call" instead of
    // "New message". Only for one envelope alone, from an accepted contact or
    // a member of a group the owner is in (a group call rings every member),
    // and a few times a minute; anything else marked so is pushed as a message.
    const ring =
      push && wake.size > 0 && mark === PUSH_RING && !batch &&
      ['accepted', 'group'].includes(this.as(who, () => this.contactState(from)) ?? '') &&
      this.rateOk(`ring:${from}`, RINGS_PER_MINUTE);
    // Wake apps for real messages: closed or hidden devices (a hidden one is
    // pushed even when it acked and nothing was stored: nobody is looking at
    // it, unless its ack said the chat is muted there), and connected ones
    // that didn't ack in time (frozen phones). The sender marks real
    // messages; receipts, edits and self-sync don't push.
    if (ring) {
      this.as(who, () => this.noteRing(from, wake, now));
      this.ctx.waitUntil(this.pushCall(wake, 'call'));
    } else if (push && wake.size) this.ctx.waitUntil(this.pushAll(now, wake));
    // The call that rang is over: the devices it rang on stop. (The envelope itself is for the open ones.)
    if (mark === PUSH_OVER && !batch && out[0] === 202) {
      const over = this.as(who, () => this.endRing(from === inbox ? null : from, now));
      if (over.size) this.ctx.waitUntil(this.pushCall(over, 'over'));
    }
    const wait = fast ? untilNextMinute(Date.now()) : undefined;
    return batch ? json(200, { s: out }, wait) : text(out[0], '', out[0] === 429 ? wait : undefined);
  }

  /**
   * Holds a verified envelope for this inbox's devices (all, or all but
   * `except`: my own sync copy needn't come back to the device that sent it).
   * 202 also for duplicates, blocked senders and strangers over the limit:
   * the sender learns nothing. 429 = full, try later.
   */
  private async acceptEnv(
    env: Envelope,
    now: number,
    except?: string,
    /** Called with the devices that aren't in front, or didn't ack the live delivery (without those that said "muted here"): the caller may push. */
    onWake?: (to: Set<string>) => void,
    /** The sender's app tried to send this envelope before (RETRY_HEADER, or `retry` on a `self` frame). */
    retry = false,
    /** The sender's row on the owner's list, if the caller reads it once for several envelopes. */
    state?: () => string | undefined,
    /** The key of the friend server the envelope came through ('': this server). */
    via = '',
  ): Promise<number> {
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
    // The sender's row on the owner's list, read once (my own devices: none needed).
    const st = env.from === this.owner() ? 'accepted' : state ? state() : this.contactState(env.from);
    // A retry of a message written before this wake (its answer got lost and
    // the inbox slept since): look for the stored copy. Only envelopes the
    // sender's app says it tried before, and only from accepted contacts, group
    // members or my own devices, pay for the lookup, and it reads at most
    // DUP_SCAN_ROWS rows. A missed duplicate is harmless (the app drops it); a
    // lookup anyone could make costly is not.
    if (retry && env.ts < this.wokeAt + MAX_FUTURE_MS && (st === 'accepted' || st === 'group') && this.storedCopy(env)) return 202;
    if (!this.admit(env.from, st, via)) return 202;
    if (except && this.deviceIds().size <= 1) return 202; // no other device to sync to
    // Runs without an await up to the hold (or, with nobody to hold it for, up to the stored row).
    const p = this.holdThenStore(env, now, key, except, onWake);
    this.accepting.set(key, p);
    try {
      return await p;
    } finally {
      this.accepting.delete(key);
    }
  }

  /** Is this envelope already stored (from an earlier wake)? */
  private storedCopy(env: Envelope): boolean {
    if (!this.edges().any) return false;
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

  /**
   * Deliver first, store once for whoever is left. The envelope goes live to
   * the devices that can ack now (holdSet: connected and in front, or hidden
   * and not lagging) and the request waits for their acks. Then, in one piece:
   * the devices that have it are those acks (and `except`). Every current
   * device among them, also one registered during the hold: nothing is
   * written. Else one row with `have`, and the stored copy (with its seq) goes
   * to the connected devices that lack it. With nobody to hold it for, the
   * row is written at once.
   */
  private async holdThenStore(
    env: Envelope,
    now: number,
    key: string,
    except: string | undefined,
    onWake?: (to: Set<string>) => void,
  ): Promise<number> {
    const hold = holdSet(this.holdSockets(), this.deviceIds(), except);
    const quiet = new Set<string>();
    const got = hold.size
      ? await this.deliverLive(key, hold, JSON.stringify({ t: 'msgs', envs: [env] } satisfies ServerFrame), quiet)
      : new Set<string>();
    // After the wait, again one synchronous piece counted for the sender. The
    // seq is only taken now, so nothing stored meanwhile can end up behind it.
    const kept = this.as(env.from === this.hot.owner ? null : env.from, () => {
      const devs = this.deviceIds();
      if (onWake) {
        // Held for and no ack (a frozen phone, a dead socket): pushed, like the devices that aren't in front.
        // Not one that took it and said the chat is muted there.
        const here = this.hereDevices();
        const to = new Set([...devs].filter((d) => !quiet.has(d) && (!here.has(d) || (hold.has(d) && !got.has(d)))));
        if (to.size) onWake(to);
      }
      const have = haveAdd(haveOf(got), except ?? '');
      if (haveAll(have, devs)) return false; // every device has it: zero writes
      const seq = this.storeMsg(env, now, have);
      // Every connected device that lacks it gets the stored copy: hidden ones
      // that weren't waited for, devices new since the live delivery, and
      // devices whose socket was replaced during the hold (a reload: the live
      // frame went to the old socket, the new one connected before the store).
      // A socket that just missed its ack gets it twice; the app drops duplicates.
      // `got`: a device took it live, so the others needn't tell the sender "delivered" again.
      const stored = JSON.stringify({ t: 'msgs', envs: [env], ks: [seq], ...(have ? { got: [0] } : {}) } satisfies ServerFrame);
      for (const ws of this.sockets()) {
        if (haveHas(have, this.deviceOf(ws))) continue;
        try {
          ws.send(stored);
        } catch {
          // closing: it stays stored for that device's next connect
        }
      }
      return true;
    });
    if (kept) await this.cleanupBy(now + this.retention());
    return 202;
  }

  /** Stores an envelope; `have`: the devices that already have it (haveOf). Returns its seq. */
  private storeMsg(env: Envelope, now: number, have: string): number {
    this.storedCount(); // know the regime before counting this one (and the newest row's ord)
    const e = this.edges();
    const seq = this.nextSeq(now);
    // The ordinal: one more than the newest row's (rows deleted in between only leave gaps).
    const ord = e.last + 1;
    this.sql.exec(
      'INSERT INTO msgs (seq, sender, id, env, ord, have) VALUES (?, ?, ?, ?, ?, ?)',
      seq, env.from, env.id, JSON.stringify(env), ord, have,
    );
    if (!e.any) e.first = ord;
    e.any = true;
    e.seq = seq;
    e.last = ord;
    // Some device already has it: not "waiting" for the sender's cap.
    this.added(env.from, have === '');
    if (this.seqOf.size > 5000) this.seqOf.clear();
    this.seqOf.set(`${env.from} ${env.id}`, seq);
    return seq;
  }

  /**
   * Devices with an open socket whose app is in the foreground (not `away`)
   * and answers: one that missed a hold (a phone frozen with the app open)
   * is not "here", so it is pushed like a hidden one.
   */
  private hereDevices(): Set<string> {
    const here = new Set<string>();
    for (const ws of this.sockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.device && !att.away && !this.lagging(ws, att)) here.add(att.device);
    }
    return here;
  }

  /** The open sockets, as holdSet wants them. */
  private holdSockets(): HoldSocket[] {
    const out: HoldSocket[] = [];
    for (const ws of this.sockets()) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.device) out.push({ device: att.device, away: att.away, lag: this.lagging(ws, att) });
    }
    return out;
  }

  /**
   * Did this socket miss a hold, with nothing heard from it since? A frame
   * clears the mark as it arrives (webSocketMessage). A keepalive ping is
   * answered by the runtime without waking this object, so it is looked up
   * here: one answered after the miss clears the mark too.
   */
  private lagging(ws: WebSocket, att: Attachment): boolean {
    if (att.lag === undefined) return false;
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws);
    if (!pinged || pinged.getTime() <= att.lag) return true;
    this.clearLag(ws, att);
    return false;
  }

  /** A socket missed a hold: not waited for again until it sends anything. Written once, not per miss. */
  private setLag(ws: WebSocket, at: number): void {
    try {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att && att.lag === undefined) ws.serializeAttachment({ ...att, lag: at } satisfies Attachment);
    } catch {
      // closed meanwhile
    }
  }

  private clearLag(ws: WebSocket, att: Attachment): void {
    const { lag: _lag, ...rest } = att;
    try {
      ws.serializeAttachment(rest satisfies Attachment);
    } catch {
      // closed meanwhile
    }
  }

  /**
   * Pushes a frame to the sockets of the devices in `hold` and waits for
   * their acks: LIVE_ACK_WAIT_MS for devices in front, AWAY_ACK_WAIT_MS for
   * hidden ones. The sockets of a device that misses its wait are marked
   * `lag`. Ends as soon as nobody is waited for any more (acked, timed out,
   * or its last socket closed). Returns the devices that acked; `quiet` gets
   * those among them that asked for no push (the chat is muted there).
   */
  private deliverLive(key: string, hold: Map<string, HoldKind>, frame: string, quiet: Set<string>): Promise<Set<string>> {
    return new Promise((resolve) => {
      const got = new Set<string>();
      /** Devices whose ack is still waited for. */
      const wait = new Set(hold.keys());
      /** The sockets the frame went to, by device: the ones marked when no ack comes. */
      const sent = new Map<string, WebSocket[]>();
      const timers: ReturnType<typeof setTimeout>[] = [];
      let over = false;
      const finish = () => {
        if (over) return;
        over = true;
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
        for (const t of timers) clearTimeout(t);
        resolve(got);
      };
      const entry = {
        ack: (device: string, hush: boolean) => {
          got.add(device);
          if (hush) quiet.add(device);
          wait.delete(device);
          if (!wait.size) finish();
        },
        drop: (device: string) => {
          if (wait.delete(device) && !wait.size) finish();
        },
      };
      this.inflight.set(key, entry);
      /** The wait of one kind is over: whoever of it is still waited for missed it. */
      const miss = (kind: HoldKind) => {
        const at = Date.now();
        for (const [d, k] of hold) {
          if (k !== kind || !wait.delete(d)) continue;
          for (const ws of sent.get(d) ?? []) this.setLag(ws, at);
        }
        if (!wait.size) finish();
      };
      const kinds = new Set(hold.values());
      if (kinds.has('away')) timers.push(setTimeout(() => miss('away'), AWAY_ACK_WAIT_MS));
      if (kinds.has('here')) timers.push(setTimeout(() => miss('here'), LIVE_ACK_WAIT_MS));
      for (const ws of this.sockets()) {
        const device = this.deviceOf(ws);
        if (!hold.has(device)) continue;
        try {
          ws.send(frame);
          const list = sent.get(device);
          if (list) list.push(ws);
          else sent.set(device, [ws]);
        } catch {
          // closing: its ack won't come, the timeout stores the message
        }
      }
    });
  }

  // ---------- Held envelopes: reminders and scheduled messages (shared/src/sched.ts) ----------

  /** A `later` frame to one socket. */
  private laterAnswer(ws: WebSocket, f: Extract<ServerFrame, { t: 'later' }>): void {
    try {
      ws.send(JSON.stringify(f));
    } catch {
      // closed meanwhile: the app asks again (a put or del is safe to repeat)
    }
  }

  /** The owner's devices that are connected learn what became of a scheduled message. */
  private tellLater(id: string, to: string, s: number): void {
    const f = JSON.stringify({ t: 'later', op: 'done', id, to, s } satisfies ServerFrame);
    for (const ws of this.sockets()) {
      try {
        ws.send(f);
      } catch {
        // closing
      }
    }
  }

  /** On connect: the scheduled messages that failed for good and nobody has seen yet. Reads only those rows. */
  private tellFailed(ws: WebSocket): void {
    const rows = this.sql.exec<{ dest: string; id: string; s: number }>('SELECT dest, id, s FROM later WHERE at = ?', LATER_FAILED_AT).toArray();
    if (rows.length !== this.hot.lf) this.setFailed(rows.length);
    for (const r of rows) this.laterAnswer(ws, { t: 'later', op: 'done', id: r.id, to: r.dest, s: r.s });
  }

  private setFailed(n: number): void {
    if (n > 0) this.hot.lf = n;
    else delete this.hot.lf;
    this.saveHot();
  }

  /**
   * Makes sure the alarm runs by `at` for a held envelope. The first one
   * starts held mode: the alarm that is set now is the cleanup's, and its
   * time is written down (`hot.cl`, one row, paid by the held envelope) so an
   * earlier alarm never loses it.
   */
  private async heldBy(at: number): Promise<void> {
    const cur = await this.ctx.storage.getAlarm();
    if (this.hot.cl === undefined) {
      this.hot.cl = schedEnter(cur);
      this.saveHot();
    }
    if (cur === null || cur > at) await this.setAlarm(at);
  }

  /**
   * A `later` frame from the owner's app: hold an envelope until its time
   * (`put`), take one back (`del`), list what is held (`list`), or say that a
   * failure was seen (`ack`). The rules of `put` are in laterPutCheck; a put
   * for an envelope that is being delivered at that moment is answered 409
   * and changes nothing (what became of the delivery is said as always).
   */
  private async onLater(ws: WebSocket, frame: Extract<ClientFrame, { t: 'later' }>): Promise<void> {
    const owner = this.owner();
    if (!owner) return;
    const ok = this.rateOk('later', LATER_FRAMES_PER_MINUTE);
    if (frame.op === 'list') {
      // Too fast: no answer at all (an empty list would say "nothing is held").
      if (!ok) return;
      const list = this.sql
        .exec<{ at: number; dest: string; id: string; s: number }>('SELECT at, dest, id, s FROM later')
        .toArray()
        .map((r) => ({ id: r.id, to: r.dest, at: r.at, s: r.s }));
      return this.laterAnswer(ws, { t: 'later', op: 'list', list });
    }
    if (frame.op === 'ack') {
      if (this.sql.exec('DELETE FROM later WHERE at = ? AND dest = ? AND id = ?', LATER_FAILED_AT, frame.to, frame.id).rowsWritten) this.setFailed((this.hot.lf ?? 1) - 1);
      return;
    }
    if (frame.op === 'del') {
      let s = ok ? 404 : 429;
      // One that is being delivered right now is no longer held: too late.
      if (ok && !this.firing.has(`${frame.to} ${frame.id}`)) {
        const row = this.sql.exec<{ at: number; s: number }>('SELECT at, s FROM later WHERE dest = ? AND id = ?', frame.to, frame.id).toArray()[0];
        if (row) {
          this.sql.exec('DELETE FROM later WHERE at = ? AND dest = ? AND id = ?', row.at, frame.to, frame.id);
          // One that failed was not held any more: the answer is the status it failed with (and that counts as seen).
          if (row.s) {
            this.setFailed((this.hot.lf ?? 1) - 1);
            s = row.s === 200 || row.s === 404 ? 400 : row.s;
          } else s = 200;
        }
      }
      return this.laterAnswer(ws, { t: 'later', op: 'del', id: frame.id, to: frame.to, s });
    }
    if (frame.op !== 'put') return;
    const { env, at } = frame;
    const reply = (s: number) => this.laterAnswer(ws, { t: 'later', op: 'put', id: env.id, to: env.to, s });
    if (!ok) return reply(429);
    const now = Date.now();
    const bad = laterPutCheck(env, at, now, owner, this.dev);
    if (bad) return reply(bad);
    if (frame.h !== undefined && !HOST_RE.test(frame.h)) return reply(400);
    if (!(await verifyEd25519(env.from, env.sig, envelopeSigningBytes(env)))) return reply(400);
    // From here in one piece: the limit, the row it replaces, the new row.
    // The one it would replace is being delivered right now: it goes as it is, and nothing takes its place.
    if (this.firing.has(`${env.to} ${env.id}`)) return reply(409);
    const rows = this.sql.exec<{ at: number; dest: string; id: string; s: number }>('SELECT at, dest, id, s FROM later').toArray();
    const old = rows.find((r) => r.dest === env.to && r.id === env.id);
    const others = rows.filter((r) => r !== old && r.s === 0);
    const held = { self: others.filter((r) => r.dest === owner).length, peer: others.filter((r) => r.dest !== owner).length };
    if (laterFull(env.to === owner, held)) return reply(507);
    if (old) {
      // The same recipient and id: the new one takes its place (a changed time, an edit).
      this.sql.exec('DELETE FROM later WHERE at = ? AND dest = ? AND id = ?', old.at, old.dest, old.id);
      if (old.s) this.setFailed((this.hot.lf ?? 1) - 1);
    }
    this.sql.exec(
      'INSERT INTO later (at, dest, id, env, h, hk, tries, s) VALUES (?, ?, ?, ?, ?, ?, 0, 0)',
      at, env.to, env.id, JSON.stringify(env), frame.h ?? null, frame.hk ?? null,
    );
    await this.heldBy(at);
    reply(202);
  }

  /**
   * Delivers the held envelopes that are due. To the owner's own key (a
   * reminder): into this inbox like any message, for every device, with a
   * push for the devices that are not in front (a copy to myself pushes
   * nowhere else). To someone else (a scheduled message): handed to their
   * inbox, on this server or another one. `over`: the inbox is past its
   * daily read cap; the owner's own few rows still go, the rest waits.
   * `left`: due rows this run did not take.
   */
  private async fireHeld(now: number, over: boolean): Promise<{ self: number; out: number; retry: number; failed: number; left: boolean }> {
    const res = { self: 0, out: 0, retry: 0, failed: 0, left: false };
    const owner = this.owner();
    if (!owner) return res;
    const rows = this.sql
      .exec<LaterRow & Record<string, SqlStorageValue>>('SELECT at, dest, id, env, h, hk, tries FROM later WHERE at <= ? ORDER BY at LIMIT ?', now, LATER_PER_RUN + 1)
      .toArray();
    if (rows.length > LATER_PER_RUN) {
      rows.pop();
      res.left = true;
    }
    if (!rows.length) return res;
    const wake = new Set<string>();
    const onWake = (to: Set<string>) => {
      for (const d of to) wake.add(d);
    };
    const gone = (r: LaterRow) => this.sql.exec('DELETE FROM later WHERE at = ? AND dest = ? AND id = ?', r.at, r.dest, r.id);
    /** Tried again at `at` (the key moves, so the row is written anew). */
    const again = (r: LaterRow, at: number) => {
      this.sql.exec('UPDATE later SET at = ?, tries = ? WHERE at = ? AND dest = ? AND id = ?', at, r.tries + 1, r.at, r.dest, r.id);
      res.retry++;
    };
    /** Failed for good: the row stays without its envelope until a device says it saw that. */
    const failed = (r: LaterRow, s: number) => {
      res.failed++;
      this.tellLater(r.id, r.dest, s);
      if ((this.hot.lf ?? 0) >= MAX_LATER_FAILED) return void gone(r);
      if (this.sql.exec("UPDATE later SET at = ?, env = '', s = ? WHERE at = ? AND dest = ? AND id = ?", LATER_FAILED_AT, s, r.at, r.dest, r.id).rowsWritten) this.setFailed((this.hot.lf ?? 0) + 1);
    };
    const one = async (r: LaterRow): Promise<void> => {
      let env: Envelope | null = null;
      try {
        env = parseEnvelope(JSON.parse(r.env));
      } catch {
        // not an envelope: handled below
      }
      if (r.dest === owner) {
        // A reminder nothing can open any more (not an envelope of this version, a key out of time): it goes.
        if (!env || !envKeyOk(env, now)) {
          gone(r);
          res.failed++;
          return;
        }
        const st = await this.acceptEnv(env, now, undefined, onWake);
        if (st === 202) {
          gone(r);
          res.self++;
        } else again(r, Date.now() + LATER_FULL_RETRY_MS); // this inbox is full: later
        return;
      }
      if (!env) return failed(r, 400);
      // Out of time: the key it is sealed to expires too soon for another try.
      if (now > rkeyExpiry(env.k) - LATER_GIVE_UP_MS) return failed(r, LATER_TIMED_OUT);
      let st = 0;
      try {
        st =
          r.h || r.hk
            ? await fedSendHeld(this.env, owner, r.dest, r.h ?? '', r.hk ?? '', r.env, r.tries > 0)
            : await this.env.INBOX.get(this.env.INBOX.idFromName(r.dest)).heldSend(r.dest, r.env, r.tries > 0);
      } catch {
        st = 0; // no answer: tried again
      }
      const what = laterOutcome(st);
      if (what === 'done') {
        gone(r);
        res.out++;
        this.tellLater(r.id, r.dest, 202);
      } else if (what === 'fail') failed(r, st);
      else {
        const at = laterRetryAt(r.tries + 1, Date.now(), env.k);
        if (at === null) failed(r, LATER_TIMED_OUT);
        else again(r, at);
      }
    };
    // Started together (each runs up to its first wait), so the reminders share one wait for the devices' acks.
    const jobs: Promise<void>[] = [];
    for (const r of rows) {
      const key = `${r.dest} ${r.id}`;
      if (this.firing.has(key)) continue; // an earlier run still waits for its answer
      if (over && r.dest !== owner) {
        res.left = true;
        continue;
      }
      this.firing.add(key);
      jobs.push(one(r).finally(() => this.firing.delete(key)));
    }
    await Promise.all(jobs);
    if (wake.size) this.ctx.waitUntil(this.pushAll(now, wake));
    return res;
  }

  // ---------- The alarm: held envelopes, and the retention cleanup ----------

  /**
   * The one alarm of this inbox (shared/src/sched.ts). While nothing is held
   * it is the cleanup's: the cleanup runs and sets its next alarm, nothing
   * else is read or written. In held mode it is a small scheduler: the held
   * envelopes that are due, the cleanup only if its own time (`hot.cl`) has
   * come, then one alarm for whichever is next; and once nothing is held any
   * more, the alarm is the cleanup's again.
   */
  async alarm(): Promise<void> {
    if (!this.hasSchema) return;
    const t0 = Date.now();
    const over = this.overReadCap();
    // Nothing is held (`hot.cl` undefined): the alarm is the cleanup's, and this run is what it always was.
    const heldMode = this.hot.cl !== undefined;
    const did = heldMode ? await this.fireHeld(t0, over) : { self: 0, out: 0, retry: 0, failed: 0, left: false };
    const now = Date.now();
    let cleaned = false;
    /** When the cleanup is due next, if it ran now (null: nothing to clean up). */
    let after: number | null | undefined;
    if (schedCleanupDue(heldMode ? this.hot.cl : undefined, now)) {
      // Over the daily read cap: the cleanup waits for the new day.
      after = over ? (Math.floor(now / 86_400_000) + 1) * 86_400_000 + 60_000 : await this.cleanup(now);
      cleaned = !over;
    }
    if (this.hot.cl === undefined) {
      // Still nothing held: one alarm for the cleanup, no row but the alarm's own.
      const next = after ?? null;
      this.alarmSet = next !== null;
      if (next !== null) await this.setAlarm(next);
      if (this.dev) console.log(`[alarm] cleanup=${cleaned ? 1 : 0} next=${next === null ? 'none' : `${Math.round((next - now) / 1000)}s`} ms=${Date.now() - t0}`);
      this.meterTail('inbox:alarm');
      return;
    }
    // Held mode (also if it began while the cleanup above ran): the cleanup's time as it is now.
    const cl = after !== undefined ? schedKeep(after) : this.hot.cl;
    const end = Date.now();
    // The next held envelope: one row (the key is ordered by time). After `t0`, the moment the due ones were
    // read: one that came due while this run waited is found here, and the alarm comes again for it at once.
    const ahead = this.sql.exec<{ at: number }>('SELECT at FROM later WHERE at > ? ORDER BY at LIMIT 1', t0).toArray()[0]?.at;
    let held = ahead !== undefined && ahead < LATER_FAILED_AT ? ahead : null;
    if (did.left) {
      const soon = over ? (Math.floor(end / 86_400_000) + 1) * 86_400_000 + 60_000 : end + SCHED_MIN_GAP_MS;
      held = held === null ? soon : Math.min(held, soon);
    }
    const cleanupAt = cl === SCHED_NO_CLEANUP ? null : cl;
    const next = schedNext(end, held, cleanupAt);
    if (schedStay(held)) {
      if (this.hot.cl !== cl) {
        this.hot.cl = cl;
        this.saveHot();
      }
    } else {
      // The last held envelope is gone: the alarm is the cleanup's alone again, and nothing is written down for it.
      delete this.hot.cl;
      this.saveHot();
    }
    this.alarmSet = !schedStay(held) && next !== null;
    if (next !== null) await this.setAlarm(next);
    // Dev log: what this run did and how long the inbox was at it (the time an alarm keeps it awake is what costs).
    if (this.dev) {
      console.log(
        `[alarm] self=${did.self} out=${did.out} retry=${did.retry} failed=${did.failed} left=${did.left ? 1 : 0} cleanup=${cleaned ? 1 : 0} ` +
          `next=${next === null ? 'none' : `${Math.round((next - end) / 1000)}s`} ms=${Date.now() - t0}`,
      );
    }
    // Dev log only: the alarm's rows stay counted for the next event's flush, as before.
    this.meterTail('inbox:alarm');
  }

  // ---------- Retention ----------

  /**
   * The retention cleanup: devices not seen for too long, messages and files
   * past the retention, and the small things that expire. Returns when it is
   * due next (null: nothing is kept that could expire).
   */
  private async cleanup(now: number): Promise<number | null> {
    // "seen" is only written on connect: a socket open for weeks is not stale.
    const online = new Set(this.sockets().map((ws) => this.deviceOf(ws)));
    // `seen` may be up to a day older than the device's last connect (see DEVICE_SEEN_GRANULARITY_MS):
    // a device is forgotten that much later, never sooner.
    const stale = now - this.cfg().deviceForgetDays * DAY_MS - DEVICE_SEEN_GRANULARITY_MS;
    let dropped = false;
    for (const d of this.sql.exec<{ id: string }>('SELECT id FROM devices WHERE seen < ?', stale).toArray()) {
      if (online.has(d.id)) continue;
      this.dropDevice(d.id);
      dropped = true;
    }
    // Only a device that went can leave rows every remaining device has (see sweep).
    if (dropped) this.sweep();
    // seq is the arrival time in microseconds: expiry is a range on the key.
    const keep = this.retention();
    const oldMsgs = this.sql.exec('DELETE FROM msgs WHERE seq < ?', (now - keep) * 1000).rowsWritten;
    const oldBlobs = this.sql.exec('DELETE FROM blobs WHERE created < ?', now - keep).rowsWritten;
    if (oldBlobs) this.sql.exec('DELETE FROM blob_done WHERE NOT EXISTS (SELECT 1 FROM blobs WHERE blobs.id = blob_done.id)');
    this.sql.exec('DELETE FROM auth_nonces WHERE exp < ?', now);
    this.sql.exec('DELETE FROM gone WHERE at < ?', now - GONE_KEEP_DAYS * DAY_MS);
    this.sql.exec('DELETE FROM strangers WHERE at < ?', now - STRANGER_KEEP_DAYS * DAY_MS);
    // Senders' read counts of earlier days (they count for nothing any more).
    for (const [k, v] of this.kv.list<{ day: number }>({ prefix: 'sr:' })) if (v.day !== utcDay(now)) this.kv.delete(k);
    const shareNext = await this.sweepShared(now);
    // Counts are only rebuilt when rows went (the sweep does it itself).
    if (oldMsgs || oldBlobs) this.invalidate();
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
    // Expiry runs at most once a day per inbox (what is due sooner waits for that run);
    // only a shared file's grace time brings the alarm earlier.
    const expiry = stored === null ? null : Math.max(stored, now + DAY_MS);
    const next = expiry === null ? shareNext : shareNext === null ? expiry : Math.min(expiry, shareNext);
    return next === null ? null : Math.max(next, now + 60_000);
  }
}
