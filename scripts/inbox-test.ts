// Client test for web/src/lib/inbox.ts: drives the real Inbox class with a
// fake WebSocket and fetch (no servers). Run: npm run test:inbox
// (needs --experimental-transform-types: inbox.ts uses parameter properties)

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  COUNT_FREE_BELOW, CURSOR_MIN_WASTE, DEVICE_RE, HANDOFF_EPOCH, authSigningBytes, challengeSigningBytes, fromB64url, PROTOCOL_VERSION, RETRY_HEADER, boundIsEnough, cursorAdvance, envelopeSigningBytes, epochOf,
  haveAdd, haveAll, haveHas, haveOf, holdSet,
  parseClientFrame, randomBytes, storedBound, toB64url, type Envelope, type Payload,
} from '../shared/src/index.ts';
import { newChain, open, rotatingKeys, rotatingPub, seal, signRkey, type Chain } from '../web/src/lib/e2e.ts';
import { KeyRing, saveChain, type KeyStore } from '../web/src/lib/keys.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

// ---------- browser stand-ins ----------
type Sent = { t: string; env?: Envelope; keys?: { from: string; id: string; k?: number }[]; mode?: string; retry?: boolean };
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
  /** The answers to the challenge this socket was sent (an app sends one, before anything else). */
  auth: string[] = [];
  /** Everything sent, in order, by type (the answer included). */
  order: string[] = [];
  send(data: string) {
    if (data === 'ping') {
      this.pings++;
      if (FakeWS.pong) queueMicrotask(() => this.onmessage?.({ data: 'pong' }));
      return;
    }
    const f = JSON.parse(data) as Sent & { s?: string };
    this.order.push(f.t);
    if (f.t === 'auth') {
      this.auth.push(f.s ?? '');
      return;
    }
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
  static challenge = 'C'.repeat(43);
  /**
   * The socket opens and the inbox does its part of the connect: a challenge,
   * and (the fake takes any answer) its hello. `stage` 'open': the socket only
   * opens; 'challenge': the challenge is sent and no hello follows.
   */
  open(stage: 'open' | 'challenge' | 'hello' = 'hello') {
    this.readyState = 1;
    this.onopen?.();
    if (stage === 'open') return;
    this.onmessage?.({ data: JSON.stringify({ t: 'challenge', c: FakeWS.challenge }) });
    if (stage === 'hello') this.onmessage?.({ data: '{"t":"hello"}' });
  }
}
/** `retry`: the request was marked as a retry (RETRY_HEADER). */
const posts: { url: string; body: unknown; retry?: boolean }[] = [];
let postStatus = 202;
const g = globalThis as Record<string, unknown>;
g.WebSocket = FakeWS;
g.location = { origin: 'http://test', host: 'test', protocol: 'http:' };
g.document = { hidden: false };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
g.fetch = async (url: string, init: { body: string; headers?: Record<string, string> }) => {
  posts.push({ url, body: JSON.parse(init.body), retry: init.headers?.[RETRY_HEADER] === '1' });
  return new Response(null, { status: postStatus });
};

const { Inbox, outcome } = await import('../web/src/lib/inbox.ts');
type Incoming = import('../web/src/lib/inbox.ts').Incoming;
type Taken = import('../web/src/lib/inbox.ts').Taken;

const seed = ed25519.utils.randomSecretKey();
const pub = toB64url(ed25519.getPublicKey(seed));
const me = {
  // A membership certificate with days left (by shape and date: the fake server checks no signature),
  // so no send has to fetch one first (that is scripts/certclient-test.ts).
  v: 1 as const, seed, name: 'Me', cert: `${Date.now() + 6 * 86_400_000}.${'s'.repeat(86)}`, admin: false, created: 0, backedUpAt: null, pub,
  sign: (d: Uint8Array) => toB64url(ed25519.sign(d, seed)),
  xSecret: () => new Uint8Array(32),
};
/** What the app answers for a batch of received messages (see the "received frames" checks). */
let onBatch: (items: Incoming[]) => Promise<Taken[]> = async (items) => items.map(() => 'done');
const batches: Incoming[][] = [];
const memStore = (): KeyStore => {
  const m = new Map<string, unknown>();
  return { get: async <T>(k: string) => m.get(k) as T | undefined, set: async (k, v) => void m.set(k, v), del: async (k) => void m.delete(k) };
};
const NOW = Date.now();
const E = epochOf(NOW);
// This device has the account's chain of rotating keys (as after a join, a link or a restore).
const myChain = newChain(NOW);
const store = memStore();
await saveChain(myChain, store);
const ring = new KeyRing(me, store);
await ring.load();
const inbox = new Inbox(me, {
  onStatus: () => {},
  onBatch: (items) => {
    batches.push(items);
    return onBatch(items);
  },
  contactsFrame: async () => null,
  deviceId: () => 'd'.repeat(22),
  onHello: () => {},
}, ring);
/** Someone else: an account key and a chain. */
const person = () => {
  const s = ed25519.utils.randomSecretKey();
  const chain = newChain(NOW);
  const keys = rotatingKeys(chain, E)!.pub;
  return { seed: s, pub: toB64url(ed25519.getPublicKey(s)), chain, x: keys.x, keys };
};
const bea = person();
const peer = bea.pub;
// Her rotating key is known (she wrote before): sending to her needs no lookup.
ring.learn(peer, E, bea.keys.x, bea.keys.m, NOW, NOW);
const item = (id: string) => ({ id, ts: Date.now(), payload: { t: 'text' as const, text: 'hi', name: 'Me' } });

// ---------- outcome() ----------
check('202 is success', outcome(202) === null);
check('429 is retryable', outcome(429)?.retryable === true);
check('500 is retryable', outcome(500)?.retryable === true);
check('400 is final', outcome(400)?.retryable === false);
check('403 is final', outcome(403)?.retryable === false);
check('401 is final: a refused signature is never retried by itself', outcome(401)?.retryable === false && outcome(401)?.status === 401);

// ---------- self frames over the socket ----------
inbox.start();
FakeWS.last!.open();
const r1 = await inbox.sendMany(pub, [item('a'.repeat(22)), item('b'.repeat(22))]);
check('self frames answered 202 are sent (audit H4)', r1.every((r) => r === null), JSON.stringify(r1.map((r) => r?.message)));
check('self copies went over the socket, not HTTP', FakeWS.last!.sent.filter((f) => f.t === 'self').length === 2 && posts.length === 0);
check('a first try is not marked as a retry', FakeWS.last!.sent.filter((f) => f.t === 'self').every((f) => f.retry === undefined));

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
    // Until it is acked. The first ML-KEM operations of the process are slow, and slower still on a busy computer:
    // a fixed wait failed now and then. Where no ack comes, two seconds are enough to say so.
    for (let n = 0; n < 100 && !ws.sent.some((f) => f.t === 'ack'); n++) await new Promise((r) => setTimeout(r, 20));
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
  // A message in a muted chat: the ack asks for no push, only from a hidden app and only for a live one.
  {
    onBatch = async (items) => items.map(() => 'quiet');
    const ackOf = async (f: object) => {
      ws.sent.length = 0;
      ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [third], ...f }) });
      await new Promise((r) => setTimeout(r, 20));
      const k = ws.sent.filter((x) => x.t === 'ack')[0]?.keys?.[0] as { id: string; k?: number; q?: number } | undefined;
      return k?.id === third.id ? `${k.k ?? '-'}/${k.q ?? '-'}` : 'no ack';
    };
    check('muted, app in front: a plain ack', (await ackOf({})) === '-/-');
    inbox.setAway(true);
    check('muted, app hidden: the ack asks for no push', (await ackOf({})) === '-/1');
    check('... not for one that waited on the server', (await ackOf({ ks: [5000] })) === '5000/-');
    onBatch = async (items) => items.map(() => 'done');
    check('not muted, app hidden: a plain ack', (await ackOf({})) === '-/-');
    inbox.setAway(false);
    const parsed = (q: unknown) => JSON.stringify(parseClientFrame(JSON.stringify({ t: 'ack', keys: [{ from: pub, id: third.id, q }] })));
    check('the server takes the mark, and nothing else in its place', parsed(1).includes('"q":1') && !parsed(2).includes('"q"') && !parsed('1').includes('"q"') && !parsed(undefined).includes('"q"'));
  }
  ws.sent.length = 0;
}

