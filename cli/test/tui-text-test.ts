// The chat screen's text code (cli/src/tui/text.ts, edit.ts): cleaning what
// other people control, widths, line breaking, and editing the message box
// letter by letter. No terminal, no server.
// Run: npm run test:tui

import { BAD, MAX_MARKS, cellsOf, cellsText, cellsWidth, clean, cleanTyped, fit, graphemes, hasRtl, sureWidth, textWidth, widthOf, wrapCells, wrapText } from '../src/tui/text.ts';
import { EMPTY, backspace, boxRows, caretAt, del, delWordLeft, delWordRight, editOf, end, home, insert, killToEnd, killToStart, left, moveRow, right, wordLeft, wordRight, type Edit } from '../src/tui/edit.ts';

let failures = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
  }
};
const eq = (name: string, got: unknown, want: unknown) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

/** Does the text hold anything a terminal would act on, or anything that reorders or hides text? */
const dangerous = (s: string): boolean => /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\u2028\u2029]/.test(s);

// ---------- Cleaning ----------

for (let cp = 0; cp < 0xa0; cp++) {
  if (cp >= 0x20 && cp < 0x7f) continue;
  const ch = String.fromCharCode(cp);
  const one = clean(`a${ch}b`);
  const many = clean(`a${ch}b`, true);
  check(`control U+${cp.toString(16).padStart(4, '0')} never survives`, !dangerous(one) && !dangerous(many.replace(/\n/g, '')), JSON.stringify(one));
  check(`control U+${cp.toString(16).padStart(4, '0')} leaves the letters around it`, one.startsWith('a') && one.endsWith('b'), JSON.stringify(one));
}
eq('ESC becomes a visible mark; what is left of the sequence is plain letters', clean('a\x1b[31mred\x1b[0m'), `a${BAD}[31mred${BAD}[0m`);
eq('an 8-bit CSI too', clean('a\x9b31mb'), `a${BAD}31mb`);
eq('an OSC that would set the window title or a link', clean('\x1b]0;title\x07x\x1b]8;;http://evil\x1b\\y'), `${BAD}]0;title${BAD}x${BAD}]8;;http://evil${BAD}\\y`);
// An escape sequence split over two texts (two spans, a name and a message): each half is harmless by itself, and so is what they make together.
{
  const a = clean('abc\x1b');
  const b = clean('[2Jdef');
  check('a sequence split over two texts stays harmless when they are joined', !dangerous(a + b) && (a + b).includes('[2J'), JSON.stringify(a + b));
  const c1 = clean('x\x1b[');
  const c2 = clean('31');
  const c3 = clean('m');
  check('split over three', !dangerous(c1 + c2 + c3));
}
eq('line breaks: kept with multiline', clean('a\r\nb\rc\nd', true), 'a\nb\nc\nd');
eq('line breaks: a space without', clean('a\r\nb\rc\nd'), 'a b c d');
eq('other line separators are line breaks too', clean('a\u2028b\u2029c\x85d\x0be\x0cf', true), 'a\nb\nc\nd\ne\nf');
eq('a tab is two spaces', clean('a\tb'), 'a  b');
for (const cp of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
  eq(`direction mark U+${cp.toString(16)} is removed`, clean(`a${String.fromCharCode(cp)}b`), 'ab');
}
eq('the classic: a name that reads backwards', clean('photo\u202Egnp.exe'), 'photognp.exe');
for (const cp of [0x00ad, 0x034f, 0x115f, 0x1160, 0x3164, 0xffa0, 0x180e, 0x200b, 0x200c, 0x2060, 0x2061, 0x2064, 0xfeff, 0xfff9, 0xfffb, 0xfffc, 0xfe00, 0xe0001, 0xe0100]) {
  eq(`invisible U+${cp.toString(16)} is removed`, clean(`a${String.fromCodePoint(cp)}b`), 'ab');
}
eq('a joiner between letters is removed', clean('a\u200db'), 'ab');
eq('a joiner inside an emoji stays', clean('\u{1F468}\u200d\u{1F469}\u200d\u{1F467}'), '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}');
eq('a joiner after a skin tone stays', clean('\u{1F469}\u{1F3FD}\u200d\u{1F4BB}'), '\u{1F469}\u{1F3FD}\u200d\u{1F4BB}');
eq('tag characters outside a flag are removed', clean('a\u{E0061}\u{E0062}b'), 'ab');
eq('a flag made of tags stays whole', clean('\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'), '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}');
eq('emoji style selector stays after its sign', clean('\u2764\ufe0f'), '\u2764\ufe0f');
eq('a selector with nothing before it is removed', clean('\ufe0fa'), 'a');
eq('half a surrogate pair is a visible mark', clean('a\ud83db\udc00c'), `a${BAD}b${BAD}c`);
eq('a noncharacter too', clean('a\uffffb'), `a${BAD}b`);
{
  const stack = 'a' + '\u0301'.repeat(200) + 'b' + '\u0489'.repeat(50);
  const out = clean(stack);
  eq('a tower of combining marks is cut down', [...out].length, 2 + 2 * MAX_MARKS);
  eq('real accents stay', clean('Vi\u1EC7t \u0e01\u0e33\u0e49'), 'Vi\u1EC7t \u0e01\u0e33\u0e49');
  eq('two marks on one letter stay (Vietnamese, decomposed)', clean('e\u0302\u0301'), 'e\u0302\u0301');
}
eq('not a string: nothing', [clean(undefined), clean(null), clean(42), clean({})], ['', '', '', '']);
eq('plain text is untouched', clean('Hello, w\u00f6rld! \u4f60\u597d \u{1F600} \u05e9\u05dc\u05d5\u05dd'), 'Hello, w\u00f6rld! \u4f60\u597d \u{1F600} \u05e9\u05dc\u05d5\u05dd');
{
  // Whatever goes in, nothing dangerous comes out.
  let seed = 12345;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
  const pool = [0x1b, 0x9b, 0x07, 0x00, 0x7f, 0x202e, 0x200b, 0x2066, 0x301, 0x61, 0x5b, 0x33, 0x6d, 0x1f600, 0x200d, 0xfe0f, 0xd800, 0xdc00, 0x0a, 0x0d, 0x09, 0xe0061, 0x5d0];
  let bad = '';
  for (let n = 0; n < 3000 && !bad; n++) {
    let s = '';
    for (let k = rnd(12) + 1; k > 0; k--) {
      const cp = pool[rnd(pool.length)];
      s += cp >= 0xd800 && cp <= 0xdfff ? String.fromCharCode(cp) : String.fromCodePoint(cp);
    }
    const a = clean(s);
    const b = clean(s, true);
    if (dangerous(a) || dangerous(b.replace(/\n/g, '')) || clean(a) !== a) bad = JSON.stringify(s);
  }
  check('3000 random hostile strings: nothing dangerous comes out, and cleaning twice changes nothing', !bad, bad);
}
eq('typed text keeps its letters, loses control characters', cleanTyped('a\x1b[Ab\x07c\r\nd\te\u200d\u200cf'), 'a[Abc\nd  e\u200d\u200cf');

