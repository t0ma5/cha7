// Unit test for held envelopes ("Remind me", "Send later"): the scheduler and
// the put rule (shared/src/sched.ts), the new frames and sync payloads, what a
// device keeps of them (web/src/lib/held.ts), and sealing to my own key of a
// day to come (web/src/lib/keys.ts).
// Run: node scripts/later-test.ts

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  LATER_GIVE_UP_MS, LATER_KEY_MARGIN_MS, LATER_MIN_AHEAD_DEV_MS, LATER_MIN_AHEAD_MS, LATER_PEER_MAX_MS, LATER_RETRY_STEPS_MS, LATER_SELF_MAX_MS, LATER_TIMED_OUT,
  MAX_LATER_PEER, MAX_LATER_SELF, PAD_BUCKETS, PROTOCOL_VERSION, ROTATE_MS, SCHED_MIN_GAP_MS,
  decodePayload, encodePayload, envKeyOk, epochOf, laterFull, laterOutcome, laterPeerLimit, laterPutCheck, laterRetryAt, parseClientFrame, parseLaterMsg, randomBytes,
  rkeyExpiry, SCHED_NO_CLEANUP, schedCleanupDue, schedDue, schedEnter, schedKeep, schedNext, schedStay, toB64url, utf8, type Envelope, type Payload, type Quote,
} from '../shared/src/index.ts';
import { newChain, open, seal } from '../web/src/lib/e2e.ts';
import { KeyRing, packChain, unpackChain, type KeyStore } from '../web/src/lib/keys.ts';
import {
  activeLater, activeReminders, applyLater, applyRemind, cleanHeld, cleanLater, cleanReminders, packHeld, remKey, reminderFired, reminderPayload, unpackHeld,
  type LaterItem, type Reminder,
} from '../web/src/lib/held.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// A fixed moment in the middle of a UTC day: 12:00.
const NOW = Math.floor(1_800_000_000_000 / ROTATE_MS) * ROTATE_MS + 12 * HOUR;
const E = epochOf(NOW);
const ME = 'me'.padEnd(43, 'M');
const ANN = 'ann'.padEnd(43, 'A');
const id22 = (s: string) => s.padEnd(22, '0');

