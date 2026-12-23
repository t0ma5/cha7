// A reaction is one emoji. This file says what "one emoji" is, and gives it
// one spelling. Pure, and it asks the runtime nothing: no \p{Emoji}, no
// Intl.Segmenter, no font. Every browser, Node and the terminal client so
// give the same answer, whatever Unicode they were built with. The tables
// are in emojidata.ts (built by scripts/emoji-tables.mjs).
//
// What other people's apps send is checked here, so it is strict:
//
//   one code point that is an emoji          👍  ❤️  ☕  (not a letter, not a digit)
//   ... with a skin tone, where it takes one 👍🏽
//   a keycap                                 1️⃣  #️⃣
//   a country flag that exists               🇫🇮
//   the flags of England, Scotland, Wales    🏴󠁧󠁢󠁳󠁣󠁴󠁿
//   a joined sequence that exists            👨‍👩‍👧  🧑‍🚀  🏳️‍🌈  (not any emoji glued to any other),
//   ... with skin tones, as it exists        🧑🏽‍🚀  👩🏻‍🤝‍👨🏿
//
// and nothing else: no second emoji, no lone skin tone or joiner, no
// invisible or direction character, no combining mark, and never more than
// MAX_REACTION_BYTES.
//
// Newer emoji than these tables: one that is a single code point in a block
// where Unicode adds emoji passes (the tables leave those blocks open), with
// or without a skin tone. A new joined sequence or a new flag does not, until
// the tables are built again: a rule loose enough to take them unseen would
// also take 🍕 glued to 🍔 as "one emoji".
//
// The same emoji can be spelled several ways (❤ with or without U+FE0F).
// `reactionOf` returns the one spelling the standard calls fully qualified;
// it is used when sending and when receiving, so two spellings are never two
// reactions.

import { utf8 } from './bytes.ts';
import { FLAGS, FUTURE, SINGLE, TEXT, TONED, ZWJ, ZWJ_MIXED, ZWJ_TONED } from './emojidata.ts';

/** A reaction is at most this long in UTF-8 (the longest there is, a kiss of two people with skin tones, is 35). */
export const MAX_REACTION_BYTES = 40;

const JOINER = 0x200d;
const JOIN = String.fromCodePoint(JOINER);
const VS16 = 0xfe0f;
const KEYCAP = 0x20e3;
const BLACK_FLAG = 0x1f3f4;
const HANDSHAKE = 0x1f91d;
const TAG_END = 0xe007f;
/** England, Scotland, Wales: the black flag, these letters as tag characters, the end tag. */
const TAG_FLAGS = ['gbeng', 'gbsct', 'gbwls'];
/** A joined sequence has at most this many parts. */
const MAX_PARTS = 4;

const inRuns = (c: number, runs: readonly number[]): boolean => {
  // (Sorted pairs: a binary search over a few hundred numbers.)
  let lo = 0;
  let hi = runs.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c < runs[mid * 2]) hi = mid - 1;
    else if (c > runs[mid * 2 + 1]) lo = mid + 1;
    else return true;
  }
  return false;
};
const isTone = (c: number) => c >= 0x1f3fb && c <= 0x1f3ff;
const isRegional = (c: number) => c >= 0x1f1e6 && c <= 0x1f1ff;
const isKeycapBase = (c: number) => (c >= 0x30 && c <= 0x39) || c === 0x23 || c === 0x2a;

/** A joined sequence without its U+FE0F and skin tones, as the key of the two sets below. */
const bare = (s: string): string => {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c !== VS16 && !isTone(c)) out += ch;
  }
  return out;
};
/** Skin tones on a joined sequence: never; on all its people or on none; or only as two people of different tones. */
type Tones = 'none' | 'all' | 'two';
let joined: Map<string, Tones> | undefined;
/** The joined sequences: bare spelling -> its skin tones. Built at the first use. */
function joinedSet(): Map<string, Tones> {
  if (!joined) {
    joined = new Map();
    for (const s of ZWJ) joined.set(bare(s), 'none');
    for (const s of ZWJ_TONED) joined.set(bare(s), 'all');
    for (const s of ZWJ_MIXED) joined.set(bare(s), 'two');
  }
  return joined;
}

/** One part of an emoji: its code point, and the skin tone on it (0: none). */
interface Part {
  c: number;
  tone: number;
}
/** How a part is spelled: with its tone, or with U+FE0F where a font would else draw it as text. */
const spell = (p: Part): string =>
  p.tone ? String.fromCodePoint(p.c, p.tone) : inRuns(p.c, TEXT) ? String.fromCodePoint(p.c, VS16) : String.fromCodePoint(p.c);

/**
 * The emoji in its one spelling, or null if `x` is not exactly one emoji
 * (see the top of this file). Never throws, whatever it is given.
 */