FakeWS.selfStatus = 429;
const r2 = await inbox.sendMany(pub, [item('c'.repeat(22))]);
check('self frame answered 429 is retryable', r2[0]?.retryable === true && r2[0].status === 429);

FakeWS.selfStatus = null; // no answer: falls back to HTTP after the wait
const t0 = Date.now();
const r3 = await inbox.sendMany(pub, [item('d'.repeat(22))]);
check('no answer to a self frame falls back to HTTP', r3[0] === null && posts.length === 1 && Date.now() - t0 >= 4000);
check('and that request says it is a retry (the frame may have arrived)', posts[0].retry === true);
{
  // The same id over the socket again: the frame says so too.
  FakeWS.selfStatus = 202;
  FakeWS.last!.sent.length = 0;
  await inbox.sendMany(pub, [item('d'.repeat(22))]);
  const f = FakeWS.last!.sent.find((x) => x.t === 'self');
  check('a self frame for an id tried before is marked as a retry', f?.retry === true);
  const parsed = parseClientFrame(JSON.stringify(f));
  const other = parseClientFrame(JSON.stringify({ ...f, retry: 1 }));
  check('the mark survives parsing, and only `true` is one', parsed?.t === 'self' && parsed.retry === true && other?.t === 'self' && other.retry === undefined);
}

// ---------- batches to someone else ----------
posts.length = 0;
const r4 = await inbox.sendMany(peer, [item('e'.repeat(22))]);
check('single envelope is posted as an object', r4[0] === null && posts.length === 1 && !Array.isArray(posts[0].body));
check('a first POST is not marked as a retry', posts[0].retry === false);
await inbox.sendMany(peer, [item('e'.repeat(22))]);
check('the same id again is (the inbox then looks for the copy it may hold)', posts.length === 2 && posts[1].retry === true);
await inbox.sendMany(peer, [{ ...item('E'.repeat(22)), ts: NOW - 60_000 }]);
check('so is one written before this session began (an earlier session may have sent it)', posts.length === 3 && posts[2].retry === true);
await inbox.sendMany(peer, [item('1'.repeat(22)), item('e'.repeat(22))]);
check('one retry in a batch marks the request', posts.length === 4 && Array.isArray(posts[3].body) && posts[3].retry === true);
await inbox.sendMany(peer, [item('2'.repeat(22)), item('3'.repeat(22))]);
check('a batch of first tries is not marked', posts.length === 5 && posts[4].retry === false);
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
inbox.sendFrame({ t: 'blobdone', id: 'b'.repeat(22), by: peer });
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

