// Local end-to-end smoke test (Phase 1). Needs DEV_MODE=1 in worker/.dev.vars
// (the bootstrap secret is reused on every run).
// Needs the app built and the Worker running (it serves the app too):  npm run build   then   npm run dev:worker
// Then:  npm run smoke   (optionally BASE=http://127.0.0.1:8787)

import WebSocket from 'ws';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  AEAD_TAG_BYTES,
  MAX_BATCH_BODY_BYTES,
  MEMBER_HEADER,
  PAD_MIN_BYTES,
  PROTOCOL_VERSION,
  concat,
  padPlain,
  unpadPlain,
  adminSigningBytes,
  unlinkSigningBytes,
  joinSigningBytes,
  MAX_STRANGER_MESSAGES,
  MAX_CHUNK_BODY,
  H_FROM,
  H_NONCE,
  H_SIG,
  H_TS,
  blobGetSigningBytes,
  challengeSigningBytes,
  CHALLENGE_WAIT_MS,
  linkPutSigningBytes,
  blobPutSigningBytes,
  RATE_PER_MINUTE,
  epochOf,
  rkeyGetSigningBytes,
  rkeySigningBytes,
  decodePayload,
  encodePayload,
  type Payload,
  fromB64url,
  envelopeSigningBytes,
  lockSigningBytes,
  randomBytes,
  toB64url,
  utf8,
  LOCK_MAX_TRIES,
  PUSH_HEADER,
  OVER_PAYLOAD,
  PUSH_OVER,
  PUSH_RING,
  MESSAGE_PAYLOAD,
  RING_PAYLOAD,
  type Envelope,
  type LockRequest,
  MAX_PK_DATA_BYTES,
  PK_DATA_PUTS_PER_DAY,
  PK_GETS_PER_MINUTE,
  REGISTRY_SIGNED_PER_MINUTE,
  PK_WRAP_HEADER,
  pkDataSigningBytes,
  pkFor,
  WAIT_HEADER,
  WAIT_AUTH_S,
  CLOCK_HEADER,
  PUBKEY_RE,
  CERT_RE,
  CERT_TTL_MS,
  certExp,
  certGetSigningBytes,
  serverKeyFrom,
  signCert,
  verifyCert,
  verifyInstance,
  closeWait,
  untilMidnight,
} from '../shared/src/index.ts';
import { makeWrap, openData, openMeta, openWrap, sealData, sealMeta } from '../web/src/lib/passkeycrypto.ts';
import { decryptPush } from '../worker/src/webpush.ts';
import { answerChallenge, authAnswer, inboxWsUrl, type Signer } from './ws-auth.ts';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8787';
/** The server's public key (GET /api/instance): every signed registry action, and the request for a certificate, names it. */
const SK: string = ((await (await fetch(`${BASE}/api/instance?n=`)).json()) as { key: string }).key;
const BOOTSTRAP = process.env.BOOTSTRAP ?? 'local-dev-bootstrap-secret-0001';
const ORIGIN = BASE;
const WS_BASE = BASE.replace(/^http/, 'ws');

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
  if (!ok) failures++;
}

function user() {
  const sk = ed25519.utils.randomSecretKey();
  const pub = toB64url(ed25519.getPublicKey(sk));
  return { pub, cert: '', sign: (d: Uint8Array) => toB64url(ed25519.sign(d, sk)) };
}
type User = ReturnType<typeof user>;

async function api(path: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}/api/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const t = await res.text();
  let json: any = null;
  try { json = JSON.parse(t); } catch {}
  return { status: res.status, json };
}

function joinBody(u: User, kind: 'invite' | 'bootstrap', secret: string) {
  const ts = Date.now();
  return { kind, secret, pub: u.pub, ts, sig: u.sign(joinSigningBytes(SK, kind, secret, u.pub, ts)) };
}

async function makeInvite(admin: User): Promise<{ status: number; token: string }> {
  const token = toB64url(randomBytes(32)); // stands for inviteRedeem(token): what apps send
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  const r = await api('invite', { by: admin.pub, hash, ts, nonce, sig: admin.sign(adminSigningBytes(SK, 'invite', [hash], ts, nonce)) });
  return { status: r.status, token };
}

/** Each test user is one device unless a test passes its own id (the server requires one). */
const devices = new Map<string, string>();
const deviceOf = (pub: string) => {
  if (!devices.has(pub)) devices.set(pub, toB64url(randomBytes(16)));
  return devices.get(pub)!;
};

/** Who signs the challenge of a socket opened with a URL from wsUrl (the URL alone opens nothing). */
const signers = new Map<string, { u: Signer; origin: string; dev: string }>();
function wsUrl(u: User, origin = ORIGIN, dev = deviceOf(u.pub)): string {
  const url = inboxWsUrl(BASE, u, dev, origin);
  signers.set(url, { u, origin, dev });
  return url;
}

/** A received envelope, with the seq it was stored under (if it was). */
type Got = Envelope & { seq?: number };

interface Conn {
  ws: WebSocket;
  /** The inbox's hello on this socket (it came before `open` resolved). */
  hello: any;
  received: Got[];
  waitFor(count: number, ms: number): Promise<boolean>;
}

/** Ack key for a received envelope: from, id and (if it was stored) its seq. */
const ackKey = (e: Got) => (e.seq ? { from: e.from, id: e.id, k: e.seq } : { from: e.from, id: e.id });

/**
 * Resolves with a connection the inbox said hello on (the challenge is
 * answered with the key the URL was made with), or rejects with the HTTP
 * status, or with `closed <code>` when the socket was closed before a hello.
 */
/** The acks of `open` say "muted here, no push" (a hidden app, a muted chat). */
let quietAcks = false;
function open(url: string, origin = ORIGIN, autoAck = true): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    const who = signers.get(url);
    const received: Got[] = [];
    const waiters: (() => void)[] = [];
    ws.on('message', (data) => {
      const s = data.toString();
      if (s === 'pong') return;
      const f = JSON.parse(s);
      if (f.t === 'msgs') {
        // Like the app: remember each stored seq and echo it in the ack.
        const got: Got[] = f.envs.map((e: Envelope, i: number) => ({ ...e, seq: f.ks?.[i] || undefined }));
        received.push(...got);
        if (autoAck) ws.send(JSON.stringify({ t: 'ack', keys: got.map((g) => ({ ...ackKey(g), ...(quietAcks ? { q: 1 } : {}) })) }));
        waiters.forEach((w) => w());
      }
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
    ws.on('error', (e) => reject(e));
    ws.on('close', (code) => reject(new Error(`closed ${code}`)));
    // (A URL changed by a test has no signer: it is refused before any challenge.)
    if (who) void answerChallenge(ws, who.u, who.origin, who.dev).then((hello) =>
      hello === null ? undefined : resolve({
        ws,
        hello,
        received,
        waitFor: (count, ms) =>
          new Promise((done) => {
            const t = setTimeout(() => done(received.length >= count), ms);
            const w = () => {
              if (received.length >= count) {
                clearTimeout(t);
                done(true);
              }
            };
            waiters.push(w);
            w();
          }),
      }),
    );
  });
}

/** `k`: the epoch of the recipient's rotating key the envelope says it is sealed to (the server checks only that it is usable). */
function envelope(from: User, to: string, text: string, k = epochOf(Date.now()), payload: Payload = { t: 'text', text, name: 'smoke' }): Envelope {
  const unsigned = {
    v: PROTOCOL_VERSION,
    id: toB64url(randomBytes(16)),
    from: from.pub,
    to,
    ts: Date.now(),
    k,
    // The server never decrypts, so the smoke test can send the payload bytes
    // as-is, with random bytes for the one-time key, the ML-KEM ciphertext and the rotating key.
    // Padded like the app does, with 16 bytes where the cipher's tag would be: the server takes no other length.
    ek: toB64url(randomBytes(32)),
    kc: toB64url(randomBytes(1088)),
    re: epochOf(Date.now()),
    rk: toB64url(randomBytes(32)),
    ct: toB64url(concat([padPlain(encodePayload(payload)), new Uint8Array(AEAD_TAG_BYTES)])),
  };
  return { ...unsigned, sig: from.sign(envelopeSigningBytes(unsigned)) };
}

/** What an envelope of this test carries (it is not encrypted here: the bytes under the padding). */
function payloadOf(env: Envelope | undefined): Payload | null {
  if (!env) return null;
  const padded = fromB64url(env.ct);
  const plain = unpadPlain(padded.subarray(0, padded.length - AEAD_TAG_BYTES));
  return plain && decodePayload(plain);
}

/** Waits for the next frame of type `t` on a connection. */
function frameOf(c: Conn, t: string, ms = 2000): Promise<any> {
  // The hello of the connect itself came before `open` resolved: handed out once.
  if (t === 'hello' && c.hello) {
    const h = c.hello;
    c.hello = null;
    return Promise.resolve(h);
  }
  return new Promise((done) => {
    const on = (d: WebSocket.RawData) => {
      const s = d.toString();
      if (s === 'pong') return;
      const f = JSON.parse(s);
      if (f.t !== t) return;
      clearTimeout(timer);
      c.ws.off('message', on);
      done(f);
    };
    const timer = setTimeout(() => {
      c.ws.off('message', on);
      done(null);
    }, ms);
    c.ws.on('message', on);
  });
}

async function post(to: string, body: string, cert: string | null = senderCert): Promise<number> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Origin: ORIGIN };
  if (cert) headers[MEMBER_HEADER] = cert;
  const res = await fetch(`${BASE}/inbox/${to}/send`, {
    method: 'POST',
    headers,
    body,
  });
  await res.arrayBuffer();
  return res.status;
}

