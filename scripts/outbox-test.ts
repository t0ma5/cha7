// Unit test for web/src/lib/outbox.ts. Run: node scripts/outbox-test.ts

import { countQueued, ctrlKey, groupKey, messageKey, parseOutboxKey, receiptKey, replacesQueued } from '../web/src/lib/outbox.ts';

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

console.log(failures === 0 ? '\nAll outbox checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