// ---------- Widths ----------

eq('ASCII', [widthOf('a'), widthOf(' '), widthOf('~')], [1, 1, 1]);
eq('Latin with accents, Greek, Cyrillic', ['\u00e9', 'e\u0301', '\u03a9', '\u0416'].map(widthOf), [1, 1, 1, 1]);
eq('CJK, kana, Hangul, fullwidth', ['\u4f60', '\u3042', '\ud55c', '\uff21'].map(widthOf), [2, 2, 2, 2]);
eq('emoji', ['\u{1F600}', '\u{1F44D}\u{1F3FD}', '\u2764\ufe0f', '\u{1F1E9}\u{1F1EA}', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}', '1\ufe0f\u20e3', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'].map(widthOf), [2, 2, 2, 2, 2, 2, 2]);
eq('a sign in text style is narrow', ['\u2764', '\u2764\ufe0e', '\u2713', '\u00a9'].map(widthOf), [1, 1, 1, 1]);
eq('one person sees one letter', graphemes('a\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u{1F1E9}\u{1F1EA}e\u0301\ud55c').length, 5);
eq('width of a mixed line', textWidth('ab\u4f60\u597d\u{1F600}e\u0301'), 2 + 4 + 2 + 1);
eq('a combining mark alone takes a cell of its own', widthOf('\u0301'), 1);
check('sure of plain letters and box lines, not of emoji or CJK', sureWidth('a') && sureWidth('\u00e9') && sureWidth('\u2500') && !sureWidth('\u{1F600}') && !sureWidth('\u4f60') && !sureWidth('e\u0301'));
check('right-to-left letters are noticed', hasRtl('abc \u05e9\u05dc\u05d5\u05dd') && hasRtl('\u0645\u0631\u062d\u0628\u0627') && !hasRtl('abc \u4f60'));
eq('cut to a width, never inside a letter', [fit('hello world', 8), fit('\u4f60\u597d\u4e16\u754c', 5), fit('ab', 5), fit('\u{1F600}\u{1F600}\u{1F600}', 4)], ['hello w\u2026', '\u4f60\u597d\u2026', 'ab', '\u{1F600}\u2026']);
check('a cut text is never wider than asked', ['hello world', '\u4f60\u597d\u4e16\u754c', '\u{1F600}\u{1F600}\u{1F600}', 'a\u{1F468}\u200d\u{1F469}\u200d\u{1F467}b'].every((s) => [1, 2, 3, 4, 5, 6, 7].every((w) => textWidth(fit(s, w)) <= w)));

