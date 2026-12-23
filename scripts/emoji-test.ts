// Unit test for "a reaction is exactly one emoji": shared/src/emoji.ts
// (reactionOf, isReaction, firstReaction) with a table of good and hostile
// input, the payload and P2P checks built on it, and the picker's list
// (web/src/lib/emojilist.ts). The tables of emoji.ts are also compared with
// this Node's own Unicode, every code point and every joined sequence: that
// is a check of the tables, the app itself never asks. Run: node scripts/emoji-test.ts

import { MAX_REACTION_BYTES, REACTIONS, decodePayload, encodePayload, firstReaction, isReaction, reactionOf, utf8 } from '../shared/src/index.ts';
import { FLAGS, FUTURE, SINGLE, ZWJ, ZWJ_MIXED, ZWJ_TONED } from '../shared/src/emojidata.ts';
import { encodeFrame, parseFrame } from '../web/src/lib/p2pwire.ts';
import { EMOJI_GROUPS } from '../web/src/lib/emojilist.ts';
import { RECENT_MAX, cleanRecent, pushRecent } from '../web/src/lib/reactpick.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const S = (...cps: number[]) => String.fromCodePoint(...cps);
const hex = (s: string) => [...s].map((c) => c.codePointAt(0)!.toString(16)).join(' ');
const VS = 0xfe0f;
const ZW = 0x200d;
const T = 0x1f3fd; // a skin tone
const T2 = 0x1f3ff;

// ---------- good: taken as they are ----------
const GOOD: [string, string][] = [
  ['thumbs up', S(0x1f44d)],
  ['red heart, with its U+FE0F', S(0x2764, VS)],
  ['a face', S(0x1f605)],
  ['one from 2020', S(0x1f972)],
  ['one of Unicode 16', S(0x1fae9)],
  ['one of Unicode 17', S(0x1fae8 + 2)],
  ['a skin tone', S(0x1f44d, T)],
  ['a skin tone on a text-style hand', S(0x261d, T)],
  ['a flag', S(0x1f1eb, 0x1f1ee)],
  ['another flag', S(0x1f1f9, 0x1f1fc)],
  ['the flag of Scotland', S(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f)],
  ['a keycap', S(0x31, VS, 0x20e3)],
  ['the # keycap', S(0x23, VS, 0x20e3)],
  ['a family of three', S(0x1f468, ZW, 0x1f469, ZW, 0x1f467)],
  ['a family of four', S(0x1f468, ZW, 0x1f469, ZW, 0x1f467, ZW, 0x1f466)],
  ['an astronaut', S(0x1f9d1, ZW, 0x1f680)],
  ['an astronaut with a skin tone', S(0x1f9d1, T, ZW, 0x1f680)],
  ['a woman judge', S(0x1f469, ZW, 0x2696, VS)],
  ['the rainbow flag', S(0x1f3f3, VS, ZW, 0x1f308)],
  ['the pirate flag', S(0x1f3f4, ZW, 0x2620, VS)],
  ['a heart on fire', S(0x2764, VS, ZW, 0x1f525)],
  ['a kiss, two skin tones', S(0x1f469, T, ZW, 0x2764, VS, ZW, 0x1f48b, ZW, 0x1f468, T2)],
  ['two people holding hands, two skin tones', S(0x1f9d1, T, ZW, 0x1f91d, ZW, 0x1f9d1, T2)],
  ['a handshake of two skin tones', S(0x1faf1, T, ZW, 0x1faf2, T2)],
  ['a woman and a man holding hands, two skin tones', S(0x1f469, T, ZW, 0x1f91d, ZW, 0x1f468, T2)],
  ['a person running to the right', S(0x1f3c3, ZW, 0x27a1, VS)],
  ['a woman running to the right, with a skin tone', S(0x1f3c3, T, ZW, 0x2640, VS, ZW, 0x27a1, VS)],
  ['the copyright sign as an emoji', S(0xa9, VS)],
  ['a coffee', S(0x2615)],
  ['a black cat', S(0x1f408, ZW, 0x2b1b)],
];
for (const [name, e] of GOOD) check(`good: ${name}`, reactionOf(e) === e && isReaction(e), `${hex(e)} -> ${reactionOf(e) === null ? 'null' : hex(reactionOf(e)!)}`);
check('good: the six of the menu are in their one spelling', REACTIONS.every((e) => reactionOf(e) === e));
check("'' is a reaction taken back for isReaction, and no emoji for reactionOf", isReaction('') && reactionOf('') === null);

