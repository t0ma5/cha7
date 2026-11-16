// InboxDO: one per member, keyed by the member's Ed25519 public key.
// Stores signed envelopes until the owner acknowledges them, then deletes
// them. Undelivered envelopes are deleted after RETENTION_MS.
//
// An inbox does nothing until the registry activates it (invite redeemed).
// Senders must present a membership certificate. The owner's accept/block
// list (mirrored from the client) decides what happens to a message:
// accepted -> delivered; blocked -> dropped; stranger -> delivered as a
// request, at most MAX_STRANGER_MESSAGES until the owner accepts them.

import { DurableObject } from 'cloudflare:workers';
import {
  AUTH_SKEW_MS,
  BLOB_RATE_PER_MINUTE,
  DEVICE_RE,
  DEVICE_STALE_MS,
  PUSH_HEADER,
  PUSH_MIN_GAP_MS,
  H_FROM,
  H_NONCE,
  H_SIG,
  H_TS,
  MAX_BLOB_BYTES_PER_SENDER,
  MAX_BLOB_BYTES_TOTAL,
  MAX_CHUNKS,
  MAX_CHUNK_BODY,
  blobGetSigningBytes,
  blobPutSigningBytes,
  toB64url,
  MAX_BODY_BYTES,
  MAX_FUTURE_MS,
  MAX_STORED_PER_SENDER,
  MAX_STORED_TOTAL,
  MAX_STRANGERS,
  MAX_STRANGER_MESSAGES,
  RATE_PER_MINUTE,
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
  type Envelope,
  type ServerFrame,
} from '@cha7/shared';
import { readBodyCapped, readBytesCapped, text, verifyCert, verifyEd25519 } from './util.ts';
import { pushEndpointOk, sendPush } from './push.ts';

/** Old clients without a device id all count as this one device. */
const LEGACY_DEVICE = 'legacy-device-00000000';

interface Attachment {
  inbox: string;
  since: number;
  device?: string;
}

const MAX_WS_FRAME_CHARS = 64 * 1024;
const MAX_DELIVERY_BATCH = 200;
/** Keep each delivery frame well under the WebSocket message limit. */
const MAX_DELIVERY_BYTES = 512 * 1024;
/** How long an inbox trusts the registry's "is a member" answer. */
const MEMBER_CACHE_MS = 2 * 60 * 1000;

