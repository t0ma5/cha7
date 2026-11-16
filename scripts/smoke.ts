// Local end-to-end smoke test (Phase 1). Needs DEV_MODE=1 in worker/.dev.vars
// (the bootstrap secret is reused on every run).
// Needs both dev servers running:  npm run dev:worker   and   npm run pages -w web
// Then:  npm run smoke   (optionally BASE=http://localhost:8788)

import WebSocket from 'ws';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MAX_BODY_BYTES,
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  adminSigningBytes,
  authSigningBytes,
  joinSigningBytes,
  MAX_STRANGER_MESSAGES,
  RATE_PER_MINUTE,
  decodePayload,
  encodePayload,
  fromB64url,
  envelopeSigningBytes,
  randomBytes,
  toB64url,
  utf8,
  type Envelope,
} from '../shared/src/index.ts';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8788';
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
  return { kind, secret, pub: u.pub, ts, sig: u.sign(joinSigningBytes(kind, secret, u.pub, ts)) };
}

async function makeInvite(admin: User): Promise<{ status: number; token: string }> {
  const token = toB64url(randomBytes(16));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  const r = await api('invite', { admin: admin.pub, hash, ts, nonce, sig: admin.sign(adminSigningBytes('invite', [hash], ts, nonce)) });
  return { status: r.status, token };
}

function wsUrl(u: User, origin = ORIGIN): string {
  const ts = Date.now();
  const n = toB64url(randomBytes(16));
  const s = u.sign(authSigningBytes(u.pub, origin, ts, n));
  return `${WS_BASE}/inbox/${u.pub}/ws?ts=${ts}&n=${n}&s=${s}`;
}

interface Conn {
  ws: WebSocket;
  received: Envelope[];
  waitFor(count: number, ms: number): Promise<boolean>;
}