// ---------- one spelling ----------
const SAME: [string, string, string][] = [
  ['a heart without U+FE0F is the heart with it', S(0x2764), S(0x2764, VS)],
  ['a keycap without U+FE0F', S(0x31, 0x20e3), S(0x31, VS, 0x20e3)],
  ['U+FE0F after an emoji that needs none is dropped', S(0x1f44d, VS), S(0x1f44d)],
  ['the rainbow flag without U+FE0F', S(0x1f3f3, ZW, 0x1f308), S(0x1f3f3, VS, ZW, 0x1f308)],
  ['a judge without U+FE0F', S(0x1f469, ZW, 0x2696), S(0x1f469, ZW, 0x2696, VS)],
  ['a kiss without U+FE0F', S(0x1f469, ZW, 0x2764, ZW, 0x1f48b, ZW, 0x1f468), S(0x1f469, ZW, 0x2764, VS, ZW, 0x1f48b, ZW, 0x1f468)],
  ['the sun without U+FE0F', S(0x2600), S(0x2600, VS)],
];
for (const [name, from, to] of SAME) check(`spelling: ${name}`, reactionOf(from) === to && !isReaction(from) && isReaction(to), hex(reactionOf(from) ?? ''));

// ---------- hostile: refused ----------
const BAD: [string, unknown][] = [
  ['a letter', 'a'],
  ['a word', 'ok'],
  ['a digit', '1'],
  ['a digit with U+FE0F and no keycap', S(0x31, VS)],
  ['a keycap on a letter', S(0x61, VS, 0x20e3)],
  ['a keycap alone', S(0x20e3)],
  ['a keycap with two U+FE0F', S(0x31, VS, VS, 0x20e3)],
  ['a space', ' '],
  ['an emoji and a space', S(0x1f44d) + ' '],
  ['a space and an emoji', ' ' + S(0x1f44d)],
  ['two emoji', S(0x1f44d, 0x1f44d)],
  ['two hearts', S(0x2764, VS, 0x2764, VS)],
  ['an emoji and a letter', S(0x1f44d) + 'a'],
  ['a lone skin tone', S(T)],
  ['two skin tones on one hand', S(0x1f44d, T, T)],
  ['a skin tone on a face that takes none', S(0x1f605, T)],
  ['a skin tone and U+FE0F', S(0x261d, VS, T)],
  ['a lone joiner', S(ZW)],
  ['a joiner at the end', S(0x1f44d, ZW)],
  ['a joiner at the start', S(ZW, 0x1f44d)],
  ['two joiners', S(0x1f468, ZW, ZW, 0x1f469)],
  ['two emoji glued that are no sequence', S(0x1f355, ZW, 0x1f354)],
  ['a family of five', S(0x1f468, ZW, 0x1f469, ZW, 0x1f467, ZW, 0x1f466, ZW, 0x1f466)],
  ['a long chain of joined people', Array(9).fill(S(0x1f468)).join(S(ZW))],
  ['a family with one skin tone only', S(0x1f9d1, T, ZW, 0x1f91d, ZW, 0x1f9d1)],
  ['a handshake of one skin tone (it is one code point with a tone)', S(0x1faf1, T, ZW, 0x1faf2, T)],
  ['a handshake of two hands without skin tones', S(0x1faf1, ZW, 0x1faf2)],
  ['a skin tone on a sequence that has none', S(0x1f468, T, ZW, 0x1f469, ZW, 0x1f467)],
  ['a lone U+FE0F', S(VS)],
  ['two U+FE0F', S(0x2764, VS, VS)],
  ['the text selector U+FE0E', S(0x2764, 0xfe0e)],
  ['a lone regional letter', S(0x1f1eb)],
  ['three regional letters', S(0x1f1eb, 0x1f1ee, 0x1f1eb)],
  ['two regional letters that are no flag', S(0x1f1fd, 0x1f1fd)],
  ['two flags', S(0x1f1eb, 0x1f1ee, 0x1f1f9, 0x1f1fc)],
  ['a black flag with tags that are no flag', S(0x1f3f4, 0xe0075, 0xe0073, 0xe0074, 0xe0078, 0xe007f)],
  ['a tag flag without its end', S(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074)],
  ['tag characters on another emoji', S(0x1f44d, 0xe0067, 0xe007f)],
  ['a long tag chain', S(0x1f3f4, ...Array(30).fill(0xe0061), 0xe007f)],
  ['a zero-width space', S(0x200b)],
  ['an emoji and a zero-width space', S(0x1f44d, 0x200b)],
  ['a right-to-left override', S(0x202e)],
  ['an override before an emoji', S(0x202e, 0x1f44d)],
  ['a direction mark after an emoji', S(0x1f44d, 0x200f)],
  ['an isolate around an emoji', S(0x2066, 0x1f44d, 0x2069)],
  ['a byte order mark', S(0xfeff, 0x1f44d)],
  ['a combining accent on an emoji', S(0x1f44d, 0x301)],
  ['a pile of combining marks', S(0x2764, ...Array(12).fill(0x301))],
  ['an enclosing circle on an emoji', S(0x1f44d, 0x20dd)],
  ['a letter with a combining mark', 'e' + S(0x301)],
  ['a line break', '\n'],
  ['a NUL', S(0)],
  ['an emoji and a NUL', S(0x1f44d, 0)],
  ['half a surrogate pair', '\ud83d'],
  ['the other half', '\udc4d'],
  ['an emoji and half a pair', S(0x1f44d) + '\ud83d'],
  ['a private-use character', S(0xe000)],
  ['a CJK character', S(0x4e2d)],
  ['a fullwidth digit', S(0xff11)],
  ['a symbol that is no emoji', S(0x2605)],
  ['a currency sign', S(0x20ac)],
  ['a variation selector 17', S(0x1f44d, 0xe0100)],
  ['a number', 1],
  ['null', null],
  ['nothing', undefined],
  ['an array', [S(0x1f44d)]],
  ['an object', { e: S(0x1f44d) }],
  ['a very long text', S(0x1f44d).repeat(100000)],
  ['HTML', '<b>'],
];
for (const [name, x] of BAD) check(`refused: ${name}`, reactionOf(x) === null && !(x !== '' && isReaction(x)));
{
  // Never throws and never takes long, whatever it is handed.
  let threw = false;
  const t0 = Date.now();
  try {
    for (let i = 0; i < 2000; i++) reactionOf(S(0x1f468) + S(ZW, 0x1f468).repeat(i % 50) + S(0x301).repeat(i % 7));
    reactionOf('x'.repeat(5_000_000));
  } catch {
    threw = true;
  }
  check('hostile input never throws and is answered at once', !threw && Date.now() - t0 < 1000);
}

