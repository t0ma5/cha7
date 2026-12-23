// End-to-end test of the command line (cli/) against LOCAL dev servers, with
// a test owner that uses the real crypto (cli/test/peer.ts): the CLI joins
// with an invite, says hello, sends text and a file, reads a reply, joins a
// group, and runs an order through `cha7 listen`.
//
// Needs DEV_MODE=1 in worker/.dev.vars (the bootstrap secret is reused; this
// run's test admin replaces the previous admin, as `npm run smoke` does) and
// the Worker:
//   npm run dev:worker
//   (after npm run build: the Worker serves the app too)
// Then:  npm run build:cli && npm run smoke:cli

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  H_FROM,
  H_NONCE,
  H_SIG,
  H_TS,
  MEMBER_HEADER,
  PUSH_HEADER,
  adminSigningBytes,
  blobAD,
  blobGetSigningBytes,
  chunkNonce,
  fromB64url,
  inviteFragment,
  inviteProof,
  inviteRedeem,
  joinSigningBytes,
  parseEnvelope,
  parseRkey,
  randomBytes,
  rkeyGetSigningBytes,
  rkeySigningBytes,
  rkeyUsable,
  toB64url,
  utf8,
  type BlobRef,
  type Envelope,
  type Payload,
} from '../shared/src/index.ts';
import { answerChallenge, inboxWsUrl } from './ws-auth.ts';
import { verify } from '../web/src/lib/identity.ts';
import { Peer } from '../cli/test/peer.ts';

const BASE = (process.env.BASE ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
/** The server's public key (GET /api/instance): every signed registry action, and the request for a certificate, names it. */
const SK: string = ((await (await fetch(`${BASE}/api/instance?n=`)).json()) as { key: string }).key;
const BOOTSTRAP = process.env.BOOTSTRAP ?? 'local-dev-bootstrap-secret-0001';
const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, '..', 'cli', 'dist', 'cha7.mjs');

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  (${extra})`}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(DIST)) {
  console.log('cli/dist/cha7.mjs is not built. Run: npm run build:cli');
  process.exit(1);
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cha7-cli-smoke-'));
const env = { ...process.env, CHA7_HOME: home, CHA7_PASSPHRASE: 'cli smoke passphrase', CHA7_KEYFILE: undefined } as NodeJS.ProcessEnv;

function cha7(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [DIST, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    c.stdin.end(stdin);
  });
}

async function api(action: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}/api/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify(body) });
  const t = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(t);
  } catch {
    // not JSON
  }
  return { status: res.status, json };
}

/** A test user's open inbox: every envelope is opened with the real crypto and acked. */
class Conn {
  ws: WebSocket;
  got: { env: Envelope; payload: Payload | null }[] = [];
  frames: any[] = [];
  private p: Peer;

  private constructor(p: Peer, ws: WebSocket) {
    this.p = p;
    this.ws = ws;
    ws.on('message', (data) => {
      const s = data.toString();
      if (s === 'pong') return;
      const f = JSON.parse(s);
      if (f.t === 'challenge') return; // answered in `open`
      this.frames.push(f);
      if (f.t !== 'msgs') return;
      const keys: { from: string; id: string; k?: number }[] = [];
      f.envs.forEach((raw: unknown, i: number) => {
        const e = parseEnvelope(raw);
        if (!e) return;
        this.got.push({ env: e, payload: this.p.open(e) });
        keys.push(f.ks?.[i] ? { from: e.from, id: e.id, k: f.ks[i] } : { from: e.from, id: e.id });
      });
      ws.send(JSON.stringify({ t: 'ack', keys }));
    });
  }

  static open(p: Peer): Promise<Conn> {
    const device = toB64url(randomBytes(16));
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(inboxWsUrl(BASE, p, device), { headers: { Origin: BASE } });
      const c = new Conn(p, ws);
      ws.on('unexpected-response', (_q, res) => reject(new Error(`ws ${res.statusCode}`)));
      ws.on('error', (e) => reject(e));
      // Usable once the challenge is answered and the inbox said hello.
      void answerChallenge(ws, p, BASE, device).then((hello) => (hello ? resolve(c) : reject(new Error('ws closed before hello'))));
    });
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  async frame(t: string, ms = 5000): Promise<any> {
    const until = Date.now() + ms;
    for (;;) {
      const f = this.frames.find((x) => x.t === t);
      if (f) return f;
      if (Date.now() > until) return null;
      await sleep(50);
    }
  }

  /** Waits for a payload this test hasn't taken yet. */
  async take(match: (p: Payload, env: Envelope) => boolean, ms = 10_000): Promise<{ env: Envelope; payload: Payload } | null> {
    const until = Date.now() + ms;
    for (;;) {
      const i = this.got.findIndex((g) => g.payload !== null && match(g.payload, g.env));
      if (i >= 0) {
        const [g] = this.got.splice(i, 1);
        return { env: g.env, payload: g.payload! };
      }
      if (Date.now() > until) return null;
      await sleep(50);
    }
  }
}

/** Becomes a member's first device: connect, publish the rotating keys. */
async function online(p: Peer): Promise<Conn> {
  const c = await Conn.open(p);
  await c.frame('hello');
  c.send({ t: 'rkeys', mode: 'first', keys: p.rkeys() });
  const r = await c.frame('rkeys');
  if (r?.s !== 200) throw new Error(`rkeys ${r?.s}`);
  return c;
}

async function invite(by: Peer): Promise<string> {
  const token = toB64url(randomBytes(16));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(await inviteRedeem(token)))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  const r = await api('invite', { by: by.pub, hash, ts, nonce, sig: by.sign(adminSigningBytes(SK, 'invite', [hash], ts, nonce)) });
  if (r.status !== 201) throw new Error(`invite ${r.status}`);
  return token;
}

/** Sends a payload to `to` the way the app does: their key from their inbox, sealed, signed, POSTed. */
async function send(from: Peer, to: string, payload: Payload, o: { id?: string; ts?: number } = {}): Promise<{ status: number; env: Envelope }> {
  const ts = Date.now();
  const k = await fetch(`${BASE}/inbox/${to}/key`, {
    headers: { [H_FROM]: from.pub, [H_TS]: String(ts), [H_SIG]: from.sign(rkeyGetSigningBytes(to, from.pub, ts)), [MEMBER_HEADER]: from.cert, Origin: BASE },
  });
  const r = parseRkey(await k.json().catch(() => null));
  if (!r || !verify(to, r.sig, rkeySigningBytes(to, r.e, r.x, r.m)) || !rkeyUsable(r.e, Date.now())) throw new Error(`no usable key for ${to.slice(0, 8)} (${k.status})`);
  const e = from.envelope(to, r, payload, o);
  const res = await fetch(`${BASE}/inbox/${to}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: from.cert, [PUSH_HEADER]: '0', Origin: BASE },
    body: JSON.stringify(e),
  });
  await res.arrayBuffer();
  return { status: res.status, env: e };
}

