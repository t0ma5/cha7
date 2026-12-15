// Federation, step 1 (shared/src/fed.ts): 1:1 text between two servers.
//
// Three things happen in the Worker, before any inbox:
//
//  1. OUT. A member's app asks its own server for something that lives on
//     another server (header Cha7-Home: <host>): the key lookup or the send
//     of a text message. The Worker checks the member (certificate, still a
//     member, and the host is on the admin's list), signs
//     the request with the server's key and passes it on. No queue, no
//     retries: the app's outbox tries again. The other server sees this
//     server's address, never the member's.
//
//  2. IN. Another server passes on such a request (header Cha7-Server: its
//     key). The Worker takes it only from a server on the admin's list, by
//     the key pinned there: the signature, the time, the protocol version,
//     and the member's certificate (signed by that server's key) are checked
//     here. Then the inbox gets it by RPC, which nothing outside can call.
//
//  3. GET /api/peer, signed the same way: "do you take my requests?", asked
//     by an admin's "Check now" and when a server is added. Answered only to
//     a server about itself; nobody learns who else is on the list.
//
// The admin's list and "is this one of my members?" are kept in this Worker's
// memory for five minutes (FED_KEEP_MS, shared/src/fed.ts), so a message
// between servers wakes no registry: it costs what a message inside one
// server costs. The per-minute limits are counted here too. All of it is per
// Worker instance, in memory: nothing is stored, nothing runs on a timer.

import {
  AUTH_SKEW_MS, FED_KEY_HEADER, FED_OUT_PER_MINUTE_PER_MEMBER, FED_REQUESTS_PER_MINUTE, FedKept, FedMembers, fedCount, FED_REASON_HEADER, FED_SIG_HEADER, FED_TIMEOUT_MS, FED_TS_HEADER, FED_V_HEADER, HOME_HEADER, H_FROM, H_SIG, H_TS,
  MAX_BATCH, MAX_BATCH_BODY_BYTES, MEMBER_HEADER, PROTOCOL_VERSION, PUBKEY_RE, PUSH_HEADER, RETRY_HEADER, SIG_RE, WAIT_HEADER,
  cleanHost, fedBlocked, fedOrigin, fedSigningBytes, parseEnvelope, parseInboxPath, prefilterInbox, readVersion, refuse, rkeyGetSigningBytes, splitPath, toB64url, utf8,
  verifyCert, verifyInstance, signServer, verifyServer, randomBytes,
  type FedPeer, type FedReason, type ServerKey,
} from '@cha7/shared';
import { SAFE_HEADERS, readBodyCapped, serverKey, stale, verifyEd25519 } from './util.ts';

export const PEER_PATH = '/api/peer';

const isDev = (env: Env): boolean => String(env.DEV_MODE) === '1';

/** A refusal with its reason, for the app (or for the other server). */
export function fedRefuse(reason: FedReason, waitS?: number): Response {
  const status = reason === 'down' ? 502 : reason === 'busy' ? 429 : reason === 'paused' || reason === 'behind' || reason === 'ahead' ? 503 : 403;
  const wait = waitS ?? (status === 503 ? 900 : status === 429 ? 60 : 0);
  return new Response('', { status, headers: { ...SAFE_HEADERS, [FED_REASON_HEADER]: reason, ...(wait ? { [WAIT_HEADER]: String(wait) } : {}) } });
}

async function sha256b64(body: string): Promise<string> {
  return toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(body))));
}

/** The headers that make a request this server's own: its key, the time, its version, its signature. */
export async function fedHeaders(key: ServerKey, to: string, method: string, path: string, body: string, from: string, cert: string, now = Date.now()): Promise<Record<string, string>> {
  const sig = await signServer(key, fedSigningBytes({ key: key.pub, to, method, path, ts: now, body: await sha256b64(body), from, cert }));
  return { [FED_KEY_HEADER]: key.pub, [FED_TS_HEADER]: String(now), [FED_V_HEADER]: String(PROTOCOL_VERSION), [FED_SIG_HEADER]: sig };
}

/** One call to another server: https (http only to a loopback host in local development), no redirects, a short wait. */
export async function fedFetch(env: Env, host: string, path: string, init: RequestInit): Promise<Response | null> {
  const origin = fedOrigin(host, isDev(env));
  if (!origin) return null;
  try {
    return await fetch(origin + path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(FED_TIMEOUT_MS) });
  } catch {
    return null;
  }
}

