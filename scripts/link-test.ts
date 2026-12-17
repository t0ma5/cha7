// Unit test for the device link (web/src/lib/link.ts): history trim, and the
// download on the new device (resume, kept copy, error kinds) against a small
// stand-in for the registry's link drop. Run: node scripts/link-test.ts

import {
  LinkError,
  createLink,
  fetchLink,
  forgetLink,
  forgetStaleLink,
  gunzip,
  gzip,
  newestThatFit,
  packBundle,
  unpackBundle,
  type LinkStore,
} from '../web/src/lib/link.ts';
import { ed25519 } from '@noble/curves/ed25519.js';
import { LINK_TTL_MS, MAX_LINK_PARTS, PROTOCOL_VERSION, deviceLabel, epochOf, linkReadGraceMs, randomBytes, toB64url, type DeviceNames } from '../shared/src/index.ts';
import type { Identity } from '../web/src/lib/identity.ts';
import type { Message } from '../web/src/lib/db.ts';
import type { HeldPack } from '../web/src/lib/held.ts';
import { newChain, open as openEnvelope, rotatingKeys, rotatingPub, seal, signRkey, verifyRkey, type Chain } from '../web/src/lib/e2e.ts';

/** A message sealed (hybrid) to the keys the account has published for today: does the chain `linked` open it? */
function opensNew(seed: Uint8Array, original: Chain, linked: Chain): boolean {
  const me = toB64url(ed25519.getPublicKey(seed));
  const now = Date.now();
  const rec = signRkey(seed, me, original, epochOf(now))!;
  const from = ed25519.utils.randomSecretKey();
  const head = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: toB64url(ed25519.getPublicKey(from)), to: me, ts: now, k: rec.e, re: rec.e, rk: rec.x };
  const env = { ...seal(from, head, rec, { t: 'text', text: 'new', name: 'S' }), sig: 's'.repeat(86) };
  return verifyRkey(me, rec) && env.kc.length === 1451 && openEnvelope(seed, me, env, (k) => rotatingKeys(linked, k))?.t === 'text';
}

