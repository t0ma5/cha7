// RegistryDO: a single instance (idFromName("registry")) that owns the admin,
// the invites and the member list. Redemption is atomic here. Removed or
// self-deleted members are tombstoned: their inbox is wiped and inboxes stop
// accepting their messages (see InboxDO.memberOk).

import { DurableObject } from 'cloudflare:workers';
import {
  DAY_MS,
  DEFAULT_CONFIG,
  parseConfig,
  type ServerConfig,
  AUTH_SKEW_MS,
  BOOTSTRAP_RE,
  BOOTSTRAP_RULE,
  BOOTSTRAP_WHERE,
  H_FROM,
  H_SIG,
  H_TS,
  HASH_RE,
  LINK_ID_RE,
  LINK_MAX_READS,
  linkReadGraceMs,
  LINK_PART_BYTES,
  LINK_TTL_MS,
  MAX_LINK_PARTS,
  linkPutSigningBytes,
  toB64url,
  INVITE_TTL_MS,
  NONCE16_RE,
  PUBKEY_RE,
  SIG_RE,
  REDEEM_RE,
  adminSigningBytes,
  joinSigningBytes,
  parseApiPath,
  FED_OPS,
  HOST_RE,
  MAX_FED_PEERS,
  FED_GONE_KEPT,
  PROTOCOL_VERSION,
  cleanHost,
  fedAdd,
  fedLive,
  fedMove,
  fedOrigin,
  fedRemove,
  type FedOp,
  type FedPeer,
  type FedResponse,
  type FedRow,
  type InviteResponse,
  type JoinResponse,
  type InvitesResponse,
  type MembersResponse,
  type SignedAction,
  ACCOUNT_ID_RE,
  parseUsage,
  parseRowsBy,
  parseTurnMonth,
  parseYesterday,
  usageCut,
  relayAllowanceUsed,
  sameUtcMonth,
  turnMonthQuery,
  usageQueries,
  usageMode,
  emptyUsageParts,
  TURN_FREE_BYTES,
  type UsageAnswers,
  type UsageQuery,
  type UsageResponse,
  type UsageStore,
  sumStore,
  STORE_REPORT_MAX,
  MAX_PK_DATA_BYTES,
  MAX_PK_PER_ACCOUNT,
  MIN_PK_DATA_BYTES,
  PK_DATA_PUTS_PER_DAY,
  PK_GETS_PER_MINUTE,
  signedAdd,
  signedOver,
  signedStart,
  type SignedCount,
  PK_ID_RE,
  PK_META_RE,
  PK_WRAP_HEADER,
  PK_WRAP_RE,
  PK_DATA_UNNAMED,
  parsePkFor,
  pkDataSigningBytes,
  type PkDataResponse,
  type PkListResponse,
  WAIT_AUTH_S,
  untilMidnight,
  untilNextMinute,
} from '@cha7/shared';
import { meteredSql } from './meter.ts';
import { issueCert, json, noContent, readBytesCapped, readJsonObject, safeEqual, serverKey, sha256b64, stale, text, verifyEd25519, SAFE_HEADERS, isCanonicalPub } from './util.ts';
import { fedAnnounce, fedAsk, fedProbe, fedVersionFile } from './fed.ts';

const MAX_API_BODY = 4 * 1024;
const MAX_OPEN_INVITES = 100;
/** Bump when migrate() changes. */
const REGISTRY_SCHEMA = 6;
/** Inbox calls per request or alarm (Workers Free allows 50 subrequests). */
const FANOUT_BATCH = 40;
/** A call that keeps failing is dropped after this many tries (an inbox asks the registry about a member again once what it remembers runs out: up to a week). */
const FANOUT_TRIES = 10;
/** A removal is sent to every inbox again (on a repeated delete or remove) at most this often per removed key... */
const RESEND_EVERY_MS = 3600_000;
/** TURN credentials last this long: longer than any P2P chat (a relayed allocation can't outlive them). */
const TURN_TTL_S = 4 * 3600;
/** Credentials a member may fetch per UTC day (one per P2P chat they start or join). */
const TURN_PER_MEMBER_PER_DAY = 30;
/** "Usage today": Cloudflare is asked again at most this often... */
const USAGE_REUSE_MS = 5 * 60_000;
/** ...or, when the admin presses Refresh, this often. */
const USAGE_FRESH_MS = 30_000;
/** This month's TURN data (is the relay allowance used up?) is asked again at most this often, when someone fetches credentials. */
const TURN_MONTH_REUSE_MS = 3600_000;
const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';

/** Optional Worker secrets (not in wrangler's `secrets.required`, so not in the generated Env). */
type OptionalEnv = Env & {
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  /** "Usage today": an API token with Account Analytics: Read, and the account's id. */
  CF_ANALYTICS_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  /**
   * Optional, a plain variable: the name cha7's Pages Functions run under
   * ("pages-worker--<id>-production"), when other Pages projects on the
   * account have Functions too. The card then shows cha7's own requests.
   */
  CF_PAGES_SCRIPT?: string;
  /**
   * Optional, a plain variable: this Worker's own name, when cha7 runs as
   * one Worker (no Pages project). The card then counts that Worker's
   * requests. CF_PAGES_SCRIPT, if set, wins (shared/src/usage.ts usageMode).
   */
  WORKER_NAME?: string;
};

/**
 * Only well-formed ICE servers from Cloudflare's answer. URLs on port 53 are
 * dropped: browsers block that port, and without trickle ICE a dead URL only
 * delays the gathering.
 */
