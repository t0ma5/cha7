// Unit test for web/src/lib/outbox.ts. Run: node scripts/outbox-test.ts

import {
  LANES, RETRY_MAX_MS, RETRY_MIN_MS, WAIT_LOOK_MS, countQueued, countQueuedBy, ctrlKey, flushLane, flushPass, groupKey, laneKeys, laneOf, mayHaveCopy, mayHaveLeft, mayReplaceQueued, mergeQueued, messageKey, nextRetry, parseOutboxKey, receiptKey, replacesQueued, waitingLast, waitsForKeys,
  type FlushDeps, type Lane, type LaneState, type SendFailure,
} from '../web/src/lib/outbox.ts';
import { MAX_STARS, type Payload } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const peer = 'AbC-d_EfGhIjKlMnOpQrStUvWxYz0123456789-_abc';
const id = 'Zz9-yY8_xX7wW6vV5uU4tT3sS2r';

const m = parseOutboxKey(messageKey(peer, id));
check('message round-trips', m?.type === 'message' && m.peer === peer && m.id === id);

const c = parseOutboxKey(ctrlKey(peer, id));
check('control round-trips', c?.type === 'ctrl' && c.peer === peer && c.id === id);

const ids = ['a-1', 'b_2', 'c3'];
const r = parseOutboxKey(receiptKey(peer, 'read', ids));
check('receipt round-trips', r?.type === 'receipt' && r.peer === peer && r.kind === 'read');
check('receipt keeps every id in order', r?.type === 'receipt' && r.ids.join(',') === ids.join(','));

const d = parseOutboxKey(receiptKey(peer, 'delivered', ['one']));
check('delivered kind round-trips', d?.type === 'receipt' && d.kind === 'delivered' && d.ids.join() === 'one');

check('empty key is rejected', parseOutboxKey('') === null);
check('message without an id is rejected', parseOutboxKey(peer) === null);
check('control without an id is rejected', parseOutboxKey(`ctrl ${peer}`) === null);
check('receipt without ids is rejected', parseOutboxKey(`rcpt ${peer} read`) === null);
check('receipt with an empty id list is rejected', parseOutboxKey(`rcpt ${peer} read ,`) === null);
check('receipt with an unknown kind is rejected', parseOutboxKey(`rcpt ${peer} soon a,b`) === null);

check('only messages count as queued', countQueued([
  messageKey(peer, 'one'),
  ctrlKey(peer, 'two'),
  receiptKey(peer, 'delivered', ['x']),
  receiptKey(peer, 'read', ['y', 'z']),
  messageKey(peer, 'three'),
]) === 2);
check('an empty outbox has no queued messages', countQueued([]) === 0);

// A group message: one job per member (see also scripts/groups-test.ts).
const gid = 'G'.repeat(22);
const other = 'XyZ-d_EfGhIjKlMnOpQrStUvWxYz0123456789-_xyz';
const gk = parseOutboxKey(groupKey(gid, id, peer));
check('a group copy round-trips, addressed to its member', gk?.type === 'gmessage' && gk.peer === peer && gk.gid === gid && gk.id === id);
check('two members, two jobs, one queued message', countQueued([groupKey(gid, id, peer), groupKey(gid, id, other)]) === 1);
check(
  'queued per chat: a contact by their key, a group by its id; receipts and controls count nowhere',
  JSON.stringify(countQueuedBy([messageKey(peer, 'm1'), messageKey(peer, 'm2'), messageKey(other, 'm3'), groupKey(gid, id, peer), groupKey(gid, id, other), ctrlKey(peer, 'c1'), receiptKey(other, 'read', ['x'])])) ===
    JSON.stringify({ [peer]: 2, [other]: 1, [gid]: 1 }) && Object.keys(countQueuedBy([])).length === 0,
);
const gr = parseOutboxKey(receiptKey(peer, 'delivered', ['one'], gid));
check('a receipt for a group message keeps its group', gr?.type === 'receipt' && gr.g === gid && gr.ids.join() === 'one');
check('a receipt without a group has none', r?.type === 'receipt' && r.g === undefined);