// ---------- the scheduler ----------
{
  check('nothing waiting: nothing due, no alarm', !schedDue(NOW, null, null).held && !schedDue(NOW, null, null).cleanup && schedNext(NOW, null, null) === null);
  const onlyHeld = schedDue(NOW, NOW - 1, null);
  check('a held envelope is due at its time', onlyHeld.held && !onlyHeld.cleanup && schedDue(NOW, NOW, null).held && !schedDue(NOW, NOW + 1, null).held);
  const onlyClean = schedDue(NOW, null, NOW);
  check('the cleanup is due at its own time', onlyClean.cleanup && !onlyClean.held && !schedDue(NOW, null, NOW + 1).cleanup);
  // The alarm comes for a held envelope; the cleanup is a day away: it is not run, and not lost.
  const early = schedDue(NOW, NOW, NOW + DAY);
  check('held first: the cleanup is not due yet', early.held && !early.cleanup);
  check('held first: the next alarm is the cleanup, when nothing else is held', schedNext(NOW, null, NOW + DAY) === NOW + DAY);
  check('held first: or the next held one, if that is sooner', schedNext(NOW, NOW + HOUR, NOW + DAY) === NOW + HOUR && schedNext(NOW, NOW + 2 * DAY, NOW + DAY) === NOW + DAY);
  const both = schedDue(NOW, NOW - 5, NOW - 1);
  check('both due together', both.held && both.cleanup);
  check('the alarm is never set in the past, nor at once', schedNext(NOW, NOW - HOUR, null) === NOW + SCHED_MIN_GAP_MS && schedNext(NOW, null, NOW) === NOW + SCHED_MIN_GAP_MS);
  check('only the cleanup waits', schedNext(NOW, null, NOW + 3 * DAY) === NOW + 3 * DAY);
  check('only a held one waits', schedNext(NOW, NOW + 28 * DAY, null) === NOW + 28 * DAY);
  // Ordering: whatever comes first decides, for every mix.
  let ordered = true;
  for (const h of [null, NOW + 10 * MIN, NOW + 5 * DAY]) {
    for (const c of [null, NOW + HOUR, NOW + 30 * DAY]) {
      const want = h === null ? c : c === null ? h : Math.min(h, c);
      if (schedNext(NOW, h, c) !== want) ordered = false;
    }
  }
  check('the earlier of the two, for every mix', ordered);

  // Whose alarm it is. Nothing held (`cl` undefined): the cleanup's, and nothing is written down for it.
  check('nothing held: every alarm is the cleanup', schedCleanupDue(undefined, NOW) && schedCleanupDue(undefined, 0));
  // The first held envelope: the alarm that is set is the cleanup's, and its time is kept from then on.
  check('entering held mode keeps the time of the alarm that is set', schedEnter(NOW + DAY) === NOW + DAY && schedEnter(null) === SCHED_NO_CLEANUP && SCHED_NO_CLEANUP === 0);
  check('held mode: the cleanup only at its own time', !schedCleanupDue(schedEnter(NOW + DAY), NOW) && schedCleanupDue(schedEnter(NOW + DAY), NOW + DAY) && schedCleanupDue(NOW - 1, NOW));
  check('held mode, no cleanup waiting: never due', !schedCleanupDue(schedEnter(null), NOW) && !schedCleanupDue(SCHED_NO_CLEANUP, NOW + 100 * DAY));
  check('after a cleanup: its next time is kept, or that none waits', schedKeep(NOW + DAY) === NOW + DAY && schedKeep(null) === SCHED_NO_CLEANUP && !schedCleanupDue(schedKeep(null), NOW));
  check('held mode goes on while something is held, and ends with the last one', schedStay(NOW + HOUR) && schedStay(NOW - 1) && !schedStay(null));
  // A reminder due before a cleanup that waits: held alarm first, cleanup not lost, then the alarm is the cleanup's again.
  const cl = schedEnter(NOW + DAY);
  const first = schedNext(NOW, NOW + HOUR, cl);
  const atHeld = NOW + HOUR;
  check('a held envelope before the cleanup: the cleanup is kept, and comes next', first === atHeld && !schedCleanupDue(cl, atHeld) && schedNext(atHeld, null, cl) === NOW + DAY && !schedStay(null));
}

