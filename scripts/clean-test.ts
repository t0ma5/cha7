// Unit test for what "Clean up" and the old-media clean-up may remove (web/src/lib/db.ts). Run: node --experimental-transform-types --no-warnings scripts/clean-test.ts

import type { MemberState, Message } from '../web/src/lib/db.ts';

const { cleanable, oldCleanable } = await import('../web/src/lib/db.ts');

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const ANN = 'ann';
const ME = 'me';
const row = (over: Partial<Message> = {}, media: Partial<NonNullable<Message['media']>> = {}): Message => ({
  peer: ANN, id: 'm1', out: false, kind: 'image', text: '', ts: 1, status: 'seen', ...over,
  media: { id: 'f1', key: 'k', nb: 'n', n: 1, size: 10, kind: 'image', mime: 'image/jpeg', have: true, ...media },
});
const mine = (mem: Record<string, MemberState>, uploaded = true) => row({ peer: 'group', out: true, status: 'sending', mem }, { uploaded });

check('a received file may go', cleanable(row()));
check('one that is not here, deleted or view once may not', !cleanable(row({}, { have: false })) && !cleanable(row({ deleted: true })) && !cleanable(row({ once: { k: 'image' } as unknown as Message['once'] })));
check('mine: only when it is uploaded', !cleanable(row({ out: true }, { uploaded: false })) && cleanable(row({ out: true }, { uploaded: true })));
check('a group: a member whose copy still waits keeps the file here', !cleanable(mine({ a: { st: 'sent' }, b: { st: 'sending' } })));
check('also one whose copy failed: it can be tried again', !cleanable(mine({ a: { st: 'sent' }, b: { st: 'failed' } })));
check('not when their own upload is done', cleanable(mine({ a: { st: 'sent' }, b: { st: 'sending', up: true } })));
check('everyone has it: it may go', cleanable(mine({ a: { st: 'sent' }, b: { st: 'sent' } })));

check('old media: a received file may go', oldCleanable(row(), ME));
check('old media: a starred one stays', !oldCleanable(row({ starred: 5 } as Partial<Message>), ME));
check('old media: my notes keep their files', !oldCleanable(row({ peer: ME, out: true }, { uploaded: true }), ME));
check('but Clean up in Notes, which asks, may remove them', cleanable(row({ peer: ME, out: true }, { uploaded: true })));

if (failures) {
  console.log(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All passed');