// ---------- the byte limit ----------
{
  let longest = '';
  const all: string[] = [];
  const tones = [0x1f3fb, 0x1f3ff];
  for (const q of [...ZWJ, ...ZWJ_TONED, ...ZWJ_MIXED]) {
    all.push(q);
    // The longest spelling: a skin tone on every part that takes one.
    const toned = q
      .split(S(ZW))
      .map((p, i) => {
        const t = S(p.codePointAt(0)!, tones[i ? 1 : 0]);
        return reactionOf(t) ? t : p;
      })
      .join(S(ZW));
    if (reactionOf(toned)) all.push(toned);
  }
  for (const e of all) if (utf8(e).length > utf8(longest).length) longest = e;
  check(`limit: the longest emoji there is (${utf8(longest).length} bytes) is under MAX_REACTION_BYTES`, utf8(longest).length <= MAX_REACTION_BYTES && reactionOf(longest) === longest, hex(longest));
  check('limit: nothing longer than the limit is looked at', reactionOf(S(0x1f44d) + ' '.repeat(MAX_REACTION_BYTES)) === null);
}

// ---------- the tables against this Node's Unicode ----------
{
  const ours = Number(/Unicode ([\d.]+)/.exec(String((await import('node:fs')).readFileSync(new URL('../shared/src/emojidata.ts', import.meta.url))))?.[1]);
  const node = Number(process.versions.unicode);
  const RGI = /^\p{RGI_Emoji}$/v;
  if (node < ours) {
    console.log(`SKIP  tables vs Node: this Node knows Unicode ${node}, the tables are ${ours}`);
  } else {
    // Every code point: an emoji exactly when the tables say so, and spelled as Unicode lists it.
    const inRuns = (c: number, runs: readonly number[]) => {
      for (let i = 0; i < runs.length; i += 2) if (c >= runs[i] && c <= runs[i + 1]) return true;
      return false;
    };
    let wrong = '';
    let taken = 0;
    for (let c = 0; c <= 0x10ffff && !wrong; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const got = reactionOf(S(c));
      const listed = inRuns(c, SINGLE);
      if ((got !== null) !== listed) wrong = `U+${c.toString(16)}: taken ${got !== null}, in the table ${listed}`;
      else if (got !== null) {
        taken++;
        if (inRuns(c, FUTURE) ? node === ours && !/^\p{Cn}$/u.test(S(c)) : !RGI.test(got)) wrong = `U+${c.toString(16)} -> ${hex(got)} is not what Unicode lists`;
      }
      // With U+FE0F and with a skin tone: only what Unicode lists, in its spelling (or a code point not assigned yet).
      for (const tail of [VS, T]) {
        const g2 = reactionOf(S(c, tail));
        if (g2 !== null && !inRuns(c, FUTURE) && !RGI.test(g2)) wrong = `U+${c.toString(16)} + U+${tail.toString(16)} -> ${hex(g2)} is not listed`;
        if (g2 === null && RGI.test(S(c, tail))) wrong = `U+${c.toString(16)} + U+${tail.toString(16)} is listed and refused`;
      }
    }
    check(`tables: every code point alone, with U+FE0F and with a skin tone agrees with Unicode ${node} (${taken} emoji)`, !wrong, wrong);

    // Flags: every pair of regional letters.
    let flags = 0;
    wrong = '';
    for (let a = 0x1f1e6; a <= 0x1f1ff; a++)
      for (let b = 0x1f1e6; b <= 0x1f1ff; b++) {
        const ok = reactionOf(S(a, b)) !== null;
        if (ok) flags++;
        if (ok !== RGI.test(S(a, b))) wrong = hex(S(a, b));
      }
    check(`tables: the ${flags} flags are the flags of Unicode ${node}`, !wrong && flags === FLAGS.length / 2, wrong);

    // Joined sequences: every one listed, in every mix of skin tones, is taken exactly when Unicode lists it.
    const ALL_T = [0, 0x1f3fb, 0x1f3fc, 0x1f3fd, 0x1f3fe, 0x1f3ff];
    let seqs = 0;
    wrong = '';
    for (const q of [...ZWJ, ...ZWJ_TONED, ...ZWJ_MIXED]) {
      const parts = q.split(S(ZW));
      const walk = (i: number, acc: string[]) => {
        if (i === parts.length) {
          const s = acc.join(S(ZW));
          const got = reactionOf(s);
          if (got !== null) seqs++;
          if ((got !== null) !== RGI.test(s) || (got !== null && got !== s)) wrong = `${hex(s)}: taken ${got !== null}, listed ${RGI.test(s)}`;
          return;
        }
        const c = parts[i].codePointAt(0)!;
        for (const t of ALL_T) {
          if (t && reactionOf(S(c, t)) === null) continue; // (no tone on a heart: refused above already)
          walk(i + 1, [...acc, t ? S(c, t) : parts[i]]);
        }
      };
      walk(0, []);
    }
    check(`tables: the ${seqs} joined sequences, with every mix of skin tones, are those of Unicode ${node}`, !wrong, wrong);
    // (Emoji 15.1 had 1468 of them; a search that missed a kind would come out well under that.)
    check('tables: no kind of joined sequence is missing', seqs >= 1468, String(seqs));
    // Any two emoji glued: a sequence only if listed (a sample: every pair of the picker's list is too many, so the first of each group with all).
    wrong = '';
    const sample = EMOJI_GROUPS.flatMap((g) => g.list.slice(0, 6));
    for (const a of sample)
      for (const g of EMOJI_GROUPS)
        for (const b of g.list) {
          const s = a + S(ZW) + b;
          if ((reactionOf(s) !== null) !== RGI.test(s)) wrong = hex(s);
        }
    check('tables: two emoji glued together are one only where Unicode lists the pair', !wrong, wrong);
  }
}

