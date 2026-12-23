// Federation step 1, end to end: TWO local cha7 servers that trust each other
// (shared/src/fed.ts, worker/src/fed.ts). The script starts both itself, each
// with its own data folder and its own CERT_KEY (so its own server key), and
// stops them when it is done (by process id). A third, made-up server inside
// this script plays the server on another version, the one whose key changes,
// and the one that floods.
//
//   server A  http://127.0.0.1:8801     server B  http://127.0.0.1:8802
//   made-up   http://127.0.0.1:8803     (inspector ports 8804, 8805)
//
// Needs the app built (npm run build) and worker/.dev.vars. Nothing here
// touches a Cloudflare account. Takes about four minutes (three limits are
// counted per minute, each in a minute of its own).
// Run: npm run smoke:fed      KEEP=1 keeps the data folders and logs.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  AEAD_TAG_BYTES, FED_KEY_HEADER, FED_OUT_PER_MINUTE_PER_MEMBER, FED_REASON_HEADER, FED_REQUESTS_PER_MINUTE, FED_SENDS_PER_MINUTE_PER_INBOX, FED_SIG_HEADER, FED_TS_HEADER,
  FED_V_HEADER, HOME_HEADER, H_FROM, H_SIG, H_TS, MAX_FED_PEERS, MAX_STRANGER_MESSAGES, MEMBER_HEADER, PROTOCOL_VERSION, PUSH_HEADER, WAIT_HEADER,
  adminSigningBytes, concat, decodePayload, encodePayload, envelopeSigningBytes, epochOf, fedReasonText, fedSigningBytes, fedStateText, fromB64url, joinSigningBytes, padPlain,
  parseContactLink, contactFragment, parseEnvelope, randomBytes, rkeyGetSigningBytes, rkeySigningBytes, serverKeyFrom, signCert, signInstance, signServer, takeHome, toB64url,
  unpadPlain, utf8, verifyCert, verifyInstance, verifyServer, homeMatches,
  fedAnswerBytes, blobPutSigningBytes, blobGetSigningBytes, H_NONCE, H_READERS, HOME_KEY_HEADER, moveBody,
  type Envelope, type FedOp, type FedResponse, type Payload, type ServerKey,
} from '../shared/src/index.ts';
import { answerChallenge, inboxWsUrl } from './ws-auth.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = join(ROOT, 'worker');
const WRANGLER = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const BOOTSTRAP = 'fed-smoke-bootstrap-secret-0001';
const KEEP = process.env.KEEP === '1';
const TMP = join(tmpdir(), `cha7-fed-smoke-${process.pid}`);

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra ? `  (${extra})` : ''}`);
  if (ok) passes++;
  else failures++;
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Per-minute limits count in whole minutes: a burst that must stay in one waits here if the minute is nearly over. */
async function earlyInMinute(left: number): Promise<void> {
  const rest = 60_000 - (Date.now() % 60_000);
  if (rest < left) {
    console.log(`      (waiting ${Math.ceil(rest / 1000)} s for the next minute)`);
    await sleep(rest + 300);
  }
}
/** A limit that must start at zero: the start of the next minute. */
async function nextMinute(): Promise<void> {
  const rest = 60_000 - (Date.now() % 60_000);
  console.log(`      (waiting ${Math.ceil(rest / 1000)} s for the next minute)`);
  await sleep(rest + 300);
}

// ---------- the two servers ----------

interface Srv {
  name: string;
  port: number;
  inspector: number;
  host: string;
  base: string;
  certKey: string;
  proc: ChildProcess | null;
}
const srv = (name: string, port: number, inspector: number): Srv => ({ name, port, inspector, host: `127.0.0.1:${port}`, base: `http://127.0.0.1:${port}`, certKey: toB64url(randomBytes(32)), proc: null });
const A = srv('a', 8801, 8804);
const B = srv('b', 8802, 8805);
const FAKE_PORT = 8803;
const FAKE_HOST = `127.0.0.1:${FAKE_PORT}`;

function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = createTcp();
    s.once('error', () => done(false));
    s.listen(port, '127.0.0.1', () => s.close(() => done(true)));
  });
}

/** VAPID keys from worker/.dev.vars (push is not tested here; the Worker only wants them to be there). */
function devVar(name: string): string {
  const file = join(WORKER, '.dev.vars');
  if (!existsSync(file)) return '';
  const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim() : '';
}

async function instanceOf(s: Srv): Promise<{ key: string; v: number } | null> {
  const n = toB64url(randomBytes(16));
  try {
    const res = await fetch(`${s.base}/api/instance?n=${n}`);
    if (res.status !== 200) return null;
    const a = await res.json();
    return (await verifyInstance(s.base, n, a)) ? (a as { key: string; v: number }) : null;
  } catch {
    return null;
  }
}

async function start(s: Srv): Promise<boolean> {
  const envFile = join(TMP, `${s.name}.env`);
  writeFileSync(
    envFile,
    [`ALLOWED_ORIGINS=${s.base}`, 'DEV_MODE=1', `CERT_KEY=${s.certKey}`, `ADMIN_BOOTSTRAP=${BOOTSTRAP}`, `VAPID_PRIVATE_JWK=${devVar('VAPID_PRIVATE_JWK')}`, `VAPID_PUBLIC=${devVar('VAPID_PUBLIC')}`, ''].join('\n'),
  );
  const log = openSync(join(TMP, `${s.name}.log`), 'a');
  s.proc = spawn(
    process.execPath,
    [
      WRANGLER, 'dev', '--port', String(s.port), '--ip', '127.0.0.1', '--inspector-port', String(s.inspector), '--infer-origin-from-routes=false',
      '--env-file', envFile, '--var', `ALLOWED_ORIGINS:${s.base}`, '--persist-to', join(TMP, `${s.name}-state`), '--show-interactive-dev-session=false',
    ],
    { cwd: WORKER, stdio: ['ignore', log, log], windowsHide: true },
  );
  for (let i = 0; i < 180; i++) {
    if (s.proc.exitCode !== null) return false;
    if (await instanceOf(s)) return true;
    await sleep(500);
  }
  return false;
}

/** Stops one server: its own process and the children it started, by process id. */
async function stop(s: Srv): Promise<void> {
  const p = s.proc;
  s.proc = null;
  if (!p || p.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
  else p.kill('SIGTERM');
  for (let i = 0; i < 40; i++) {
    if ((await portFree(s.port)) && (await portFree(s.inspector))) return;
    await sleep(250);
  }
}

// ---------- people ----------

interface User {
  pub: string;
  cert: string;
  home: Srv;
  dev: string;
  sign: (d: Uint8Array) => string;
}
function user(home: Srv): User {
  const sk = ed25519.utils.randomSecretKey();
  return { pub: toB64url(ed25519.getPublicKey(sk)), cert: '', home, dev: toB64url(randomBytes(16)), sign: (d) => toB64url(ed25519.sign(d, sk)) };
}

async function api(s: Srv, path: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${s.base}/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: s.base }, body: JSON.stringify(body) });
  const t = await res.text();
  let json: any = null;
  try { json = JSON.parse(t); } catch {}
  return { status: res.status, json };
}
/** A server's public key, asked once: every signed registry action names the server it is for. */
const skOf = new Map<string, string>();
async function sk(s: Srv): Promise<string> {
  if (!skOf.has(s.base)) skOf.set(s.base, ((await (await fetch(`${s.base}/api/instance?n=`)).json()) as { key: string }).key);
  return skOf.get(s.base)!;
}
async function joinBody(u: User, kind: 'invite' | 'bootstrap', secret: string) {
  const ts = Date.now();
  return { kind, secret, pub: u.pub, ts, sig: u.sign(joinSigningBytes(await sk(u.home), kind, secret, u.pub, ts)) };
}
async function bootstrap(s: Srv): Promise<User> {
  const admin = user(s);
  const r = await api(s, 'bootstrap', await joinBody(admin, 'bootstrap', BOOTSTRAP));
  admin.cert = r.json?.cert ?? '';
  return admin;
}
async function member(admin: User): Promise<User> {
  const u = user(admin.home);
  const token = toB64url(randomBytes(32));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  await api(admin.home, 'invite', { by: admin.pub, hash, ts, nonce, sig: admin.sign(adminSigningBytes(await sk(admin.home), 'invite', [hash], ts, nonce)) });
  u.cert = (await api(admin.home, 'join', await joinBody(u, 'invite', token))).json?.cert ?? '';
  return u;
}
/** The admin's Federation card: one signed action. */
async function fed(admin: User, op: FedOp, host = '', key = ''): Promise<{ status: number; json: FedResponse | null }> {
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  return api(admin.home, 'fed', { by: admin.pub, op, host, key, ts, nonce, sig: admin.sign(adminSigningBytes(await sk(admin.home), 'fed', [op, host, key], ts, nonce)) });
}
const row = (r: { json: FedResponse | null }, host: string) => r.json?.peers.find((p) => p.host === host);

// ---------- a member's socket on their own server ----------

