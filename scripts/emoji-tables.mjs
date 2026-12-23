// Builds shared/src/emojidata.ts: the tables shared/src/emoji.ts checks a
// reaction against. They are read from the Unicode tables of the Node that
// runs this (ICU), once, here: the app itself never asks its browser what an
// emoji is, so every browser, Node and the terminal client give one answer.
//
// Run with a Node whose Unicode is the newest there is (it prints the
// version), after a new Unicode release:   node scripts/emoji-tables.mjs
// Then: npm run test:emoji
//
// What is written:
//   SINGLE    code points that are an emoji on their own
//   TEXT      those of them a font draws as text unless U+FE0F follows
//   TONED     those that take a skin tone
//   FUTURE    those of SINGLE nobody has assigned yet (see below)
//   FLAGS     the country flags (two letters each)
//   ZWJ       the joined sequences (families, professions, flags like the
//             rainbow one), without skin tones; ZWJ_TONED: those of them
//             that exist with skin tones; ZWJ_MIXED: two people who are
//             joined only when their skin tones differ
// And what is left open on purpose: code points nobody has assigned yet, in
// the few blocks where new emoji are added (OPEN below). An emoji of a newer
// Unicode than this file is then taken, not refused, as long as it is one
// code point. New joined sequences need this file built again.

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'src', 'emojidata.ts');

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const RGI = /^\p{RGI_Emoji}$/v;
const EMOJI = /^\p{Emoji}$/u;
const EP = /^\p{Emoji_Presentation}$/u;
const MOD_BASE = /^\p{Emoji_Modifier_Base}$/u;
const UNASSIGNED = /^\p{Cn}$/u;
const isMod = (c) => c >= 0x1f3fb && c <= 0x1f3ff;
const isRi = (c) => c >= 0x1f1e6 && c <= 0x1f1ff;
const S = (...cps) => String.fromCodePoint(...cps);

/** Blocks where Unicode adds emoji: a code point still unassigned there is taken as a future emoji. */
const OPEN = [
  [0x1f6d0, 0x1f6ff], // Transport and Map Symbols, its end
  [0x1f7e0, 0x1f7ff], // Geometric Shapes Extended: the coloured circles and squares
  [0x1f90c, 0x1f9ff], // Supplemental Symbols and Pictographs
  [0x1fa70, 0x1faff], // Symbols and Pictographs Extended-A
];
const inOpen = (c) => OPEN.some(([a, b]) => c >= a && c <= b);

// ---------- one code point ----------
const single = [];
const text = [];
const toned = [];
const future = [];
for (let c = 0x80; c <= 0x1ffff; c++) {
  if (c >= 0xd800 && c <= 0xdfff) continue;
  if (isMod(c) || isRi(c)) continue;
  const s = S(c);
  if (EMOJI.test(s)) {
    single.push(c);
    const needsVs = !EP.test(s);
    if (needsVs) text.push(c);
    // (Only where the toned emoji is listed: the family of three is a "modifier base" nobody draws in tones.)
    if (MOD_BASE.test(s) && RGI.test(S(c, 0x1f3fd))) toned.push(c);
    // What the app will send must be what Unicode lists.
    const canon = needsVs ? S(c, VS16) : s;
    if (!RGI.test(canon)) throw new Error(`not RGI as built: U+${c.toString(16)}`);
  } else if (inOpen(c) && UNASSIGNED.test(s)) {
    single.push(c);
    future.push(c);
  }
}

// ---------- flags ----------
let flags = '';
for (let a = 0; a < 26; a++) for (let b = 0; b < 26; b++) if (RGI.test(S(0x1f1e6 + a, 0x1f1e6 + b))) flags += String.fromCharCode(65 + a, 65 + b);

// ---------- joined sequences ----------
// No list of them can be asked for, only "is this one?". So: every pair of
// emoji is tried; then three and four, built from what the pairs and the
// people show can stand first, in the middle and last.
const textSet = new Set(text);
const futureSet = new Set(future);
const elOf = new Map();
const el = (c) => {
  let s = elOf.get(c);
  if (s === undefined) elOf.set(c, (s = textSet.has(c) ? S(c, VS16) : S(c)));
  return s;
};
const els = single.filter((c) => !futureSet.has(c));
const J = S(ZWJ);
const join2 = (a, b, c, d) => el(a) + J + el(b) + (c === undefined ? '' : J + el(c)) + (d === undefined ? '' : J + el(d));
const found = new Set();
const firsts = new Set(toned);
const lasts = new Set([...toned, 0x27a1]);
const mids = new Set();
for (const a of els)
  for (const b of els)
    if (RGI.test(join2(a, b))) {
      found.add(join2(a, b));
      firsts.add(a);
      lasts.add(b);
    }
const three = [];
for (const a of firsts)
  for (const m of els)
    for (const b of lasts)
      if (RGI.test(join2(a, m, b))) {
        found.add(join2(a, m, b));
        three.push([a, m, b]);
        mids.add(m);
      }
const ends = new Set(three.flatMap(([a, , b]) => [a, b]));
const inner = new Set([...mids, ...ends, ...toned]);
for (const a of ends)
  for (const b of ends) {
    for (const m of inner) for (const n of els) if (RGI.test(join2(a, m, n, b))) found.add(join2(a, m, n, b));
    for (const m of els) for (const n of inner) if (RGI.test(join2(a, m, n, b))) found.add(join2(a, m, n, b));
  }