// A newer reaction replaces an unsent older one for the same message (the caller matches the inbox).
check('react replaces react for the same message', replacesQueued({ t: 'react', id, e: '👍' }, { t: 'react', id, e: '❤️' }));
check('taking a reaction back replaces it too', replacesQueued({ t: 'react', id, e: '' }, { t: 'react', id, e: '❤️' }));
check('react for another message is kept', !replacesQueued({ t: 'react', id, e: '👍' }, { t: 'react', id: 'other', e: '👍' }));
check('react never replaces an edit or delete', !replacesQueued({ t: 'react', id, e: '👍' }, { t: 'edit', id, text: 'x' }) && !replacesQueued({ t: 'react', id, e: '👍' }, { t: 'delete', id }));
check('sync react replaces sync react for the same chat and message', replacesQueued({ t: 'sync', op: 'react', peer, id, e: '' }, { t: 'sync', op: 'react', peer, id, e: '👀' }));
check('sync react for another chat is kept', !replacesQueued({ t: 'sync', op: 'react', peer, id, e: '👍' }, { t: 'sync', op: 'react', peer: 'someone-else', id, e: '👍' }));
check('sync react and react do not replace each other', !replacesQueued({ t: 'sync', op: 'react', peer, id, e: '👍' }, { t: 'react', id, e: '👍' }) && !replacesQueued({ t: 'react', id, e: '👍' }, { t: 'sync', op: 'react', peer, id, e: '👍' }));
// Stars: a newly queued list takes in the one that still waits (starring many messages offline leaves one envelope).
{
  const st = (id: string, at: number, on = true, p = peer) => ({ p, id, at, on });
  const list = (...stars: ReturnType<typeof st>[]): Payload => ({ t: 'star', stars });
  const got = (x: Payload | null) => (x?.t === 'star' ? x.stars.map((i) => `${i.id}:${i.at}:${i.on ? 1 : 0}`).join(' ') : null);
  check('stars may replace what is queued', mayReplaceQueued(list(st('a', 1))));
  check('two stars for two messages: one list with both, the older first', got(mergeQueued(list(st('b', 2)), list(st('a', 1)))) === 'a:1:1 b:2:1');
  check('a star on and off again: one item, the last choice', got(mergeQueued(list(st('a', 2, false)), list(st('a', 1)))) === 'a:2:0');
  check('the same message in another chat is another message', got(mergeQueued(list(st('a', 2, false, other)), list(st('a', 1)))) === 'a:1:1 a:2:0');
  check('the waiting list has the newer choice (another clock): it stays', got(mergeQueued(list(st('a', 2)), list(st('a', 5, false)))) === 'a:5:0');
  const many = (n: number, from = 0) => list(...Array.from({ length: n }, (_, i) => st(`m${from + i}`, 1)));
  check('up to a full envelope they merge', mergeQueued(many(1, 500), many(MAX_STARS - 1))?.t === 'star' && (mergeQueued(many(1, 500), many(MAX_STARS - 1)) as { stars: unknown[] }).stars.length === MAX_STARS);
  check('more than one envelope holds: not merged, the older goes as queued', mergeQueued(many(1, 500), many(MAX_STARS)) === null && mergeQueued(many(MAX_STARS, 500), many(MAX_STARS)) === null);
  check('a list never merges with anything else, nor replaces it', mergeQueued(list(st('a', 1)), { t: 'react', id, e: '👍' }) === null && mergeQueued({ t: 'react', id, e: '👍' }, list(st('a', 1))) === null && mergeQueued(list(st('a', 1)), undefined) === null && !replacesQueued(list(st('a', 2)), list(st('a', 1))));
}
check('only reactions replace: an edit never does', !replacesQueued({ t: 'edit', id, text: 'b' }, { t: 'edit', id, text: 'a' }));
check('a missing older payload is not replaced', !replacesQueued({ t: 'react', id, e: '👍' }, undefined));