function cleanIceServers(x: unknown): { urls: string[]; username?: string; credential?: string }[] {
  if (!Array.isArray(x)) return [];
  const out: { urls: string[]; username?: string; credential?: string }[] = [];
  for (const s of x.slice(0, 4) as Record<string, unknown>[]) {
    if (typeof s !== 'object' || s === null) continue;
    const raw = Array.isArray(s.urls) ? s.urls : typeof s.urls === 'string' ? [s.urls] : [];
    // TURN only (the app adds its own STUN), well-formed, never port 53.
    const ok = raw.filter(
      (u): u is string => typeof u === 'string' && u.length < 200 && /^turns?:[a-z0-9.-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/i.test(u) && !/:53(\?|$)/.test(u),
    );
    // Three are enough (UDP, TCP, TLS on 443 for strict firewalls): every URL
    // adds relay candidates, a slower gathering and a bigger SDP.
    const pick = (re: RegExp) => ok.find((u) => re.test(u));
    const urls = [pick(/^turn:.*transport=udp/i), pick(/^turn:.*:3478\?transport=tcp/i) ?? pick(/^turn:.*transport=tcp/i), pick(/^turns:.*:443(\?|$)/i) ?? pick(/^turns:/i)]
      .filter((u): u is string => !!u);
    if (!urls.length) continue;
    const entry: { urls: string[]; username?: string; credential?: string } = { urls };
    if (typeof s.username === 'string' && s.username.length < 512) entry.username = s.username;
    if (typeof s.credential === 'string' && s.credential.length < 512) entry.credential = s.credential;
    out.push(entry);
  }
  return out;
}
/** ...and only this long after the removal: a day of repeats, then no more (an inbox that still missed it asks the registry again once what it remembers runs out, within a week). */
const RESEND_WINDOW_MS = DAY_MS;
/** Link drops held at once (each up to MAX_LINK_PARTS rows). */
const MAX_LINK_ROWS = 64;
/** Device-link bundles one member can have waiting at once. */
const MAX_LINK_DROPS_PER_MEMBER = 2;

export class RegistryDO extends DurableObject<Env> {
  private sql: SqlStorage;
  /** The DO's key-value store, counted by the meter like SQL (see meter.ts). */
  private kv: SyncKvStorage;
  private meter: (label: string, note?: string) => unknown;
  /** Counts rows written outside SQL and KV: a `setAlarm` is one. */
  private wrote: (n?: number) => void;
  /** Server settings (admin-editable), cached until changed. */
  private cfg: ServerConfig | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const m = meteredSql(ctx.storage.sql, ctx.storage.kv, env);
    this.sql = m.sql;
    this.kv = m.kv;
    this.meter = m.flush;
    this.wrote = m.wrote;
    queueMicrotask(() => this.meter('registry:wake', ''));
    // One KV read per wake instead of re-checking every table (rows read are billed).
    if ((this.kv.get<number>('schema') ?? 0) < REGISTRY_SCHEMA) this.migrate();
  }

  private migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (
        pub TEXT PRIMARY KEY, joined INTEGER NOT NULL, admin INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS invites (
        hash TEXT PRIMARY KEY, created INTEGER NOT NULL, exp INTEGER NOT NULL, used_by TEXT
      );
      CREATE TABLE IF NOT EXISTS deleted (pub TEXT PRIMARY KEY, at INTEGER NOT NULL, told INTEGER NOT NULL DEFAULT 0);
      -- Single-use nonces for signed actions (replay guard within the skew window).
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL);
    `);
    // One-time encrypted bundles for linking a new device (key: QR secret + typed code).
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS linkdrop (
        id TEXT NOT NULL, part INTEGER NOT NULL, total INTEGER NOT NULL, owner TEXT NOT NULL,
        exp INTEGER NOT NULL, data BLOB NOT NULL, reads INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (id, part)
      );
    `);
    // v3: who created each invite, and who invited each member (admin can trace and prune).
    const inviteCols = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('invites')").toArray();
    if (!inviteCols.some((c) => c.name === 'created_by')) this.sql.exec('ALTER TABLE invites ADD COLUMN created_by TEXT');
    const memberCols = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('members')").toArray();
    if (!memberCols.some((c) => c.name === 'invited_by')) this.sql.exec('ALTER TABLE members ADD COLUMN invited_by TEXT');
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS invites_by ON invites (created_by, created);
      CREATE INDEX IF NOT EXISTS nonces_exp ON nonces (exp);
      CREATE INDEX IF NOT EXISTS invites_open ON invites (used_by, exp);
      CREATE INDEX IF NOT EXISTS linkdrop_exp ON linkdrop (exp);
    `);
    // v4: calls to every inbox (removals, new settings) still to make. Kept in
    // storage so a crash or a long member list can't drop them halfway.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS fanout (
        pub TEXT NOT NULL, kind TEXT NOT NULL, arg TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (pub, kind, arg)
      ) WITHOUT ROWID;
    `);
    // v5: when a removal was last sent to every inbox again (see resendForget).
    const deletedCols = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('deleted')").toArray();
    if (!deletedCols.some((c) => c.name === 'told')) this.sql.exec('ALTER TABLE deleted ADD COLUMN told INTEGER NOT NULL DEFAULT 0');
    // v6: passkey backup (shared/src/passkey.ts). Ciphertext only: per passkey
    // the account seed sealed for it (and its sealed label), per account one
    // sealed blob of contacts, groups and keys.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pkwrap (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, wrap TEXT NOT NULL, meta TEXT NOT NULL, at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS pkwrap_owner ON pkwrap (owner);
      CREATE TABLE IF NOT EXISTS pkdata (owner TEXT PRIMARY KEY, data BLOB NOT NULL, at INTEGER NOT NULL);
    `);
    this.kv.put('schema', REGISTRY_SCHEMA);
  }

  async fetch(req: Request): Promise<Response> {
    const action = new URL(req.url).pathname.split('/')[2] ?? '?';
    // The read cap of the UTC day. "config" stays open so the admin can always
    // raise it, "usage" so they can see why, and "remove" so the admin can
    // still remove a member (for anyone else it stays closed: see
    // removeMember). Inboxes' membership checks (RPC) are not counted against it.
    const over = this.readsToday().n >= this.config().registryDailyReads;
    if (over && action !== 'config' && action !== 'usage' && action !== 'remove') return this.overCap();
    try {
      return await this.route(req, over);
    } finally {
      const { read } = this.meter(`registry:${action}`) as { read: number };
      this.countReads(read);
    }
  }

  private overCap(): Response {
    return text(503, 'The server reached its daily limit. It works again after 00:00 UTC.', untilMidnight(Date.now()));
  }

  private reads: { day: number; n: number; saved: number } | undefined;

  private readsToday(): { day: number; n: number; saved: number } {
    const day = Math.floor(Date.now() / DAY_MS);
    if (!this.reads || this.reads.day !== day) {
      const saved = this.kv.get<{ day: number; n: number }>('reads');
      const n = saved && saved.day === day ? saved.n : 0;
      this.reads = { day, n, saved: n };
    }
    return this.reads;
  }

  private countReads(n: number): void {
    if (!n) return;
    const r = this.readsToday();
    r.n += n;
    if (r.n - r.saved >= 10_000) {
      r.saved = r.n;
      this.kv.put('reads', { day: r.day, n: r.n });
    }
  }

  private async route(req: Request, over = false): Promise<Response> {
    const seg = new URL(req.url).pathname.split('/').filter(Boolean);
    const action = seg[0] === 'api' ? parseApiPath(seg.slice(1)) : null;
    if (!action) return text(404);
    if (action === 'linkget') return req.method === 'GET' ? this.linkGet(new URL(req.url)) : text(405);
    if (action === 'pkget') return req.method === 'GET' ? this.pkGet(new URL(req.url)) : text(405);
    if (req.method !== 'POST') return text(405);
    if (action === 'pkdata') return this.pkData(req, new URL(req.url));
    if (action === 'linkput') return this.linkPut(req, new URL(req.url));
    if (action === 'linkdone') return this.linkDone(new URL(req.url));
    const body = await readJsonObject(req, MAX_API_BODY);
    if (body instanceof Response) return body;
    if (action === 'invite') return this.createInvite(body);
    if (action === 'members') return this.listMembers(body);
    if (action === 'remove') return this.removeMember(body, over);
    if (action === 'delete') return this.deleteSelf(body);
    if (action === 'config') return this.configAction(body);
    if (action === 'turn') return this.turnServers(body);
    if (action === 'invites') return this.listInvites(body);
    if (action === 'uninvite') return this.deleteInvite(body);
    if (action === 'usage') return this.usage(body);
    if (action === 'pkput') return this.pkPut(body);
    if (action === 'pkdel') return this.pkDel(body);
    if (action === 'pklist') return this.pkList(body);
    if (action === 'fed') return this.fedAction(body, new URL(req.url).host);
    return this.join(action as 'bootstrap' | 'join', body);
  }

  // ---------- Device link drop ----------

  /** The new device decrypted the bundle: delete it now instead of waiting for expiry. */
  private linkDone(url: URL): Response {
    const id = url.searchParams.get('id') ?? '';
    if (!LINK_ID_RE.test(id)) return text(400);
    this.sql.exec('DELETE FROM linkdrop WHERE id = ?', id);
    return noContent();
  }

  /** A member uploads one encrypted part of a link bundle (signed, binary body). */
  private async linkPut(req: Request, url: URL): Promise<Response> {
    const by = req.headers.get(H_FROM) ?? '';
    const tsRaw = req.headers.get(H_TS) ?? '';
    const sig = req.headers.get(H_SIG) ?? '';
    const id = url.searchParams.get('id') ?? '';
    const part = Number(url.searchParams.get('part'));
    const total = Number(url.searchParams.get('n'));
    if (!isCanonicalPub(by) || !/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig) || !LINK_ID_RE.test(id)) return text(400);
    if (!Number.isInteger(part) || !Number.isInteger(total) || total < 1 || total > MAX_LINK_PARTS || part < 0 || part >= total)
      return text(400);
    const ts = Number(tsRaw);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    const body = await readBytesCapped(req, LINK_PART_BYTES + 64);
    if (body === null) return text(413);
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
    if (!(await verifyEd25519(by, sig, linkPutSigningBytes(id, part, total, ts, hash)))) return text(401, '', WAIT_AUTH_S);
    if (!this.isMember(by)) return text(403, '', WAIT_AUTH_S);
    this.sql.exec('DELETE FROM linkdrop WHERE exp < ?', now);
    const owner = this.sql.exec<{ owner: string }>('SELECT owner FROM linkdrop WHERE id = ? LIMIT 1', id).toArray()[0]?.owner;
    if (owner && owner !== by) return text(409);
    if (!owner) {
      if (this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM linkdrop').one().n >= MAX_LINK_ROWS * MAX_LINK_PARTS)
        return text(429);
      // One member can't fill every slot and block device linking for everyone.
      const mine = this.sql.exec<{ n: number }>('SELECT COUNT(DISTINCT id) AS n FROM linkdrop WHERE owner = ?', by).one().n;
      if (mine >= MAX_LINK_DROPS_PER_MEMBER) return text(429);
    }
    // Re-uploading a part (a retry, or a replayed request within the 2-minute
    // window) keeps its read counter and its expiry: the drop still dies 10
    // minutes after it was first made, however often a part is sent again.
    const first = this.sql.exec<{ exp: number }>('SELECT exp FROM linkdrop WHERE id = ? LIMIT 1', id).toArray()[0]?.exp;
    this.sql.exec(
      `INSERT INTO linkdrop (id, part, total, owner, exp, data) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id, part) DO UPDATE SET total = excluded.total, data = excluded.data`,
      id, part, total, by, first ?? now + LINK_TTL_MS, body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
    );
    return noContent();
  }

  /**
   * The new device fetches a part. No login (it has no account yet): the
   * 128-bit id is the secret, the content is encrypted with a key that only
   * travels in the QR code, and everything expires after 10 minutes (LINK_TTL_MS).
   */
  private linkGet(url: URL): Response {
    const id = url.searchParams.get('id') ?? '';
    const part = Number(url.searchParams.get('part'));
    if (!LINK_ID_RE.test(id) || !Number.isInteger(part) || part < 0 || part >= MAX_LINK_PARTS) return text(400);
    // Each download starts at part 0. One download only: a second start
    // deletes the drop (see LINK_MAX_READS). The first one shortens the life
    // of every part to the rest of that download: 2 min + 1 min per part
    // (linkReadGraceMs), never past the drop's own expiry. The app keeps the
    // parts it got, so a broken download goes on from part i > 0.
    if (part === 0) {
      const r = this.sql.exec<{ reads: number; total: number }>('SELECT reads, total FROM linkdrop WHERE id = ? AND part = 0', id).toArray()[0];
      if (r && r.reads >= LINK_MAX_READS) {
        this.sql.exec('DELETE FROM linkdrop WHERE id = ?', id);
        return text(404);
      }
      if (r) {
        this.sql.exec('UPDATE linkdrop SET reads = reads + 1 WHERE id = ? AND part = 0', id);
        this.sql.exec('UPDATE linkdrop SET exp = MIN(exp, ?) WHERE id = ?', Date.now() + linkReadGraceMs(r.total), id);
      }
    }
    const row = this.sql
      .exec<{ data: ArrayBuffer; total: number }>('SELECT data, total FROM linkdrop WHERE id = ? AND part = ? AND exp > ?', id, part, Date.now())
      .toArray()[0];
    if (!row) return text(404);
    return new Response(row.data, {
      status: 200,
      headers: { ...SAFE_HEADERS, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Cha7-Total': String(row.total) },
    });
  }

  // ---------- Passkey backup (shared/src/passkey.ts) ----------

  private pkCount(owner: string): number {
    return this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM pkwrap WHERE owner = ?', owner).one().n;
  }

  /**
   * A member replaces their account's sealed data blob (signed headers, binary
   * body, like a link part). An older or repeated timestamp is refused, so a
   * recorded request can't put an old blob back. Without a saved passkey only
   * the upload that starts saving the first one (`first=1`, signed) is taken.
   * `for=` (signed) names the passkeys the blob was sealed for: an upload that
   * leaves out one the account has saved is refused (412).
   */
  private async pkData(req: Request, url: URL): Promise<Response> {
    const by = req.headers.get(H_FROM) ?? '';
    const tsRaw = req.headers.get(H_TS) ?? '';
    const sig = req.headers.get(H_SIG) ?? '';
    const first = url.searchParams.get('first') === '1' ? '1' : '';
    const named = url.searchParams.get('for') ?? '';
    const ids = parsePkFor(named);
    if (!ids) return text(400);
    if (!isCanonicalPub(by) || !/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig)) return text(400);
    const ts = Number(tsRaw);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    const body = await readBytesCapped(req, MAX_PK_DATA_BYTES);
    if (body === null) return text(413);
    if (body.length < MIN_PK_DATA_BYTES) return text(400);
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
    const srv = await this.serverPub();
    if (!srv) return text(503);
    if (!(await verifyEd25519(by, sig, pkDataSigningBytes(srv, by, first, ts, hash, named)))) return text(401, '', WAIT_AUTH_S);
    if (!this.isMember(by)) return text(403, '', WAIT_AUTH_S);
    const held = this.sql.exec<{ id: string }>('SELECT id FROM pkwrap WHERE owner = ?', by).toArray();
    const keys = held.length;
    if (!keys && !first) return text(410, 'No passkey is saved for this account.');
    // Every saved passkey must be named: the blob carries one copy of the chain per passkey.
    if (held.some((w) => !ids.includes(w.id))) return text(PK_DATA_UNNAMED, 'Your saved passkeys changed. Try again.');
    const old = this.sql.exec<{ at: number }>('SELECT at FROM pkdata WHERE owner = ?', by).toArray()[0];
    if (old && ts <= old.at) return text(409, 'A newer copy is already stored.');
    const day = Math.floor(now / DAY_MS);
    const used = this.kv.get<{ day: number; n: number }>(`pkd:${by}`);
    const n = used && used.day === day ? used.n : 0;
    if (n >= PK_DATA_PUTS_PER_DAY) return text(429, 'Too many passkey backup changes today. Try again tomorrow.', untilMidnight(now));
    this.kv.put(`pkd:${by}`, { day, n: n + 1 });
    this.sql.exec(
      'INSERT OR REPLACE INTO pkdata (owner, data, at) VALUES (?, ?, ?)',
      by, body.buffer.slice(body.byteOffset, body.byteOffset + body.length), ts,
    );
    return json(200, { keys } satisfies PkDataResponse);
  }

  /** A member saves a passkey's wrap (the account seed sealed for that passkey) and its sealed label. The data blob must be there first. */
  private async pkPut(b: Record<string, unknown>): Promise<Response> {
    const { id, wrap, meta } = b;
    if (typeof id !== 'string' || !PK_ID_RE.test(id)) return text(400);
    if (typeof wrap !== 'string' || !PK_WRAP_RE.test(wrap)) return text(400);
    if (typeof meta !== 'string' || !PK_META_RE.test(meta)) return text(400);
    const by = await this.checkSigned(b, 'pkput', [id, wrap, meta], this.memberGate);
    if (by instanceof Response) return by;
    const owner = this.sql.exec<{ owner: string }>('SELECT owner FROM pkwrap WHERE id = ?', id).toArray()[0]?.owner;
    if (owner && owner !== by) return text(409, 'That passkey already holds another account.');
    if (!owner && this.pkCount(by) >= MAX_PK_PER_ACCOUNT) return text(429, `You have ${MAX_PK_PER_ACCOUNT} passkeys saved. Remove one first.`);
    if (!this.sql.exec('SELECT 1 FROM pkdata WHERE owner = ?', by).toArray().length) return text(409, 'Nothing to restore is stored yet. Try again.');
    this.sql.exec('INSERT OR REPLACE INTO pkwrap (id, owner, wrap, meta, at) VALUES (?, ?, ?, ?, ?)', id, by, wrap, meta, Date.now());
    return noContent();
  }

  /** A member removes one of their wraps. With the last one the data blob goes too (also when the id was never saved: a save that failed halfway). */
  private async pkDel(b: Record<string, unknown>): Promise<Response> {
    const id = b.id;
    if (typeof id !== 'string' || !PK_ID_RE.test(id)) return text(400);
    const by = await this.checkSigned(b, 'pkdel', [id], this.memberGate);
    if (by instanceof Response) return by;
    this.sql.exec('DELETE FROM pkwrap WHERE id = ? AND owner = ?', id, by);
    if (!this.pkCount(by)) this.sql.exec('DELETE FROM pkdata WHERE owner = ?', by);
    return noContent();
  }

  /** A member's saved passkeys (ids, sealed labels) and when the data blob was last replaced. */
  private async pkList(b: Record<string, unknown>): Promise<Response> {
    const by = await this.checkSigned(b, 'pklist', [], this.memberGate);
    if (by instanceof Response) return by;
    const keys = this.sql.exec<{ id: string; meta: string; at: number }>('SELECT id, meta, at FROM pkwrap WHERE owner = ? ORDER BY at', by).toArray();
    const dataAt = this.sql.exec<{ at: number }>('SELECT at FROM pkdata WHERE owner = ?', by).toArray()[0]?.at ?? null;
    return json(200, { keys: keys.map((k) => ({ id: k.id, meta: k.meta, at: k.at })), dataAt } satisfies PkListResponse);
  }

  /** Fetches answered this minute (kept in memory: a restart only resets the count). */
  private pkGets = { min: 0, n: 0 };

  /**
   * A blank device fetches a wrap and its account's data blob. No login (it
   * has no account yet): the id is 128 bits made from the passkey's secret,
   * and both parts are ciphertext that only that passkey opens. Capped per
   * minute for all callers together, before any row is read; the rows it
   * does read count against the registry's daily limit like any other call.
   */
  private pkGet(url: URL): Response {
    const id = url.searchParams.get('id') ?? '';
    if (!PK_ID_RE.test(id)) return text(400);
    const min = Math.floor(Date.now() / 60_000);
    if (this.pkGets.min !== min) this.pkGets = { min, n: 0 };
    if (++this.pkGets.n > PK_GETS_PER_MINUTE) return text(429, 'Too many tries. Wait a minute.', untilNextMinute(Date.now()));
    const w = this.sql.exec<{ owner: string; wrap: string }>('SELECT owner, wrap FROM pkwrap WHERE id = ?', id).toArray()[0];
    const d = w ? this.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM pkdata WHERE owner = ?', w.owner).toArray()[0] : undefined;
    if (!w || !d) return text(404);
    return new Response(d.data, {
      status: 200,
      headers: { ...SAFE_HEADERS, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', [PK_WRAP_HEADER]: w.wrap },
    });
  }

  /** RPC from inboxes: is this key a current member? Also hands over the server settings. */
  async memberCheck(pub: string): Promise<{ ok: boolean; cfg: ServerConfig }> {
    try {
      return { ok: this.isMember(pub) !== null, cfg: this.config() };
    } finally {
      this.meter('registry:memberCheck');
    }
  }

  private config(): ServerConfig {
    if (!this.cfg) {
      let raw: unknown = {};
      try {
        raw = JSON.parse(this.meta('config') ?? '{}');
      } catch {
        // a broken value falls back to the defaults
      }
      this.cfg = parseConfig(raw);
    }
    return this.cfg;
  }

  // ---------- Admin: server settings ----------

  /** Read (no `set`) or change (`set` = JSON of the new settings) the server settings. */
  private async configAction(b: Record<string, unknown>): Promise<Response> {
    const set = typeof b.set === 'string' ? b.set : '';
    if (set.length > 2048) return text(400);
    const by = await this.checkSigned(b, 'config', [set], this.adminGate);
    if (by instanceof Response) return by;
    if (set) {
      let raw: unknown;
      try {
        raw = JSON.parse(set);
      } catch {
        return text(400);
      }
      const cfg = parseConfig({ ...this.config(), ...(raw as object) });
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('config', ?)", JSON.stringify(cfg));
      this.cfg = cfg;
      await this.toAllInboxes('config', '');
    }
    // relay: is a TURN key set (the call and P2P chat relay)? Settings > Admin says how when not.
    return json(200, { config: this.config(), defaults: DEFAULT_CONFIG, relay: !!((this.env as OptionalEnv).TURN_KEY_ID && (this.env as OptionalEnv).TURN_KEY_API_TOKEN) });
  }

  /** This server's public key (from the secret CERT_KEY, kept in memory). '': the secret is missing. */
  private serverPub(): Promise<string> {
    return serverKey(this.env).then((k) => k.pub, () => '');
  }

  /**
   * Checks a signed action: shape, clock, signature, single-use nonce.
   * Returns the caller's key, or an error Response.
   */
  private async checkSigned(
    b: Record<string, unknown>,
    action: SignedAction,
    fields: string[],
    /** Runs after the signature check, before anything is written; return a Response to stop. */
    gate: (by: string) => Response | null,
  ): Promise<string | Response> {
    const { by, ts, nonce, sig } = b;
    if (!isCanonicalPub(by)) return text(400);
    if (typeof nonce !== 'string' || !NONCE16_RE.test(nonce)) return text(400);
    if (typeof sig !== 'string' || !SIG_RE.test(sig)) return text(400);
    if (typeof ts !== 'number' || !Number.isSafeInteger(ts)) return text(400);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    // Signed for this server's key: what was signed for another server is not taken here.
    const srv = await this.serverPub();
    if (!srv) return text(503);
    if (!(await verifyEd25519(by, sig, adminSigningBytes(srv, action, fields, ts, nonce)))) return text(401, '', WAIT_AUTH_S);
    // A member at their limit is answered before anything is read for them.
    const slow = this.signedSlow(by, now);
    if (slow) return slow;
    // Non-members never get to write a nonce row (but see deleteSelf's gate).
    const stop = gate(by);
    if (stop) return stop;
    const full = this.signedCount(by, now);
    if (full) return full;
    this.sql.exec('DELETE FROM nonces WHERE exp < ?', now);
    const ins = this.sql.exec('INSERT OR IGNORE INTO nonces (nonce, exp) VALUES (?, ?)', nonce, now + 2 * AUTH_SKEW_MS);
    if (ins.rowsWritten === 0) return text(401); // replay
    return by;
  }

  // ---------- How many signed actions one member may make (shared/src/protocol.ts) ----------
  // Counted per key that passed its gate (so for members), in memory; the
  // day's count is also stored, a block ahead ("sg:<key>"), so it holds
  // across the times this object is out of memory. The admin is never refused.

  private signed = new Map<string, SignedCount>();
  private adminKeys: Set<string> | undefined;

  /** The admin's key (kept in memory; read again after a bootstrap). */
  private admins(): Set<string> {
    this.adminKeys ??= new Set(this.sql.exec<{ pub: string }>('SELECT pub FROM members WHERE admin = 1').toArray().map((r) => r.pub));
    return this.adminKeys;
  }

  private signedRefusal(what: 'minute' | 'day', now: number): Response {
    return what === 'day'
      ? text(429, 'Too many requests today. Try again after 00:00 UTC.', untilMidnight(now))
      : text(429, 'Too many requests. Wait a minute.', untilNextMinute(now));
  }

  /** A key this object has counted already and that is at a limit: refused from memory, with nothing read (unless it is the admin's). */
  private signedSlow(by: string, now: number): Response | null {
    const c = this.signed.get(by);
    const what = c ? signedOver(c, now) : '';
    return what && !this.admins().has(by) ? this.signedRefusal(what, now) : null;
  }

  /** Counts one signed action of a key that passed its gate. A Response: the stored count says the day is used up. */
  private signedCount(by: string, now: number): Response | null {
    let c = this.signed.get(by);
    if (!c) {
      c = signedStart(this.kv.get<unknown>(`sg:${by}`), now);
      this.signed.set(by, c);
      const what = signedOver(c, now);
      if (what && !this.admins().has(by)) return this.signedRefusal(what, now);
    }
    const save = signedAdd(c, now);
    if (save) this.kv.put(`sg:${by}`, save);
    return null;
  }

  private adminGate = (by: string): Response | null => (this.isMember(by)?.admin ? null : text(403, '', WAIT_AUTH_S));
  private memberGate = (by: string): Response | null => (this.isMember(by) ? null : text(403, '', WAIT_AUTH_S));

  // ---------- Federation: the servers this admin trusts (shared/src/fed.ts) ----------
  // The list is one stored value (at most 10 servers, and at most 10 removed ones that are
  // only remembered: `gone`), read once per wake and kept in memory. It is written only when
  // the admin changes it, a check finds another state, or a server on it moved.

  private fedCache: FedPeer[] | undefined;

  /** Everything stored: the servers on the list and the removed ones that are remembered. */
  private fedList(): FedPeer[] {
    if (!this.fedCache) {
      const raw = this.kv.get<unknown>('fed');
      const ok = Array.isArray(raw) ? (raw as FedPeer[]).filter((p) => p && HOST_RE.test(p.host) && PUBKEY_RE.test(p.key)) : [];
      this.fedCache = [...fedLive(ok).slice(0, MAX_FED_PEERS), ...ok.filter((p) => p.gone).slice(0, FED_GONE_KEPT)];
    }
    return this.fedCache;
  }

  private fedSave(list: FedPeer[]): void {
    this.fedCache = list;
    this.kv.put('fed', list);
  }

  /**
   * RPC from the Worker (worker/src/fed.ts), which keeps the answer in its
   * memory for a few minutes (FED_KEEP_MS): the admin's whole list, and, if
   * asked, whether `from` is a member. The whole list, so that a server that
   * is not on it never needs a second question.
   */
  async fedState(from: string | null): Promise<{ peers: FedPeer[]; member: boolean | null }> {
    try {
      return { peers: this.fedList(), member: from === null ? null : this.isMember(from) !== null };
    } finally {
      this.meter('registry:fedState');
    }
  }

  /**
   * RPC from the Worker: `host` proved (a signed /api/instance answer) that
   * it now holds another key than `pinned`, the one the admin compared. The
   * row is marked "key changed", once (1 row written), and nothing goes there
   * until the admin removes it and adds it again. Returns the list as it is now.
   */
  async fedKeyChanged(host: string, pinned: string, v: number): Promise<FedPeer[]> {
    try {
      const list = this.fedList();
      const at = list.findIndex((p) => !p.gone && p.host === host && p.key === pinned);
      if (at >= 0 && list[at].state !== 'key') {
        const now = Date.now();
        this.fedSave(list.map((p, i) => (i === at ? { ...p, state: 'key' as const, v: Number.isInteger(v) && v > 0 ? v : p.v, at: now } : p)));
      }
      return this.fedList();
    } finally {
      this.meter('registry:fedKeyChanged');
    }
  }

  /**
   * RPC from the Worker: the server with `key` (on the list) proved that key
   * at the address `at` and said it moved there (worker/src/fed.ts
   * `takeMove`). Its row gets the new address, the old one is kept on it
   * (`was`): 1 row written, once. `ok` false: nothing to change it to (no
   * such server, or another server on the list has that address).
   */
  async fedMoved(key: string, at: string): Promise<{ peers: FedPeer[]; ok: boolean }> {
    try {
      const list = this.fedList();
      if (list.some((p) => !p.gone && p.key === key && p.host === at)) return { peers: list, ok: true };
      const next = fedMove(list, key, at);
      if (next) this.fedSave(next);
      return { peers: this.fedList(), ok: next !== null };
    } finally {
      this.meter('registry:fedMoved');
    }
  }

  /** What a check of `host` finds: its state now, and the protocol version it said. */
  private async fedLook(p: FedPeer): Promise<Pick<FedPeer, 'state' | 'v'>> {
    const seen = await fedProbe(this.env, p.host);
    if (!seen) return { state: 'down', v: p.v };
    // Another key than the one the admin compared: not that server any more, until the admin says so.
    if (seen.key !== p.key) return { state: 'key', v: seen.v };
    if (seen.v !== PROTOCOL_VERSION) return { state: 'version', v: seen.v };
    const said = await fedAsk(this.env, p.host);
    return { state: said === 'ok' ? 'ok' : said === 'refused' ? 'refused' : said === 'behind' || said === 'ahead' ? 'version' : 'down', v: seen.v };
  }

  /**
   * The admin's Federation card (signed, admin only). `op`: list, probe, add,
   * pause, resume, remove, check, announce. Only `list` and `check` look at
   * other servers' /version.json (a static file: free for them); nothing here
   * runs on a timer.
   * - A probe that finds the key of a server on the list under another
   *   address says so (`probe.moved`); `add` then changes that row's address
   *   (the admin compared the fingerprint as for any add).
   * - `announce`: this server is now reached at the address the admin is
   *   using. Every server on the list is told once (a signed POST /api/peer
   *   each); nothing is stored here.
   */
  private async fedAction(b: Record<string, unknown>, self: string): Promise<Response> {
    const op = (FED_OPS as readonly string[]).includes(b.op as string) ? (b.op as FedOp) : null;
    const hostRaw = typeof b.host === 'string' ? b.host : '';
    const keyRaw = typeof b.key === 'string' ? b.key : '';
    if (!op || hostRaw.length > 300 || keyRaw.length > 64) return text(400);
    const by = await this.checkSigned(b, 'fed', [op, hostRaw, keyRaw], this.adminGate);
    if (by instanceof Response) return by;
    const dev = String(this.env.DEV_MODE) === '1';
    const host = cleanHost(hostRaw);
    const mine = await serverKey(this.env);
    const answer = async (more: Partial<FedResponse> = {}, look = false): Promise<Response> => {
      const list = fedLive(this.fedList());
      const files = look ? await Promise.all(list.map((p) => fedVersionFile(this.env, p.host))) : [];
      const peers: FedRow[] = list.map((p, i) => ({ ...p, online: files[i]?.online ?? false, fileV: files[i]?.v ?? null, built: files[i]?.built ?? null }));
      return json(200, { key: mine.pub, v: PROTOCOL_VERSION, max: MAX_FED_PEERS, peers, ...more } satisfies FedResponse);
    };
    if (op === 'list') return answer({}, true);
    if (op === 'announce') {
      // Told one after the other would take too long with ten servers: all at once, each with its own short wait.
      const peers = fedLive(this.fedList()).filter((p) => !p.paused);
      const told = await Promise.all(peers.map(async (p) => ({ host: p.host, ...(await fedAnnounce(this.env, p.host, self).catch(() => ({ ok: false, why: 'no answer' }))) })));
      return answer({ told });
    }
    if (host !== hostRaw || !fedOrigin(host, dev)) return answer({ error: 'That is not a server address. Type it like chat.example.org.' });
    const all = this.fedList();
    const list = fedLive(all);
    const at = list.findIndex((p) => p.host === host);
    const now = Date.now();

    if (op === 'probe' || op === 'add') {
      if (host === self) return answer({ error: 'That is this server itself.' });
      if (at >= 0) return answer({ error: `${host} is on the list already.` });
      const seen = await fedProbe(this.env, host);
      if (!seen) return answer({ error: `No cha7 server answered at ${host}. Check the address; the server must run a current cha7.` });
      if (seen.key === mine.pub) return answer({ error: 'That is this server itself (the same key).' });
      // The key of a server on the list, at another address: that server moved (or has a second address).
      const moved = list.find((p) => p.key === seen.key);
      if (!moved && list.length >= MAX_FED_PEERS) return answer({ error: `The list is full (${MAX_FED_PEERS} servers). Remove one first.` });
      if (op === 'probe') return answer({ probe: { host, key: seen.key, v: seen.v, ...(moved ? { moved: moved.host } : {}) } });
      // The key the admin looked at (its fingerprint) must be the one the server shows now.
      if (!PUBKEY_RE.test(keyRaw) || seen.key !== keyRaw) return answer({ error: 'The server shows another key than the one you compared. Nothing was added: check again.' });
      if (moved) {
        const next = fedMove(all, seen.key, host);
        if (!next) return answer({ error: `Could not change the address of ${moved.host}.` });
        this.fedSave(next);
        return answer();
      }
      const peer: FedPeer = { host, key: seen.key, added: now, paused: false, state: seen.v === PROTOCOL_VERSION ? 'added' : 'version', v: seen.v, at: now };
      // Asked once, right away: does the other side have this server on its list already?
      if (peer.state === 'added') {
        const said = await fedAsk(this.env, host);
        peer.state = said === 'ok' ? 'ok' : said === 'refused' ? 'refused' : said === 'behind' || said === 'ahead' ? 'version' : 'added';
      }
      this.fedSave(fedAdd(all, peer));
      return answer();
    }
    if (at < 0) return answer({ error: `${host} is not on the list.` });
    if (op === 'remove') {
      // The row stays, marked: a member who writes to someone there is told "removed", not "never added".
      this.fedSave(fedRemove(all, host, now));
      return answer();
    }
    if (op === 'pause' || op === 'resume') {
      const paused = op === 'pause';
      if (list[at].paused !== paused) this.fedSave(all.map((p) => (!p.gone && p.host === host ? { ...p, paused } : p)));
      return answer();
    }
    // check: written only if something changed. (By its key: the server may have moved while it was asked.)
    const found = await this.fedLook(list[at]);
    const key = list[at].key;
    if (found.state !== list[at].state || found.v !== list[at].v) this.fedSave(this.fedList().map((p) => (!p.gone && p.key === key ? { ...p, ...found, at: now } : p)));
    return answer({}, true);
  }

  // ---------- P2P chat: TURN relay credentials ----------

  /**
   * Short-lived Cloudflare Realtime TURN credentials for a P2P chat, for
   * members only (signed). TURN relays the chat when no direct path exists
   * and is billed per GB, so the long-lived key stays here (Worker secrets
   * TURN_KEY_ID, TURN_KEY_API_TOKEN) and each member may fetch a few per
   * day. Not set up: an empty list, and P2P chats use STUN only.
   */
  private async turnServers(b: Record<string, unknown>): Promise<Response> {
    const by = await this.checkSigned(b, 'turn', [], this.memberGate);
    if (by instanceof Response) return by;
    const env = this.env as OptionalEnv;
    if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json(200, { iceServers: [], exp: 0, relayFull: false });
    // The answer below uses the number there is; a newer one is fetched behind it.
    this.ctx.waitUntil(this.refreshTurnMonth());
    const day = Math.floor(Date.now() / DAY_MS);
    const key = `turn:${by}`;
    const used = this.kv.get<{ day: number; n: number }>(key);
    const n = used && used.day === day ? used.n : 0;
    if (n >= TURN_PER_MEMBER_PER_DAY) return text(429, 'Too many P2P chats today. Try again tomorrow.', untilMidnight(Date.now()));
    this.kv.put(key, { day, n: n + 1 });
    let res: Response;
    try {
      res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: TURN_TTL_S }),
          signal: AbortSignal.timeout(5000),
        },
      );
    } catch {
      return text(502);
    }
    if (!res.ok) {
      console.warn(`TURN credentials: Cloudflare answered ${res.status}`); // wrong key or token shows here (wrangler tail)
      return text(502);
    }
    const data = (await res.json().catch(() => null)) as { iceServers?: unknown } | null;
    return json(200, { iceServers: cleanIceServers(data?.iceServers), exp: Date.now() + TURN_TTL_S * 1000, relayFull: this.relayFull() });
  }

  // ---------- TURN data this month ----------

  /** This month's TURN data as last heard from Cloudflare (`used` null: no number), and when. */
  private turnMonthCache: { at: number; used: number | null } | undefined;
  private turnMonthAsking = false;

  private turnMonth(): { at: number; used: number | null } | undefined {
    return (this.turnMonthCache ??= this.kv.get<{ at: number; used: number | null }>('turnmonth'));
  }

  private setTurnMonth(used: number | null, now: number): void {
    const old = this.turnMonth();
    // A failed query keeps this month's last number (the time still moves on, so it isn't asked again at once).
    if (used === null && old && sameUtcMonth(old.at, now)) used = old.used;
    this.turnMonthCache = { at: now, used };
    this.kv.put('turnmonth', this.turnMonthCache);
  }

  /**
   * The month's free relay allowance is used up (from the kept number, never
   * a query per call): the apps then send no video over a relayed path.
   */
  private relayFull(): boolean {
    const m = this.turnMonth();
    return !!m && sameUtcMonth(m.at, Date.now()) && relayAllowanceUsed(m.used);
  }

  /** Asks Cloudflare for this month's TURN data if the kept number is over an hour old (needs the "Usage today" secrets). */
  private async refreshTurnMonth(): Promise<void> {
    const env = this.env as OptionalEnv;
    const account = (env.CF_ACCOUNT_ID ?? '').trim().toLowerCase();
    const token = (env.CF_ANALYTICS_TOKEN ?? '').trim();
    const now = Date.now();
    const m = this.turnMonth();
    if (this.turnMonthAsking || !ACCOUNT_ID_RE.test(account) || !token || (m && now - m.at < TURN_MONTH_REUSE_MS && sameUtcMonth(m.at, now))) return;
    this.turnMonthAsking = true;
    try {
      this.setTurnMonth(parseTurnMonth(await this.askOne('turn', turnMonthQuery(account, now), token)), now);
    } finally {
      this.turnMonthAsking = false;
    }
  }

  // ---------- Admin: usage today ----------

  private usageCache: UsageResponse | undefined;

  /**
   * How much of the Free plan is used today (admin, signed). The numbers are
   * Cloudflare's own, from its GraphQL Analytics API, for the whole account;
   * they need the secrets CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID. Without them
   * the answer says so and holds only what cha7 knows by itself: the
   * registry's counts, and what each inbox holds (askInboxes). An answer is
   * reused for 5 minutes (30 s with `fresh`).
   */
  private async usage(b: Record<string, unknown>): Promise<Response> {
    const fresh = b.fresh === '1' ? '1' : '';
    const by = await this.checkSigned(b, 'usage', [fresh], this.adminGate);
    if (by instanceof Response) return by;
    const env = this.env as OptionalEnv;
    const account = (env.CF_ACCOUNT_ID ?? '').trim().toLowerCase();
    const token = (env.CF_ANALYTICS_TOKEN ?? '').trim();
    const setup = ACCOUNT_ID_RE.test(account) && token.length > 0;
    // Pages project plus Worker, or one Worker: which script's requests are cha7's own.
    const mode = usageMode(env.CF_PAGES_SCRIPT, env.WORKER_NAME);
    const now = Date.now();
    const cached = (this.usageCache ??= this.kv.get<UsageResponse>('usage'));
    // Never yesterday's numbers after 00:00 UTC, nor an answer from before the secrets were set
    // (or kept by a version that did not count by project yet, or made for another way of hosting).
    if (
      cached &&
      cached.setup === setup &&
      Array.isArray(cached.parts?.scripts) &&
      cached.parts.mode === mode.mode &&
      cached.parts.workerName === emptyUsageParts(mode).workerName &&
      !!cached.turn &&
      cached.store !== undefined &&
      (cached.store === null || Array.isArray(cached.store.members)) &&
      cached.rows !== undefined &&
      cached.yesterday !== undefined &&
      now - cached.at < (fresh ? USAGE_FRESH_MS : USAGE_REUSE_MS) &&
      Math.floor(cached.at / DAY_MS) === Math.floor(now / DAY_MS)
    )
      return json(200, { ...cached, own: { ...cached.own, registryReads: this.readsToday().n } } satisfies UsageResponse);

    const cfg = this.config();
    const answers = setup ? await this.askCloudflare(account, token, now) : null;
    const res: UsageResponse = {
      setup,
      at: now,
      ...(answers
        ? parseUsage(answers, mode)
        : { lines: [], parts: emptyUsageParts(mode), turn: { used: null, limit: TURN_FREE_BYTES } }),
      yesterday: answers ? parseYesterday(answers.yesterday) : null,
      rows: answers ? parseRowsBy(answers.rowsBy, this.ctx.id.toString(), this.inboxIds()) : null,
      own: {
        members: this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM members').one().n,
        registryReads: this.readsToday().n,
        registryReadLimit: cfg.registryDailyReads,
        inboxReadLimit: cfg.inboxDailyReads,
        deviceForgetDays: cfg.deviceForgetDays,
      },
      store: await this.askInboxes(),
    };
    this.usageCache = res;
    this.kv.put('usage', res);
    if (setup) this.setTurnMonth(res.turn.used, now); // the relay guard hears the new number too
    return json(200, res);
  }

  /**
   * What the inboxes hold (InboxDO.storeReport), all asked at once: at most
   * STORE_REPORT_MAX of them (the subrequest limit), the registry's own
   * database added to theirs. Only when the numbers are fetched anew (every
   * 5 minutes at most), so it costs a DO request and a few rows per member.
   */
  private async askInboxes(): Promise<UsageStore | null> {
    const pubs = this.sql
      .exec<{ pub: string }>('SELECT pub FROM members LIMIT ?', STORE_REPORT_MAX)
      .toArray()
      .map((r) => r.pub);
    const parts = await Promise.all(
      pubs.map((pub) =>
        this.env.INBOX.get(this.env.INBOX.idFromName(pub))
          .storeReport()
          .catch(() => null),
      ),
    );
    // By member too (whose devices the data waits for): worked out from the same answers, nothing more is asked.
    const store = sumStore(pubs.length, parts, pubs);
    if (store) store.db += this.ctx.storage.sql.databaseSize;
    return store;
  }

  /** Every member's inbox: its Durable Object id (as Cloudflare's numbers name it) -> account key. Worked out, nothing is asked. */
  private inboxIds(): Map<string, string> {
    const m = new Map<string, string>();
    for (const { pub } of this.sql.exec<{ pub: string }>('SELECT pub FROM members')) m.set(this.env.INBOX.idFromName(pub).toString(), pub);
    return m;
  }

  /** One GraphQL query per dataset, all at once (11 subrequests); a failed one is left out. */
  private async askCloudflare(account: string, token: string, now: number): Promise<UsageAnswers> {
    const answers: UsageAnswers = {};
    await Promise.all(
      (Object.entries(usageQueries(account, now)) as [UsageQuery, string][]).map(async ([name, query]) => {
        const data = await this.askOne(name, query, token);
        if (data !== undefined) answers[name] = data;
      }),
    );
    return answers;
  }

  /** One GraphQL query; undefined when Cloudflare didn't answer. */
  private async askOne(name: UsageQuery, query: string, token: string): Promise<unknown> {
    try {
      const r = await fetch(GRAPHQL_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(8000),
      });
      const data = (await r.json().catch(() => null)) as { errors?: { message?: unknown }[] | null } | null;
      // A wrong token, account id or field name shows here (wrangler tail).
      const why = data?.errors?.[0]?.message;
      if (!r.ok || why) console.warn(`usage: ${name}: Cloudflare answered ${r.status}${typeof why === 'string' ? ` (${why.slice(0, 200)})` : ''}`);
      if (usageCut(data, query)) {
        console.warn(`usage: ${name}: the answer is cut off at the query's limit`);
        return undefined;
      }
      return data;
    } catch {
      console.warn(`usage: ${name}: no answer from Cloudflare`);
      return undefined;
    }
  }

  private async tombstone(pub: string): Promise<void> {
    // Wipe first: if it fails the member still exists and the call can be retried.
    await this.env.INBOX.get(this.env.INBOX.idFromName(pub)).wipe();
    this.sql.exec('DELETE FROM members WHERE pub = ?', pub);
    this.sql.exec('INSERT OR REPLACE INTO deleted (pub, at) VALUES (?, ?)', pub, Date.now());
    this.kv.delete(`turn:${pub}`); // their TURN fetch counter
    this.kv.delete(`sg:${pub}`); // their count of signed actions
    this.signed.delete(pub);
    this.adminKeys = undefined; // it may have been the admin's own account
    // Their passkey backup: no passkey brings a removed account back.
    this.sql.exec('DELETE FROM pkwrap WHERE owner = ?', pub);
    this.sql.exec('DELETE FROM pkdata WHERE owner = ?', pub);
    this.kv.delete(`pkd:${pub}`);
    // Their open invites die with them: a removed member can't come back through one.
    this.sql.exec('DELETE FROM invites WHERE created_by = ? AND used_by IS NULL', pub);
    // Inboxes remember "is a member" for up to a week: tell each one now.
    await this.toAllInboxes('forget', pub);
  }

  /**
   * May the removal of this key be sent to every inbox again now? Only for a
   * removed key, within a day of the removal, and at most once an hour: each
   * round costs one row and one inbox wake-up per member, and the caller may
   * be the removed member (their key still signs a valid "delete").
   */
  private resendDue(pub: string, now: number): boolean {
    const r = this.sql.exec<{ at: number; told: number }>('SELECT at, told FROM deleted WHERE pub = ?', pub).toArray()[0];
    return !!r && now - r.at <= RESEND_WINDOW_MS && now - Math.max(r.at, r.told) >= RESEND_EVERY_MS;
  }

  /** A repeated delete or remove of an already removed key: tell the inboxes again, if it is due. */
  private async resendForget(pub: string): Promise<void> {
    const now = Date.now();
    if (!this.resendDue(pub, now)) return;
    // Written before the calls: requests that arrive while they run find it not due.
    this.sql.exec('UPDATE deleted SET told = ? WHERE pub = ?', now, pub);
    await this.toAllInboxes('forget', pub);
  }

  /**
   * Tells every member's inbox (a removal, or new settings). The calls are
   * written down first and crossed off as they succeed: the first 40 go now,
   * the rest (and retries of failed ones) from the alarm, so a crash halfway
   * or a member list longer than one request's subrequest limit can't leave
   * inboxes trusting a removed key.
   */
  private async toAllInboxes(kind: 'forget' | 'config', arg: string): Promise<void> {
    // A call that is still waiting from an earlier round starts over with all
    // its tries (otherwise one more failure could drop the fresh one).
    // "WHERE true": SQLite needs it between SELECT and ON CONFLICT.
    this.sql.exec(
      `INSERT INTO fanout (pub, kind, arg) SELECT pub, ?, ? FROM members WHERE true
       ON CONFLICT(pub, kind, arg) DO UPDATE SET tries = 0 WHERE fanout.tries > 0`,
      kind, arg,
    );
    await this.runFanout();
  }

  private async runFanout(): Promise<void> {
    // Fewest tries first: inboxes that keep failing can't hold up the others.
    // (No index on tries: the table is small and short-lived, and an index
    // would double the rows written.)
    const rows = this.sql
      .exec<{ pub: string; kind: string; arg: string; tries: number }>(
        'SELECT pub, kind, arg, tries FROM fanout ORDER BY tries LIMIT ?',
        FANOUT_BATCH,
      )
      .toArray();
    if (!rows.length) return;
    const cfg = this.config();
    const res = await Promise.allSettled(
      rows.map((r) => {
        const inbox = this.env.INBOX.get(this.env.INBOX.idFromName(r.pub));
        return r.kind === 'forget' ? inbox.forgetMember(r.arg) : inbox.configChanged(cfg);
      }),
    );
    let failed = 0;
    rows.forEach((r, i) => {
      if (res[i].status === 'fulfilled' || r.tries + 1 >= FANOUT_TRIES) {
        this.sql.exec('DELETE FROM fanout WHERE pub = ? AND kind = ? AND arg = ?', r.pub, r.kind, r.arg);
        if (res[i].status === 'rejected') console.warn(`registry: gave up telling an inbox (${r.kind})`);
      } else {
        failed++;
        this.sql.exec('UPDATE fanout SET tries = tries + 1 WHERE pub = ? AND kind = ? AND arg = ?', r.pub, r.kind, r.arg);
      }
    });
    const left = this.sql.exec('SELECT 1 FROM fanout LIMIT 1').toArray().length > 0;
    if (left) {
      this.wrote();
      await this.ctx.storage.setAlarm(Date.now() + (failed ? 60_000 : 1_000));
    }
  }

  async alarm(): Promise<void> {
    try {
      await this.runFanout();
    } finally {
      this.meter('registry:alarm');
    }
  }

  // ---------- Admin: list and remove members ----------

  private async listMembers(b: Record<string, unknown>): Promise<Response> {
    const by = await this.checkSigned(b, 'members', [], this.adminGate);
    if (by instanceof Response) return by;
    const rows = this.sql
      .exec<{ pub: string; joined: number; admin: number; invited_by: string | null }>(
        'SELECT pub, joined, admin, invited_by FROM members ORDER BY joined',
      )
      .toArray();
    return json(200, {
      members: rows.map((r) => ({
        pub: r.pub,
        joined: r.joined,
        admin: r.admin === 1,
        ...(r.invited_by ? { invitedBy: r.invited_by } : {}),
      })),
    } satisfies MembersResponse);
  }

  /** Admin: every invite not used yet and not expired, newest first, with who made it. */
  private async listInvites(b: Record<string, unknown>): Promise<Response> {
    const by = await this.checkSigned(b, 'invites', [], this.adminGate);
    if (by instanceof Response) return by;
    const rows = this.sql
      .exec<{ hash: string; created: number; exp: number; created_by: string | null }>(
        'SELECT hash, created, exp, created_by FROM invites WHERE used_by IS NULL AND exp > ? ORDER BY created DESC LIMIT 500',
        Date.now(),
      )
      .toArray();
    return json(200, { invites: rows.map((r) => ({ id: r.hash, created: r.created, exp: r.exp, by: r.created_by })) } satisfies InvitesResponse);
  }

  /** Admin: deletes one open invite; its link stops working at once. */
  private async deleteInvite(b: Record<string, unknown>): Promise<Response> {
    const id = b.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) return text(400);
    const by = await this.checkSigned(b, 'uninvite', [id], this.adminGate);
    if (by instanceof Response) return by;
    this.sql.exec('DELETE FROM invites WHERE hash = ? AND used_by IS NULL', id);
    return noContent();
  }

  /** `over`: the day's read cap is reached. The admin's removal still works; anyone else gets the cap's answer, with nothing read for them. */
  private async removeMember(b: Record<string, unknown>, over = false): Promise<Response> {
    const target = b.target;
    if (!isCanonicalPub(target)) return text(400);
    const by = await this.checkSigned(b, 'remove', [target], over ? (k) => (this.admins().has(k) ? null : this.overCap()) : this.adminGate);
    if (by instanceof Response) return by;
    if (target === by) return text(409, "The admin can't remove themselves.");
    if (!this.isMember(target)) {
      // Already removed: tell the inboxes again (a call may have been given up on), at most once an hour.
      await this.resendForget(target);
      return text(404, 'Not a member.');
    }
    await this.tombstone(target);
    return noContent();
  }

  // ---------- A member deletes their own account ----------

  private async deleteSelf(b: Record<string, unknown>): Promise<Response> {
    const pub = b.by;
    if (!isCanonicalPub(pub)) return text(400);
    const by = await this.checkSigned(b, 'delete', [pub], (k) => {
      const m = this.isMember(k);
      // Already gone: idempotent, and nothing is written. Only when a re-send to
      // the inboxes is due does the request go on, to use up its nonce first.
      if (!m) return this.resendDue(k, Date.now()) ? null : noContent();
      // The bootstrap secret is single-use: without an admin nobody could invite again.
      if (m.admin) return text(409, "The admin account can't be deleted.");
      return null;
    });
    if (by instanceof Response) return by;
    if (!this.isMember(by)) {
      // A removed key repeating its delete (its nonce is used up: no replay):
      // tell the inboxes again, at most once an hour and only for a day, so a
      // removed member can't burn the day's rows and requests in a loop.
      await this.resendForget(by);
      return noContent();
    }
    await this.tombstone(by);
    return noContent();
  }

  private meta(k: string): string | null {
    return this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k).toArray()[0]?.v ?? null;
  }

  private isMember(pub: string): { admin: boolean } | null {
    const row = this.sql.exec<{ admin: number }>('SELECT admin FROM members WHERE pub = ?', pub).toArray()[0];
    return row ? { admin: row.admin === 1 } : null;
  }

  private async activateInbox(pub: string): Promise<void> {
    await this.env.INBOX.get(this.env.INBOX.idFromName(pub)).activate(pub);
  }

  // ---------- Join: bootstrap (first admin) or invite ----------

  private async join(action: 'bootstrap' | 'join', b: Record<string, unknown>): Promise<Response> {
    const { kind, secret, pub, ts, sig } = b;
    const expectKind = action === 'bootstrap' ? 'bootstrap' : 'invite';
    if (kind !== expectKind) return text(400);
    if (!isCanonicalPub(pub)) return text(400);
    if (typeof sig !== 'string' || !SIG_RE.test(sig)) return text(400);
    if (typeof ts !== 'number' || !Number.isSafeInteger(ts)) return text(400);
    if (typeof secret !== 'string') return text(400);
    if (expectKind === 'bootstrap' ? !BOOTSTRAP_RE.test(secret) : !REDEEM_RE.test(secret)) return text(400);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    const srv = await this.serverPub();
    if (!srv) return text(503);
    if (!(await verifyEd25519(pub, sig, joinSigningBytes(srv, expectKind, secret, pub, ts)))) return text(401, '', WAIT_AUTH_S);
    // One at a time per joining key, and per invite (or the bootstrap): a join waits on the
    // new member's inbox, and a second request for the same key or the same invite arriving
    // in that wait is answered after the first, from what the first one left.
    const what = expectKind === 'bootstrap' ? 'bootstrap' : `invite:${await sha256b64(secret)}`;
    return this.oneAtATime(`key:${pub}`, () => this.oneAtATime(what, () => this.joinNow(expectKind, secret, pub, now)));
  }

  /** Joins in progress, by joining key and by invite (see `join`): each maps to the end of the last one queued. */
  private joining = new Map<string, Promise<void>>();

  private async oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.joining.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => {}, () => {});
    this.joining.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.joining.get(key) === tail) this.joining.delete(key);
    }
  }

  /** The join itself, after the signature was checked. Never two at once for one key, one invite, or the bootstrap. */
  private async joinNow(expectKind: 'bootstrap' | 'invite', secret: string, pub: string, now: number): Promise<Response> {
    // Same generic answer for every reason a secret is refused.
    const refused = () => text(403, 'Invite is invalid, expired or already used.');

    if (this.sql.exec('SELECT 1 FROM deleted WHERE pub = ?', pub).toArray().length) return refused();
    const existing = this.isMember(pub);
    if (existing) {
      // Re-joining with the same key (e.g. retry after a lost response) is
      // harmless and does not consume anything.
      return json(200, { cert: await issueCert(this.env, pub), admin: existing.admin } satisfies JoinResponse);
    }

    if (expectKind === 'bootstrap') {
      const configured = this.env.ADMIN_BOOTSTRAP ?? '';
      // A crash after reserving must not burn the bootstrap: the same key may resume.
      let usedBy = this.meta('bootstrap_used');
      // No admin yet, and this server's own secret can't work: say so (409, the
      // app shows the text), so whoever set it up changes it on Cloudflare
      // instead of trying links. Tells nothing useful: such a secret opens nothing.
      if (!usedBy) {
        if (!configured) return text(409, `This server has no admin secret yet. Add ADMIN_BOOTSTRAP (${BOOTSTRAP_RULE}) in ${BOOTSTRAP_WHERE}, then try again.`);
        if (!BOOTSTRAP_RE.test(configured)) return text(409, `This server's admin secret can't work: ADMIN_BOOTSTRAP must be ${BOOTSTRAP_RULE}. Change it in ${BOOTSTRAP_WHERE}, then try again with the new one.`);
      }
      if (configured.length < 22 || !(await safeEqual(secret, configured))) return refused();
      const devMode = String(this.env.DEV_MODE) === '1';
      // Read again, after the wait above, and reserved in the same breath (nothing is awaited
      // in between): of two requests with the secret, one key gets the admin account.
      usedBy = this.meta('bootstrap_used');
      if (usedBy && usedBy !== pub && !devMode) return refused();
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('bootstrap_used', ?)", pub);
      try {
        await this.activateInbox(pub);
      } catch (e) {
        // Given back only if this key did not become a member in the meantime.
        if (!usedBy && !this.isMember(pub)) this.sql.exec("DELETE FROM meta WHERE k = 'bootstrap_used' AND v = ?", pub);
        throw e;
      }
      if (devMode) this.sql.exec('UPDATE members SET admin = 0 WHERE pub != ?', pub);
      this.sql.exec('INSERT OR IGNORE INTO members (pub, joined, admin) VALUES (?, ?, 1)', pub, now);
      if (devMode) this.sql.exec('UPDATE members SET admin = 1 WHERE pub = ?', pub);
      this.adminKeys = undefined; // who the admin is has changed
      return json(200, { cert: await issueCert(this.env, pub), admin: true } satisfies JoinResponse);
    }

    // The admin can pause new members (the bootstrap is not affected).
    if (this.config().joinsPaused) return text(409, 'Joining is paused by the admin. Try again later.');
    const hash = await sha256b64(secret);
    const reserved = this.sql.exec(
      // used_by = pub: resume after a crash between reserving and activating.
      'UPDATE invites SET used_by = ? WHERE hash = ? AND (used_by IS NULL OR used_by = ?) AND exp > ?',
      pub, hash, pub, now,
    );
    if (reserved.rowsWritten === 0) return refused();
    try {
      await this.activateInbox(pub);
    } catch (e) {
      // The invite is given back only if this key did not become a member in the meantime:
      // an invite that made a member is used, whatever happened to another request for it.
      if (!this.isMember(pub)) this.sql.exec('UPDATE invites SET used_by = NULL WHERE hash = ? AND used_by = ?', hash, pub);
      throw e;
    }
    const inviter = this.sql
      .exec<{ created_by: string | null }>('SELECT created_by FROM invites WHERE hash = ?', hash)
      .toArray()[0]?.created_by ?? null;
    this.sql.exec('INSERT OR IGNORE INTO members (pub, joined, admin, invited_by) VALUES (?, ?, 0, ?)', pub, now, inviter);
    // (A member already, by another request that ran in the wait above: the answer says what they are.)
    const became = this.isMember(pub);
    return json(200, { cert: await issueCert(this.env, pub), admin: became?.admin === true } satisfies JoinResponse);
  }

  // ---------- Any member: create an invite ----------

  private async createInvite(b: Record<string, unknown>): Promise<Response> {
    const { by, hash, ts, nonce, sig } = b;
    if (!isCanonicalPub(by)) return text(400);
    if (typeof hash !== 'string' || !HASH_RE.test(hash)) return text(400);
    if (typeof nonce !== 'string' || !NONCE16_RE.test(nonce)) return text(400);
    if (typeof sig !== 'string' || !SIG_RE.test(sig)) return text(400);
    if (typeof ts !== 'number' || !Number.isSafeInteger(ts)) return text(400);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
    // Signature first: otherwise 403 vs 401 would tell outsiders which keys are members.
    const srv = await this.serverPub();
    if (!srv) return text(503);
    if (!(await verifyEd25519(by, sig, adminSigningBytes(srv, 'invite', [hash], ts, nonce)))) return text(401, '', WAIT_AUTH_S);
    const slow = this.signedSlow(by, now);
    if (slow) return slow;
    const creator = this.isMember(by);
    if (!creator) return text(403, '', WAIT_AUTH_S);
    const full = this.signedCount(by, now);
    if (full) return full;
    this.sql.exec('DELETE FROM nonces WHERE exp < ?', now);
    if (this.sql.exec('INSERT OR IGNORE INTO nonces (nonce, exp) VALUES (?, ?)', nonce, now + 2 * AUTH_SKEW_MS).rowsWritten === 0)
      return text(401);

    this.sql.exec('DELETE FROM invites WHERE used_by IS NULL AND exp < ?', now);
    const open = this.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM invites WHERE used_by IS NULL')
      .one().n;
    if (open >= MAX_OPEN_INVITES) return text(429, 'Too many open invites.');
    const cfg = this.config();
    if (!creator.admin) {
      if (!cfg.membersCanInvite) return text(429, 'Only the admin can invite right now.');
      // Members invite too, within limits; the admin sees who invited whom.
      const mine = this.sql
        .exec<{ open: number; day: number }>(
          `SELECT COALESCE(SUM(used_by IS NULL AND exp > ?), 0) AS open, COALESCE(SUM(created > ?), 0) AS day
           FROM invites WHERE created_by = ?`,
          now, now - 24 * 3600_000, by,
        )
        .one();
      if (mine.open >= cfg.memberOpenInvites)
        return text(429, `You have ${cfg.memberOpenInvites} open invites. Wait until one is used or expires.`);
      // (Counted over the last 24 hours, not the UTC day: the wait asked for is only a hint.)
      if (mine.day >= cfg.memberInvitesPerDay) return text(429, 'Daily invite limit reached. Try again tomorrow.', untilMidnight(now));
    }
    const exp = now + Math.min(INVITE_TTL_MS * 5, cfg.inviteDays * DAY_MS);
    // A replay of the same signed request inserts the same hash: ignored.
    this.sql.exec(
      'INSERT OR IGNORE INTO invites (hash, created, exp, used_by, created_by) VALUES (?, ?, ?, NULL, ?)',
      hash, now, exp, by,
    );
    return json(201, { exp } satisfies InviteResponse);
  }
}