// ---------- rotating keys: whose key a message is sealed to ----------
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
/** A signed envelope from `from` to me, sealed to my rotating keys of this epoch. `tell`: it carries their ML-KEM key too. */
const toMe = (from: ReturnType<typeof person>, payload: Payload, chain: Chain = myChain, tell = true): Envelope => {
  const u = seal(from.seed, { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: from.pub, to: pub, ts: Date.now(), k: E, re: E, rk: from.x, ...(tell ? { rm: from.keys.m } : {}) }, rotatingKeys(chain, E)!.pub, payload);
  return { ...u, sig: toB64url(ed25519.sign(envelopeSigningBytes(u), from.seed)) };
};
const hi: Payload = { t: 'text', text: 'hi', name: 'X' };
{
  let gets = 0;
  /** What the fake server answers to a key lookup, per inbox. */
  const published = new Map<string, () => Response>();
  postStatus = 202;
  g.fetch = async (url: string, init: { body?: string; headers?: Record<string, string> }) => {
    if (url.endsWith('/key')) {
      gets++;
      return published.get(url.split('/')[2])?.() ?? new Response(null, { status: 404 });
    }
    posts.push({ url, body: JSON.parse(init.body!) });
    return new Response(null, { status: postStatus });
  };
  inbox.start();
  const ws = FakeWS.last!;
  ws.open();
  await tick();

  const cleo = person();
  published.set(cleo.pub, () => new Response(JSON.stringify(signRkey(cleo.seed, cleo.pub, cleo.chain, E)), { status: 200 }));
  posts.length = 0;
  const s1 = await inbox.sendMany(cleo.pub, [item('j'.repeat(22))]);
  const sent = posts[0]?.body as Envelope | undefined;
  check('first message to someone: one lookup of their signed rotating key', s1[0] === null && gets === 1 && posts.length === 1);
  check('sealed to that key, and only its owner opens it', sent?.v === PROTOCOL_VERSION && sent.k === E && open(cleo.seed, cleo.pub, sent, (k) => rotatingKeys(cleo.chain, k))?.t === 'text' && open(bea.seed, cleo.pub, sent, (k) => rotatingKeys(bea.chain, k)) === null);
  check('every envelope announces my own current rotating key', sent?.re === E && sent.rk === rotatingPub(myChain, E));
  check('the first one to someone carries my ML-KEM key too, and an ML-KEM ciphertext', sent?.rm === rotatingKeys(myChain, E)!.pub.m && sent.kc.length === 1451);
  await inbox.sendMany(cleo.pub, [item('k'.repeat(22)), item('K'.repeat(22))]);
  check('the next message asks nothing', gets === 1);
  const next = posts[1]?.body as Envelope[] | undefined;
  check('and goes without my ML-KEM key (it rides along once per contact and epoch)', !!next && next.length === 2 && next.every((x) => x.rm === undefined && x.rk === sent?.rk) && open(cleo.seed, cleo.pub, next[1], (k) => rotatingKeys(cleo.chain, k))?.t === 'text');
  {
    // Their inbox did not take the envelope that carried it: the next one carries it again.
    const gil = person();
    published.set(gil.pub, () => new Response(JSON.stringify(signRkey(gil.seed, gil.pub, gil.chain, E)), { status: 200 }));
    posts.length = 0;
    postStatus = 429;
    await inbox.sendMany(gil.pub, [item('G'.repeat(22))]);
    postStatus = 202;
    await inbox.sendMany(gil.pub, [item('G'.repeat(22)), item('H'.repeat(22))]);
    await inbox.sendMany(gil.pub, [item('I'.repeat(22))]);
    const [p1, p2, p3] = posts.map((p) => p.body) as [Envelope, Envelope[], Envelope];
    check('my ML-KEM key is sent again until an envelope with it was taken; in a batch only the first carries it', !!p1.rm && !!p2[0].rm && p2[1].rm === undefined && p3.rm === undefined);
    posts.length = 0;
  }

  postStatus = 410; // her inbox: that key is too old to seal to
  const s2 = await inbox.sendMany(cleo.pub, [item('l'.repeat(22))]);
  postStatus = 202;
  check('410 from an inbox is retryable', s2[0]?.retryable === true && s2[0].status === 410);
  const s3 = await inbox.sendMany(cleo.pub, [item('l'.repeat(22))]);
  check('and the key is looked up again for the retry', s3[0] === null && gets === 3);

  const dan = person(); // has not opened the updated app: nothing published
  posts.length = 0;
  const s4 = await inbox.sendMany(dan.pub, [item('m'.repeat(22))]);
  check('nobody to seal to: nothing is sent, the message waits (retryable)', s4[0]?.retryable === true && s4[0].status === 404 && posts.length === 0 && gets === 4);
  await inbox.sendMany(dan.pub, [item('m'.repeat(22))]);
  check('and the lookup is not repeated on every retry', gets === 4);
  {
    // The long wait is for the outbox's own retries in the background. A moment someone is there asks again.
    check('an inbox that had no keys is one a flush sends to last', inbox.waits(dan.pub) && !inbox.waits(cleo.pub));
    const at = gets;
    inbox.askAgain('sending', cleo.pub); // someone else: nothing changes for dan
    await inbox.sendMany(dan.pub, [item('m'.repeat(22))]);
    check('writing to someone else asks nothing about them', gets === at);
    inbox.askAgain('sending', dan.pub);
    const a1 = await inbox.sendMany(dan.pub, [item('m'.repeat(22))]);
    check('writing to them asks their inbox again at once', gets === at + 1 && a1[0]?.status === 404 && inbox.waits(dan.pub));
    await inbox.sendMany(dan.pub, [item('m'.repeat(22))]);
    check('and after that answer the background wait is back', gets === at + 1);
    FakeWS.pong = true;
    inbox.poke(); // the app came to the front, or the network came back
    await inbox.sendMany(dan.pub, [item('m'.repeat(22))]);
    check('coming back to the app asks again too', gets === at + 2);
    // They opened the app meanwhile: the next question finds their keys, and nothing waits any more.
    published.set(dan.pub, () => new Response(JSON.stringify(signRkey(dan.seed, dan.pub, dan.chain, E)), { status: 200 }));
    await inbox.sendMany(dan.pub, [item('m'.repeat(22))]);
    check('still waiting until someone is there again (no request per retry)', gets === at + 2 && posts.length === 0);
    inbox.poke();
    const a2 = await inbox.sendMany(dan.pub, [item('m'.repeat(22))]);
    check('then it goes out, and their inbox no longer counts as waiting', a2[0] === null && gets === at + 3 && posts.length === 1 && !inbox.waits(dan.pub));
    posts.length = 0;

    // Anything that arrives from someone who had no keys ends the wait for them.
    const ida = person();
    await inbox.sendMany(ida.pub, [item('i'.repeat(22))]);
    const was = gets;
    check('someone without keys waits', inbox.waits(ida.pub) && posts.length === 0);
    published.set(ida.pub, () => new Response(JSON.stringify(signRkey(ida.seed, ida.pub, ida.chain, E)), { status: 200 }));
    batches.length = 0;
    ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [toMe(ida, hi, myChain, false)] }) });
    await tick();
    check('an envelope from them (even without their ML-KEM key) ends the wait', batches.length === 1 && !inbox.waits(ida.pub));
    const a3 = await inbox.sendMany(ida.pub, [item('i'.repeat(22))]);
    check('and the next send asks their inbox and goes out', a3[0] === null && gets === was + 1 && posts.length === 1);
    posts.length = 0;
  }

  const eve = person(); // the server hands out a key she never signed
  published.set(eve.pub, () => new Response(JSON.stringify({ ...signRkey(cleo.seed, cleo.pub, cleo.chain, E)! }), { status: 200 }));
  const s5 = await inbox.sendMany(eve.pub, [item('n'.repeat(22))]);
  check('a key the recipient did not sign is never used', s5[0]?.retryable === true && posts.length === 0);
  const old = person(); // only an expired key is handed out
  published.set(old.pub, () => new Response(JSON.stringify(signRkey(old.seed, old.pub, { e: E - 30, ck: randomBytes(32) }, E - 30)), { status: 200 }));
  check('nor an expired one', (await inbox.sendMany(old.pub, [item('o'.repeat(22))]))[0]?.retryable === true && posts.length === 0);
  {
    // Someone whose app is from before hybrid sealing: their published keys have no ML-KEM key.
    const ned = person();
    const { m: _m, ...classic } = signRkey(ned.seed, ned.pub, ned.chain, E)!;
    published.set(ned.pub, () => new Response(JSON.stringify(classic), { status: 200 }));
    const at = gets;
    const s = await inbox.sendMany(ned.pub, [item('N'.repeat(22))]);
    check('keys without an ML-KEM key: nothing is sent (never sealed the old way), the sender is told why', s[0]?.message.startsWith('They need to update cha7') === true && s[0].retryable === true && posts.length === 0 && gets === at + 1);
    const again = await inbox.sendMany(ned.pub, [item('N'.repeat(22))]);
    check('the message waits; the lookup is not repeated on every retry', again[0]?.message.startsWith('They need to update cha7') === true && gets === at + 1 && posts.length === 0);
    // A swapped ML-KEM key under their signature is refused like any unsigned key.
    const swap = person();
    published.set(swap.pub, () => new Response(JSON.stringify({ ...signRkey(swap.seed, swap.pub, swap.chain, E)!, m: ned.keys.m }), { status: 200 }));
    check('a record whose ML-KEM key was swapped is never used', (await inbox.sendMany(swap.pub, [item('S'.repeat(22))]))[0]?.retryable === true && posts.length === 0);
  }

  // Someone writes to me: their envelope carries their rotating key, so the reply needs no lookup.
  const fay = person();
  batches.length = 0;
  ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [toMe(fay, hi)] }) });
  await tick();
  const before = gets;
  posts.length = 0;
  const s6 = await inbox.sendMany(fay.pub, [item('p'.repeat(22))]);
  const reply = posts[0]?.body as Envelope | undefined;
  check('a reply is sealed to the key their message announced: no lookup', batches.length === 1 && s6[0] === null && gets === before && !!reply && open(fay.seed, fay.pub, reply, (k) => rotatingKeys(fay.chain, k))?.t === 'text');

  {
    // Stored envelopes another device of mine already has (`got`: indexes into the frame) are handed on marked.
    batches.length = 0;
    const acksBefore = ws.sent.filter((f) => f.t === 'ack').length;
    ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [toMe(fay, hi), { nonsense: true }, toMe(fay, hi), toMe(fay, hi)], ks: [5000, 5001, 5002, 5003], got: [0, 3, 9, 'x'] }) });
    await tick();
    const b = batches[0] ?? [];
    check('got: the envelopes the frame marks are handed on marked, by their place in the frame', b.length === 3 && b[0].got === true && b[1].got === undefined && b[2].got === true, JSON.stringify(b.map((m) => m.got)));
    check('got: they are acked like any other', ws.sent.filter((f) => f.t === 'ack').length === acksBefore + 1 && ws.sent.filter((f) => f.t === 'ack').at(-1)!.keys!.length === 3);
    batches.length = 0;
    ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [toMe(fay, hi)], ks: [5004] }) });
    await tick();
    check('got: a frame without the field marks nothing', batches[0]?.length === 1 && batches[0][0].got === undefined);
    check('auth frame: a signature, nothing else', parseClientFrame(JSON.stringify({ t: 'auth', s: 's'.repeat(86) }))?.t === 'auth' && parseClientFrame(JSON.stringify({ t: 'auth', s: 's'.repeat(85) })) === null && parseClientFrame(JSON.stringify({ t: 'auth' })) === null);
  }

  {
    // An envelope without their ML-KEM key, from someone whose keys are not known here: the reply looks them up.
    const hal = person();
    published.set(hal.pub, () => new Response(JSON.stringify(signRkey(hal.seed, hal.pub, hal.chain, E)), { status: 200 }));
    batches.length = 0;
    ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [toMe(hal, hi, myChain, false)] }) });
    await tick();
    const at = gets;
    posts.length = 0;
    const s = await inbox.sendMany(hal.pub, [item('h'.repeat(22))]);
    const out = posts[0]?.body as Envelope | undefined;
    check('an announced X25519 key alone is not sealed to: one lookup for the pair', batches.length === 1 && s[0] === null && gets === at + 1 && !!out && open(hal.seed, hal.pub, out, (k) => rotatingKeys(hal.chain, k))?.t === 'text');
  }

  // A message sealed to a key this device no longer has (or never had) is junk: acked, not shown.
  ws.sent.length = 0;
  batches.length = 0;
  ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [toMe(fay, hi, newChain(NOW))], ks: [7000] }) });
  await tick();
  check('sealed to a key that is gone: dropped and acked', batches.length === 0 && ws.sent.filter((x) => x.t === 'ack')[0]?.keys?.[0]?.k === 7000);
  // What waited on the server since before the update (old envelope format) is acked away too.
  ws.sent.length = 0;
  const v2 = { v: 2, id: 'q'.repeat(22), from: fay.pub, to: pub, ts: NOW, nonce: 'n'.repeat(32), ct: 'abcd', sig: 's'.repeat(86) };
  ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [v2, { nonsense: true }], ks: [8000, 9000] }) });
  await tick();
  const junk = ws.sent.filter((x) => x.t === 'ack');
  check('an envelope in the old format is acked (nothing can read it), nonsense is skipped', batches.length === 0 && junk.length === 1 && junk[0].keys!.length === 1 && junk[0].keys![0].k === 8000);

  // ---------- a second device of mine without the chain ----------
  const store2 = memStore();
  const ring2 = new KeyRing(me, store2);
  await ring2.load();
  const states: string[] = [];
  const batches2: Incoming[][] = [];
  const inbox2 = new Inbox(me, {
    onStatus: () => {},
    onBatch: async (items) => (batches2.push(items), items.map((): Taken => 'done')),
    contactsFrame: async () => null,
    deviceId: () => 'e'.repeat(22),
    onHello: () => {},
    onKeys: (s) => states.push(s),
  }, ring2);
  inbox2.start();
  const ws2 = FakeWS.last!;
  ws2.open();
  FakeWS.selfStatus = 202;
  // The inbox holds the chain the first device published.
  const rk = { ...signRkey(seed, pub, myChain, E)!, to: E + 30 };
  const devices = [{ id: 'd'.repeat(22), added: 1, seen: 1, push: false }, { id: 'e'.repeat(22), added: 2, seen: 2, push: false }];
  ws2.onmessage?.({ data: JSON.stringify({ t: 'hello', device: 'e'.repeat(22), devices, vapid: '', rk }) });
  await tick();
  const ask = ws2.sent.find((x) => x.t === 'self')?.env;
  check('a device with the account key but no chain asks my other devices, and publishes nothing', !!ask && ask.k === E && ask.from === pub && ask.to === pub && !ws2.sent.some((x) => x.t === 'rkeys') && states.join() === 'starting,waiting');
  const w = await inbox2.sendMany(peer, [item('r'.repeat(22))]);
  check('until then it sends nothing', w[0]?.retryable === true && w[0].status === 0);
  ws2.sent.length = 0;
  const early = toMe(fay, hi);
  ws2.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [early], ks: [1000] }) });
  await tick();
  check('and what it cannot read yet stays on the server (no ack)', ws2.sent.length === 0 && batches2.length === 0);

  // The first device gets the ask and hands the chain over.
  ws.sent.length = 0;
  batches.length = 0;
  ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [ask], ks: [2000] }) });
  await tick();
  const give = ws.sent.find((x) => x.t === 'self')?.env;
  check('the device with the chain answers with an envelope sealed to the one-time key (epoch 0)', !!give && give.k === HANDOFF_EPOCH && batches.length === 0 && ws.sent.some((x) => x.t === 'ack' && x.keys?.[0]?.k === 2000));
  check('which the chain itself does not open', !!give && open(seed, pub, give, (k) => rotatingKeys(myChain, k)) === null);
  ws.sent.length = 0;
  ws.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [ask], ks: [2001] }) });
  await tick();
  check('a repeated ask is not answered twice', !ws.sent.some((x) => x.t === 'self'));

  ws2.sent.length = 0;
  ws2.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [early, give], ks: [1000, 3000] }) });
  await tick();
  const acked = ws2.sent.filter((x) => x.t === 'ack');
  check('the asking device takes the chain and acks only the handoff', ring2.ready && acked.length === 1 && acked[0].keys!.length === 1 && acked[0].keys![0].k === 3000 && states.at(-1) === 'ready');
  check('then reconnects, so what waited comes again', FakeWS.last !== ws2);
  const ws3 = FakeWS.last!;
  ws3.open();
  ws3.onmessage?.({ data: JSON.stringify({ t: 'msgs', envs: [early], ks: [1000] }) });
  await tick();
  check('and now it reads it', batches2.length === 1 && batches2[0][0].payload?.t === 'text' && ws3.sent.some((x) => x.t === 'ack' && x.keys?.[0]?.k === 1000));
  check('both devices now announce the same rotating key', ring2.mine(NOW)?.x === ring.mine(NOW)?.x);
  inbox2.stop();

  // ---------- a brand-new account: the chain starts with the first connect ----------
  const ring3 = new KeyRing(me, memStore());
  await ring3.load();
  let flushed = 0;
  const inbox3 = new Inbox(me, {
    onStatus: (s) => { if (s === 'online') flushed++; },
    onBatch: async (items) => items.map((): Taken => 'done'),
    contactsFrame: async () => null,
    deviceId: () => 'f'.repeat(22),
    onHello: () => {},
  }, ring3);
  inbox3.start();
  const ws4 = FakeWS.last!;
  ws4.open();
  ws4.onmessage?.({ data: JSON.stringify({ t: 'hello', device: 'f'.repeat(22), devices: [devices[0]], vapid: '', rk: null }) });
  await tick();
  const pubFrame = ws4.sent.find((x) => x.t === 'rkeys') as (Sent & { keys: unknown[] }) | undefined;
  check('nothing published yet: the device publishes a new chain with "first" and waits for the answer', pubFrame?.mode === 'first' && !ring3.ready);
  const first = (pubFrame!.keys as { e: number; x: string; sig: string }[])[0];
  const was = flushed;
  ws4.onmessage?.({ data: JSON.stringify({ t: 'rkeys', s: 200, rk: { ...first, to: E + 35 } }) });
  await tick();
  check('once the inbox confirms it, the device is ready and the outbox is flushed', ring3.ready && flushed === was + 1);
  inbox3.stop();
  inbox.stop();
}