/** A small JSON answer from another server (at most `max` characters), or null. */
async function smallJson(res: Response | null, max = 1024): Promise<unknown> {
  if (!res || res.status !== 200) return null;
  try {
    const body = await res.text();
    return body.length <= max ? JSON.parse(body) : null;
  } catch {
    return null;
  }
}

/**
 * Asks a server who it is (GET /api/instance with a fresh random value) and
 * checks its signature. { key, v }, or null if it gave no valid answer.
 */
export async function fedProbe(env: Env, host: string): Promise<{ key: string; v: number } | null> {
  const origin = fedOrigin(host, isDev(env));
  if (!origin) return null;
  const n = toB64url(randomBytes(16));
  const a = await smallJson(await fedFetch(env, host, `/api/instance?n=${n}`, { method: 'GET' }));
  if (!(await verifyInstance(origin, n, a))) return null;
  const o = a as { key: string; v: number };
  return { key: o.key, v: o.v };
}

/** A server's static /version.json: is it up, and which version (free for that server). */
export async function fedVersionFile(env: Env, host: string): Promise<{ online: boolean; v: number | null; built: string | null }> {
  const body = await smallJson(await fedFetch(env, host, '/version.json', { method: 'GET' }));
  const r = readVersion(body);
  return { online: body !== null && r.build !== null, v: r.v, built: r.built };
}

/**
 * "Do you take my requests?" (GET /api/peer, signed). 'ok', or why not:
 * 'refused' (not on its list, or paused there), 'behind' / 'ahead' (protocol
 * versions differ), 'down'.
 */
export async function fedAsk(env: Env, host: string): Promise<'ok' | FedReason> {
  const key = await serverKey(env);
  const res = await fedFetch(env, host, PEER_PATH, { method: 'GET', headers: await fedHeaders(key, host, 'GET', PEER_PATH, '', '', '') });
  if (!res) return 'down';
  await res.arrayBuffer().catch(() => {});
  if (res.status === 204) return 'ok';
  const why = res.headers.get(FED_REASON_HEADER);
  if (why === 'behind' || why === 'ahead') return why;
  return res.status === 403 ? 'refused' : 'down';
}

// ---------- what this Worker remembers ----------

/** The registry's answer (RPC `fedState`): the admin's whole list, and whether the key asked about is a member. */
interface FedState {
  peers: FedPeer[];
  member: boolean | null;
}
const registryOf = (env: Env) => env.REGISTRY.get(env.REGISTRY.idFromName('registry'));
/** The bindings of the request at hand, for a load that starts now. */
let envNow: Env | null = null;
/** The admin's list (at most 10 servers): the whole list, so a server that is not on it needs no second question. */
const list = new FedKept<FedPeer[]>(async () => ((await registryOf(envNow!).fedState(null)) as FedState).peers);
const members = new FedMembers();
/** Requests per minute: each friend server's (`in:<key>`) and each member's passed on (`out:<key>`). */
const rates = new Map<string, { win: number; n: number }>();

/**
 * The server on the admin's list that `match` finds, from the remembered
 * list. Not found: the list is read again if the copy is older than a minute
 * (a server added a moment ago), never more often.
 */
async function trusted(env: Env, match: (p: FedPeer) => boolean, now: number): Promise<FedPeer | null> {
  envNow = env;
  const found = (await list.get(now)).find(match);
  if (found) return found;
  return (await list.get(now, true)).find(match) ?? null;
}

/** Is `from` a member here? Remembered; asked of the registry when not known (the answer brings the list too). */
async function isMember(env: Env, from: string, now: number): Promise<boolean> {
  const known = members.get(from, now);
  if (known !== undefined) return known;
  const mark = list.mark();
  const s = (await registryOf(env).fedState(from)) as FedState;
  members.set(from, s.member === true, now);
  list.put(s.peers, now, mark);
  return s.member === true;
}

/**
 * The admin changed the list, or a member was removed, through this Worker
 * instance: what it remembers is dropped, so the change applies here at
 * once. Other instances follow within FED_KEEP_MS. Only after an answer that
 * says the action was taken: a request nobody signed makes nothing forget.
 */
export function fedForget(pathname: string, status: number): void {
  if (status < 200 || status >= 300) return;
  if (pathname === '/api/fed') list.forget();
  else if (pathname === '/api/remove' || pathname === '/api/delete') members.forget();
}

// ---------- IN ----------

/**
 * The checks every request from another server goes through. Returns the
 * server (from the admin's list) or the refusal.
 */