type Got = Envelope & { seq?: number; h?: string };
interface Conn {
  ws: WebSocket;
  hello: any;
  received: Got[];
  waitFor(count: number, ms?: number): Promise<boolean>;
  frame(t: string, ms?: number): Promise<any>;
}
function open(u: User): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(inboxWsUrl(u.home.base, u, u.dev), { headers: { Origin: u.home.base } });
    const received: Got[] = [];
    const waiters: (() => void)[] = [];
    ws.on('message', (data) => {
      const s = data.toString();
      if (s === 'pong') return;
      const f = JSON.parse(s);
      if (f.t !== 'msgs') return;
      const got: Got[] = f.envs.map((e: Envelope, i: number) => ({ ...e, seq: f.ks?.[i] || undefined }));
      received.push(...got);
      ws.send(JSON.stringify({ t: 'ack', keys: got.map((e) => (e.seq ? { from: e.from, id: e.id, k: e.seq } : { from: e.from, id: e.id })) }));
      waiters.forEach((w) => w());
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
    ws.on('error', (e) => reject(e));
    ws.on('close', (code) => reject(new Error(`closed ${code}`)));
    void answerChallenge(ws, u, u.home.base, u.dev).then((hello) => {
      if (hello === null) return;
      if (typeof hello.cert === 'string') u.cert = hello.cert;
      resolve({
        ws,
        hello,
        received,
        waitFor: (count, ms = 3000) =>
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
        frame: (t, ms = 3000) =>
          new Promise((done) => {
            const on = (d: WebSocket.RawData) => {
              const s = d.toString();
              if (s === 'pong') return;
              const f = JSON.parse(s);
              if (f.t !== t) return;
              clearTimeout(timer);
              ws.off('message', on);
              done(f);
            };
            const timer = setTimeout(() => {
              ws.off('message', on);
              done(null);
            }, ms);
            ws.on('message', on);
          }),
      });
    });
  });
}
const close = (c: Conn) => new Promise<void>((r) => { c.ws.once('close', () => r()); c.ws.close(1000); });
/** An inbox exists once its owner connected: every member here does, once. */
async function wake(...users: User[]): Promise<void> {
  for (const u of users) await close(await open(u));
}

// ---------- messages ----------

/** The server never decrypts: the payload bytes go as they are, padded like the app pads them. */
function envelope(from: User, to: string, payload: Payload): Envelope {
  const unsigned = {
    v: PROTOCOL_VERSION,
    id: toB64url(randomBytes(16)),
    from: from.pub,
    to,
    ts: Date.now(),
    k: epochOf(Date.now()),
    ek: toB64url(randomBytes(32)),
    kc: toB64url(randomBytes(1088)),
    re: epochOf(Date.now()),
    rk: toB64url(randomBytes(32)),
    ct: toB64url(concat([padPlain(encodePayload(payload)), new Uint8Array(AEAD_TAG_BYTES)])),
  };
  return { ...unsigned, sig: from.sign(envelopeSigningBytes(unsigned)) };
}
const text = (from: User, to: string, t: string) => envelope(from, to, { t: 'text', text: t, name: 'smoke' } as Payload);
/** What an envelope says (this script's envelopes are not encrypted). */
function said(e: Envelope): Payload | null {
  const raw = fromB64url(e.ct);
  const plain = raw ? unpadPlain(raw.slice(0, raw.length - AEAD_TAG_BYTES)) : null;
  return plain ? decodePayload(plain) : null;
}
const textOf = (e: Envelope): string => {
  const p = said(e);
  return p?.t === 'text' ? p.text : '';
};
/** As the app takes a message off the socket: the server it came through, and the envelope the sender signed. */
function taken(g: Got | undefined): { home: string; env: Envelope | null; sigOk: boolean } {
  if (!g) return { home: '', env: null, sigOk: false };
  const { seq: _seq, ...wire } = g;
  const t = takeHome(wire);
  const env = parseEnvelope(t.env);
  const sig = env ? fromB64url(env.sig) : null;
  const pub = env ? fromB64url(env.from) : null;
  return { home: t.home, env, sigOk: !!env && !!sig && !!pub && ed25519.verify(sig, envelopeSigningBytes(env), pub) };
}

interface Sent {
  status: number;
  fed: string | null;
  wait: string | null;
  json: any;
  /** What my server's answer says about the other server: its address now and its key (step 4). */
  home?: string | null;
  homeKey?: string | null;
  /** fakeAsk: the answer carries the asked server's signature over this request and status; and that header as it came. */
  signed?: boolean;
  answerSig?: string;
}
/** A member's send through their own server. `home`: the server the other person lives on. */
async function send(u: User, to: string, body: unknown, opt: { home?: string | null; homeKey?: string; cert?: string | null; push?: string } = {}): Promise<Sent> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Origin: u.home.base, [PUSH_HEADER]: opt.push ?? '1' };
  const cert = opt.cert === undefined ? u.cert : opt.cert;
  if (cert) headers[MEMBER_HEADER] = cert;
  if (opt.home) headers[HOME_HEADER] = opt.home;
  if (opt.homeKey) headers[HOME_KEY_HEADER] = opt.homeKey;
  const res = await fetch(`${u.home.base}/inbox/${to}/send`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const t = await res.text();
  let json: any = null;
  try { json = JSON.parse(t); } catch {}
  return { status: res.status, fed: res.headers.get(FED_REASON_HEADER), wait: res.headers.get(WAIT_HEADER), json, home: res.headers.get(HOME_HEADER), homeKey: res.headers.get(HOME_KEY_HEADER) };
}
/** A member asks for someone's current rotating key (to write to them). */
async function getKey(u: User, of: string, home: string | null, opt: { cert?: string | null; signer?: User } = {}): Promise<Sent> {
  const ts = Date.now();
  const headers: Record<string, string> = { [H_FROM]: u.pub, [H_TS]: String(ts), [H_SIG]: (opt.signer ?? u).sign(rkeyGetSigningBytes(of, u.pub, ts)) };
  const cert = opt.cert === undefined ? u.cert : opt.cert;
  if (cert) headers[MEMBER_HEADER] = cert;
  if (home) headers[HOME_HEADER] = home;
  const res = await fetch(`${u.home.base}/inbox/${of}/key`, { headers });
  const t = await res.text();
  let json: any = null;
  try { json = JSON.parse(t); } catch {}
  return { status: res.status, fed: res.headers.get(FED_REASON_HEADER), wait: res.headers.get(WAIT_HEADER), json };
}
/**
 * A member uploads one chunk of a file for `to` through their own server (step 2). `home`: the
 * other person's server. `signer`: who signs the chunk (another key = a forged upload).
 */
async function putChunk(u: User, to: string, home: string | null, id: string, idx: number, n: number, chunk: Uint8Array, opt: { signer?: User; readers?: string } = {}): Promise<Sent> {
  const ts = Date.now();
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', chunk)));
  const headers: Record<string, string> = { [H_FROM]: u.pub, [H_TS]: String(ts), [H_SIG]: (opt.signer ?? u).sign(blobPutSigningBytes(to, id, idx, n, ts, hash)), [MEMBER_HEADER]: u.cert };
  if (home) headers[HOME_HEADER] = home;
  if (opt.readers) headers[H_READERS] = opt.readers;
  const res = await fetch(`${u.home.base}/inbox/${to}/blob/${id}/${idx}?n=${n}`, { method: 'PUT', headers, body: chunk });
  const t = await res.text();
  let json: any = null;
  try { json = JSON.parse(t); } catch {}
  return { status: res.status, fed: res.headers.get(FED_REASON_HEADER), wait: res.headers.get(WAIT_HEADER), json };
}
/** The owner downloads a chunk from their OWN server (a file lies in the recipient's inbox). Null: not there. */
async function getChunk(owner: User, id: string, idx: number): Promise<Uint8Array | null> {
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  const res = await fetch(`${owner.home.base}/inbox/${owner.pub}/blob/${id}/${idx}`, {
    headers: { [H_TS]: String(ts), [H_NONCE]: nonce, [H_SIG]: owner.sign(blobGetSigningBytes(owner.pub, id, idx, ts, nonce)) },
  });
  if (res.status !== 200) {
    await res.arrayBuffer();
    return null;
  }
  return new Uint8Array(await res.arrayBuffer());
}
/** Random bytes of any size (getRandomValues fills at most 64 KB at a time). */
function bigRandom(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65_536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65_536)));
  return out;
}
const sameBytes = (x: Uint8Array | null, y: Uint8Array) => !!x && x.length === y.length && x.every((v, i) => v === y[i]);
const tell = (r: Sent) => `${r.status} ${r.fed ?? '-'} wait ${r.wait ?? '-'}`;
const toNextMinute = (wait: string | null) => wait !== null && /^\d+$/.test(wait) && Number(wait) >= 1 && Number(wait) <= 60;

// ---------- the made-up third server ----------