// ---------- "forgotten" (close 4003) wipes the device: only with the account's signed statement ----------
{
  const { CTX_UNLINK, canonical, unlinkProofOk, unlinkSigningBytes } = await import('../shared/src/index.ts');
  const { verify } = await import('../web/src/lib/identity.ts');
  const DEV = 'f'.repeat(22);
  const OTHER = 'g'.repeat(22);
  const now = Date.now();
  const proofFor = (device: string, ts: number, by = seed, inboxPub = pub) => ({ id: device, ts, sig: toB64url(ed25519.sign(unlinkSigningBytes(inboxPub, device, ts), by)) });
  const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  check('unlink: the signed bytes are the context and (inbox, device, ts), like every other signature',
    hex(unlinkSigningBytes(pub, DEV, 1234)) === hex(canonical('cha7-unlink-v1', [pub, DEV, '1234'])) && CTX_UNLINK === 'cha7-unlink-v1');
  check('unlink: the bytes differ per inbox, device and time',
    new Set([unlinkSigningBytes(pub, DEV, 1), unlinkSigningBytes(pub, OTHER, 1), unlinkSigningBytes(pub, DEV, 2), unlinkSigningBytes(peer, DEV, 1)].map(hex)).size === 4);
  const good = proofFor(DEV, now);
  check('unlink: a statement by my account key about this device is a proof', unlinkProofOk(good, pub, DEV, now, verify));
  check('unlink: an old one still is (forgetting is for good)', unlinkProofOk(proofFor(DEV, now - 300 * 24 * 3600_000), pub, DEV, now, verify));
  check('unlink: not one about another device', !unlinkProofOk(proofFor(OTHER, now), pub, DEV, now, verify) && !unlinkProofOk({ ...proofFor(OTHER, now), id: DEV }, pub, DEV, now, verify));
  check('unlink: not one signed by another key', !unlinkProofOk(proofFor(DEV, now, bea.seed), pub, DEV, now, verify) && !unlinkProofOk(proofFor(DEV, now, bea.seed, bea.pub), pub, DEV, now, verify));
  check('unlink: not with another time than the signed one', !unlinkProofOk({ ...good, ts: good.ts - 1 }, pub, DEV, now, verify));
  check('unlink: not one stamped in the future', !unlinkProofOk(proofFor(DEV, now + 3600_000), pub, DEV, now, verify));
  check('unlink: not nonsense', [null, 'x', {}, { id: DEV, ts: now }, { id: DEV, ts: String(now), sig: good.sig }, { ...good, sig: 'A'.repeat(86) }].every((x) => !unlinkProofOk(x, pub, DEV, now, verify)));

  /** A device that is turned away with `code`, after the frames the server sends first. */
  const turnedAway = async (code: number, frames: unknown[]) => {
    const seen: string[] = [];
    const ix = new Inbox(me, {
      onStatus: (s) => seen.push(s),
      onBatch: async (items) => items.map((): Taken => 'done'),
      contactsFrame: async () => null,
      deviceId: () => DEV,
      onHello: () => {},
    }, ring);
    ix.start();
    const ws = FakeWS.last!;
    ws.open();
    for (const f of frames) ws.onmessage?.({ data: JSON.stringify(f) });
    ws.readyState = 3;
    ws.onclose?.({ code });
    await new Promise((r) => setTimeout(r, 20));
    const before = FakeWS.last;
    ix.poke();
    ix.start();
    return { last: seen.at(-1), ended: ix.ended, again: FakeWS.last !== before };
  };
  const proven = await turnedAway(4003, [{ t: 'unlinked', ...good }]);
  check('4003 with the signed statement: forgotten (the app wipes)', proven.last === 'forgotten' && proven.ended);
  const bare = await turnedAway(4003, []);
  check('4003 alone: not believed, nothing to wipe, and no reconnecting', bare.last === 'unproven' && bare.ended && !bare.again);
  const forged = await turnedAway(4003, [{ t: 'unlinked', ...proofFor(DEV, now, bea.seed) }]);
  check('4003 with a statement signed by someone else: not believed', forged.last === 'unproven');
  const wrongDev = await turnedAway(4003, [{ t: 'unlinked', ...proofFor(OTHER, now) }]);
  check('4003 with a statement about another device of mine: not believed', wrongDev.last === 'unproven');
  const removed = await turnedAway(4001, [{ t: 'unlinked', ...good }]);
  check('4001 (account removed) is as before, whatever came first', removed.last === 'removed' && removed.ended && !removed.again);
}