/** Resolves with an open connection, or rejects with the HTTP status. */
function open(url: string, origin = ORIGIN, autoAck = true): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    const received: Envelope[] = [];
    const waiters: (() => void)[] = [];
    ws.on('message', (data) => {
      const s = data.toString();
      if (s === 'pong') return;
      const f = JSON.parse(s);
      if (f.t === 'msgs') {
        received.push(...f.envs);
        if (autoAck) ws.send(JSON.stringify({ t: 'ack', keys: f.envs.map((e: Envelope) => ({ from: e.from, id: e.id })) }));
        waiters.forEach((w) => w());
      }
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
    ws.on('error', (e) => reject(e));
    ws.on('open', () =>
      resolve({
        ws,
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

function envelope(from: User, to: string, text: string): Envelope {
  const unsigned = {
    v: PROTOCOL_VERSION,
    id: toB64url(randomBytes(16)),
    from: from.pub,
    to,
    ts: Date.now(),
    nonce: toB64url(randomBytes(24)),
    // The server never decrypts, so the smoke test can send the payload bytes as-is.
    ct: toB64url(encodePayload({ t: 'text', text, name: 'smoke' })),
  };
  return { ...unsigned, sig: from.sign(envelopeSigningBytes(unsigned)) };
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

const status = (p: Promise<unknown>) => p.then(() => 'open', (e: Error) => e.message);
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
  check('non-admin cannot invite', (await makeInvite(stranger)).status === 403);
  const ja = await api('join', joinBody(a, 'invite', invA.token));
  check('A joins with invite', ja.status === 200 && ja.json?.admin === false);
  a.cert = ja.json?.cert ?? '';
  check('used invite refused for another key', (await api('join', joinBody(stranger, 'invite', invA.token))).status === 403);
  check('same key re-join is idempotent', (await api('join', joinBody(a, 'invite', invA.token))).status === 200);
  check('unknown invite refused', (await api('join', joinBody(stranger, 'invite', toB64url(randomBytes(16))))).status === 403);
  const forged = joinBody(stranger, 'invite', invB.token);
  check('join signed by another key refused', (await api('join', { ...forged, pub: b.pub })).status === 401);
  const jb = await api('join', joinBody(b, 'invite', invB.token));
  check('B joins with invite', jb.status === 200);
  b.cert = jb.json?.cert ?? '';
  senderCert = a.cert;

  // Membership gates
  check('non-member cannot open inbox', (await status(open(wsUrl(stranger)))) === '401');
  check('send without certificate -> 403', (await post(b.pub, JSON.stringify(envelope(a, b.pub, 'x')), null)) === 403);
  check("send with someone else's certificate -> 403", (await post(b.pub, JSON.stringify(envelope(a, b.pub, 'x')), b.cert)) === 403);
  check('send to non-member inbox -> 202 (uniform)', (await post(stranger.pub, JSON.stringify(envelope(a, stranger.pub, 'x')))) === 202);

  // Routing / validation in the Pages Function
  check('bad path -> 404', (await fetch(`${BASE}/inbox/not-a-key/ws`)).status === 404);
  check('static page bypasses Functions', (await fetch(`${BASE}/`)).status === 200);

  // Auth
  const url = wsUrl(b);
  const bConn = await open(url);
  check('B (member) connects through Pages Function -> DO', bConn.ws.readyState === WebSocket.OPEN);
  check('replayed auth URL rejected', (await status(open(url))) === '401');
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
  const p0 = decodePayload(fromB64url(bConn.received[0]?.ct ?? '') ?? new Uint8Array());
  check('payload intact', p0?.t === 'text' && p0.text === 'hello from A');

  // Duplicate is accepted (202) but not delivered again
  check('duplicate -> 202', (await post(b.pub, JSON.stringify(e1))) === 202);
  check('duplicate not redelivered', !(await bConn.waitFor(2, 1000)));

  // Rejections
  const tampered = { ...envelope(a, b.pub, 'x'), ct: toB64url(utf8('changed')) };
  check('tampered envelope -> 400', (await post(b.pub, JSON.stringify(tampered))) === 400);
  check('envelope for another inbox -> 400', (await post(a.pub, JSON.stringify(envelope(a, b.pub, 'x')))) === 400);
  {
    const old = { ...envelope(a, b.pub, 'x'), v: 1 };
    const { sig: _s, ...unsignedOld } = old;
    check('old v1 (plaintext) envelope -> 400', (await post(b.pub, JSON.stringify({ ...unsignedOld, sig: a.sign(envelopeSigningBytes(unsignedOld)) }))) === 400);
  }
  check('oversize body -> 413', (await post(b.pub, 'x'.repeat(MAX_BODY_BYTES + 1))) === 413);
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
    return { by: u.pub, ts, nonce, sig: u.sign(adminSigningBytes(action, fields, ts, nonce)) };
  };
  const c = user();
  const invC = await makeInvite(admin);
  const jc = await api('join', joinBody(c, 'invite', invC.token));
  c.cert = jc.json?.cert ?? '';
  check('C joins', jc.status === 200);

  let got429 = false;
  for (let i = 0; i < RATE_PER_MINUTE + 1 && !got429; i++) {
    got429 = (await post(admin.pub, JSON.stringify(envelope(c, admin.pub, `burst ${i}`)), c.cert)) === 429;
  }
  check(`rate limit: >${RATE_PER_MINUTE}/min from one sender -> 429`, got429);

  const membersReq = signedReq(admin, 'members', []);
  const ml = await api('members', membersReq);
  const pubs: string[] = (ml.json?.members ?? []).map((m: { pub: string }) => m.pub);
  check('admin lists members', ml.status === 200 && pubs.includes(a.pub) && pubs.includes(c.pub));
  check('replayed signed request refused', (await api('members', membersReq)).status === 401);
  check('non-admin cannot list members', (await api('members', signedReq(a, 'members', []))).status === 403);
  check('admin cannot delete own account', (await api('delete', signedReq(admin, 'delete', [admin.pub]))).status === 409);

  const cConn = await open(wsUrl(c));
  const cClosed = new Promise<number>((r) => cConn.ws.once('close', (code) => r(code)));
  const rm = await api('remove', { ...signedReq(admin, 'remove', [c.pub]), target: c.pub });
  check('admin removes C -> 204', rm.status === 204, String(rm.status));
  check("removed member's open socket closed with 4001", (await cClosed) === 4001);
  check('removed member cannot open inbox', (await status(open(wsUrl(c)))) === '401');
  const fresh = user();
  const invF = await makeInvite(admin);
  fresh.cert = (await api('join', joinBody(fresh, 'invite', invF.token))).json?.cert ?? '';
  check('removed member cannot send (certificate revoked)', (await post(fresh.pub, JSON.stringify(envelope(c, fresh.pub, 'x')), c.cert)) === 403);
  const invC2 = await makeInvite(admin);
  check('removed key cannot rejoin', (await api('join', joinBody(c, 'invite', invC2.token))).status === 403);
  check('remove non-member -> 404', (await api('remove', { ...signedReq(admin, 'remove', [c.pub]), target: c.pub })).status === 404);

  const del = await api('delete', signedReq(fresh, 'delete', [fresh.pub]));
  check('member deletes own account -> 204', del.status === 204);
  check('deleted account cannot open inbox', (await status(open(wsUrl(fresh)))) === '401');
  check('signed delete for someone else refused', (await api('delete', { ...signedReq(a, 'delete', [b.pub]), by: b.pub })).status === 401);

  // ---------- Review fixes ----------
  {
    const hash = toB64url(randomBytes(32));
    const ts = Date.now();
    const bad = { hash, ts, nonce: toB64url(randomBytes(16)), sig: toB64url(randomBytes(64)) };
    const r1 = (await api('invite', { ...bad, admin: admin.pub })).status;
    const r2 = (await api('invite', { ...bad, admin: a.pub })).status;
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
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
