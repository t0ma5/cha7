// Calls to the registry: join (invite or bootstrap), invites, admin actions.

import {
  adminSigningBytes,
  inviteFragment,
  inviteProof,
  inviteRedeem,
  joinSigningBytes,
  randomBytes,
  toB64url,
  utf8,
  type InviteRequest,
  type InviteResponse,
  type JoinRequest,
  type JoinResponse,
  type InvitesResponse,
  type MembersResponse,
  type ServerConfig,
  type SignedAction,
  type UsageResponse,
} from '@cha7/shared';
import { pubFromSeed, signWith, type Identity } from './identity.ts';
import { kvUpdate } from './db.ts';

/** Invites I created that weren't answered yet: proof -> expiry. Kept on this device only. */
export type MyInvites = Record<string, number>;
export const MY_INVITES_KEY = 'myInvites';

async function post<T>(path: string, body: unknown, expectJson = true): Promise<T> {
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
  if (res.ok) return (expectJson ? await res.json() : undefined) as T;
  if (res.status === 409) throw new Error((await res.text()) || 'Not allowed.');
  if (res.status === 403) throw new Error('This invite is invalid, expired or already used. Ask for a new one.');
  if (res.status === 401) throw new Error("Your device clock looks wrong. Fix the time and try again.");
  if (res.status === 429) throw new Error((await res.text()) || 'Too many open invites. Wait until some are used or expire.');
  throw new Error(`Server error (${res.status}). Try again.`);
}

export async function join(kind: 'invite' | 'bootstrap', secretIn: string, seed: Uint8Array): Promise<JoinResponse> {
  // Invites: the server gets a value derived from the token, never the token.
  const secret = kind === 'invite' ? await inviteRedeem(secretIn) : secretIn;
  const pub = pubFromSeed(seed);
  const ts = Date.now();
  const req: JoinRequest = { kind, secret, pub, ts, sig: signWith(seed, joinSigningBytes(kind, secret, pub, ts)) };
  return post<JoinResponse>(kind === 'bootstrap' ? '/api/bootstrap' : '/api/join', req);
}

/**
 * Creates a single-use invite (any member). The token never leaves this device
 * until the invitee uses it. The link also carries my contact, so the new
 * member's app adds me and says hello: one link instead of two.
 */
export async function createInvite(me: Identity): Promise<{ link: string; exp: number }> {
  const token = toB64url(randomBytes(16));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(await inviteRedeem(token)))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  const req: InviteRequest = {
    by: me.pub,
    hash,
    ts,
    nonce,
    sig: me.sign(adminSigningBytes('invite', [hash], ts, nonce)),
  };
  const res = await post<InviteResponse>('/api/invite', req);
  // Remember the proof so the invitee's hello is recognised and accepted.
  const proof = await inviteProof(token);
  const now = Date.now();
  await kvUpdate<MyInvites>(MY_INVITES_KEY, (m) => {
    const keep: MyInvites = {};
    for (const [k, exp] of Object.entries(m ?? {})) if (exp > now) keep[k] = exp;
    keep[proof] = res.exp + 30 * 24 * 3600_000; // the hello may arrive late (offline inviter)
    return keep;
  });
  return { link: `${location.origin}/#${inviteFragment(token, me.pub, me.name)}`, exp: res.exp };
}

function signed(me: Identity, action: SignedAction, fields: string[]) {
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  return { by: me.pub, ts, nonce, sig: me.sign(adminSigningBytes(action, fields, ts, nonce)) };
}

/**
 * TURN relay servers for P2P chats, per account: reused while at least 2 hours
 * of the 4 are left (a relayed chat can't outlive its credentials). An empty
 * answer (TURN not set up, limit reached, server busy) is remembered for 15
 * minutes, so each Start doesn't ask again. One request at a time.
 */
let turnCache: { pub: string; servers: RTCIceServer[]; until: number } | null = null;
let turnAsking: { pub: string; p: Promise<RTCIceServer[]> } | null = null;
const TURN_REUSE_LEFT_MS = 2 * 3600_000;
const TURN_EMPTY_FOR_MS = 15 * 60_000;

/**
 * Short-lived TURN credentials (Cloudflare Realtime) for a P2P chat. Empty
 * when the server has no TURN set up or can't be reached: the chat then
 * tries STUN only.
 */
export function turnServers(me: Identity, fresh = false): Promise<RTCIceServer[]> {
  const hit = turnCache?.pub === me.pub && turnCache.until > Date.now() ? turnCache : null;
  // `fresh` (relay only): an empty answer is asked again; credentials are still reused.
  if (hit && (hit.servers.length || !fresh)) return Promise.resolve(hit.servers);
  if (turnAsking?.pub === me.pub) return turnAsking.p;
  const p = (async () => {
    let servers: RTCIceServer[] = [];
    let until = Date.now() + TURN_EMPTY_FOR_MS;
    try {
      const r = await post<{ iceServers: RTCIceServer[]; exp: number }>('/api/turn', signed(me, 'turn', []));
      if (Array.isArray(r.iceServers) && r.iceServers.length && r.exp - TURN_REUSE_LEFT_MS > Date.now()) {
        servers = r.iceServers;
        until = r.exp - TURN_REUSE_LEFT_MS;
      }
    } catch {
      // no connection, limit reached, TURN broken: STUN only for a while
    }
    turnCache = { pub: me.pub, servers, until };
    return servers;
  })().finally(() => {
    if (turnAsking?.p === p) turnAsking = null;
  });
  turnAsking = { pub: me.pub, p };
  return p;
}

/** Admin: every member key, oldest first. */
export async function listMembers(me: Identity): Promise<MembersResponse['members']> {
  return (await post<MembersResponse>('/api/members', signed(me, 'members', []))).members;
}

/** Admin: the server settings (and their defaults); with `set`, changes them first. */
export async function serverConfig(me: Identity, set?: Partial<ServerConfig>): Promise<{ config: ServerConfig; defaults: ServerConfig }> {
  const json = set ? JSON.stringify(set) : '';
  return post<{ config: ServerConfig; defaults: ServerConfig }>('/api/config', { ...signed(me, 'config', [json]), set: json });
}

/**
 * Admin: how much of Cloudflare's Free plan is used today (whole account).
 * The server reuses an answer for 5 minutes; `fresh` (the Refresh button) for 30 seconds.
 */
export async function usageToday(me: Identity, fresh = false): Promise<UsageResponse> {
  const f = fresh ? '1' : '';
  return post<UsageResponse>('/api/usage', { ...signed(me, 'usage', [f]), fresh: f });
}

/** Admin: open invites (not used, not expired), newest first. */
export async function listInvites(me: Identity): Promise<InvitesResponse['invites']> {
  return (await post<InvitesResponse>('/api/invites', signed(me, 'invites', []))).invites;
}

/** Admin: deletes an open invite; its link stops working. */
export async function deleteInvite(me: Identity, id: string): Promise<void> {
  await post<void>('/api/uninvite', { ...signed(me, 'uninvite', [id]), id }, false);
}

/** Admin: removes a member. Their inbox is wiped and their messages stop. */
export async function removeMember(me: Identity, target: string): Promise<void> {
  await post<void>('/api/remove', { ...signed(me, 'remove', [target]), target }, false);
}

/** Deletes my own account on the server (inbox wiped, membership ended). */
export async function deleteAccount(me: Identity): Promise<void> {
  await post<void>('/api/delete', signed(me, 'delete', [me.pub]), false);
}
