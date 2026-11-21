// Unit test for the rotating keys (forward secrecy): the chain and message
// keys (web/src/lib/e2e.ts), the rules about epochs (shared/src/rkey.ts) and
// what a device does with them (web/src/lib/keys.ts). Run: npm run test:fs

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  HANDOFF_EPOCH,
  PROTOCOL_VERSION,
  RETENTION_MS,
  RKEY_AHEAD,
  RKEY_GRACE_MS,
  RKEY_MARGIN_MS,
  RKEY_TOPUP,
  ROTATE_MS,
  currentRkey,
  decodePayload,
  envKeyOk,
  epochOf,
  oldestNeeded,
  parseClientFrame,
  parseEnvelope,
  parseRkey,
  randomBytes,
  rkeyExpiry,
  rkeyUsable,
  toB64url,
  type Envelope,
  type Rkey,
  type RkeyState,
} from '../shared/src/index.ts';
import { chainAt, newChain, oneTimeKey, open, rotatingPub, rotatingSecret, seal, signRkey, verifyRkey, type Chain } from '../web/src/lib/e2e.ts';
import { KeyRing, loadChain, packChain, saveChain, unpackChain, type KeyStore, type Next } from '../web/src/lib/keys.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const DAY = ROTATE_MS;
const NOW = Date.now();
const E = epochOf(NOW);
const b64 = (u: Uint8Array) => toB64url(u);
const account = () => {
  const seed = ed25519.utils.randomSecretKey();
  return { seed, pub: toB64url(ed25519.getPublicKey(seed)) };
};
const memStore = (): KeyStore & { m: Map<string, unknown> } => {
  const m = new Map<string, unknown>();
  return { m, get: async <T>(k: string) => m.get(k) as T | undefined, set: async (k, v) => void m.set(k, v), del: async (k) => void m.delete(k) };
};

// ---------- epochs ----------
check('a key is the current one for a day', epochOf(E * DAY) === E && epochOf((E + 1) * DAY - 1) === E && epochOf((E + 1) * DAY) === E + 1);
check('a key may be used for 7 days after its day, not longer', rkeyUsable(E, (E + 1) * DAY + RKEY_GRACE_MS - 1) && !rkeyUsable(E, rkeyExpiry(E)));
check('a key more than one epoch ahead is not used (a wrong clock, or a made-up epoch)', rkeyUsable(E + 1, NOW) && !rkeyUsable(E + 2, NOW));
check('epoch 0 and nonsense are never usable', !rkeyUsable(HANDOFF_EPOCH, NOW) && !rkeyUsable(-1, NOW) && !rkeyUsable(1.5, NOW));
{
  const keep = RETENTION_MS;
  const oldest = oldestNeeded(NOW, keep);
  const gone = rkeyExpiry(oldest - 1) + keep + RKEY_MARGIN_MS;
  check('the oldest key kept is the first one a message can still arrive for', gone <= NOW && rkeyExpiry(oldest) + keep + RKEY_MARGIN_MS > NOW);
  check('30 days of retention: keys are kept 40 days at most', E - oldest === 40 || E - oldest === 39, String(E - oldest));
  check('7 days of retention: 17 days', [16, 17].includes(E - oldestNeeded(NOW, 7 * DAY)), String(E - oldestNeeded(NOW, 7 * DAY)));
}
check('the server takes an envelope for a usable key, and for one epoch ahead', envKeyOk({ from: 'a', to: 'b', k: E }, NOW) && envKeyOk({ from: 'a', to: 'b', k: E + 1 }, NOW));
check('the server refuses one sealed to an expired key, or to a key from the future', !envKeyOk({ from: 'a', to: 'b', k: E - 9 }, NOW) && !envKeyOk({ from: 'a', to: 'b', k: E + 2 }, NOW));
check('a key handoff (epoch 0) only from me to me', envKeyOk({ from: 'a', to: 'a', k: 0 }, NOW) && !envKeyOk({ from: 'a', to: 'b', k: 0 }, NOW));

