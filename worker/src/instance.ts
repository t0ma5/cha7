// GET /api/instance?n=<nonce>: who this server is, for another server's
// admin who is adding it (federation): its public key, the protocol version
// it speaks, and a signature over the caller's random value that proves
// whoever answers at this address holds that key, now.
//
// Answered by the Worker itself: the key comes from the secret CERT_KEY (kept
// in memory once derived), so no Durable Object wakes and no row is read or
// written. Cost: one Worker request, as any /api path costs.
//
// Never in it: a name, the admin, members, counts, activity, or which other
// servers this one trusts.

import { INSTANCE_NONCE_RE, PROTOCOL_VERSION, WAIT_AUTH_S, signInstance } from '@cha7/shared';
import { json, serverKey, text } from './util.ts';

export const INSTANCE_PATH = '/api/instance';

export async function instance(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return text(405, '', WAIT_AUTH_S);
  const url = new URL(request.url);
  const n = url.searchParams.get('n') ?? '';
  if (!INSTANCE_NONCE_RE.test(n)) return text(400, '', WAIT_AUTH_S);
  let key;
  try {
    key = await serverKey(env);
  } catch {
    return text(503);
  }
  const res = json(200, await signInstance(key, url.origin, PROTOCOL_VERSION, n));
  // Each answer is for one caller's value: never kept by anything in between.
  res.headers.set('Cache-Control', 'no-store');
  return res;
}
