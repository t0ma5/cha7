// Cheap checks the Pages Functions run before touching a Durable Object.
//
// Every request to /inbox/* or /api/* costs a Workers request (the Function);
// most also cost a Durable Object request. These checks can't save the first
// one, but they stop junk (wrong method, missing or malformed auth fields,
// stale timestamps, oversized bodies) before it wakes a Durable Object. The
// Durable Objects still do every real check (signatures, membership, origins
// list, limits); this only refuses what they would refuse anyway, with the
// same status codes. Returns null to pass the request on.

import { H_FROM, H_NONCE, H_READERS, H_SIG, H_TS, MAX_CHUNK_BODY, MAX_READERS_HEADER } from './blob.ts';
import { LINK_ID_RE, LINK_PART_BYTES, MAX_LINK_PARTS, DEVICE_RE } from './devices.ts';
import { MEMBER_HEADER } from './membership.ts';
import { certShape } from './cert.ts';
import { MAX_LOCK_BODY } from './lock.ts';
import { MAX_PK_DATA_BYTES, PK_ID_RE } from './passkey.ts';
import { CLOCK_HEADER } from './clock.ts';
import { WAIT_AUTH_S, WAIT_HEADER } from './wait.ts';
import { AUTH_SKEW_MS, MAX_BATCH_BODY_BYTES, NONCE16_RE, PUBKEY_RE, SIG_RE, type ApiAction, type InboxRoute } from './protocol.ts';

/** Registry JSON bodies are small (signed actions, joins). */
const MAX_API_JSON_BYTES = 4 * 1024;

/**
 * The membership certificate of a request, by its shape and date alone (the
 * Durable Object checks the signature). Null: go on.
 * - ended: 401. The answer carries the server's time, and no wait: the app
 *   gets a new certificate from its own inbox and asks again.
 * - the format from before 15.12.26: 503. An app that was not updated yet
 *   keeps the message and tries later, instead of telling its person they
 *   are no member; its "Update" banner does the rest.
 * - missing or junk: 403.
 */
function certRefusal(req: Request, now: number): number | null {
  const shape = certShape(req.headers.get(MEMBER_HEADER), now);
  return shape === 'ok' ? null : shape === 'expired' ? 401 : shape === 'old' ? 503 : 403;
}

/**
 * The answer for a request refused here. A 401 says what time it is on the
 * server: a device whose clock is wrong reads it and signs again with the
 * right time, instead of being refused for ever (clock.ts). Every other
 * refusal says to wait 15 minutes (wait.ts): a request that is malformed now
 * will be malformed the next time too.
 */
export function refuse(status: number, now = Date.now()): Response {
  return new Response(null, {
    status,
    headers: { 'X-Content-Type-Options': 'nosniff', ...(status === 401 ? { [CLOCK_HEADER]: String(now) } : { [WAIT_HEADER]: String(WAIT_AUTH_S) }) },
  });
}

/** A timestamp field: digits, and within the auth window of now. */
function freshTs(raw: string | null, now: number): 'bad' | 'stale' | 'ok' {
  if (!raw || !/^\d{1,16}$/.test(raw)) return 'bad';
  return Math.abs(now - Number(raw)) > AUTH_SKEW_MS ? 'stale' : 'ok';
}

/** Declared body length, if any, is within `max` (a missing header is left to the DO). */
function lengthOk(req: Request, max: number): boolean {
  const n = Number(req.headers.get('Content-Length') ?? '0');
  return Number.isFinite(n) && n <= max;
}