const fake = {
  key: null as unknown as ServerKey,
  v: PROTOCOL_VERSION,
  server: null as Server | null,
  /** The same server on the IPv6 loopback address (where `localhost` may point). */
  server6: null as Server | null,
  /** What other servers passed on to it. */
  got: [] as { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string }[],
  /** When it made requests of its own (to count a minute's worth). */
  asked: [] as number[],
  /**
   * How it answers requests from other servers (step 2: a real cha7 signs every answer):
   * 'sign' with its key; 'none' unsigned (an older cha7, or a proxy in between);
   * 'other' signed with another key than its own (something else at its address);
   * 'down': no answer at all, /api/instance included.
   */
  answer: 'sign' as 'sign' | 'none' | 'other' | 'down',
  /** Says in /api/instance that it signs its answers (`fed`, step 4). False: an older cha7 that says nothing. */
  saysSigns: true,
  /** Every request that reached it, answered or not. */
  hits: 0,
};
async function fakeStart(): Promise<void> {
  fake.key = await serverKeyFrom(randomBytes(32));
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://${FAKE_HOST}`);
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      void (async () => {
        fake.hits++;
        if (fake.answer === 'down') return req.socket.destroy();
        if (url.pathname === '/api/instance') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          const inst: Record<string, unknown> = { ...(await signInstance(fake.key, `http://${req.headers.host ?? FAKE_HOST}`, fake.v, url.searchParams.get('n') ?? '')) };
          if (!fake.saysSigns) delete inst.fed;
          return res.end(JSON.stringify(inst));
        }
        if (url.pathname === '/version.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ build: 'fake0001', v: fake.v, built: '2026-12-01' }));
        }
        fake.got.push({ method: req.method ?? '', path: url.pathname, headers: req.headers, body });
        const status = url.pathname === '/api/peer' ? 204 : url.pathname.endsWith('/send') || url.pathname.includes('/blob/') ? 202 : 404;
        // Step 2: the answer carries the server's signature over the request's signature and the status.
        const asked = String(req.headers['cha7-server-sig'] ?? '');
        const headers: Record<string, string> = {};
        if (asked && fake.answer !== 'none') {
          const signer = fake.answer === 'other' ? await serverKeyFrom(randomBytes(32)) : fake.key;
          headers[FED_SIG_HEADER] = await signServer(signer, fedAnswerBytes(fake.key.pub, asked, status));
        }
        res.writeHead(status, headers).end();
      })();
    });
  };
  fake.server = createHttp(handler);
  await new Promise<void>((r) => fake.server!.listen(FAKE_PORT, '127.0.0.1', () => r()));
  const six = createHttp(handler);
  await new Promise<void>((r) => {
    six.once('error', () => r()); // no IPv6 here: fine
    six.listen(FAKE_PORT, '::1', () => {
      fake.server6 = six;
      r();
    });
  });
}
const closeHttp = (s: Server | null) => new Promise<void>((r) => (s ? s.close(() => r()) : r()));
const fakeStop = async () => {
  await closeHttp(fake.server);
  await closeHttp(fake.server6);
};

/** Each real server's key, asked once (to check the signature on its answers). */
const keyOf = new Map<string, string>();
/** A request the made-up server signs and sends to a real one, as worker/src/fed.ts does. Every part can be bent. */
async function fakeAsk(
  to: Srv,
  method: 'GET' | 'POST',
  path: string,
  o: { body?: string; from?: string; cert?: string; key?: ServerKey; v?: number; ts?: number; signedFor?: string; sentBody?: string; headers?: Record<string, string> } = {},
): Promise<Sent> {
  const key = o.key ?? fake.key;
  const body = o.body ?? '';
  const ts = o.ts ?? Date.now();
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(body))));
  const sig = await signServer(key, fedSigningBytes({ key: key.pub, to: o.signedFor ?? to.host, method, path, ts, body: hash, from: o.from ?? '', cert: o.cert ?? '' }));
  const headers: Record<string, string> = { [FED_KEY_HEADER]: key.pub, [FED_TS_HEADER]: String(ts), [FED_V_HEADER]: String(o.v ?? PROTOCOL_VERSION), [FED_SIG_HEADER]: sig, ...(o.headers ?? {}) };
  if (o.from) headers[H_FROM] = o.from;
  if (o.cert) headers[MEMBER_HEADER] = o.cert;
  if (method === 'POST') headers['Content-Type'] = 'application/json';
  fake.asked.push(Date.now());
  const res = await fetch(`${to.base}${path}`, { method, headers, ...(method === 'POST' ? { body: o.sentBody ?? body } : {}) });
  const t = await res.text();
  let json: any = null;
  try { json = JSON.parse(t); } catch {}
  // Is the answer signed by that server, over this very request and status?
  const answer = res.headers.get(FED_SIG_HEADER) ?? '';
  if (!keyOf.has(to.host)) keyOf.set(to.host, (await instanceOf(to))?.key ?? '');
  const theirKey = keyOf.get(to.host) ?? '';
  const signed = !!answer && !!theirKey && (await verifyServer(theirKey, answer, fedAnswerBytes(theirKey, sig, res.status)));
  return { status: res.status, fed: res.headers.get(FED_REASON_HEADER), wait: res.headers.get(WAIT_HEADER), json, signed, answerSig: answer };
}
/** A member of the made-up server: their certificate is signed with its key. */
async function fakeMember(key = fake.key): Promise<User> {
  const u = user(A);
  u.cert = await signCert(key, u.pub, Date.now());
  return u;
}

// ---------- the run ----------