// ---------- the server inbox's pure rules (shared/src/stored.ts) ----------
{
  // How many are stored, from the newest and the oldest row's insert ordinal.
  check('no rows: none stored', storedBound(null, null) === 0);
  check('one row', storedBound(1, 1) === 1 && storedBound(4711, 4711) === 1);
  check('a run of rows: newest - oldest + 1', storedBound(75, 1) === 75 && storedBound(1200, 201) === 1000);
  check('newest row from before ords: cannot be said', storedBound(0, 0) === null && storedBound(0, null) === null);
  check('oldest row from before ords counts as the first', storedBound(80, 0) === 80);
  check('never below one row when there are rows', storedBound(5, 9) === 1);
  check('a bound below the per-sender limit is enough', boundIsEnough(0) && boundIsEnough(COUNT_FREE_BELOW - 1));
  check('at the limit, or unknown: the rows are counted', !boundIsEnough(COUNT_FREE_BELOW) && !boundIsEnough(null) && COUNT_FREE_BELOW === 1000);

  // A model of the table: inserts take the newest row's ord + 1 (rows from before ords are counted once,
  // then the newest gets that count), rows go in any order. The bound must never be below the real count.
  let seed = 12345;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  let low = 0;
  let counted = 0;
  let slack = 0;
  for (let round = 0; round < 200; round++) {
    // Oldest first. Some rounds start with rows from before ords (ord 0).
    const rows: number[] = Array.from({ length: round % 3 === 0 ? rnd(40) : 0 }, () => 0);
    // The newest row's ord as the inbox knows it (kept in memory after deletes within a wake).
    let last = 0;
    for (let step = 0; step < 300; step++) {
      // A new wake reads the newest row again.
      if (rnd(10) === 0) last = rows.length ? rows[rows.length - 1] : 0;
      if (rnd(3) > 0) {
        if (rows.length && rows[rows.length - 1] === 0 && last === 0) {
          // Rows from before ords on top: counted once, the newest gets the count.
          counted++;
          last = rows[rows.length - 1] = rows.length;
        }
        rows.push(++last);
      } else if (rows.length) {
        // Expiry of the oldest, the newest going, or an ack anywhere.
        const kind = rnd(4);
        rows.splice(kind === 0 ? 0 : kind === 1 ? rows.length - 1 : rnd(rows.length), 1);
      }
      const b = storedBound(rows.length ? rows[rows.length - 1] : null, rows.length ? rows[0] : null);
      if (b !== null && b < rows.length) low++;
      if (b !== null) slack = Math.max(slack, b - rows.length);
    }
  }
  check('the bound is never below the real count (inserts, acks, expiry, wakes, rows from before ords)', low === 0 && counted > 0 && slack > 0, `${low} too low`);

  // The connect cursor.
  const run = (have: boolean[]) => have.map((h, i) => ({ seq: 1000 + i, have: h }));
  const all = (n: number) => Array.from({ length: n }, () => true);
  check('nothing read: the cursor stays', cursorAdvance([]) === null);
  check('few rows read for nothing: not worth a write', cursorAdvance(run(all(CURSOR_MIN_WASTE))) === null);
  check('more than that: the cursor moves to the last of them', cursorAdvance(run(all(CURSOR_MIN_WASTE + 1))) === 1000 + CURSOR_MIN_WASTE);
  check('it stops before the first row the device has not acked', cursorAdvance(run([...all(60), false, ...all(100)])) === 1059);
  check('a row not acked at the start: nothing can be skipped', cursorAdvance(run([false, ...all(500)])) === null);
  check('a short run before one is not worth it either', cursorAdvance(run([...all(10), false, ...all(500)])) === null);
  check('the threshold can be set', cursorAdvance(run(all(3)), 2) === 1002 && cursorAdvance(run(all(2)), 2) === null);
  // No row the device still needs is ever at or behind the new cursor.
  let stranded = 0;
  for (let i = 0; i < 500; i++) {
    const rows = run(Array.from({ length: rnd(200) }, () => rnd(40) > 0));
    const to = cursorAdvance(rows, rnd(60));
    if (to !== null && rows.some((r) => !r.have && r.seq <= to)) stranded++;
  }
  check('no un-acked row is ever passed', stranded === 0);

  // Who has a stored message (v16): the row's `have`, device ids joined by a space.
  const dev = () => toB64url(randomBytes(16));
  const [d1, d2, d3, gone] = [dev(), dev(), dev(), dev()];
  check('have: nobody has a new row', !haveHas('', d1) && haveAdd('', d1) === d1);
  check('have: a second device is added after a space', haveAdd(d1, d2) === `${d1} ${d2}` && haveHas(`${d1} ${d2}`, d1) && haveHas(`${d1} ${d2}`, d2) && !haveHas(`${d1} ${d2}`, d3));
  check('have: adding a device twice changes nothing', haveAdd(`${d1} ${d2}`, d2) === `${d1} ${d2}` && haveAdd(`${d1} ${d2}`, d1) === `${d1} ${d2}`);
  check('have: an empty id is never listed or added', !haveHas('', '') && !haveHas(d1, '') && haveAdd(d1, '') === d1);
  check('have: from a set of devices', haveOf([]) === '' && haveOf([d1]) === d1 && haveOf(new Set([d1, d2, d1])) === `${d1} ${d2}`);
  check('have: complete when every current device is listed', haveAll(`${d1} ${d2}`, [d1, d2]) && haveAll(`${d2} ${d1}`, new Set([d1, d2])) && !haveAll(d1, [d1, d2]) && !haveAll('', [d1]));
  check('have: a stale id (a forgotten device) counts for nothing', haveAll(`${gone} ${d1}`, [d1]) && !haveAll(gone, [d1]) && !haveAll(`${gone} ${d1}`, [d1, d2]));
  check('have: a device linked later is in no row: it still needs it', !haveAll(`${d1} ${d2}`, [d1, d2, d3]));
  check('have: no devices at all: nobody has it', !haveAll('', []) && !haveAll(d1, []));
  // An id is found only as a whole entry, never across two neighbours (SQL's instr on the same string agrees).
  {
    let wrong = 0;
    for (let i = 0; i < 300; i++) {
      const ids = Array.from({ length: 1 + rnd(5) }, dev);
      const have = haveOf(ids);
      const other = dev();
      // A made-up id that straddles two entries: the end of one, the space taken out, the start of the next.
      const cross = ids.length > 1 ? ids[0].slice(11) + ids[1].slice(0, 11) : other;
      for (const id of [other, cross]) {
        if (ids.includes(id)) continue;
        if (haveHas(have, id) || have.includes(id)) wrong++;
      }
      for (const id of ids) if (!haveHas(have, id) || !have.includes(id) || !DEVICE_RE.test(id)) wrong++;
      if (!haveAll(have, ids) || haveAll(have, [...ids, other])) wrong++;
    }
    check('have: an id is one whole entry (no match across two ids; substring search says the same)', wrong === 0, `${wrong} wrong`);
  }

  // The hold: which devices a new message waits for.
  const devs = new Set([d1, d2, d3]);
  const kinds = (m: Map<string, string>) => [...m].map(([d, k]) => `${[d1, d2, d3, gone].indexOf(d) + 1}${k}`).sort().join();
  check('hold: nobody connected: nothing to wait for', holdSet([], devs).size === 0);
  check('hold: a device in front is waited for', kinds(holdSet([{ device: d1 }], devs)) === '1here');
  check('hold: a hidden device too, for the short wait', kinds(holdSet([{ device: d1 }, { device: d2, away: true }], devs)) === '1here,2away');
  check('hold: a hidden device that missed a hold is left out', kinds(holdSet([{ device: d1 }, { device: d2, away: true, lag: true }], devs)) === '1here');
  check('hold: only lagging devices: nothing to wait for', holdSet([{ device: d2, away: true, lag: true }], devs).size === 0);
  check('hold: two sockets of one device: in front wins, in either order',
    kinds(holdSet([{ device: d1, away: true, lag: true }, { device: d1 }], devs)) === '1here' && kinds(holdSet([{ device: d1 }, { device: d1, away: true }], devs)) === '1here');
  check('hold: a hidden socket that lags and one that does not: waited for (away)', kinds(holdSet([{ device: d1, away: true, lag: true }, { device: d1, away: true }], devs)) === '1away');
  check('hold: never the device a sync copy came from', kinds(holdSet([{ device: d1 }, { device: d2 }], devs, d1)) === '2here');
  check('hold: a socket of a forgotten device is not waited for', kinds(holdSet([{ device: gone }, { device: d3, away: true }], devs)) === '3away');
  // A socket in front that missed a hold (a phone frozen without saying `away`).
  check('hold: a socket in front that missed a hold is left out too', holdSet([{ device: d1, lag: true }], devs).size === 0);
  check('hold: a lagging device in front does not stop the wait for the others',
    kinds(holdSet([{ device: d1, lag: true }, { device: d2 }, { device: d3, away: true }], devs)) === '2here,3away');
  check('hold: a lagging socket in front and a hidden one that answers: the short wait, in either order',
    kinds(holdSet([{ device: d1, lag: true }, { device: d1, away: true }], devs)) === '1away' && kinds(holdSet([{ device: d1, away: true }, { device: d1, lag: true }], devs)) === '1away');
  check('hold: a lagging socket in front and one that answers: the full wait, in either order',
    kinds(holdSet([{ device: d1, lag: true }, { device: d1 }], devs)) === '1here' && kinds(holdSet([{ device: d1 }, { device: d1, lag: true }], devs)) === '1here');
  check('hold: every socket lags, in front and hidden: nothing to wait for', holdSet([{ device: d1, lag: true }, { device: d2, away: true, lag: true }], devs).size === 0);

  // A model of one stored message: devices ack in any order, some are forgotten or linked meanwhile.
  // The row goes exactly when every current device has acked, and no device that still needs it loses it.
  {
    let bad = 0;
    for (let round = 0; round < 300; round++) {
      const current = new Set(Array.from({ length: 1 + rnd(4) }, dev));
      const acked = new Set<string>();
      let have = '';
      let stored = true;
      for (let step = 0; step < 12 && stored; step++) {
        const list = [...current];
        const k = rnd(6);
        if (k === 0 && list.length > 1) current.delete(list[rnd(list.length)]); // forgotten
        else if (k === 1) current.add(dev()); // linked later
        else {
          const d = list[rnd(list.length)];
          acked.add(d);
          have = haveAdd(have, d);
        }
        // After an ack (or a forgotten device's sweep) the row goes when every current device has it.
        const complete = [...current].every((d) => acked.has(d));
        if (haveAll(have, current) !== complete) bad++;
        if (complete) stored = false;
        for (const d of current) if (haveHas(have, d) !== acked.has(d)) bad++;
      }
    }
    check('have: the row goes exactly when every current device acked (acks, forgotten and newly linked devices)', bad === 0, `${bad} wrong`);
  }
}