// ---------- the put rule ----------
{
  const env = (to: string, at: number, k: number, from = ME) => ({ from, to, ts: at, k });
  const self = (at: number, k = epochOf(at), now = NOW) => laterPutCheck(env(ME, at, k), at, now, ME);
  check('to myself: an hour ahead, sealed to the key of that day', self(NOW + HOUR) === 0);
  check('to myself: 4 weeks ahead', self(NOW + LATER_SELF_MAX_MS) === 0 && LATER_SELF_MAX_MS === 28 * DAY);
  check('to myself: 4 weeks and a minute is refused', self(NOW + LATER_SELF_MAX_MS + MIN) === 400);
  check('to myself: 4 weeks and a millisecond is refused', self(NOW + LATER_SELF_MAX_MS + 1) === 400);
  check('to myself: sealed to another day than the delivery day is refused (410)', self(NOW + 3 * DAY, E) === 410 && self(NOW + 3 * DAY, E + 4) === 410 && self(NOW + HOUR, E + 1) === 410);
  // Across midnight UTC: 13 hours ahead is tomorrow's key.
  check('to myself: across midnight UTC the key is the next day', self(NOW + 13 * HOUR, E + 1) === 0 && self(NOW + 13 * HOUR, E) === 410);
  check('to myself: the last millisecond of today is today', self(NOW + 12 * HOUR - 1, E) === 0 && self(NOW + 12 * HOUR, E) === 410 && self(NOW + 12 * HOUR, E + 1) === 0);
  check('at least a minute ahead', self(NOW + LATER_MIN_AHEAD_MS) === 0 && self(NOW + LATER_MIN_AHEAD_MS - 1) === 400 && self(NOW - HOUR) === 400);
  check('DEV_MODE: two seconds ahead will do', laterPutCheck(env(ME, NOW + LATER_MIN_AHEAD_DEV_MS, E), NOW + LATER_MIN_AHEAD_DEV_MS, NOW, ME, true) === 0 && laterPutCheck(env(ME, NOW + 1000, E), NOW + 1000, NOW, ME, true) === 400);
  check("the envelope's own time must be the time it is held until", laterPutCheck(env(ME, NOW + HOUR, E), NOW + 2 * HOUR, NOW, ME) === 400);
  check('only from the owner of the inbox', laterPutCheck(env(ME, NOW + HOUR, E, ANN), NOW + HOUR, NOW, ME) === 400);
  check('a time that is no whole number', laterPutCheck(env(ME, NOW + HOUR + 0.5, E), NOW + HOUR + 0.5, NOW, ME) === 400);

  const peer = (at: number, k = E, now = NOW) => laterPutCheck(env(ANN, at, k), at, now, ME);
  check('to someone else: a day ahead, sealed to their key of today', peer(NOW + DAY) === 0);
  check('to someone else: 7 days and a minute is refused', peer(NOW + LATER_PEER_MAX_MS + MIN) === 400 && LATER_PEER_MAX_MS === 7 * DAY);
  // Today's key expires at the end of today + 7 days; it must have 6 hours left at the time.
  const last = rkeyExpiry(E) - LATER_KEY_MARGIN_MS;
  check('to someone else: 7 days ahead is inside the key of today', peer(NOW + LATER_PEER_MAX_MS) === 0 && last > NOW + LATER_PEER_MAX_MS);
  check('to someone else: an older key allows less (410 past it)', peer(rkeyExpiry(E - 3) - LATER_KEY_MARGIN_MS, E - 3) === 0 && peer(rkeyExpiry(E - 3) - LATER_KEY_MARGIN_MS + 1, E - 3) === 410);
  check('to someone else: a key from the future, or none', peer(NOW + DAY, E + 2) === 410 && peer(NOW + DAY, 0) === 410 && peer(NOW + DAY, E + 1) === 0);
  // At a day border: one millisecond before midnight UTC, and the first of the next day.
  const edge = (E + 1) * ROTATE_MS - 1;
  check('the key rule at a day border', laterPutCheck(env(ANN, edge + 6 * DAY, E), edge + 6 * DAY, edge, ME) === 0 && laterPutCheck(env(ANN, edge + 1 + LATER_PEER_MAX_MS, E), edge + 1 + LATER_PEER_MAX_MS, edge + 1, ME) === 410);
  check('laterPeerLimit: the lesser of 7 days and the key', laterPeerLimit(NOW, E) === NOW + LATER_PEER_MAX_MS && laterPeerLimit(NOW, E - 5) === rkeyExpiry(E - 5) - LATER_KEY_MARGIN_MS);
  // What the inbox accepts at the time, with its ordinary rule: the key of the delivery day, today.
  check('at its time the reminder passes the ordinary key check', envKeyOk({ from: ME, to: ME, k: epochOf(NOW + 20 * DAY) }, NOW + 20 * DAY) && !envKeyOk({ from: ME, to: ME, k: epochOf(NOW + 20 * DAY) }, NOW));

  check('the limits: 50 to myself, 20 to others', MAX_LATER_SELF === 50 && MAX_LATER_PEER === 20);
  check('the 50th reminder fits, the 51st does not', !laterFull(true, { self: 49, peer: 20 }) && laterFull(true, { self: 50, peer: 0 }));
  check('the 20th scheduled message fits, the 21st does not', !laterFull(false, { self: 50, peer: 19 }) && laterFull(false, { self: 0, peer: 20 }));
}

