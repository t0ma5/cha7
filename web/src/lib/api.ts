// Calls to the registry: join (invite or bootstrap), invites, admin actions.

import {
  H_FROM,
  H_SIG,
  H_TS,
  MAX_PK_DATA_BYTES,
  PK_ID_RE,
  PK_WRAP_HEADER,
  PK_WRAP_RE,
  pkDataSigningBytes,
  pkFor,
  type PkDataResponse,
  type PkListResponse,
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
  cleanHost,
  type FedOp,
  type FedResponse,
} from '@cha7/shared';
import { pubFromSeed, signWith, type Identity } from './identity.ts';
import { kvUpdate } from './db.ts';
import { HeldError, clockNow, heldFetch, signedFetch } from './clock.ts';
import { ServerKeyError, serverKey } from './serverkey.ts';

/** Invites I created that weren't answered yet: proof -> expiry. Kept on this device only. */
export type MyInvites = Record<string, number>;
export const MY_INVITES_KEY = 'myInvites';

/**
 * `body(ts, srv)`: the request for that time, signed for the server with the
 * public key `srv` (lib/serverkey.ts). Every one of these carries a signed
 * timestamp; it is the app's clock, and a refusal for a wrong clock is signed
 * again with the server's time (lib/clock.ts).
 */
async function post<T>(path: string, body: (ts: number, srv: string) => unknown, expectJson = true, refused = 'This invite is invalid, expired or already used. Ask for a new one.'): Promise<T> {
  let res: Response;
  try {
    const srv = await serverKey();
    res = await signedFetch((ts) => ({
      url: path,
      init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body(ts, srv)) },
    }));
  } catch (e) {
    if (e instanceof ServerKeyError) throw new Error(e.message);
    // Not sent: the server asked this device to wait (the message says until when).
    if (e instanceof HeldError) throw e;
    throw new Error('No connection. Check your internet and try again.');
  }
  if (res.ok) return (expectJson ? await res.json() : undefined) as T;
  if (res.status === 409) throw new Error((await res.text()) || 'Not allowed.');
  if (res.status === 403) throw new Error(refused);
  if (res.status === 401) throw new Error("The server refused this device's signature. Check its date and time and try again.");
  if (res.status === 429) throw new Error((await res.text()) || 'Too many open invites. Wait until some are used or expire.');
  throw new Error(`Server error (${res.status}). Try again.`);
}

export async function join(kind: 'invite' | 'bootstrap', secretIn: string, seed: Uint8Array): Promise<JoinResponse> {
  // Invites: the server gets a value derived from the token, never the token.
  const secret = kind === 'invite' ? await inviteRedeem(secretIn) : secretIn;
  const pub = pubFromSeed(seed);
  const req = (ts: number, srv: string): JoinRequest => ({ kind, secret, pub, ts, sig: signWith(seed, joinSigningBytes(srv, kind, secret, pub, ts)) });
  if (kind === 'bootstrap')
    return post<JoinResponse>('/api/bootstrap', req, true, "That isn't this server's admin secret (ADMIN_BOOTSTRAP), or the admin account exists already.");
  return post<JoinResponse>('/api/join', req);
}

/**
 * Creates a single-use invite (any member). The token never leaves this device
 * until the invitee uses it. The link also carries my contact, so the new
 * member's app adds me and says hello: one link instead of two.
 */
export async function createInvite(me: Identity): Promise<{ link: string; exp: number }> {
  const token = toB64url(randomBytes(16));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(await inviteRedeem(token)))));
  const req = (ts: number, srv: string): InviteRequest => {
    const nonce = toB64url(randomBytes(16));
    return { by: me.pub, hash, ts, nonce, sig: me.sign(adminSigningBytes(srv, 'invite', [hash], ts, nonce)) };
  };
  const res = await post<InviteResponse>('/api/invite', req);
  // Remember the proof so the invitee's hello is recognised and accepted.
  const proof = await inviteProof(token);
  const now = clockNow(); // `exp` is the server's time
  await kvUpdate<MyInvites>(MY_INVITES_KEY, (m) => {
    const keep: MyInvites = {};
    for (const [k, exp] of Object.entries(m ?? {})) if (exp > now) keep[k] = exp;
    keep[proof] = res.exp + 30 * 24 * 3600_000; // the hello may arrive late (offline inviter)
    return keep;
  });
  return { link: `${location.origin}/#${inviteFragment(token, me.pub, me.name)}`, exp: res.exp };
}