// ---------- newer than the tables ----------
{
  const future = FUTURE[0];
  check('newer: a code point not assigned yet, in a block where emoji are added, is taken', reactionOf(S(future)) === S(future));
  check('newer: with a skin tone too (it may be a hand)', reactionOf(S(future, T)) === S(future, T));
  check('newer: not glued to another emoji', reactionOf(S(future, ZW, 0x1f525)) === null && reactionOf(S(0x1f468, ZW, future)) === null);
  check('newer: not two of them', reactionOf(S(future, future)) === null);
  check('newer: nothing outside those blocks', reactionOf(S(0x1fb00)) === null && reactionOf(S(0x2fffe)) === null && reactionOf(S(0xe0001)) === null && reactionOf(S(0x1f1ad)) === null);
}

// ---------- the first emoji of a typed text ----------
check('typed: an emoji alone', firstReaction(S(0x1f525)) === S(0x1f525));
check('typed: after some letters', firstReaction('ok ' + S(0x1f525) + ' yes') === S(0x1f525));
check('typed: the first of two', firstReaction(S(0x1f525, 0x1f44d)) === S(0x1f525));
check('typed: a skin tone stays on', firstReaction('x' + S(0x1f44d, T) + 'y') === S(0x1f44d, T));
check('typed: a whole family, not its first member', firstReaction(S(0x1f468, ZW, 0x1f469, ZW, 0x1f467)) === S(0x1f468, ZW, 0x1f469, ZW, 0x1f467));
check('typed: a flag', firstReaction('from ' + S(0x1f1eb, 0x1f1ee)) === S(0x1f1eb, 0x1f1ee));
check('typed: a heart without U+FE0F gets it', firstReaction(S(0x2764)) === S(0x2764, VS));
check('typed: a keycap', firstReaction('1' + S(VS, 0x20e3)) === S(0x31, VS, 0x20e3));
check('typed: digits and letters are none', firstReaction('abc 123 #*') === null && firstReaction('') === null);
check('typed: an invisible character before the emoji is skipped, not kept', firstReaction(S(0x202e, 0x200b, 0x1f525)) === S(0x1f525));
check('typed: a long text is not walked to its end', firstReaction('x'.repeat(100000) + S(0x1f525)) === null);