let failures = 0;
const check = (name: string, ok: boolean, info = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`);
};

const msgs = Array.from({ length: 100 }, (_, i) => ({ ts: 1000 + i, text: 'x'.repeat(90) }));
const size = (m: (typeof msgs)[number]) => new TextEncoder().encode(JSON.stringify(m)).length + 1;
const shuffled = [...msgs].sort(() => Math.random() - 0.5);

const all = newestThatFit(shuffled, 1e9, (m) => m.ts);
check('everything fits: all kept, oldest first', all.length === 100 && all[0].ts === 1000 && all[99].ts === 1099);

const ten = newestThatFit(shuffled, size(msgs[0]) * 10, (m) => m.ts);
check('tight budget keeps the newest that fit', ten.length === 10 && ten[0].ts === 1090 && ten[9].ts === 1099, ten.map((m) => m.ts).join());

check('nothing fits: empty', newestThatFit(msgs, 5, (m) => m.ts).length === 0);

const wide = [{ ts: 1, text: 'ä'.repeat(50) }];
check('budget counts UTF-8 bytes, not characters', newestThatFit(wide, 70, (m) => m.ts).length === 0);

const text = new TextEncoder().encode('hello chat '.repeat(5000));
const z = await gzip(text);
check('gzip shrinks chat text and round-trips', z.length < text.length / 4 && new TextDecoder().decode(await gunzip(z)) === new TextDecoder().decode(text), `${text.length} -> ${z.length}`);
check('gunzip refuses to unpack past its cap', await gunzip(z, 1000).then(() => false, () => true));

// Random text barely compresses: 3,000 messages of ~200 bytes can't fit in 100 kB.
const many = Array.from({ length: 3000 }, (_, i) => ({ ts: i, text: toB64url(randomBytes(150)) }));
const packed = await packBundle({ v: 1, contacts: [] }, many, 100_000);
check('pack keeps the newest that fit under the budget', packed.packed.length <= 100_000 && packed.kept > 100 && packed.kept < 3000, `${packed.kept} kept, ${packed.packed.length} B`);
const back = JSON.parse(new TextDecoder().decode(await gunzip(packed.packed))) as { messages: { ts: number }[] };
check('packed bundle holds the newest messages', back.messages.at(-1)?.ts === 2999 && back.messages.length === packed.kept);
const small = await packBundle({ v: 1, contacts: [] }, many.slice(0, 50), 100_000);
check('a small history goes along whole', small.kept === 50);

// A history that never packs small enough (here: a packer that only fits an
// empty history) must not block the link: it goes without messages.
const stubborn = async (b: Uint8Array) =>
  new Uint8Array((JSON.parse(new TextDecoder().decode(b)) as { messages: unknown[] }).messages.length ? 200_000 : 500);
const none = await packBundle({ v: 1, contacts: [] }, many, 100_000, stubborn).catch((e: Error) => e);
check('history that never fits: link goes without messages', !(none instanceof Error) && none.kept === 0, none instanceof Error ? none.message : '');
const fat = await packBundle({ v: 1, contacts: Array.from({ length: 4 }, () => toB64url(randomBytes(50_000))) }, many, 100_000).catch((e: Error) => e);
check('contacts alone too big: says so', fat instanceof Error && /contact list/.test(fat.message));

// No CompressionStream (iOS before 16.4): the bundle goes as plain JSON, trimmed the same way.
const asIs = async (b: Uint8Array) => b;
const plain = await packBundle({ v: 1, contacts: [] }, many, 100_000, asIs);
check('without gzip: plain JSON under the budget, newest kept', plain.packed[0] === 0x7b && plain.packed.length <= 100_000 && plain.kept > 100 && plain.kept < packed.kept, `${plain.kept} kept`);
const readPlain = (await unpackBundle(plain.packed)) as { messages: { ts: number }[] };
check('unpack reads a plain bundle', readPlain.messages.length === plain.kept && readPlain.messages.at(-1)?.ts === 2999);
const readZip = (await unpackBundle(packed.packed)) as { messages: { ts: number }[] };
check('unpack reads a gzipped bundle', packed.packed[0] === 0x1f && packed.packed[1] === 0x8b && readZip.messages.length === packed.kept);
const damaged = (b: Uint8Array) => unpackBundle(b).then(() => '', (e: Error) => e.message);
check('unpack: broken JSON is damaged', (await damaged(new TextEncoder().encode('{"v":1,'))) === 'This link is damaged.');
check('unpack: broken gzip is damaged', (await damaged(packed.packed.subarray(0, 500))) === 'This link is damaged.');
const realCS = globalThis.CompressionStream;
// @ts-expect-error simulate a browser without CompressionStream
delete globalThis.CompressionStream;
const old = await packBundle({ v: 1, contacts: [] }, many.slice(0, 50), 100_000).catch((e: Error) => e);
globalThis.CompressionStream = realCS;
check('no CompressionStream: packs plain instead of throwing', !(old instanceof Error) && old.kept === 50 && old.packed[0] === 0x7b);

// ---------- Grace after part 0 was read ----------
check('grace: 2 min + 1 min per part', linkReadGraceMs(1) === 3 * 60_000 && linkReadGraceMs(4) === 6 * 60_000 && linkReadGraceMs(8) === 10 * 60_000);
check('grace: never more than the drop lives', linkReadGraceMs(MAX_LINK_PARTS) <= LINK_TTL_MS && linkReadGraceMs(999) === linkReadGraceMs(MAX_LINK_PARTS));
check('grace: nonsense counts as one part', linkReadGraceMs(0) === 3 * 60_000 && linkReadGraceMs(NaN) === 3 * 60_000 && linkReadGraceMs(-5) === 3 * 60_000);

// ---------- Download on the new device ----------
// A stand-in for the registry: part 0 is handed out once (a second ask deletes
// the drop), other parts as often as asked while the drop lives.
{
  const drops = new Map<string, { parts: Map<number, Uint8Array>; total: number; reads: number }>();
  let calls: string[] = [];
  /** Requests that fail as "no network": 'get2' = the next ask for part 2. */
  const offline = new Set<string>();
  /** Requests answered with this status once. */
  const status = new Map<string, number>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input), 'https://cha7.test');
    const id = u.searchParams.get('id') ?? '';
    const part = Number(u.searchParams.get('part'));
    if (u.pathname === '/api/linkput') {
      const d = drops.get(id) ?? { parts: new Map<number, Uint8Array>(), total: 0, reads: 0 };
      d.parts.set(part, new Uint8Array(init?.body as Uint8Array));
      d.total = Number(u.searchParams.get('n'));
      drops.set(id, d);
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/api/linkdone') {
      calls.push('done');
      drops.delete(id);
      return new Response(null, { status: 204 });
    }
    const name = `get${part}`;
    calls.push(name);
    if (offline.delete(name)) throw new TypeError('fetch failed');
    const st = status.get(name);
    if (st) {
      status.delete(name);
      return new Response('', { status: st });
    }
    const d = drops.get(id);
    if (d && part === 0 && d.reads++ >= 1) drops.delete(id);
    const body = drops.get(id)?.parts.get(part);
    if (!body) return new Response('', { status: 404 });
    return new Response(body as Uint8Array<ArrayBuffer>, { status: 200, headers: { 'Cha7-Total': String(d!.total) } });
  }) as typeof fetch;
  (globalThis as { location?: unknown }).location = { origin: 'https://cha7.test' };

  const memStore = () => {
    const m = new Map<string, unknown>();
    const store: LinkStore = {
      get: async <T>(k: string) => m.get(k) as T | undefined,
      set: async (k, v) => void m.set(k, v),
      del: async (k) => void m.delete(k),
    };
    return { m, store };
  };
  const me = { pub: 'P'.repeat(43), sign: () => 's'.repeat(86), xSecret: new Uint8Array(32), seed: randomBytes(32), v: 1, name: 'Tester', cert: 'c'.repeat(43), admin: false, created: 1, backedUpAt: null } as unknown as Identity;
  const peer = 'A'.repeat(43);
  // Random text barely compresses: about 2.5 MB, so the bundle needs 3 parts.
  const history: Message[] = Array.from({ length: 3400 }, (_, i) => ({ peer, id: toB64url(randomBytes(16)), out: i % 2 === 0, text: toB64url(randomBytes(750)), ts: 1000 + i, status: 'seen' }));
  const chain = newChain(Date.now());
  // The names of my devices, as the old device keeps them (one entry is junk: it must not arrive).
  const devA = 'd'.repeat(22);
  const devB = 'e'.repeat(22);
  const devNames = { [devA]: { auto: 'Chrome on Windows', autoAt: 100, name: 'Work\u0000 laptop', at: 200 }, [devB]: { auto: 'Safari on iPhone', autoAt: 300 }, junk: { name: 'x', at: 1 } } as unknown as DeviceNames;
  // A reminder and a scheduled message that still wait (lib/held.ts), and junk that must not arrive.
  const heldPack = {
    rem: [{ peer, id: 'n'.repeat(22), rid: 'r'.repeat(22), at: Date.now() + 86_400_000, set: 5, q: { id: 'n'.repeat(22), author: peer, kind: 'text', snippet: 'call the bank' } }, { peer: 'x' }],
    later: [{ peer, id: 'l'.repeat(22), at: Date.now() + 3_600_000, set: 6, msg: { text: 'happy birthday' } }],
  } as unknown as HeldPack;
  const open = async () => {
    const made = await createLink(me, chain, [{ pub: peer, name: 'Bea', alias: 'Bea from work', status: 'accepted', added: 1, lastTs: 0, lastText: '', unread: 0 }], history, devNames, heldPack);
    const [id, key] = made.link.split('#link=')[1].split('.');
    return { id, key, code: made.code, left: made.left };
  };
  const fails = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as LinkError);
  const wrong = (code: string) => (code[0] === '2' ? '3' : '2') + code.slice(1);

  // A download that breaks off goes on where it stopped; a wrong code needs no server.
  {
    const l = await open();
    const parts = drops.get(l.id)?.total ?? 0;
    check('test bundle spans several parts', parts >= 3 && l.left === 0, `${parts} parts`);
    const { m, store } = memStore();
    calls = [];
    offline.add('get2');
    const e1 = await fails(fetchLink(l.id, l.key, l.code, store));
    check('network drop mid-download: says "no connection", link still good', e1 instanceof LinkError && e1.retry && /^No connection\./.test(e1.message) && /goes on where it stopped/.test(e1.message), e1?.message);
    check('the parts already fetched are kept on the device', (m.get('linkdl') as { got: number })?.got === 2 && m.get('linkdl:0') instanceof Uint8Array && m.get('linkdl:1') instanceof Uint8Array && !m.has('linkdl:2'));
    calls = [];
    const e2 = await fails(fetchLink(l.id, l.key, wrong(l.code), store));
    check('retry goes on from the part it stopped at (part 0 is not asked for again)', calls.length === parts - 2 && calls[0] === 'get2' && !calls.includes('get0') && !calls.includes('get1'), calls.join());
    check('wrong code: says so, the download stays', e2 instanceof LinkError && e2.retry && /^Wrong code/.test(e2.message) && (m.get('linkdl') as { got: number })?.got === parts);
    calls = [];
    const r = await fetchLink(l.id, l.key, l.code, store);
    check('right code after a wrong one: no request but "done"', calls.join() === 'done', calls.join());
    check('the bundle arrives whole', r.messages.length === history.length && r.messages.at(-1)?.text === history.at(-1)?.text && r.contacts.length === 1 && Buffer.from(r.identity.seed).equals(Buffer.from(me.seed)));
    check('a contact\'s name on this device comes along', r.contacts[0]?.alias === 'Bea from work');
    check('the names of my devices come along: the typed one and each device\'s own, cleaned', r.devices[devA]?.name === 'Work laptop' && r.devices[devA].at === 200 && r.devices[devA].auto === 'Chrome on Windows' && r.devices[devB]?.auto === 'Safari on iPhone' && Object.keys(r.devices).length === 2);
    check('...so the new device shows them at once', deviceLabel(devA, r.devices) === 'Work laptop' && deviceLabel(devB, r.devices) === 'Safari on iPhone');
    check('my reminders and scheduled messages come along, checked', r.held?.rem?.length === 1 && r.held.rem[0].rid === 'r'.repeat(22) && r.held.rem[0].q?.snippet === 'call the bank' && r.held.later?.[0].msg?.text === 'happy birthday');
    check('the chain of rotating keys comes along (same keys on the new device)', r.chain.e === chain.e && rotatingPub(r.chain, chain.e + 3) === rotatingPub(chain, chain.e + 3));
    check('the new device has the same ML-KEM keys and opens new (hybrid) messages', rotatingKeys(r.chain, chain.e + 3)!.pub.m === rotatingKeys(chain, chain.e + 3)!.pub.m && opensNew(r.identity.seed, chain, r.chain) && !opensNew(r.identity.seed, chain, newChain(Date.now())));
    check('success clears the kept download', m.size === 0, [...m.keys()].join());
    const e3 = await fails(fetchLink(l.id, l.key, l.code, store));
    check('a used link says so (not "no connection")', e3 instanceof LinkError && !e3.retry && /already used or has expired/.test(e3.message));
  }

  // A reload or a tab the phone threw away: a fresh page with the same link carries on (the store is all that is left).
  {
    const l = await open();
    const { m, store } = memStore();
    offline.add('get1');
    await fails(fetchLink(l.id, l.key, l.code, store));
    calls = [];
    const r = await fails(fetchLink(l.id, l.key, l.code, store).then(() => { throw new LinkError('ok'); }));
    check('same link again after an interruption: carries on and links', r?.message === 'ok' && !calls.includes('get0') && calls.at(-1) === 'done' && m.size === 0, calls.join());
  }

  // The request for part 0 never reached the server: the link is not burnt.
  {
    const l = await open();
    const { m, store } = memStore();
    offline.add('get0');
    const e = await fails(fetchLink(l.id, l.key, l.code, store));
    check('no connection before anything was read: try again', e instanceof LinkError && e.retry && /^No connection\./.test(e.message) && m.size === 0, e?.message);
    const ok = await fetchLink(l.id, l.key, l.code, store).then(() => true, () => false);
    check('and the same link then works', ok);
  }

  // A server hiccup (503 daily limit, 429) keeps the parts and the link.
  {
    const l = await open();
    const { m, store } = memStore();
    status.set('get1', 503);
    const e = await fails(fetchLink(l.id, l.key, l.code, store));
    check('server error mid-download: try again, parts kept', e instanceof LinkError && e.retry && /Download failed \(503\)/.test(e.message) && (m.get('linkdl') as { got: number })?.got === 1, e?.message);
    check('and it goes on afterwards', await fetchLink(l.id, l.key, l.code, store).then(() => true, () => false));
  }

  // The drop expired on the server before the rest was fetched: a real 404.
  {
    const l = await open();
    const { m, store } = memStore();
    offline.add('get1');
    await fails(fetchLink(l.id, l.key, l.code, store));
    drops.delete(l.id);
    const e = await fails(fetchLink(l.id, l.key, l.code, store));
    check('expired mid-download: says so, nothing kept', e instanceof LinkError && !e.retry && /expired before the download finished/.test(e.message) && m.size === 0, e?.message);
  }

  // Another link, "Use a different link", and the one-hour limit.
  {
    const a = await open();
    const { m, store } = memStore();
    offline.add('get1');
    await fails(fetchLink(a.id, a.key, a.code, store));
    const b = await open();
    calls = [];
    const ok = await fetchLink(b.id, b.key, b.code, store).then(() => true, () => false);
    check('a different link starts from part 0 and drops the old copy', ok && calls[0] === 'get0' && m.size === 0, calls.join());

    const c = await open();
    offline.add('get2');
    await fails(fetchLink(c.id, c.key, c.code, store));
    await forgetStaleLink(store);
    check('a fresh kept download is not stale', m.has('linkdl') && m.has('linkdl:0'));
    m.set('linkdl', { ...(m.get('linkdl') as object), at: Date.now() - 61 * 60_000 });
    await forgetStaleLink(store);
    check('after an hour the kept download is deleted', m.size === 0);

    const d = await open();
    offline.add('get2');
    await fails(fetchLink(d.id, d.key, d.code, store));
    await forgetLink(store);
    check('"Use a different link" deletes every kept part', m.size === 0);
    await forgetLink(store);
    check('forgetting when nothing is kept is fine', m.size === 0);
  }

  // Bad input never costs the link its one download.
  {
    const e = await fails(fetchLink(toB64url(randomBytes(16)), 'not base64!', 'ABCD-EFGH', memStore().store));
    check('a broken key is refused before any request', e instanceof LinkError && /8-character code/.test(e.message));
    const e2 = await fails(fetchLink(toB64url(randomBytes(16)), toB64url(randomBytes(32)), 'ABC', memStore().store));
    check('a short code is refused before any request', e2 instanceof LinkError && e2.retry);
  }

  globalThis.fetch = realFetch;
}

console.log(failures === 0 ? '\nAll link checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