async function fedCheck(request: Request, env: Env, body: string, from: string, cert: string): Promise<{ peer: FedPeer } | Response> {
  const url = new URL(request.url);
  const key = request.headers.get(FED_KEY_HEADER) ?? '';
  const tsRaw = request.headers.get(FED_TS_HEADER) ?? '';
  const sig = request.headers.get(FED_SIG_HEADER) ?? '';
  const v = Number(request.headers.get(FED_V_HEADER) ?? '');
  if (!PUBKEY_RE.test(key) || !/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig) || !Number.isInteger(v) || v <= 0) return refuse(400);
  const now = Date.now();
  const ts = Number(tsRaw);
  if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
  // Signed for this very address, by the key it names (cheap, and before the registry is asked).
  const signed = fedSigningBytes({ key, to: url.host, method: request.method, path: url.pathname, ts, body: await sha256b64(body), from, cert });
  if (!(await verifyServer(key, sig, signed))) return refuse(401);
  // On the admin's list, by that key (remembered: no registry request for a message).
  const peer = await trusted(env, (p) => p.key === key, now);
  // Unknown, paused, or pinned with another key: all the same to the asker.
  if (!peer || fedBlocked(peer) === 'paused' || fedBlocked(peer) === 'key') return fedRefuse('refused');
  if (!fedCount(rates, `in:${key}`, FED_REQUESTS_PER_MINUTE, now)) return fedRefuse('busy');
  // Told in the asker's words: 'ahead' = the asking server is the older one.
  if (v !== PROTOCOL_VERSION) return fedRefuse(v < PROTOCOL_VERSION ? 'ahead' : 'behind');
  return { peer };
}

/** GET /api/peer: 204 to a server on the list, by its key. */
export async function fedPeer(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return refuse(405);
  const ok = await fedCheck(request, env, '', '', '');
  return ok instanceof Response ? ok : new Response(null, { status: 204, headers: SAFE_HEADERS });
}

/** A request another server passes on for one of its members (the header Cha7-Server is there). */
export async function fedInbound(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const seg = splitPath(pathname, '/inbox/');
  const route = seg ? parseInboxPath(seg) : null;
  // Between servers: the key lookup and the send of a 1:1 text message. Nothing else yet.
  if (!route) return new Response('Not found', { status: 404 });
  if (route.action !== 'send' && route.action !== 'key') return fedRefuse('unsupported');
  const refused = prefilterInbox(route, request);
  if (refused !== null) return refuse(refused);
  const from = request.headers.get(H_FROM) ?? '';
  const cert = request.headers.get(MEMBER_HEADER) ?? '';
  if (!PUBKEY_RE.test(from)) return refuse(400);
  const body = route.action === 'send' ? await readBodyCapped(request, MAX_BATCH_BODY_BYTES) : '';
  if (body === null) return refuse(413);
  const ok = await fedCheck(request, env, body, from, cert);
  if (ok instanceof Response) return ok;
  const { peer } = ok;
  // The member's certificate is its own server's signature: checked with that server's pinned key.
  if (!(await verifyCert(peer.key, from, cert, Date.now()))) return refuse(403);
  const inbox = env.INBOX.get(env.INBOX.idFromName(route.inbox));
  const who = { key: peer.key, host: peer.host };
  if (route.action === 'key') {
    // The member signed the lookup themselves, as for a lookup on their own server.
    const ts = Number(request.headers.get(H_TS));
    if (!(await verifyEd25519(from, request.headers.get(H_SIG) ?? '', rkeyGetSigningBytes(route.inbox, from, ts)))) return refuse(401);
    return (await inbox.fedKey(route.inbox, from, who)) as unknown as Response;
  }
  // Every envelope must be from that member (the inbox checks their signatures).
  if (!sameSender(body, from)) return refuse(400);
  return (await inbox.fedSend(route.inbox, body, request.headers.get(PUSH_HEADER) === '1', request.headers.get(RETRY_HEADER) === '1', who)) as unknown as Response;
}

/** Is the body one envelope, or up to MAX_BATCH, all from `from`? */
function sameSender(body: string, from: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    const raw = Array.isArray(parsed) ? parsed : [parsed];
    if (raw.length === 0 || raw.length > MAX_BATCH) return false;
    return raw.every((x) => parseEnvelope(x)?.from === from);
  } catch {
    return false;
  }
}

// ---------- OUT ----------