// ---------- retries of a scheduled message ----------
{
  check('handed over, try again, failed', laterOutcome(202) === 'done' && ['retry', 'retry', 'retry', 'retry', 'retry'].join() === [0, 429, 503, 507, 502].map(laterOutcome).join() && [400, 403, 410, 401, 404].every((s) => laterOutcome(s) === 'fail'));
  const steps = [1, 2, 3, 4, 5, 9].map((n) => (laterRetryAt(n, NOW, E) ?? 0) - NOW);
  check('after 1, 5, 15, 60 minutes, then hourly', steps.join() === [MIN, 5 * MIN, 15 * MIN, HOUR, HOUR, HOUR].join() && LATER_RETRY_STEPS_MS.length === 4);
  const end = rkeyExpiry(E) - LATER_GIVE_UP_MS;
  check('until 10 minutes before the key expires', laterRetryAt(1, end - MIN, E) === end && laterRetryAt(1, end - MIN + 1, E) === null && laterRetryAt(4, end - 30 * MIN, E) === null);
  check('out of time has its own status', LATER_TIMED_OUT === 408 && laterOutcome(LATER_TIMED_OUT) === 'fail');
}

// ---------- the frames ----------
const seed = ed25519.utils.randomSecretKey();
const mePub = toB64url(ed25519.getPublicKey(seed));
const mem = (): KeyStore => {
  const m = new Map<string, unknown>();
  return { get: async <T>(k: string) => m.get(k) as T | undefined, set: async (k, v) => void m.set(k, v), del: async (k) => void m.delete(k) };
};
const ring = async (chain = newChain(NOW), clock = NOW) => {
  const store = mem();
  await store.set('fs', { e: chain.e, ck: chain.ck, ok: true });
  const r = new KeyRing({ seed, pub: mePub }, store);
  r.clock = () => clock;
  await r.load();
  return r;
};
/** A reminder's envelope: from me to me, sealed to my key of the day of `at`, with `ts` = `at`. */
const reminderEnv = (r: KeyRing, at: number, payload: Payload, now = NOW): Envelope => {
  const mine = r.mine(now)!;
  const their = r.mineAt(epochOf(at))!;
  const head = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: mePub, to: mePub, ts: at, k: their.e, re: mine.e, rk: mine.x };
  return { ...seal(seed, head, their, payload), sig: 's'.repeat(86) };
};
const NOTE = id22('note');
const quote: Quote = { id: NOTE, author: mePub, kind: 'text', snippet: 'call the bank' };

{
  const r = await ring();
  const at = NOW + 20 * DAY;
  const env = reminderEnv(r, at, reminderPayload(mePub, NOTE, quote));
  const put = parseClientFrame(JSON.stringify({ t: 'later', op: 'put', at, env }));
  check('put frame parses', put?.t === 'later' && put.op === 'put' && put.at === at && put.env.id === env.id);
  check('put: the rule takes what the app seals', laterPutCheck(env, at, NOW, mePub) === 0 && env.k === epochOf(at) && env.ts === at);
  check('put with the server of the recipient', (() => {
    const far = { ...env, to: ANN };
    const f = parseClientFrame(JSON.stringify({ t: 'later', op: 'put', at, env: far, h: 'friend.example.org', hk: ANN }));
    return f?.t === 'later' && f.op === 'put' && f.h === 'friend.example.org' && f.hk === ANN;
  })());
  check('put: no server for an envelope to myself', parseClientFrame(JSON.stringify({ t: 'later', op: 'put', at, env, h: 'friend.example.org' })) === null);
  check('put: malformed ones', [
    { t: 'later', op: 'put', at, env: { ...env, v: 4 } }, { t: 'later', op: 'put', at: 0, env }, { t: 'later', op: 'put', at: '5', env }, { t: 'later', op: 'put', at },
    { t: 'later', op: 'put', at, env: { ...env, to: ANN }, hk: 'short' }, { t: 'later', op: 'nope' }, { t: 'later' },
  ].every((f) => parseClientFrame(JSON.stringify(f)) === null));
  const del = parseClientFrame(JSON.stringify({ t: 'later', op: 'del', to: mePub, id: env.id, extra: 1 }));
  check('del and ack frames parse, clean', JSON.stringify(del) === JSON.stringify({ t: 'later', op: 'del', to: mePub, id: env.id }) && parseClientFrame(JSON.stringify({ t: 'later', op: 'ack', to: ANN, id: env.id }))?.t === 'later');
  check('del: malformed ones', parseClientFrame(JSON.stringify({ t: 'later', op: 'del', to: 'x', id: env.id })) === null && parseClientFrame(JSON.stringify({ t: 'later', op: 'del', to: mePub, id: 'x' })) === null);
  check('list frame parses', JSON.stringify(parseClientFrame(JSON.stringify({ t: 'later', op: 'list', junk: true }))) === JSON.stringify({ t: 'later', op: 'list' }));
}

