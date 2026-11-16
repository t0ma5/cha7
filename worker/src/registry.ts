// RegistryDO: a single instance (idFromName("registry")) that owns the admin,
// the invites and the member list. Redemption is atomic here.

import { DurableObject } from 'cloudflare:workers';
import {
  AUTH_SKEW_MS,
  BOOTSTRAP_RE,
  HASH_RE,
  INVITE_TTL_MS,
  NONCE16_RE,
  PUBKEY_RE,
  SIG_RE,
  TOKEN_RE,
  adminSigningBytes,
  joinSigningBytes,
  parseApiPath,
  type InviteResponse,
  type JoinResponse,
} from '@cha7/shared';
import { issueCert, json, readJsonObject, safeEqual, sha256b64, text, verifyEd25519 } from './util.ts';

const MAX_API_BODY = 4 * 1024;
const MAX_OPEN_INVITES = 100;

export class RegistryDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (
        pub TEXT PRIMARY KEY, joined INTEGER NOT NULL, admin INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS invites (
        hash TEXT PRIMARY KEY, created INTEGER NOT NULL, exp INTEGER NOT NULL, used_by TEXT
      );
    `);
  }

  async fetch(req: Request): Promise<Response> {
    const seg = new URL(req.url).pathname.split('/').filter(Boolean);
    const action = seg[0] === 'api' ? parseApiPath(seg.slice(1)) : null;
    if (!action) return text(404);
    if (req.method !== 'POST') return text(405);
    const body = await readJsonObject(req, MAX_API_BODY);
    if (body instanceof Response) return body;
    if (action === 'invite') return this.createInvite(body);
    return this.join(action, body);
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
    if (typeof pub !== 'string' || !PUBKEY_RE.test(pub)) return text(400);
    if (typeof sig !== 'string' || !SIG_RE.test(sig)) return text(400);
    if (typeof ts !== 'number' || !Number.isSafeInteger(ts)) return text(400);
    if (typeof secret !== 'string') return text(400);
    if (expectKind === 'bootstrap' ? !BOOTSTRAP_RE.test(secret) : !TOKEN_RE.test(secret)) return text(400);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return text(401);
    if (!(await verifyEd25519(pub, sig, joinSigningBytes(expectKind, secret, pub, ts)))) return text(401);

    // Same generic answer for every reason a secret is refused.
    const refused = () => text(403, 'Invite is invalid, expired or already used.');

    const existing = this.isMember(pub);
    if (existing) {
      // Re-joining with the same key (e.g. retry after a lost response) is
      // harmless and does not consume anything.
      return json(200, { cert: await issueCert(this.env, pub), admin: existing.admin } satisfies JoinResponse);
    }

    if (expectKind === 'bootstrap') {
      const configured = this.env.ADMIN_BOOTSTRAP ?? '';
      if (configured.length < 22 || !(await safeEqual(secret, configured))) return refused();
      const devMode = String(this.env.DEV_MODE) === '1';
      if (this.meta('bootstrap_used') && !devMode) return refused();
      // Reserve synchronously before awaiting, so two racing requests cannot both win.
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('bootstrap_used', ?)", pub);
      try {
        await this.activateInbox(pub);
      } catch (e) {
        this.sql.exec("DELETE FROM meta WHERE k = 'bootstrap_used'");
        throw e;
      }
      if (devMode) this.sql.exec('UPDATE members SET admin = 0');
      this.sql.exec('INSERT INTO members (pub, joined, admin) VALUES (?, ?, 1)', pub, now);
      return json(200, { cert: await issueCert(this.env, pub), admin: true } satisfies JoinResponse);
    }

    const hash = await sha256b64(secret);
    const reserved = this.sql.exec(
      'UPDATE invites SET used_by = ? WHERE hash = ? AND used_by IS NULL AND exp > ?',
      pub, hash, now,
    );
    if (reserved.rowsWritten === 0) return refused();
    try {
      await this.activateInbox(pub);
    } catch (e) {
      this.sql.exec('UPDATE invites SET used_by = NULL WHERE hash = ?', hash);
      throw e;
    }
    this.sql.exec('INSERT INTO members (pub, joined, admin) VALUES (?, ?, 0)', pub, now);
    return json(200, { cert: await issueCert(this.env, pub), admin: false } satisfies JoinResponse);
  }

  // ---------- Admin: create an invite ----------

  private async createInvite(b: Record<string, unknown>): Promise<Response> {
    const { admin, hash, ts, nonce, sig } = b;
    if (typeof admin !== 'string' || !PUBKEY_RE.test(admin)) return text(400);
    if (typeof hash !== 'string' || !HASH_RE.test(hash)) return text(400);
    if (typeof nonce !== 'string' || !NONCE16_RE.test(nonce)) return text(400);
    if (typeof sig !== 'string' || !SIG_RE.test(sig)) return text(400);
    if (typeof ts !== 'number' || !Number.isSafeInteger(ts)) return text(400);
    const now = Date.now();
    if (Math.abs(now - ts) > AUTH_SKEW_MS) return text(401);
    if (!this.isMember(admin)?.admin) return text(403);
    if (!(await verifyEd25519(admin, sig, adminSigningBytes('invite', [hash], ts, nonce)))) return text(401);

    this.sql.exec('DELETE FROM invites WHERE used_by IS NULL AND exp < ?', now);
    const open = this.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM invites WHERE used_by IS NULL')
      .one().n;
    if (open >= MAX_OPEN_INVITES) return text(429, 'Too many open invites.');
    const exp = now + INVITE_TTL_MS;
    // A replay of the same signed request inserts the same hash: ignored.
    this.sql.exec('INSERT OR IGNORE INTO invites (hash, created, exp, used_by) VALUES (?, ?, ?, NULL)', hash, now, exp);
    return json(201, { exp } satisfies InviteResponse);
  }
}