// A device's name: only the newest of its kind (typed, or the device's own) waits for my inbox.
{
  const dev = 'd'.repeat(22);
  const dn = (name: string, auto: boolean, d = dev) => ({ t: 'sync' as const, op: 'devname' as const, peer, dev: d, name, auto, at: 5 });
  check('a newer name for a device replaces an unsent older one', mayReplaceQueued(dn('B', false)) && replacesQueued(dn('B', false), dn('A', false)) && replacesQueued(dn('Edge on Windows', true), dn('Chrome on Windows', true)));
  check('a typed name and the device\'s own name do not replace each other', !replacesQueued(dn('B', false), dn('Chrome on Windows', true)) && !replacesQueued(dn('Chrome on Windows', true), dn('B', false)));
  check('a name for another device is kept', !replacesQueued(dn('B', false), dn('A', false, 'e'.repeat(22))));
  check('a device name replaces nothing else', !replacesQueued(dn('B', false), { t: 'sync', op: 'react', peer, id, e: '👍' }) && !replacesQueued({ t: 'sync', op: 'react', peer, id, e: '👍' }, dn('B', false)));
}

// My profile photo: only the newest one waits for an inbox (the caller matches the inbox).
const photo = (at: number, img = 'AAAA') => ({ t: 'avatar' as const, at, img });
check('a newer profile photo replaces one still waiting', replacesQueued(photo(2), photo(1)));
check('taking the photo away replaces it too', replacesQueued(photo(3, ''), photo(2)));
check('a profile photo replaces nothing else, and nothing else replaces it', !replacesQueued(photo(2), { t: 'react', id, e: '👍' }) && !replacesQueued({ t: 'react', id, e: '👍' }, photo(1)) && !replacesQueued(photo(2), { t: 'edit', id, text: 'x' }));
check('what may replace a waiting entry: reactions, their sync copies, profile photos', mayReplaceQueued(photo(1)) && mayReplaceQueued({ t: 'react', id, e: '' }) && mayReplaceQueued({ t: 'sync', op: 'react', peer, id, e: '' }) && !mayReplaceQueued({ t: 'edit', id, text: 'x' }) && !mayReplaceQueued({ t: 'delete', id }));

// ---------- trying again ----------
// Waiting for someone's keys is not a failure: only no network and a busy or full inbox are.
check('"no keys there" waits for keys', waitsForKeys({ retryable: true, status: 404 }));
check('no network, 429, 5xx, 507 and 410 do not', [0, 429, 500, 503, 507, 410].every((status) => !waitsForKeys({ retryable: true, status })));
check('a 404 that is final is not waiting', !waitsForKeys({ retryable: false, status: 404 }));
// Not sent because the server asked to leave that inbox alone until a time: it waits, nothing failed.
check('held back until a time is waiting, not a failure', waitsForKeys({ retryable: true, status: 503, until: Date.now() + 3600_000 }));
check('a busy server without such a time is a failure as before', !waitsForKeys({ retryable: true, status: 503, until: 0 }) && !waitsForKeys({ retryable: true, status: 503 }));
{
  // An outbox with nothing but held entries: looked at once a minute (no request: lib/clock.ts), and the delay stays short.
  const held = { retryable: true, status: 503, until: Date.now() + 3600_000 };
  let delay = RETRY_MAX_MS;
  let ok = true;
  for (let i = 0; i < 20; i++) {
    const n = nextRetry(3, !waitsForKeys(held), delay);
    ok &&= n.wait === WAIT_LOOK_MS && n.delay === RETRY_MIN_MS;
    delay = n.delay;
  }
  check('held entries never raise the delay: a failure to another inbox is retried in 5 s', ok && nextRetry(4, true, delay).wait === RETRY_MIN_MS);
  // And a flush goes to held inboxes last, like to those without keys.
  const a = 'A'.repeat(43);
  const h = 'H'.repeat(43);
  const order = waitingLast([messageKey(h, 'm1'), messageKey(a, 'm2'), ctrlKey(h, 'c3'), messageKey(a, 'm4')], (p) => p === h);
  check('a held inbox comes last in a flush', order.join('|') === [messageKey(a, 'm2'), messageKey(a, 'm4'), messageKey(h, 'm1'), ctrlKey(h, 'c3')].join('|'));
}