// ---------- sealed today, to my key of a day to come ----------
{
  const chain = newChain(NOW);
  const r = await ring(chain);
  const at = NOW + 27 * DAY + 3 * HOUR;
  const payload = reminderPayload(mePub, NOTE, quote);
  const env = reminderEnv(r, at, payload);
  // Today nothing but the chain can open it; my devices open it with the clock at T.
  const atT = await ring(chain, at);
  const got = open(seed, mePub, env, (k) => atT.secretFor(k));
  check('opened on the delivery day', got?.t === 'sync' && got.op === 'reminder' && got.id === NOTE && got.q.snippet === 'call the bank');
  check('and today, too (the day is within what gets published)', open(seed, mePub, env, (k) => r.secretFor(k))?.t === 'sync');
  // A second device made from a link, and one restored from a backup: both carry the chain as it was.
  const linked = await ring(unpackChain(JSON.parse(JSON.stringify(packChain(chain))))!, at);
  check('a device linked meanwhile opens it', open(seed, mePub, env, (k) => linked.secretFor(k))?.t === 'sync');
  const restored = await ring(unpackChain(packChain(chain))!, at + 3 * DAY);
  check('a device restored from a backup opens it (also three days late)', open(seed, mePub, env, (k) => restored.secretFor(k))?.t === 'sync');
  // A new chain (no device had the old one): it cannot be opened, which is why reminders are put again after a reset.
  const reset = await ring(newChain(NOW), at);
  check('a new chain cannot open it', open(seed, mePub, env, (k) => reset.secretFor(k)) === null);
  check('mineAt: the same key every device works out', r.mineAt(epochOf(at))?.x === linked.mineAt(epochOf(at))?.x && r.mineAt(epochOf(at))?.x !== r.mine(NOW)?.x);
  check('mineAt: nothing before what the chain holds, nothing without a chain', r.mineAt(chain.e - 1) === null && new KeyRing({ seed, pub: mePub }, mem()).mineAt(E) === null);
  // A device whose clock is a week behind still opens a reminder 4 weeks ahead (35 days are published).
  const slow = await ring(chain, NOW - 7 * DAY);
  check('a clock a week off still opens a reminder 4 weeks ahead', open(seed, mePub, reminderEnv(r, NOW + 28 * DAY - HOUR, payload), (k) => slow.secretFor(k))?.t === 'sync');
}

