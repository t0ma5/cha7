// The public key of the server this app talks to, for signing.
//
// Every signed registry action (join, invites, admin actions, passkey backup
// calls, deleting the account) and the request for a membership certificate
// carry that key inside the signature (shared/src/membership.ts, cert.ts,
// passkey.ts). A server takes only what was signed for its own key, so what
// an account signs for one server is of no use at another server the same
// account is a member of.
//
// The key is asked once: GET /api/instance with a random value, and the
// answer counts only if it is signed by the key it names, over this page's
// own address and that value (shared/src/cert.ts `verifyInstance`). A server
// can't name another server's key: it could not sign for it. Then the key is
// remembered on this device (kv "serverKeyOk"), so this costs one Worker
// request per device, not one per action.
//
// The inbox's hello names the key too (`sk`). That one is not proved, so it
// is never signed for as it is; if it differs from the one remembered (the
// server's secret was replaced), the key is asked for again, with proof.

import { PUBKEY_RE, randomBytes, toB64url, verifyInstance } from '@cha7/shared';
import { kvDel, kvGet, kvSet } from './db.ts';

const KEY = 'serverKeyOk';
const TIMEOUT_MS = 10_000;

let known = '';
let hinted = '';
let asking: Promise<string> | null = null;

/** Thrown when the server's key can't be had (no connection, or an answer that proves nothing). */
export class ServerKeyError extends Error {}

/** A local development build (vite dev: the page and the Worker are on different ports, so the address in the proof is not the page's). */
const dev = (): boolean => (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;

async function ask(): Promise<string> {
  const n = toB64url(randomBytes(16));
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
  let answer: unknown;
  try {
    const res = await fetch(`/api/instance?n=${n}`, { cache: 'no-store', signal: stop.signal });
    if (!res.ok) throw new ServerKeyError(`Server error (${res.status}). Try again.`);
    answer = await res.json();
  } catch (e) {
    if (e instanceof ServerKeyError) throw e;
    throw new ServerKeyError('No connection. Check your internet and try again.');
  } finally {
    clearTimeout(timer);
  }
  const key = (answer as { key?: unknown } | null)?.key;
  if (typeof key !== 'string' || !PUBKEY_RE.test(key)) throw new ServerKeyError('The server did not say who it is. Try again.');
  if (!(await verifyInstance(location.origin, n, answer)) && !dev()) throw new ServerKeyError('The server could not prove who it is. Try again.');
  return key;
}

/** The server's public key, proved (see the top of this file). Asked once per device; throws ServerKeyError if it can't be had. */
export function serverKey(): Promise<string> {
  if (known) return Promise.resolve(known);
  asking ??= (async () => {
    try {
      const saved = await kvGet<string>(KEY).catch(() => undefined);
      if (typeof saved === 'string' && PUBKEY_RE.test(saved) && (!hinted || hinted === saved)) return (known = saved);
      const key = await ask();
      known = key;
      void kvSet(KEY, key).catch(() => {});
      return key;
    } finally {
      asking = null;
    }
  })();
  return asking;
}

/** The key the inbox's hello named. Not proved: if it is another one than the one in use, that one is asked for again. */
export function serverKeyHint(sk: string): void {
  if (!PUBKEY_RE.test(sk)) return;
  hinted = sk;
  if (known && known !== sk) {
    known = '';
    void kvDel(KEY).catch(() => {});
  }
}