// ---------- Line breaking ----------

eq('breaks at spaces', wrapText('the quick brown fox jumps', 10), ['the quick', 'brown fox', 'jumps']);
eq('a long word is cut', wrapText('https://example.com/a/very/long/path', 10), ['https://ex', 'ample.com/', 'a/very/lon', 'g/path']);
eq('line breaks are kept', wrapText('a\n\nb', 10), ['a', '', 'b']);
eq('wide letters never straddle the edge', wrapText('\u4f60\u597d\u4e16\u754c\u4f60', 5), ['\u4f60\u597d', '\u4e16\u754c', '\u4f60']);
eq('an emoji family moves to the next line whole', wrapText('abcd\u{1F468}\u200d\u{1F469}\u200d\u{1F467}', 5), ['abcd', '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}']);
{
  let seed = 99;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
  const bits = ['a', 'bb', ' ', ' ', '\u4f60', '\u{1F600}', 'e\u0301', '\n', 'word', '\u{1F1E9}\u{1F1EA}', 'https://x.y/zzzzzzzzzzzz'];
  let bad = '';
  for (let n = 0; n < 2000 && !bad; n++) {
    let s = '';
    for (let k = rnd(20); k > 0; k--) s += bits[rnd(bits.length)];
    const w = 2 + rnd(20);
    const lines = wrapCells(cellsOf(s), w);
    if (lines.some((l) => cellsWidth(l) > w)) bad = `too wide: ${JSON.stringify(s)} at ${w}`;
    // Nothing but spaces is lost, and no letter is split.
    const back = lines.map(cellsText).join('').replace(/\s/g, '');
    if (back !== s.replace(/\s/g, '')) bad = `lost text: ${JSON.stringify(s)} at ${w}`;
  }
  check('2000 random texts: no line too wide, no letter lost or split', !bad, bad);
}

// ---------- Editing ----------

