// Client test for web/src/lib/inbox.ts: drives the real Inbox class with a
// fake WebSocket and fetch (no servers). Run: npm run test:inbox
// (needs --experimental-transform-types: inbox.ts uses parameter properties)

import { ed25519 } from '@noble/curves/ed25519.js';
import { toB64url } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

// ---------- browser stand-ins ----------
type Sent = { t: string; env?: { id: string; sig: string }; keys?: { from: string; id: string; k?: number }[] };
class FakeWS {
  static CONNECTING = 0;
  static OPEN = 1;
  static last: FakeWS | null = null;
  readyState = 0;
  sent: Sent[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  /** How the fake server answers `self` frames (null = never answers). */
  static selfStatus: number | null = 202;
  constructor(public url: string) {
    FakeWS.last = this;
  }
  /** Does the fake server answer pings? false = a dead connection that still looks open. */
  static pong = true;
  pings = 0;
  send(data: string) {
    if (data === 'ping') {
      this.pings++;
      if (FakeWS.pong) queueMicrotask(() => this.onmessage?.({ data: 'pong' }));
      return;
    }
    const f = JSON.parse(data) as Sent;
    this.sent.push(f);
    if (f.t === 'self' && FakeWS.selfStatus !== null) {
      const s = FakeWS.selfStatus;
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'sent', id: f.env!.id, s }) }));
    }
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}
const posts: { url: string; body: unknown }[] = [];
let postStatus = 202;
const g = globalThis as Record<string, unknown>;
g.WebSocket = FakeWS;
g.location = { origin: 'http://test', host: 'test', protocol: 'http:' };
g.document = { hidden: false };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
g.fetch = async (url: string, init: { body: string }) => {
  posts.push({ url, body: JSON.parse(init.body) });
  return new Response(null, { status: postStatus });
};

const { Inbox, outcome } = await import('../web/src/lib/inbox.ts');
type Incoming = import('../web/src/lib/inbox.ts').Incoming;
type Taken = import('../web/src/lib/inbox.ts').Taken;

const seed = ed25519.utils.randomSecretKey();
const pub = toB64url(ed25519.getPublicKey(seed));
const me = {
  v: 1 as const, seed, name: 'Me', cert: 'c'.repeat(43), admin: false, created: 0, backedUpAt: null, pub,
  sign: (d: Uint8Array) => toB64url(ed25519.sign(d, seed)),
  xSecret: () => new Uint8Array(32),
};
/** What the app answers for a batch of received messages (see the "received frames" checks). */
let onBatch: (items: Incoming[]) => Promise<Taken[]> = async (items) => items.map(() => 'done');
const batches: Incoming[][] = [];
const inbox = new Inbox(me, {
  onStatus: () => {},
  onBatch: (items) => {
    batches.push(items);
    return onBatch(items);
  },
  contactsFrame: async () => null,
  deviceId: () => 'd'.repeat(22),
  onHello: () => {},
});
const peer = toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
const item = (id: string) => ({ id, ts: Date.now(), payload: { t: 'text' as const, text: 'hi', name: 'Me' } });

// ---------- outcome() ----------
check('202 is success', outcome(202) === null);
check('429 is retryable', outcome(429)?.retryable === true);
check('500 is retryable', outcome(500)?.retryable === true);
check('400 is final', outcome(400)?.retryable === false);
check('403 is final', outcome(403)?.retryable === false);

// ---------- self frames over the socket ----------
inbox.start();
FakeWS.last!.open();
const r1 = await inbox.sendMany(pub, [item('a'.repeat(22)), item('b'.repeat(22))]);
check('self frames answered 202 are sent (audit H4)', r1.every((r) => r === null), JSON.stringify(r1.map((r) => r?.message)));
check('self copies went over the socket, not HTTP', FakeWS.last!.sent.filter((f) => f.t === 'self').length === 2 && posts.length === 0);

// ---------- received frames: one batch, one ack ----------
{
  const ws = FakeWS.last!;
  // The three envelopes just sealed to my own inbox come back as waiting messages, with one forged in between.
  const envs = ws.sent.filter((f) => f.t === 'self').map((f) => f.env!);
  const third = (await inbox.sendMany(pub, [item('z'.repeat(22))]), ws.sent.filter((f) => f.t === 'self').at(-1)!.env!);
  const forged = { ...envs[0], id: 'y'.repeat(22), sig: envs[1].sig };
  const frame = { t: 'msgs', envs: [envs[0], forged, envs[1], third], ks: [1000, 2000, 3000, 4000] };
  const deliver = async () => {
    ws.sent.length = 0;
    batches.length = 0;
    ws.onmessage?.({ data: JSON.stringify(frame) });
    await new Promise((r) => setTimeout(r, 20));
    return ws.sent.filter((f) => f.t === 'ack');
  };
  let acks = await deliver();
  check('a frame of waiting messages is handed over as one batch, in order', batches.length === 1 && batches[0].map((m) => m.id).join() === [envs[0].id, envs[1].id, third.id].join());
  check('decrypted, with the server stamp as arrival time', batches[0][0].payload?.t === 'text' && batches[0][0].at === 1 && batches[0][2].at === 4);
  check('one ack for the whole frame, junk included, in frame order with the stored keys', acks.length === 1 && acks[0].keys!.map((k) => k.k).join() === '1000,2000,3000,4000');
  onBatch = async () => ['done', 'wait', 'failed'];
  acks = await deliver();
  check('only stored messages (and junk) are acked: not one left waiting, not one that failed', acks.length === 1 && acks[0].keys!.map((k) => k.k).join() === '1000,2000');
  onBatch = async () => {
    throw new Error('storage full');
  };
  acks = await deliver();
  check('a batch that could not be stored is not acked at all (junk still is)', acks.length === 1 && acks[0].keys!.map((k) => k.k).join() === '2000');
  onBatch = async (items) => items.map(() => 'done');
  ws.sent.length = 0;
  batches.length = 0;
  ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [third] }) });
  await new Promise((r) => setTimeout(r, 20));
  const live = ws.sent.filter((f) => f.t === 'ack');
  check('a live message is a batch of one, acked without a key', batches.length === 1 && batches[0].length === 1 && live[0]?.keys?.length === 1 && live[0].keys[0].k === undefined && live[0].keys[0].id === third.id);
  ws.sent.length = 0;
}

