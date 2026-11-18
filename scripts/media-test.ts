// Unit test for stripId3 (web/src/lib/media.ts). Run: node scripts/media-test.ts

import { stripId3 } from '../web/src/lib/media.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const audio = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8]); // pretend MPEG frames
// ID3v2.4 tag with a 20-byte body (syncsafe size), "Artist" somewhere in it
const body = new TextEncoder().encode('TPE1....Secret Artist'.padEnd(20, '.').slice(0, 20));
const v2 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 20, ...body]);
const v1 = new Uint8Array(128);
v1.set([0x54, 0x41, 0x47]); // "TAG"
v1.set(new TextEncoder().encode('Secret Title'), 3);
const file = new Blob([v2, audio, v1], { type: 'audio/mpeg' });

const out = new Uint8Array(await (await stripId3(file)).arrayBuffer());
check('ID3v2 and ID3v1 removed, audio kept', out.length === audio.length && out.every((x, i) => x === audio[i]));
check('no tag text left', !new TextDecoder().decode(out).includes('Secret'));
const plain = new Blob([audio], { type: 'audio/mpeg' });
check('untagged mp3 unchanged', (await stripId3(plain)) === plain);
const ogg = new Blob([v2, audio], { type: 'audio/ogg' });
check('other formats untouched', (await stripId3(ogg)) === ogg);

if (failures) {
  console.log(`${failures} media check(s) failed.`);
  process.exit(1);
}
console.log('All media checks passed.');
