import { CLOCK_HEADER, PUBKEY_RE, WAIT_AUTH_S, WAIT_HEADER, canonB64url, certShape, fromB64url, serverKeyFrom, signCert, toB64url, utf8, verifyCert, type ServerKey } from '@cha7/shared';

/**
 * On every server response: never sniffed as another type, and if a browser
 * ever renders one as a page, it is sandboxed with nothing allowed.
 */
export const SAFE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" };

/**
 * `waitS`: the app is told to leave this inbox (or this action) alone for
 * that many seconds (`Retry-After`, shared/src/wait.ts). Only where the end
 * is known from the clock: the next minute, the next UTC day, 15 minutes for
 * a signature or certificate that will be wrong the next time too.
 */
export const text = (status: number, body = '', waitS?: number) =>
  new Response(body, { status, headers: waitS ? { ...SAFE_HEADERS, [WAIT_HEADER]: String(Math.ceil(waitS)) } : SAFE_HEADERS });
/**
 * 401 for a timestamp outside the window, with the server's time: a device
 * whose clock is wrong reads it and signs again (shared/src/clock.ts).
 */
export const stale = (now: number) => new Response('', { status: 401, headers: { ...SAFE_HEADERS, [CLOCK_HEADER]: String(now) } });
export const noContent = () => new Response(null, { status: 204, headers: SAFE_HEADERS });
export const json = (status: number, body: unknown, waitS?: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...SAFE_HEADERS, 'Content-Type': 'application/json', ...(waitS ? { [WAIT_HEADER]: String(Math.ceil(waitS)) } : {}) },
  });

/** A public key in its one canonical base64url spelling (a 32-byte key has 4 spellings). */
export const isCanonicalPub = (s: unknown): s is string => typeof s === 'string' && PUBKEY_RE.test(s) && canonB64url(s, 32) === s;

export async function verifyEd25519(pubB64: string, sigB64: string, data: Uint8Array): Promise<boolean> {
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

/** Reads a request body as UTF-8, refusing anything over `limit` bytes. */
export async function readBodyCapped(req: Request, limit: number): Promise<string | null> {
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

/** Reads a binary request body, refusing anything over `limit` bytes. */
export async function readBytesCapped(req: Request, limit: number): Promise<Uint8Array | null> {
  const declared = req.headers.get('Content-Length');
  if (declared !== null && Number(declared) > limit) return null;
  if (!req.body) return new Uint8Array();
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
  return all;
}

/** Parses a capped JSON body into an object, or returns an error Response. */
export async function readJsonObject(req: Request, limit: number): Promise<Record<string, unknown> | Response> {
  const body = await readBodyCapped(req, limit);
  if (body === null) return text(413);
  try {
    const x: unknown = JSON.parse(body);
    if (typeof x === 'object' && x !== null && !Array.isArray(x)) return x as Record<string, unknown>;
  } catch {
    // fall through
  }
  return text(400);
}

export async function sha256b64(s: string): Promise<string> {
  return toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(s))));
}

/** Constant-time string comparison (hash first so lengths always match). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', utf8(a)),
    crypto.subtle.digest('SHA-256', utf8(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

/**
 * The server's signing key (shared/src/cert.ts), derived from the secret
 * CERT_KEY once per running instance and kept in memory: nothing is stored.
 * The Worker and both Durable Object classes derive the same key.
 */
let serverKeyMemo: { secret: string; key: Promise<ServerKey> } | null = null;
export function serverKey(env: Env): Promise<ServerKey> {
  const secret = env.CERT_KEY ?? '';
  if (serverKeyMemo?.secret !== secret) {
    const raw = fromB64url(secret);
    const key = raw && raw.length >= 32 ? serverKeyFrom(raw) : Promise.reject(new Error('CERT_KEY secret missing or too short'));
    // A failed derivation is not kept: the next request tries again.
    key.catch(() => {
      if (serverKeyMemo?.key === key) serverKeyMemo = null;
    });
    serverKeyMemo = { secret, key };
  }
  return serverKeyMemo.key;
}

/** A membership certificate for `pub`, good for 7 days: the server key's signature (shared/src/cert.ts). */
export async function issueCert(env: Env, pub: string, now = Date.now()): Promise<string> {
  return signCert(await serverKey(env), pub, now);
}

/**
 * Checks the membership certificate of a request from `pub`. Null: it is
 * good. Else the answer to give:
 * - ended: 401 with the server's time and no wait (the app gets a new one
 *   from its own inbox and asks again);
 * - anything else: 403, and 15 minutes of quiet.
 */
export async function certRefused(env: Env, pub: string, cert: string | null, now = Date.now()): Promise<Response | null> {
  const shape = certShape(cert, now);
  if (shape === 'expired') return stale(now);
  if (shape !== 'ok') return text(403, '', WAIT_AUTH_S);
  return (await verifyCert((await serverKey(env)).pub, pub, cert, now)) ? null : text(403, '', WAIT_AUTH_S);
}