// ---------- in a payload ----------
{
  const ID = 'A'.repeat(22);
  const dec = (o: unknown) => decodePayload(utf8(JSON.stringify(o)));
  const fam = S(0x1f468, ZW, 0x1f469, ZW, 0x1f467);
  const e1 = dec({ t: 'react', id: ID, e: fam });
  check('payload: any one emoji is a reaction', e1?.t === 'react' && e1.e === fam);
  const e2 = dec({ t: 'react', id: ID, e: S(0x2764) });
  check('payload: a received spelling is made the one spelling', e2?.t === 'react' && e2.e === S(0x2764, VS));
  const e3 = dec({ t: 'react', id: ID, e: '' });
  check("payload: '' still takes it back", e3?.t === 'react' && e3.e === '');
  for (const [name, x] of BAD) if (dec({ t: 'react', id: ID, e: x }) !== null) check(`payload: refused: ${name}`, false);
  check(`payload: all ${BAD.length} hostile reactions are refused`, BAD.every(([, x]) => dec({ t: 'react', id: ID, e: x }) === null));
  check('payload: no reaction at all is refused', dec({ t: 'react', id: ID }) === null);
  const PUB = 'B'.repeat(43);
  const s1 = dec({ t: 'sync', op: 'react', peer: PUB, id: ID, e: S(0x1f9d1, T, ZW, 0x1f680) });
  check('payload: the copy for my devices too', s1?.t === 'sync' && s1.op === 'react' && s1.e === S(0x1f9d1, T, ZW, 0x1f680));
  check('payload: and it refuses the same', BAD.every(([, x]) => dec({ t: 'sync', op: 'react', peer: PUB, id: ID, e: x }) === null));
  const round = decodePayload(encodePayload({ t: 'react', id: ID, e: fam }));
  check('payload: written and read back', round?.t === 'react' && round.e === fam);

  // ---------- in the P2P chat ----------
  const f1 = parseFrame(JSON.stringify({ t: 'react', id: ID, e: fam }));
  check('p2p: any one emoji is a reaction', f1?.t === 'react' && f1.e === fam);
  const f2 = parseFrame(JSON.stringify({ t: 'react', id: ID, e: S(0x2764) }));
  check('p2p: a received spelling is made the one spelling', f2?.t === 'react' && f2.e === S(0x2764, VS));
  check('p2p: hostile reactions are refused', BAD.every(([, x]) => parseFrame(JSON.stringify({ t: 'react', id: ID, e: x })) === null));
  check('p2p: sent only in the one spelling', encodeFrame({ t: 'react', id: ID, e: fam }) !== null && encodeFrame({ t: 'react', id: ID, e: S(0x2764) }) === null && encodeFrame({ t: 'react', id: ID, e: 'ok' }) === null);
  check("p2p: '' takes it back", encodeFrame({ t: 'react', id: ID, e: '' }) !== null && parseFrame(JSON.stringify({ t: 'react', id: ID, e: '' }))?.t === 'react');
}