// ---------- the chain ----------
const a = account();
const b = account();
const chainB = newChain(NOW);
{
  const copy: Chain = { e: chainB.e, ck: chainB.ck.slice() };
  check('two devices with the same chain have the same keys, today and in a month', rotatingPub(chainB, E) === rotatingPub(copy, E) && rotatingPub(chainB, E + 30) === rotatingPub(copy, E + 30));
  check('every epoch has its own key', new Set([0, 1, 2, 3, 30].map((d) => rotatingPub(chainB, E + d))).size === 5);
  check('a chain says nothing about another one', rotatingPub(newChain(NOW), E) !== rotatingPub(chainB, E));
  const later = chainAt(chainB, E + 5)!;
  check('a chain moved on still gives the later keys', rotatingPub(later, E + 5) === rotatingPub(chainB, E + 5) && rotatingPub(later, E + 9) === rotatingPub(chainB, E + 9));
  check('and none of the earlier ones', rotatingSecret(later, E + 4) === null && rotatingSecret(later, E) === null);
  check('an absurd epoch is refused, not walked to', rotatingSecret(chainB, E + 1_000_000) === null && rotatingSecret(chainB, Number.NaN) === null);
}

// ---------- signed records ----------
{
  const r = signRkey(b.seed, b.pub, chainB, E)!;
  check('a published key is signed by the account key', verifyRkey(b.pub, r) && r.x === rotatingPub(chainB, E));
  check('an unsigned or wrongly signed key is refused', !verifyRkey(b.pub, { ...r, sig: 'A'.repeat(86) }) && !verifyRkey(b.pub, { ...r, sig: '' }));
  check('signed by someone else: refused', !verifyRkey(a.pub, r));
  check('the server can swap neither the key nor its epoch (its expiry)', !verifyRkey(b.pub, { ...r, x: rotatingPub(chainB, E + 1)! }) && !verifyRkey(b.pub, { ...r, e: E + 3 }));
  check('record shape is checked', parseRkey(r) !== null && parseRkey({ ...r, e: 0 }) === null && parseRkey({ ...r, x: 'short' }) === null && parseRkey({ e: r.e, x: r.x }) === null && parseRkey(null) === null);
  const list = [E - 9, E - 2, E, E + 1, E + 2].map((e) => ({ e, x: 'x'.repeat(43), sig: 's'.repeat(86) }));
  check('senders get the key of the current epoch', currentRkey(list, NOW)?.e === E);
  check('or the newest usable older one', currentRkey(list.filter((k) => k.e !== E), NOW)?.e === E - 2);
  check('never an expired or a future one', currentRkey([list[0], list[4]], NOW) === null && currentRkey([], NOW) === null);
}

// ---------- one message ----------
const xA = rotatingPub(newChain(NOW), E)!;
const head = (k = E) => ({ v: PROTOCOL_VERSION, id: b64(randomBytes(16)), from: a.pub, to: b.pub, ts: NOW, k, re: E, rk: xA });
const sealed = (k = E): Envelope => ({ ...seal(a.seed, head(k), rotatingPub(chainB, k)!, { t: 'text', text: 'for your eyes', name: 'A' }), sig: 's'.repeat(86) });
const secretsOf = (c: Chain) => (k: number) => rotatingSecret(c, k);
{
  const env = sealed();
  check('round trip', open(b.seed, b.pub, env, secretsOf(chainB))?.t === 'text');
  check('the envelope has the v3 shape', parseEnvelope(env) !== null && parseEnvelope({ ...env, v: 2 }) === null && parseEnvelope({ ...env, nonce: 'x' }) === null);
  check('the wrong rotating key fails', open(b.seed, b.pub, env, secretsOf(newChain(NOW))) === null);
  check('the right rotating key with another account key fails', open(a.seed, b.pub, env, secretsOf(chainB)) === null);
  check('the account key alone opens nothing (what a stolen account key gets)', open(b.seed, b.pub, env, () => null) === null);
  check('the key of another epoch fails', open(b.seed, b.pub, { ...env, k: E + 1 }, secretsOf(chainB)) === null);
  check('a changed announced key fails (bound into the ciphertext)', open(b.seed, b.pub, { ...env, rk: rotatingPub(chainB, E)! }, secretsOf(chainB)) === null && open(b.seed, b.pub, { ...env, re: E + 1 }, secretsOf(chainB)) === null);
  const bad = Buffer.from(env.ct, 'base64url');
  bad[bad.length - 1] ^= 1;
  check('a tampered ciphertext fails', open(b.seed, b.pub, { ...env, ct: bad.toString('base64url') }, secretsOf(chainB)) === null);
  let threw = false;
  try {
    seal(a.seed, head(), b64(new Uint8Array(32)), { t: 'text', text: 'x', name: 'A' });
  } catch {
    threw = true;
  }
  check('sealing to a worthless key (all zero) is refused', threw);
  const old = sealed(E - 3 < chainB.e ? chainB.e : E - 3);
  check('a key a few days old still opens (a sender who held on to it)', open(b.seed, b.pub, old, secretsOf(chainB))?.t === 'text');
  // The chain moves on: that epoch is gone, whatever else the device still has.
  const moved = chainAt(chainB, E + 1)!;
  check('after the chain moved past its epoch, the message can never be opened again', open(b.seed, b.pub, env, secretsOf(moved)) === null);
}