FakeWS.selfStatus = 429;
const r2 = await inbox.sendMany(pub, [item('c'.repeat(22))]);
check('self frame answered 429 is retryable', r2[0]?.retryable === true && r2[0].status === 429);

FakeWS.selfStatus = null; // no answer: falls back to HTTP after the wait
const t0 = Date.now();
const r3 = await inbox.sendMany(pub, [item('d'.repeat(22))]);
check('no answer to a self frame falls back to HTTP', r3[0] === null && posts.length === 1 && Date.now() - t0 >= 4000);

// ---------- batches to someone else ----------
posts.length = 0;
const r4 = await inbox.sendMany(peer, [item('e'.repeat(22))]);
check('single envelope is posted as an object', r4[0] === null && posts.length === 1 && !Array.isArray(posts[0].body));
posts.length = 0;
g.fetch = async (url: string, init: { body: string }) => {
  const body = JSON.parse(init.body);
  posts.push({ url, body });
  return new Response(JSON.stringify({ s: (body as unknown[]).map((_, i) => (i === 1 ? 429 : 202)) }), { status: 200 });
};
const r5 = await inbox.sendMany(peer, [item('f'.repeat(22)), item('g'.repeat(22)), item('h'.repeat(22))]);
check('three envelopes go in one POST', posts.length === 1 && Array.isArray(posts[0].body) && (posts[0].body as unknown[]).length === 3);
check('per-envelope answers map back in order', r5[0] === null && r5[1]?.status === 429 && r5[2] === null);

postStatus = 202;
g.fetch = async () => {
  throw new TypeError('offline');
};
const r6 = await inbox.sendMany(peer, [item('i'.repeat(22))]);
check('network failure is retryable', r6[0]?.retryable === true);

// ---------- frames made while offline wait for the next connect ----------
inbox.stop();
inbox.sendFrame({ t: 'contact', pub: peer, state: null });
inbox.sendFrame({ t: 'blobdone', id: 'b'.repeat(22) });
inbox.start();
const ws2 = FakeWS.last!;
ws2.open();
await new Promise((r) => setTimeout(r, 20));
const kinds = ws2.sent.map((f) => f.t);
check('contact removal and blobdone made offline are sent on reconnect', kinds.includes('contact') && kinds.includes('blobdone'), kinds.join(','));

inbox.stop();

// ---------- a connection that looks open but is dead is replaced ----------
{
  inbox.start();
  const live = FakeWS.last!;
  live.open();
  FakeWS.pong = true;
  inbox.poke(); // the app came back: is the connection alive?
  await new Promise((r) => setTimeout(r, 4_300));
  check('a live connection answers the ping and is kept', FakeWS.last === live && live.pings === 1);
  FakeWS.pong = false; // now it died silently
  inbox.poke();
  await new Promise((r) => setTimeout(r, 4_300));
  check('a dead connection (no pong) is replaced at once', FakeWS.last !== live, `pings ${live.pings}`);
  const fresh = FakeWS.last!;
  fresh.open();
  FakeWS.pong = true;
  inbox.poke();
  await new Promise((r) => setTimeout(r, 50));
  check('the replacement is used (old one dropped, no second reconnect)', FakeWS.last === fresh && fresh.readyState === 1);
  inbox.stop();
}

// ---------- a stale frame doesn't make a dead connection look alive ----------
{
  inbox.start();
  const ws = FakeWS.last!;
  ws.open();
  FakeWS.pong = false;
  inbox.poke();
  // A frame that was on its way before the connection died arrives now.
  ws.onmessage?.({ data: JSON.stringify({ t: 'hello', device: 'x', devices: [], vapid: '' }) });
  await new Promise((r) => setTimeout(r, 4_300));
  check('only its own pong counts: a late frame does not keep a dead connection', FakeWS.last !== ws);
  FakeWS.pong = true;
  inbox.stop();
}

// ---------- a connect that hangs is replaced when the app comes back ----------
{
  inbox.start();
  const hanging = FakeWS.last!; // never opens
  await new Promise((r) => setTimeout(r, 5_200));
  inbox.poke();
  check('a connect pending over 5 s is replaced on resume', FakeWS.last !== hanging);
  inbox.stop();
}

if (failures) {
  console.log(`${failures} inbox check(s) failed.`);
  process.exit(1);
}
console.log('All inbox checks passed.');
