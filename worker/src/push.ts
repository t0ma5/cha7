// Web Push. A push says one of three things: MESSAGE_PAYLOAD ({"t":"msg"},
// shown as "New message"), RING_PAYLOAD ({"t":"call"}, "Incoming call") or
// OVER_PAYLOAD ({"t":"over"}: that call no longer rings).
// No sender, no text, no key. Each is encrypted for the device (RFC 8291,
// webpush.ts): the push service (Google/Mozilla/Apple/Microsoft) only learns
// "this device has something new". It can't read which of them it is, but
// it can tell them apart by size and headers.
//
// A device whose subscription keys are missing or no good gets an empty push,
// which its service worker shows as "New message".

import { CALL_RING_MS, PUSH_HOSTS, MESSAGE_PAYLOAD, OVER_PAYLOAD, RING_PAYLOAD, fromB64url, pushContact, toB64url, utf8 } from '@cha7/shared';
import { encryptPush } from './webpush.ts';

let keyPromise: Promise<CryptoKey> | null = null;

function signingKey(env: Env): Promise<CryptoKey> {
  keyPromise ??= crypto.subtle.importKey(
    'jwk',
    JSON.parse(env.VAPID_PRIVATE_JWK) as JsonWebKey,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  return keyPromise;
}

/**
 * VAPID JWT (RFC 8292), ES256, valid 12 h, for one push service origin.
 * `origin`: the app address the device subscribed from (kept with its
 * subscription). It is the contact the push service sees (`sub`); see
 * shared/src/origin.ts `pushContact` for a subscription that has none.
 */
export async function vapidJwt(env: Env, audience: string, origin: string | null): Promise<string> {
  const enc = (o: unknown) => toB64url(utf8(JSON.stringify(o)));
  const head = enc({ typ: 'JWT', alg: 'ES256' });
  const sub = pushContact(origin, env.ALLOWED_ORIGINS as string | undefined, String(env.DEV_MODE) === '1');
  const body = enc({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, ...(sub ? { sub } : {}) });
  const data = utf8(`${head}.${body}`);
  // WebCrypto ECDSA returns r||s (IEEE P1363), exactly what JWS ES256 wants.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await signingKey(env), data));
  return `${head}.${body}.${toB64url(sig)}`;
}

/** Only real push services, so the Worker can't be pointed at arbitrary hosts. */
export function pushEndpointOk(env: Env, endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (String(env.DEV_MODE) === '1' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
  return u.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(u.hostname)) && !u.username && !u.password;
}

/** The payload encrypted for the device, or null without usable keys. */
async function sealed(text: string, keys: { p256dh: string | null; auth: string | null }): Promise<Uint8Array<ArrayBuffer> | null> {
  const p256dh = keys.p256dh === null ? null : fromB64url(keys.p256dh);
  const auth = keys.auth === null ? null : fromB64url(keys.auth);
  if (!p256dh || !auth) return null;
  return encryptPush(utf8(text), { p256dh, auth }).catch(() => null);
}

export type PushKind = 'msg' | 'call' | 'over';
const PAYLOAD: Record<PushKind, string> = { msg: MESSAGE_PAYLOAD, call: RING_PAYLOAD, over: OVER_PAYLOAD };

/**
 * Sends a push. Returns the HTTP status (404/410 = subscription gone).
 * A message: kept by the push service for a day, and a newer one replaces it
 * (Topic). `call`, a call is ringing: dropped by the push service if it can't
 * be delivered while the call still rings. `over`, it no longer does: the same,
 * and it replaces the call's push if that was not delivered yet. `keys`: the subscription's own
 * (base64url). Without usable ones the push is empty, and always a message's (and none is sent for `over`).
 */
export async function sendPush(env: Env, endpoint: string, origin: string | null, keys: { p256dh: string | null; auth: string | null }, kind: PushKind = 'msg'): Promise<number> {
  const jwt = await vapidJwt(env, new URL(endpoint).origin, origin);
  try {
    const body = await sealed(PAYLOAD[kind], keys);
    // Without a payload it would say "New message": rather nothing
    if (kind === 'over' && !body) return 204;
    const call = kind !== 'msg' && body !== null;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        TTL: String(call ? CALL_RING_MS / 1000 : 24 * 3600),
        Urgency: 'high',
        Topic: call ? 'cha7-call' : 'cha7-new',
        Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC}`,
        ...(body ? { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' } : {}),
        'Content-Length': String(body ? body.length : 0),
      },
      body: body ?? '',
    });
    await res.arrayBuffer().catch(() => {});
    return res.status;
  } catch {
    return 0;
  }
}
