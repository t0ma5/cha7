// Calls to the registry: join (invite or bootstrap) and admin invite creation.

import {
  adminSigningBytes,
  joinSigningBytes,
  randomBytes,
  toB64url,
  utf8,
  type InviteRequest,
  type InviteResponse,
  type JoinRequest,
  type JoinResponse,
} from '@cha7/shared';
import { pubFromSeed, signWith, type Identity } from './identity.ts';

async function post<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('No connection. Check your internet and try again.');
  }
  if (res.ok) return (await res.json()) as T;
  if (res.status === 403) throw new Error('This invite is invalid, expired or already used. Ask for a new one.');
  if (res.status === 401) throw new Error("Your device clock looks wrong. Fix the time and try again.");
  if (res.status === 429) throw new Error('Too many open invites. Wait until some are used or expire.');
  throw new Error(`Server error (${res.status}). Try again.`);
}

export function join(kind: 'invite' | 'bootstrap', secret: string, seed: Uint8Array): Promise<JoinResponse> {
  const pub = pubFromSeed(seed);
  const ts = Date.now();
  const req: JoinRequest = { kind, secret, pub, ts, sig: signWith(seed, joinSigningBytes(kind, secret, pub, ts)) };
  return post<JoinResponse>(kind === 'bootstrap' ? '/api/bootstrap' : '/api/join', req);
}

/** Creates a single-use invite. The token never leaves this device until the invitee uses it. */
export async function createInvite(me: Identity): Promise<{ link: string; exp: number }> {
  const token = toB64url(randomBytes(16));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  const req: InviteRequest = {
    admin: me.pub,
    hash,
    ts,
    nonce,
    sig: me.sign(adminSigningBytes('invite', [hash], ts, nonce)),
  };
  const res = await post<InviteResponse>('/api/invite', req);
  return { link: `${location.origin}/#invite=${token}`, exp: res.exp };
}