// ---------- a device's keys ----------
/** The inbox's part, as worker/src/inbox.ts does it: first / add / reset. */
class FakeInbox {
  list: Rkey[] = [];
  state(now: number): RkeyState | null {
    const last = this.list[this.list.length - 1];
    return last ? { ...(currentRkey(this.list, now) ?? last), to: last.e } : null;
  }
  publish(f: NonNullable<Next['publish']>): number {
    if (f.mode === 'first' && this.list.length) return 409;
    const by = new Map((f.mode === 'reset' ? [] : this.list).map((r) => [r.e, r]));
    for (const r of f.keys) {
      const have = by.get(r.e);
      if (have && have.x !== r.x) return 409;
      by.set(r.e, r);
    }
    this.list = [...by.values()].sort((x, y) => x.e - y.e);
    return 200;
  }
}
const me = account();
/** One connect: hello, and the answer to whatever the device publishes. */
async function connect(ring: KeyRing, inbox: FakeInbox, alone: boolean, now = NOW): Promise<{ first: Next; status?: number }> {
  const first = await ring.sync(inbox.state(now), alone, now);
  if (!first.publish) return { first };
  const status = inbox.publish(first.publish);
  const after = await ring.sync(inbox.state(now), alone, now, true);
  return { first: { ...first, ask: first.ask ?? after.ask }, status };
}

