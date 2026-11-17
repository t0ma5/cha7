// Unit test for web/src/lib/outbox.ts. Run: node scripts/outbox-test.ts

import { countQueued, ctrlKey, messageKey, parseOutboxKey, receiptKey } from '../web/src/lib/outbox.ts';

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

console.log(failures === 0 ? '\nAll outbox checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