// ---------- the payloads ----------
{
  const round = (p: Payload) => decodePayload(encodePayload(p));
  const rem: Payload = { t: 'sync', op: 'reminder', peer: mePub, id: NOTE, q: quote };
  check('reminder round trip', JSON.stringify(round(rem)) === JSON.stringify(rem));
  check('reminder: the quote is of that message', round({ ...rem, q: { ...quote, id: id22('other') } } as Payload) === null && round({ t: 'sync', op: 'reminder', peer: mePub, id: NOTE } as unknown as Payload) === null);
  check('reminder for a message in a group chat', round({ ...rem, peer: id22('group') } as Payload)?.t === 'sync');
  const set: Payload = { t: 'sync', op: 'remind', peer: ANN, id: NOTE, rid: id22('rid'), at: NOW + HOUR, set: NOW };
  check('remind round trip, and removed (at 0)', JSON.stringify(round(set)) === JSON.stringify(set) && round({ ...set, at: 0 } as Payload)?.t === 'sync');
  check('remind: malformed ones', [{ ...set, rid: 'x' }, { ...set, at: -1 }, { ...set, set: 0 }, { ...set, at: 1.5 }].every((p) => round(p as Payload) === null));
  const later: Payload = { t: 'sync', op: 'later', peer: ANN, id: NOTE, at: NOW + HOUR, set: NOW, msg: { text: 'happy birthday', reply: quote, ttl: 3600 } };
  check('later round trip', JSON.stringify(round(later)) === JSON.stringify(later));
  check('later: taken back carries nothing', JSON.stringify(round({ t: 'sync', op: 'later', peer: ANN, id: NOTE, at: 0, set: NOW })) === JSON.stringify({ t: 'sync', op: 'later', peer: ANN, id: NOTE, at: 0, set: NOW }));
  check('later: malformed ones', [
    { ...later, msg: undefined }, { ...later, msg: { text: '' } }, { ...later, msg: { text: 'x', ttl: 5 } }, { ...later, at: 0 }, { ...later, peer: id22('group') },
    { ...later, msg: { text: 'x'.repeat(11_000) } },
  ].every((p) => round(p as Payload) === null));
  check('parseLaterMsg keeps only what a scheduled message may say', JSON.stringify(parseLaterMsg({ text: 'hi', once: true, name: 'x' })) === JSON.stringify({ text: 'hi' }));

  // Every reminder has the same size on the server: the smallest padded size.
  const long: Quote = { id: NOTE, author: mePub, kind: 'text', snippet: 'Ж'.repeat(200) };
  const fitted = reminderPayload(id22('group'), NOTE, long);
  check('a long quote is cut until the reminder has the smallest size', encodePayload(fitted).length + 4 <= PAD_BUCKETS[0] && fitted.q.snippet.length > 50 && fitted.q.snippet.length < 200);
  check('a short one is left alone', reminderPayload(mePub, NOTE, quote).q.snippet === 'call the bank' && utf8(JSON.stringify(reminderPayload(mePub, NOTE, quote))).length + 4 <= PAD_BUCKETS[0]);
  check('a quote without text (disappearing) stays as it is', reminderPayload(mePub, NOTE, { id: NOTE, author: mePub, kind: 'text', snippet: '', exp: true }).q.exp === true);
}

