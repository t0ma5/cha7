// Federation, steps 1 and 2 (shared/src/fed.ts): a 1:1 chat between members
// of two servers. Text, files, profile photos, and the signaling of calls
// and P2P chats.
//
// Three things happen in the Worker, before any inbox:
//
//  1. OUT. A member's app asks its own server for something that lives on
//     another server (header Cha7-Home: <host>): the key lookup, the send of
//     messages, or the upload of one file chunk into the other person's
//     inbox. The Worker checks the member (certificate, still a member, and
//     the host is on the admin's list), signs the request with the server's
//     key and passes it on. No queue, no retries: the app's outbox tries
//     again. The other server sees this server's address, never the member's.
//
//  2. IN. Another server passes on such a request (header Cha7-Server: its
//     key). The Worker takes it only from a server on the admin's list, by
//     the key pinned there: the signature, the time, the protocol version,
//     and the member's certificate (signed by that server's key) are checked
//     here. Then the inbox gets it by RPC, which nothing outside can call.
//     The answer is signed with this server's key, so the asking server
//     knows it came from the server its admin compared.
//
//  3. GET /api/peer, signed the same way: "do you take my requests?", asked
//     by an admin's "Check now" and when a server is added. Answered only to
//     a server about itself; nobody learns who else is on the list.
//
// A file is stored once, in the recipient's inbox on the recipient's server,
// exactly as inside one server: the sender's server only passes each chunk
// on and keeps nothing. The recipient downloads from their own server.
//
// The admin's list and "is this one of my members?" are kept in this Worker's
// memory for five minutes (FED_KEEP_MS, shared/src/fed.ts), so a message
// between servers wakes no registry: it costs what a message inside one
// server costs. The per-minute limits are counted here too. All of it is per
// Worker instance, in memory: nothing is stored, nothing runs on a timer.

import {
  AUTH_SKEW_MS, BLOB_ID_RE, CHUNK_BYTES, FED_CHUNKS_PER_MINUTE, FED_CHUNK_TIMEOUT_MS, FED_KEY_HEADER, FED_OUT_CHUNKS_PER_MINUTE_PER_MEMBER, FED_OUT_PER_MINUTE_PER_MEMBER, FED_REASON_HEADER,
  FED_REQUESTS_PER_MINUTE, FED_SIG_HEADER, FED_TIMEOUT_MS, FED_TS_HEADER, FED_V_HEADER, FedKept, FedMembers, FedSuspects, HOME_HEADER, H_FROM, H_READERS, H_SIG, H_TS,
  MAX_BATCH, MAX_BATCH_BODY_BYTES, MAX_CHUNKS, MAX_CHUNK_BODY, MEMBER_HEADER, PROTOCOL_VERSION, PUBKEY_RE, PUSH_HEADER, PUSH_RING, RETRY_HEADER, SIG_RE, WAIT_HEADER,
  blobPutSigningBytes, cleanHost, fedAnswerBytes, fedBlocked, fedCount, fedOrigin, fedSigningBytes, parseEnvelope, parseInboxPath, prefilterInbox, randomBytes, readVersion, refuse,
  rkeyGetSigningBytes, signServer, splitPath, toB64url, utf8, verifyCert, verifyInstance, verifyServer,
  type FedPeer, type FedReason, type InboxRoute, type ServerKey,
} from '@cha7/shared';
import { SAFE_HEADERS, readBodyCapped, readBytesCapped, serverKey, stale, verifyEd25519 } from './util.ts';

export const PEER_PATH = '/api/peer';

const isDev = (env: Env): boolean => String(env.DEV_MODE) === '1';

/** A refusal with its reason, for the app (or for the other server). */
export function fedRefuse(reason: FedReason, waitS?: number): Response {
  const status = reason === 'down' ? 502 : reason === 'busy' ? 429 : reason === 'paused' || reason === 'behind' || reason === 'ahead' ? 503 : 403;
  const wait = waitS ?? (status === 503 ? 900 : status === 429 ? 60 : 0);
  return new Response('', { status, headers: { ...SAFE_HEADERS, [FED_REASON_HEADER]: reason, ...(wait ? { [WAIT_HEADER]: String(wait) } : {}) } });
}

