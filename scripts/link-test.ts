// Unit test for the device-link history trim (web/src/lib/link.ts). Run: node scripts/link-test.ts

import { newestThatFit } from '../web/src/lib/link.ts';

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

console.log(failures === 0 ? '\nAll link checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