async function main(): Promise<void> {
  await fakeStart();
  // ----- two servers, two keys -----
  const ia = await instanceOf(A);
  const ib = await instanceOf(B);
  check('two servers run, each says who it is', !!ia && !!ib);
  check('each has its own key', !!ia && !!ib && ia.key !== ib.key);
  check('both speak the same protocol version', ia?.v === PROTOCOL_VERSION && ib?.v === PROTOCOL_VERSION);
  if (!ia || !ib) return;

  const adminA = await bootstrap(A);
  const adminB = await bootstrap(B);
  check('each server has its own admin', !!adminA.cert && !!adminB.cert);
  const a = await member(adminA);
  const b = await member(adminB);
  const c = await member(adminB);
  check('members joined: one on A, two on B', !!a.cert && !!b.cert && !!c.cert);
  check("a member's certificate is signed by their own server, not by the other", (await verifyCert(ia.key, a.pub, a.cert, Date.now())) && !(await verifyCert(ib.key, a.pub, a.cert, Date.now())));
  await wake(a, b, c);

  // ----- before any trust -----
  {
    const r = await send(a, b.pub, text(a, b.pub, 'no trust yet'), { home: B.host });
    check('no trust yet: a message for a member of another server is refused: untrusted', r.status === 403 && r.fed === 'untrusted', tell(r));
    check('...and the words say so', fedReasonText(r.fed ?? '', B.host).includes("isn't trusted by your admin"));
    const k = await getKey(a, b.pub, B.host);
    check('no trust yet: their key is not fetched either', k.status === 403 && k.fed === 'untrusted', tell(k));
    const direct = await fetch(`${B.base}/inbox/${b.pub}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: B.base, [MEMBER_HEADER]: a.cert }, body: JSON.stringify(text(a, b.pub, 'straight to B')) });
    await direct.arrayBuffer();
    check("a member of A cannot write to B's inbox directly (B did not sign that certificate)", direct.status === 403, String(direct.status));
    const r2 = await fakeAsk(B, 'GET', '/api/peer');
    check('a server nobody added gets no answer about itself: refused', r2.status === 403 && r2.fed === 'refused', tell(r2));
    check('...and that answer is signed: the request was really signed by the key it names', r2.signed === true);
    // Only a request this server verified gets its signature on the answer.
    const notMine = await fakeAsk(B, 'GET', '/api/peer', { signedFor: 'elsewhere.example' });
    check('a request signed for another address -> 401, and the answer carries no signature', notMine.status === 401 && !notMine.answerSig, `${tell(notMine)} ${notMine.answerSig}`);
    const changed = await fakeAsk(B, 'POST', '/api/peer', { body: '{"at":"a.example"}', sentBody: '{"at":"b.example"}' });
    check('a request whose body is not the signed one -> 401, no signature on the answer', changed.status === 401 && !changed.answerSig, tell(changed));
    const late = await fakeAsk(B, 'GET', '/api/peer', { ts: Date.now() - 3600_000 });
    check('a rightly signed request with a wrong clock -> 401, and that answer is signed', late.status === 401 && late.signed === true, tell(late));
  }

  // ----- the admins trust each other -----
  {
    check('the card: a member who is no admin gets nothing', (await fed(a, 'list')).status === 403);
    const empty = await fed(adminA, 'list');
    check('the card: this server\'s key, its version, an empty list', empty.status === 200 && empty.json?.key === ia.key && empty.json.v === PROTOCOL_VERSION && empty.json.peers.length === 0 && empty.json.max === MAX_FED_PEERS, JSON.stringify(empty.json));
    check('add: junk is no address', !!(await fed(adminA, 'probe', 'not a host')).json?.error && !!(await fed(adminA, 'probe', 'https://x.example/path')).json?.error);
    check('add: this server itself is refused', ((await fed(adminA, 'probe', A.host)).json?.error ?? '').includes('this server itself'));
    check('add: an address where nothing answers', ((await fed(adminA, 'probe', '127.0.0.1:8807')).json?.error ?? '').includes('No cha7 server answered'));
    const probe = await fed(adminA, 'probe', B.host);
    check('add, step 1: the other server answers with its key (the admin compares the fingerprint)', probe.json?.probe?.host === B.host && probe.json.probe.key === ib.key && probe.json.probe.v === PROTOCOL_VERSION, JSON.stringify(probe.json));
    check('...nothing is on the list yet', probe.json?.peers.length === 0);
    const wrong = await fed(adminA, 'add', B.host, ia.key);
    check('add, step 2: with another key than the server shows, nothing is added', !!wrong.json?.error && wrong.json.peers.length === 0);
    const added = await fed(adminA, 'add', B.host, ib.key);
    check('add, step 2: with the compared key it is on the list', row(added, B.host)?.key === ib.key && !added.json?.error, JSON.stringify(added.json));
    check('...B has not added A yet, and the card says so', row(added, B.host)?.state === 'refused' && fedStateText(row(added, B.host)!).includes('not added you'), row(added, B.host)?.state);
    check('add: the same server twice is refused', ((await fed(adminA, 'add', B.host, ib.key)).json?.error ?? '').includes('on the list already'));

    // One-sided trust carries nothing, in either direction.
    const out = await send(a, b.pub, text(a, b.pub, 'one-sided'), { home: B.host });
    check('one-sided trust: A passes the message on, B refuses it: refused', out.status === 403 && out.fed === 'refused', tell(out));
    const back = await send(b, a.pub, text(b, a.pub, 'one-sided back'), { home: A.host });
    check('one-sided trust: a member of B cannot write to A (B\'s admin did not add A): untrusted', back.status === 403 && back.fed === 'untrusted', tell(back));

    const p2 = await fed(adminB, 'probe', A.host);
    const added2 = await fed(adminB, 'add', A.host, p2.json?.probe?.key ?? '');
    check('B adds A: connected at once (A has B already)', row(added2, A.host)?.state === 'ok' && row(added2, A.host)?.key === ia.key, JSON.stringify(added2.json));
    const checked = await fed(adminA, 'check', B.host);
    check('A: "Check now" finds B connected, online, the same version', row(checked, B.host)?.state === 'ok' && row(checked, B.host)?.online === true && row(checked, B.host)?.fileV === PROTOCOL_VERSION, JSON.stringify(row(checked, B.host)));
    const listed = await fed(adminA, 'list');
    check('A: the list shows B, with its build day', listed.json?.peers.length === 1 && /^\d{4}-\d{2}-\d{2}$/.test(row(listed, B.host)?.built ?? ''), JSON.stringify(listed.json?.peers));
    const peer = await fetch(`${B.base}/api/peer`);
    await peer.arrayBuffer();
    check('nobody else learns who is on a list (an unsigned question gets 400)', peer.status === 400, String(peer.status));
  }

  // ----- contact links -----
  {
    const link = `${B.base}/#${contactFragment(b.pub, 'Bea', B.host)}`;
    const p = parseContactLink(link, A.host);
    check("B's member's contact link names server B; pasted on A it is a contact on B", p?.pub === b.pub && p.home === B.host && p.name === 'Bea');
    check('...and on B itself it is a contact here', parseContactLink(link, B.host)?.home === '');
  }

  // ----- the key lookup, then text both ways -----
  const bc = await open(b);
  const ac = await open(a);
  {
    const none = await getKey(a, b.pub, B.host);
    check('key lookup across servers before the owner published one -> 404', none.status === 404, tell(none));
    const cur = epochOf(Date.now());
    const xk = toB64url(randomBytes(32));
    const mk = toB64url(randomBytes(1184));
    const answer = bc.frame('rkeys');
    bc.ws.send(JSON.stringify({ t: 'rkeys', mode: 'first', keys: [{ e: cur, x: xk, m: mk, sig: b.sign(rkeySigningBytes(b.pub, cur, xk, mk)) }] }));
    check('B\'s member publishes a rotating key on their own server', (await answer)?.s === 200);
    const k = await getKey(a, b.pub, B.host);
    const sig = typeof k.json?.sig === 'string' ? fromB64url(k.json.sig) : null;
    check("A's member gets it through A, signed by its owner (a server in between cannot swap it)", k.status === 200 && k.json?.x === xk && k.json.m === mk && !!sig && ed25519.verify(sig, rkeySigningBytes(b.pub, k.json.e, k.json.x, k.json.m), fromB64url(b.pub)!), tell(k));
    check('key lookup: signed by someone else -> 401', (await getKey(a, b.pub, B.host, { signer: c })).status === 401);
    check('key lookup: without a certificate -> 403', (await getKey(a, b.pub, B.host, { cert: null })).status === 403);
    const gone = await getKey(a, toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey())), B.host);
    check('key lookup: nobody with that key on B -> 404', gone.status === 404, tell(gone));
  }
  {
    const r = await send(a, b.pub, text(a, b.pub, 'hello from A'), { home: B.host });
    check('A -> B: a text is taken (202)', r.status === 202 && r.fed === null, tell(r));
    check('...and arrives on B\'s member\'s socket', (await bc.waitFor(1)) && textOf(bc.received[0]) === 'hello from A');
    const t = taken(bc.received[0]);
    check('...marked by server B with the server it came through', t.home === A.host, t.home);
    check('...and without the mark it is the envelope the sender signed', t.sigOk && t.env?.from === a.pub && t.env.to === b.pub);
    check('...which the app takes for a contact pinned to A, and for nobody pinned elsewhere', homeMatches(A.host, t.home) && !homeMatches('', t.home) && !homeMatches(FAKE_HOST, t.home));

    const back = await send(b, a.pub, text(b, a.pub, 'hello from B'), { home: A.host });
    check('B -> A: the answer is taken', back.status === 202, tell(back));
    check('...and arrives, marked with server B', (await ac.waitFor(1)) && textOf(ac.received[0]) === 'hello from B' && taken(ac.received[0]).home === B.host && taken(ac.received[0]).sigOk);
    // Read receipts are envelopes like any other (the server cannot tell): no push for them.
    const receipt = await send(b, a.pub, envelope(b, a.pub, { t: 'receipt', kind: 'read', ids: [bc.received[0].id] } as Payload), { home: A.host, push: '0' });
    const got = (await ac.waitFor(2)) ? said(ac.received[1]) : null;
    check('B -> A: the read receipt for that text arrives', receipt.status === 202 && got?.t === 'receipt' && got.kind === 'read' && got.ids[0] === bc.received[0].id, tell(receipt));
    const receipt2 = await send(a, b.pub, envelope(a, b.pub, { t: 'receipt', kind: 'delivered', ids: [ac.received[0].id] } as Payload), { home: B.host, push: '0' });
    const got2 = (await bc.waitFor(2)) ? said(bc.received[1]) : null;
    check('A -> B: a delivered receipt arrives', receipt2.status === 202 && got2?.t === 'receipt' && got2.kind === 'delivered', tell(receipt2));
    const batch = await send(a, b.pub, [text(a, b.pub, 'one'), text(a, b.pub, 'two')], { home: B.host });
    check('A -> B: a backlog of two in one request', batch.status === 200 && JSON.stringify(batch.json?.s) === '[202,202]' && (await bc.waitFor(4)) && textOf(bc.received[3]) === 'two', `${tell(batch)} ${JSON.stringify(batch.json)}`);
    // (The same message sent twice: as on one server, the app drops the second copy by its id.)
    // Stored for someone who is offline, with the mark.
    await close(bc);
    const later = await send(a, b.pub, text(a, b.pub, 'while you were away'), { home: B.host });
    const bc2 = await open(b);
    check('A -> B: stored while B\'s member is offline, handed out later with the mark', later.status === 202 && (await bc2.waitFor(1)) && textOf(bc2.received[0]) === 'while you were away' && taken(bc2.received[0]).home === A.host);
    await close(bc2);
  }
  const bcon = await open(b);

  // ----- what a member cannot do through their own server -----
  {
    const stranger = user(A);
    const env = text(a, b.pub, 'x');
    check('out: without a certificate -> 403', (await send(a, b.pub, env, { home: B.host, cert: null })).status === 403);
    check("out: with another member's certificate -> 403", (await send(a, b.pub, env, { home: B.host, cert: adminA.cert })).status === 403);
    check("out: with a certificate of the other server -> 403", (await send(a, b.pub, env, { home: B.host, cert: b.cert })).status === 403);
    check('out: someone who is no member -> 403', (await send(stranger, b.pub, text(stranger, b.pub, 'x'), { home: B.host, cert: await signCert(await serverKeyFrom(randomBytes(32)), stranger.pub, Date.now()) })).status === 403);
    check('out: a server address that is none -> untrusted', (await send(a, b.pub, env, { home: 'not a host' })).fed === 'untrusted' && (await send(a, b.pub, env, { home: 'https://evil.example/x' })).fed === 'untrusted');
    check('out: a server that is not on the list -> untrusted (nothing is asked of it)', (await send(a, b.pub, env, { home: FAKE_HOST })).fed === 'untrusted' && fake.got.length === 0);
    const selfHome = await send(a, a.pub, text(a, a.pub, 'x'), { home: A.host });
    check('out: naming this server itself goes the ordinary local way (step 3: a group names every member\'s server, mine too)', selfHome.status === 202 && selfHome.fed === null, tell(selfHome));
    const junk = await send(a, b.pub, '{"not":"an envelope"}', { home: B.host });
    check('out: junk is refused here, never passed on -> 400', junk.status === 400, tell(junk));
    const marked = await send(a, b.pub, { ...env, h: FAKE_HOST }, { home: B.host });
    check('out: a sender cannot mark a message with a server of their choice -> 400', marked.status === 400, tell(marked));
    const mixed = await send(a, b.pub, [text(a, b.pub, 'mine'), text(adminA, b.pub, 'not mine')], { home: B.host });
    check('out: a batch from two senders -> 400', mixed.status === 400, tell(mixed));
    // Only the key lookup, the send and a file chunk's upload cross. A certificate, a socket, a download: not there.
    const ts = Date.now();
    const cert = await fetch(`${A.base}/inbox/${b.pub}/cert`, { headers: { [HOME_HEADER]: B.host, [H_TS]: String(ts), [H_SIG]: a.sign(utf8('x')) } });
    await cert.arrayBuffer();
    check('out: anything but a send, a key lookup or a chunk upload -> unsupported', cert.status === 403 && cert.headers.get(FED_REASON_HEADER) === 'unsupported', `${cert.status} ${cert.headers.get(FED_REASON_HEADER)}`);
  }

  // ----- files across servers (step 2) -----
  {
    const MBYTES = 1024 * 1024;
    // b has not accepted a yet: someone on another server gets no file budget there.
    const sid = toB64url(randomBytes(16));
    const sbytes = randomBytes(5000);
    const sput = await putChunk(a, b.pub, B.host, sid, 0, 1, sbytes);
    check('files: from someone not accepted on the other server -> answered 202, nothing kept', sput.status === 202 && (await getChunk(b, sid, 0)) === null, tell(sput));
    // b accepts a: a two-chunk file goes A -> B and lies in b's inbox on B.
    bcon.ws.send(JSON.stringify({ t: 'contact', pub: a.pub, state: 'accepted' }));
    await sleep(300);
    const id = toB64url(randomBytes(16));
    const c0 = bigRandom(Math.floor(1.4 * MBYTES));
    const c1 = bigRandom(300_000);
    const p0 = await putChunk(a, b.pub, B.host, id, 0, 2, c0);
    const p1 = await putChunk(a, b.pub, B.host, id, 1, 2, c1);
    check('files: A -> B, a two-chunk file (1.4 MB + 300 KB) is taken', p0.status === 202 && p1.status === 202, `${tell(p0)} | ${tell(p1)}`);
    check('...and b downloads both chunks from their own server, byte for byte', sameBytes(await getChunk(b, id, 0), c0) && sameBytes(await getChunk(b, id, 1), c1));
    check('...A keeps nothing of it (a file lies once, with the recipient)', (await getChunk(a, id, 0)) === null);
    // The other way: a accepts b, b sends a voice-message-sized file to a.
    ac.ws.send(JSON.stringify({ t: 'contact', pub: b.pub, state: 'accepted' }));
    await sleep(300);
    const vid = toB64url(randomBytes(16));
    const voice = bigRandom(60_000);
    const vp = await putChunk(b, a.pub, A.host, vid, 0, 1, voice);
    check('files: B -> A, a small file is taken and lies in a\'s inbox on A', vp.status === 202 && sameBytes(await getChunk(a, vid, 0), voice), tell(vp));
    // What may not pass.
    const forged = await putChunk(a, b.pub, B.host, toB64url(randomBytes(16)), 0, 1, randomBytes(2000), { signer: c });
    check('files: a chunk signed by someone else is refused at the sender\'s own server (401), never passed on', forged.status === 401 && forged.fed === null, tell(forged));
    const shared = await putChunk(a, b.pub, B.host, toB64url(randomBytes(16)), 0, 1, randomBytes(2000), { readers: b.pub });
    check('files: a file shared with several readers (group media) -> unsupported', shared.status === 403 && shared.fed === 'unsupported', tell(shared));
    const bad = await putChunk(a, b.pub, B.host, toB64url(randomBytes(16)), 3, 2, randomBytes(2000));
    check('files: a chunk number past the end -> 400 at the sender\'s server', bad.status === 400, tell(bad));
    const untrusted = await putChunk(a, b.pub, FAKE_HOST, toB64url(randomBytes(16)), 0, 1, randomBytes(2000));
    check('files: to a server not on the list -> untrusted, nothing asked of it', untrusted.status === 403 && untrusted.fed === 'untrusted' && fake.got.length === 0, tell(untrusted));
  }

  // ----- the made-up server: on B's list, the same version -----
  const fm = await fakeMember();
  {
    const p = await fed(adminB, 'probe', FAKE_HOST);
    const added = await fed(adminB, 'add', FAKE_HOST, p.json?.probe?.key ?? '');
    check('B adds a third server: connected', row(added, FAKE_HOST)?.state === 'ok' && added.json?.peers.length === 2, JSON.stringify(added.json));
    check('...which was asked once, signed by B, for that address', fake.got.some((g) => g.path === '/api/peer' && g.headers['cha7-server'] === ib.key));
    const before = bcon.received.length;
    const env = text(fm, b.pub, 'from the third server');
    const ok = await fakeAsk(B, 'POST', `/inbox/${b.pub}/send`, { body: JSON.stringify(env), from: fm.pub, cert: fm.cert });
    check('third server -> B: its member\'s text is taken and arrives marked with that server', ok.status === 202 && (await bcon.waitFor(before + 1)) && taken(bcon.received[before]).home === FAKE_HOST, tell(ok));

    const body = JSON.stringify(text(fm, b.pub, 'bent'));
    const path = `/inbox/${b.pub}/send`;
    const at = bcon.received.length;
    const r1 = await fakeAsk(B, 'POST', path, { body, from: fm.pub, cert: fm.cert, sentBody: JSON.stringify(text(fm, b.pub, 'swapped')) });
    check('in: a body other than the signed one -> 401', r1.status === 401, tell(r1));
    const r2 = await fakeAsk(B, 'POST', path, { body, from: fm.pub, cert: fm.cert, signedFor: A.host });
    check('in: a request signed for another server (replayed here) -> 401', r2.status === 401, tell(r2));
    const r3 = await fakeAsk(B, 'POST', path, { body, from: fm.pub, cert: fm.cert, ts: Date.now() - 10 * 60_000 });
    check('in: an old request -> refused', r3.status === 401 || r3.status === 400, tell(r3));
    const r4 = await fakeAsk(B, 'POST', path, { body, from: fm.pub, cert: fm.cert, key: await serverKeyFrom(randomBytes(32)) });
    check('in: signed with a key that is on no list -> refused', r4.status === 403 && r4.fed === 'refused', tell(r4));
    // A server speaks only for its own members: the certificate must be signed with ITS pinned key.
    const r5 = await fakeAsk(B, 'POST', `/inbox/${b.pub}/send`, { body: JSON.stringify(text(a, b.pub, 'as A\'s member')), from: a.pub, cert: a.cert });
    check("in: a trusted server cannot pass on messages for another server's member -> 403", r5.status === 403 && r5.fed === null, tell(r5));
    const mallory = await fakeMember(await serverKeyFrom(randomBytes(32)));
    const r6 = await fakeAsk(B, 'POST', path, { body: JSON.stringify(text(mallory, b.pub, 'x')), from: mallory.pub, cert: mallory.cert });
    check('in: a member whose certificate that server did not sign -> 403', r6.status === 403, tell(r6));
    const r7 = await fakeAsk(B, 'POST', path, { body: JSON.stringify(text(mallory, b.pub, 'x')), from: fm.pub, cert: fm.cert });
    check('in: an envelope from someone else than the member named -> 400', r7.status === 400, tell(r7));
    const r8 = await fakeAsk(B, 'POST', path, { body: JSON.stringify({ ...text(fm, b.pub, 'x'), h: A.host }), from: fm.pub, cert: fm.cert });
    check('in: a server cannot mark a message as coming through another server -> 400', r8.status === 400, tell(r8));
    const r9 = await fakeAsk(B, 'POST', `/inbox/${b.pub}/send`, { body: JSON.stringify(text(fm, c.pub, 'for c')), from: fm.pub, cert: fm.cert });
    check('in: an envelope for another inbox than the path names -> 400', r9.status === 400, tell(r9));
    const self = { ...b, cert: await signCert(fake.key, b.pub, Date.now()) };
    const r10 = await fakeAsk(B, 'POST', path, { body: JSON.stringify(text(self, b.pub, 'to myself')), from: b.pub, cert: self.cert });
    check("in: nobody writes into an inbox as its owner through another server -> 400", r10.status === 400, tell(r10));
    const r11 = await fakeAsk(B, 'GET', `/inbox/${b.pub}/cert`, { from: fm.pub, cert: fm.cert });
    check('in: anything but a text send or a key lookup -> unsupported', r11.status === 403 && r11.fed === 'unsupported', tell(r11));
    const r12 = await fakeAsk(B, 'POST', path, { body, cert: fm.cert });
    check('in: no member named -> 400', r12.status === 400, tell(r12));
    await sleep(400);
    check('...and none of those was delivered', bcon.received.length === at, String(bcon.received.length - at));
  }

  // ----- versions -----
  {
    const older = await fakeAsk(B, 'GET', '/api/peer', { v: PROTOCOL_VERSION - 1 });
    check('version: an older server is told so (503, "ahead": the other side is ahead), with a wait', older.status === 503 && older.fed === 'ahead' && Number(older.wait) > 0, tell(older));
    const newer = await fakeAsk(B, 'POST', `/inbox/${b.pub}/send`, { body: JSON.stringify(text(fm, b.pub, 'from the future')), from: fm.pub, cert: fm.cert, v: PROTOCOL_VERSION + 1 });
    check('version: a newer server\'s message is not taken (503, "behind")', newer.status === 503 && newer.fed === 'behind', tell(newer));

    // The third server updates: B's admin sees it, B's members get a clear error, nothing is passed on.
    fake.v = PROTOCOL_VERSION + 1;
    const checked = await fed(adminB, 'check', FAKE_HOST);
    const r = row(checked, FAKE_HOST);
    check('version: "Check now" finds the other server on another version', r?.state === 'version' && r.v === PROTOCOL_VERSION + 1 && r.fileV === PROTOCOL_VERSION + 1, JSON.stringify(r));
    check('...the card says which side is behind', !!r && fedStateText(r, PROTOCOL_VERSION).includes('you are 1 behind'), r ? fedStateText(r, PROTOCOL_VERSION) : '');
    const sent = fake.got.length;
    const out = await send(b, fm.pub, text(b, fm.pub, 'to the newer server'), { home: FAKE_HOST });
    check('version: a member\'s message to it waits (503, "ahead"), nothing is passed on', out.status === 503 && out.fed === 'ahead' && Number(out.wait) > 0 && fake.got.length === sent, tell(out));
    check('...with words that say who has to update', fedReasonText(out.fed ?? '', FAKE_HOST).includes('Your admin has to update'));
    fake.v = PROTOCOL_VERSION - 1;
    const checked2 = await fed(adminB, 'check', FAKE_HOST);
    check('version: the other way round: they are behind', row(checked2, FAKE_HOST)?.state === 'version' && fedStateText(row(checked2, FAKE_HOST)!, PROTOCOL_VERSION).includes('they are 1 behind'));
    const out2 = await send(b, fm.pub, text(b, fm.pub, 'to the older server'), { home: FAKE_HOST });
    check('...and the member reads that its admin has to update', out2.status === 503 && out2.fed === 'behind' && fedReasonText('behind', FAKE_HOST).includes('Its admin has to update'), tell(out2));
    fake.v = PROTOCOL_VERSION;
    const checked3 = await fed(adminB, 'check', FAKE_HOST);
    check('version: the same again -> connected again, by itself', row(checked3, FAKE_HOST)?.state === 'ok', row(checked3, FAKE_HOST)?.state);
    const out3 = await send(b, fm.pub, text(b, fm.pub, 'works again'), { home: FAKE_HOST });
    const last = fake.got[fake.got.length - 1];
    check('B -> third server: the message is passed on, signed by B, with the member\'s certificate', out3.status === 202 && last?.path === `/inbox/${fm.pub}/send` && last.headers['cha7-server'] === ib.key && last.headers['cha7-member'] === b.cert && last.headers['cha7-from'] === b.pub, tell(out3));
    check('...and with nothing that names the member\'s device or address', !!last && !('origin' in last.headers) && !('cookie' in last.headers) && !('x-forwarded-for' in last.headers), last ? Object.keys(last.headers).join() : '');
  }

  // ----- a server whose key changes -----
  {
    const old = fake.key;
    fake.key = await serverKeyFrom(randomBytes(32));
    const fm2 = await fakeMember();
    const r = await fakeAsk(B, 'POST', `/inbox/${b.pub}/send`, { body: JSON.stringify(text(fm2, b.pub, 'new key')), from: fm2.pub, cert: fm2.cert });
    check('key change: what the server signs with a new key is refused at once', r.status === 403 && r.fed === 'refused', tell(r));
    const checked = await fed(adminB, 'check', FAKE_HOST);
    check('key change: "Check now" shows it: key changed', row(checked, FAKE_HOST)?.state === 'key' && row(checked, FAKE_HOST)?.key === old.pub && fedStateText(row(checked, FAKE_HOST)!).includes('key changed'), JSON.stringify(row(checked, FAKE_HOST)));
    const sent = fake.got.length;
    const out = await send(b, fm.pub, text(b, fm.pub, 'to the changed server'), { home: FAKE_HOST });
    check('key change: members\' messages to it are refused (key), nothing is passed on', out.status === 403 && out.fed === 'key' && fake.got.length === sent, tell(out));
    const stillOld = await fakeAsk(B, 'GET', '/api/peer', { key: old });
    check('key change: the old key is refused too until the admin acts', stillOld.status === 403 && stillOld.fed === 'refused', tell(stillOld));
    // The admin compares the new fingerprint: remove, add again.
    await fed(adminB, 'remove', FAKE_HOST);
    const p = await fed(adminB, 'probe', FAKE_HOST);
    const again = await fed(adminB, 'add', FAKE_HOST, p.json?.probe?.key ?? '');
    check('key change: removed and added again with the new key -> connected', p.json?.probe?.key === fake.key.pub && row(again, FAKE_HOST)?.state === 'ok', JSON.stringify(again.json?.peers));
  }

  // ----- pause -----
  {
    const paused = await fed(adminA, 'pause', B.host);
    check('pause: A pauses B', row(paused, B.host)?.paused === true && fedStateText(row(paused, B.host)!) === 'paused');
    const out = await send(a, b.pub, text(a, b.pub, 'while paused'), { home: B.host });
    check('pause: A\'s members\' messages wait (503, paused)', out.status === 503 && out.fed === 'paused' && Number(out.wait) > 0, tell(out));
    const at = ac.received.length;
    const inn = await send(b, a.pub, text(b, a.pub, 'into the pause'), { home: A.host });
    check('pause: B\'s members are refused by A', inn.status === 403 && inn.fed === 'refused', tell(inn));
    check('pause: B\'s "Check now" shows that A does not take its messages', row(await fed(adminB, 'check', A.host), A.host)?.state === 'refused');
    await sleep(300);
    check('pause: nothing arrived', ac.received.length === at);
    const resumed = await fed(adminA, 'resume', B.host);
    check('resume: A resumes B', row(resumed, B.host)?.paused === false);
    const again = await send(b, a.pub, text(b, a.pub, 'after the pause'), { home: A.host });
    check('resume: messages go through again', again.status === 202 && (await ac.waitFor(at + 1)) && textOf(ac.received[at]) === 'after the pause', tell(again));
    check('resume: B\'s "Check now" is connected again', row(await fed(adminB, 'check', A.host), A.host)?.state === 'ok');
  }

  // ----- strangers: the receiver's limit holds across servers -----
  {
    // c (on B) was never accepted by a: at most MAX_STRANGER_MESSAGES are delivered, the rest dropped with the usual answer.
    const at = ac.received.length;
    const n = MAX_STRANGER_MESSAGES + 4;
    const burst = await send(c, a.pub, Array.from({ length: n }, (_, i) => text(c, a.pub, `stranger ${i}`)), { home: A.host });
    await ac.waitFor(at + n, 1500);
    const got = ac.received.slice(at).filter((e) => e.from === c.pub).length;
    check(`strangers: ${n} messages from someone on another server -> ${MAX_STRANGER_MESSAGES} delivered`, burst.status === 200 && got === MAX_STRANGER_MESSAGES, `${tell(burst)} got ${got}`);
    check('...and the sender is told nothing (all answered 202)', Array.isArray(burst.json?.s) && burst.json.s.length === n && burst.json.s.every((s: number) => s === 202), JSON.stringify(burst.json));
    // Accepted by the owner: no limit any more.
    ac.ws.send(JSON.stringify({ t: 'contact', pub: c.pub, state: 'accepted' }));
    await sleep(300);
    const at2 = ac.received.length;
    await send(c, a.pub, Array.from({ length: 12 }, (_, i) => text(c, a.pub, `accepted ${i}`)), { home: A.host });
    check('strangers: once accepted, everything arrives', (await ac.waitFor(at2 + 12)) && ac.received.slice(at2).filter((e) => e.from === c.pub).length === 12, String(ac.received.length - at2));
    // Blocked: dropped, and the sender learns nothing.
    ac.ws.send(JSON.stringify({ t: 'contact', pub: c.pub, state: 'blocked' }));
    await sleep(300);
    const at3 = ac.received.length;
    const blocked = await send(c, a.pub, text(c, a.pub, 'blocked'), { home: A.host });
    await sleep(400);
    check('blocked: someone on another server is dropped like anyone else', blocked.status === 202 && ac.received.length === at3, tell(blocked));
  }

  // ----- limits per friend server -----
  {
    // 1. One inbox takes 30 requests a minute from one friend server's senders it does not know.
    const a2 = await member(adminA);
    const b3 = await member(adminB);
    await wake(a2, b3);
    await earlyInMinute(20_000);
    const out: Sent[] = [];
    for (let i = 0; i < FED_SENDS_PER_MINUTE_PER_INBOX + 3; i++) out.push(await send(b3, a2.pub, text(b3, a2.pub, `flood ${i}`), { home: A.host }));
    const ok = out.filter((r) => r.status === 202).length;
    const over = out.slice(FED_SENDS_PER_MINUTE_PER_INBOX);
    check(`limit: one inbox takes ${FED_SENDS_PER_MINUTE_PER_INBOX} requests a minute from strangers on one friend server`, ok === FED_SENDS_PER_MINUTE_PER_INBOX, String(ok));
    check('...then 429, with the wait to the next minute', over.every((r) => r.status === 429 && toNextMinute(r.wait)), over.map(tell).join(' | '));
    const other = await send(b3, a.pub, text(b3, a.pub, 'another inbox'), { home: A.host });
    check('...another inbox of the same server still takes messages', other.status === 202, tell(other));
    // 1b. Someone the owner knows (b and a accepted each other) has a tier of their own: far more,
    // and not held up by the strangers' tier being used up in this very minute.
    const known: Sent[] = [];
    for (let i = 0; i < FED_SENDS_PER_MINUTE_PER_INBOX + 10; i++) known.push(await send(b, a.pub, text(b, a.pub, `known ${i}`), { home: A.host, push: '0' }));
    check(`limit: a known contact sends ${FED_SENDS_PER_MINUTE_PER_INBOX + 10} in that minute to the same server, all taken (their own tier)`, known.every((r) => r.status === 202), known.filter((r) => r.status !== 202).map(tell).join(' | '));
    // An envelope in b's name that b did not sign: b's own server refuses it, and it never gets to A.
    const forged = { ...text(b, a2.pub, 'forged'), sig: text(c, a2.pub, 'x').sig };
    const fr = await send(b, a2.pub, forged, { home: A.host });
    check('relay: an envelope in a known contact’s name with another signature is refused at home (400)', fr.status === 400, tell(fr));

    // 2. A server passes on 300 requests a minute for one member (spread over people on B: a stranger
    // may send 30 a minute to one inbox, so 11 inboxes take what one member may pass on).
    const m = await member(adminA);
    await wake(m);
    const targets: User[] = [];
    for (let i = 0; i < 11; i++) targets.push(await member(adminB));
    await wake(...targets);
    await nextMinute();
    const sent: Sent[] = [];
    for (let i = 0; i < FED_OUT_PER_MINUTE_PER_MEMBER + 3; i++) {
      const to = targets[i % targets.length];
      sent.push(await send(m, to.pub, text(m, to.pub, `out ${i}`), { home: B.host, push: '0' }));
    }
    const passed = sent.filter((r) => r.status === 202).length;
    const refused = sent.slice(FED_OUT_PER_MINUTE_PER_MEMBER);
    check(`limit: a server passes on ${FED_OUT_PER_MINUTE_PER_MEMBER} requests a minute for one member`, passed === FED_OUT_PER_MINUTE_PER_MEMBER, `${passed} ${sent.find((r) => r.status !== 202) ? tell(sent.find((r) => r.status !== 202)!) : ''}`);
    check('...then 429 "busy", with a wait', refused.every((r) => r.status === 429 && r.fed === 'busy' && Number(r.wait) > 0), refused.map(tell).join(' | '));
    const someoneElse = await send(a, b.pub, text(a, b.pub, 'another member'), { home: B.host });
    check('...another member of the same server is not held up', someoneElse.status === 202, tell(someoneElse));

    // 3. A friend server gets 600 requests a minute, all its members together.
    await nextMinute();
    const answers: Sent[] = [];
    for (let i = 0; i < FED_REQUESTS_PER_MINUTE + 4; i++) answers.push(await fakeAsk(B, 'GET', '/api/peer'));
    const taken120 = answers.filter((r) => r.status === 204).length;
    const rest = answers.slice(FED_REQUESTS_PER_MINUTE);
    check(`limit: a friend server gets ${FED_REQUESTS_PER_MINUTE} requests a minute`, taken120 === FED_REQUESTS_PER_MINUTE, String(taken120));
    check('...then 429 "busy" for it', rest.every((r) => r.status === 429 && r.fed === 'busy'), rest.map(tell).join(' | '));
    const others = await send(a, b.pub, text(a, b.pub, 'A is another server'), { home: B.host });
    check('...while another friend server is still served', others.status === 202, tell(others));
  }

  // ----- the list is short -----
  {
    // B's list has A and the made-up server: full after MAX_FED_PEERS is not tested with ten real servers,
    // but an address already there under another name is.
    const dup = await fed(adminB, 'probe', `localhost:${FAKE_PORT}`);
    check('probe: the same server (same key) under another address is found as a server on the list that moved', dup.json?.probe?.moved === FAKE_HOST && !dup.json?.error, JSON.stringify(dup.json?.probe ?? dup.json?.error));
  }

  // ----- a friend server moves (step 4) -----
  {
    // The made-up server is also reached as localhost:<port>: it says so, signed with its pinned key.
    const NEW = `localhost:${FAKE_PORT}`;
    // A fresh minute: the limits above used up the made-up server's 120 requests, and moves are 2 a minute.
    await nextMinute();
    const toNew = await fakeAsk(B, 'POST', '/api/peer', { body: moveBody(NEW) });
    check('move: a friend server announces its new address, B checks it there and takes it (204)', toNew.status === 204, tell(toNew));
    const listed = await fed(adminB, 'list');
    const r = row(listed, NEW);
    check('...B\'s list now has it at the new address, the old one kept as "was"', !!r && r.key === fake.key.pub && (r.was ?? []).includes(FAKE_HOST) && !row(listed, FAKE_HOST), JSON.stringify(listed.json?.peers));
    const sent = fake.got.length;
    const viaOld = await send(b, fm.pub, text(b, fm.pub, 'to the old address'), { home: FAKE_HOST });
    check('...a contact kept under the old address still gets messages (passed on to the new one)', viaOld.status === 202 && fake.got.length === sent + 1, tell(viaOld));
    const learned = await send(b, fm.pub, text(b, fm.pub, 'learn the new one'), { home: FAKE_HOST });
    check('...and the answer tells the app the new address and the server key, so it follows', learned.status === 202 && learned.home === NEW && learned.homeKey === fake.key.pub, `${learned.home} ${learned.homeKey}`);
    const byKey = await send(b, fm.pub, text(b, fm.pub, 'by key'), { home: 'nobody.example', homeKey: fake.key.pub });
    check('...an app that knows the server key reaches it by the key, whatever address it has', byKey.status === 202, tell(byKey));
    const again = await fakeAsk(B, 'POST', '/api/peer', { body: moveBody(NEW) });
    check('move: announced again: nothing changes (204)', again.status === 204, tell(again));
    // What may not move a server.
    const ontoA = await fakeAsk(B, 'POST', '/api/peer', { body: moveBody(A.host) });
    check('move: to an address where another key answers (server A) -> 409, nothing changes', ontoA.status === 409 && !!row(await fed(adminB, 'list'), NEW), tell(ontoA));
    const stranger = await fakeAsk(B, 'POST', '/api/peer', { body: moveBody(`127.0.0.1:${FAKE_PORT}`), key: await serverKeyFrom(randomBytes(32)) });
    check('move: announced by a key that is on no list -> refused (403)', stranger.status === 403 && stranger.fed === 'refused', tell(stranger));
    await nextMinute();
    const nowhere = await fakeAsk(B, 'POST', '/api/peer', { body: moveBody('127.0.0.1:8807') });
    check('move: to an address where nothing answers -> 409', nowhere.status === 409, tell(nowhere));
    const junk = await fakeAsk(B, 'POST', '/api/peer', { body: '{"at":"x","y":1}' });
    check('move: a body that is no move -> 400', junk.status === 400, tell(junk));
    const home = await fakeAsk(B, 'POST', '/api/peer', { body: moveBody(B.host) });
    check('move: to the receiving server\'s own address -> 400', home.status === 400, tell(home));
    // Back to where the rest of this test expects it.
    const backHome = await fakeAsk(B, 'POST', '/api/peer', { body: moveBody(FAKE_HOST) });
    check('move: and back again (204), the address it had goes out of "was"', backHome.status === 204 && row(await fed(adminB, 'list'), FAKE_HOST)?.was?.includes(FAKE_HOST) !== true, tell(backHome));
  }

  // ----- groups across servers (step 3): a group member on another server may send files -----
  {
    const g = await member(adminA);
    await wake(g);
    // b is in a group with g (b's app tells b's inbox so); they are no accepted contacts.
    bcon.ws.send(JSON.stringify({ t: 'contact', pub: g.pub, state: 'group' }));
    await sleep(300);
    const id = toB64url(randomBytes(16));
    const bytes = bigRandom(40_000);
    const put = await putChunk(g, b.pub, B.host, id, 0, 1, bytes);
    check('groups: a member of my group on another server may send me a file (own copy in my inbox)', put.status === 202 && sameBytes(await getChunk(b, id, 0), bytes), tell(put));
    const gm = await send(g, b.pub, text(g, b.pub, 'in the group'), { home: B.host });
    check('groups: and messages from them are taken', gm.status === 202, tell(gm));
  }

  // ----- answers that cannot be checked (step 2: every answer is signed) -----
  // The last use of the made-up server: after "down" it is not asked again for a minute.
  {
    const ok = await send(b, fm.pub, text(b, fm.pub, 'signed answer'), { home: FAKE_HOST });
    check('answers: a signed answer from the friend server is taken (202)', ok.status === 202, tell(ok));
    {
      // What this server passes on in a member's name, that member signed: every envelope, checked before anything leaves.
      const good = text(b, fm.pub, 'signed by me');
      const other = text(b, fm.pub, 'signed, then changed');
      const before = fake.got.length;
      const bent = await send(b, fm.pub, { ...other, ts: other.ts + 1 }, { home: FAKE_HOST });
      check('relay: an envelope whose signature does not fit is not passed on (400, the friend server hears nothing)', bent.status === 400 && fake.got.length === before, `${tell(bent)} ${fake.got.length - before}`);
      const mixed = await send(b, fm.pub, [good, { ...other, ts: other.ts + 1 }], { home: FAKE_HOST });
      check('relay: one such envelope in a batch stops the whole batch', mixed.status === 400 && fake.got.length === before, tell(mixed));
      const elsewhere = await send(b, fm.pub, text(b, a.pub, 'for someone else'), { home: FAKE_HOST });
      check('relay: an envelope for another inbox than the one in the address is not passed on', elsewhere.status === 400 && fake.got.length === before, tell(elsewhere));
      const fine = await send(b, fm.pub, [good, text(b, fm.pub, 'and this')], { home: FAKE_HOST });
      check('relay: a batch its member signed goes through', fine.status === 200 || fine.status === 202, tell(fine));
    }
    fake.answer = 'none';
    const unsigned = await send(b, fm.pub, text(b, fm.pub, 'unsigned answer'), { home: FAKE_HOST });
    check('answers: unsigned, from a server that says it signs -> "unsigned" (502: something in between took it off)', unsigned.status === 502 && unsigned.fed === 'unsigned', tell(unsigned));
    fake.answer = 'other';
    const forged = await send(b, fm.pub, text(b, fm.pub, 'answer signed by another key'), { home: FAKE_HOST });
    check('answers: signed with another key, while /api/instance still shows the pinned one -> "unsigned"', forged.status === 502 && forged.fed === 'unsigned', tell(forged));
    fake.answer = 'none';
    fake.saysSigns = false;
    const older = await send(b, fm.pub, text(b, fm.pub, 'from an older cha7'), { home: FAKE_HOST });
    check('answers: unsigned, from a server that does not say it signs (an older cha7) -> "behind" (503), the message waits', older.status === 503 && older.fed === 'behind', tell(older));
    fake.saysSigns = true;
    // Its key changes for real: the answer no longer checks, the re-probe shows another key.
    fake.answer = 'sign';
    const pinned = fake.key;
    fake.key = await serverKeyFrom(randomBytes(32));
    const changed = await send(b, fm.pub, text(b, fm.pub, 'to a new key'), { home: FAKE_HOST });
    check('answers: the friend server\'s key changed -> "key" at once, from the sending side too', changed.status === 403 && changed.fed === 'key', tell(changed));
    const listed = await fed(adminB, 'list');
    check('...and B\'s card shows "key changed" without anyone pressing "Check now"', row(listed, FAKE_HOST)?.state === 'key' && row(listed, FAKE_HOST)?.key === pinned.pub, JSON.stringify(row(listed, FAKE_HOST)));
    const sent = fake.got.length;
    const after = await send(b, fm.pub, text(b, fm.pub, 'after the change'), { home: FAKE_HOST });
    check('...and nothing more is passed on to it', after.status === 403 && after.fed === 'key' && fake.got.length === sent, tell(after));
    // The admin compares the new fingerprint: remove, add again.
    await fed(adminB, 'remove', FAKE_HOST);
    const p = await fed(adminB, 'probe', FAKE_HOST);
    const again = await fed(adminB, 'add', FAKE_HOST, p.json?.probe?.key ?? '');
    const fm3 = await fakeMember();
    const back = await send(b, fm3.pub, text(b, fm3.pub, 'with the new key'), { home: FAKE_HOST });
    check('...added again with the new key: messages go out again', row(again, FAKE_HOST)?.state === 'ok' && back.status === 202, `${row(again, FAKE_HOST)?.state} ${tell(back)}`);
    // Down: no answer at all, and /api/instance does not answer either.
    fake.answer = 'down';
    const down = await send(b, fm3.pub, text(b, fm3.pub, 'into the void'), { home: FAKE_HOST });
    check('answers: a friend server that does not answer -> "down" (502), the message waits', down.status === 502 && down.fed === 'down', tell(down));
    const hits = fake.hits;
    const down2 = await send(b, fm3.pub, text(b, fm3.pub, 'again at once'), { home: FAKE_HOST });
    check('...and for a minute it is not even asked: "down" at once', down2.status === 502 && down2.fed === 'down' && fake.hits === hits, `${tell(down2)} hits +${fake.hits - hits}`);
    fake.answer = 'sign';
  }

  // ----- remove -----
  {
    const removed = await fed(adminA, 'remove', B.host);
    check('remove: A removes B', removed.json?.peers.length === 0 && !removed.json.error);
    const out = await send(a, b.pub, text(a, b.pub, 'after remove'), { home: B.host });
    check('remove: A\'s members are told the server was removed (403 "removed", step 4)', out.status === 403 && out.fed === 'removed', tell(out));
    const at = ac.received.length;
    const inn = await send(b, a.pub, text(b, a.pub, 'after remove'), { home: A.host });
    await sleep(300);
    check('remove: B\'s members are refused by A, nothing arrives', inn.status === 403 && inn.fed === 'refused' && ac.received.length === at, tell(inn));
    check('remove: B\'s card shows it after "Check now"', row(await fed(adminB, 'check', A.host), A.host)?.state === 'refused');
    check('remove: removing what is not there is an error, not a crash', ((await fed(adminA, 'remove', B.host)).json?.error ?? '').includes('not on the list'));
    // Members of each server still talk among themselves as before.
    const local = await send(adminA, a.pub, text(adminA, a.pub, 'same server'));
    check('one server: a message between two members of A needs no federation and carries no mark', local.status === 202 && (await ac.waitFor(at + 1)) && taken(ac.received[at]).home === '' && !('h' in ac.received[at]), tell(local));
  }

  // ----- a real server whose CERT_KEY changes -----
  {
    const p = await fed(adminA, 'probe', B.host);
    const added = await fed(adminA, 'add', B.host, p.json?.probe?.key ?? '');
    check('A adds B again: connected', row(added, B.host)?.state === 'ok', JSON.stringify(row(added, B.host)));
    await close(bcon);
    await stop(B);
    B.certKey = toB64url(randomBytes(32));
    const up = await start(B);
    const ib2 = await instanceOf(B);
    check('server B restarts with another CERT_KEY: another server key, the same data', up && !!ib2 && ib2.key !== ib.key);
    const oldCert = b.cert;
    const bnew = await open(b);
    check("B's own members get a new certificate when their app connects", b.cert !== oldCert && !!ib2 && (await verifyCert(ib2.key, b.pub, b.cert, Date.now())));
    const at = ac.received.length;
    const inn = await send(b, a.pub, text(b, a.pub, 'signed with the new key'), { home: A.host });
    await sleep(300);
    check('key change: A refuses what B now signs, nothing arrives', inn.status === 403 && inn.fed === 'refused' && ac.received.length === at, tell(inn));
    const checked = await fed(adminA, 'check', B.host);
    check('key change: A\'s "Check now" shows: key changed', row(checked, B.host)?.state === 'key', JSON.stringify(row(checked, B.host)));
    const out = await send(a, b.pub, text(a, b.pub, 'to the changed server'), { home: B.host });
    check('key change: A\'s members\' messages to B are refused (key)', out.status === 403 && out.fed === 'key', tell(out));
    check('...with words that send them to their admin', fedReasonText('key', B.host).includes(B.host));
    await close(bnew);
  }
  await close(ac);
}