// ---------- the picker's list ----------
{
  const all = EMOJI_GROUPS.flatMap((g) => g.list);
  const bad = all.filter((e) => reactionOf(e) !== e);
  check(`picker: all ${all.length} emoji of the list are one emoji, in the one spelling`, bad.length === 0, bad.map((e) => `${e} ${hex(e)}`).join(', '));
  const twice = all.filter((e, i) => all.indexOf(e) !== i);
  check('picker: none is there twice', twice.length === 0, twice.join(' '));
  check('picker: a few hundred, in named groups', all.length >= 200 && all.length <= 800 && EMOJI_GROUPS.every((g) => g.name.length > 0 && g.list.length > 0));
  check('picker: the six of the menu are in it', REACTIONS.every((e) => all.includes(e)));

  // Recently used: newest first, each once, a dozen.
  let r: string[] = [];
  for (const e of all.slice(0, 20)) r = pushRecent(r, e);
  check('recent: a dozen, newest first', r.length === RECENT_MAX && r[0] === all[19] && r[RECENT_MAX - 1] === all[20 - RECENT_MAX]);
  r = pushRecent(r, all[15]);
  check('recent: used again moves to the front, once', r[0] === all[15] && r.filter((e) => e === all[15]).length === 1 && r.length === RECENT_MAX);
  check('recent: what was stored is checked when read back', JSON.stringify(cleanRecent([S(0x1f525), 'x', 7, S(0x2764), S(0x1f525), null])) === JSON.stringify([S(0x1f525), S(0x2764, VS)]) && cleanRecent('junk').length === 0);
  check('recent: never more than a dozen come back', cleanRecent(all.slice(0, 50)).length === RECENT_MAX);
}

if (failures) {
  console.log(`${failures} emoji check(s) failed.`);
  process.exit(1);
}
console.log('All emoji checks passed.');