{
  // A new account, one device.
  const inbox = new FakeInbox();
  const store = memStore();
  const ring = new KeyRing(me, store);
  await ring.load();
  let made = 0;
  ring.onNew = () => made++;
  check('a device without a chain cannot send or read', !ring.ready && ring.mine(NOW) === null && ring.secretFor(E) === null);
  const c1 = await connect(ring, inbox, true);
  check('the first device starts the chain and publishes it with "first"', c1.first.publish?.mode === 'first' && c1.status === 200 && ring.ready && made === 1);
  check('35 days are published ahead, each signed', inbox.list.length === RKEY_AHEAD + 1 && inbox.list.every((r) => verifyRkey(me.pub, r)) && inbox.list[0].e === E && inbox.list.at(-1)!.e === E + RKEY_AHEAD);
  check('the frame is one the server accepts', parseClientFrame(JSON.stringify(c1.first.publish)) !== null);
  check('my current key is the published one', ring.mine(NOW)?.x === inbox.state(NOW)?.x && ring.mine(NOW)?.e === E);
  const c2 = await connect(ring, inbox, true);
  check('the next connect publishes nothing', c2.first.publish === undefined && c2.first.ask === undefined);
  const week = NOW + (RKEY_TOPUP + 1) * DAY;
  const c3 = await connect(ring, inbox, true, week);
  check('a week later more epochs are added (same chain, no overlap)', c3.first.publish?.mode === 'add' && c3.status === 200 && c3.first.publish.keys[0].e === E + RKEY_AHEAD + 1 && inbox.list.at(-1)!.e === epochOf(week) + RKEY_AHEAD);
  check('an account that stays offline still rotates: the server has a key for each coming day', currentRkey(inbox.list, NOW + 20 * DAY)?.e === E + 20 && currentRkey(inbox.list, NOW + 20 * DAY)?.x !== currentRkey(inbox.list, NOW)?.x);

  // The same chain after a reload, and in a backup or a device link.
  const again = new KeyRing(me, store);
  await again.load();
  check('the chain is kept across a reload', again.ready && again.mine(NOW)?.x === ring.mine(NOW)?.x);
  const chain = (await loadChain(store))!;
  const carried = unpackChain(JSON.parse(JSON.stringify(packChain(chain))));
  check('a backup or link carries the chain', carried !== null && carried.e === chain.e && b64(carried.ck) === b64(chain.ck));
  check('a damaged chain in a backup is refused', unpackChain({ e: chain.e, ck: 'short' }) === null && unpackChain({ e: 0, ck: b64(chain.ck) }) === null && unpackChain(null) === null);
  const store2 = memStore();
  await saveChain(carried!, store2);
  const second = new KeyRing(me, store2);
  await second.load();
  let made2 = 0;
  second.onNew = () => made2++;
  const c4 = await connect(second, inbox, false);
  check('a linked device has the same keys and publishes nothing new', second.ready && second.mine(NOW)?.x === ring.mine(NOW)?.x && c4.first.publish === undefined && c4.first.ask === undefined && made2 === 0);
  check('both devices open what is sealed to the account', b64(second.secretFor(E + 3)!) === b64(ring.secretFor(E + 3)!));

  // An old backup, restored months later: today's keys follow from it.
  const store3 = memStore();
  await saveChain(carried!, store3);
  const restored = new KeyRing(me, store3);
  await restored.load();
  const later = NOW + 200 * DAY;
  check('a backup restored 200 days later still gives the keys of that day', restored.mine(later)?.x === rotatingPub(chain, E + 200));

  // Deletion.
  const sec = b64(ring.secretFor(E)!);
  await ring.prune(NOW + 10 * DAY, RETENTION_MS);
  check('10 days on, the key of today is still there (messages may wait 30 days)', ring.secretFor(E) !== null && b64(ring.secretFor(E)!) === sec);
  await ring.prune(NOW + 39 * DAY, RETENTION_MS);
  check('39 days on, still there', ring.secretFor(E) !== null);
  await ring.prune(NOW + 41 * DAY, RETENTION_MS);
  check('41 days on, it is deleted: from memory and from storage', ring.secretFor(E) === null && (await loadChain(store))!.e > E && b64((await loadChain(store))!.ck) !== b64(chain.ck));
  check('the keys still needed are untouched', b64(ring.secretFor(E + 5)!) === b64(second.secretFor(E + 5)!));
  await ring.prune(NOW, RETENTION_MS);
  check('a chain never moves back', ring.secretFor(E) === null);
  const short = new KeyRing(me, store3);
  await short.load();
  await short.prune(NOW + 18 * DAY, 7 * DAY);
  check('with 7 days of retention a key goes after 17 days', short.secretFor(E) === null && short.secretFor(E + 2) !== null);
}