check('nothing queued: no retry, and the delay is short again', JSON.stringify([nextRetry(0, false, RETRY_MAX_MS).wait, nextRetry(0, true, RETRY_MAX_MS).delay]) === JSON.stringify([null, RETRY_MIN_MS]));
{
  // A failure that passes backs off: 5 s, 10, 20, 40, then a minute.
  let delay = RETRY_MIN_MS;
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    const n = nextRetry(3, true, delay);
    waits.push(n.wait!);
    delay = n.delay;
  }
  check('a send that failed for now is retried after 5 s, doubling to a minute', waits.join() === '5000,10000,20000,40000,60000,60000');
  // Entries that only wait for keys never raise the delay, however long they sit there.
  let d = RETRY_MIN_MS;
  let ok = true;
  for (let i = 0; i < 50; i++) {
    const n = nextRetry(4, false, d);
    ok &&= n.wait === WAIT_LOOK_MS && n.delay === RETRY_MIN_MS;
    d = n.delay;
  }
  check('only waiting entries left: looked at once a minute, the delay stays short', ok);
  check('so a failure after a long wait for keys is retried in 5 s', nextRetry(5, true, d).wait === RETRY_MIN_MS);
  // After failures, a flush where nothing failed (only waiting entries are left) ends the backoff.
  const after = nextRetry(2, false, RETRY_MAX_MS);
  check('the backoff ends once nothing fails any more', after.delay === RETRY_MIN_MS && nextRetry(2, true, after.delay).wait === RETRY_MIN_MS);
  check('each outcome says why (for the log)', new Set([nextRetry(0, false, d).why, nextRetry(1, true, d).why, nextRetry(1, false, d).why]).size === 3);
}

{
  // A flush goes to inboxes that wait for keys last; the order per inbox stays.
  const a = 'A'.repeat(43);
  const b = 'B'.repeat(43);
  const w = 'W'.repeat(43);
  const keys = [ctrlKey(w, 'p1'), messageKey(a, 'm1'), messageKey(w, 'm2'), receiptKey(b, 'read', ['x']), ctrlKey(w, 'p3'), groupKey(gid, 'g1', w), groupKey(gid, 'g1', a), messageKey(a, 'm4')];
  const order = waitingLast(keys, (p) => p === w);
  check('everyone else first, in the order queued', order.slice(0, 4).join('|') === [messageKey(a, 'm1'), receiptKey(b, 'read', ['x']), groupKey(gid, 'g1', a), messageKey(a, 'm4')].join('|'));
  check('then the waiting inbox, its own entries still in order (a group copy counts by its member)', order.slice(4).join('|') === [ctrlKey(w, 'p1'), messageKey(w, 'm2'), ctrlKey(w, 'p3'), groupKey(gid, 'g1', w)].join('|'));
  check('nobody waits: the outbox as it is', waitingLast(keys, () => false) === keys);
  check('nothing is lost or doubled, and a key that cannot be read stays where it is', waitingLast(['', ...keys], (p) => p === w).length === keys.length + 1 && waitingLast(['', ...keys], (p) => p === w)[0] === '');
}