/** The same send, with the wait the answer asks for (`Retry-After`, shared/src/wait.ts; null: none). */
async function postWait(to: string, body: string, cert: string): Promise<{ status: number; wait: string | null }> {
  const res = await fetch(`${BASE}/inbox/${to}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, [MEMBER_HEADER]: cert }, body });
  await res.arrayBuffer();
  return { status: res.status, wait: res.headers.get(WAIT_HEADER) };
}
/** Is this a wait to the next minute (1 to 60 s)? */
const toNextMinute = (wait: string | null) => wait !== null && /^\d+$/.test(wait) && Number(wait) >= 1 && Number(wait) <= 60;
/** Is this a wait to 00:00 UTC, give or take 5 s? */
const toMidnight = (wait: string | null) => wait !== null && /^\d+$/.test(wait) && Math.abs(Number(wait) - untilMidnight(Date.now())) <= 5;
/** Per-minute limits count in whole minutes: a burst that must stay in one waits here if the minute is nearly over. */
const earlyInMinute = async (left = 15_000) => {
  const rest = 60_000 - (Date.now() % 60_000);
  if (rest < left) await new Promise((r) => setTimeout(r, rest + 200));
};

/**
 * One connect, told apart: 'open' (the inbox said hello), the HTTP status of a
 * refused upgrade (with its wait), or the close of a socket that was taken
 * and closed at once.
 */
function connectOnce(url: string): Promise<{ r: 'open' } | { r: 'http'; status: number; wait: string | null; now: string | null } | { r: 'closed'; code: number; reason: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { Origin: ORIGIN } });
    const who = signers.get(url);
    let hello = false;
    ws.on('message', (d) => {
      const a = who ? authAnswer(d.toString(), who.u, who.origin, who.dev) : null;
      if (a) return ws.send(a);
      if (!d.toString().startsWith('{"t":"hello"')) return;
      hello = true;
      ws.close(1000);
    });
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      const h = (name: string) => (typeof res.headers[name] === 'string' ? (res.headers[name] as string) : null);
      resolve({ r: 'http', status: res.statusCode ?? 0, wait: h('retry-after'), now: h('cha7-now') });
    });
    ws.on('error', () => resolve({ r: 'http', status: 0, wait: null, now: null }));
    ws.on('close', (code, reason) => resolve(hello ? { r: 'open' } : { r: 'closed', code, reason: reason.toString() }));
  });
}

const status = (p: Promise<unknown>) => p.then(() => 'open', (e: Error) => e.message);

/**
 * The connect handshake (a signed URL opens nothing by itself). `url`: a URL
 * of `b` that was already used for the connect `conn`, which is still open.
 * `from`: a member who may write to `b`.
 */
async function handshakeChecks(b: User, url: string, from: User, conn: Conn): Promise<void> {
  /** A raw socket: every frame it gets, and how it ends (0: still open after `ms`). */
  const raw = (u: string, ms = 1500) => {
    const ws = new WebSocket(u, { headers: { Origin: ORIGIN } });
    const frames: any[] = [];
    ws.on('message', (d) => {
      const s = d.toString();
      if (s !== 'pong') frames.push(JSON.parse(s));
    });
    ws.on('error', () => {});
    const opened = new Promise<boolean>((r) => {
      ws.once('open', () => r(true));
      ws.once('unexpected-response', () => r(false));
    });
    const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)));
    const end = (wait = ms) => Promise.race([closed, new Promise<number>((r) => setTimeout(() => r(0), wait))]);
    const challenge = async () => {
      for (let i = 0; i < 40 && !frames.length; i++) await new Promise((r) => setTimeout(r, 50));
      return frames[0]?.t === 'challenge' ? (frames[0].c as string) : '';
    };
    return { ws, frames, opened, end, challenge };
  };
  const only = (frames: any[]) => frames.length === 1 && frames[0].t === 'challenge';
  const dev = deviceOf(b.pub);
  const answer = (u: User, c: string, device = dev) => JSON.stringify({ t: 'auth', s: u.sign(challengeSigningBytes(b.pub, ORIGIN, device, c)) });

  // A copied URL: taken (nothing is stored to make it single-use), but it gets a challenge and nothing else.
  const replay = raw(url);
  check('replayed URL: a socket, and only a challenge on it', (await replay.opened) && /^[A-Za-z0-9_-]{43}$/.test(await replay.challenge()) && only(replay.frames), JSON.stringify(replay.frames).slice(0, 200));
  // Something for B arrives meanwhile: B's real socket gets it, the unanswered one doesn't.
  check('replayed URL: a message sent meanwhile is accepted', (await post(b.pub, JSON.stringify(envelope(from, b.pub, 'not for the copy')))) === 202);
  check("replayed URL: B's own socket gets it", await conn.waitFor(1, 3000));
  await new Promise((r) => setTimeout(r, 300));
  conn.received.length = 0; // the checks after this one count from here
  check('replayed URL: no hello and no delivery without the answer', only(replay.frames), JSON.stringify(replay.frames.map((f) => f.t)));
  // Any frame that isn't the answer closes it (here: an ack, which would delete messages).
  replay.ws.send(JSON.stringify({ t: 'ack', keys: [] }));
  check('frames before the answer close the socket (4005)', (await replay.end()) === 4005 && only(replay.frames));

  // The answer signed by someone else's key.
  const other = user();
  const wrong = raw(wsUrl(b));
  wrong.ws.send(answer(other, await wrong.challenge()));
  check('wrong answer (another key): closed with 4005, no hello', (await wrong.end()) === 4005 && only(wrong.frames), JSON.stringify(wrong.frames.map((f) => f.t)));

  // The right key, but another socket's challenge (an answer seen once can't be used again).
  const one = raw(wsUrl(b));
  const two = raw(wsUrl(b));
  const c1 = await one.challenge();
  const c2 = await two.challenge();
  check('every socket gets its own challenge', !!c1 && !!c2 && c1 !== c2);
  two.ws.send(answer(b, c1));
  check("an answer to another socket's challenge: closed with 4005", (await two.end()) === 4005 && only(two.frames));
  // The right key and challenge, signed for another device than the URL named.
  one.ws.send(answer(b, c1, toB64url(randomBytes(16))));
  check('an answer signed for another device: closed with 4005', (await one.end()) === 4005 && only(one.frames));

  // Two frames at once: the answer and something else right behind it.
  const fast = raw(wsUrl(b));
  const cf = await fast.challenge();
  fast.ws.send(answer(b, cf));
  fast.ws.send(answer(b, cf));
  const fastEnd = await fast.end();
  check('a second answer is not taken (closed, or refused as a bad frame)', fastEnd === 4005 || fastEnd === 1008, String(fastEnd));

  // The right answer: hello, then the socket works. A device that never answered is in no list.
  const ghost = toB64url(randomBytes(16));
  const silent = raw(wsUrl(b, ORIGIN, ghost), 500);
  await silent.challenge();
  const good = raw(wsUrl(b));
  good.ws.send(answer(b, await good.challenge()));
  for (let i = 0; i < 40 && good.frames.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  const hello = good.frames[1];
  check('right answer: hello follows the challenge', hello?.t === 'hello' && hello.device === dev, JSON.stringify(good.frames.map((f) => f.t)));
  check('a socket that has not answered is no device: not in the list, not online', Array.isArray(hello?.devices) && !hello.devices.some((d: any) => d.id === ghost), JSON.stringify(hello?.devices));
  good.ws.close(1000);

  // No answer: the socket gets nothing; an answer after the wait closes it.
  check('no answer: still only the challenge', (await silent.end()) === 0 && only(silent.frames));
  const late = raw(wsUrl(b, ORIGIN, ghost), 3000);
  const cl = await late.challenge();
  await new Promise((r) => setTimeout(r, CHALLENGE_WAIT_MS + 1000));
  late.ws.send(answer(b, cl));
  check('late answer: closed with 4005, no hello', (await late.end()) === 4005 && only(late.frames), JSON.stringify(late.frames.map((f) => f.t)));
  // (The connect below closes sockets that never answered: `silent` is one.)
  const next = await open(wsUrl(b));
  // (Local workerd may leave a socket the inbox closed from another request "closing" for a while.)
  const silentEnd = await silent.end(5000);
  check('no answer: closed by the next connect after the wait (4005)', (silentEnd === 4005 || silent.ws.readyState >= 2) && only(silent.frames), `code ${silentEnd}, state ${silent.ws.readyState}, ${JSON.stringify(silent.frames.map((f) => f.t))}`);
  check('...and the device it named was never registered', !next.hello?.devices?.some((d: any) => d.id === ghost));
  await close(next);
}
const close = (c: Conn) => new Promise<void>((r) => { c.ws.once('close', () => r()); c.ws.close(1000); });

let senderCert: string | null = null;

async function main() {
  const admin = user();
  const a = user();
  const b = user();
  const stranger = user();

  // Bootstrap and invites
  check('wrong bootstrap secret -> 403', (await api('bootstrap', joinBody(admin, 'bootstrap', 'x'.repeat(30)))).status === 403);
  const boot = await api('bootstrap', joinBody(admin, 'bootstrap', BOOTSTRAP));
  check('bootstrap -> admin', boot.status === 200 && boot.json?.admin === true, String(boot.status));
  admin.cert = boot.json?.cert ?? '';
  const invA = await makeInvite(admin);
  const invB = await makeInvite(admin);
  check('admin creates invite -> 201', invA.status === 201 && invB.status === 201);
  check('non-member cannot invite', (await makeInvite(stranger)).status === 403);
  const ja = await api('join', joinBody(a, 'invite', invA.token));
  check('A joins with invite', ja.status === 200 && ja.json?.admin === false);
  a.cert = ja.json?.cert ?? '';
  check('used invite refused for another key', (await api('join', joinBody(stranger, 'invite', invA.token))).status === 403);
  check('same key re-join is idempotent', (await api('join', joinBody(a, 'invite', invA.token))).status === 200);
  check('unknown invite refused', (await api('join', joinBody(stranger, 'invite', toB64url(randomBytes(32))))).status === 403);
  const forged = joinBody(stranger, 'invite', invB.token);
  check('join signed by another key refused', (await api('join', { ...forged, pub: b.pub })).status === 401);
  const jb = await api('join', joinBody(b, 'invite', invB.token));
  check('B joins with invite', jb.status === 200);
  // Members invite too (3 open at once); the registry records who invited whom.
  const mInv = [await makeInvite(a), await makeInvite(a), await makeInvite(a)];
  check('member can create invites', mInv.every((x) => x.status === 201));
  check('member limited to 3 open invites', (await makeInvite(a)).status === 429);
  b.cert = jb.json?.cert ?? '';
  senderCert = a.cert;

  // Membership gates
  check('non-member cannot open inbox', (await status(open(wsUrl(stranger)))) === '401');
  check('send without certificate -> 403', (await post(b.pub, JSON.stringify(envelope(a, b.pub, 'x')), null)) === 403);
  check("send with someone else's certificate -> 403", (await post(b.pub, JSON.stringify(envelope(a, b.pub, 'x')), b.cert)) === 403);
  check('send to non-member inbox -> 202 (uniform)', (await post(stranger.pub, JSON.stringify(envelope(a, stranger.pub, 'x')))) === 202);

  // ---------- The server's key, /api/instance, and certificates that end (shared/src/cert.ts) ----------
  {
    const DAY = 86_400_000;
    // Who the server is: its public key, proven with a signature over my random value.
    const n = toB64url(randomBytes(16));
    const res = await fetch(`${BASE}/api/instance?n=${n}`);
    const inst = (await res.json().catch(() => null)) as { v?: unknown; key?: unknown; n?: unknown; sig?: unknown } | null;
    check('instance: answers with the key, the protocol version and my value, and is never cached', res.status === 200 && typeof inst?.key === 'string' && PUBKEY_RE.test(inst.key) && inst.v === PROTOCOL_VERSION && inst.n === n && res.headers.get('Cache-Control') === 'no-store', JSON.stringify(inst));
    check('instance: nothing else is in the answer (but its federation step, unsigned)', !!inst && Object.keys(inst).sort().join() === 'fed,key,n,sig,v' && (inst as { fed?: number }).fed === 4);
    check('instance: the signature proves the answerer holds that key, at this address, now', await verifyInstance(new URL(BASE).origin, n, inst));
    check('instance: an answer is no proof for another value or another address', !(await verifyInstance(new URL(BASE).origin, toB64url(randomBytes(16)), inst)) && !(await verifyInstance('https://evil.example', n, inst)));
    const again = (await (await fetch(`${BASE}/api/instance?n=${n}`)).json()) as { key?: string };
    check('instance: the same key every time', again.key === inst?.key);
    check('instance: without a value it still answers (an empty one is signed)', await verifyInstance(new URL(BASE).origin, '', await (await fetch(`${BASE}/api/instance`)).json()));
    check('instance: a value that is too long or not url-safe -> 400', (await fetch(`${BASE}/api/instance?n=${'a'.repeat(33)}`)).status === 400 && (await fetch(`${BASE}/api/instance?n=a%20b`)).status === 400);
    check('instance: POST -> 405', (await fetch(`${BASE}/api/instance`, { method: 'POST', body: '{}' })).status === 405);
    check('instance: a path next to it is not it', (await fetch(`${BASE}/api/instance/x`)).status === 404 && (await fetch(`${BASE}/api/instances`)).status === 404);
    const serverPub = typeof inst?.key === 'string' ? inst.key : '';

    // A member's certificate: the new format, 7 days, and checkable with the PUBLIC key alone.
    check('cert: a join gives <end>.<signature>, good for 7 days', CERT_RE.test(a.cert) && certExp(a.cert) > Date.now() + CERT_TTL_MS - 5 * 60_000 && certExp(a.cert) <= Date.now() + CERT_TTL_MS + 5000, a.cert);
    check('cert: anyone can check it with the key from /api/instance (another server could)', (await verifyCert(serverPub, a.pub, a.cert, Date.now())) && !(await verifyCert(serverPub, b.pub, a.cert, Date.now())));

    // Every hello carries a new one.
    const conn = await open(wsUrl(a));
    const helloCert: string = conn.hello?.cert ?? '';
    await close(conn);
    check('cert: the hello carries a new certificate for the account', CERT_RE.test(helloCert) && certExp(helloCert) >= certExp(a.cert) && (await verifyCert(serverPub, a.pub, helloCert, Date.now())), helloCert);
    check('cert: the renewed certificate is accepted', (await post(b.pub, JSON.stringify(envelope(a, b.pub, 'with the hello cert')), helloCert)) === 202);

    // Asked for over HTTP, by the owner only.
    const certGet = async (owner: User, signer: User = owner, ts = Date.now()) =>
      fetch(`${BASE}/inbox/${owner.pub}/cert`, { headers: { Origin: ORIGIN, [H_TS]: String(ts), [H_SIG]: signer.sign(certGetSigningBytes(SK, owner.pub, ts)) } });
    const got = await certGet(a);
    const gotCert = ((await got.json().catch(() => null)) as { cert?: string } | null)?.cert ?? '';
    check('cert: the owner gets a new one from their inbox over HTTP', got.status === 200 && (await verifyCert(serverPub, a.pub, gotCert, Date.now())), `${got.status}`);
    check('cert: ...and it is accepted', (await post(b.pub, JSON.stringify(envelope(a, b.pub, 'with the fetched cert')), gotCert)) === 202);
    check('cert: nobody else gets one for that account', (await certGet(a, b)).status === 401);
    check('cert: a stale request -> 401 with the server time', await certGet(a, a, Date.now() - 10 * 60_000).then((r) => r.status === 401 && r.headers.get(CLOCK_HEADER) !== null));
    check('cert: no inbox, no certificate (a key that never joined) -> 404', (await certGet(stranger)).status === 404);
    check('cert: POST -> 405', (await fetch(`${BASE}/inbox/${a.pub}/cert`, { method: 'POST', headers: { Origin: ORIGIN } })).status === 405);

    // Certificates the server did not make, or made long ago. The local server's CERT_KEY is known
    // (worker/.dev.vars): the same key is derived here, as the Worker derives it.
    const local = fromB64url(process.env.CERT_KEY ?? 'bG9jYWwtZGV2LW9ubHktY2VydC1rZXktMzItYnl0ZXMhIQ');
    const key = local && local.length >= 32 ? await serverKeyFrom(local) : null;
    const sendWith = async (cert: string) => {
      const r = await fetch(`${BASE}/inbox/${b.pub}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, [MEMBER_HEADER]: cert }, body: JSON.stringify(envelope(a, b.pub, 'cert check')) });
      await r.arrayBuffer().catch(() => {});
      return { status: r.status, wait: r.headers.get(WAIT_HEADER), clock: r.headers.get(CLOCK_HEADER) };
    };
    if (!key || key.pub !== serverPub) {
      console.log('SKIP  expired and forged certificates (this server\'s CERT_KEY is not the local dev one; set CERT_KEY to test them)');
    } else {
      check('key: the Worker derives the same server key from CERT_KEY as this test does', key.pub === serverPub);
      const ended = await signCert(key, a.pub, Date.now() - CERT_TTL_MS - 1000);
      const e1 = await sendWith(ended);
      check('cert: an expired certificate is refused: 401, with the server time, and no wait', e1.status === 401 && e1.clock !== null && e1.wait === null, JSON.stringify(e1));
      const aWeekOld = await signCert(key, a.pub, Date.now() - 8 * DAY);
      check('cert: a removed member\'s last certificate would end the same way (8 days old -> 401)', (await sendWith(aWeekOld)).status === 401);
      const almost = await signCert(key, a.pub, Date.now() - CERT_TTL_MS + 60_000);
      check('cert: one with a minute left is still accepted', (await sendWith(almost)).status === 202);
      const far = await signCert(key, a.pub, Date.now() + 30 * DAY);
      const f1 = await sendWith(far);
      check('cert: one that claims to last 37 days is refused (403)', f1.status === 403 && f1.wait === String(WAIT_AUTH_S), JSON.stringify(f1));
      const other = await serverKeyFrom(randomBytes(32));
      check('cert: one signed by another server\'s key is refused (403)', (await sendWith(await signCert(other, a.pub, Date.now()))).status === 403);
      check('cert: a real one for another account is refused (403)', (await sendWith(await signCert(key, b.pub, Date.now()))).status === 403);
      const [exp, sig] = a.cert.split('.');
      check('cert: the end date cannot be moved', (await sendWith(`${Number(exp) + 1000}.${sig}`)).status === 403);
      // The key lookup and files check the same way.
      const ts = Date.now();
      const keyWith = (cert: string) => fetch(`${BASE}/inbox/${b.pub}/key`, { headers: { Origin: ORIGIN, [H_FROM]: a.pub, [H_TS]: String(ts), [H_SIG]: a.sign(rkeyGetSigningBytes(b.pub, a.pub, ts)), [MEMBER_HEADER]: cert } }).then((r) => r.status);
      check('cert: a key lookup with an expired certificate -> 401, with a good one not', (await keyWith(ended)) === 401 && ![401, 403, 503].includes(await keyWith(a.cert)));
    }
    // The format from before 15.12.26 (43 characters): refused like junk now (the "try later" courtesy is gone).
    const old = await sendWith('c'.repeat(43));
    check('cert: the old format -> 403, like any junk', old.status === 403, JSON.stringify(old));
    check('cert: junk -> 403', (await sendWith('junk')).status === 403);
  }

  // Routing / validation in the Pages Function
  check('bad path -> 404', (await fetch(`${BASE}/inbox/not-a-key/ws`)).status === 404);
  check('static page bypasses Functions', (await fetch(`${BASE}/`)).status === 200);
  // Unknown paths get the 404 page (web/public/404.html), not the app and not the Worker.
  for (const p of ['/wp-login.php', '/.env', '/some/page']) {
    const res = await fetch(`${BASE}${p}`);
    check(`junk path ${p} -> the 404 page`, res.status === 404 && (await res.text()).includes('Nothing here'), String(res.status));
  }
  check('a path next to the API is not the API: /api -> 404', (await fetch(`${BASE}/api`)).status === 404);
  {
    // No Origin, or another site's: refused before the inbox.
    const q = `ts=${Date.now()}&s=${'S'.repeat(86)}&d=${'a'.repeat(22)}`;
    const up = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${WS_BASE}/inbox/${admin.pub}/ws?${q}`, { headers });
        ws.on('unexpected-response', (_req, res) => (res.resume(), resolve(res.statusCode ?? 0)));
        ws.on('open', () => (ws.close(), resolve(101)));
        ws.on('error', () => resolve(0));
      });
    const none = await up({});
    check('WebSocket connect with no Origin -> 403', none === 403, String(none));
    const evil = await up({ Origin: 'https://evil.example' });
    check('WebSocket connect from another site -> 403', evil === 403, String(evil));
  }

  // Auth
  const url = wsUrl(b);
  let bConn = await open(url);
  check('B (member) connects through Pages Function -> DO', bConn.ws.readyState === WebSocket.OPEN);
  await handshakeChecks(b, url, a, bConn);
  check('wrong Origin rejected', (await status(open(wsUrl(b, 'https://evil.example'), 'https://evil.example'))) === '403');
  check('signature from wrong key rejected', (await status(open(wsUrl({ ...b, sign: a.sign })))) === '401');

  // Keepalive answered without waking the DO
  const pong = new Promise<boolean>((r) => {
    const t = setTimeout(() => r(false), 2000);
    bConn.ws.once('message', (d) => { clearTimeout(t); r(d.toString() === 'pong'); });
  });
  bConn.ws.send('ping');
  check('ping -> pong', await pong);

  // Live delivery
  const e1 = envelope(a, b.pub, 'hello from A');
  check('send -> 202', (await post(b.pub, JSON.stringify(e1))) === 202);
  check('B receives live', await bConn.waitFor(1, 3000), `got ${bConn.received.length}`);
  const f0 = fromB64url(bConn.received[0]?.ct ?? '') ?? new Uint8Array();
  const p0 = decodePayload(unpadPlain(f0.subarray(0, Math.max(0, f0.length - AEAD_TAG_BYTES))) ?? new Uint8Array());
  check('payload intact', p0?.t === 'text' && p0.text === 'hello from A');
  check('the envelope is the protocol version with padding, in the smallest size', bConn.received[0]?.v === 5 && f0.length === PAD_MIN_BYTES + AEAD_TAG_BYTES);

  // Duplicate is accepted (202) but not delivered again
  check('duplicate -> 202', (await post(b.pub, JSON.stringify(e1))) === 202);
  // After delivery the app drops duplicates (it remembers ids); the server only
  // guarantees no second copy while a message is still waiting.
  {
    const nb = await open(wsUrl(b), ORIGIN, false); // never acks
    await new Promise((r) => setTimeout(r, 300));
    const before = nb.received.length;
    await close(bConn);
    const ed = envelope(a, b.pub, 'dup while waiting');
    await post(b.pub, JSON.stringify(ed));
    await post(b.pub, JSON.stringify(ed));
    await close(nb);
    const nb2 = await open(wsUrl(b), ORIGIN, false);
    await nb2.waitFor(1, 1500);
    await new Promise((r) => setTimeout(r, 300));
    check('duplicate not stored twice while waiting', nb2.received.filter((e) => e.id === ed.id).length === 1, `before=${before}`);
    nb2.ws.send(JSON.stringify({ t: 'ack', keys: nb2.received.map(ackKey) }));
    await new Promise((r) => setTimeout(r, 300));
    await close(nb2);
    bConn = await open(wsUrl(b));
  }

  // Rejections
  // Another ciphertext of the same (padded) length: only the signature tells.
  const tampered = { ...envelope(a, b.pub, 'x'), ct: envelope(a, b.pub, 'changed').ct };
  check('tampered envelope -> 400', (await post(b.pub, JSON.stringify(tampered))) === 400);
  {
    // Signed and well-formed, but the ciphertext has a length no padded payload has (what an app before padding sent).
    const { sig: _s, ...u } = envelope(a, b.pub, 'x');
    const bare = { ...u, ct: toB64url(encodePayload({ t: 'text', text: 'x', name: 'smoke' })) };
    check('envelope that is not padded -> 400', (await post(b.pub, JSON.stringify({ ...bare, sig: a.sign(envelopeSigningBytes(bare)) }))) === 400);
    const v4 = { ...u, v: 4 };
    check('old v4 (not padded) envelope -> 400', (await post(b.pub, JSON.stringify({ ...v4, sig: a.sign(envelopeSigningBytes(v4)) }))) === 400);
  }
  check('envelope for another inbox -> 400', (await post(a.pub, JSON.stringify(envelope(a, b.pub, 'x')))) === 400);
  {
    const old = { ...envelope(a, b.pub, 'x'), v: 1 };
    const { sig: _s, ...unsignedOld } = old;
    check('old v1 (plaintext) envelope -> 400', (await post(b.pub, JSON.stringify({ ...unsignedOld, sig: a.sign(envelopeSigningBytes(unsignedOld)) }))) === 400);
    // The format before rotating keys: one static key per pair, a nonce, no key fields.
    const v2 = { v: 2, id: toB64url(randomBytes(16)), from: a.pub, to: b.pub, ts: Date.now(), nonce: toB64url(randomBytes(24)), ct: toB64url(utf8('old')), sig: toB64url(randomBytes(64)) };
    check('old v2 (static pair key) envelope -> 400', (await post(b.pub, JSON.stringify(v2))) === 400);
  }
  check('oversize body -> 413', (await post(b.pub, 'x'.repeat(MAX_BATCH_BODY_BYTES + 1))) === 413);
  check('GET on send -> 405', (await fetch(`${BASE}/inbox/${b.pub}/send`)).status === 405);

  // Offline delivery: stored, delivered on reconnect, deleted after ack
  await close(bConn);
  const e2 = envelope(a, b.pub, 'while you were away');
  check('send while offline -> 202', (await post(b.pub, JSON.stringify(e2))) === 202);
  const b2 = await open(wsUrl(b));
  check('stored message delivered on reconnect', await b2.waitFor(1, 3000));
  check('it is the right one', b2.received[0]?.id === e2.id);
  await new Promise((r) => setTimeout(r, 300)); // let the ack land
  await close(b2);
  const b3 = await open(wsUrl(b));
  check('acked message not delivered again', !(await b3.waitFor(1, 1000)));

  // Unacked message survives a reconnect
  await close(b3);
  const e3 = envelope(a, b.pub, 'ack me later');
  await post(b.pub, JSON.stringify(e3));
  const b4 = await open(wsUrl(b), ORIGIN, false);
  check('unacked message delivered', await b4.waitFor(1, 3000));
  await close(b4);
  const b5 = await open(wsUrl(b));
  check('unacked message delivered again', await b5.waitFor(1, 3000));
  await close(b5);

  // ---------- Contacts: strangers, accept, block ----------
  const b6 = await open(wsUrl(b));
  b6.ws.send(JSON.stringify({ t: 'contacts', accepted: [a.pub], blocked: [] }));
  await new Promise((r) => setTimeout(r, 300));
  const fromAdmin = (text: string) => post(b.pub, JSON.stringify(envelope(admin, b.pub, text)), admin.cert);
  for (let i = 0; i < MAX_STRANGER_MESSAGES + 2; i++) await fromAdmin(`stranger ${i}`);
  await b6.waitFor(MAX_STRANGER_MESSAGES + 2, 2000);
  check(`stranger capped at ${MAX_STRANGER_MESSAGES} messages`, b6.received.length === MAX_STRANGER_MESSAGES, `got ${b6.received.length}`);
  b6.received.length = 0;
  check('accepted contact (A) still delivered', (await post(b.pub, JSON.stringify(envelope(a, b.pub, 'friend')))) === 202 && (await b6.waitFor(1, 2000)));
  b6.received.length = 0;
  b6.ws.send(JSON.stringify({ t: 'contact', pub: admin.pub, state: 'accepted' }));
  await new Promise((r) => setTimeout(r, 300));
  await fromAdmin('now accepted');
  check('after accept, stranger limit lifted', await b6.waitFor(1, 2000));
  b6.received.length = 0;
  b6.ws.send(JSON.stringify({ t: 'contact', pub: admin.pub, state: 'blocked' }));
  await new Promise((r) => setTimeout(r, 300));
  check('blocked sender still gets 202', (await fromAdmin('blocked?')) === 202);
  check('blocked sender not delivered', !(await b6.waitFor(1, 1000)));
  b6.ws.send(JSON.stringify({ t: 'contact', pub: admin.pub, state: null }));
  await new Promise((r) => setTimeout(r, 300));
  await fromAdmin('stranger again');
  check('removed contact is a stranger again (fresh count)', await b6.waitFor(1, 2000));
  b6.ws.send(JSON.stringify({ t: 'contact', pub: 'bad', state: 'accepted' }));
  const closed = await new Promise<number>((r) => b6.ws.once('close', (c) => r(c)));
  check('malformed contact frame closes socket', closed === 1008, String(closed));

  // ---------- Phase 5: limits, members, removal, self delete ----------
  const signedReq = (u: User, action: 'members' | 'remove' | 'delete', fields: string[]) => {
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    return { by: u.pub, ts, nonce, sig: u.sign(adminSigningBytes(SK, action, fields, ts, nonce)) };
  };
  {
    // What an account signs names the server it is for: this server takes only what names its own key.
    const other = toB64url(randomBytes(32));
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    const forOther = await api('members', { by: admin.pub, ts, nonce, sig: admin.sign(adminSigningBytes(other, 'members', [], ts, nonce)) });
    check('a signed action that names another server\u2019s key is not taken (401)', forOther.status === 401, String(forOther.status));
    check('the same action, signed for this server, is (200)', (await api('members', signedReq(admin, 'members', []))).status === 200);
    const stray = user();
    const invS = await makeInvite(admin);
    const jts = Date.now();
    const js = await api('join', { kind: 'invite', secret: invS.token, pub: stray.pub, ts: jts, sig: stray.sign(joinSigningBytes(other, 'invite', invS.token, stray.pub, jts)) });
    check('a join signed for another server\u2019s key is not taken (401), and the invite is still good', js.status === 401 && (await api('join', joinBody(stray, 'invite', invS.token))).status === 200, String(js.status));
    await api('remove', { ...signedReq(admin, 'remove', [stray.pub]), target: stray.pub });
    const cts = Date.now();
    const cr = await fetch(`${BASE}/inbox/${admin.pub}/cert`, { headers: { Origin: ORIGIN, [H_TS]: String(cts), [H_SIG]: admin.sign(certGetSigningBytes(other, admin.pub, cts)) } });
    check('a request for a certificate signed for another server\u2019s key is not taken (401)', cr.status === 401, String(cr.status));
  }
  {
    // Two joins at once: one invite makes one member, and one key joining twice gets the same answer twice.
    const [p, q] = [user(), user()];
    const inv = await makeInvite(admin);
    const both = await Promise.all([api('join', joinBody(p, 'invite', inv.token)), api('join', joinBody(q, 'invite', inv.token))]);
    const codes = both.map((r) => r.status).sort().join(',');
    check('two keys with one invite at the same moment: one joins, one is refused', codes === '200,403', codes);
    const twice = user();
    const inv2 = await makeInvite(admin);
    const same = await Promise.all([api('join', joinBody(twice, 'invite', inv2.token)), api('join', joinBody(twice, 'invite', inv2.token))]);
    const list = (await api('members', signedReq(admin, 'members', []))).json?.members ?? [];
    check('one key joining twice at the same moment: both answered 200, one member', same.every((r) => r.status === 200 && r.json?.cert) && list.filter((m: { pub: string }) => m.pub === twice.pub).length === 1, same.map((r) => r.status).join(','));
    for (const u of [p, q, twice]) await api('remove', { ...signedReq(admin, 'remove', [u.pub]), target: u.pub });
  }
  const c = user();
  const invC = await makeInvite(admin);
  const jc = await api('join', joinBody(c, 'invite', invC.token));
  c.cert = jc.json?.cert ?? '';
  check('C joins', jc.status === 200);

  // In parallel: with hold-and-forward each send may wait up to 1.5 s for acks,
  // and a sequential burst would cross a minute boundary (fixed windows).
  await earlyInMinute();
  const burstAll = await Promise.all(
    Array.from({ length: RATE_PER_MINUTE + 5 }, (_, i) =>
      postWait(admin.pub, JSON.stringify(envelope(c, admin.pub, `burst ${i}`)), c.cert),
    ),
  );
  const burst = burstAll.map((r) => r.status);
  const got429 = burst.includes(429);
  check(`rate limit: >${RATE_PER_MINUTE}/min from one sender -> 429`, got429);
  // The server tells an app to back off (shared/src/wait.ts): the limit counts in whole minutes, so until the next one.
  const fast = burstAll.filter((r) => r.status === 429);
  check('rate limit: the 429 says to wait for the next minute (Retry-After, 1 to 60 s)', fast.length > 0 && fast.every((r) => toNextMinute(r.wait)), fast[0]?.wait ?? 'none');
  check('...and what was taken says nothing about waiting', burstAll.filter((r) => r.status === 202).every((r) => r.wait === null));
  {
    // Several envelopes in one request: the statuses are in the body, the wait on the answer.
    const res = await fetch(`${BASE}/inbox/${admin.pub}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, [MEMBER_HEADER]: c.cert },
      body: JSON.stringify([envelope(c, admin.pub, 'batch 1'), envelope(c, admin.pub, 'batch 2')]),
    });
    const s = ((await res.json().catch(() => null)) as { s?: number[] } | null)?.s ?? [];
    // (Skipped if the minute turned in between: then they were simply taken.)
    check('rate limit: a batch over the limit carries the wait too', !s.includes(429) || toNextMinute(res.headers.get(WAIT_HEADER)), `${s.join()} ${res.headers.get(WAIT_HEADER)}`);
  }

  const membersReq = signedReq(admin, 'members', []);
  const ml = await api('members', membersReq);
  const pubs: string[] = (ml.json?.members ?? []).map((m: { pub: string }) => m.pub);
  check('admin lists members', ml.status === 200 && pubs.includes(a.pub) && pubs.includes(c.pub));
  check('replayed signed request refused', (await api('members', membersReq)).status === 401);
  check('non-admin cannot list members', (await api('members', signedReq(a, 'members', []))).status === 403);
  check('admin cannot delete own account', (await api('delete', signedReq(admin, 'delete', [admin.pub]))).status === 409);

  const invByC = await makeInvite(c);
  check('member C creates an invite', invByC.status === 201);
  // A's inbox now remembers C as a member (kept for a day)...
  const beforeRm = envelope(c, a.pub, 'before removal');
  await post(a.pub, JSON.stringify(beforeRm), c.cert);
  const cConn = await open(wsUrl(c));
  const cClosed = new Promise<number>((r) => cConn.ws.once('close', (code) => r(code)));
  const rm = await api('remove', { ...signedReq(admin, 'remove', [c.pub]), target: c.pub });
  check('admin removes C -> 204', rm.status === 204, String(rm.status));
  check("removed member's open socket closed with 4001", (await cClosed) === 4001);
  check('removed member cannot open inbox', (await status(open(wsUrl(c)))) === '401');
  check("removed member's open invite no longer works", (await api('join', joinBody(user(), 'invite', invByC.token))).status === 403);
  const fresh = user();
  const invF = await makeInvite(admin);
  fresh.cert = (await api('join', joinBody(fresh, 'invite', invF.token))).json?.cert ?? '';
  {
    // Same answer as for anyone (202), but nothing arrives.
    const st = await post(fresh.pub, JSON.stringify(envelope(c, fresh.pub, 'x')), c.cert);
    const fc = await open(wsUrl(fresh));
    const got = await fc.waitFor(1, 800);
    check('removed member: usual answer, nothing delivered', st === 202 && !got, `${st}/${got}`);
    await close(fc);
  }
  {
    // ...and forgets it the moment C is removed (the registry tells every inbox).
    const afterRm = envelope(c, a.pub, 'after removal');
    const st = await post(a.pub, JSON.stringify(afterRm), c.cert);
    const as = await open(wsUrl(a));
    await as.waitFor(50, 800);
    const ids = as.received.map((e) => e.id);
    check('inbox that knew C drops C at once after removal', st === 202 && ids.includes(beforeRm.id) && !ids.includes(afterRm.id), `${st}/${ids.includes(beforeRm.id)}/${ids.includes(afterRm.id)}`);
    await close(as);
  }
  const invC2 = await makeInvite(admin);
  check('removed key cannot rejoin', (await api('join', joinBody(c, 'invite', invC2.token))).status === 403);
  check('remove non-member -> 404', (await api('remove', { ...signedReq(admin, 'remove', [c.pub]), target: c.pub })).status === 404);
  {
    // A removed member gets no new certificate: the inbox that would hand it out is gone.
    const ts = Date.now();
    const r = await fetch(`${BASE}/inbox/${c.pub}/cert`, { headers: { Origin: ORIGIN, [H_TS]: String(ts), [H_SIG]: c.sign(certGetSigningBytes(SK, c.pub, ts)) } });
    check('removed member: no new certificate (404), so the last one runs out within 7 days', r.status === 404, String(r.status));
    check('removed member: cannot connect either (where a hello would carry one)', (await status(open(wsUrl(c)))) === '401');
  }

  const del = await api('delete', signedReq(fresh, 'delete', [fresh.pub]));
  check('member deletes own account -> 204', del.status === 204);
  check('deleted account cannot open inbox', (await status(open(wsUrl(fresh)))) === '401');
  check('signed delete for someone else refused', (await api('delete', { ...signedReq(a, 'delete', [b.pub]), by: b.pub })).status === 401);

  // ---------- Review fixes ----------
  {
    const hash = toB64url(randomBytes(32));
    const ts = Date.now();
    const bad = { hash, ts, nonce: toB64url(randomBytes(16)), sig: toB64url(randomBytes(64)) };
    const r1 = (await api('invite', { ...bad, by: admin.pub })).status;
    const r2 = (await api('invite', { ...bad, by: a.pub })).status;
    check('bad invite signature: same answer for admin and non-admin', r1 === 401 && r2 === 401, `${r1}/${r2}`);
  }
  {
    // Deleting a request must not hand the stranger fresh messages.
    const x = user();
    const invX = await makeInvite(admin);
    x.cert = (await api('join', joinBody(x, 'invite', invX.token))).json?.cert ?? '';
    const bx = await open(wsUrl(b));
    bx.ws.send(JSON.stringify({ t: 'contacts', accepted: [a.pub], blocked: [] }));
    await new Promise((r) => setTimeout(r, 300));
    for (let i = 0; i < MAX_STRANGER_MESSAGES; i++) await post(b.pub, JSON.stringify(envelope(x, b.pub, `x${i}`)), x.cert);
    await bx.waitFor(MAX_STRANGER_MESSAGES, 2000);
    bx.received.length = 0;
    bx.ws.send(JSON.stringify({ t: 'contact', pub: x.pub, state: null }));
    await new Promise((r) => setTimeout(r, 300));
    await post(b.pub, JSON.stringify(envelope(x, b.pub, 'after delete')), x.cert);
    check('deleted request: stranger still capped', !(await bx.waitFor(1, 1000)));
    await close(bx);
  }
  // ---------- Media blobs ----------
  {
    const blobId = toB64url(randomBytes(16));
    const put = async (from: User, to: string, id: string, idx: number, n: number, body: Uint8Array, opts: { badSig?: boolean } = {}) => {
      const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
      const ts = Date.now();
      const sig = (opts.badSig ? admin : from).sign(blobPutSigningBytes(to, id, idx, n, ts, hash));
      const res = await fetch(`${BASE}/inbox/${to}/blob/${id}/${idx}?n=${n}`, {
        method: 'PUT',
        headers: { [H_FROM]: from.pub, [H_TS]: String(ts), [H_SIG]: sig, [MEMBER_HEADER]: from.cert },
        body,
      });
      await res.arrayBuffer();
      return res.status;
    };
    const get = async (owner: User, signer: User, id: string, idx: number) => {
      const ts = Date.now();
      const nonce = toB64url(randomBytes(16));
      const res = await fetch(`${BASE}/inbox/${owner.pub}/blob/${id}/${idx}`, {
        headers: { [H_TS]: String(ts), [H_NONCE]: nonce, [H_SIG]: signer.sign(blobGetSigningBytes(owner.pub, id, idx, ts, nonce)) },
      });
      return { status: res.status, body: new Uint8Array(await res.arrayBuffer()) };
    };
    const chunk = randomBytes(1000);
    check('member uploads chunk -> 202', (await put(a, b.pub, blobId, 0, 2, chunk)) === 202);
    const g = await get(b, b, blobId, 0);
    check('owner downloads same bytes', g.status === 200 && Buffer.from(g.body).equals(Buffer.from(chunk)));
    check('someone else cannot download', (await get(b, a, blobId, 0)).status === 401);
    check('upload with wrong signature -> 401', (await put(a, b.pub, blobId, 1, 2, chunk, { badSig: true })) === 401);
    check('index beyond count -> 400', (await put(a, b.pub, blobId, 2, 2, chunk)) === 400);
    check('oversize chunk -> 413', (await put(a, b.pub, blobId, 1, 2, new Uint8Array(MAX_CHUNK_BODY + 1))) === 413);
    check('other sender cannot overwrite the file', (await put(admin, b.pub, blobId, 1, 2, chunk)) === 202 && (await get(b, b, blobId, 1)).status === 404);
    {
      // admin is a stranger to b: one photo's worth (2 MB), not more.
      const sid = toB64url(randomBytes(16));
      const big = new Uint8Array(MAX_CHUNK_BODY - 16).fill(7); // random fill is capped at 64 KB
      const first = await put(admin, b.pub, sid, 0, 2, big);
      const second = await put(admin, b.pub, sid, 1, 2, big);
      check('stranger file budget: 1.5 MB ok, 3 MB refused', first === 202 && second === 429, `${first}/${second}`);
    }
    const bw = await open(wsUrl(b));
    bw.ws.send(JSON.stringify({ t: 'blobdone', id: blobId, by: admin.pub }));
    bw.ws.send(JSON.stringify({ t: 'blobdone', id: blobId, by: b.pub }));
    bw.ws.send(JSON.stringify({ t: 'blobdone', id: blobId }));
    await new Promise((r) => setTimeout(r, 300));
    check('blobdone that names another uploader, or none (an app from before), lets nothing go', (await get(b, b, blobId, 0)).status === 200);
    bw.ws.send(JSON.stringify({ t: 'blobdone', id: blobId, by: a.pub }));
    await new Promise((r) => setTimeout(r, 300));
    check('blobdone deletes the file (the socket stayed open after the one without an uploader)', (await get(b, b, blobId, 0)).status === 404);
    bw.ws.send(JSON.stringify({ t: 'contact', pub: a.pub, state: 'blocked' }));
    await new Promise((r) => setTimeout(r, 300));
    const blocked = toB64url(randomBytes(16));
    check('blocked sender upload -> 202 but not stored', (await put(a, b.pub, blocked, 0, 1, chunk)) === 202 && (await get(b, b, blocked, 0)).status === 404);
    bw.ws.send(JSON.stringify({ t: 'contact', pub: a.pub, state: 'accepted' }));
    await new Promise((r) => setTimeout(r, 300));
    await close(bw);
  }
  // ---------- Devices, push, link drop ----------
  {
    const m = user();
    const invM = await makeInvite(admin);
    m.cert = (await api('join', joinBody(m, 'invite', invM.token))).json?.cert ?? '';
    const devA = toB64url(randomBytes(16));
    const devB = toB64url(randomBytes(16));
    const openDev = async (dev: string) => {
      const c = await open(wsUrl(m, ORIGIN, dev), ORIGIN, false);
      return { c, hello: c.hello };
    };
    // Note: `open` collects 'msgs' frames; the hello comes once the challenge is answered.
    const A = await openDev(devA);
    check('hello frame lists device and push key', A.hello?.t === 'hello' && A.hello.device === devA && typeof A.hello.vapid === 'string' && A.hello.vapid.length === 87);
    check('hello: this device is connected now, and how long until the server forgets an idle one', A.hello?.devices?.length === 1 && A.hello.devices[0].on === true && Number.isInteger(A.hello.forgetDays) && A.hello.forgetDays >= 3 && A.hello.forgetDays <= 90, JSON.stringify(A.hello?.forgetDays));
    // A device that connects is told to my other open devices (their list is from their own connect).
    const devSeen: any[] = [];
    A.c.ws.on('message', (d) => {
      try { const f = JSON.parse(d.toString()); if (f.t === 'devseen') devSeen.push(f); } catch { /* a ping answer */ }
    });
    const B = await openDev(devB);
    check('second device registered', B.hello?.devices?.length === 2);
    check('hello: both devices are connected now', B.hello?.devices?.every((d: any) => d.on === true) === true);
    await new Promise((r) => setTimeout(r, 300));
    check('the first device is told that the new one connected', devSeen.length === 1 && devSeen[0].id === devB && Math.abs(devSeen[0].seen - Date.now()) < 60_000, JSON.stringify(devSeen));
    await post(m.pub, JSON.stringify(envelope(a, m.pub, 'to both devices')));
    check('both devices get the message', (await A.c.waitFor(1, 2000)) && (await B.c.waitFor(1, 2000)));
    const env0 = A.c.received[0];
    A.c.ws.send(JSON.stringify({ t: 'ack', keys: [ackKey(env0)] }));
    await new Promise((r) => setTimeout(r, 300));
    await close(B.c);
    await new Promise((r) => setTimeout(r, 300));
    {
      // A second tab of the first device: the device that just closed is listed as not connected.
      const tab = await openDev(devA);
      const on = (id: string) => tab.hello?.devices?.find((d: any) => d.id === id)?.on;
      check('hello: a device that is not connected is listed so', on(devA) === true && on(devB) === false, JSON.stringify(tab.hello?.devices));
      await close(tab.c);
    }
    const B2 = await openDev(devB);
    await new Promise((r) => setTimeout(r, 500));
    // "Last seen" is written once a day at most, so the list in a hello can be a day old: every connect is told, from memory.
    check('a device that comes back is told to my other open devices again, with the time (every connect; nothing is written for it)', devSeen.length === 2 && devSeen[1].id === devB && Math.abs(devSeen[1].seen - Date.now()) < 5000, JSON.stringify(devSeen));
    check('...and not to the device itself (a second tab of it connected in between)', devSeen.every((f) => f.id === devB));
    check('message kept until every device acked', B2.c.received.some((e) => e.id === env0.id));
    B2.c.ws.send(JSON.stringify({ t: 'ack', keys: [ackKey(env0)] }));
    await new Promise((r) => setTimeout(r, 300));

    // Sync copy over the socket: answered, delivered to the other device, not echoed back.
    {
      const selfEnv = envelope(m, m.pub, 'sync copy');
      const seenA = A.c.received.length;
      const answer = new Promise<any>((r) => {
        const t = setTimeout(() => r(null), 3000);
        const h = (d: unknown) => {
          const f = JSON.parse(String(d));
          if (f.t !== 'sent') return;
          clearTimeout(t);
          A.c.ws.off('message', h);
          r(f);
        };
        A.c.ws.on('message', h);
      });
      A.c.ws.send(JSON.stringify({ t: 'self', env: selfEnv }));
      const got = await answer;
      check('self frame answered 202', got?.s === 202 && got.id === selfEnv.id, JSON.stringify(got));
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !B2.c.received.some((e) => e.id === selfEnv.id)) await new Promise((r) => setTimeout(r, 50));
      check('self copy reaches the other device', B2.c.received.some((e) => e.id === selfEnv.id));
      await new Promise((r) => setTimeout(r, 300));
      check('self copy not echoed to the sending device', !A.c.received.slice(seenA).some((e) => e.id === selfEnv.id));
      B2.c.ws.send(JSON.stringify({ t: 'ack', keys: [{ from: selfEnv.from, id: selfEnv.id }] }));
      // A star (payload "star"): the same way, to my other device only, as long as a short text.
      const starId = toB64url(randomBytes(16));
      const star: Payload = { t: 'star', stars: [{ p: a.pub, id: starId, at: Date.now(), on: true }] };
      const starEnv = envelope(m, m.pub, '', undefined, star);
      A.c.ws.send(JSON.stringify({ t: 'self', env: starEnv }));
      const until = Date.now() + 2000;
      while (Date.now() < until && !B2.c.received.some((e) => e.id === starEnv.id)) await new Promise((r) => setTimeout(r, 50));
      const starGot = payloadOf(B2.c.received.find((e) => e.id === starEnv.id));
      check('a star reaches my other device, and reads there as it was set', starGot?.t === 'star' && starGot.stars.length === 1 && starGot.stars[0].id === starId && starGot.stars[0].on === true, JSON.stringify(starGot));
      check('a star is as long as a short text: its size tells nothing', starEnv.ct.length === selfEnv.ct.length);
      check('the star is not echoed to the device that set it', !A.c.received.some((e) => e.id === starEnv.id));
      B2.c.ws.send(JSON.stringify({ t: 'ack', keys: [{ from: starEnv.from, id: starEnv.id }] }));
      // Any emoji as a reaction: for a 1:1 chat and for a group (`g`), through the server and read back; what is not one emoji is refused when read.
      // (Sent as this account's own copies: the server reads no payload, and nobody's count of messages from a stranger grows.)
      const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
      const toned = String.fromCodePoint(0x1f9d1, 0x1f3fd, 0x200d, 0x1f680);
      const r1 = envelope(m, m.pub, '', undefined, { t: 'react', id: starId, e: family });
      const r2 = envelope(m, m.pub, '', undefined, { t: 'react', id: starId, e: toned, g: toB64url(randomBytes(16)) });
      const r3 = envelope(m, m.pub, '', undefined, { t: 'react', id: starId, e: 'ok' });
      for (const e of [r1, r2, r3]) A.c.ws.send(JSON.stringify({ t: 'self', env: e }));
      const until2 = Date.now() + 2000;
      while (Date.now() < until2 && !B2.c.received.some((e) => e.id === r3.id)) await new Promise((r) => setTimeout(r, 50));
      const p1 = payloadOf(B2.c.received.find((e) => e.id === r1.id));
      const p2 = payloadOf(B2.c.received.find((e) => e.id === r2.id));
      check('a reaction with an emoji that is not one of the six arrives (1:1)', p1?.t === 'react' && p1.e === family, JSON.stringify(p1));
      check('...and in a group', p2?.t === 'react' && p2.e === toned && typeof p2.g === 'string', JSON.stringify(p2));
      check('a "reaction" that is a word arrives and is refused by the app that reads it', B2.c.received.some((e) => e.id === r3.id) && payloadOf(B2.c.received.find((e) => e.id === r3.id)) === null);
      B2.c.ws.send(JSON.stringify({ t: 'ack', keys: [r1, r2, r3].map((e) => ({ from: e.from, id: e.id })) }));
      await new Promise((r) => setTimeout(r, 300));
      const forged = envelope(a, a.pub, 'not mine');
      A.c.ws.send(JSON.stringify({ t: 'self', env: forged }));
      await new Promise((r) => setTimeout(r, 300));
      check('self frame from another key is not delivered', !B2.c.received.some((e) => e.id === forged.id));
    }
    // Several envelopes in one POST: per-envelope answers, delivered in order.
    {
      const e1 = envelope(a, m.pub, 'batch 1');
      const e2 = envelope(a, m.pub, 'batch 2');
      const r = await fetch(`${BASE}/inbox/${m.pub}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, [MEMBER_HEADER]: a.cert },
        body: JSON.stringify([e1, e2]),
      });
      const j = (await r.json().catch(() => null)) as { s?: number[] } | null;
      check('batch POST answers per envelope', r.status === 200 && JSON.stringify(j?.s) === '[202,202]', `${r.status} ${JSON.stringify(j)}`);
      const deadline = Date.now() + 3000;
      const ids = () => B2.c.received.map((e) => e.id);
      while (Date.now() < deadline && !ids().includes(e2.id)) await new Promise((r) => setTimeout(r, 50));
      check('batch delivered in order', ids().indexOf(e1.id) >= 0 && ids().indexOf(e1.id) < ids().indexOf(e2.id));
      const mixed = await fetch(`${BASE}/inbox/${m.pub}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, [MEMBER_HEADER]: a.cert },
        body: JSON.stringify([envelope(a, m.pub, 'x'), envelope(b, m.pub, 'y')]),
      });
      check('batch from two senders refused', mixed.status === 400);
      B2.c.ws.send(JSON.stringify({ t: 'ack', keys: [e1, e2].map((e) => ({ from: e.from, id: e.id })) }));
      A.c.ws.send(JSON.stringify({ t: 'ack', keys: [e1, e2].map((e) => ({ from: e.from, id: e.id })) }));
      await new Promise((r) => setTimeout(r, 300));
    }
    check('socket without device id refused', (await status(open(wsUrl(m).replace(/&d=[^&]*$/, '')))) === '400');
    await close(A.c);
    const A2 = await openDev(devA);
    await new Promise((r) => setTimeout(r, 500));
    check('gone after all devices acked', !A2.c.received.some((e) => e.id === env0.id));

    // Push to a local fake push service (DEV_MODE allows 127.0.0.1).
    const http = await import('node:http');
    const hits: { auth: string; ttl: string; enc: string; topic: string; body: Uint8Array }[] = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        hits.push({
          auth: String(req.headers.authorization ?? ''),
          ttl: String(req.headers.ttl ?? ''),
          enc: String(req.headers['content-encoding'] ?? ''),
          topic: String(req.headers.topic ?? ''),
          body: new Uint8Array(Buffer.concat(chunks)),
        });
        res.statusCode = 201;
        res.end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    // What a browser's subscription has: a P-256 key pair and a 16-byte secret. The inbox gets the public half.
    const subKeys = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const sub = { p256dh: new Uint8Array(await crypto.subtle.exportKey('raw', subKeys.publicKey)), auth: randomBytes(16) };
    const subFrame = { p256dh: toB64url(sub.p256dh), auth: toB64url(sub.auth) };
    B2.c.ws.send(JSON.stringify({ t: 'push', endpoint: `http://127.0.0.1:${port}/push/devB`, ...subFrame }));
    await new Promise((r) => setTimeout(r, 300));
    await close(B2.c); // device B is now "closed": should get pushes
    const pushPost = (text: string, push: string) =>
      fetch(`${BASE}/inbox/${m.pub}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: a.cert, 'Cha7-Push': push },
        body: JSON.stringify(envelope(a, m.pub, text)),
      }).then((r) => r.status);
    await pushPost('receipt-like, no push', '0');
    await new Promise((r) => setTimeout(r, 800));
    check('no push for messages not marked for push', hits.length === 0);
    await pushPost('wake up', '1');
    await new Promise((r) => setTimeout(r, 1500));
    check('closed device gets one push', hits.length === 1, String(hits.length));
    const opened = async (h: (typeof hits)[number] | undefined) =>
      h ? decryptPush(h.body, subKeys.privateKey, sub).then((b) => new TextDecoder().decode(b), (e: unknown) => `could not decrypt: ${e instanceof Error ? e.message : e}`) : '';
    const msgText = await opened(hits[0]);
    check('a message push opens with the subscription keys and says only {"t":"msg"}', msgText === MESSAGE_PAYLOAD && MESSAGE_PAYLOAD === '{"t":"msg"}', msgText);
    check('message push: aes128gcm, kept for a day, its own topic', hits[0]?.enc === 'aes128gcm' && hits[0].ttl === '86400' && hits[0].topic === 'cha7-new');
    const auth = hits[0]?.auth ?? '';
    const jwt = /t=([^,]+)/.exec(auth)?.[1] ?? '';
    const k = /k=([A-Za-z0-9_-]+)/.exec(auth)?.[1] ?? '';
    let jwtOk = false;
    let contact: unknown;
    try {
      const [h, b, sg] = jwt.split('.');
      const key = await crypto.subtle.importKey('raw', Buffer.from(k, 'base64url'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      jwtOk = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(sg, 'base64url'), Buffer.from(`${h}.${b}`));
      const claims = JSON.parse(Buffer.from(b, 'base64url').toString());
      jwtOk &&= claims.aud === `http://127.0.0.1:${port}` && claims.exp > Date.now() / 1000;
      contact = claims.sub;
    } catch {
      jwtOk = false;
    }
    check('push carries a valid VAPID signature', jwtOk && k === A.hello.vapid);
    // The contact is the address the device subscribed from (kept with its subscription), not a fixed one.
    check('push names the address the device subscribed from as contact', contact === ORIGIN, String(contact));
    await pushPost('again soon', '1');
    await new Promise((r) => setTimeout(r, 1000));
    check('pushes throttled per device', hits.length === 1);
    check('open device gets no push (only B was pushed)', hits.length === 1);

    // ---------- A call ringing: a push of its own ----------
    const markedPost = (from: User, body: unknown, mark = PUSH_RING) =>
      fetch(`${BASE}/inbox/${m.pub}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: from.cert, [PUSH_HEADER]: mark },
        body: JSON.stringify(body),
      }).then(async (r) => (await r.arrayBuffer(), r.status));
    const payloads = () => hits.filter((h) => h.topic === 'cha7-call').length;
    // Not from a stranger: a ring is only for an accepted contact. (Marked so, it is pushed as a message, and that was just done.)
    await markedPost(a, envelope(a, m.pub, 'call offer from a stranger'));
    await new Promise((r) => setTimeout(r, 800));
    check('a call from someone not accepted rings nowhere', hits.length === 1, String(hits.length));
    A2.c.ws.send(JSON.stringify({ t: 'contact', pub: a.pub, state: 'accepted' }));
    await new Promise((r) => setTimeout(r, 300));
    check('a call offer is taken like any message', (await markedPost(a, envelope(a, m.pub, 'call offer'))) === 202);
    await new Promise((r) => setTimeout(r, 1500));
    const ringHit = hits.find((h) => h.topic === 'cha7-call');
    check('closed device gets a ring push, at once (not held back by the push before)', hits.length === 2 && !!ringHit, String(hits.length));
    const ringText = await opened(ringHit);
    check('the payload opens with the subscription keys and says only {"t":"call"}', ringText === RING_PAYLOAD && RING_PAYLOAD === '{"t":"call"}', ringText);
    check('ring push: aes128gcm, a TTL of the ringing time, its own topic, VAPID as usual', ringHit?.enc === 'aes128gcm' && ringHit.ttl === '60' && ringHit.topic === 'cha7-call' && /^vapid t=/.test(ringHit.auth));
    check('no caller key and no message text in the request', !!ringHit && !Buffer.from(ringHit.body).includes(Buffer.from(a.pub)) && !Buffer.from(ringHit.body).includes(Buffer.from('call')));
    // The call is over: the device it rang on is told, once.
    await markedPost(b, envelope(b, m.pub, 'over, from someone who never rang'), PUSH_OVER);
    await new Promise((r) => setTimeout(r, 800));
    check('"over" from someone who did not ring pushes nothing', hits.length === 2, String(hits.length));
    await markedPost(a, envelope(a, m.pub, 'over'), PUSH_OVER);
    await new Promise((r) => setTimeout(r, 1000));
    const overText = await opened(hits[2]);
    check('the device that rang is told the call is over', hits.length === 3 && overText === OVER_PAYLOAD && OVER_PAYLOAD === '{"t":"over"}', `${hits.length} ${overText}`);
    check('that push replaces the ring if it still waits: same topic and TTL', hits[2]?.topic === 'cha7-call' && hits[2].ttl === '60');
    await markedPost(a, envelope(a, m.pub, 'over again'), PUSH_OVER);
    await new Promise((r) => setTimeout(r, 800));
    check('only once', hits.length === 3, String(hits.length));
    // Answered or declined on another device of mine: that one says it.
    await markedPost(a, envelope(a, m.pub, 'second call'));
    await markedPost(m, envelope(m, m.pub, 'answered here'), PUSH_OVER);
    await new Promise((r) => setTimeout(r, 1500));
    check('my own other device ends the ringing too, after the ring itself', hits.length === 5 && (await opened(hits[3])) === RING_PAYLOAD && (await opened(hits[4])) === OVER_PAYLOAD, String(hits.length));
    await markedPost(a, [envelope(a, m.pub, 'one'), envelope(a, m.pub, 'two')]);
    await new Promise((r) => setTimeout(r, 800));
    // (Pushed as a message, if the last one is 15 s ago by now.)
    check('several envelopes marked as a call do not ring', payloads() === 4 && hits.filter((h) => h.topic === 'cha7-new').length <= 2, `${payloads()} / ${hits.length}`);
    // At most 4 rings a minute from one sender (2 so far, and 2 pushes that say "over"). 6 more: some must be refused, unless a new
    // minute begins right inside this burst (fixed windows).
    for (let i = 0; i < 6; i++) await markedPost(a, envelope(a, m.pub, `ring ${i}`));
    await new Promise((r) => setTimeout(r, 1500));
    check('rings from one sender are limited per minute', payloads() >= 6 && payloads() < 10, String(payloads()));
    srv.close();
    const errFrame = new Promise<string>((r) => {
      const t = setTimeout(() => r(''), 1500);
      A2.c.ws.on('message', (d) => {
        const f = JSON.parse(d.toString());
        if (f.t === 'error') { clearTimeout(t); r(f.code); }
      });
    });
    A2.c.ws.send(JSON.stringify({ t: 'push', endpoint: 'https://evil.example/push', ...subFrame }));
    check('push endpoint outside push services refused', (await errFrame) === 'push-endpoint');
    const B3 = await openDev(devB);
    const b3Closed = new Promise<number>((r) => B3.c.ws.once('close', (code) => r(code)));
    // The signed statement the forgotten device asks to see (it wipes itself only for that).
    const proofOk = (f: any) =>
      f?.t === 'unlinked' && f.id === devB && ed25519.verify(fromB64url(f.sig)!, unlinkSigningBytes(m.pub, devB, f.ts), fromB64url(m.pub)!, { zip215: false });
    let b3Proof = false;
    B3.c.ws.on('message', (d) => {
      try { if (proofOk(JSON.parse(d.toString()))) b3Proof = true; } catch { /* a ping answer */ }
    });
    // Without the account's signature nothing is forgotten.
    A2.c.ws.send(JSON.stringify({ t: 'unlink', id: devB, ts: Date.now(), sig: m.sign(unlinkSigningBytes(m.pub, devA, Date.now())) }));
    await new Promise((r) => setTimeout(r, 300));
    check('an unlink without a valid signed statement forgets nothing', B3.c.ws.readyState === WebSocket.OPEN);
    const unlinkTs = Date.now();
    A2.c.ws.send(JSON.stringify({ t: 'unlink', id: devB, ts: unlinkTs, sig: m.sign(unlinkSigningBytes(m.pub, devB, unlinkTs)) }));
    await new Promise((r) => setTimeout(r, 300));
    await close(A2.c);
    const A3 = await openDev(devA);
    check('unlinked device removed from the list', A3.hello?.devices?.length === 1);
    check("forgotten device's open socket is closed (4003)", (await b3Closed) === 4003);
    check('and it was shown the signed statement first', b3Proof);
    // It can't come back as a new device of this inbox: turned away with 4003, nothing written.
    let backProof = false;
    const backCode = await new Promise<number>((r) => {
      // (It is told only once it has shown the account key: the challenge is answered first.)
      const ws = new WebSocket(wsUrl(m, ORIGIN, devB), { origin: ORIGIN });
      ws.on('message', (d) => {
        const a = authAnswer(d.toString(), m, ORIGIN, devB);
        if (a) return ws.send(a);
        try { if (proofOk(JSON.parse(d.toString()))) backProof = true; } catch { /* not JSON */ }
      });
      const t = setTimeout(() => r(0), 3000);
      ws.on('close', (code) => { clearTimeout(t); r(code); });
      ws.on('error', () => {});
    });
    check('forgotten device reconnecting is turned away (4003)', backCode === 4003, String(backCode));
    check('and shown the signed statement again', backProof);
    // "Log out this device": a device asks for itself to be forgotten.
    const devD = toB64url(randomBytes(16));
    const D1 = await openDev(devD);
    const outNote = new Promise<any>((r) => {
      const t = setTimeout(() => r(null), 2000);
      D1.c.ws.on('message', (d) => {
        try { const f = JSON.parse(d.toString()); if (f.t === 'unlinked') { clearTimeout(t); r(f); } } catch { /* a ping answer */ }
      });
    });
    const outCode = new Promise<number>((r) => { const t = setTimeout(() => r(0), 3000); D1.c.ws.once('close', (code) => { clearTimeout(t); r(code); }); });
    D1.c.ws.send(JSON.stringify({ t: 'unlink', id: devD, ts: Date.now(), sig: m.sign(unlinkSigningBytes(m.pub, devA, Date.now())) }));
    await new Promise((r) => setTimeout(r, 300));
    check('log out: without a valid statement the device stays', D1.c.ws.readyState === WebSocket.OPEN);
    const outTs = Date.now();
    D1.c.ws.send(JSON.stringify({ t: 'unlink', id: devD, ts: outTs, sig: m.sign(unlinkSigningBytes(m.pub, devD, outTs)) }));
    const note = await outNote;
    check('log out: the device is shown its own statement, then closed (4003)', note?.id === devD && note.ts === outTs && (await outCode) === 4003);
    const Aout = await openDev(devA);
    check('log out: it is off the list, the other device stays', Aout.hello?.devices?.length === 1 && Aout.hello.devices[0].id === devA);
    await close(Aout.c);
    await close(A3.c);
    const A4 = await openDev(devA);
    check('turned-away device was not registered again', A4.hello?.devices?.length === 1);
    await close(A4.c);

    // Link drop
    const linkId = toB64url(randomBytes(16));
    const part = randomBytes(5000);
    const linkPut = async (u: User, id: string, i: number, n: number, body: Uint8Array) => {
      const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
      const ts = Date.now();
      const r = await fetch(`${BASE}/api/linkput?id=${id}&part=${i}&n=${n}`, {
        method: 'POST',
        headers: { [H_FROM]: u.pub, [H_TS]: String(ts), [H_SIG]: u.sign(linkPutSigningBytes(id, i, n, ts, hash)) },
        body,
      });
      await r.arrayBuffer();
      return r.status;
    };
    check('member uploads link part -> 204', (await linkPut(m, linkId, 0, 1, part)) === 204);
    const lg = await fetch(`${BASE}/api/linkget?id=${linkId}&part=0`);
    const lgBody = new Uint8Array(await lg.arrayBuffer());
    check('new device downloads same bytes', lg.status === 200 && lg.headers.get('Cha7-Total') === '1' && Buffer.from(lgBody).equals(Buffer.from(part)));
    check('other member cannot overwrite a link', (await linkPut(a, linkId, 0, 1, part)) === 409);
    check('non-member cannot upload', (await linkPut(user(), toB64url(randomBytes(16)), 0, 1, part)) === 403);
    {
      const capId = toB64url(randomBytes(16));
      await linkPut(m, capId, 0, 1, part);
      const codes: number[] = [];
      for (let i = 0; i < 2; i++) codes.push((await fetch(`${BASE}/api/linkget?id=${capId}&part=0`).then(async (r) => (await r.arrayBuffer(), r.status))));
      check('link downloads once, then gone', codes[0] === 200 && codes[1] === 404, codes.join(','));
      // A two-part link: after part 0, the rest of that one download still works.
      const twoId = toB64url(randomBytes(16));
      await linkPut(m, twoId, 0, 2, part);
      await linkPut(m, twoId, 1, 2, part);
      const p0 = (await fetch(`${BASE}/api/linkget?id=${twoId}&part=0`)).status;
      const p1 = (await fetch(`${BASE}/api/linkget?id=${twoId}&part=1`)).status;
      // Only part 0 is one-shot: a later part can be asked for again (the app resumes a broken download there).
      const p1b = (await fetch(`${BASE}/api/linkget?id=${twoId}&part=1`)).status;
      check('a later part can be fetched again (resume)', p1b === 200, String(p1b));
      const again = (await fetch(`${BASE}/api/linkget?id=${twoId}&part=0`)).status;
      const after = (await fetch(`${BASE}/api/linkget?id=${twoId}&part=1`)).status;
      check('one download covers every part; a second start deletes the link', p0 === 200 && p1 === 200 && again === 404 && after === 404, `${p0},${p1},${again},${after}`);
      const doneId = toB64url(randomBytes(16));
      await linkPut(m, doneId, 0, 1, part);
      await fetch(`${BASE}/api/linkdone?id=${doneId}`, { method: 'POST' });
      check('linkdone deletes the bundle', (await fetch(`${BASE}/api/linkget?id=${doneId}&part=0`)).status === 404);
    }
    check('unknown link -> 404', (await fetch(`${BASE}/api/linkget?id=${toB64url(randomBytes(16))}&part=0`)).status === 404);
    {
      const r1 = await linkPut(a, toB64url(randomBytes(16)), 0, 1, part);
      const r2 = await linkPut(a, toB64url(randomBytes(16)), 0, 1, part);
      const r3 = await linkPut(a, toB64url(randomBytes(16)), 0, 1, part);
      check('a member can hold 2 link drops, not 3', r1 === 204 && r2 === 204 && r3 === 429, `${r1}/${r2}/${r3}`);
    }
  }
  // ---------- Passkey backup (the registry's pk* routes; the passkey's secret is 32 random bytes here) ----------
  {
    const pkUser = async () => {
      const seed = ed25519.utils.randomSecretKey();
      const u = { pub: toB64url(ed25519.getPublicKey(seed)), cert: '', sign: (d: Uint8Array) => toB64url(ed25519.sign(d, seed)), seed };
      const inv = await makeInvite(admin);
      const j = await api('join', joinBody(u, 'invite', inv.token));
      u.cert = j.json?.cert ?? '';
      return u;
    };
    type PkUser = Awaited<ReturnType<typeof pkUser>>;
    const sgn = (u: User, action: 'pkput' | 'pkdel' | 'pklist', fields: string[]) => {
      const ts = Date.now();
      const nonce = toB64url(randomBytes(16));
      return { by: u.pub, ts, nonce, sig: u.sign(adminSigningBytes(SK, action, fields, ts, nonce)) };
    };
    /** Uploads a data blob. `o.ids`: the passkeys it names (default: one made-up id). `o.signFirst`, `o.signIds`: what the signature says (to test a mismatch). */
    const anId = toB64url(randomBytes(16));
    const putData = async (u: User, body: Uint8Array, o: { first?: boolean; ts?: number; signFirst?: boolean; sig?: string; ids?: string[]; signIds?: string[]; rawFor?: string } = {}) => {
      const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
      const ts = o.ts ?? Date.now();
      const named = pkFor(o.ids ?? [anId]);
      const r = await fetch(`${BASE}/api/pkdata?for=${o.rawFor ?? named}${o.first ? '&first=1' : ''}`, {
        method: 'POST',
        headers: { [H_FROM]: u.pub, [H_TS]: String(ts), [H_SIG]: o.sig ?? u.sign(pkDataSigningBytes(SK, u.pub, (o.signFirst ?? o.first) ? '1' : '', ts, hash, o.signIds ? pkFor(o.signIds) : named)) },
        body,
      });
      const t = await r.text();
      let keys = -1;
      try { keys = JSON.parse(t).keys; } catch { /* not JSON */ }
      return { status: r.status, keys };
    };
    const put = (u: User, k: { id: string; wrap: string }, meta: string) => api('pkput', { ...sgn(u, 'pkput', [k.id, k.wrap, meta]), id: k.id, wrap: k.wrap, meta }).then((r) => r.status);
    const del = (u: User, id: string) => api('pkdel', { ...sgn(u, 'pkdel', [id]), id }).then((r) => r.status);
    const list = (u: User) => api('pklist', sgn(u, 'pklist', []));
    const get = async (id: string) => {
      const r = await fetch(`${BASE}/api/pkget?id=${id}`);
      return { status: r.status, wait: r.headers.get(WAIT_HEADER), wrap: r.headers.get(PK_WRAP_HEADER) ?? '', cache: r.headers.get('cache-control') ?? '', data: new Uint8Array(await r.arrayBuffer()) };
    };
    const newKey = (u: PkUser) => {
      const prf = randomBytes(32);
      const k = makeWrap(prf, u.seed);
      return { prf, ...k, meta: sealMeta(u.seed, k.id, { label: 'Smoke test', host: '127.0.0.1', cred: toB64url(randomBytes(32)), created: Date.now() }) };
    };

    const p = await pkUser();
    const other = await pkUser();
    const k1 = newKey(p);
    const blob1 = sealData(p.seed, JSON.stringify({ name: 'P', n: 1 }));
    check('pkput before any data -> 409', (await put(p, k1, k1.meta)) === 409);
    check('pkdata without a saved passkey (not a first save) -> 410', (await putData(p, blob1)).status === 410);
    const t0 = Date.now();
    const d1 = await putData(p, blob1, { first: true, ts: t0 });
    check('pkdata for the first save -> 200, no passkeys yet', d1.status === 200 && d1.keys === 0, `${d1.status}/${d1.keys}`);
    check('pkdata replayed (same time) -> 409', (await putData(p, blob1, { first: true, ts: t0 })).status === 409);
    check('pkdata with an older time -> 409', (await putData(p, blob1, { first: true, ts: t0 - 5 })).status === 409);
    check('pkdata with a wrong signature -> 401', (await putData(p, blob1, { first: true, ts: t0 + 1, sig: other.sign(utf8('x')) })).status === 401);
    check('pkdata: "first" is under the signature', (await putData(p, blob1, { first: true, signFirst: false, ts: t0 + 2 })).status === 401);
    check('pkdata by a non-member -> 403', (await putData(user(), blob1, { first: true })).status === 403);
    check('pkdata over 256 KB -> 413', (await putData(p, new Uint8Array(MAX_PK_DATA_BYTES + 1), { first: true, ts: t0 + 3 })).status === 413);
    check('pkdata too short to be sealed data -> 400', (await putData(p, randomBytes(10), { first: true, ts: t0 + 4 })).status === 400);
    check('pkput -> 204', (await put(p, k1, k1.meta)) === 204);
    check('pkput by a non-member -> 403', (await put(user(), k1, k1.meta)) === 403);
    check('pkput of the same id by another member -> 409', (await putData(other, sealData(other.seed, '{}'), { first: true })).status === 200 && (await put(other, k1, k1.meta)) === 409);
    {
      const bad = await api('pkput', { ...sgn(p, 'pkput', [k1.id, k1.wrap, k1.meta]), id: k1.id, wrap: k1.wrap, meta: `${k1.meta}A` });
      check('pkput with a label that was changed after signing -> 401', bad.status === 401, String(bad.status));
      const short = await api('pkput', { ...sgn(p, 'pkput', [k1.id, 'AAAA', k1.meta]), id: k1.id, wrap: 'AAAA', meta: k1.meta });
      check('pkput with a malformed wrap -> 400', short.status === 400, String(short.status));
    }
    const l1 = await list(p);
    check('pklist: one passkey, its sealed label, the data time', l1.status === 200 && l1.json?.keys?.length === 1 && l1.json.keys[0].id === k1.id && l1.json.keys[0].meta === k1.meta && l1.json.dataAt === t0, JSON.stringify(l1.json));
    check('pklist: the label opens for its owner only', openMeta(p.seed, k1.id, l1.json?.keys?.[0]?.meta ?? '')?.label === 'Smoke test' && openMeta(other.seed, k1.id, k1.meta) === null);
    check('pklist of another member shows nothing of mine', (await list(other)).json?.keys?.length === 0);
    check('pklist by a non-member -> 403', (await list(user())).status === 403);
    const g1 = await get(k1.id);
    check('pkget (no login): the wrap in a header, the data as body, never cached', g1.status === 200 && g1.wrap === k1.wrap && Buffer.from(g1.data).equals(Buffer.from(blob1)) && g1.cache.includes('no-store'), `${g1.status}`);
    {
      // What a blank device does with it: the passkey's secret alone opens both.
      const w = openWrap(k1.prf, g1.wrap);
      check('restore from pkget: seed and data open with the passkey secret', Buffer.from(w.seed).equals(Buffer.from(p.seed)) && w.pub === p.pub && openData(w.seed, w.pub, g1.data) === JSON.stringify({ name: 'P', n: 1 }));
    }
    check('pkget unknown id -> 404', (await get(toB64url(randomBytes(16)))).status === 404);
    check('pkget malformed id -> 400', (await get('x')).status === 400);
    check('pkget POST -> 405', (await fetch(`${BASE}/api/pkget?id=${k1.id}`, { method: 'POST' }).then(async (r) => (await r.arrayBuffer(), r.status))) === 405);
    // The daily refresh: newer data replaces the old, and says how many passkeys there are.
    const blob2 = sealData(p.seed, JSON.stringify({ name: 'P', n: 2 }));
    check('pkdata that does not name a saved passkey -> 412, nothing replaced', (await putData(p, blob2, { ts: t0 + 6 })).status === 412 && Buffer.from((await get(k1.id)).data).equals(Buffer.from(blob1)));
    check('pkdata: the named passkeys are under the signature', (await putData(p, blob2, { ts: t0 + 7, ids: [k1.id], signIds: [k1.id, anId] })).status === 401);
    check('pkdata without named passkeys, or with a malformed list -> 400', (await putData(p, blob2, { ts: t0 + 8, rawFor: '' })).status === 400 && (await putData(p, blob2, { ts: t0 + 8, rawFor: 'x.y' })).status === 400);
    const d2 = await putData(p, blob2, { ts: t0 + 10, ids: [k1.id, anId] });
    check('pkdata refresh -> 200, one passkey', d2.status === 200 && d2.keys === 1, `${d2.status}/${d2.keys}`);
    check('pkget serves the new data', Buffer.from((await get(k1.id)).data).equals(Buffer.from(blob2)));
    // At most 8 passkeys per account.
    const more = Array.from({ length: 7 }, () => newKey(p));
    const codes: number[] = [];
    for (const k of more) codes.push(await put(p, k, k.meta));
    const ninth = newKey(p);
    check('8 passkeys fit, a 9th -> 429', codes.every((c) => c === 204) && (await put(p, ninth, ninth.meta)) === 429, codes.join(','));
    check('saving one of the 8 again replaces it (no 429)', (await put(p, k1, k1.meta)) === 204);
    check("another member's pkdel of my id removes nothing", (await del(other, k1.id)) === 204 && (await get(k1.id)).status === 200);
    check('pkdel -> 204, 7 left', (await del(p, more[0].id)) === 204 && (await list(p)).json?.keys?.length === 7 && (await get(more[0].id)).status === 404);
    for (const k of more.slice(1)) await del(p, k.id);
    check('the data stays while one passkey is left', (await list(p)).json?.dataAt === t0 + 10 && (await get(k1.id)).status === 200);
    check('removing the last passkey drops the data too', (await del(p, k1.id)) === 204 && (await get(k1.id)).status === 404 && (await list(p)).json?.dataAt === null);
    check('a refresh after that -> 410', (await putData(p, blob2, { ts: t0 + 20, ids: [k1.id] })).status === 410);
    {
      // A save that failed halfway (data uploaded, wrap never stored): pkdel of the id that never was cleans up.
      const half = await pkUser();
      await putData(half, sealData(half.seed, '{}'), { first: true });
      const never = newKey(half);
      check('pkdel of a never-saved id drops the leftover data', (await del(half, never.id)) === 204 && (await put(half, never, never.meta)) === 409);
    }
    {
      // A removed account's passkey brings nothing back.
      const gone = await pkUser();
      const k = newKey(gone);
      await putData(gone, sealData(gone.seed, '{}'), { first: true });
      const saved = (await put(gone, k, k.meta)) === 204 && (await get(k.id)).status === 200;
      const ts = Date.now();
      const nonce = toB64url(randomBytes(16));
      await api('delete', { by: gone.pub, ts, nonce, sig: gone.sign(adminSigningBytes(SK, 'delete', [gone.pub], ts, nonce)) });
      check('a deleted account\'s passkey backup is gone', saved && (await get(k.id)).status === 404);
    }
    {
      // 20 data uploads per account and day.
      const busy = await pkUser();
      const t = Date.now();
      const st: number[] = [];
      for (let i = 0; i < PK_DATA_PUTS_PER_DAY + 1; i++) st.push((await putData(busy, sealData(busy.seed, '{}'), { first: true, ts: t + i })).status);
      check('pkdata: 20 uploads a day, the 21st -> 429', st.slice(0, PK_DATA_PUTS_PER_DAY).every((s) => s === 200) && st[PK_DATA_PUTS_PER_DAY] === 429, st.join(','));
    }
    {
      // pkget is capped per minute for all callers together (last: it shuts pkget for the rest of this minute).
      let hit = 0;
      let before = 0;
      let wait: string | null = null;
      let plain = true;
      for (let i = 0; i < 2 * PK_GETS_PER_MINUTE + 10 && !hit; i++) {
        const g = await get(toB64url(randomBytes(16)));
        const s = g.status;
        if (s === 429) {
          hit = i + 1;
          wait = g.wait;
        } else if (s === 404) {
          before++;
          plain &&= g.wait === null;
        }
      }
      check('pkget: over 60 a minute -> 429', hit > 0 && before <= PK_GETS_PER_MINUTE, `${before} answered, then 429 at ${hit}`);
      check('pkget: the 429 says to wait for the next minute; a 404 says nothing', toNextMinute(wait) && plain, String(wait));
    }
  }
  // ---------- Audit quick wins ----------
  {
    // A key has 4 base64url spellings (unused low bits of the last char): only the canonical one joins.
    const u = user();
    const ab = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const alt = u.pub.slice(0, -1) + ab[ab.indexOf(u.pub.slice(-1)) ^ 1];
    const inv = await makeInvite(admin);
    const r = await api('join', joinBody({ ...u, pub: alt }, 'invite', inv.token));
    check('non-canonical key spelling cannot join', r.status === 400, String(r.status));
    const h = await fetch(`${BASE}/api/members`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await h.arrayBuffer();
    check('server responses say nosniff + sandbox', h.headers.get('x-content-type-options') === 'nosniff' && (h.headers.get('content-security-policy') ?? '').includes('sandbox'));
  }
  // ---------- Server settings (admin) ----------
  {
    const cfgReq = (u: User, set = '') => {
      const ts = Date.now();
      const nonce = toB64url(randomBytes(16));
      return api('config', { by: u.pub, ts, nonce, sig: u.sign(adminSigningBytes(SK, 'config', [set], ts, nonce)), set });
    };
    const got = await cfgReq(admin);
    check('admin reads server settings', got.status === 200 && got.json?.config?.strangerMessages === 10, JSON.stringify(got.json));
    check('a member cannot read server settings', (await cfgReq(a)).status === 403);
    const set = await cfgReq(admin, JSON.stringify({ strangerMessages: 2, sendsPerMinute: 99999 }));
    check('admin changes settings (clamped to range)', set.status === 200 && set.json?.config?.strangerMessages === 2 && set.json?.config?.sendsPerMinute === 600);
    // A fresh inbox learns the settings with its first membership check.
    const x = user();
    x.cert = (await api('join', joinBody(x, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    const stranger = user();
    stranger.cert = (await api('join', joinBody(stranger, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    for (let i = 0; i < 4; i++) await post(x.pub, JSON.stringify(envelope(stranger, x.pub, `hi ${i}`)), stranger.cert);
    const xs = await open(wsUrl(x));
    await xs.waitFor(4, 1500);
    check('stranger limit from the settings applies (2 of 4 kept)', xs.received.length === 2, String(xs.received.length));
    await close(xs);
    const reset = await cfgReq(admin, JSON.stringify(got.json?.defaults ?? {}));
    check('settings reset to defaults', reset.status === 200 && reset.json?.config?.strangerMessages === 10);
  }

  // ---------- Away devices (app in the background) ----------
  {
    const x = user();
    x.cert = (await api('join', joinBody(x, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    const xs = await open(wsUrl(x), ORIGIN, false); // connected, never acks (a frozen phone)
    let t0 = Date.now();
    await post(x.pub, JSON.stringify(envelope(a, x.pub, 'held')), a.cert);
    const held = Date.now() - t0;
    xs.ws.send(JSON.stringify({ t: 'away' }));
    await new Promise((r) => setTimeout(r, 200));
    t0 = Date.now();
    await post(x.pub, JSON.stringify(envelope(a, x.pub, 'stored')), a.cert);
    const away = Date.now() - t0;
    t0 = Date.now();
    await post(x.pub, JSON.stringify(envelope(a, x.pub, 'stored at once')), a.cert);
    const lagging = Date.now() - t0;
    check('connected device that never acks: held ~1.5 s, then stored', held >= 1300, String(held));
    check('away device that does not ack: one short hold (~0.5 s), then stored', away >= 400 && away < 1200, String(away));
    check('after that miss it is not waited for again: stored at once', lagging < 350, String(lagging));
    // It acks what it got (the app woke up): it is waited for again, the short time.
    xs.ws.send(JSON.stringify({ t: 'ack', keys: xs.received.filter((e) => e.seq).map(ackKey) }));
    await new Promise((r) => setTimeout(r, 300));
    t0 = Date.now();
    await post(x.pub, JSON.stringify(envelope(a, x.pub, 'held again')), a.cert);
    const again = Date.now() - t0;
    check('an ack from it ends that: the next message is held for it again', again >= 400 && again < 1200, String(again));
    // Back in front and still silent: the full wait again.
    xs.ws.send(JSON.stringify({ t: 'here' }));
    await new Promise((r) => setTimeout(r, 200));
    t0 = Date.now();
    await post(x.pub, JSON.stringify(envelope(a, x.pub, 'in front')), a.cert);
    const front = Date.now() - t0;
    check('back in front (here): the full wait', front >= 1300, String(front));
    await close(xs);
    const x2 = await open(wsUrl(x));
    // The three it acked are gone; the two after that come again.
    check('what it never acked reaches the device when it comes back', (await x2.waitFor(2, 3000)) && !(await x2.waitFor(3, 600)), String(x2.received.length));
    await close(x2);
  }
  // ---------- Held for the devices that can answer, stored once for the others (inbox schema v16) ----------
  {
    const join = async () => {
      const u = user();
      u.cert = (await api('join', joinBody(u, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
      return u;
    };
    const dev = () => toB64url(randomBytes(16));
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const timed = async (to: User, text: string, headers: Record<string, string> = {}) => {
      const env = envelope(a, to.pub, text);
      const t0 = Date.now();
      const res = await fetch(`${BASE}/inbox/${to.pub}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN, [MEMBER_HEADER]: a.cert, ...headers },
        body: JSON.stringify(env),
      });
      await res.arrayBuffer();
      return { env, status: res.status, ms: Date.now() - t0 };
    };
    const copies = (c: Conn, id: string) => c.received.filter((e) => e.id === id);
    /** Registers a device and leaves (it is offline from then on). */
    const register = async (u: User, d: string) => {
      const c = await open(wsUrl(u, ORIGIN, d), ORIGIN, false);
      await wait(100);
      await close(c);
    };

    // Two devices, one offline: the online one gets it live and acks; one row is kept for the other.
    {
      const x = await join();
      const [d1, d2] = [dev(), dev()];
      const one = await open(wsUrl(x, ORIGIN, d1));
      await register(x, d2);
      const s = await timed(x, 'computer on, phone off');
      await wait(300);
      check('one device offline: the send is not held up', s.status === 202 && s.ms < 700, `${s.status} in ${s.ms} ms`);
      check('the online device gets it live, once, not as a stored copy', copies(one, s.env.id).length === 1 && copies(one, s.env.id)[0].seq === undefined, JSON.stringify(copies(one, s.env.id).map((e) => e.seq ?? null)));
      const two = await open(wsUrl(x, ORIGIN, d2));
      check('the offline device gets the stored copy when it connects', (await two.waitFor(1, 2000)) && copies(two, s.env.id)[0]?.seq !== undefined);
      await wait(300); // its ack
      await close(two);
      await close(one);
      const two2 = await open(wsUrl(x, ORIGIN, d2));
      const one2 = await open(wsUrl(x, ORIGIN, d1));
      await wait(600);
      check('gone after its ack: neither device is sent it again', two2.received.length === 0 && one2.received.length === 0, `${two2.received.length}/${one2.received.length}`);
      await close(two2);

      // A device linked while a message waits gets it; forgetting the only device that lacks it deletes it.
      const s2 = await timed(x, 'waiting for the phone');
      await wait(300);
      const d3 = dev();
      const three = await open(wsUrl(x, ORIGIN, d3)); // linked now: it was in nobody's list
      check('a device linked while a message waits gets it', (await three.waitFor(1, 2000)) && copies(three, s2.env.id)[0]?.seq !== undefined);
      await wait(300); // its ack: only the phone (d2) lacks it now
      const ts = Date.now();
      one2.ws.send(JSON.stringify({ t: 'unlink', id: d2, ts, sig: x.sign(unlinkSigningBytes(x.pub, d2, ts)) }));
      await wait(400);
      const four = await open(wsUrl(x, ORIGIN, dev())); // another new device: it would get anything still stored
      await wait(600);
      check('forgetting the only device that lacks a message deletes it', four.received.length === 0, String(four.received.length));
      await close(four);
      await close(three);
      await close(one2);
    }

    // The online device never acks: stored after the wait, and sent to it again as a stored copy.
    {
      const x = await join();
      const [d1, d2] = [dev(), dev()];
      const one = await open(wsUrl(x, ORIGIN, d1), ORIGIN, false);
      await register(x, d2);
      const s = await timed(x, 'nobody answers');
      await wait(300);
      const got = copies(one, s.env.id);
      check('online device that never acks: held ~1.5 s, stored, sent again with its seq', s.ms >= 1300 && got.length === 2 && got[0].seq === undefined && got[1].seq !== undefined, `${s.ms} ms, ${JSON.stringify(got.map((e) => e.seq ?? null))}`);
      await close(one);
      const one2 = await open(wsUrl(x, ORIGIN, d1));
      check('and again on its next connect, until it acks', (await one2.waitFor(1, 2000)) && one2.received[0]?.id === s.env.id);
      await wait(300);
      const two = await open(wsUrl(x, ORIGIN, d2));
      check('the other device gets it too', (await two.waitFor(1, 2000)) && two.received[0]?.id === s.env.id);
      await wait(300);
      await close(one2);
      await close(two);
    }

    // A device in the background that acks (a hidden desktop tab): nothing is kept for it.
    {
      const x = await join();
      const [d1, d2] = [dev(), dev()];
      const one = await open(wsUrl(x, ORIGIN, d1));
      await register(x, d2);
      one.ws.send(JSON.stringify({ t: 'away' }));
      await wait(200);
      const s = await timed(x, 'hidden tab');
      await wait(300);
      check('away device that acks: no wait, live, no stored copy for it', s.ms < 700 && copies(one, s.env.id).length === 1 && copies(one, s.env.id)[0].seq === undefined, `${s.ms} ms, ${copies(one, s.env.id).length}`);
      await close(one);
      const one2 = await open(wsUrl(x, ORIGIN, d1));
      await wait(600);
      check('it is not sent it again on its next connect', one2.received.length === 0, String(one2.received.length));
      const two = await open(wsUrl(x, ORIGIN, d2));
      check('the offline device still gets it', (await two.waitFor(1, 2000)) && two.received[0]?.id === s.env.id);
      await wait(300);
      await close(one2);
      await close(two);
    }

    // Nothing stored, but the only device is in the background: it is still pushed.
    {
      const http = await import('node:http');
      let hits = 0;
      const srv = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          hits++;
          res.statusCode = 201;
          res.end();
        });
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      const port = (srv.address() as { port: number }).port;
      const x = await join();
      const d1 = dev();
      const one = await open(wsUrl(x, ORIGIN, d1));
      const subKeys = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
      const p256dh = toB64url(new Uint8Array(await crypto.subtle.exportKey('raw', subKeys.publicKey)));
      one.ws.send(JSON.stringify({ t: 'push', endpoint: `http://127.0.0.1:${port}/push/v16`, p256dh, auth: toB64url(randomBytes(16)) }));
      await wait(300);
      const front = await timed(x, 'in front', { [PUSH_HEADER]: '1' });
      await wait(800);
      check('device in front that acks: nothing stored, no push', front.ms < 700 && hits === 0, `${front.ms} ms, ${hits} push(es)`);
      one.ws.send(JSON.stringify({ t: 'away' }));
      await wait(200);
      quietAcks = true;
      const hush = await timed(x, 'hidden, muted', { [PUSH_HEADER]: '1' });
      await wait(1000);
      quietAcks = false;
      check('device in the background that acks a message as muted: nothing stored, no push', hush.ms < 700 && hits === 0, `${hush.ms} ms, ${hits} push(es)`);
      const s = await timed(x, 'hidden, acked', { [PUSH_HEADER]: '1' });
      await wait(1000);
      check('device in the background that acks: nothing stored, but pushed', s.ms < 700 && hits === 1, `${s.ms} ms, ${hits} push(es)`);
      await close(one);
      const one2 = await open(wsUrl(x, ORIGIN, d1));
      await wait(600);
      check('(nothing was stored: its next connect gets nothing)', one2.received.length === 0, String(one2.received.length));
      await close(one2);
      srv.close();
    }

    // A socket that closes during the hold ends the wait: stored at once, not after 1.5 s.
    {
      const x = await join();
      const d1 = dev();
      const one = await open(wsUrl(x, ORIGIN, d1), ORIGIN, false); // in front, never acks
      const sending = timed(x, 'closed during the hold');
      await wait(250);
      await close(one);
      const s = await sending;
      check('a socket closing during the hold ends the wait', s.status === 202 && s.ms < 1100, `${s.ms} ms`);
      const one2 = await open(wsUrl(x, ORIGIN, d1));
      check('and the message was stored for that device', (await one2.waitFor(1, 2000)) && one2.received[0]?.id === s.env.id && one2.received[0]?.seq !== undefined);
      await wait(300);
      await close(one2);
    }

    // A device in front that stops answering (a phone frozen with the app open, no `away` said):
    // one full wait, then it is not waited for until its socket sends something.
    {
      const x = await join();
      const [d1, d2] = [dev(), dev()];
      const one = await open(wsUrl(x, ORIGIN, d1), ORIGIN, false); // in front, never acks by itself
      const first = await timed(x, 'frozen in front');
      const second = await timed(x, 'not held');
      await wait(300);
      const c1 = copies(one, first.env.id);
      const c2 = copies(one, second.env.id);
      check('device in front that never acks: the first send is held ~1.5 s, then stored', first.status === 202 && first.ms >= 1300 && c1.length === 2 && c1[1].seq !== undefined, `${first.ms} ms, ${JSON.stringify(c1.map((e) => e.seq ?? null))}`);
      check('after that miss it is not waited for: the next send is stored at once', second.status === 202 && second.ms < 350, `${second.ms} ms`);
      check('and it is sent the stored copy, once', c2.length === 1 && c2[0].seq !== undefined, JSON.stringify(c2.map((e) => e.seq ?? null)));
      // A keepalive ping (answered without waking the inbox) says it is alive again.
      one.ws.send('ping');
      await wait(300);
      const pinged = await timed(x, 'after a ping');
      const quiet = await timed(x, 'silent again');
      check('a ping from it ends that: held again (~1.5 s), and not after the next miss', pinged.ms >= 1300 && quiet.ms < 350, `${pinged.ms} ms, then ${quiet.ms} ms`);
      // Another device that answers is not held up by the one that doesn't.
      const two = await open(wsUrl(x, ORIGIN, d2));
      await two.waitFor(4, 2000); // linked now: it gets what is waiting, and acks it
      await wait(300);
      const both = await timed(x, 'one answers, one lags');
      await wait(300);
      check('a second device that acks: no wait for the lagging one, live for the one that answers, a stored copy for the other',
        both.ms < 350 && copies(two, both.env.id).length === 1 && copies(two, both.env.id)[0].seq === undefined && copies(one, both.env.id).length === 1 && copies(one, both.env.id)[0].seq !== undefined,
        `${both.ms} ms, ${JSON.stringify(copies(two, both.env.id).map((e) => e.seq ?? null))} / ${JSON.stringify(copies(one, both.env.id).map((e) => e.seq ?? null))}`);
      // It wakes up and acks the stored copies it was sent meanwhile (a frame from it: waited for again).
      const stored = [...new Map(one.received.filter((e) => e.seq).map((e) => [e.id, e])).values()];
      one.ws.send(JSON.stringify({ t: 'ack', keys: stored.map(ackKey) }));
      await wait(300);
      const again = await timed(x, 'held again');
      await wait(300);
      check('it got a stored copy of everything it missed', stored.length === 5, String(stored.length));
      check('a frame from it ends that too: the next send is held again', again.ms >= 1300, `${again.ms} ms`);
      await close(one);
      await close(two);
      const one2 = await open(wsUrl(x, ORIGIN, d1));
      const got = (await one2.waitFor(1, 2000)) && !(await one2.waitFor(2, 600));
      check('what it acked is gone, the one it did not ack comes again (nothing lost, nothing twice)', got && one2.received[0]?.id === again.env.id, one2.received.map((e) => e.text ?? e.id).join(','));
      await wait(300);
      await close(one2);
      const [one3, two2] = [await open(wsUrl(x, ORIGIN, d1)), await open(wsUrl(x, ORIGIN, d2))];
      await wait(600);
      check('and after that ack nothing is left for either device', one3.received.length === 0 && two2.received.length === 0, `${one3.received.length}/${two2.received.length}`);
      await close(one3);
      await close(two2);
    }

    // A file with two devices: kept until both said they have it (and saying it twice counts once).
    {
      const x = await join();
      const [d1, d2] = [dev(), dev()];
      const one = await open(wsUrl(x, ORIGIN, d1));
      await register(x, d2);
      const id = toB64url(randomBytes(16));
      const chunk = randomBytes(2000);
      const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', chunk)));
      const ts = Date.now();
      const put = await fetch(`${BASE}/inbox/${x.pub}/blob/${id}/0?n=1`, {
        method: 'PUT',
        headers: { [H_FROM]: a.pub, [H_TS]: String(ts), [H_SIG]: a.sign(blobPutSigningBytes(x.pub, id, 0, 1, ts, hash)), [MEMBER_HEADER]: a.cert },
        body: chunk,
      });
      await put.arrayBuffer();
      const has = async () => {
        const t = Date.now();
        const nonce = toB64url(randomBytes(16));
        const res = await fetch(`${BASE}/inbox/${x.pub}/blob/${id}/0`, {
          headers: { [H_TS]: String(t), [H_NONCE]: nonce, [H_SIG]: x.sign(blobGetSigningBytes(x.pub, id, 0, t, nonce)) },
        });
        await res.arrayBuffer();
        return res.status;
      };
      one.ws.send(JSON.stringify({ t: 'blobdone', id, by: a.pub }));
      one.ws.send(JSON.stringify({ t: 'blobdone', id, by: a.pub }));
      await wait(300);
      const afterOne = await has();
      const two = await open(wsUrl(x, ORIGIN, d2));
      two.ws.send(JSON.stringify({ t: 'blobdone', id, by: a.pub }));
      await wait(300);
      const afterTwo = await has();
      check('file with two devices: kept after the first has it (even said twice), deleted after the second', put.status === 202 && afterOne === 200 && afterTwo === 404, `${put.status}/${afterOne}/${afterTwo}`);
      await close(one);
      await close(two);
    }
  }
  {
    // A device that registers during a live hold still gets that message.
    const x = user();
    x.cert = (await api('join', joinBody(x, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    const first = await open(wsUrl(x), ORIGIN, false); // here, never acks: the send is held 1.5 s
    const env = envelope(a, x.pub, 'during hold');
    const sending = post(x.pub, JSON.stringify(env), a.cert);
    await new Promise((r) => setTimeout(r, 300));
    const second = await open(wsUrl(x, ORIGIN, toB64url(randomBytes(16)))); // a new device
    await sending;
    const got = await second.waitFor(1, 2500);
    check('device registered during a live hold still gets the message', got && second.received[0]?.id === env.id);
    await close(first);
    await close(second);
  }
  {
    // A reload during a live hold (same device, new socket) still gets the message.
    const x = user();
    x.cert = (await api('join', joinBody(x, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    const old = await open(wsUrl(x), ORIGIN, false); // here, never acks
    const env = envelope(a, x.pub, 'reload during hold');
    const sending = post(x.pub, JSON.stringify(env), a.cert);
    await new Promise((r) => setTimeout(r, 300));
    const fresh = await open(wsUrl(x)); // same device id: a page reload
    await sending;
    const got = await fresh.waitFor(1, 2500);
    check('reload during a live hold still gets the message', got && fresh.received.some((e) => e.id === env.id));
    await close(old);
    await close(fresh);
  }
  {
    // Connects without the key don't use up the owner's connect limit.
    const x = user();
    x.cert = (await api('join', joinBody(x, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    const forger = user();
    const bad = await Promise.all(
      Array.from({ length: 40 }, () => {
        const u = wsUrl(forger).replace(`/inbox/${forger.pub}/`, `/inbox/${x.pub}/`);
        return status(open(u));
      }),
    );
    const own = await status(open(wsUrl(x)));
    check('forged connects refused, owner still connects', bad.every((r) => r === '401') && own === 'open', `${own}`);
  }
  {
    // Too many connects in a minute (30): the next ones are taken and closed at once with 1013 `wait N`
    // (a refused upgrade can't tell a browser anything), N to the next minute. Nothing is written for them.
    const y = user();
    y.cert = (await api('join', joinBody(y, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    await earlyInMinute();
    const all = await Promise.all(Array.from({ length: 36 }, () => connectOnce(wsUrl(y))));
    const opened = all.filter((r) => r.r === 'open').length;
    const told = all.filter((r) => r.r === 'closed');
    const waits = told.map((r) => (r.r === 'closed' ? closeWait(r.code, r.reason) : null));
    check('connect burst: 30 a minute are served', opened === 30, `${opened} open, ${told.length} closed, ${all.length - opened - told.length} other`);
    check('connect burst: the rest are closed with 1013 "wait N", N to the next minute', told.length === 6 && waits.every((w) => w !== null && w >= 1 && w <= 60), JSON.stringify(told[0] ?? null));
    check('connect burst: none is a bare HTTP refusal', all.every((r) => r.r !== 'http'), JSON.stringify(all.find((r) => r.r === 'http') ?? null));
  }
  // ---------- Rotating keys (forward secrecy): published by the owner, handed to members ----------
  {
    const x = user();
    x.cert = (await api('join', joinBody(x, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    const cur = epochOf(Date.now());
    // Random bytes stand for the X25519 key and the ML-KEM-768 key (1184 bytes): the server checks shape and signature only.
    const rkey = (u: User, e: number, xk = toB64url(randomBytes(32)), mk = toB64url(randomBytes(1184))) => ({ e, x: xk, m: mk, sig: u.sign(rkeySigningBytes(u.pub, e, xk, mk)) });
    const getKey = async (asker: User, of: string, opt: { signer?: User; cert?: string | null } = {}) => {
      const ts = Date.now();
      const headers: Record<string, string> = { [H_FROM]: asker.pub, [H_TS]: String(ts), [H_SIG]: (opt.signer ?? asker).sign(rkeyGetSigningBytes(of, asker.pub, ts)) };
      const cert = opt.cert === undefined ? asker.cert : opt.cert;
      if (cert) headers[MEMBER_HEADER] = cert;
      const res = await fetch(`${BASE}/inbox/${of}/key`, { headers });
      const t = await res.text();
      let json: any = null;
      try { json = JSON.parse(t); } catch {}
      return { status: res.status, json };
    };
    const xc = await open(wsUrl(x));
    const hello = await frameOf(xc, 'hello');
    check('hello: no rotating keys published yet', hello?.t === 'hello' && hello.rk === null);
    check('key lookup before anything is published -> 404', (await getKey(a, x.pub)).status === 404);
    const publish = async (mode: string, keys: unknown[]) => {
      const answer = frameOf(xc, 'rkeys');
      xc.ws.send(JSON.stringify({ t: 'rkeys', mode, keys }));
      return answer;
    };
    const k0 = rkey(x, cur);
    const k1 = rkey(x, cur + 1);
    const first = await publish('first', [k0, k1]);
    check('owner publishes its first rotating keys', first?.s === 200 && first.rk?.e === cur && first.rk.x === k0.x && first.rk.to === cur + 1, JSON.stringify(first));
    check('a second "first" is refused (another device was first)', (await publish('first', [rkey(x, cur)]))?.s === 409);
    check('another key for an epoch already there is refused', (await publish('add', [rkey(x, cur)]))?.s === 409);
    check('the same X25519 key with another ML-KEM key for an epoch already there is refused', (await publish('add', [rkey(x, cur, k0.x)]))?.s === 409);
    check('a key not signed by the owner is refused', (await publish('add', [rkey(a, cur + 2)]))?.s === 400);
    check('an ML-KEM key the signature does not cover is refused', (await publish('add', [{ ...rkey(x, cur + 2), m: toB64url(randomBytes(1184)) }]))?.s === 400);
    {
      // A whole publish as the app sends it (36 records with ML-KEM keys, about 63 KB) fits one frame.
      const y = user();
      y.cert = (await api('join', joinBody(y, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
      const yc = await open(wsUrl(y));
      await frameOf(yc, 'hello');
      const answer = frameOf(yc, 'rkeys');
      const keys = Array.from({ length: 36 }, (_, i) => rkey(y, cur + i));
      yc.ws.send(JSON.stringify({ t: 'rkeys', mode: 'first', keys }));
      const full = await answer;
      check('35 days of keys with ML-KEM keys are taken in one frame', full?.s === 200 && full.rk?.to === cur + 35 && full.rk.m === keys[0].m, JSON.stringify(full)?.slice(0, 200));
      await close(yc);
    }
    check('an epoch far ahead is refused', (await publish('add', [rkey(x, cur + 400)]))?.s === 400);
    const more = await publish('add', [k1, rkey(x, cur + 2)]);
    check('more epochs of the same chain are added', more?.s === 200 && more.rk?.to === cur + 2 && more.rk.x === k0.x);
    const got = await getKey(a, x.pub);
    check('a member gets the current key, with the owner signature', got.status === 200 && got.json?.e === cur && got.json.x === k0.x && got.json.m === k0.m && got.json.sig === k0.sig, JSON.stringify(got)?.slice(0, 300));
    {
      const { kc: _kc, ...v3 } = envelope(a, x.pub, 'old format');
      const old = { ...v3, v: 3 };
      check('an envelope in the format before hybrid sealing (v3, no ML-KEM ciphertext) -> 400', (await post(x.pub, JSON.stringify({ ...old, sig: a.sign(utf8('x')) }), a.cert)) === 400 && (await post(x.pub, JSON.stringify({ ...envelope(a, x.pub, 'short'), kc: 'abcd' }), a.cert)) === 400);
    }
    check('key lookup signed by another key -> 401', (await getKey(a, x.pub, { signer: b })).status === 401);
    {
      // A device whose clock is an hour off: refused, and told what time it is (shared/src/clock.ts).
      const lookup = (ts: number, signer = a) =>
        fetch(`${BASE}/inbox/${x.pub}/key`, {
          headers: { [H_FROM]: a.pub, [H_TS]: String(ts), [H_SIG]: signer.sign(rkeyGetSigningBytes(x.pub, a.pub, ts)), [MEMBER_HEADER]: a.cert },
        });
      const off = await lookup(Date.now() + 3600_000);
      const told = Number(off.headers.get('Cha7-Now'));
      check('key lookup signed an hour ahead -> 401 with the server time (Cha7-Now)', off.status === 401 && Math.abs(told - Date.now()) < 10_000, `${off.status} ${off.headers.get('Cha7-Now')}`);
      const again = await lookup(told);
      check('...signed again with that time -> 200', again.status === 200);
      const forged = await lookup(Date.now(), b);
      check('a 401 for a wrong signature (the time was right) carries no Cha7-Now', forged.status === 401 && forged.headers.get('Cha7-Now') === null);
      // Told to wait (shared/src/wait.ts): a wrong signature will be wrong the next time too, so 15 minutes.
      // A wrong clock is not told to wait: the app signs again at once with the time it was given.
      check('a 401 for a wrong signature says to wait 15 minutes (Retry-After: 900)', forged.headers.get(WAIT_HEADER) === '900', String(forged.headers.get(WAIT_HEADER)));
      check('a 401 for a wrong clock says the time, and nothing about waiting', off.headers.get(WAIT_HEADER) === null && again.headers.get(WAIT_HEADER) === null);
      {
        // The same on a connect: a plain 401 (no socket), with the wait or the time.
        const forger = user();
        const badSig = await connectOnce(wsUrl(forger).replace(`/inbox/${forger.pub}/`, `/inbox/${x.pub}/`));
        check('connect with a wrong signature: a plain 401, wait 15 minutes, no Cha7-Now', badSig.r === 'http' && badSig.status === 401 && badSig.wait === '900' && badSig.now === null, JSON.stringify(badSig));
        const late = wsUrl(x).replace(/ts=\d+/, `ts=${Date.now() - 3600_000}`);
        const stale = await connectOnce(late);
        check('connect with a wrong clock: 401 with Cha7-Now, no wait', stale.r === 'http' && stale.status === 401 && stale.wait === null && Math.abs(Number(stale.now) - Date.now()) < 10_000, JSON.stringify(stale));
      }
      {
        // Refused before any inbox wakes (the forwarder): the same 15 minutes. Answers that must tell nothing say nothing.
        const noCert = await fetch(`${BASE}/inbox/${x.pub}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify(envelope(a, x.pub, 'no cert')) });
        await noCert.arrayBuffer();
        check('a send without a certificate (refused by the forwarder): 403, wait 15 minutes', noCert.status === 403 && noCert.headers.get(WAIT_HEADER) === '900', `${noCert.status} ${noCert.headers.get(WAIT_HEADER)}`);
        const badCert = await postWait(x.pub, JSON.stringify(envelope(a, x.pub, 'bad cert')), b.cert);
        check('a send with a certificate that is not the sender\'s: 403, wait 15 minutes', badCert.status === 403 && badCert.wait === '900', JSON.stringify(badCert));
        const none = user();
        const ts = Date.now();
        const gone = await fetch(`${BASE}/inbox/${none.pub}/key`, { headers: { [H_FROM]: a.pub, [H_TS]: String(ts), [H_SIG]: a.sign(rkeyGetSigningBytes(none.pub, a.pub, ts)), [MEMBER_HEADER]: a.cert } });
        await gone.arrayBuffer();
        check('no such inbox: 404, nothing about waiting', gone.status === 404 && gone.headers.get(WAIT_HEADER) === null);
        const dropped = await postWait(none.pub, JSON.stringify(envelope(a, none.pub, 'to nobody')), a.cert);
        check('a send that is dropped (no such inbox): 202 like any other, nothing about waiting', dropped.status === 202 && dropped.wait === null, JSON.stringify(dropped));
        const join = await fetch(`${BASE}/api/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(joinBody(none, 'invite', toB64url(randomBytes(32)))) });
        await join.arrayBuffer();
        check('join with an invite that is not there: 403, nothing about waiting', join.status === 403 && join.headers.get(WAIT_HEADER) === null, `${join.status} ${join.headers.get(WAIT_HEADER)}`);
      }
      check('hello carries the server time', typeof hello?.now === 'number' && Math.abs(hello.now - Date.now()) < 60_000, String(hello?.now));
    }
    check('key lookup without a certificate -> 403', (await getKey(a, x.pub, { cert: null })).status === 403);
    check("key lookup with someone else's certificate -> 403", (await getKey(a, x.pub, { cert: b.cert })).status === 403);
    check('key lookup for an inbox that does not exist -> 404', (await getKey(a, user().pub)).status === 404);
    check('POST on the key path -> 405', (await fetch(`${BASE}/inbox/${x.pub}/key`, { method: 'POST' })).status === 405);
    check('envelope sealed to an expired key -> 410', (await post(x.pub, JSON.stringify(envelope(a, x.pub, 'late', cur - 9)), a.cert)) === 410);
    check('envelope sealed to a key from the future -> 410', (await post(x.pub, JSON.stringify(envelope(a, x.pub, 'early', cur + 5)), a.cert)) === 410);
    check('a key handoff (epoch 0) from someone else -> 410', (await post(x.pub, JSON.stringify(envelope(a, x.pub, 'not yours', 0)), a.cert)) === 410);
    check('a key a few days old is still taken', (await post(x.pub, JSON.stringify(envelope(a, x.pub, 'held key', cur - 3)), a.cert)) === 202);
    const k9 = rkey(x, cur);
    const reset = await publish('reset', [k9]);
    check('"reset" replaces the keys', reset?.s === 200 && reset.rk?.x === k9.x && reset.rk.to === cur && (await getKey(a, x.pub)).json?.x === k9.x);
    await close(xc);
    const again = await open(wsUrl(x));
    const hello2 = await frameOf(again, 'hello');
    check('hello tells the owner what the inbox holds', hello2?.rk?.e === cur && hello2.rk.x === k9.x && hello2.rk.sig === k9.sig && hello2.rk.to === cur);
    await close(again);
  }
  // ---------- App lock: the inbox's half, the wrong-PIN count, the unlock token ----------
  {
    const x = user();
    x.cert = (await api('join', joinBody(x, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    const lockPost = async (body: unknown, origin = ORIGIN) => {
      const res = await fetch(`${BASE}/inbox/${x.pub}/lock`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) });
      const t = await res.text();
      let json: any = null;
      try { json = JSON.parse(t); } catch {}
      return { status: res.status, json };
    };
    type SignedLock = Exclude<LockRequest, { op: 'open' | 'ack' }>;
    type Unsigned<T> = T extends unknown ? Omit<T, 'ts' | 'nonce' | 'sig'> : never;
    const signed = (u: User, r: Unsigned<SignedLock>) => {
      const full = { ...r, ts: Date.now(), nonce: toB64url(randomBytes(16)), sig: '' } as SignedLock;
      full.sig = u.sign(lockSigningBytes(x.pub, full));
      return lockPost(full);
    };
    const proofOf = () => toB64url(randomBytes(32)); // stands for the PIN proof (the server only ever hashes it)
    const id = toB64url(randomBytes(16));
    const dev = toB64url(randomBytes(16));
    const pin = proofOf();
    const panic = proofOf();
    const open1 = (proof: string, tok: string | null, lockId = id) => lockPost({ op: 'open', id: lockId, proof, tok });
    const ackTok = (tok: string, lockId = id) => lockPost({ op: 'ack', id: lockId, tok });

    check('lock: set signed by another key -> 401', (await signed(a, { op: 'set', id, proof: pin, panic: null, from: null, device: dev })).status === 401);
    const set = await signed(x, { op: 'set', id, proof: pin, panic: null, from: null, device: dev });
    const S = set.json?.s as string;
    const t0 = set.json?.tok as string;
    check('lock: set answers with the secret and a first token', set.status === 200 && /^[A-Za-z0-9_-]{43}$/.test(S ?? '') && /^[A-Za-z0-9_-]{43}$/.test(t0 ?? '') && S !== t0, JSON.stringify(set.json));
    check('lock: the same id again -> 409', (await signed(x, { op: 'set', id, proof: pin, panic: null, from: null, device: dev })).status === 409);
    check('lock: from a foreign origin -> 403', (await lockPost({ op: 'open', id, proof: pin, tok: t0 }, 'https://evil.example')).status === 403);
    check('lock: unknown id -> gone', (await open1(pin, t0, toB64url(randomBytes(16)))).json?.r === 'gone');

    const w = await open1(proofOf(), t0);
    check('lock: wrong PIN with the token -> wrong, 9 left', w.json?.r === 'wrong' && w.json.left === LOCK_MAX_TRIES - 1, JSON.stringify(w.json));
    const o1 = await open1(pin, t0);
    const t1 = o1.json?.next as string;
    check('lock: right PIN with the token -> the secret and a new token', o1.json?.r === 'ok' && o1.json.s === S && /^[A-Za-z0-9_-]{43}$/.test(t1 ?? '') && t1 !== t0, JSON.stringify(o1.json));
    // The answer got lost on the device (not saved, not confirmed): the old token still opens.
    const o2 = await open1(pin, t0);
    const t2 = o2.json?.next as string;
    check('lock: not confirmed yet -> the old token still opens (a crash loses nothing)', o2.json?.r === 'ok' && o2.json.s === S && t2 !== t1);
    check('lock: the token of the lost answer is worth nothing', (await ackTok(t1)).status === 204 && (await open1(pin, t1)).json?.r === 'stale');
    check('lock: ack -> 204', (await ackTok(t2)).status === 204);
    // A stale copy: holds the token from before the owner's last confirmed unlock.
    const st = await open1(pin, t0);
    check('lock: stale token with the RIGHT PIN -> stale, no secret', st.json?.r === 'stale' && st.json.s === undefined && typeof st.json.left === 'number', JSON.stringify(st.json));
    const st2 = await open1(proofOf(), t0);
    check('lock: stale token with a wrong PIN -> the same kind of answer', st2.json?.r === 'stale' && st2.json.left === st.json.left - 1, JSON.stringify(st2.json));
    check('lock: no token at all -> stale', (await open1(pin, null)).json?.r === 'stale');
    const w2 = await open1(proofOf(), t2);
    check('lock: stale tries are counted like wrong ones (never set back by them)', w2.json?.r === 'wrong' && w2.json.left === st2.json.left - 2, JSON.stringify(w2.json));
    const o3 = await open1(pin, t2);
    const t3 = o3.json?.next as string;
    check('lock: the owner (current token, right PIN) still opens', o3.json?.r === 'ok' && o3.json.s === S);
    const w3 = await open1(proofOf(), t3);
    check('lock: showing the new token confirms it (no ack needed), and the count was set back', w3.json?.r === 'wrong' && w3.json.left === LOCK_MAX_TRIES - 1, JSON.stringify(w3.json));
    check('lock: the token before that is dead now', (await open1(pin, t2)).json?.r === 'stale');

    // The panic PIN: set while unlocked; wipes from any copy.
    check('lock: panic PIN equal to the PIN -> 409', (await signed(x, { op: 'panic', id, panic: pin })).status === 409);
    check('lock: panic PIN set', (await signed(x, { op: 'panic', id, panic })).status === 204);
    // A changed PIN is a new record with its own token; the panic PIN comes along.
    const id2 = toB64url(randomBytes(16));
    const pin2 = proofOf();
    const set2 = await signed(x, { op: 'set', id: id2, proof: pin2, panic: null, from: id, device: dev });
    check('lock: a changed PIN is a new record with a new secret and token', set2.status === 200 && set2.json?.s !== S && set2.json?.tok !== t3 && !!set2.json?.tok);
    check('lock: old record removed', (await signed(x, { op: 'del', id })).status === 204 && (await open1(pin, t3)).json?.r === 'gone');
    check('lock: the new record opens with its own token', (await open1(pin2, set2.json?.tok, id2)).json?.r === 'ok');
    // The device must be known to be forgotten: connect once as that device.
    const xc = await open(wsUrl(x, ORIGIN, dev));
    const xClosed = new Promise<number>((r) => xc.ws.once('close', (code) => r(code)));
    const wiped = await open1(panic, toB64url(randomBytes(32)), id2);
    check('lock: the panic PIN works with any token -> wiped', wiped.json?.r === 'wiped', JSON.stringify(wiped.json));
    // Its open socket is closed by the inbox (local workerd may leave it "closing" for a while),
    // and what counts: the device can't connect again.
    const xCode = await Promise.race([xClosed, new Promise<number>((r) => setTimeout(() => r(0), 3000))]);
    check("lock: the panic PIN closes the device's socket", xCode === 4003 || xc.ws.readyState >= 2, `code ${xCode}, state ${xc.ws.readyState}`);
    // (It answers its challenge and is closed in place of a hello.)
    const again = await Promise.race([status(open(wsUrl(x, ORIGIN, dev))), new Promise<string>((r) => setTimeout(() => r('timeout'), 3000))]);
    check('lock: and the device is forgotten (a reconnect is turned away, 4003)', again === 'closed 4003', again);
    check('lock: its record is gone', (await open1(pin2, set2.json?.tok, id2)).json?.r === 'gone');

    // Ten tries in a row, stale ones included, delete the secret.
    const id3 = toB64url(randomBytes(16));
    const pin3 = proofOf();
    const set3 = await signed(x, { op: 'set', id: id3, proof: pin3, panic: null, from: null, device: toB64url(randomBytes(16)) });
    let lastLeft = -1;
    for (let i = 0; i < LOCK_MAX_TRIES; i++) lastLeft = (await open1(pin3, toB64url(randomBytes(32)), id3)).json?.left;
    check('lock: 10 stale tries use up the count', lastLeft === 0, String(lastLeft));
    check('lock: then the right PIN with the right token gets nothing either', (await open1(pin3, set3.json?.tok, id3)).json?.r === 'gone');
    const flood = await Promise.all(Array.from({ length: 14 }, () => open1(pin3, set3.json?.tok, id3).then((r) => r.status)));
    check('lock: more than 12 tries a minute -> 429', flood.includes(429), flood.join());
  }

  // ---------- Read budget per sender: one sender can't pause someone's inbox ----------
  {
    const cfgReq = (set = '') => {
      const ts = Date.now();
      const nonce = toB64url(randomBytes(16));
      return api('config', { by: admin.pub, ts, nonce, sig: admin.sign(adminSigningBytes(SK, 'config', [set], ts, nonce)), set });
    };
    const defaults = (await cfgReq()).json?.defaults ?? {};
    check('settings: a sender may use 10% of an inbox\'s daily reads by default', defaults.senderReadShare === 10, JSON.stringify(defaults.senderReadShare));
    // The smallest budget there is: 1% of 10,000 rows = 100 rows a day per sender.
    const set = await cfgReq(JSON.stringify({ inboxDailyReads: 10_000, senderReadShare: 0, sendsPerMinute: 600 }));
    check('settings: the share is clamped to 1..100', set.json?.config?.senderReadShare === 1 && set.json?.config?.inboxDailyReads === 10_000);
    const join = async () => {
      const u = user();
      u.cert = (await api('join', joinBody(u, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
      return u;
    };
    const x = await join(); // the inbox under attack (its app is closed)
    const hog = await join();
    const other = await join();
    const send = async (from: User, text: string) => {
      const res = await fetch(`${BASE}/inbox/${x.pub}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: from.cert, Origin: ORIGIN },
        body: JSON.stringify(envelope(from, x.pub, text)),
      });
      return { status: res.status, text: await res.text(), wait: res.headers.get(WAIT_HEADER) };
    };
    // The owner accepts both, so every message is stored (rows read and written for each).
    const xc = await open(wsUrl(x));
    xc.ws.send(JSON.stringify({ t: 'contacts', accepted: [hog.pub, other.pub], blocked: [] }));
    await new Promise((r) => setTimeout(r, 300));
    await close(xc);
    let sent = 0;
    let over: { status: number; text: string; wait: string | null } | null = null;
    while (sent < 500 && !over) {
      const r = await send(hog, `hog ${sent}`);
      sent++;
      if (r.status === 429) over = r;
      else if (r.status !== 202) break;
    }
    check('a sender past the read budget gets 429', over?.status === 429 && /daily limit/i.test(over.text), `after ${sent} sends: ${over?.status} ${over?.text ?? ''}`);
    check('and stays refused', (await send(hog, 'again')).status === 429);
    // The budget is a day's: the answer says to wait until 00:00 UTC, so the sender's app asks once, not every minute.
    check('the 429 says to wait until 00:00 UTC (Retry-After, within 5 s)', toMidnight(over?.wait ?? null), `${over?.wait} vs ${untilMidnight(Date.now())}`);
    {
      const ok = await send(other, 'hello');
      check('another sender still gets through', ok.status === 202 && ok.wait === null);
    }
    // Other requests of the same sender are refused too, before anything is read.
    {
      const ts = Date.now();
      const res = await fetch(`${BASE}/inbox/${x.pub}/key`, { headers: { [H_FROM]: hog.pub, [H_TS]: String(ts), [H_SIG]: hog.sign(rkeyGetSigningBytes(x.pub, hog.pub, ts)), [MEMBER_HEADER]: hog.cert } });
      await res.arrayBuffer();
      check('key lookup by the sender over budget -> 429, wait until 00:00 UTC', res.status === 429 && toMidnight(res.headers.get(WAIT_HEADER)), `${res.status} ${res.headers.get(WAIT_HEADER)}`);
      const blobId = toB64url(randomBytes(16));
      const chunk = randomBytes(64);
      const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', chunk)));
      const put = await fetch(`${BASE}/inbox/${x.pub}/blob/${blobId}/0?n=1`, {
        method: 'PUT',
        headers: { [H_FROM]: hog.pub, [H_TS]: String(ts), [H_SIG]: hog.sign(blobPutSigningBytes(x.pub, blobId, 0, 1, ts, hash)), [MEMBER_HEADER]: hog.cert },
        body: chunk,
      });
      await put.arrayBuffer();
      check('upload by the sender over budget -> 429, wait until 00:00 UTC', put.status === 429 && toMidnight(put.headers.get(WAIT_HEADER)), `${put.status} ${put.headers.get(WAIT_HEADER)}`);
    }
    // The owner is not limited by it, and gets what was stored before the budget ran out.
    const back = await open(wsUrl(x));
    check('the owner still connects and gets the stored messages', await back.waitFor(2, 4000), String(back.received.length));
    check("including the other sender's", await back.waitFor(sent, 6000) && back.received.some((e) => e.from === other.pub), String(back.received.length));
    // A blocked sender: the usual 202, nothing delivered (turned away from the list kept outside the tables).
    back.ws.send(JSON.stringify({ t: 'contact', pub: other.pub, state: 'blocked' }));
    await new Promise((r) => setTimeout(r, 300));
    const before = back.received.length;
    check('a blocked sender still gets 202', (await send(other, 'blocked?')).status === 202);
    await new Promise((r) => setTimeout(r, 800));
    check('and nothing of it is delivered', back.received.length === before);
    back.ws.send(JSON.stringify({ t: 'contact', pub: other.pub, state: 'accepted' }));
    await new Promise((r) => setTimeout(r, 300));
    check('unblocked: delivered again', (await send(other, 'back')).status === 202 && (await back.waitFor(before + 1, 2500)));
    await close(back);
    const reset = await cfgReq(JSON.stringify(defaults));
    check('settings reset to defaults', reset.status === 200 && reset.json?.config?.senderReadShare === 10 && reset.json?.config?.inboxDailyReads === 300_000);
  }

  // ---------- Usage card: what waits, and for whose devices ----------
  {
    const usageReq = (u: User, fresh = '1') => {
      const ts = Date.now();
      const nonce = toB64url(randomBytes(16));
      return api('usage', { by: u.pub, ts, nonce, sig: u.sign(adminSigningBytes(SK, 'usage', [fresh], ts, nonce)), fresh });
    };
    // A new member whose app was never opened: what the admin sends waits in their inbox.
    const w = user();
    w.cert = (await api('join', joinBody(w, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
    check('usage: a message for a closed app is taken', (await post(w.pub, JSON.stringify(envelope(admin, w.pub, 'waits')), admin.cert)) === 202);
    check('usage: a member who is not the admin is refused', (await usageReq(w)).status === 403);
    const us = await usageReq(admin);
    const store = us.json?.store as { msgs: number; idleDays: number; more: number; members: Record<string, unknown>[] } | null;
    check('usage: the admin gets what the inboxes hold', us.status === 200 && !!store && store.msgs >= 1 && Array.isArray(store.members), JSON.stringify(us.json?.store));
    const mine = store?.members.find((m) => m.pub === w.pub);
    const listed = store?.members ?? [];
    // (This inbox holds one small envelope: with more than five fuller ones it is counted in `more` instead.)
    check('usage: by member: the inbox that holds it is listed, or counted', mine ? mine.msgs === 1 && Number(mine.msgBytes) > 0 && mine.idle === 0 && mine.idleDays === 0 : (store?.more ?? 0) > 0, JSON.stringify(store));
    check('usage: by member: five at most, most bytes waiting first', listed.length <= 5 && listed.every((m, i) => i === 0 || Number(listed[i - 1].msgBytes) + Number(listed[i - 1].fileBytes) >= Number(m.msgBytes) + Number(m.fileBytes)), JSON.stringify(listed));
    check('usage: by member: nothing but the owner, counts and sizes', listed.every((m) => Object.keys(m).sort().join() === 'fileBytes,files,idle,idleDays,msgBytes,msgs,pub'), JSON.stringify(listed[0]));
    check('usage: no device was away for days in this run', store?.idleDays === 0 && listed.every((m) => m.idle === 0));
  }

  // ---------- Signed registry actions: one member's limit, and the admin's remove past the read cap ----------
  // (Last: the second half shuts the registry for everyone but the admin until the settings are put back.)
  {
    const signed = (u: User, action: 'pklist' | 'members' | 'invites' | 'config' | 'remove', fields: string[], more: Record<string, unknown> = {}) => {
      const ts = Date.now();
      const nonce = toB64url(randomBytes(16));
      return fetch(`${BASE}/api/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ by: u.pub, ts, nonce, sig: u.sign(adminSigningBytes(SK, action, fields, ts, nonce)), ...more }),
      }).then(async (r) => ({ status: r.status, wait: r.headers.get(WAIT_HEADER), text: await r.text() }));
    };
    const joined = async () => {
      const u = user();
      u.cert = (await api('join', joinBody(u, 'invite', (await makeInvite(admin)).token))).json?.cert ?? '';
      return u;
    };
    const busy = await joined();
    const victim = await joined();
    const bystander = await joined();

    // One member, many signed actions in one minute: the 61st is refused, with the wait; other members are not.
    await earlyInMinute();
    const codes: number[] = [];
    let slow: { status: number; wait: string | null; text: string } | null = null;
    for (let i = 0; i < REGISTRY_SIGNED_PER_MINUTE + 5; i++) {
      const r = await signed(busy, 'pklist', []);
      codes.push(r.status);
      if (r.status === 429) slow ??= r;
    }
    check(`signed limit: ${REGISTRY_SIGNED_PER_MINUTE} a minute from one member are answered`, codes.slice(0, REGISTRY_SIGNED_PER_MINUTE).every((s) => s === 200), codes.join());
    check('signed limit: the next ones -> 429', codes.slice(REGISTRY_SIGNED_PER_MINUTE).every((s) => s === 429) && !!slow, codes.slice(REGISTRY_SIGNED_PER_MINUTE).join());
    check('signed limit: the 429 says to wait for the next minute', toNextMinute(slow?.wait ?? null), String(slow?.wait));
    check('signed limit: another member is not held up by it', (await signed(bystander, 'pklist', [])).status === 200);
    const adminCodes: number[] = [];
    for (let i = 0; i < REGISTRY_SIGNED_PER_MINUTE + 5; i++) adminCodes.push((await signed(admin, 'config', [''], { set: '' })).status);
    check('signed limit: the admin is not limited', adminCodes.every((s) => s === 200), adminCodes.join());

    // The day's read cap, set to its lowest and used up: only the admin's settings, usage and remove still work.
    const low = await signed(admin, 'config', [JSON.stringify({ registryDailyReads: 50_000 })], { set: JSON.stringify({ registryDailyReads: 50_000 }) });
    check('read cap: set to its lowest', low.status === 200 && JSON.parse(low.text).config?.registryDailyReads === 50_000, low.text.slice(0, 120));
    let shut = false;
    for (let i = 0; i < 6000 && !shut; i++) {
      const r = await signed(admin, i % 2 ? 'members' : 'invites', []);
      shut = r.status === 503;
    }
    check('read cap: used up, the registry answers 503 (also to the admin, for a list)', shut && (await signed(admin, 'members', [])).status === 503);
    const outsider = await signed(bystander, 'remove', [victim.pub], { target: victim.pub });
    check('read cap: a remove by someone who is not the admin gets the same 503, with the wait until 00:00 UTC', outsider.status === 503 && toMidnight(outsider.wait), `${outsider.status} ${outsider.wait}`);
    const gone = await signed(admin, 'remove', [victim.pub], { target: victim.pub });
    check("read cap: the admin's remove still works", gone.status === 204, `${gone.status} ${gone.text}`);
    const back = await signed(admin, 'config', [JSON.stringify({ registryDailyReads: 1_000_000 })], { set: JSON.stringify({ registryDailyReads: 1_000_000 }) });
    check('read cap: put back, the registry answers again', back.status === 200 && (await signed(admin, 'members', [])).status === 200);
    const after = await signed(admin, 'members', []);
    check('read cap: the removed member is gone from the list', after.status === 200 && !(JSON.parse(after.text).members as { pub: string }[]).some((m) => m.pub === victim.pub));
  }

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