// ---------- a wrong device clock, and a server that keeps refusing ----------
{
  const { clockOffset } = await import('../web/src/lib/clock.ts');
  const HOUR = 3600_000;
  const realNow = Date.now;
  const realFetch = g.fetch;
  /** Moves the device clock forward (the stand-in for waiting). */
  let ahead = 0;
  Date.now = () => realNow() + ahead;
  /** The server's clock: an hour behind this device's. null: the server can't be reached. */
  let serverBehind: number | null = HOUR;
  let asked = 0;
  g.fetch = async (url: string) => {
    if (!String(url).startsWith('/version.json')) throw new Error('unexpected request');
    asked++;
    if (serverBehind === null) throw new Error('offline');
    return new Response('{}', { status: 200, headers: { Date: new Date(Date.now() - serverBehind).toUTCString() } });
  };
  const turns = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const tsOf = (ws: FakeWS) => Number(new URL(ws.url).searchParams.get('ts'));
  /** The server turns the connect away: the browser only says "closed", never why. */
  const refuseWs = async (ws: FakeWS) => {
    ws.readyState = 3;
    ws.onclose?.({ code: 1006 });
    await turns();
  };
  /** The reconnect timer fires now (instead of waiting out the backoff). */
  const fire = (ib: unknown) => {
    const x = ib as { timer: ReturnType<typeof setTimeout> | null; connect(): void };
    if (x.timer) clearTimeout(x.timer);
    x.timer = null;
    x.connect();
  };
  const stops: boolean[] = [];
  const blocked: boolean[] = [];
  const ib = new Inbox(me, {
    onStatus: () => {},
    onBatch: async (items) => items.map(() => 'done' as const),
    contactsFrame: async () => null,
    deviceId: () => 'e'.repeat(22),
    onHello: () => {},
    onRefused: (s) => stops.push(s),
    onUnreachable: (on) => blocked.push(on),
  }, ring);
  ib.start();
  const first = FakeWS.last!;
  check('clock: the first connect is signed with the device clock (nothing known yet)', Math.abs(tsOf(first) - Date.now()) < 2000);
  await refuseWs(first);
  const second = FakeWS.last!;
  check('clock: turned away -> the server is asked for the time (a plain file)', asked === 1);
  check('clock: the clock was an hour off -> connected again at once', second !== first && Math.abs(clockOffset() + HOUR) < 2000, String(clockOffset()));
  check('clock: ...signed with the server time', Math.abs(tsOf(second) - (Date.now() - HOUR)) < 2000);
  check('clock: that refusal does not count', !ib.refused && stops.length === 0);
  second.open();
  second.onmessage?.({ data: JSON.stringify({ t: 'hello', now: Date.now() - HOUR }) });
  await turns();
  check('clock: connected', second.readyState === 1 && !ib.refused);

  // The connection ends, and from now on the server turns this device away whatever the time.
  second.readyState = 3;
  second.onclose?.({ code: 1006 });
  await turns();
  check('refused: a connection that was open and closed is not a refusal', !ib.refused && FakeWS.last === second);
  let ws = second;
  for (let i = 1; i <= 5; i++) {
    fire(ib);
    ws = FakeWS.last!;
    await refuseWs(ws);
    if (i < 5) check(`refused: ${i} in a row: still trying`, !ib.refused && stops.length === 0);
  }
  check('refused: five in a row: gave up', ib.refused && stops.join() === 'true');
  check('refused: no connect was signed again (the clock was right each time)', FakeWS.last === ws);
  const long = (ib as unknown as { timer: { _idleTimeout?: number } | null }).timer;
  check('refused: the next try by itself is 15 minutes away', !!long && long._idleTimeout! > 14.9 * 60_000 && long._idleTimeout! <= 15 * 60_000, String(long?._idleTimeout));
  ib.poke();
  ib.poke();
  await turns();
  check('refused: the app comes to the front a moment later: no connect', FakeWS.last === ws);
  ahead += 61_000;
  ib.poke();
  const third = FakeWS.last!;
  ib.poke();
  check('refused: a minute later: one connect, not two', third !== ws && FakeWS.last === third);
  await refuseWs(third);
  check('refused: turned away again: waits again, says nothing new', ib.refused && stops.join() === 'true' && FakeWS.last === third);
  ahead += 61_000;
  ib.poke();
  const fourth = FakeWS.last!;
  fourth.open();
  fourth.onmessage?.({ data: JSON.stringify({ t: 'hello', now: Date.now() - HOUR }) });
  await turns();
  check('refused: accepted again: all normal', fourth !== third && !ib.refused && stops.join() === 'true,false');

  // Forced reconnects are paced: "visible" and "online" many times in a row cost one connect.
  ahead += 61_000;
  serverBehind = null; // the network is gone: connects fail, nothing is counted as a refusal
  fourth.readyState = 3;
  fourth.onclose?.({ code: 1006 });
  await turns();
  ib.poke();
  const fifth = FakeWS.last!;
  check('pace: back in front: connects at once', fifth !== fourth);
  await refuseWs(fifth);
  clearTimeout((ib as unknown as { timer: ReturnType<typeof setTimeout> }).timer); // the backoff's own try is not what is tested here
  (ib as unknown as { timer: null }).timer = null;
  for (let i = 0; i < 20; i++) ib.poke();
  await turns();
  check('pace: twenty more "visible" within 30 s: no further connect', FakeWS.last === fifth && !ib.refused);
  ahead += 31_000;
  ib.poke();
  check('pace: after 30 s the next one connects', FakeWS.last !== fifth);
  check('pace: failures without a network are never refusals', !ib.refused);

  // Online, but nothing gets to the server (a network that blocks it): said after five minutes, not for a short drop.
  for (let i = 0; i < 6; i++) {
    await refuseWs(FakeWS.last!);
    fire(ib);
  }
  check('unreachable: many failed connects within a minute are a short drop: nothing said', blocked.length === 0);
  ahead += 5 * 60_000;
  await refuseWs(FakeWS.last!);
  check('unreachable: still failing five minutes on: said once', blocked.join() === 'true');
  fire(ib);
  await refuseWs(FakeWS.last!);
  check('unreachable: ...and not again', blocked.join() === 'true' && !ib.refused);
  serverBehind = HOUR;
  fire(ib);
  FakeWS.last!.open();
  check('unreachable: a connect that opens ends it', blocked.join() === 'true,false');
  ib.stop();
  Date.now = realNow;
  g.fetch = realFetch;
}