// ---------- lanes ----------
// What goes to my own inbox is flushed in its own lane, side by side with everything else.
{
  const me = 'M'.repeat(43);
  const a = 'A'.repeat(43);
  const b = 'B'.repeat(43);
  check('for my own inbox: the own lane, whatever the entry is', [ctrlKey(me, 'c1'), messageKey(me, 'm1'), receiptKey(me, 'read', ['x']), receiptKey(me, 'read', ['x'], gid), groupKey(gid, 'g1', me)].every((k) => laneOf(k, me) === 'own'));
  check('for anyone else: the lane for peers', [ctrlKey(a, 'c1'), messageKey(a, 'm1'), receiptKey(a, 'delivered', ['x']), receiptKey(a, 'read', ['x'], gid)].every((k) => laneOf(k, me) === 'peers'));
  check('a group copy counts by its member (its file may be uploaded to my inbox, the copy is not for it)', laneOf(groupKey(gid, 'g1', a), me) === 'peers' && laneOf(groupKey(gid, 'g1', b), me) === 'peers');
  check('a key that cannot be read goes with the peers (one lane drops it)', laneOf('', me) === 'peers' && laneOf('ctrl', me) === 'peers' && laneOf(`rcpt ${me} soon x`, me) === 'peers');
  check('a chat about me in someone else\'s inbox is theirs: only the inbox counts', laneOf(ctrlKey(a, me), me) === 'peers' && laneOf(groupKey(me.slice(0, 22), 'g1', a), me) === 'peers');
  const mixed = [ctrlKey(me, 's1'), messageKey(a, 'm1'), ctrlKey(me, 's2'), ctrlKey(a, 'e1'), messageKey(b, 'm2'), ctrlKey(me, 's3')];
  check('each lane keeps the order queued', laneKeys(mixed, 'own', me).join('|') === [ctrlKey(me, 's1'), ctrlKey(me, 's2'), ctrlKey(me, 's3')].join('|') && laneKeys(mixed, 'peers', me).join('|') === [messageKey(a, 'm1'), ctrlKey(a, 'e1'), messageKey(b, 'm2')].join('|'));
  check('every entry is in exactly one lane', LANES.length === 2 && LANES.reduce((n, l) => n + laneKeys(['', ...mixed], l, me).length, 0) === mixed.length + 1);

  // The flush itself, with an outbox in memory and a fake inbox: my own inbox
  // answers late (the server holds a copy until my other devices have it).
  type Fail = SendFailure & { message: string };
  const fail = (retryable: boolean, status: number, until = 0): Fail => ({ retryable, status, until, message: 'no' });
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const world = (o: {
    box: string[];
    /** How long my own inbox takes to answer. */
    selfMs?: number;
    /** What an inbox answers (default: sent). */
    answer?: (peer: string, key: string) => Fail | null;
    /** An entry that waits for another one to have left the outbox. */
    after?: Record<string, string>;
    /** What making an entry ready throws. */
    thrown?: (key: string) => unknown;
  }) => {
    const t0 = Date.now();
    const w = {
      box: [...o.box],
      /** Each request: to whom, what, and when it was handed over. */
      sends: [] as { peer: string; keys: string[]; at: number }[],
      /** When each entry was done (sent and out of the outbox). */
      done: {} as Record<string, number>,
      refused: [] as string[],
      ends: { own: [] as { had: number; failed: boolean }[], peers: [] as { had: number; failed: boolean }[] },
      st: { own: { flushing: false, again: false }, peers: { flushing: false, again: false } } as Record<Lane, LaneState>,
      deps: (lane: Lane): FlushDeps<string, Fail> => ({
        keys: async () => laneKeys(w.box, lane, me),
        prepare: async (key) => {
          const t = o.thrown?.(key);
          if (t) throw t;
          const wait = o.after?.[key];
          if (wait && w.box.includes(wait)) return null;
          const drop = async () => {
            w.box = w.box.filter((k) => k !== key);
          };
          return {
            peer: parseOutboxKey(key)!.peer,
            out: key,
            done: async () => {
              await drop();
              w.done[key] = Date.now() - t0;
            },
            failed: drop,
          };
        },
        sendMany: async (peer, outs) => {
          w.sends.push({ peer, keys: outs, at: Date.now() - t0 });
          if (peer === me && o.selfMs) await sleep(o.selfMs);
          return outs.map((k) => o.answer?.(peer, k) ?? null);
        },
        toError: (e) => (e && typeof e === 'object' && 'retryable' in e ? (e as Fail) : fail(true, 0)),
        refused: async (key) => {
          w.refused.push(key);
          w.box = w.box.filter((k) => k !== key);
        },
        maxBatch: 20,
        ...(lane === 'peers' ? { sent: () => void w.flush('own') } : {}),
      }),
      flush: (lane: Lane) => flushLane(w.st[lane], w.deps(lane), (r) => w.ends[lane].push(r)),
    };
    return w;
  };

  {
    // My own inbox holds its answer for 300 ms; a message and an edit for someone else are queued behind the copy.
    const sync = ctrlKey(me, 's1');
    const w = world({ box: [sync, messageKey(a, 'm1'), ctrlKey(a, 'e1'), messageKey(b, 'm2')], selfMs: 300 });
    const own = w.flush('own');
    const t0 = Date.now();
    await w.flush('peers');
    const peersMs = Date.now() - t0;
    check('a held copy for my own inbox does not delay a send to a peer', peersMs < 150 && w.done[messageKey(a, 'm1')] < 150 && w.done[messageKey(b, 'm2')] < 150 && w.done[sync] === undefined && w.box.join() === sync);
    check('a peer\'s neighbouring entries still go in one request, in the order queued', w.sends.filter((s) => s.peer === a).length === 1 && w.sends.find((s) => s.peer === a)!.keys.join('|') === [messageKey(a, 'm1'), ctrlKey(a, 'e1')].join('|'));
    await own;
    check('the held copy is done once my inbox answers', w.done[sync] >= 280 && w.box.length === 0);
    check('each lane says how its flush ended', w.ends.peers.length === 1 && w.ends.peers[0].had === 3 && !w.ends.peers[0].failed && w.ends.own.length >= 1 && w.ends.own[0].had === 1 && !w.ends.own[0].failed);
  }
  {
    // One flush per lane at a time; asked again while it runs, it goes round once more.
    const w = world({ box: [ctrlKey(me, 's1'), ctrlKey(me, 's2')], selfMs: 60 });
    const first = w.flush('own');
    await sleep(10);
    w.box.push(ctrlKey(me, 's3'), messageKey(a, 'm1'));
    const t0 = Date.now();
    await w.flush('own'); // returns at once: the running flush takes it along
    check('a second flush of a running lane returns at once', Date.now() - t0 < 40 && w.st.own.again && w.st.own.flushing);
    await first;
    const mine = w.sends.filter((s) => s.peer === me).map((s) => s.keys.join('|'));
    check('what was queued meanwhile leaves in the next round, the lane\'s order kept', mine.join(' / ') === `${ctrlKey(me, 's1')}|${ctrlKey(me, 's2')} / ${ctrlKey(me, 's3')}` && !w.st.own.flushing && !w.st.own.again);
    check('one flush, one end; the other lane\'s entry is not touched', w.ends.own.length === 1 && w.ends.own[0].had === 2 && w.box.join() === messageKey(a, 'm1'));
  }
  {
    // The copy of a message for my other devices waits until the message itself has left: the peers' lane wakes mine.
    const copy = ctrlKey(me, 's1');
    const w = world({ box: [messageKey(a, 'm1'), copy], after: { [copy]: messageKey(a, 'm1') } });
    await Promise.all([w.flush('own'), w.flush('peers')]);
    await sleep(20);
    check('a copy that waits for its message goes right after it, without a retry timer', w.box.length === 0 && w.done[copy] >= w.done[messageKey(a, 'm1')] && w.sends.map((s) => s.peer).join() === [a, me].join());
  }
  {
    // My inbox says "later": that is the own lane's failure only.
    const w = world({ box: [ctrlKey(me, 's1'), messageKey(a, 'm1'), ctrlKey(me, 's2')], answer: (p) => (p === me ? fail(true, 503) : null) });
    await Promise.all([w.flush('own'), w.flush('peers')]);
    await sleep(20);
    check('a busy inbox of mine fails its own lane, not the peers\' (their retries stay short)', w.ends.own.every((r) => r.failed) && w.ends.peers.every((r) => !r.failed) && w.box.join('|') === [ctrlKey(me, 's1'), ctrlKey(me, 's2')].join('|'));
    // Held until a time (nothing was sent), or no keys: waiting, not a failure, in either lane.
    const h = world({ box: [ctrlKey(me, 's1'), messageKey(a, 'm1'), messageKey(b, 'm2')], answer: (p) => (p === me ? fail(true, 503, Date.now() + 60_000) : p === a ? fail(true, 404) : null) });
    await Promise.all([h.flush('own'), h.flush('peers')]);
    await sleep(20);
    check('held or without keys: it waits, no lane counts a failure, the others get theirs', h.ends.own.every((r) => !r.failed) && h.ends.peers.every((r) => !r.failed) && h.box.join('|') === [ctrlKey(me, 's1'), messageKey(a, 'm1')].join('|'));
  }
  {
    // No network stops a lane where it is (the rest is not tried), and says "failed".
    const w = world({ box: [messageKey(a, 'm1'), messageKey(b, 'm2')], answer: () => fail(true, 0) });
    w.st.peers.again = false;
    await w.flush('peers');
    check('no network: the lane stops at the first request and counts a failure', w.sends.length === 1 && w.ends.peers[0].failed && w.box.length === 2);
    // Refused for good: only that entry fails, the next ones go.
    const r = world({ box: [messageKey(a, 'm1'), messageKey(a, 'm2'), messageKey(b, 'm3')], answer: (_p, k) => (k === messageKey(a, 'm1') ? fail(false, 403) : null) });
    await r.flush('peers');
    check('refused for good: that entry leaves, nothing counts as failed for now', r.box.length === 0 && !r.ends.peers[0].failed && r.done[messageKey(a, 'm2')] !== undefined && r.done[messageKey(a, 'm1')] === undefined);
  }
  {
    // A group message whose file can't be uploaded now (my inbox said "later"): its other copies wait too, the members' other entries go.
    const g1a = groupKey(gid, 'g1', a);
    const g1b = groupKey(gid, 'g1', b);
    const w = world({ box: [g1a, g1b, messageKey(a, 'm1'), groupKey(gid, 'g2', b)], thrown: (k) => (k === g1a || k === g1b ? fail(true, 503) : null) });
    let tried = 0;
    const d = w.deps('peers');
    const prepare = d.prepare;
    d.prepare = (k) => (tried++, prepare(k));
    const res = await flushPass(d);
    check('a group message stuck on its upload: its other copies are not even tried, the members still get the rest', tried === 3 && res.failed && !res.stopped && w.box.join('|') === [g1a, g1b].join('|'));
    // The upload held until a time: waiting, not a failure.
    const h = world({ box: [g1a, messageKey(a, 'm1')], thrown: (k) => (k === g1a ? fail(true, 503, Date.now() + 60_000) : null) });
    const hr = await flushPass(h.deps('peers'));
    check('an upload the server asked to hold: no failure, and the member is not skipped for it', !hr.failed && h.box.join() === g1a);
    // Something that failed for good while being made ready, and something unknown that broke.
    const x = world({ box: [messageKey(a, 'm1'), messageKey(b, 'm2')], thrown: (k) => (k === messageKey(a, 'm1') ? fail(false, 0) : null) });
    const xr = await flushPass(x.deps('peers'));
    const y = world({ box: [messageKey(a, 'm1'), messageKey(b, 'm2')], thrown: (k) => (k === messageKey(a, 'm1') ? new Error('boom') : null) });
    const yr = await flushPass(y.deps('peers'));
    check('made ready and refused for good: told and dropped, the next goes; an unknown error stops the pass as a failure', x.refused.join() === messageKey(a, 'm1') && x.box.length === 0 && !xr.failed && yr.failed && yr.stopped && y.box.length === 2 && y.sends.length === 0);
  }
}