// Five never exist; say so if that changes.
for (const q of found) {
  const cps = [...q].map((ch) => ch.codePointAt(0)).filter((c) => c !== ZWJ && c !== VS16);
  if (cps.length === 4) for (const p of ends) if (RGI.test(q + S(ZWJ) + el(p))) throw new Error('a joined sequence of five: the limit in emoji.ts is four');
}

// Skin tones: on every part that takes one, or on none (people of two tones holding hands: any two).
const tonedSeq = new Set();
for (const q of found) {
  const parts = q.split(S(ZWJ));
  // (The handshake between two people takes no tone there, though it does alone: emoji.ts knows the same.)
  const can = parts.map((p) => toned.includes(p.codePointAt(0)) && p.codePointAt(0) !== 0x1f91d);
  if (!can.some(Boolean)) continue;
  const all = parts.map((p, i) => (can[i] ? S(p.codePointAt(0), 0x1f3fd) : p)).join(S(ZWJ));
  if (!RGI.test(all)) continue;
  tonedSeq.add(q);
  // Two people: each may have their own tone.
  if (can.filter(Boolean).length === 2) {
    let k = 0;
    const two = parts.map((p, i) => (can[i] ? S(p.codePointAt(0), k++ ? 0x1f3ff : 0x1f3fb) : p)).join(S(ZWJ));
    if (!RGI.test(two)) throw new Error(`two tones are not listed for ${q}`);
  }
}

// Two people that exist joined only with two different skin tones (with one
// tone, or none, they are a single code point: 🤝 👫 💑). Looked for with
// every pair of people or hands around nothing, one or two of the parts seen
// in the middle so far.
const mixed = new Set();
const T1 = 0x1f3fb;
const T2 = 0x1f3ff;
const midAll = [...new Set([...mids, 0x2764, 0x1f48b, 0x1f91d])];
const tryMixed = (a, mid, b) => {
  const bareSeq = [el(a), ...mid.map(el), el(b)].join(J);
  if (found.has(bareSeq)) return;
  if (!RGI.test([S(a, T1), ...mid.map(el), S(b, T2)].join(J))) return;
  if (RGI.test([S(a, T1), ...mid.map(el), S(b, T1)].join(J))) throw new Error(`one tone, but no spelling without: ${bareSeq}`);
  mixed.add(bareSeq);
};
for (const a of toned)
  for (const b of toned) {
    tryMixed(a, [], b);
    for (const m of els) tryMixed(a, [m], b);
    for (const m of midAll) for (const n of midAll) tryMixed(a, [m, n], b);
  }

// ---------- written out ----------
const ranges = (list) => {
  const out = [];
  for (const c of list) {
    if (out.length && out[out.length - 1][1] === c - 1) out[out.length - 1][1] = c;
    else out.push([c, c]);
  }
  return out;
};
const hex = (n) => '0x' + n.toString(16);
const table = (name, doc, list) => {
  const r = ranges(list).map(([a, b]) => `${hex(a)}, ${hex(b)}`);
  const lines = [];
  for (let i = 0; i < r.length; i += 8) lines.push('  ' + r.slice(i, i + 8).join(', ') + ',');
  return `/** ${doc} Pairs: first and last of a run. */\nexport const ${name}: readonly number[] = [\n${lines.join('\n')}\n];\n`;
};
const strings = (name, doc, list) => {
  const lines = [];
  for (let i = 0; i < list.length; i += 12) lines.push('  ' + list.slice(i, i + 12).map((s) => `'${s}'`).join(', ') + ',');
  return `/** ${doc} */\nexport const ${name}: readonly string[] = [\n${lines.join('\n')}\n];\n`;
};
const byLength = (a, b) => [...a].length - [...b].length || (a < b ? -1 : 1);
const plain = [...found].filter((q) => !tonedSeq.has(q)).sort(byLength);
const withTones = [...tonedSeq].sort(byLength);

const src = [
  `// GENERATED by scripts/emoji-tables.mjs from Unicode ${process.versions.unicode}. Do not edit.`,
  '// The tables shared/src/emoji.ts checks a reaction against.',
  '',
  table('SINGLE', 'Code points that are an emoji on their own (and, in the blocks where emoji are added, those not assigned yet).', single),
  table('TEXT', 'Those a font draws as text unless U+FE0F follows: they are sent with it.', text),
  table('TONED', 'Those that take a skin tone.', toned),
  table('FUTURE', 'Those of SINGLE that are not assigned yet (a later Unicode may make one of them a hand or a person: a skin tone on it is taken).', future),
  `/** The country flags: two letters each. */\nexport const FLAGS =\n  '${flags}';\n`,
  strings('ZWJ', 'Joined sequences that have no skin tones.', plain),
  strings('ZWJ_TONED', 'Joined sequences that exist with skin tones too: on every part that takes one, or on none.', withTones),
  strings('ZWJ_MIXED', 'Two people joined that exist only with two different skin tones (shown here without).', [...mixed].sort(byLength)),
].join('\n');
writeFileSync(OUT, src);
console.log(`Unicode ${process.versions.unicode}: ${single.length} single (${future.length} not assigned yet), ${text.length} text by default, ${toned.length} with skin tones, ${flags.length / 2} flags, ${plain.length} + ${withTones.length} joined sequences, ${mixed.size} only in two tones`);
console.log(`written: ${OUT}`);