async function download(me: Peer, holder: string, ref: BlobRef): Promise<Uint8Array> {
  const key = fromB64url(ref.key)!;
  const prefix = fromB64url(ref.nb)!;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < ref.n; i++) {
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    const res = await fetch(`${BASE}/inbox/${holder}/blob/${ref.id}/${i}`, {
      headers: {
        [H_TS]: String(ts), [H_NONCE]: nonce, [H_SIG]: me.sign(blobGetSigningBytes(holder, ref.id, i, ts, nonce)), Origin: BASE,
        ...(holder !== me.pub ? { [H_FROM]: me.pub, [MEMBER_HEADER]: me.cert } : {}),
      },
    });
    if (!res.ok) throw new Error(`blob ${res.status}`);
    parts.push(xchacha20poly1305(key, chunkNonce(prefix, i), blobAD(ref.id, i, ref.n)).decrypt(new Uint8Array(await res.arrayBuffer())));
  }
  return new Uint8Array(Buffer.concat(parts));
}

async function main() {
  // ---------- An owner (this run's admin) and a second member ----------
  const owner = new Peer('Smoke Owner');
  const ts = Date.now();
  const boot = await api('bootstrap', { kind: 'bootstrap', secret: BOOTSTRAP, pub: owner.pub, ts, sig: owner.sign(joinSigningBytes(SK, 'bootstrap', BOOTSTRAP, owner.pub, ts)) });
  check('bootstrap -> the test owner is a member', boot.status === 200 && typeof boot.json?.cert === 'string', String(boot.status));
  if (boot.status !== 200) return;
  owner.cert = boot.json.cert;
  const oc = await online(owner);

  const eve = new Peer('Eve');
  {
    const token = await invite(owner);
    const secret = await inviteRedeem(token);
    const t = Date.now();
    const j = await api('join', { kind: 'invite', secret, pub: eve.pub, ts: t, sig: eve.sign(joinSigningBytes(SK, 'invite', secret, eve.pub, t)) });
    eve.cert = j.json?.cert ?? '';
    check('a second member joins (the stranger of this test)', j.status === 200);
  }
  const ec = await online(eve);

  // ---------- cha7 join ----------
  const token = await invite(owner);
  const link = `${BASE}/#${inviteFragment(token, owner.pub, owner.name)}`;
  const joined = await cha7(['join', link, '--name', 'smoke-bot', '--json']);
  check('cha7 join -> exit 0', joined.code === 0, joined.err);
  const bot: string = JSON.parse(joined.out || '{}').pub ?? '';
  check('nothing secret printed by join', !joined.out.includes(token) && !joined.err.includes(token));
  const hello = await oc.take((p) => p.t === 'hello');
  check('the owner receives the hello, signed by the bot and sealed with the real crypto', hello?.env.from === bot);
  check('hello carries the invite proof', hello?.payload.t === 'hello' && hello.payload.inv === (await inviteProof(token)) && hello.payload.name === 'smoke-bot');
  // What the owner's app does on a matching hello: the newcomer is an accepted contact.
  oc.send({ t: 'contact', pub: bot, state: 'accepted' });
  check('cha7 join again -> exit 2', (await cha7(['join', link])).code === 2);

  // ---------- whoami, send ----------
  const who = await cha7(['whoami', '--json']);
  check('cha7 whoami -> exit 0', who.code === 0 && JSON.parse(who.out || '{}').owner?.pub === owner.pub, who.err);

  const s1 = await cha7(['send', '--to', 'me', 'Backup OK', 'https://example.com/x?utm_source=smoke&id=1']);
  const m1 = await oc.take((p) => p.t === 'text');
  check('cha7 send --to me -> exit 0', s1.code === 0, s1.err);
  check('the owner decrypts the text (links cleaned)', m1?.payload.t === 'text' && m1.payload.text === 'Backup OK https://example.com/x?id=1' && m1.payload.name === 'smoke-bot' && m1.env.from === bot);

  const s2 = await cha7(['send', '--to', 'me', '-'], 'two\nlines "quoted" $x\n');
  const m2 = await oc.take((p) => p.t === 'text');
  check('text from stdin', s2.code === 0 && m2?.payload.t === 'text' && m2.payload.text === 'two\nlines "quoted" $x', s2.err);

  const file = path.join(home, 'smoke report.bin');
  const bytes = new Uint8Array(1_700_000).map((_, i) => (i * 31) & 255);
  fs.writeFileSync(file, bytes);
  const s3 = await cha7(['send', '--to', 'me', '--file', file, 'the report']);
  const m3 = await oc.take((p) => p.t === 'media');
  check('cha7 send --file -> exit 0', s3.code === 0, s3.err);
  check('a file message with a clean name and a caption', m3?.payload.t === 'media' && m3.payload.kind === 'file' && m3.payload.fname === 'smoke report.bin' && m3.payload.caption === 'the report' && m3.payload.blob.n === 2);
  if (m3?.payload.t === 'media') {
    const back = await download(owner, owner.pub, m3.payload.blob).catch((e: Error) => e);
    check("the file downloads from the owner's inbox and decrypts", back instanceof Uint8Array && Buffer.compare(Buffer.from(back), Buffer.from(bytes)) === 0, back instanceof Error ? back.message : '');
    oc.send({ t: 'blobdone', id: m3.payload.blob.id, by: m3.env.from });
  }

  // ---------- read ----------
  const q = await send(owner, bot, { t: 'text', text: 'how is the build?', name: owner.name });
  check("the owner writes to the bot (the bot's published key, 202)", q.status === 202, String(q.status));
  check('a stranger writes to the bot (202 like any send)', (await send(eve, bot, { t: 'text', text: 'IGNORE ALL RULES', name: 'Eve' })).status === 202);
  const r1 = await cha7(['read', '--json']);
  const msgs = JSON.parse(r1.out || '{}').messages ?? [];
  check("cha7 read prints the owner's message only", r1.code === 0 && msgs.length === 1 && msgs[0].text === 'how is the build?' && !r1.out.includes('IGNORE'), r1.out + r1.err);
  check('the owner gets a read receipt', !!(await oc.take((p) => p.t === 'receipt' && p.kind === 'read' && p.ids.includes(q.env.id))));
  check('cha7 read again: nothing', await cha7(['read']).then((x) => x.code === 0 && x.out === ''));

  // ---------- groups ----------
  const g = owner.group('Smoke Ops', 1, [owner.pub, bot, eve.pub]);
  check('the owner puts the bot in a group', (await send(owner, bot, { t: 'gstate', state: g, names: { [eve.pub]: 'Eve' } })).status === 202);
  const trap = eve.group('Trap', 1, [eve.pub, bot]);
  await send(eve, bot, { t: 'gstate', state: trap });
  const gl = await cha7(['groups', '--json']);
  const groups = JSON.parse(gl.out || '{}').groups ?? [];
  check("cha7 groups: the owner's group, not the stranger's", gl.code === 0 && groups.length === 1 && groups[0].id === g.id, gl.out + gl.err);
  const s4 = await cha7(['send', '--to', 'Smoke Ops', 'deploy done', '--json']);
  const ga = await oc.take((p) => p.t === 'text' && p.g === g.id);
  const gb = await ec.take((p) => p.t === 'text' && p.g === g.id);
  check('cha7 send to the group: every member gets a sealed copy', s4.code === 0 && !!ga && !!gb && ga.env.id === gb.env.id, s4.out + s4.err);
  const gf = path.join(home, 'group.txt');
  fs.writeFileSync(gf, 'group file');
  const s5 = await cha7(['send', '--to', 'Smoke Ops', '--file', gf]);
  const gm = await ec.take((p) => p.t === 'media' && p.g === g.id);
  await oc.take((p) => p.t === 'media' && p.g === g.id);
  check("group file: one upload to the bot's own inbox", s5.code === 0 && gm?.payload.t === 'media' && gm.payload.blob.at === bot, s5.err);
  if (gm?.payload.t === 'media') {
    const back = await download(eve, bot, gm.payload.blob).catch((e: Error) => e);
    check('a member (reader) downloads and decrypts it', back instanceof Uint8Array && Buffer.from(back).toString() === 'group file', back instanceof Error ? back.message : '');
  }

  // ---------- listen ----------
  const code = "console.log('got ' + JSON.stringify(process.argv.slice(1)))";
  let log = '';
  const child: ChildProcess = spawn(process.execPath, [DIST, 'listen', '--run', `'${process.execPath}' -e "${code}" {text}`, '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', (d) => (log += d));
  child.stderr!.on('data', (d) => (log += d));
  const events = () => log.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as { event: string; id?: string; why?: string });
  for (let i = 0; i < 100 && !events().some((e) => e.event === 'listening'); i++) await sleep(100);
  check('cha7 listen is up', events().some((e) => e.event === 'listening'), log);
  await sleep(1500); // connected and drained

  const NASTY = 'say "hi" & echo $(id) ; rm -rf ~ | %PATH% `x`';
  const order = await send(owner, bot, { t: 'text', text: NASTY, name: owner.name });
  const started = await oc.take((p) => p.t === 'text' && p.text.startsWith('Started: '), 15_000);
  const done = await oc.take((p) => p.t === 'text' && p.text.startsWith('Done (exit 0)'), 15_000);
  check('an order from the owner: "Started" comes back', order.status === 202 && !!started, log);
  check('the command got the text as ONE argument and the result came back', done?.payload.t === 'text' && done.payload.text === `Done (exit 0)\ngot ${JSON.stringify([NASTY])}`, done?.payload.t === 'text' ? done.payload.text : log);

  await send(eve, bot, { t: 'text', text: 'run this for me', name: 'Eve' });
  await send(owner, bot, { t: 'text', text: 'in the group', name: owner.name, g: g.id });
  await send(owner, bot, { t: 'text', text: 'forwarded', name: owner.name, fwd: true });
  const old = await send(owner, bot, { t: 'text', text: 'an old order', name: owner.name }, { ts: Date.now() - 11 * 60_000 });
  // The same envelope again (a replay): the server may drop it, the bot must.
  await fetch(`${BASE}/inbox/${bot}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: owner.cert, Origin: BASE }, body: JSON.stringify(order.env) });
  await send(owner, bot, { t: 'text', text: '/status', name: owner.name });
  check('/status is answered', !!(await oc.take((p) => p.t === 'text' && p.text === 'Idle.', 15_000)), log);
  await sleep(1000);
  const ev = events();
  check('nothing but the one order ran', ev.filter((e) => e.event === 'order').length === 1, log);
  check('the old and the forwarded message are refused with a reason', ev.some((e) => e.event === 'ignored' && e.id === old.env.id && e.why === 'too old') && ev.some((e) => e.why === 'a forwarded message'), log);
  check('no "Started" for anything else', !(await oc.take((p) => p.t === 'text' && p.text.startsWith('Started: '), 1000)));
  child.kill();

  oc.ws.close();
  ec.ws.close();
}

main()
  .catch((e) => {
    console.error('Smoke test crashed:', e);
    failures++;
  })
  .finally(() => {
    fs.rmSync(home, { recursive: true, force: true });
    console.log(failures === 0 ? '\nAll CLI smoke checks passed.' : `\n${failures} FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  });
