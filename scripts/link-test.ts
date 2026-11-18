// Unit test for the device-link history trim (web/src/lib/link.ts). Run: node scripts/link-test.ts

import { gunzip, gzip, newestThatFit, packBundle } from '../web/src/lib/link.ts';
import { randomBytes, toB64url } from '../shared/src/index.ts';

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

console.log(failures === 0 ? '\nAll link checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