export class InboxDO extends DurableObject<Env> {
  private sql: SqlStorage;
  /** Tables exist only after activation, so random ids leave no stored DO behind. */
  private hasSchema: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.hasSchema =
      this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
    // Active inboxes pick up tables added in later versions (all IF NOT EXISTS).
    if (this.hasSchema) this.ensureSchema();
    // Keepalive pings are answered without waking the DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private ensureSchema(): void {
    this.hasSchema = true;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS msgs (
        sender TEXT NOT NULL, id TEXT NOT NULL, received INTEGER NOT NULL, env TEXT NOT NULL,
        PRIMARY KEY (sender, id)
      );
      CREATE INDEX IF NOT EXISTS msgs_received ON msgs (received);
      -- Every (sender, id) ever accepted, kept for the retention window, so a
      -- replayed envelope is not delivered twice after it was acked.
      CREATE TABLE IF NOT EXISTS seen (
        sender TEXT NOT NULL, id TEXT NOT NULL, exp INTEGER NOT NULL,
        PRIMARY KEY (sender, id)
      );
      -- The owner's accept/block list, mirrored from the client.
      CREATE TABLE IF NOT EXISTS contacts (pub TEXT PRIMARY KEY, state TEXT NOT NULL);
      -- Messages accepted from each stranger so far (reset on accept/remove).
      CREATE TABLE IF NOT EXISTS strangers (sender TEXT PRIMARY KEY, n INTEGER NOT NULL);
      -- Registry answers about senders' membership, cached briefly.
      CREATE TABLE IF NOT EXISTS member_cache (pub TEXT PRIMARY KEY, ok INTEGER NOT NULL, exp INTEGER NOT NULL);
      -- Messages per sender in the current minute.
      CREATE TABLE IF NOT EXISTS rate (sender TEXT PRIMARY KEY, win INTEGER NOT NULL, n INTEGER NOT NULL);
      -- Encrypted media chunks, deleted after the owner has the whole file.
      CREATE TABLE IF NOT EXISTS blobs (
        id TEXT NOT NULL, idx INTEGER NOT NULL, sender TEXT NOT NULL, total INTEGER NOT NULL,
        size INTEGER NOT NULL, created INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (id, idx)
      );
      CREATE INDEX IF NOT EXISTS blobs_created ON blobs (created);
      -- Devices of the owner (same key). Messages stay until every device acked.
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, added INTEGER NOT NULL, seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS acks (
        sender TEXT NOT NULL, id TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (sender, id, device)
      );
      CREATE TABLE IF NOT EXISTS blob_done (id TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (id, device));
      -- One Web Push endpoint per device.
      CREATE TABLE IF NOT EXISTS push (device TEXT PRIMARY KEY, endpoint TEXT NOT NULL, last INTEGER NOT NULL);
      -- Single-use auth nonces, so a captured WS URL cannot be replayed.
      CREATE TABLE IF NOT EXISTS auth_nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL);
    `);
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
    await this.ctx.storage.deleteAll(); // drops the tables too: the inbox is inert again
    this.hasSchema = false;
  }

  /** Is `pub` a current member? Asks the registry, caches the answer briefly. */
  private async memberOk(pub: string): Promise<boolean> {
    const now = Date.now();
    const hit = this.sql
      .exec<{ ok: number }>('SELECT ok FROM member_cache WHERE pub = ? AND exp > ?', pub, now)
      .toArray()[0];
    if (hit) return hit.ok === 1;
    const reg = this.env.REGISTRY.get(this.env.REGISTRY.idFromName('registry'));
    const ok = await reg.memberStatus(pub);
    this.sql.exec('DELETE FROM member_cache WHERE exp < ?', now);
    this.sql.exec('INSERT OR REPLACE INTO member_cache (pub, ok, exp) VALUES (?, ?, ?)', pub, ok ? 1 : 0, now + MEMBER_CACHE_MS);
    return ok;
  }

  /** Counts one event under `key`; false if over `limit` per minute. */
  private rateOk(key: string, limit = RATE_PER_MINUTE): boolean {
    const win = Math.floor(Date.now() / 60_000);
    const row = this.sql.exec<{ win: number; n: number }>('SELECT win, n FROM rate WHERE sender = ?', key).toArray()[0];
    if (row && row.win === win) {
      if (row.n >= limit) return false;
      this.sql.exec('UPDATE rate SET n = n + 1 WHERE sender = ?', key);
    } else {
      this.sql.exec('INSERT OR REPLACE INTO rate (sender, win, n) VALUES (?, ?, 1)', key, win);
    }
    return true;
  }

  private contactState(pub: string): string | undefined {
    return this.sql.exec<{ state: string }>('SELECT state FROM contacts WHERE pub = ?', pub).toArray()[0]?.state;
  }

  private async ensureAlarm(at: number): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(at);
  }

  // ---------- Media chunks ----------

  /** PUT: a member uploads one encrypted chunk for this inbox's owner. */
  private async handleBlobPut(req: Request, url: URL, inbox: string, id: string, idx: number): Promise<Response> {
    const from = req.headers.get(H_FROM) ?? '';
    const tsRaw = req.headers.get(H_TS) ?? '';
    const sig = req.headers.get(H_SIG) ?? '';
    const totalRaw = url.searchParams.get('n') ?? '';
    if (!PUBKEY_RE.test(from) || !/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig) || !/^\d{1,2}$/.test(totalRaw)) return text(400);
    const ts = Number(tsRaw);
    const total = Number(totalRaw);
    if (total < 1 || total > MAX_CHUNKS || idx >= total) return text(400);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return text(401);
    const body = await readBytesCapped(req, MAX_CHUNK_BODY);
    if (body === null) return text(413);
    if (body.length < 17) return text(400);
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
    if (!(await verifyEd25519(from, sig, blobPutSigningBytes(inbox, id, idx, total, ts, hash)))) return text(401);
    if (!(await verifyCert(this.env, from, req.headers.get(MEMBER_HEADER)))) return text(403);
    if (this.owner() !== inbox) return text(202); // inactive inbox: write nothing
    if (!(await this.memberOk(from))) return text(403);
    if (!this.rateOk(`blob:${from}`, BLOB_RATE_PER_MINUTE)) return text(429);
    // Same answer as a stored chunk: blocked senders learn nothing.
    if (this.contactState(from) === 'blocked') return text(202);
    const existing = this.sql
      .exec<{ sender: string; total: number }>('SELECT sender, total FROM blobs WHERE id = ? LIMIT 1', id)
      .toArray()[0];
    if (existing && (existing.sender !== from || existing.total !== total)) return text(202); // not yours: ignore
    const used = this.sql
      .exec<{ mine: number | null; all: number | null }>(
        'SELECT SUM(CASE WHEN sender = ? THEN size ELSE 0 END) AS mine, SUM(size) AS "all" FROM blobs',
        from,
      )
      .one();
    if ((used.mine ?? 0) + body.length > MAX_BLOB_BYTES_PER_SENDER || (used.all ?? 0) + body.length > MAX_BLOB_BYTES_TOTAL)
      return text(429);
    this.sql.exec(
      'INSERT OR REPLACE INTO blobs (id, idx, sender, total, size, created, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, idx, from, total, body.length, now, body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
    );
    await this.ensureAlarm(now + RETENTION_MS);
    return text(202);
  }

  /** GET: the owner downloads one chunk. */
  private async handleBlobGet(req: Request, inbox: string, id: string, idx: number): Promise<Response> {
    const tsRaw = req.headers.get(H_TS) ?? '';
    const nonce = req.headers.get(H_NONCE) ?? '';
    const sig = req.headers.get(H_SIG) ?? '';
    if (!/^\d{1,16}$/.test(tsRaw) || !NONCE16_RE.test(nonce) || !SIG_RE.test(sig)) return text(401);
    const ts = Number(tsRaw);
    if (Math.abs(Date.now() - ts) > AUTH_SKEW_MS) return text(401);
    if (!(await verifyEd25519(inbox, sig, blobGetSigningBytes(inbox, id, idx, ts, nonce)))) return text(401);
    if (this.owner() !== inbox) return text(401);
    const row = this.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM blobs WHERE id = ? AND idx = ?', id, idx).toArray()[0];
    if (!row) return text(404);
    return new Response(row.data, {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
    });
  }

  /** RPC from the registry when an invite (or the bootstrap) is redeemed. */
  async activate(pub: string): Promise<void> {
    if (!PUBKEY_RE.test(pub)) throw new Error('bad pub');
    const current = this.owner();
    if (current && current !== pub) throw new Error('inbox owned by another key');
    this.ensureSchema();
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('owner', ?)", pub);
  }

  /** The member this inbox belongs to, or null if never activated. */
  private owner(): string | null {
    if (!this.hasSchema) return null;
    return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'owner'").toArray()[0]?.v ?? null;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const seg = url.pathname.split('/').filter(Boolean);
    const route = seg[0] === 'inbox' ? parseInboxPath(seg.slice(1)) : null;
    if (!route) return text(404);
    if (route.action === 'ws') return this.handleWs(req, url, route.inbox);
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

    this.sql.exec('DELETE FROM auth_nonces WHERE exp < ?', now);
    const ins = this.sql.exec('INSERT OR IGNORE INTO auth_nonces (nonce, exp) VALUES (?, ?)', nonce, now + 2 * AUTH_SKEW_MS);
    if (ins.rowsWritten === 0) return text(401); // replayed URL

    const d = url.searchParams.get('d') ?? '';
    const device = DEVICE_RE.test(d) ? d : LEGACY_DEVICE;
    this.sql.exec(
      'INSERT INTO devices (id, added, seen) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET seen = excluded.seen',
      device, now, now,
    );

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
    return { t: 'hello', device, devices, vapid: this.env.VAPID_PUBLIC ?? '' };
  }

  private deviceOf(ws: WebSocket): string {
    return (ws.deserializeAttachment() as Attachment | null)?.device ?? LEGACY_DEVICE;
  }

  private deviceCount(): number {
    return this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM devices').one().n;
  }

  /** Deletes messages and files every current device has. */
  private sweep(): void {
    if (this.deviceCount() === 0) return;
    this.sql.exec(`
      DELETE FROM msgs WHERE (SELECT COUNT(*) FROM acks a JOIN devices d ON d.id = a.device
        WHERE a.sender = msgs.sender AND a.id = msgs.id) >= (SELECT COUNT(*) FROM devices)`);
    this.sql.exec('DELETE FROM acks WHERE NOT EXISTS (SELECT 1 FROM msgs m WHERE m.sender = acks.sender AND m.id = acks.id)');
    this.sql.exec(`
      DELETE FROM blobs WHERE (SELECT COUNT(*) FROM blob_done b JOIN devices d ON d.id = b.device
        WHERE b.id = blobs.id) >= (SELECT COUNT(*) FROM devices)`);
    this.sql.exec('DELETE FROM blob_done WHERE NOT EXISTS (SELECT 1 FROM blobs WHERE blobs.id = blob_done.id)');
  }

  private dropDevice(id: string): void {
    this.sql.exec('DELETE FROM devices WHERE id = ?', id);
    this.sql.exec('DELETE FROM push WHERE device = ?', id);
    this.sql.exec('DELETE FROM acks WHERE device = ?', id);
    this.sql.exec('DELETE FROM blob_done WHERE device = ?', id);
  }

  /** Pushes to devices that have no open socket (throttled per device). */
  private async pushAll(now: number): Promise<void> {
    const online = new Set(this.ctx.getWebSockets().map((ws) => this.deviceOf(ws)));
    const rows = this.sql
      .exec<{ device: string; endpoint: string }>('SELECT device, endpoint FROM push WHERE last < ?', now - PUSH_MIN_GAP_MS)
      .toArray()
      .filter((r) => !online.has(r.device));
    for (const r of rows) {
      this.sql.exec('UPDATE push SET last = ? WHERE device = ?', now, r.device);
      const status = await sendPush(this.env, r.endpoint).catch((e: unknown) => {
        console.error('push failed', e instanceof Error ? e.message : e);
        return 0;
      });
      if (status === 404 || status === 410) this.sql.exec('DELETE FROM push WHERE device = ?', r.device);
    }
  }

  private deliverPending(ws: WebSocket, device = this.deviceOf(ws)): void {
    const rows = this.sql
      .exec<{ env: string }>(
        `SELECT env FROM msgs m WHERE NOT EXISTS
           (SELECT 1 FROM acks a WHERE a.sender = m.sender AND a.id = m.id AND a.device = ?)
         ORDER BY received LIMIT ?`,
        device, MAX_DELIVERY_BATCH,
      )
      .toArray();
    const envs: Envelope[] = [];
    let bytes = 0;
    for (const r of rows) {
      if (envs.length && bytes + r.env.length > MAX_DELIVERY_BYTES) break;
      envs.push(JSON.parse(r.env) as Envelope);
      bytes += r.env.length;
    }
    if (envs.length === 0) return;
    ws.send(JSON.stringify({ t: 'msgs', envs } satisfies ServerFrame));
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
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
      ws.close(1008, 'bad frame');
      return;
    }
    const device = this.deviceOf(ws);
    if (frame.t === 'ack') {
      let added = 0;
      for (const k of frame.keys) {
        added += this.sql.exec(
          'INSERT OR IGNORE INTO acks (sender, id, device) SELECT sender, id, ? FROM msgs WHERE sender = ? AND id = ?',
          device, k.from, k.id,
        ).rowsWritten;
      }
      this.sweep();
      // A batch was acked: send the next one if more is waiting for this device.
      if (added > 0) this.deliverPending(ws, device);
      return;
    }
    if (frame.t === 'blobdone') {
      if (this.sql.exec('SELECT 1 FROM blobs WHERE id = ? LIMIT 1', frame.id).toArray().length) {
        this.sql.exec('INSERT OR IGNORE INTO blob_done (id, device) VALUES (?, ?)', frame.id, device);
        this.sweep();
      }
      return;
    }
    if (frame.t === 'push') {
      if (frame.endpoint === null) this.sql.exec('DELETE FROM push WHERE device = ?', device);
      else if (pushEndpointOk(this.env, frame.endpoint))
        this.sql.exec('INSERT OR REPLACE INTO push (device, endpoint, last) VALUES (?, ?, 0)', device, frame.endpoint);
      else ws.send(JSON.stringify({ t: 'error', code: 'push-endpoint' } satisfies ServerFrame));
      return;
    }
    if (frame.t === 'unlink') {
      if (frame.id !== device) {
        this.dropDevice(frame.id);
        this.sweep();
        for (const s of this.ctx.getWebSockets()) {
          try {
            s.send(JSON.stringify(this.hello(this.deviceOf(s))));
          } catch {
            // closing
          }
        }
      }
      return;
    }
    if (frame.t === 'contacts') {
      // Merge, never replace: with several devices an older list must not
      // undo a newer change. Removals arrive as single `contact` frames.
      this.ctx.storage.transactionSync(() => {
        for (const p of frame.accepted) this.setContact(p, 'accepted');
        for (const p of frame.blocked) this.setContact(p, 'blocked');
      });
      return;
    }
    this.setContact(frame.pub, frame.state);
  }

  private setContact(pub: string, state: 'accepted' | 'blocked' | null): void {
    if (state === null) {
      this.sql.exec('DELETE FROM contacts WHERE pub = ?', pub);
    } else {
      this.sql.exec('INSERT OR REPLACE INTO contacts (pub, state) VALUES (?, ?)', pub, state);
    }
    // Accepting gives a clean slate. Removing (null) keeps the stranger count,
    // so deleting a request doesn't hand the sender 10 fresh messages.
    // Blocking also discards anything from them still waiting here.
    if (state !== null) this.sql.exec('DELETE FROM strangers WHERE sender = ?', pub);
    if (state === 'blocked') {
      this.sql.exec('DELETE FROM msgs WHERE sender = ?', pub);
      this.sql.exec('DELETE FROM blobs WHERE sender = ?', pub);
    }
  }

  /** Decides whether to keep a message from `from`. Counts stranger messages. */
  private admit(from: string): boolean {
    if (from === this.owner()) return true;
    const row = this.sql.exec<{ state: string }>('SELECT state FROM contacts WHERE pub = ?', from).toArray()[0];
    if (row?.state === 'accepted') return true;
    if (row?.state === 'blocked') return false;
    const n = this.sql.exec<{ n: number }>('SELECT n FROM strangers WHERE sender = ?', from).toArray()[0]?.n;
    if (n === undefined) {
      const count = this.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM strangers').one().c;
      if (count >= MAX_STRANGERS) return false;
      this.sql.exec('INSERT INTO strangers (sender, n) VALUES (?, 1)', from);
      return true;
    }
    if (n >= MAX_STRANGER_MESSAGES) return false;
    this.sql.exec('UPDATE strangers SET n = n + 1 WHERE sender = ?', from);
    return true;
  }

  async webSocketClose(): Promise<void> {
    // compatibility_date >= 2026-04-07: the runtime answers the close frame.
  }

  async webSocketError(): Promise<void> {}

  // ---------- POST: a member delivers a signed envelope ----------

  private async handleSend(req: Request, inbox: string): Promise<Response> {
    if (req.method !== 'POST') return text(405);
    const body = await readBodyCapped(req, MAX_BODY_BYTES);
    if (body === null) return text(413);
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return text(400);
    }
    const env = parseEnvelope(json);
    if (!env || env.to !== inbox) return text(400);
    const now = Date.now();
    if (env.ts > now + MAX_FUTURE_MS || env.ts < now - RETENTION_MS) return text(400);
    if (!(await verifyEd25519(env.from, env.sig, envelopeSigningBytes(env)))) return text(400);
    if (!(await verifyCert(this.env, env.from, req.headers.get(MEMBER_HEADER)))) return text(403);
    // Inactive inbox: answer like any other send, write nothing.
    if (this.owner() !== inbox) return text(202);
    if (!(await this.memberOk(env.from))) return text(403); // removed or deleted
    if (!this.rateOk(env.from)) return text(429);

    // From here on the answer is 202 whether the envelope is new, a
    // duplicate, blocked or over the stranger limit: the sender learns nothing.
    // Full inbox: refuse before marking the id as seen, so the sender can retry later.
    const stored = this.sql
      .exec<{ mine: number; total: number }>(
        'SELECT SUM(sender = ?) AS mine, COUNT(*) AS total FROM msgs',
        env.from,
      )
      .one();
    if ((stored.mine ?? 0) >= MAX_STORED_PER_SENDER || stored.total >= MAX_STORED_TOTAL) return text(429);
    const dup = this.sql.exec('SELECT 1 FROM seen WHERE sender = ? AND id = ?', env.from, env.id).toArray().length > 0;
    // Only admitted messages are remembered, so dropped ones cost the inbox nothing.
    if (!dup && this.admit(env.from)) {
      this.sql.exec(
        'INSERT INTO seen (sender, id, exp) VALUES (?, ?, ?)',
        env.from, env.id, Math.max(now, env.ts) + RETENTION_MS,
      );
      const raw = JSON.stringify(env);
      this.sql.exec('INSERT INTO msgs (sender, id, received, env) VALUES (?, ?, ?, ?)', env.from, env.id, now, raw);
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(now + RETENTION_MS);
      }
      const frame = JSON.stringify({ t: 'msgs', envs: [env] } satisfies ServerFrame);
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(frame);
        } catch {
          // Socket is closing; the message stays stored until acked.
        }
      }
      // Wake closed apps for real messages (the sender marks them; receipts,
      // edits and self-sync don't push). Own-device sync never pushes.
      if (req.headers.get(PUSH_HEADER) === '1' && env.from !== inbox) this.ctx.waitUntil(this.pushAll(now));
    }
    return text(202);
  }

  // ---------- Retention ----------

  async alarm(): Promise<void> {
    if (!this.hasSchema) return;
    const now = Date.now();
    for (const d of this.sql.exec<{ id: string }>('SELECT id FROM devices WHERE seen < ?', now - DEVICE_STALE_MS).toArray())
      this.dropDevice(d.id);
    this.sweep();
    this.sql.exec('DELETE FROM msgs WHERE received < ?', now - RETENTION_MS);
    this.sql.exec('DELETE FROM blobs WHERE created < ?', now - RETENTION_MS);
    this.sql.exec('DELETE FROM seen WHERE exp < ?', now);
    this.sql.exec('DELETE FROM auth_nonces WHERE exp < ?', now);
    this.sql.exec('DELETE FROM member_cache WHERE exp < ?', now);
    this.sql.exec('DELETE FROM rate WHERE win < ?', Math.floor(now / 60_000));
    const next = this.sql
      .exec<{ t: number | null }>(
        `SELECT MIN(t) AS t FROM (
           SELECT MIN(received) + ? AS t FROM msgs
           UNION ALL SELECT MIN(created) + ? FROM blobs
           UNION ALL SELECT MIN(exp) FROM seen
         )`,
        RETENTION_MS,
        RETENTION_MS,
      )
      .one().t;
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, now + 60_000));
  }
}