/** A member's request for another server (the header Cha7-Home is there). */
export async function fedOutbound(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const seg = splitPath(pathname, '/inbox/');
  const route = seg ? parseInboxPath(seg) : null;
  if (!route) return new Response('Not found', { status: 404 });
  const host = cleanHost(request.headers.get(HOME_HEADER));
  if (!host || !fedOrigin(host, isDev(env))) return fedRefuse('untrusted');
  // Only text between servers for now: the key lookup and the send. A file, a call's relay, a lock: not there.
  if (route.action !== 'send' && route.action !== 'key') return fedRefuse('unsupported');
  const refused = prefilterInbox(route, request);
  if (refused !== null) return refuse(refused);
  const cert = request.headers.get(MEMBER_HEADER) ?? '';
  let from = '';
  let body = '';
  if (route.action === 'key') {
    from = request.headers.get(H_FROM) ?? '';
    const ts = Number(request.headers.get(H_TS));
    if (!PUBKEY_RE.test(from) || !(await verifyEd25519(from, request.headers.get(H_SIG) ?? '', rkeyGetSigningBytes(route.inbox, from, ts)))) return refuse(401);
  } else {
    const read = await readBodyCapped(request, MAX_BATCH_BODY_BYTES);
    if (read === null) return refuse(413);
    body = read;
    try {
      const parsed: unknown = JSON.parse(body);
      const first = parseEnvelope(Array.isArray(parsed) ? parsed[0] : parsed);
      from = first?.from ?? '';
    } catch {
      return refuse(400);
    }
    if (!from || !sameSender(body, from)) return refuse(400);
  }
  // This server's own member, by the certificate (no Durable Object needed for that)...
  const key = await serverKey(env);
  if (!(await verifyCert(key.pub, from, cert, Date.now()))) return refuse(403);
  // ...who is still a member, and writes to a server on the admin's list (both remembered: the
  // registry is asked once per member and five minutes, not per message).
  const now = Date.now();
  if (!(await isMember(env, from, now))) return refuse(403);
  const why = fedBlocked(await trusted(env, (p) => p.host === host, now));
  if (why) return fedRefuse(why);
  if (!fedCount(rates, `out:${from}`, FED_OUT_PER_MINUTE_PER_MEMBER, now)) return fedRefuse('busy');

  const path = `/inbox/${route.inbox}/${route.action}`;
  const method = route.action === 'key' ? 'GET' : 'POST';
  const headers: Record<string, string> = {
    ...(await fedHeaders(key, host, method, path, body, from, cert)),
    [H_FROM]: from,
    [MEMBER_HEADER]: cert,
  };
  if (route.action === 'key') {
    headers[H_TS] = request.headers.get(H_TS) ?? '';
    headers[H_SIG] = request.headers.get(H_SIG) ?? '';
  } else {
    headers['Content-Type'] = 'application/json';
    // A message wakes the other side's devices as usual. Nothing rings across servers (no calls yet).
    headers[PUSH_HEADER] = request.headers.get(PUSH_HEADER) === '0' || request.headers.get(PUSH_HEADER) === null ? '0' : '1';
    if (request.headers.get(RETRY_HEADER) === '1') headers[RETRY_HEADER] = '1';
  }
  const res = await fedFetch(env, host, path, { method, headers, ...(method === 'POST' ? { body } : {}) });
  // No answer, or a redirect (never followed: the request is signed for that address only).
  if (!res || (res.status >= 300 && res.status < 400)) return fedRefuse('down');
  // The other server's word on this server (not on its list, paused there, another version).
  const said = res.headers.get(FED_REASON_HEADER);
  if (said) {
    await res.arrayBuffer().catch(() => {});
    return fedRefuse(said === 'behind' || said === 'ahead' || said === 'busy' || said === 'unsupported' ? said : 'refused');
  }
  // Its answer for the member, as it is: the status, a small body, and for how long to wait.
  const answer = (await res.text().catch(() => '')).slice(0, 64 * 1024);
  const wait = res.headers.get(WAIT_HEADER);
  return new Response(answer, {
    status: res.status >= 200 && res.status <= 599 ? res.status : 502,
    headers: {
      ...SAFE_HEADERS,
      ...(res.headers.get('Content-Type')?.startsWith('application/json') ? { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } : {}),
      ...(wait && /^\d{1,6}$/.test(wait) ? { [WAIT_HEADER]: wait } : {}),
    },
  });
}

/** Is this request one of the three above? (Called for every /api and /inbox request: header lookups only.) */
export function fedKind(request: Request, pathname: string): 'peer' | 'in' | 'out' | null {
  if (pathname === PEER_PATH) return 'peer';
  if (!pathname.startsWith('/inbox/')) return null;
  if (request.headers.has(FED_KEY_HEADER)) return 'in';
  if (request.headers.has(HOME_HEADER)) return 'out';
  return null;
}