// ---------- The connect: a signed URL, then the inbox's challenge, then its hello ----------
{
  const turns = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const dev = 'h'.repeat(22);
  const sigOk = (sig: string, bytes: Uint8Array) => ed25519.verify(fromB64url(sig)!, bytes, fromB64url(pub)!, { zip215: false });
  const statuses: string[] = [];
  const stranger = 'S'.repeat(43);
  const hs = new Inbox(me, {
    onStatus: (s) => statuses.push(s),
    onBatch: async (items) => items.map(() => 'done' as const),
    contactsFrame: async () => ({ t: 'contacts', accepted: [peer], blocked: [] }),
    deviceId: () => dev,
    onHello: () => {},
  }, ring);
  const inner = hs as unknown as { attempt: number; timer: ReturnType<typeof setTimeout> | null; connectTimer: unknown; connect(): void };
  hs.start();
  const ws = FakeWS.last!;
  const q = new URL(ws.url).searchParams;
  check('connect: the URL carries time, signature and device, no nonce', q.get('n') === null && q.get('d') === dev && [...q.keys()].sort().join() === 'd,s,ts');
  check('connect: the URL signature covers the inbox, the origin, the time and the device', sigOk(q.get('s')!, authSigningBytes(pub, 'http://test', Number(q.get('ts')), dev)));

  // Open, nothing said yet by the inbox: the app sends nothing (any frame would close the socket).
  ws.open('open');
  hs.setAway(true);
  hs.sendFrame({ t: 'contact', pub: stranger, state: 'blocked' });
  const early = await hs.sendMany(pub, [item('q'.repeat(22))]);
  await turns();
  check('before the challenge: nothing is sent on the socket', ws.order.length === 0, ws.order.join());
  check('before the hello: not "online"', !statuses.includes('online') && statuses.at(-1) === 'connecting', statuses.join());
  check('before the hello: a sync copy goes over HTTP, not into the socket', early[0] === null && posts.at(-1)?.url === `/inbox/${pub}/send`);
  check('before the hello: the connect is still timed (a socket that opens and never says hello is replaced)', inner.connectTimer !== null);

  // A hello without a challenge before it (not what an inbox does): the socket is not taken as ready.
  ws.onmessage?.({ data: '{"t":"hello"}' });
  await turns();
  check('a hello before any challenge was answered: still nothing sent', ws.order.length === 0 && !statuses.includes('online'));

  // The challenge: answered at once, with its own signing context, and nothing else goes out yet.
  ws.onmessage?.({ data: JSON.stringify({ t: 'challenge', c: FakeWS.challenge }) });
  await turns();
  check('challenge: answered with one auth frame, the first frame of the socket', ws.order.join() === 'auth' && ws.auth.length === 1, ws.order.join());
  check('challenge: the answer signs inbox, origin, device and the challenge', sigOk(ws.auth[0], challengeSigningBytes(pub, 'http://test', dev, FakeWS.challenge)));
  check('challenge: not the URL signature, and no answer for another device or challenge', ws.auth[0] !== q.get('s') && !sigOk(ws.auth[0], challengeSigningBytes(pub, 'http://test', 'x'.repeat(22), FakeWS.challenge)) && !sigOk(ws.auth[0], challengeSigningBytes(pub, 'http://test', dev, 'D'.repeat(43))) && !sigOk(ws.auth[0], challengeSigningBytes(pub, 'http://other', dev, FakeWS.challenge)));
  ws.onmessage?.({ data: JSON.stringify({ t: 'challenge', c: 'D'.repeat(43) }) });
  ws.onmessage?.({ data: JSON.stringify({ t: 'challenge', c: 'not a challenge' }) });
  await turns();
  check('challenge: answered once per socket', ws.auth.length === 1 && ws.order.join() === 'auth');
  check('challenge: answered is not yet connected', !statuses.includes('online'));

  // The hello: now what waited goes out, in the app's order.
  ws.onmessage?.({ data: '{"t":"hello"}' });
  check('hello: "away" goes out first, in the same turn', ws.order.join() === 'auth,away' && statuses.at(-1) === 'online', ws.order.join());
  await turns();
  check('hello: then the contact list and the change made while waiting', ws.order.join() === 'auth,away,contacts,contact' && (ws.sent.at(-1) as unknown as { pub: string }).pub === stranger, ws.order.join());
  check('hello: the connect is no longer timed', inner.connectTimer === null);
  const after = await hs.sendMany(pub, [item('r'.repeat(22))]);
  check('after the hello: a sync copy goes over the socket', after[0] === null && ws.order.at(-1) === 'self');
  ws.onmessage?.({ data: '{"t":"hello"}' }); // the inbox says hello again (a device was forgotten)
  await turns();
  check('a second hello does not send the lists again', ws.order.filter((t) => t === 'contacts').length === 1);

  // The inbox does not take the answer (4005), again and again: the app backs off, it does not loop.
  ws.readyState = 3;
  ws.onclose?.({ code: 1006 });
  await turns();
  const waits: number[] = [];
  let cur = ws;
  for (let i = 0; i < 5; i++) {
    const t = inner.timer as unknown as { _idleTimeout?: number } | null;
    waits.push(t?._idleTimeout ?? -1);
    if (inner.timer) clearTimeout(inner.timer);
    inner.timer = null;
    inner.connect();
    const next = FakeWS.last!;
    check(`refused answer ${i + 1}: one new connect per wait`, next !== cur);
    cur = next;
    cur.open('challenge');
    await turns();
    cur.readyState = 3;
    cur.onclose?.({ code: 4005 });
    await turns();
    check(`refused answer ${i + 1}: answered once, nothing else sent, no connect at once`, cur.order.join() === 'auth' && FakeWS.last === cur && statuses.at(-1) === 'offline');
  }
  check('refused answers: every close is followed by a wait, never an immediate connect', waits.every((w) => w >= 500), waits.join());
  check('refused answers: the wait grows (1 s, 2 s, 4 s ... each halved at most)', inner.attempt >= 5 && waits[4] >= 8000 && waits[4] > waits[1], `${inner.attempt} ${waits.join()}`);
  hs.stop();
}