/** Same origin, or a local dev page (the inbox still checks its allow-list). */
function originOk(req: Request): boolean {
  const origin = req.headers.get('Origin') ?? '';
  return origin === new URL(req.url).origin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

export function prefilterInbox(route: InboxRoute, req: Request, now = Date.now()): number | null {
  const url = new URL(req.url);
  if (route.action === 'ws') {
    if (req.method !== 'GET') return 405;
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return 426;
    if (!originOk(req)) return 403;
    const q = url.searchParams;
    if (!SIG_RE.test(q.get('s') ?? '')) return 401;
    if (freshTs(q.get('ts'), now) !== 'ok') return 401;
    if (!DEVICE_RE.test(q.get('d') ?? '')) return 400;
    return null;
  }
  if (route.action === 'key') {
    // A member asks for this inbox's current rotating key (signed, like a file upload).
    if (req.method !== 'GET') return 405;
    if (!PUBKEY_RE.test(req.headers.get(H_FROM) ?? '') || !SIG_RE.test(req.headers.get(H_SIG) ?? '')) return 400;
    const ts = freshTs(req.headers.get(H_TS), now);
    if (ts === 'bad') return 400;
    if (ts === 'stale') return 401;
    if (certRefusal(req, now) !== null) return certRefusal(req, now);
    return null;
  }
  if (route.action === 'cert') {
    // The owner asks their own inbox for a new membership certificate (signed with the account key).
    if (req.method !== 'GET') return 405;
    if (!SIG_RE.test(req.headers.get(H_SIG) ?? '')) return 400;
    const ts = freshTs(req.headers.get(H_TS), now);
    if (ts === 'bad') return 400;
    if (ts === 'stale') return 401;
    return null;
  }
  if (route.action === 'send') {
    if (req.method !== 'POST') return 405;
    if (!lengthOk(req, MAX_BATCH_BODY_BYTES)) return 413;
    if (certRefusal(req, now) !== null) return certRefusal(req, now);
    return null;
  }
  if (route.action === 'lock') {
    // App lock (shared/src/lock.ts): a small JSON body from the app's own page. The
    // inbox checks the rest (signature or PIN proof) and counts tries.
    if (req.method !== 'POST') return 405;
    if (!originOk(req)) return 403;
    if (!(req.headers.get('Content-Type') ?? '').startsWith('application/json')) return 400;
    // A declared length must fit (a missing one is left to the inbox, which caps what it reads).
    const len = req.headers.get('Content-Length');
    if (len !== null && (!/^\d{1,4}$/.test(len) || Number(len) < 40 || Number(len) > MAX_LOCK_BODY)) return 413;
    return null;
  }
  // blob
  if (req.method === 'PUT') {
    if (!lengthOk(req, MAX_CHUNK_BODY)) return 413;
    if (!PUBKEY_RE.test(req.headers.get(H_FROM) ?? '') || !SIG_RE.test(req.headers.get(H_SIG) ?? '')) return 400;
    if (!/^\d{1,2}$/.test(url.searchParams.get('n') ?? '')) return 400;
    // A shared upload (group media) names its readers: keys and commas only.
    const readers = req.headers.get(H_READERS);
    if (readers !== null && (readers.length === 0 || readers.length > MAX_READERS_HEADER || !/^[A-Za-z0-9_,-]+$/.test(readers))) return 400;
    const ts = freshTs(req.headers.get(H_TS), now);
    if (ts === 'bad') return 400;
    if (ts === 'stale') return 401;
    if (certRefusal(req, now) !== null) return certRefusal(req, now);
    return null;
  }
  if (req.method === 'GET') {
    if (!NONCE16_RE.test(req.headers.get(H_NONCE) ?? '') || !SIG_RE.test(req.headers.get(H_SIG) ?? '')) return 401;
    if (freshTs(req.headers.get(H_TS), now) !== 'ok') return 401;
    // A reader of a shared file (group media) says who they are and shows their membership.
    const from = req.headers.get(H_FROM);
    if (from !== null) {
      if (!PUBKEY_RE.test(from)) return 400;
      if (certRefusal(req, now) !== null) return certRefusal(req, now);
    }
    return null;
  }
  return 405;
}

export function prefilterApi(action: ApiAction, req: Request, now = Date.now()): number | null {
  const q = new URL(req.url).searchParams;
  if (action === 'linkget') {
    if (req.method !== 'GET') return 405;
    const part = Number(q.get('part'));
    if (!LINK_ID_RE.test(q.get('id') ?? '') || !Number.isInteger(part) || part < 0 || part >= MAX_LINK_PARTS) return 400;
    return null;
  }
  if (action === 'pkget') {
    // Passkey backup: a blank device fetches a wrap and its data by the wrap's id (no login possible yet).
    if (req.method !== 'GET') return 405;
    return PK_ID_RE.test(q.get('id') ?? '') ? null : 400;
  }
  if (req.method !== 'POST') return 405;
  if (action === 'pkdata') {
    // The account's sealed data blob: a binary body with signed headers, like a link part.
    if (!lengthOk(req, MAX_PK_DATA_BYTES)) return 413;
    if (!PUBKEY_RE.test(req.headers.get(H_FROM) ?? '') || !SIG_RE.test(req.headers.get(H_SIG) ?? '')) return 400;
    const ts = freshTs(req.headers.get(H_TS), now);
    if (ts === 'bad') return 400;
    return ts === 'stale' ? 401 : null;
  }
  if (action === 'linkdone') return LINK_ID_RE.test(q.get('id') ?? '') ? null : 400;
  if (action === 'linkput') {
    if (!lengthOk(req, LINK_PART_BYTES + 64)) return 413;
    if (!PUBKEY_RE.test(req.headers.get(H_FROM) ?? '') || !SIG_RE.test(req.headers.get(H_SIG) ?? '')) return 400;
    if (!LINK_ID_RE.test(q.get('id') ?? '')) return 400;
    const ts = freshTs(req.headers.get(H_TS), now);
    if (ts === 'bad') return 400;
    return ts === 'stale' ? 401 : null;
  }
  // Signed JSON actions (join, bootstrap, invite, members, remove, delete, config, turn, pkput, pkdel, pklist).
  if (!lengthOk(req, MAX_API_JSON_BYTES)) return 413;
  return null;
}
