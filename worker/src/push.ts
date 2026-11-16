// Web Push without a payload: the push service (Google/Mozilla/Apple/
// Microsoft) only learns "this device has something new". No sender, no
// text, so nothing needs the RFC 8291 payload encryption. The service
// worker shows a generic "New message".

import { PUSH_HOSTS, toB64url, utf8 } from '@cha7/shared';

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

/** VAPID JWT (RFC 8292), ES256, valid 12 h, for one push service origin. */
export async function vapidJwt(env: Env, audience: string): Promise<string> {
  const enc = (o: unknown) => toB64url(utf8(JSON.stringify(o)));
  const head = enc({ typ: 'JWT', alg: 'ES256' });
  const body = enc({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://cha7.pages.dev' });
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

/** Sends an empty push. Returns the HTTP status (404/410 = subscription gone). */
export async function sendPush(env: Env, endpoint: string): Promise<number> {
  const jwt = await vapidJwt(env, new URL(endpoint).origin);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        TTL: String(24 * 3600),
        Urgency: 'high',
        Topic: 'cha7-new',
        Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC}`,
        'Content-Length': '0',
      },
      body: '',
    });
    await res.arrayBuffer().catch(() => {});
    return res.status;
  } catch {
    return 0;
  }
}