// ---------- held envelopes: what the inbox answers to a put ----------
{
  const { SendError, LATER_LEAVING } = await import('../web/src/lib/inbox.ts');
  const turns = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const ix = new Inbox(me, {
    onStatus: () => {},
    onBatch: async (items) => items.map((): Taken => 'done'),
    contactsFrame: async () => null,
    deviceId: () => 'd'.repeat(22),
    onHello: () => {},
  }, ring);
  ix.start();
  const ws = FakeWS.last!;
  ws.open();
  await turns();
  /** Puts a reminder and lets the fake inbox answer with `s`. Returns what the app gets: null (held), or the error. */
  const put = async (id: string, s: number) => {
    const at = Date.now() + 3600_000;
    const asked = ix.holdForMe(id, at, { t: 'sync', op: 'reminder', peer: pub, id: 'o'.repeat(22), q: { id: 'o'.repeat(22), author: pub, kind: 'text', snippet: 'x' } }).then(() => null, (e: unknown) => e);
    await turns();
    const frame = ws.sent.filter((f) => f.t === 'later').at(-1) as unknown as { op: string; at: number; env: Envelope } | undefined;
    if (frame?.env.id === id) ws.onmessage?.({ data: JSON.stringify({ t: 'later', op: 'put', id, to: pub, s }) });
    return { err: await asked, frame };
  };
  const held = await put('1'.repeat(22), 202);
  check('later put: 202 is "held"', held.err === null && held.frame?.op === 'put' && held.frame.env.to === pub);
  const busy = await put('2'.repeat(22), 409);
  const e409 = busy.err as InstanceType<typeof SendError> | null;
  check('later put: 409 (it is being delivered right now) is an error that says so, and is not tried again by itself', e409 instanceof SendError && e409.status === 409 && e409.retryable === false && e409.message.includes('right now'));
  check('later put: the line for a scheduled message says it went as it was', LATER_LEAVING.includes('as it was') && LATER_LEAVING.includes('not kept'));
  const full = (await put('3'.repeat(22), 507)).err as InstanceType<typeof SendError> | null;
  check('later put: the other answers are as before (507: the limit)', full instanceof SendError && full.status === 507);
  ix.stop();
}

if (failures) {
  console.log(`${failures} inbox check(s) failed.`);
  process.exit(1);
}
console.log('All inbox checks passed.');