{
  // An account that was in use before rotating keys: two devices, no chain.
  const inbox = new FakeInbox();
  const s1 = memStore();
  const s2 = memStore();
  const d1 = new KeyRing(me, s1);
  const d2 = new KeyRing(me, s2);
  await d1.load();
  await d2.load();
  // Both look at an inbox without keys in the same moment; d1's publish arrives first.
  const n1 = await d1.sync(inbox.state(NOW), false, NOW);
  const n2 = await d2.sync(inbox.state(NOW), false, NOW);
  check('both want to start the chain', n1.publish?.mode === 'first' && n2.publish?.mode === 'first');
  check('the first is taken, the second refused', inbox.publish(n1.publish!) === 200 && inbox.publish(n2.publish!) === 409);
  await d1.sync(inbox.state(NOW), false, NOW, true);
  const r2 = await d2.sync(inbox.state(NOW), false, NOW, true);
  check('the first device is ready; the second drops its own chain and asks', d1.ready && !d2.ready && d2.waiting && typeof r2.ask === 'string' && (await loadChain(s2)) === null);
  check('while waiting, its key for an ask is the published one, and it publishes nothing', d2.mine(NOW)?.x === d1.mine(NOW)?.x && r2.publish === undefined);
  const quiet = await d2.sync(inbox.state(NOW), false, NOW);
  check('it does not ask again on every connect', quiet.ask === undefined && quiet.publish === undefined);
  check('but again after a day without an answer', typeof (await d2.sync(inbox.state(NOW), false, NOW + 25 * 3600_000)).ask === 'string');

  // The handoff: sealed to the asking device's one-time key (epoch 0).
  const hx = r2.ask!;
  const give = d1.give(hx)!;
  check('the device with the chain answers once', give.t === 'keys' && give.op === 'give' && d1.give(hx) === null && d2.give(hx) === null);
  check('ask and give are payloads the app knows', decodePayload(new TextEncoder().encode(JSON.stringify(give)))?.t === 'keys' && decodePayload(new TextEncoder().encode(JSON.stringify({ t: 'keys', op: 'ask', hx })))?.t === 'keys');
  const mine = d1.mine(NOW)!;
  const env: Envelope = {
    ...seal(me.seed, { v: PROTOCOL_VERSION, id: b64(randomBytes(16)), from: me.pub, to: me.pub, ts: NOW, k: HANDOFF_EPOCH, re: mine.e, rk: mine.x }, hx, give),
    sig: 's'.repeat(86),
  };
  check('a device that has the chain cannot open a handoff meant for another', open(me.seed, me.pub, env, (k) => d1.secretFor(k)) === null);
  const other = oneTimeKey();
  check('nor can anyone with the account key and another one-time key', open(me.seed, me.pub, env, () => other.secret) === null);
  const got = open(me.seed, me.pub, env, (k) => d2.secretFor(k));
  check('the asking device opens it', got?.t === 'keys' && got.op === 'give');
  // A chain that isn't the published one is not taken.
  const stray = newChain(NOW);
  check('a chain that does not match the published key is refused', (await d2.install({ t: 'keys', op: 'give', e: stray.e, ck: b64(stray.ck) })) === false && !d2.ready);
  let made = 0;
  d2.onNew = () => made++;
  check('the right one is taken', got?.t === 'keys' && got.op === 'give' && (await d2.install(got)) === true && d2.ready && made === 1);
  check('now both devices have the same keys', d2.mine(NOW)?.x === d1.mine(NOW)?.x && b64(d2.secretFor(E + 7)!) === b64(d1.secretFor(E + 7)!));
  check('the one-time key is gone: the handoff cannot be opened again', d2.secretFor(HANDOFF_EPOCH) === null && open(me.seed, me.pub, env, (k) => d2.secretFor(k)) === null && s2.m.get('fsAsk') === undefined);
  check('a second handoff changes nothing', (await d2.install({ t: 'keys', op: 'give', e: stray.e, ck: b64(stray.ck) })) === false && d2.mine(NOW)?.x === d1.mine(NOW)?.x);
  const c = await connect(d2, inbox, false);
  check('on its next connect the second device is in step', c.first.publish === undefined && c.first.ask === undefined);
}

{
  // A publish that arrived, but whose answer got lost (the page was closed).
  const inbox = new FakeInbox();
  const store = memStore();
  const d = new KeyRing(me, store);
  await d.load();
  inbox.publish((await d.sync(null, false, NOW)).publish!);
  const reloaded = new KeyRing(me, store);
  await reloaded.load();
  check('not confirmed: not used', !reloaded.ready && (await loadChain(store)) === null);
  const n = await reloaded.sync(inbox.state(NOW), false, NOW);
  check('the next connect sees its own chain published and takes it', reloaded.ready && n.ask === undefined && reloaded.mine(NOW)?.x === inbox.state(NOW)?.x);
}