export function reactionOf(x: unknown): string | null {
  // (Length first: nothing long is ever walked. An emoji has at most 15 UTF-16 units.)
  if (typeof x !== 'string' || x.length === 0 || x.length > MAX_REACTION_BYTES) return null;
  // By code point. Half a surrogate pair comes out as itself (0xD800-0xDFFF) and is in no table.
  const cps: number[] = [];
  for (const ch of x) cps.push(ch.codePointAt(0)!);
  const n = cps.length;
  const done = (s: string): string | null => (utf8(s).length <= MAX_REACTION_BYTES ? s : null);

  // A keycap: a digit, # or *, U+FE0F (added if left out), the keycap mark.
  if (isKeycapBase(cps[0])) {
    const ok = (n === 2 && cps[1] === KEYCAP) || (n === 3 && cps[1] === VS16 && cps[2] === KEYCAP);
    return ok ? String.fromCodePoint(cps[0], VS16, KEYCAP) : null;
  }
  // A country flag: two regional letters that are a flag.
  if (isRegional(cps[0])) {
    if (n !== 2 || !isRegional(cps[1])) return null;
    const code = String.fromCharCode(65 + cps[0] - 0x1f1e6, 65 + cps[1] - 0x1f1e6);
    for (let i = 0; i < FLAGS.length; i += 2) if (FLAGS.startsWith(code, i)) return x;
    return null;
  }
  // England, Scotland, Wales.
  if (cps[0] === BLACK_FLAG && n > 1 && cps[1] >= 0xe0000) {
    if (n !== 7 || cps[6] !== TAG_END) return null;
    let code = '';
    for (let i = 1; i < 6; i++) code += cps[i] >= 0xe0061 && cps[i] <= 0xe007a ? String.fromCharCode(cps[i] - 0xe0000) : '?';
    return TAG_FLAGS.includes(code) ? x : null;
  }

  // Parts, joined: each a code point that is an emoji, then U+FE0F or a skin tone (not both), or neither.
  const parts: Part[] = [];
  let i = 0;
  while (i < n) {
    if (parts.length) {
      if (cps[i] !== JOINER || parts.length >= MAX_PARTS) return null;
      i++;
    }
    const c = cps[i++];
    if (c === undefined || isTone(c) || isRegional(c) || !inRuns(c, SINGLE)) return null;
    let tone = 0;
    if (cps[i] === VS16) i++;
    else if (isTone(cps[i])) tone = cps[i++];
    parts.push({ c, tone });
  }
  if (parts.length === 1) {
    const p = parts[0];
    // A skin tone only where one belongs: on the people and hands that take it.
    // (A code point of the open blocks that is not assigned yet may be a new hand: taken.)
    if (p.tone && !inRuns(p.c, TONED) && !inRuns(p.c, FUTURE)) return null;
    return done(spell(p));
  }
  // A joined sequence: one that exists. Skin tones only as it has them: on
  // every part that takes one or on none; for a few pairs of people only two
  // different ones (with one tone they are a single code point, 👫🏽).
  const tones = joinedSet().get(parts.map((p) => String.fromCodePoint(p.c)).join(JOIN));
  if (tones === undefined) return null;
  // (The handshake between two people takes none there, though it does alone.)
  const tonable = (p: Part) => inRuns(p.c, TONED) && p.c !== HANDSHAKE;
  const takes = parts.filter(tonable);
  const have = parts.filter((p) => p.tone);
  if (have.some((p) => !tonable(p))) return null;
  if (tones === 'none' ? have.length > 0 : have.length !== takes.length && (tones === 'two' || have.length > 0)) return null;
  if (tones === 'two' && have[0].tone === have[1].tone) return null;
  return done(parts.map(spell).join(JOIN));
}

/** Is this a reaction as it is stored and sent: one emoji in its one spelling, or '' (taken back)? */
export const isReaction = (x: unknown): x is string => x === '' || (typeof x === 'string' && reactionOf(x) === x);

/**
 * The first emoji in a text someone typed or pasted (the picker's "or type
 * one" field), in its one spelling; null if there is none. The longest that
 * starts at a place wins, so a skin tone or a whole family is not cut short.
 * Only the first `scan` UTF-16 units are looked at.
 */
export function firstReaction(text: string, scan = 200): string | null {
  const s = text.slice(0, scan);
  for (let i = 0; i < s.length; ) {
    const step = s.codePointAt(i)! > 0xffff ? 2 : 1;
    // (ASCII apart from keycaps, and plain letters of any script, start no emoji: skipped cheaply by reactionOf itself.)
    for (let end = Math.min(s.length, i + MAX_REACTION_BYTES); end > i; end--) {
      const e = reactionOf(s.slice(i, end));
      if (e) return e;
    }
    i += step;
  }
  return null;
}