// ---------- what a device keeps (lib/held.ts) ----------
{
  const r1: Reminder = { peer: ME, id: NOTE, rid: id22('rid1'), at: NOW + HOUR, set: NOW - 1000, q: { ...quote, author: ME } };
  let all = applyRemind({}, r1, NOW)!;
  check('a reminder is kept', activeReminders(all).length === 1 && all[remKey(ME, NOTE)].q?.snippet === 'call the bank');
  check('an older change loses, an equal one too', applyRemind(all, { ...r1, rid: id22('rid0'), set: NOW - 2000 }, NOW) === null && applyRemind(all, { ...r1, at: 5 }, NOW) === null);
  all = applyRemind(all, { ...r1, rid: id22('rid2'), at: NOW + 2 * HOUR, set: NOW - 500 }, NOW)!;
  check('the newest change wins', all[remKey(ME, NOTE)].rid === id22('rid2') && all[remKey(ME, NOTE)].at === NOW + 2 * HOUR);
  check('never one from the future of this device', applyRemind({}, { ...r1, set: NOW + DAY }, NOW)![remKey(ME, NOTE)].set === NOW);
  const off = applyRemind(all, { peer: ME, id: NOTE, rid: id22('rid2'), at: 0, set: NOW - 100 }, NOW)!;
  check('removed: a mark stays, nothing shows', activeReminders(off).length === 0 && off[remKey(ME, NOTE)].at === 0 && off[remKey(ME, NOTE)].q === undefined);
  check('a late older change cannot bring it back', applyRemind(off, { ...r1, set: NOW - 300 }, NOW) === null);
  // It arrived: the bell goes; only for the envelope this device knows.
  const fired = reminderFired(all, ME, NOTE, id22('rid2'), NOW + 2 * HOUR)!;
  check('arrived: the bell goes', fired[remKey(ME, NOTE)].at === 0 && activeReminders(fired).length === 0);
  check('arrived, but the time was changed since: the newer one stays', reminderFired(all, ME, NOTE, id22('rid1'), NOW + HOUR) === null);
  check('arrived on a device that never heard of it: a mark, so a late change cannot set a bell', (() => {
    const m = reminderFired({}, ME, NOTE, id22('rid9'), NOW)!;
    return m[remKey(ME, NOTE)].at === 0 && applyRemind(m, { ...r1, rid: id22('rid9'), set: NOW - 1000 }, NOW) === null;
  })());
  check('a second arrival changes nothing', reminderFired(fired, ME, NOTE, id22('rid2'), NOW + 2 * HOUR) === null);

  const l1: LaterItem = { peer: ANN, id: id22('later1'), at: NOW + DAY, set: NOW - 1000, msg: { text: 'happy birthday' } };
  let items = applyLater({}, l1, NOW)!;
  check('a scheduled message is kept', activeLater(items, ANN).length === 1 && activeLater(items, ME).length === 0);
  items = applyLater(items, { ...l1, set: NOW - 10, msg: { text: 'happy birthday!' } }, NOW)!;
  check('edited: the newest text', items[l1.id].msg?.text === 'happy birthday!' && applyLater(items, { ...l1, set: NOW - 500 }, NOW) === null);
  const back = applyLater(items, { peer: ANN, id: l1.id, at: 0, set: NOW }, NOW)!;
  check('taken back: gone from the list, and stays gone', activeLater(back).length === 0 && applyLater(back, l1, NOW) === null);

  check('junk out of storage is dropped', Object.keys(cleanReminders({ a: { peer: 'x' }, b: r1, c: null, d: { ...r1, id: 'bad' } })).length === 1 && Object.keys(cleanLater([l1, { ...l1, id: id22('l2'), msg: { text: '' } }, 7])).length === 1);

  // A backup or a link carries the ones that still wait, and nothing else.
  const pack = packHeld({ ...all, [remKey(ANN, id22('gone'))]: { peer: ANN, id: id22('gone'), rid: id22('ridg'), at: 0, set: NOW } }, { ...items, [id22('l3')]: { peer: ANN, id: id22('l3'), at: 0, set: NOW } });
  check('pack: only what still waits', pack?.rem?.length === 1 && pack.later?.length === 1 && packHeld({}, {}) === undefined);
  const backIn = unpackHeld(JSON.parse(JSON.stringify(pack)));
  check('round trip through a file', backIn.rem[remKey(ME, NOTE)].rid === id22('rid2') && backIn.rem[remKey(ME, NOTE)].q?.snippet === 'call the bank' && backIn.later[l1.id].msg?.text === 'happy birthday!');
  check('a damaged pack is cleaned, not trusted', JSON.stringify(cleanHeld({ rem: [{ peer: 'x' }, 5], later: 'no' })) === undefined && cleanHeld(null) === undefined && cleanHeld({ rem: [r1, { ...r1, set: 'x' }] })?.rem?.length === 1);
}

console.log(failures === 0 ? '\nAll later checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