const fam = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}';
const flag = '\u{1F1E9}\u{1F1EA}';
{
  let e: Edit = editOf(`a${fam}${flag}e\u0301`);
  e = left(e);
  eq('left over an accented letter', e.caret, 1 + fam.length + flag.length);
  e = left(e);
  eq('left over a flag', e.caret, 1 + fam.length);
  e = left(e);
  eq('left over a family', e.caret, 1);
  e = right(e);
  eq('right over a family', e.caret, 1 + fam.length);
  e = backspace(e);
  eq('backspace deletes the family whole', e.text, `a${flag}e\u0301`);
  e = del(e);
  eq('delete takes the flag whole', e.text, 'ae\u0301');
  e = del(e);
  eq('delete takes a letter with its accent', e.text, 'a');
  eq('a caret inside a letter moves to its edge first', backspace({ text: `a${fam}b`, caret: 3 }).text, `${fam}b`);
}
{
  const e = editOf('one two  three');
  eq('word left', [wordLeft(e).caret, wordLeft(wordLeft(e)).caret, wordLeft(wordLeft(wordLeft(e))).caret], [9, 4, 0]);
  eq('word right', [wordRight({ ...e, caret: 0 }).caret, wordRight({ ...e, caret: 3 }).caret], [3, 7]);
  eq('delete the word before', delWordLeft(e).text, 'one two  ');
  eq('delete the word after', delWordRight({ ...e, caret: 3 }).text, 'one  three');
  eq('word steps never split an emoji', delWordLeft(editOf(`hi ${fam}${flag}`)).text, 'hi ');
}
{
  const e: Edit = { text: 'first\nsecond line\nthird', caret: 10 };
  eq('home and end stay on the line', [home(e).caret, end(e).caret], [6, 17]);
  eq('delete to the start / end of the line', [killToStart(e).text, killToEnd(e).text], ['first\nnd line\nthird', 'first\nseco\nthird']);
  eq('insert at the caret', insert(e, 'XY'), { text: 'first\nsecoXYnd line\nthird', caret: 12 });
  eq('empty', [backspace(EMPTY), del(EMPTY), left(EMPTY), right(EMPTY), wordLeft(EMPTY)].map((x) => x.caret), [0, 0, 0, 0, 0]);
}
{
  const text = 'hello wide world\nnext';
  const rows = boxRows(text, 8);
  eq('the box breaks rows at words', rows.map((r) => text.slice(r.from, r.to)), ['hello ', 'wide ', 'world', 'next']);
  eq('caret position in the drawn box', [caretAt(rows, 0), caretAt(rows, 8), caretAt(rows, text.length)], [{ row: 0, col: 0 }, { row: 1, col: 2 }, { row: 3, col: 4 }]);
  const up = moveRow({ text, caret: text.length }, -1, 8);
  eq('up keeps the column', up?.caret, 15);
  eq('up from the first row: no row', moveRow({ text, caret: 2 }, -1, 8), null);
  eq('down from the last row: no row', moveRow({ text, caret: text.length }, 1, 8), null);
  const wide = boxRows(`\u4f60\u597d\u4e16\u754c\u4f60\u597d`, 5);
  eq('wide letters: two to a row of five', wide.map((r) => r.cells.length), [2, 2, 2]);
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
  const bits = ['a', ' ', fam, flag, 'e\u0301', '\n', 'word', '\u4f60'];
  const ops = [left, right, wordLeft, wordRight, home, end, backspace, del, delWordLeft, delWordRight, killToStart, killToEnd, (e: Edit) => insert(e, bits[rnd(bits.length)]), (e: Edit) => moveRow(e, -1, 7) ?? e, (e: Edit) => moveRow(e, 1, 7) ?? e];
  let bad = '';
  let e: Edit = EMPTY;
  for (let n = 0; n < 6000 && !bad; n++) {
    e = ops[rnd(ops.length)](e);
    const edges = new Set([0]);
    let at = 0;
    for (const g of graphemes(e.text)) edges.add((at += g.length));
    if (!edges.has(e.caret)) bad = `caret inside a letter: ${JSON.stringify(e)}`;
    // Only whole letters of the alphabet used are ever in the text.
    if (graphemes(e.text).some((g) => !['a', ' ', fam, flag, 'e\u0301', '\n', 'w', 'o', 'r', 'd', '\u4f60'].includes(g))) bad = `half a letter: ${JSON.stringify(e.text)}`;
    if (e.text.length > 400) e = EMPTY;
  }
  check('6000 random edits: the caret is never inside a letter, no letter is ever split', !bad, bad);
}

console.log(failures ? `\ntui-text: ${failures} FAILED (${passed} passed)` : `tui-text: all ${passed} passed`);
process.exit(failures ? 1 : 0);