// ---------- start, run, stop ----------

async function run(): Promise<void> {
  if (!existsSync(join(ROOT, 'web', 'dist', 'index.html'))) {
    console.log('The app is not built. Run: npm run build');
    process.exit(1);
  }
  for (const port of [A.port, B.port, FAKE_PORT, A.inspector, B.inspector]) {
    if (!(await portFree(port))) {
      console.log(`Port ${port} is in use. This test needs 8801 to 8805 free.`);
      process.exit(1);
    }
  }
  mkdirSync(TMP, { recursive: true });
  console.log(`Starting two servers (data and logs: ${TMP})`);
  try {
    const [ua, ub] = await Promise.all([start(A), start(B)]);
    if (!ua || !ub) {
      console.log(`FAIL  the servers did not start (see ${join(TMP, 'a.log')} and b.log)`);
      failures++;
    } else {
      await main();
    }
  } catch (err) {
    console.log(`FAIL  the run stopped: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    failures++;
  } finally {
    await fakeStop();
    await stop(A);
    await stop(B);
    const free = (await Promise.all([A.port, B.port, FAKE_PORT, A.inspector, B.inspector].map(portFree))).every(Boolean);
    check('both servers are stopped, the ports are free again', free);
    if (!KEEP && !failures) rmSync(TMP, { recursive: true, force: true });
    else console.log(`Kept: ${TMP}`);
  }
  console.log(failures ? `\n${failures} check(s) failed, ${passes} passed.` : `\nAll ${passes} checks passed.`);
  process.exit(failures ? 1 : 0);
}

void run();
