// Unit test for web/src/lib/outbox.ts. Run: node scripts/outbox-test.ts

import {
  RETRY_MAX_MS, RETRY_MIN_MS, WAIT_LOOK_MS, countQueued, countQueuedBy, ctrlKey, groupKey, mayReplaceQueued, messageKey, nextRetry, parseOutboxKey, receiptKey, replacesQueued, waitingLast, waitsForKeys,
} from '../web/src/lib/outbox.ts';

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

console.log(failures === 0 ? '\nAll outbox checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
