// Web Push. A message's push has no payload: the push service (Google/
// Mozilla/Apple/Microsoft) only learns "this device has something new", and
// the service worker shows a generic "New message".
//
// One push has a payload: a call ringing. It says only RING_PAYLOAD
// ({"t":"call"}; no caller, no key), encrypted for the device (RFC 8291,
// webpush.ts), so the service worker can show "Incoming call" instead. The
// push service can't read it, but it can tell this push from the empty kind
// by its size and headers.

import { CALL_RING_MS, PUSH_HOSTS, RING_PAYLOAD, fromB64url, pushContact, toB64url, utf8 } from '@cha7/shared';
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

/**
 * Sends a push. Returns the HTTP status (404/410 = subscription gone).
 * Without `ring`: empty, kept by the push service for a day, and a newer one
 * replaces it (Topic). With `ring` (the subscription's keys, base64url): the
 * encrypted "a call is ringing", dropped by the push service if it can't be
 * delivered while the call still rings.
 */
export async function sendPush(env: Env, endpoint: string, origin: string | null, ring?: { p256dh: string; auth: string }): Promise<number> {
  const jwt = await vapidJwt(env, new URL(endpoint).origin, origin);
  try {
    let body: Uint8Array<ArrayBuffer> | null = null;
    if (ring) {
      const p256dh = fromB64url(ring.p256dh);
      const auth = fromB64url(ring.auth);
      if (!p256dh || !auth) return 0;
      body = await encryptPush(utf8(RING_PAYLOAD), { p256dh, auth });
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        TTL: String(body ? CALL_RING_MS / 1000 : 24 * 3600),
        Urgency: 'high',
        Topic: body ? 'cha7-call' : 'cha7-new',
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