{
  // No device left that has the chain.
  const inbox = new FakeInbox();
  const old = new KeyRing(me, memStore());
  await old.load();
  await connect(old, inbox, true);
  const lone = new KeyRing(me, memStore());
  await lone.load();
  const c = await connect(lone, inbox, true);
  check('the only device of an account, without the chain, starts over with "reset"', c.first.publish?.mode === 'reset' && c.status === 200 && lone.ready && lone.mine(NOW)?.x !== old.mine(NOW)?.x && inbox.state(NOW)?.x === lone.mine(NOW)?.x);
  // The old device comes back with the old chain: the published one is the account's.
  const back = await connect(old, inbox, false);
  check('a device with another chain than the published one drops it and asks', !old.ready && old.waiting && typeof back.first.ask === 'string' && back.first.publish === undefined);
  // Nothing usable published any more (everyone was away for months): start over as well.
  const stale = new FakeInbox();
  const gone = new KeyRing(me, memStore());
  await gone.load();
  await connect(gone, stale, true, NOW - 100 * DAY);
  const fresh = new KeyRing(me, memStore());
  await fresh.load();
  const c2 = await connect(fresh, stale, false);
  check('only expired keys published: start over, even with other devices listed', c2.first.publish?.mode === 'reset' && fresh.ready);
  // The inbox answers with a key nobody signed: not believed.
  const forged = new KeyRing(me, memStore());
  await forged.load();
  const fake = { e: E, x: rotatingPub(newChain(NOW), E)!, sig: 'A'.repeat(86), to: E + 3 };
  check('a record the account did not sign counts as nothing published', (await forged.sync(fake, false, NOW)).publish?.mode === 'first');
}

{
  // Other people's keys.
  const ring = new KeyRing(me, memStore());
  await ring.load();
  const peer = account();
  const chain = newChain(NOW);
  const x = (e: number) => rotatingPub(chain, e)!;
  check('nothing known: no key', (await ring.peer(peer.pub, NOW)) === null);
  ring.learn(peer.pub, E - 1, x(E - 1), NOW - 5000, NOW);
  check('a key announced in a signed envelope is used for the reply', (await ring.peer(peer.pub, NOW))?.e === E - 1);
  ring.learn(peer.pub, E, x(E), NOW - 3000, NOW);
  check('a newer one replaces it', (await ring.peer(peer.pub, NOW))?.x === x(E));
  ring.learn(peer.pub, E - 1, x(E - 1), NOW, NOW);
  check('an older one (a message that arrived late) does not', (await ring.peer(peer.pub, NOW))?.e === E);
  ring.learn(peer.pub, E + 5, x(E + 5), NOW, NOW);
  ring.learn(peer.pub, E - 20, x(E - 20 < chain.e ? chain.e : E - 20), NOW, NOW);
  check('an epoch from the future or an expired one is not taken', (await ring.peer(peer.pub, NOW))?.e === E);
  check('a held key is used up to 7 days after its day, then no more', (await ring.peer(peer.pub, NOW + 7 * DAY))?.e === E && (await ring.peer(peer.pub, rkeyExpiry(E))) === null);
  ring.learn(me.pub, E, x(E), NOW, NOW);
  check('my own key is never taken from an envelope', (await ring.peer(me.pub, NOW)) === null);
  const rec = signRkey(peer.seed, peer.pub, chain, E + 1)!;
  check('a looked-up record is taken only with their signature', ring.learnRecord(peer.pub, rec, NOW) && (await ring.peer(peer.pub, NOW))?.e === E + 1 && !ring.learnRecord(peer.pub, { ...rec, sig: 'A'.repeat(86) }, NOW) && !ring.learnRecord(me.pub, rec, NOW));
  const expired = signRkey(peer.seed, peer.pub, { e: E - 30, ck: randomBytes(32) }, E - 30)!;
  check('an expired record from the server is refused, signed or not', !ring.learnRecord(peer.pub, expired, NOW));
  ring.forgetPeer(peer.pub);
  check('a forgotten key is looked up again', (await ring.peer(peer.pub, NOW)) === null);
}

console.log(failures === 0 ? '\nAll forward-secrecy checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