/** SHA-256 of a body, base64url: of the text as UTF-8, or of the bytes. */
async function sha256b64(body: string | Uint8Array): Promise<string> {
  const bytes = typeof body === 'string' ? utf8(body) : body;
  return toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)));
}

/**
 * The headers that make a request this server's own: its key, the time, its
 * version, its signature. `hash`: the SHA-256 of the body (base64url).
 * `path`: with the query, if there is one.
 */
async function signedHeaders(key: ServerKey, to: string, method: string, path: string, hash: string, from: string, cert: string, now = Date.now()): Promise<Record<string, string>> {
  const sig = await signServer(key, fedSigningBytes({ key: key.pub, to, method, path, ts: now, body: hash, from, cert }));
  return { [FED_KEY_HEADER]: key.pub, [FED_TS_HEADER]: String(now), [FED_V_HEADER]: String(PROTOCOL_VERSION), [FED_SIG_HEADER]: sig };
}

/** The same, for a body that is text (or none). */
export async function fedHeaders(key: ServerKey, to: string, method: string, path: string, body: string, from: string, cert: string, now = Date.now()): Promise<Record<string, string>> {
  return signedHeaders(key, to, method, path, await sha256b64(body), from, cert, now);
}

/** One call to another server: https (http only to a loopback host in local development), no redirects, a short wait. */
export async function fedFetch(env: Env, host: string, path: string, init: RequestInit, timeoutMs = FED_TIMEOUT_MS): Promise<Response | null> {
  const origin = fedOrigin(host, isDev(env));
  if (!origin) return null;
  try {
    return await fetch(origin + path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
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
 * versions differ), 'down'. Asked by the registry right after it checked the
 * server's key (fedProbe), so the answer's signature is not looked at here.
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
/** Requests and file chunks per minute: each friend server's (`in:`, `inblob:`) and each member's passed on (`out:`, `outblob:`). */
const rates = new Map<string, { win: number; n: number }>();
/** Friend servers whose last answer could not be checked (see `fedCall`). */
const suspects = new FedSuspects();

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
 * This server's signature on its answer to another server (header
 * Cha7-Server-Sig): its key, the signature of the request, the status. Only
 * for a request whose own signature has the right shape (anything else is
 * junk and gets no signature made for it).
 */
async function signAnswer(request: Request, env: Env, res: Response): Promise<Response> {
  const asked = request.headers.get(FED_SIG_HEADER) ?? '';
  if (!SIG_RE.test(asked)) return res;
  let key: ServerKey;
  try {
    key = await serverKey(env);
  } catch {
    return res;
  }
  const out = new Response(res.body, res);
  out.headers.set(FED_SIG_HEADER, await signServer(key, fedAnswerBytes(key.pub, asked, res.status)));
  return out;
}

/**
 * The checks every request from another server goes through. Returns the
 * server (from the admin's list) or the refusal. `hash`: the SHA-256 of the
 * body. `rate`: which per-minute count this request belongs to.
 */
async function fedCheck(request: Request, env: Env, hash: string, from: string, cert: string, rate: { name: string; limit: number } = { name: 'in', limit: FED_REQUESTS_PER_MINUTE }): Promise<{ peer: FedPeer } | Response> {
  const url = new URL(request.url);
  const key = request.headers.get(FED_KEY_HEADER) ?? '';
  const tsRaw = request.headers.get(FED_TS_HEADER) ?? '';
  const sig = request.headers.get(FED_SIG_HEADER) ?? '';
  const v = Number(request.headers.get(FED_V_HEADER) ?? '');
  if (!PUBKEY_RE.test(key) || !/^\d{1,16}$/.test(tsRaw) || !SIG_RE.test(sig) || !Number.isInteger(v) || v <= 0) return refuse(400);
  const now = Date.now();
  const ts = Number(tsRaw);
  if (Math.abs(now - ts) > AUTH_SKEW_MS) return stale(now);
  // Signed for this very address (path and query), by the key it names: before anything is looked up.
  const signed = fedSigningBytes({ key, to: url.host, method: request.method, path: url.pathname + url.search, ts, body: hash, from, cert });
  if (!(await verifyServer(key, sig, signed))) return refuse(401);
  // On the admin's list, by that key (remembered: no registry request for a message).
  const peer = await trusted(env, (p) => p.key === key, now);
  // Unknown, paused, or pinned with another key: all the same to the asker.
  if (!peer || fedBlocked(peer) === 'paused' || fedBlocked(peer) === 'key') return fedRefuse('refused');
  if (!fedCount(rates, `${rate.name}:${key}`, rate.limit, now)) return fedRefuse('busy');
  // Told in the asker's words: 'ahead' = the asking server is the older one.
  if (v !== PROTOCOL_VERSION) return fedRefuse(v < PROTOCOL_VERSION ? 'ahead' : 'behind');
  return { peer };
}

/** GET /api/peer: 204 to a server on the list, by its key. */
export async function fedPeer(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return refuse(405);
  const ok = await fedCheck(request, env, await sha256b64(''), '', '');
  return signAnswer(request, env, ok instanceof Response ? ok : new Response(null, { status: 204, headers: SAFE_HEADERS }));
}

/** A request another server passes on for one of its members (the header Cha7-Server is there). The answer is signed. */
export async function fedInbound(request: Request, env: Env): Promise<Response> {
  return signAnswer(request, env, await takeInbound(request, env));
}

async function takeInbound(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const seg = splitPath(url.pathname, '/inbox/');
  const route = seg ? parseInboxPath(seg) : null;
  if (!route) return new Response('Not found', { status: 404 });
  // Between servers: the key lookup, the send of messages, the upload of a file chunk. Nothing else
  // (a file is downloaded by its recipient from their own server; no socket, lock or certificate).
  const chunk = route.action === 'blob' && request.method === 'PUT';
  if (route.action !== 'send' && route.action !== 'key' && !chunk) return fedRefuse('unsupported');
  const refused = prefilterInbox(route, request);
  if (refused !== null) return refuse(refused);
  const from = request.headers.get(H_FROM) ?? '';
  const cert = request.headers.get(MEMBER_HEADER) ?? '';
  if (!PUBKEY_RE.test(from)) return refuse(400);
  if (route.action === 'blob') return inboundChunk(request, env, url, route, from, cert);
  const body = route.action === 'send' ? await readBodyCapped(request, MAX_BATCH_BODY_BYTES) : '';
  if (body === null) return refuse(413);
  const ok = await fedCheck(request, env, await sha256b64(body), from, cert);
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
  // The sender's mark goes along: '1' wakes the owner's devices, 'ring' is a call's offer ("Incoming call").
  const mark = request.headers.get(PUSH_HEADER);
  return (await inbox.fedSend(route.inbox, body, mark === PUSH_RING ? PUSH_RING : mark === '1' ? '1' : '0', request.headers.get(RETRY_HEADER) === '1', who)) as unknown as Response;
}

/** One chunk of a file for one of this server's members, passed on by a trusted server for one of its members. */
async function inboundChunk(request: Request, env: Env, url: URL, route: Extract<InboxRoute, { action: 'blob' }>, from: string, cert: string): Promise<Response> {
  // A file shared with several readers (group media) is not for another server.
  if (request.headers.has(H_READERS)) return fedRefuse('unsupported');
  const total = chunkTotal(url);
  if (total === null || route.idx >= total) return refuse(400);
  const body = await readBytesCapped(request, MAX_CHUNK_BODY);
  if (body === null) return refuse(413);
  if (body.length < 17) return refuse(400);
  const hash = await sha256b64(body);
  const ok = await fedCheck(request, env, hash, from, cert, { name: 'inblob', limit: FED_CHUNKS_PER_MINUTE });
  if (ok instanceof Response) return ok;
  const { peer } = ok;
  if (!(await verifyCert(peer.key, from, cert, Date.now()))) return refuse(403);
  const ts = Number(request.headers.get(H_TS));
  const sig = request.headers.get(H_SIG) ?? '';
  // The inbox checks the member's own signature on the chunk (with the hash made here) and everything a local upload goes through.
  const inbox = env.INBOX.get(env.INBOX.idFromName(route.inbox));
  return (await inbox.fedBlob(route.inbox, route.blobId, route.idx, total, from, ts, sig, hash, body, { key: peer.key, host: peer.host })) as unknown as Response;
}

/** `?n=`: how many chunks the file has (1 to MAX_CHUNKS), or null. */
function chunkTotal(url: URL): number | null {
  const raw = url.searchParams.get('n') ?? '';
  if (!/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= MAX_CHUNKS ? n : null;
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

/**
 * Asks a server who it is now, because its last answer could not be checked.
 * Null: it still holds the key the admin compared (it is no suspect any
 * more). 'down': no valid answer (it stays a suspect: nothing is passed on
 * until it proves itself, asked at most once a minute). 'key': it proved
 * another key: the registry marks the row (1 request, 1 row, once), and
 * nothing goes there until the admin compares again.
 */
async function reprobe(env: Env, peer: FedPeer, now: number): Promise<FedReason | null> {
  suspects.probed(peer.host, now);
  const seen = await fedProbe(env, peer.host);
  if (!seen) return 'down';
  if (seen.key === peer.key) {
    suspects.clear(peer.host);
    return null;
  }
  try {
    const mark = list.mark();
    list.put((await registryOf(env).fedKeyChanged(peer.host, peer.key, seen.v)) as FedPeer[], now, mark);
  } catch {
    // The registry could not be told now: the server stays a suspect here, and the next request tries again.
    return 'key';
  }
  suspects.clear(peer.host);
  return 'key';
}

/**
 * One signed request to a friend server, and its answer, checked: the answer
 * must carry that server's signature (pinned key) over this very request.
 * If it does not (another key, something else at that address, an older
 * cha7, or no answer at all), the server is asked who it is:
 *  - another key          -> 'key' (and marked for the admin);
 *  - the same key         -> 'behind' if it answered without a signature (an
 *                            older cha7), 'down' if it did not answer;
 *  - no valid answer      -> 'down', and nothing more is passed on to it
 *                            until it proves itself (asked once a minute).
 * So a server that took over an address gets at most one request.
 */
async function fedCall(
  env: Env, key: ServerKey, peer: FedPeer, method: string, path: string, hash: string, from: string, cert: string,
  headers: Record<string, string>, body: BodyInit | null, timeoutMs = FED_TIMEOUT_MS,
): Promise<Response | FedReason> {
  const now = Date.now();
  const state = suspects.state(peer.host, now);
  if (state === 'wait') return 'down';
  if (state === 'probe') {
    const why = await reprobe(env, peer, now);
    if (why) return why;
  }
  const signed = await signedHeaders(key, peer.host, method, path, hash, from, cert);
  const res = await fedFetch(env, peer.host, path, { method, headers: { ...signed, ...headers }, ...(body !== null ? { body } : {}) }, timeoutMs);
  const sig = res?.headers.get(FED_SIG_HEADER) ?? '';
  if (res && SIG_RE.test(sig) && (await verifyServer(peer.key, sig, fedAnswerBytes(peer.key, signed[FED_SIG_HEADER], res.status)))) return res;
  if (res) await res.arrayBuffer().catch(() => {});
  const why = await reprobe(env, peer, Date.now());
  if (why) return why;
  return res ? 'behind' : 'down';
}

/** The other server's checked answer, as the member's app gets it. */
async function passOn(res: Response): Promise<Response> {
  // A redirect is never followed (the request is signed for that address only).
  if (res.status >= 300 && res.status < 400) {
    await res.arrayBuffer().catch(() => {});
    return fedRefuse('down');
  }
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

/** A member's request for another server (the header Cha7-Home is there). */
export async function fedOutbound(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const seg = splitPath(url.pathname, '/inbox/');
  const route = seg ? parseInboxPath(seg) : null;
  if (!route) return new Response('Not found', { status: 404 });
  const host = cleanHost(request.headers.get(HOME_HEADER));
  if (!host || !fedOrigin(host, isDev(env))) return fedRefuse('untrusted');
  // What crosses: the key lookup, the send, the upload of a file chunk. A download, a lock, a socket: not there.
  const chunk = route.action === 'blob' && request.method === 'PUT';
  if (route.action !== 'send' && route.action !== 'key' && !chunk) return fedRefuse('unsupported');
  const refused = prefilterInbox(route, request);
  if (refused !== null) return refuse(refused);
  const cert = request.headers.get(MEMBER_HEADER) ?? '';
  let from = '';
  let body = '';
  let bytes: Uint8Array | null = null;
  let hash = '';
  let total = 0;
  if (route.action === 'key') {
    from = request.headers.get(H_FROM) ?? '';
    const ts = Number(request.headers.get(H_TS));
    if (!PUBKEY_RE.test(from) || !(await verifyEd25519(from, request.headers.get(H_SIG) ?? '', rkeyGetSigningBytes(route.inbox, from, ts)))) return refuse(401);
    hash = await sha256b64('');
  } else if (route.action === 'blob') {
    // A file for several readers (group media) stays on this server.
    if (request.headers.has(H_READERS)) return fedRefuse('unsupported');
    from = request.headers.get(H_FROM) ?? '';
    const n = chunkTotal(url);
    if (!PUBKEY_RE.test(from) || n === null || route.idx >= n || !BLOB_ID_RE.test(route.blobId)) return refuse(400);
    total = n;
    bytes = await readBytesCapped(request, MAX_CHUNK_BODY);
    if (bytes === null) return refuse(413);
    if (bytes.length < 17 || bytes.length > CHUNK_BYTES + 16) return refuse(400);
    hash = await sha256b64(bytes);
    // The member's own signature on this chunk (the same one the other inbox checks): junk is not passed on.
    const ts = Number(request.headers.get(H_TS));
    if (!(await verifyEd25519(from, request.headers.get(H_SIG) ?? '', blobPutSigningBytes(route.inbox, route.blobId, route.idx, total, ts, hash)))) return refuse(401);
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
    hash = await sha256b64(body);
  }
  // This server's own member, by the certificate (no Durable Object needed for that)...
  const key = await serverKey(env);
  if (!(await verifyCert(key.pub, from, cert, Date.now()))) return refuse(403);
  // ...who is still a member, and writes to a server on the admin's list (both remembered: the
  // registry is asked once per member and five minutes, not per message).
  const now = Date.now();
  if (!(await isMember(env, from, now))) return refuse(403);
  const peer = await trusted(env, (p) => p.host === host, now);
  const why = fedBlocked(peer);
  if (why || !peer) return fedRefuse(why ?? 'untrusted');
  const counted = chunk ? fedCount(rates, `outblob:${from}`, FED_OUT_CHUNKS_PER_MINUTE_PER_MEMBER, now) : fedCount(rates, `out:${from}`, FED_OUT_PER_MINUTE_PER_MEMBER, now);
  if (!counted) return fedRefuse('busy');

  const headers: Record<string, string> = { [H_FROM]: from, [MEMBER_HEADER]: cert };
  let path = `/inbox/${route.inbox}/${route.action}`;
  let method = 'POST';
  let payload: BodyInit | null = null;
  if (route.action === 'key') {
    method = 'GET';
    headers[H_TS] = request.headers.get(H_TS) ?? '';
    headers[H_SIG] = request.headers.get(H_SIG) ?? '';
  } else if (route.action === 'blob') {
    method = 'PUT';
    path = `/inbox/${route.inbox}/blob/${route.blobId}/${route.idx}?n=${total}`;
    headers['Content-Type'] = 'application/octet-stream';
    headers[H_TS] = request.headers.get(H_TS) ?? '';
    headers[H_SIG] = request.headers.get(H_SIG) ?? '';
    payload = bytes as Uint8Array<ArrayBuffer>;
  } else {
    headers['Content-Type'] = 'application/json';
    // A message wakes the other side's devices as usual; a call's offer rings there ("Incoming call").
    const mark = request.headers.get(PUSH_HEADER);
    headers[PUSH_HEADER] = mark === PUSH_RING ? PUSH_RING : mark === '1' ? '1' : '0';
    if (request.headers.get(RETRY_HEADER) === '1') headers[RETRY_HEADER] = '1';
    payload = body;
  }
  const res = await fedCall(env, key, peer, method, path, hash, from, cert, headers, payload, chunk ? FED_CHUNK_TIMEOUT_MS : FED_TIMEOUT_MS);
  return typeof res === 'string' ? fedRefuse(res) : passOn(res);
}

/** Is this request one of the three above? (Called for every /api and /inbox request: header lookups only.) */
export function fedKind(request: Request, pathname: string): 'peer' | 'in' | 'out' | null {
  if (pathname === PEER_PATH) return 'peer';
  if (!pathname.startsWith('/inbox/')) return null;
  if (request.headers.has(FED_KEY_HEADER)) return 'in';
  if (request.headers.has(HOME_HEADER)) return 'out';
  return null;
}