// ---------- Deleted or edited while it was on its way ----------
{
  const me = 'M'.repeat(43);
  const a = 'A'.repeat(43);
  const b = 'B'.repeat(43);
  type Fail = SendFailure & { message: string };
  const fail = (retryable: boolean, status: number, until = 0): Fail => ({ retryable, status, until, message: 'no' });
  /** A small outbox: each entry is made ready, asked once more right before its request (`leaving`), then sent. */
  const run = async (box: string[], leaving: (key: string) => string | null, answer: (peer: string, out: string) => Fail | null = () => null) => {
    const w = { box: [...box], log: [] as string[] };
    const drop = (key: string) => void (w.box = w.box.filter((k) => k !== key));
    const res = await flushPass<string, Fail>({
      keys: async () => laneKeys(w.box, 'peers', me),
      prepare: async (key) => {
        w.log.push(`ready ${key}`);
        return {
          peer: parseOutboxKey(key)!.peer,
          out: key,
          leaving: async () => {
            w.log.push(`leaving ${key}`);
            const now = leaving(key);
            if (now === null) drop(key);
            return now;
          },
          unsent: async () => void w.log.push(`unsent ${key}`),
          done: async () => drop(key),
          failed: async () => {
            w.log.push(`failed ${key}`);
            drop(key);
          },
        };
      },
      sendMany: async (peer, outs) => {
        w.log.push(`send ${outs.join(',')}`);
        return outs.map((o) => answer(peer, o));
      },
      toError: (e) => (e && typeof e === 'object' && 'retryable' in e ? (e as Fail) : fail(true, 0)),
      refused: async (key) => drop(key),
      maxBatch: 20,
    });
    return { ...w, res };
  };
  const m1 = messageKey(a, 'm1');
  const m2 = messageKey(a, 'm2');
  const m3 = messageKey(b, 'm3');

  // Two photos for one inbox: the first is made ready, then the second uploads for a while. The first is deleted meanwhile.
  const del = await run([m1, m2, m3], (k) => (k === m1 ? null : k));
  check('deleted while the batch waited: it is not sent, the rest is', del.log.filter((l) => l.startsWith('send')).join(' / ') === `send ${m2} / send ${m3}` && del.box.length === 0);
  check('each entry is asked once more after all of its batch are ready, right before the request', del.log.join(' / ') === [`ready ${m1}`, `ready ${m2}`, `leaving ${m1}`, `leaving ${m2}`, `send ${m2}`, `ready ${m3}`, `leaving ${m3}`, `send ${m3}`].join(' / '));
  const all = await run([m1, m2], () => null);
  check('all of a batch deleted: no request at all', !all.log.some((l) => l.startsWith('send')) && all.box.length === 0 && !all.res.failed && !all.res.stopped);
  // A caption edited while the photo behind it uploaded: what goes is what the row says now.
  const edit = await run([m1, m2], (k) => (k === m1 ? `${m1}*` : k));
  check('edited while the batch waited: the new text goes', edit.log.includes(`send ${m1}*,${m2}`) && edit.box.length === 0);
  // The last look failed for good (a view-once message whose content is gone): only that entry fails.
  const gone = await run([m1, m2], (k) => {
    if (k === m1) throw fail(false, 0);
    return k;
  });
  check('the last look refuses one entry: it fails, the rest goes', gone.log.includes(`failed ${m1}`) && gone.log.includes(`send ${m2}`) && gone.box.length === 0 && !gone.res.failed);
  // "A request was started" is taken back when nothing was sent: no keys, or the server asked to wait. Not for a busy inbox or no network.
  const keys = await run([m1], (k) => k, () => fail(true, 404));
  const held = await run([m1], (k) => k, () => fail(true, 503, Date.now() + 60_000));
  const busy = await run([m1], (k) => k, () => fail(true, 503));
  const off = await run([m1], (k) => k, () => fail(true, 0));
  const ok = await run([m1], (k) => k);
  check('no keys, or told to wait: the entry stays and is marked as not sent', keys.log.includes(`unsent ${m1}`) && held.log.includes(`unsent ${m1}`) && keys.box.join() === m1 && held.box.join() === m1);
  check('a busy inbox, no network, or sent: it may have left, the mark stays', ![busy, off, ok].some((w) => w.log.some((l) => l.startsWith('unsent'))) && busy.box.join() === m1 && off.box.join() === m1 && ok.box.length === 0);

  // Who gets the `delete` (or the `edit`) of a message of mine: whoever has it or may have it.
  check('1:1: sent, delivered and read have left; sending and failed have not', mayHaveLeft({ status: 'sent' }) && mayHaveLeft({ status: 'delivered' }) && mayHaveLeft({ status: 'read' }) && !mayHaveLeft({ status: 'sending' }) && !mayHaveLeft({ status: 'failed' }));
  check('1:1: still sending, but a request with it was started: it may have left', mayHaveLeft({ status: 'sending', tried: true }) && mayHaveLeft({ status: 'failed', tried: true }));
  const mem = { [a]: { st: 'sent' }, [b]: { st: 'sending' }, [me]: { st: 'sending', tried: true as const }, x: { st: 'failed' } };
  check('group: the members it was sent to, and those a request was started for', mayHaveCopy(mem).join() === [a, me].join() && mayHaveCopy(undefined).length === 0 && mayHaveCopy({ [b]: { st: 'sending' } }).length === 0);
}

console.log(failures === 0 ? '\nAll outbox checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
