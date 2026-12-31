// Smoke test for held envelopes: "Remind me" and "Send later"
// (shared/src/sched.ts, the `later` frames of worker/src/inbox.ts).
// Against a local server that is already running (it starts and stops
// nothing itself). Everything goes through the real API: the times are real,
// so the run takes about AHEAD + 40 seconds.
//
//   BASE        the server (default http://127.0.0.1:8787)
//   BOOTSTRAP   its ADMIN_BOOTSTRAP (default: the local dev one; DEV_MODE=1 lets it be used again)
//   AHEAD       how far ahead the held envelopes are due, ms (default 70000:
//               a server without DEV_MODE takes nothing sooner than a minute;
//               with DEV_MODE=1 e.g. AHEAD=6000 is enough)
//   BASE2       a second server, for Send later to a contact on another
//               server (optional; BOOTSTRAP2 its secret, default the same).
//               The two are made to trust each other by this script.
//   PUSH_PORT   optional: a port this script may listen on (127.0.0.1) to
//               play the push service; needs DEV_MODE=1 and VAPID keys on BASE.
//
// Run:  node scripts/later-smoke.ts

import { createServer, type Server } from 'node:http';
import WebSocket from 'ws';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  AEAD_TAG_BYTES, LATER_KEY_MARGIN_MS, LATER_PEER_MAX_MS, LATER_SELF_MAX_MS, MAX_LATER_PEER, MAX_LATER_SELF, PROTOCOL_VERSION,
  adminSigningBytes, concat, decodePayload, encodePayload, envelopeSigningBytes, epochOf, fromB64url, joinSigningBytes, padPlain, parseEnvelope, randomBytes, rkeyExpiry,
  takeHome, toB64url, unpadPlain, utf8,
  type Envelope, type FedOp, type FedResponse, type Payload,
} from '../shared/src/index.ts';
import { answerChallenge, inboxWsUrl } from './ws-auth.ts';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8787';
const BASE2 = process.env.BASE2 ?? '';
const BOOTSTRAP = process.env.BOOTSTRAP ?? 'local-dev-bootstrap-secret-0001';
const BOOTSTRAP2 = process.env.BOOTSTRAP2 ?? BOOTSTRAP;
const AHEAD = Number(process.env.AHEAD ?? 70_000);
const PUSH_PORT = Number(process.env.PUSH_PORT ?? 0);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra ? `  (${extra})` : ''}`);
  if (ok) passes++;
  else failures++;
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const until = (t: number) => sleep(t - Date.now());

// ---------- people ----------

interface User {
  pub: string;
  cert: string;
  base: string;
  sign: (d: Uint8Array) => string;
}
function user(base: string): User {
  const sk = ed25519.utils.randomSecretKey();
  return { pub: toB64url(ed25519.getPublicKey(sk)), cert: '', base, sign: (d) => toB64url(ed25519.sign(d, sk)) };
}
async function api(base: string, path: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
  const t = await res.text();
  let json: any = null;
  try { json = JSON.parse(t); } catch {}
  return { status: res.status, json };
}
/** A server's public key, asked once: every signed registry action names the server it is for. */
const skOf = new Map<string, string>();
async function sk(base: string): Promise<string> {
  if (!skOf.has(base)) skOf.set(base, ((await (await fetch(`${base}/api/instance?n=`)).json()) as { key: string }).key);
  return skOf.get(base)!;
}
async function joinBody(u: User, kind: 'invite' | 'bootstrap', secret: string) {
  const ts = Date.now();
  return { kind, secret, pub: u.pub, ts, sig: u.sign(joinSigningBytes(await sk(u.base), kind, secret, u.pub, ts)) };
}
async function bootstrap(base: string, secret: string): Promise<User | null> {
  const admin = user(base);
  const r = await api(base, 'bootstrap', await joinBody(admin, 'bootstrap', secret));
  admin.cert = r.json?.cert ?? '';
  return r.status === 200 && admin.cert ? admin : null;
}
async function member(admin: User): Promise<User> {
  const u = user(admin.base);
  const token = toB64url(randomBytes(32));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  await api(admin.base, 'invite', { by: admin.pub, hash, ts, nonce, sig: admin.sign(adminSigningBytes(await sk(admin.base), 'invite', [hash], ts, nonce)) });
  u.cert = (await api(admin.base, 'join', await joinBody(u, 'invite', token))).json?.cert ?? '';
  return u;
}
async function fed(admin: User, op: FedOp, host = '', key = ''): Promise<{ status: number; json: FedResponse | null }> {
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  return api(admin.base, 'fed', { by: admin.pub, op, host, key, ts, nonce, sig: admin.sign(adminSigningBytes(await sk(admin.base), 'fed', [op, host, key], ts, nonce)) });
}

// ---------- a device's socket ----------

type Got = Envelope & { seq?: number; h?: string; gotAt: number };
interface Conn {
  ws: WebSocket;
  received: Got[];
  /** Every `later` frame the inbox sent on this socket. */
  later: any[];
  /** Waits for a `later` frame that `match` takes (one that came already counts). */
  frame(match: (f: any) => boolean, ms?: number): Promise<any>;
}
/** `ack` false: a device that takes what it is sent and never says so. `onEnv`: called for each envelope as it comes. */
function open(u: User, dev: string, o: { ack?: boolean; onEnv?: (e: Got) => void } = {}): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(inboxWsUrl(u.base, u, dev), { headers: { Origin: u.base } });
    const received: Got[] = [];
    const later: any[] = [];
    const waiters: (() => void)[] = [];
    ws.on('message', (data) => {
      const s = data.toString();
      if (s === 'pong') return;
      const f = JSON.parse(s);
      if (f.t === 'later') {
        later.push(f);
        waiters.forEach((w) => w());
        return;
      }
      if (f.t !== 'msgs') return;
      const got: Got[] = f.envs.map((e: Envelope, i: number) => ({ ...e, seq: f.ks?.[i] || undefined, gotAt: Date.now() }));
      received.push(...got);
      for (const e of got) o.onEnv?.(e);
      if (o.ack === false) return;
      ws.send(JSON.stringify({ t: 'ack', keys: got.map((e) => (e.seq ? { from: e.from, id: e.id, k: e.seq } : { from: e.from, id: e.id })) }));
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
    ws.on('error', (e) => reject(e));
    void answerChallenge(ws, u, u.base, dev).then((hello) => {
      if (hello === null) return reject(new Error('closed before hello'));
      if (typeof hello.cert === 'string') u.cert = hello.cert;
      resolve({
        ws,
        received,
        later,
        frame: (match, ms = 4000) =>
          new Promise((done) => {
            const look = () => {
              const f = later.find(match);
              if (!f) return false;
              clearTimeout(timer);
              done(f);
              return true;
            };
            const timer = setTimeout(() => done(later.find(match) ?? null), ms);
            if (!look()) waiters.push(look);
          }),
      });
    });
  });
}
const close = (c: Conn) => new Promise<void>((r) => { c.ws.once('close', () => r()); c.ws.close(1000); });
const newDev = () => toB64url(randomBytes(16));

// ---------- envelopes ----------

/** The server never decrypts: the payload bytes go as they are, padded like the app pads them. `at`: the envelope's own time. */
function heldEnv(from: User, to: string, at: number, payload: Payload, k = to === from.pub ? epochOf(at) : epochOf(Date.now()), id = toB64url(randomBytes(16))): Envelope {
  const unsigned = {
    v: PROTOCOL_VERSION, id, from: from.pub, to, ts: at, k,
    ek: toB64url(randomBytes(32)), kc: toB64url(randomBytes(1088)), re: epochOf(Date.now()), rk: toB64url(randomBytes(32)),
    ct: toB64url(concat([padPlain(encodePayload(payload)), new Uint8Array(AEAD_TAG_BYTES)])),
  };
  return { ...unsigned, sig: from.sign(envelopeSigningBytes(unsigned)) };
}
const NOTE = 'n'.repeat(22);
const reminder = (me: User, at: number, k?: number): Envelope =>
  heldEnv(me, me.pub, at, { t: 'sync', op: 'reminder', peer: me.pub, id: NOTE, q: { id: NOTE, author: me.pub, kind: 'text', snippet: 'call the bank' } }, k);
const text = (from: User, to: string, at: number, t: string, k?: number, id?: string): Envelope => heldEnv(from, to, at, { t: 'text', text: t, name: 'smoke' }, k, id);
function said(e: Envelope): Payload | null {
  const raw = fromB64url(e.ct);
  const plain = raw ? unpadPlain(raw.slice(0, raw.length - AEAD_TAG_BYTES)) : null;
  return plain ? decodePayload(plain) : null;
}
const textOf = (e: Envelope | undefined): string => {
  const p = e ? said(e) : null;
  return p?.t === 'text' ? p.text : '';
};
/** Is the envelope as its sender signed it (after the mark of the server it came through is taken off)? */
function sigOk(g: Got): boolean {
  const { seq: _s, gotAt: _g, ...wire } = g;
  const env = parseEnvelope(takeHome(wire).env);
  const sig = env ? fromB64url(env.sig) : null;
  const pub = env ? fromB64url(env.from) : null;
  return !!env && !!sig && !!pub && ed25519.verify(sig, envelopeSigningBytes(env), pub);
}

/** `put`: resolves with the inbox's status (0: no answer). */
async function put(c: Conn, env: Envelope, at: number, far: { h?: string; hk?: string } = {}): Promise<number> {
  const before = c.later.length;
  c.ws.send(JSON.stringify({ t: 'later', op: 'put', at, env, ...far }));
  const f = await c.frame((x) => c.later.indexOf(x) >= before && x.op === 'put' && x.id === env.id && x.to === env.to);
  return f?.s ?? 0;
}
async function del(c: Conn, to: string, id: string): Promise<number> {
  const before = c.later.length;
  c.ws.send(JSON.stringify({ t: 'later', op: 'del', to, id }));
  const f = await c.frame((x) => c.later.indexOf(x) >= before && x.op === 'del' && x.id === id && x.to === to);
  return f?.s ?? 0;
}
async function list(c: Conn): Promise<{ id: string; to: string; at: number; s: number }[]> {
  const before = c.later.length;
  c.ws.send(JSON.stringify({ t: 'later', op: 'list' }));
  const f = await c.frame((x) => c.later.indexOf(x) >= before && x.op === 'list');
  return f?.list ?? [];
}
const count = (c: Conn, id: string) => c.received.filter((e) => e.id === id).length;

// ---------- the push service, played here (optional) ----------

const pushes: { path: string; ttl: string; urgency: string; topic: string; bytes: number }[] = [];
function pushServer(): Promise<Server | null> {
  if (!PUSH_PORT) return Promise.resolve(null);
  return new Promise((done) => {
    const s = createServer((req, res) => {
      let n = 0;
      req.on('data', (d: Buffer) => (n += d.length));
      req.on('end', () => {
        pushes.push({ path: req.url ?? '', ttl: String(req.headers.ttl ?? ''), urgency: String(req.headers.urgency ?? ''), topic: String(req.headers.topic ?? ''), bytes: n });
        res.writeHead(201).end();
      });
    });
    s.once('error', () => done(null));
    s.listen(PUSH_PORT, '127.0.0.1', () => done(s));
  });
}

// ---------- the run ----------

async function main(): Promise<void> {
  console.log(`later-smoke: ${BASE}${BASE2 ? ` and ${BASE2}` : ''}, held envelopes due ${Math.round(AHEAD / 1000)} s ahead`);
  const admin = await bootstrap(BASE, BOOTSTRAP);
  if (!admin) {
    check('the server is there and takes the bootstrap secret (DEV_MODE=1)', false, `${BASE}: start it first, see the top of this file`);
    return;
  }
  const me = await member(admin);
  const ann = await member(admin);
  const bob = await member(admin);
  const capR = await member(admin);
  const capS = await member(admin);
  const dev1 = newDev();
  const dev2 = newDev();
  // An inbox knows a device once it connected: both of mine, and the others' one each.
  const c1 = await open(me, dev1);
  let c2 = await open(me, dev2);
  const annDev = newDev();
  const ac = await open(ann, annDev);
  const bobDev = newDev();
  await close(await open(bob, bobDev));
  // Ann and Bob know me: my scheduled messages are no message requests.
  ac.ws.send(JSON.stringify({ t: 'contact', pub: me.pub, state: 'accepted' }));
  check('setup: two devices of mine, a contact online, one offline', c1.ws.readyState === WebSocket.OPEN && c2.ws.readyState === WebSocket.OPEN && ac.ws.readyState === WebSocket.OPEN);

  // --- the rules of put, answered at once ---
  {
    const now = Date.now();
    check('list: nothing is held at first', (await list(c1)).length === 0);
    const far = now + LATER_SELF_MAX_MS + MIN;
    check('put: 4 weeks and a minute ahead is refused (400)', (await put(c1, reminder(me, far), far)) === 400);
    const ok28 = now + LATER_SELF_MAX_MS - MIN;
    const env28 = reminder(me, ok28);
    check('put: just under 4 weeks is held (202)', (await put(c1, env28, ok28)) === 202);
    check('del: it is taken back (200), a second time it is not held (404)', (await del(c1, me.pub, env28.id)) === 200 && (await del(c1, me.pub, env28.id)) === 404);
    const in3 = now + 3 * DAY;
    check('put: sealed to another day than the delivery day is refused (410)', (await put(c1, reminder(me, in3, epochOf(now)), in3)) === 410);
    check('put: too soon is refused (400)', (await put(c1, reminder(me, now + 500), now + 500)) === 400);
    const t = now + AHEAD;
    check("put: the envelope's own time must be the time it is held until (400)", (await put(c1, reminder(me, t), t + 1000)) === 400);
    check('put: an envelope of someone else is refused (400)', (await put(c1, text(ann, me.pub, t, 'not mine'), t)) === 400);
    const forged = { ...reminder(me, t), ek: toB64url(randomBytes(32)) };
    check('put: a signature that does not fit is refused (400)', (await put(c1, forged, t)) === 400);
    const week = now + LATER_PEER_MAX_MS + MIN;
    check('put to someone else: 7 days and a minute ahead is refused (400)', (await put(c1, text(me, ann.pub, week, 'too far'), week)) === 400);
    const old = epochOf(now) - 5;
    const pastKey = rkeyExpiry(old) - LATER_KEY_MARGIN_MS + MIN;
    check('put to someone else: a key that expires before the time is refused (410)', (await put(c1, text(me, ann.pub, pastKey, 'old key', old), pastKey)) === 410);
    check('list: nothing of all that is held', (await list(c1)).length === 0);
  }

  // --- the limits (their own accounts: what they hold is left there) ---
  {
    const rc = await open(capR, newDev());
    const base = Date.now() + 20 * DAY;
    const envs = Array.from({ length: MAX_LATER_SELF }, (_, i) => reminder(capR, base + i * 1000));
    const res = await Promise.all(envs.map((e) => put(rc, e, e.ts)));
    check(`limit: ${MAX_LATER_SELF} reminders are held`, res.every((s) => s === 202), res.filter((s) => s !== 202).join());
    const one = reminder(capR, base + 99_000);
    check('limit: the 51st is refused (507)', (await put(rc, one, one.ts)) === 507);
    const again = heldEnv(capR, capR.pub, base + 5 * 60_000, said(envs[0])!, undefined, envs[0].id);
    check('limit: a new time for one that is held still fits (it replaces it)', (await put(rc, again, again.ts)) === 202 && (await list(rc)).length === MAX_LATER_SELF);
    await close(rc);
    const sc = await open(capS, newDev());
    const at = Date.now() + 2 * DAY;
    const msgs = Array.from({ length: MAX_LATER_PEER }, (_, i) => text(capS, ann.pub, at + i * 1000, `scheduled ${i}`));
    const res2 = await Promise.all(msgs.map((e) => put(sc, e, e.ts)));
    check(`limit: ${MAX_LATER_PEER} scheduled messages are held`, res2.every((s) => s === 202), res2.filter((s) => s !== 202).join());
    const more = text(capS, ann.pub, at + 99_000, 'one too many');
    check('limit: the 21st is refused (507)', (await put(sc, more, more.ts)) === 507);
    const own = reminder(capS, at);
    check('limit: a reminder still fits next to them (the two are counted apart)', (await put(sc, own, own.ts)) === 202);
    await close(sc);
  }

  // --- the second server, for a contact who lives there ---
  let far: User | null = null;
  let fc: Conn | null = null;
  let host2 = '';
  if (BASE2) {
    const admin2 = await bootstrap(BASE2, BOOTSTRAP2);
    host2 = new URL(BASE2).host;
    const host1 = new URL(BASE).host;
    if (!admin2) check('the second server is there and takes its bootstrap secret', false, BASE2);
    else {
      const p1 = await fed(admin, 'probe', host2);
      const a1 = p1.json?.probe ? await fed(admin, 'add', host2, p1.json.probe.key) : await fed(admin, 'list');
      const p2 = await fed(admin2, 'probe', host1);
      const a2 = p2.json?.probe ? await fed(admin2, 'add', host1, p2.json.probe.key) : await fed(admin2, 'list');
      const trusts = (r: { json: FedResponse | null }, h: string) => !!r.json?.peers.some((p) => p.host === h);
      check('the two servers trust each other', trusts(a1.json ? a1 : await fed(admin, 'list'), host2) && trusts(a2.json ? a2 : await fed(admin2, 'list'), host1), `${p1.json?.error ?? ''} ${p2.json?.error ?? ''}`);
      far = await member(admin2);
      fc = await open(far, newDev());
      fc.ws.send(JSON.stringify({ t: 'contact', pub: me.pub, state: 'accepted' }));
    }
  }

  // --- the push service, played here: device 2 has a subscription and goes to the background ---
  const pushSrv = await pushServer();
  if (PUSH_PORT) {
    check('push: this script listens as the push service', !!pushSrv, `port ${PUSH_PORT}`);
    c2.ws.send(JSON.stringify({ t: 'push', endpoint: `http://127.0.0.1:${PUSH_PORT}/push/dev2`, p256dh: toB64url(randomBytes(65)), auth: toB64url(randomBytes(16)) }));
    c1.ws.send(JSON.stringify({ t: 'push', endpoint: `http://127.0.0.1:${PUSH_PORT}/push/dev1`, p256dh: toB64url(randomBytes(65)), auth: toB64url(randomBytes(16)) }));
  }

  // --- everything that is due at T is put now ---
  const T = Date.now() + AHEAD + 4000;
  const rem = reminder(me, T); // arrives on both devices
  const remOff = reminder(me, T + 3500); // device 2 is offline by then: stored for it
  const remGone = reminder(me, T); // cancelled before T
  const races = [-120, 0, 150].map((off) => ({ off, env: reminder(me, T + 1000) })); // cancelled around their time
  const toAnn = text(me, ann.pub, T, 'see you at five');
  const edited = text(me, ann.pub, T, 'first wording');
  const toBob = text(me, bob.pub, T, 'for when you are back'); // Bob is offline at T
  const cancelled = text(me, ann.pub, T, 'never mind');
  const toFar = far ? text(me, far.pub, T, 'across two servers') : null;
  const nowhere = text(me, ann.pub, T, 'to a server nobody trusts');
  const puts: [string, Envelope, { h?: string; hk?: string }?][] = [
    ['a reminder', rem], ['a reminder for an offline device', remOff], ['a reminder to cancel', remGone], ...races.map((r, i): [string, Envelope] => [`a reminder to race ${i + 1}`, r.env]),
    ['a message to a contact', toAnn], ['a message to edit', edited], ['a message to an offline contact', toBob], ['a message to cancel', cancelled],
    ...(toFar ? [['a message to a contact on the second server', toFar, { h: host2 }] as [string, Envelope, { h: string }]] : []),
    ['a message through a server that is not trusted', nowhere, { h: 'unknown.example.org' }],
  ];
  for (const [name, env, where] of puts) check(`put: ${name} is held (202)`, (await put(c1, env, env.ts, where)) === 202);
  // An edit: the same recipient and id again, with the new text. One is held, not two.
  const edited2 = text(me, ann.pub, T, 'second wording', undefined, edited.id);
  check('put: the same id again replaces it (an edit)', (await put(c1, edited2, T)) === 202 && (await list(c1)).filter((e) => e.id === edited.id).length === 1);
  const held = await list(c1);
  check('list: everything that was put, with its time', puts.every(([, e]) => held.some((h) => h.id === e.id && h.to === e.to && h.at === e.ts && h.s === 0)), `${held.length} held`);
  check('list: my other device sees the same', (await list(c2)).length === held.length);

  // A change that comes while that very envelope is being delivered (its device is slow to say it has it,
  // so the delivery is still under way when the change arrives): refused with 409, nothing is replaced.
  const slow = await member(admin);
  const slowRem = reminder(slow, T);
  let midPut: Promise<number> | null = null;
  let sl: Conn | null = null;
  sl = await open(slow, newDev(), {
    ack: false,
    onEnv: (e) => {
      if (e.id !== slowRem.id || midPut || !sl) return;
      const again = heldEnv(slow, slow.pub, Date.now() + AHEAD + 60_000, said(slowRem)!, undefined, slowRem.id);
      midPut = put(sl, again, again.ts);
    },
  });
  check('put: a reminder for a device that is slow to answer is held (202)', (await put(sl, slowRem, T)) === 202);

  // Cancelled well before their time.
  check('del: a reminder before its time (200)', (await del(c2, me.pub, remGone.id)) === 200);
  check('del: a scheduled message before its time (200)', (await del(c1, ann.pub, cancelled.id)) === 200);

  // Device 2 goes away (the app in the background), then offline for the second reminder.
  if (PUSH_PORT) c2.ws.send(JSON.stringify({ t: 'away' }));

  // --- nothing before its time ---
  await until(T - 2500);
  const early = [rem, remOff, remGone, ...races.map((r) => r.env)].some((e) => count(c1, e.id) || count(c2, e.id)) || ac.received.length > 0 || (fc?.received.length ?? 0) > 0;
  check('nothing arrives before its time', !early);
  check('nothing is said about a scheduled message before its time', !c1.later.some((f) => f.op === 'done'));

  // --- at T ---
  // The races: a del sent around the moment of delivery. Either it was in time (200, nothing arrives) or not (404, it arrives): never both, never neither.
  const racing = Promise.all(
    races.map(async (r) => {
      await until(r.env.ts + r.off);
      return { ...r, s: await del(c1, me.pub, r.env.id) };
    }),
  );
  await until(T + 2000);
  await close(c2); // offline for remOff (due at T + 3.5 s)
  const raced = await racing;
  await until(T + 8000);

  check('reminder: arrives on my first device, once', count(c1, rem.id) === 1);
  check('reminder: arrived on my second device, once (before it went offline)', count(c2, rem.id) === 1);
  const got = c1.received.find((e) => e.id === rem.id);
  check('reminder: it is the envelope I sealed, with its own time', !!got && got.ts === T && got.from === me.pub && got.to === me.pub && sigOk(got) && got.k === epochOf(T));
  check('reminder: not before its time, and soon after', !!got && got.gotAt >= T - 50 && got.gotAt <= T + 4000, got ? `${got.gotAt - T} ms after T` : 'never');
  const pl = got ? said(got) : null;
  check('reminder: what it carries', pl?.t === 'sync' && pl.op === 'reminder' && pl.id === NOTE && pl.q.snippet === 'call the bank');
  check('reminder: a cancelled one never arrives', count(c1, remGone.id) === 0 && count(c2, remGone.id) === 0);
  {
    const mid = midPut ? await (midPut as Promise<number>) : -1;
    check('put for an envelope that is being delivered right now: 409', mid === 409, mid === -1 ? 'the reminder never arrived' : String(mid));
    const sent = sl.received.find((e) => e.id === slowRem.id);
    const pl2 = sent ? said(sent) : null;
    check('...it went as it was, with its own time', !!sent && sent.ts === T && pl2?.t === 'sync' && pl2.op === 'reminder');
    check('...and nothing took its place: it is not held any more', !(await list(sl)).some((e) => e.id === slowRem.id));
    const anew = heldEnv(slow, slow.pub, Date.now() + AHEAD + 60_000, said(slowRem)!, undefined, slowRem.id);
    check('after the delivery a put is an ordinary put again (202), and can be taken back (200)', (await put(sl, anew, anew.ts)) === 202 && (await del(sl, slow.pub, anew.id)) === 200);
    await close(sl);
  }
  for (const r of raced) {
    const n = count(c1, r.env.id);
    check(`race (del ${r.off} ms around its time): ${r.s === 200 ? 'taken back, nothing arrives' : 'too late, it arrives once'}`, (r.s === 200 && n === 0) || (r.s === 404 && n === 1), `del ${r.s}, arrived ${n}`);
  }

  // My second device comes back: the reminder it missed waits for it, once; the first one is not sent again.
  c2 = await open(me, dev2);
  await sleep(1500);
  check('reminder: the device that was offline gets it when it comes back, once', count(c2, remOff.id) === 1 && c2.received.find((e) => e.id === remOff.id)?.seq !== undefined && count(c1, remOff.id) === 1);
  check('reminder: what the device already had is not sent again', count(c2, rem.id) === 0);

  // Send later, on this server.
  const annGot = ac.received.filter((e) => e.from === me.pub);
  const first = annGot.find((e) => e.id === toAnn.id);
  check('send later: arrives at the contact, once', annGot.filter((e) => e.id === toAnn.id).length === 1 && textOf(first) === 'see you at five');
  check("send later: the envelope's time is the time I picked", !!first && first.ts === T && sigOk(first) && first.gotAt >= T - 50, first ? `${first.gotAt - T} ms after T` : 'never');
  check('send later: an edited one arrives once, with the new text', annGot.filter((e) => e.id === edited.id).length === 1 && textOf(annGot.find((e) => e.id === edited.id)) === 'second wording');
  check('send later: a cancelled one never arrives', !annGot.some((e) => e.id === cancelled.id));
  check('send later: nothing else arrived', annGot.length === 2, `${annGot.length} envelopes`);
  const done = (id: string, c: Conn) => c.later.filter((f) => f.op === 'done' && f.id === id);
  check('send later: my device is told it was handed over (202)', done(toAnn.id, c1).length === 1 && done(toAnn.id, c1)[0].s === 202 && done(toAnn.id, c1)[0].to === ann.pub && done(edited.id, c1)[0]?.s === 202);
  check('send later: an offline contact counts as handed over (their inbox keeps it)', done(toBob.id, c1)[0]?.s === 202);
  const bc = await open(bob, bobDev);
  await sleep(1500);
  const bobGot = bc.received.filter((e) => e.id === toBob.id);
  check('send later: the offline contact gets it on their next connect, once', bobGot.length === 1 && bobGot[0].ts === T && bobGot[0].seq !== undefined && textOf(bobGot[0]) === 'for when you are back');
  await close(bc);

  // Send later, to the second server.
  if (toFar && fc && far) {
    const g = fc.received.filter((e) => e.id === toFar.id);
    check('send later across servers: arrives at the contact on the second server, once', g.length === 1 && textOf(g[0]) === 'across two servers');
    check("send later across servers: its own time, its sender's signature, and the mark of the server it came through", !!g[0] && g[0].ts === T && sigOk(g[0]) && g[0].h === new URL(BASE).host, g[0] ? `h=${g[0].h}` : 'never');
    check('send later across servers: my device is told (202)', done(toFar.id, c1)[0]?.s === 202);
  }

  // A server that is not on the admin's list: not sent, not failed yet; my inbox tries again later.
  const left = await list(c1);
  const stuck = left.find((e) => e.id === nowhere.id);
  check('send later to a server nobody trusts: still held, to be tried again later', !!stuck && stuck.s === 0 && stuck.at > T + 30_000 && done(nowhere.id, c1).length === 0, stuck ? `next try in ${Math.round((stuck.at - Date.now()) / 1000)} s` : 'not held');
  check('del: it can still be taken back (200)', (await del(c1, ann.pub, nowhere.id)) === 200);
  check('list: nothing is left', (await list(c1)).length === 0, JSON.stringify(await list(c1)));
  check('del after the time: not held (404)', (await del(c1, me.pub, rem.id)) === 404 && (await del(c1, ann.pub, toAnn.id)) === 404);

  // The push for a reminder: device 2 was in the background at T, device 1 in front.
  if (PUSH_PORT && pushSrv) {
    const p2 = pushes.filter((p) => p.path === '/push/dev2');
    check('push: the device in the background is pushed for the reminder', p2.length >= 1, `${pushes.length} pushes in all`);
    check('push: keys that are no good give an empty push with the headers of a message push', p2.length > 0 && p2[0].bytes === 0 && p2[0].ttl === '86400' && p2[0].urgency === 'high' && p2[0].topic === 'cha7-new', JSON.stringify(p2[0] ?? {}));
    check('push: the device in front is not pushed', pushes.filter((p) => p.path === '/push/dev1').length === 0);
    await new Promise<void>((r) => pushSrv.close(() => r()));
  }

  for (const c of [c1, c2, ac, ...(fc ? [fc] : [])]) await close(c).catch(() => {});
}

main()
  .catch((e) => check('the run finished', false, e instanceof Error ? e.message : String(e)))
  .finally(() => {
    console.log(failures === 0 ? `\nAll ${passes} later smoke checks passed.` : `\n${failures} failed, ${passes} passed.`);
    process.exit(failures ? 1 : 0);
  });
