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

// The admin link: with a good secret, alone (the start page asks), or with a secret that breaks the rule.
{
  const good = 'A'.repeat(10) + 'b_c-' + '9'.repeat(8);
  const a = parseFragment(`#admin=${good}`);
  check('admin link with a good secret', a?.kind === 'bootstrap' && a.secret === good && !a.bad);
  const ask = parseFragment('#admin');
  const ask2 = parseFragment('#admin=');
  check('#admin and #admin= ask for the secret', ask?.kind === 'bootstrap' && ask.secret === '' && !ask.bad && ask2?.kind === 'bootstrap' && ask2.secret === '' && !ask2.bad);
  const short = parseFragment('#admin=ihcY:>5-Y}mJ!ihc*Y!!');
  check('a 20-character secret is too short: asked again, marked bad, never passed on', short?.kind === 'bootstrap' && short.secret === '' && short.bad === true);
  check('21 characters is too short', parseFragment('#admin=' + 'a'.repeat(21))?.kind === 'bootstrap' && (parseFragment('#admin=' + 'a'.repeat(21)) as { bad?: true }).bad === true);
  // Symbols are fine (a password generator's secret); what the browser escaped in the address is undone.
  const sym = 'Q7!x:Kp>2}mJ*ihc@Y$r^w&L(9)';
  const fromLink = parseFragment('#admin=' + sym.replace('>', '%3E').replace('^', '%5E'));
  check('symbols: a generator\'s secret works, escapes in the address undone', fromLink?.kind === 'bootstrap' && fromLink.secret === sym && !fromLink.bad);
  const spaced = parseFragment('#admin=' + 'abc def ghi jkl mno pqr stu');
  check('a space breaks the rule', spaced?.kind === 'bootstrap' && spaced.bad === true);
  const unicode = parseFragment('#admin=' + 'ä'.repeat(25));
  check('letters outside ASCII break the rule (typed differently on another keyboard)', unicode?.kind === 'bootstrap' && unicode.bad === true);
  check('another word before = is still nothing', parseFragment('#admins=' + good) === null && parseFragment('#administrator') === null);
}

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
