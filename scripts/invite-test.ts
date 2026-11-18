// Unit test for one-link invites: fragment parsing, proof, hello payload.
// Run: node scripts/invite-test.ts

import {
  contactFragment,
  decodePayload,
  encodePayload,
  inviteFragment,
  inviteProof,
  inviteRedeem,
  parseFragment,
  toB64url,
  utf8,
} from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const token = 'i4_XLGKbVdnqI0QyDRm81A';
const pub = 'iqfe_1cXrlbplbPKGt7Ib1mhE8ocdp9cNhCztgIm6TA';

check('invite link without inviter rejected', parseFragment(`#invite=${token}`) === null);

const neu = parseFragment(`#${inviteFragment(token, pub, 'Tester')}`);
check(
  'new invite link carries the inviter',
  neu?.kind === 'invite' && neu.token === token && neu.inviter?.pub === pub && neu.inviter.name === 'Tester',
);

check('broken contact part rejected', parseFragment(`#invite=${token}&c=nonsense`) === null);
check('bad token rejected', parseFragment(`#invite=short&${contactFragment(pub, 'X')}`) === null);

const p1 = await inviteProof(token);
const p2 = await inviteProof(token);
const serverHash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
check('proof is stable', p1 === p2 && /^[A-Za-z0-9_-]{43}$/.test(p1));
check('proof differs from the hash the server stores', p1 !== serverHash);
check('different token, different proof', p1 !== (await inviteProof('AAAAAAAAAAAAAAAAAAAAAA')));
const redeem = await inviteRedeem(token);
check('server-side redeem value is not the token', redeem !== token && /^[A-Za-z0-9_-]{43}$/.test(redeem));
check('redeem value is not the proof (server cannot forge a hello)', redeem !== p1);

const hello = decodePayload(encodePayload({ t: 'hello', name: '  Newbie  ', inv: p1 }));
check('hello round-trips (name cleaned)', hello?.t === 'hello' && hello.name === 'Newbie' && hello.inv === p1);
check('hello with bad proof rejected', decodePayload(utf8(JSON.stringify({ t: 'hello', name: 'x', inv: 'nope' }))) === null);

if (failures) {
  console.log(`${failures} invite check(s) failed.`);
  process.exit(1);
}
console.log('All invite checks passed.');
