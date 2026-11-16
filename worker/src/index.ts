// cha7-inbox: one InboxDO per user, keyed by the user's Ed25519 public key.
// The DO stores signed envelopes until the recipient acknowledges them,
// then deletes them. Undelivered envelopes are deleted after RETENTION_MS.
//
// Phase 0: any validly signed envelope is accepted. Phase 1 adds the
// registry DO, invites and membership certificates; Phase 2 adds contacts.

import { DurableObject } from 'cloudflare:workers';
import {
  AUTH_SKEW_MS,
  MAX_BODY_BYTES,
  MAX_FUTURE_MS,
  NONCE16_RE,
  RETENTION_MS,
  SIG_RE,
  authSigningBytes,
  envelopeSigningBytes,
  fromB64url,
  parseClientFrame,
  parseEnvelope,
  parseInboxPath,
  type Envelope,
  type ServerFrame,
} from '@cha7/shared';

export default {
  // No public routes: the only way in is the Pages Function's DO binding.
  async fetch(): Promise<Response> {
    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

const MAX_WS_FRAME_CHARS = 64 * 1024;
const MAX_DELIVERY_BATCH = 200;

async function verifyEd25519(pubB64: string, sigB64: string, data: Uint8Array): Promise<boolean> {
  const pub = fromB64url(pubB64);
  const sig = fromB64url(sigB64);
  if (!pub || pub.length !== 32 || !sig || sig.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey('raw', pub, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, data);
  } catch {
    return false;
  }
}

/** Reads a request body, refusing anything over `limit` bytes. */
async function readBodyCapped(req: Request, limit: number): Promise<string | null> {
  const declared = req.headers.get('Content-Length');
  if (declared !== null && Number(declared) > limit) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(all);
  } catch {
    return null;
  }
}

const text = (status: number, body = '') => new Response(body, { status });

export class InboxDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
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
      -- Single-use auth nonces, so a captured WS URL cannot be replayed.
      CREATE TABLE IF NOT EXISTS auth_nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL);
    `);
    // Keepalive pings are answered without waking the DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const seg = url.pathname.split('/').filter(Boolean);
    const route = seg[0] === 'inbox' ? parseInboxPath(seg.slice(1)) : null;
    if (!route) return text(404);
    if (route.action === 'ws') return this.handleWs(req, url, route.inbox);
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

    // Verify first, so unauthenticated callers cannot fill the nonce table.
    if (!(await verifyEd25519(inbox, sig, authSigningBytes(inbox, origin, ts, nonce)))) return text(401);

    this.sql.exec('DELETE FROM auth_nonces WHERE exp < ?', now);
    const ins = this.sql.exec('INSERT OR IGNORE INTO auth_nonces (nonce, exp) VALUES (?, ?)', nonce, now + 2 * AUTH_SKEW_MS);
    if (ins.rowsWritten === 0) return text(401); // replayed URL

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    // Survives hibernation; only authenticated sockets are ever accepted.
    server.serializeAttachment({ inbox, since: now });
    this.deliverPending(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  private deliverPending(ws: WebSocket): void {
    const rows = this.sql
      .exec<{ env: string }>('SELECT env FROM msgs ORDER BY received LIMIT ?', MAX_DELIVERY_BATCH)
      .toArray();
    if (rows.length === 0) return;
    const frame: ServerFrame = { t: 'msgs', envs: rows.map((r) => JSON.parse(r.env) as Envelope) };
    ws.send(JSON.stringify(frame));
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string' || message.length > MAX_WS_FRAME_CHARS) {
      ws.close(1009, 'bad frame');
      return;
    }
    const frame = parseClientFrame(message);
    if (!frame) {
      ws.close(1008, 'bad frame');
      return;
    }
    for (const k of frame.keys) {
      this.sql.exec('DELETE FROM msgs WHERE sender = ? AND id = ?', k.from, k.id);
    }
    // More may be waiting beyond the first batch.
    this.deliverPending(ws);
  }

  async webSocketClose(): Promise<void> {
    // compatibility_date >= 2026-04-07: the runtime answers the close frame.
  }

  async webSocketError(): Promise<void> {}

  // ---------- POST: anyone delivers a signed envelope ----------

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

    // From here on the answer is always 202, whether the envelope is new,
    // a duplicate or (from Phase 2) dropped, so the endpoint leaks nothing.
    const seen = this.sql.exec(
      'INSERT OR IGNORE INTO seen (sender, id, exp) VALUES (?, ?, ?)',
      env.from, env.id, now + RETENTION_MS,
    );
    if (seen.rowsWritten > 0) {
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
    }
    return text(202);
  }

  // ---------- Retention ----------

  async alarm(): Promise<void> {
    const now = Date.now();
    this.sql.exec('DELETE FROM msgs WHERE received < ?', now - RETENTION_MS);
    this.sql.exec('DELETE FROM seen WHERE exp < ?', now);
    this.sql.exec('DELETE FROM auth_nonces WHERE exp < ?', now);
    const next = this.sql
      .exec<{ t: number | null }>(
        `SELECT MIN(t) AS t FROM (
           SELECT MIN(received) + ? AS t FROM msgs
           UNION ALL SELECT MIN(exp) FROM seen
         )`,
        RETENTION_MS,
      )
      .one().t;
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, now + 60_000));
  }
}