/** The signed part of an action, for the time `ts` (a new nonce each time: the registry takes each one once). */
function signed(me: Identity, srv: string, action: SignedAction, fields: string[], ts: number) {
  const nonce = toB64url(randomBytes(16));
  return { by: me.pub, ts, nonce, sig: me.sign(adminSigningBytes(srv, action, fields, ts, nonce)) };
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
/** The server's last word on its relay allowance (it comes with the credentials). */
let turnRelayFull = false;

/**
 * The server's free relay allowance for the month is used up: no video over
 * a relayed path (lib/call.svelte.ts). As of the last credentials fetched.
 */
export const relayAllowanceGone = (): boolean => turnRelayFull;

/**
 * Short-lived TURN credentials (Cloudflare Realtime) for a P2P chat. Empty
 * when the server has no TURN set up or can't be reached: the chat then
 * tries STUN only.
 */
export function turnServers(me: Identity, fresh = false): Promise<RTCIceServer[]> {
  const hit = turnCache?.pub === me.pub && turnCache.until > clockNow() ? turnCache : null;
  // `fresh` (relay only): an empty answer is asked again; credentials are still reused.
  if (hit && (hit.servers.length || !fresh)) return Promise.resolve(hit.servers);
  if (turnAsking?.pub === me.pub) return turnAsking.p;
  const p = (async () => {
    let servers: RTCIceServer[] = [];
    let until = clockNow() + TURN_EMPTY_FOR_MS; // the app's clock: `exp` below is the server's time
    try {
      const r = await post<{ iceServers: RTCIceServer[]; exp: number; relayFull?: boolean }>('/api/turn', (ts, srv) => signed(me, srv, 'turn', [], ts));
      turnRelayFull = r.relayFull === true;
      if (Array.isArray(r.iceServers) && r.iceServers.length && r.exp - TURN_REUSE_LEFT_MS > clockNow()) {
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
  return (await post<MembersResponse>('/api/members', (ts, srv) => signed(me, srv, 'members', [], ts))).members;
}

/** Admin: the server settings (and their defaults); with `set`, changes them first. */
/** `relay`: whether the server has a TURN key (the relay of calls and P2P chats). */
export async function serverConfig(me: Identity, set?: Partial<ServerConfig>): Promise<{ config: ServerConfig; defaults: ServerConfig; relay: boolean }> {
  const json = set ? JSON.stringify(set) : '';
  return post<{ config: ServerConfig; defaults: ServerConfig; relay: boolean }>('/api/config', (ts, srv) => ({ ...signed(me, srv, 'config', [json], ts), set: json }));
}

/**
 * Admin: how much of Cloudflare's Free plan is used today (whole account).
 * The server reuses an answer for 5 minutes; `fresh` (the Refresh button) for 30 seconds.
 */
export async function usageToday(me: Identity, fresh = false): Promise<UsageResponse> {
  const f = fresh ? '1' : '';
  return post<UsageResponse>('/api/usage', (ts, srv) => ({ ...signed(me, srv, 'usage', [f], ts), fresh: f }));
}

/**
 * Admin: the Federation card (shared/src/fed.ts). `op`: list (the trusted
 * servers, each one's /version.json read now), probe (who answers at `host`:
 * its key, nothing stored), add (`host` with the `key` I compared), pause,
 * resume, remove, check (ask that server whether it takes us).
 */
export async function fedAdmin(me: Identity, op: FedOp, host = '', key = ''): Promise<FedResponse> {
  const h = op === 'list' ? '' : cleanHost(host) || host.trim().slice(0, 300);
  return post<FedResponse>('/api/fed', (ts, srv) => ({ ...signed(me, srv, 'fed', [op, h, key], ts), op, host: h, key }));
}

/** Admin: open invites (not used, not expired), newest first. */
export async function listInvites(me: Identity): Promise<InvitesResponse['invites']> {
  return (await post<InvitesResponse>('/api/invites', (ts, srv) => signed(me, srv, 'invites', [], ts))).invites;
}

/** Admin: deletes an open invite; its link stops working. */
export async function deleteInvite(me: Identity, id: string): Promise<void> {
  await post<void>('/api/uninvite', (ts, srv) => ({ ...signed(me, srv, 'uninvite', [id], ts), id }), false);
}

/** Admin: removes a member. Their inbox is wiped and their messages stop. */
export async function removeMember(me: Identity, target: string): Promise<void> {
  await post<void>('/api/remove', (ts, srv) => ({ ...signed(me, srv, 'remove', [target], ts), target }), false);
}

// ---------- Passkey backup (shared/src/passkey.ts; the flows are in passkey.ts) ----------

/** A registry answer that isn't "ok", with its HTTP status (passkey.ts decides what it means). */
export class PkApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const PK_OFFLINE = 'No connection. Check your internet and try again.';

/** The line for a refused passkey call. The server's own words where it gives some. */
async function pkRefused(res: Response): Promise<PkApiError> {
  const said = [409, 410, 412, 429, 503].includes(res.status) ? await res.text().catch(() => '') : '';
  const line =
    said ||
    (res.status === 401
      ? "The server refused this device's signature. Check its date and time and try again."
      : res.status === 403
        ? 'This account is no longer a member here.'
        : res.status === 413
          ? 'Too many contacts and groups for a passkey backup. Use a backup file.'
          : res.status === 429
            ? 'Too many tries. Wait a minute.'
            : `Server error (${res.status}). Try again.`);
  return new PkApiError(res.status, line);
}

async function pkPost(make: (ts: number, srv: string) => { url: string; init: RequestInit }): Promise<Response> {
  let res: Response;
  try {
    const srv = await serverKey();
    res = await signedFetch((ts) => make(ts, srv));
  } catch (e) {
    if (e instanceof ServerKeyError) throw new PkApiError(0, e.message);
    if (e instanceof HeldError) throw new PkApiError(429, e.message);
    throw new PkApiError(0, PK_OFFLINE);
  }
  if (!res.ok) throw await pkRefused(res);
  return res;
}
const pkJson = (path: string, body: (ts: number, srv: string) => unknown) =>
  pkPost((ts, srv) => ({ url: path, init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body(ts, srv)) } }));

/**
 * Replaces my account's sealed data blob. `first`: my first passkey is being
 * saved. `ids`: the passkeys (wrap ids) it was sealed for; the server refuses
 * (412) if I have one saved that is not among them. Returns how many
 * passkeys the server holds for me.
 */
export async function pkData(me: Identity, data: Uint8Array<ArrayBuffer>, first: boolean, ids: string[]): Promise<number> {
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
  const f = first ? '1' : '';
  const named = pkFor(ids);
  const res = await pkPost((ts, srv) => ({
    url: `/api/pkdata?for=${named}${first ? '&first=1' : ''}`,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', [H_FROM]: me.pub, [H_TS]: String(ts), [H_SIG]: me.sign(pkDataSigningBytes(srv, me.pub, f, ts, hash, named)) },
      body: data,
    },
  }));
  const ans = (await res.json().catch(() => null)) as Partial<PkDataResponse> | null;
  return typeof ans?.keys === 'number' ? ans.keys : 0;
}

/** Saves a passkey's wrap and its sealed label. */
export async function pkPut(me: Identity, id: string, wrap: string, meta: string): Promise<void> {
  await pkJson('/api/pkput', (ts, srv) => ({ ...signed(me, srv, 'pkput', [id, wrap, meta], ts), id, wrap, meta }));
}

/** Removes one of my wraps (with the last one, the data blob too). */
export async function pkDel(me: Identity, id: string): Promise<void> {
  await pkJson('/api/pkdel', (ts, srv) => ({ ...signed(me, srv, 'pkdel', [id], ts), id }));
}

/** My saved passkeys (sealed labels) and when the data blob was last replaced. */
export async function pkList(me: Identity): Promise<PkListResponse> {
  const res = await pkJson('/api/pklist', (ts, srv) => signed(me, srv, 'pklist', [], ts));
  const ans = (await res.json().catch(() => null)) as Partial<PkListResponse> | null;
  const keys = Array.isArray(ans?.keys) ? ans.keys.filter((k) => typeof k?.id === 'string' && PK_ID_RE.test(k.id) && typeof k.meta === 'string' && typeof k.at === 'number') : [];
  return { keys, dataAt: typeof ans?.dataAt === 'number' ? ans.dataAt : null };
}

/**
 * Fetches a wrap and its account's data blob by the wrap's id. No signature:
 * a device that restores has no account yet. null: nothing is stored under
 * this id.
 */
export async function pkGet(id: string): Promise<{ wrap: string; data: Uint8Array } | null> {
  let res: Response;
  try {
    // (A person asked for it: one try a minute also while the server said to wait.)
    res = await heldFetch(`/api/pkget?id=${id}`, { cache: 'no-store' }, true);
  } catch (e) {
    if (e instanceof HeldError) throw new PkApiError(429, e.message);
    throw new PkApiError(0, PK_OFFLINE);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw await pkRefused(res);
  const wrap = res.headers.get(PK_WRAP_HEADER) ?? '';
  let data: Uint8Array;
  try {
    data = new Uint8Array(await res.arrayBuffer());
  } catch {
    throw new PkApiError(0, PK_OFFLINE);
  }
  if (!PK_WRAP_RE.test(wrap) || data.length > MAX_PK_DATA_BYTES) throw new PkApiError(502, 'The server answered with something unexpected. Try again.');
  return { wrap, data };
}

/** Deletes my own account on the server (inbox wiped, membership ended). */
export async function deleteAccount(me: Identity): Promise<void> {
  await post<void>('/api/delete', (ts, srv) => signed(me, srv, 'delete', [me.pub], ts), false);
}
