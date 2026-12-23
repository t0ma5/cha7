// The chat screen's layout, painter and read rule (cli/src/tui/view.ts,
// paint.ts, read.ts), on a terminal made for the test (vterm.ts) that keeps
// the screen a real one would show and records everything it was sent.
// No server, no real terminal; the clock is a number passed in.
// Run: npm run test:tui

import { editOf } from '../src/tui/edit.ts';
import { ENTER, LEAVE, Painter, Screen, draw, safeCell, type Frame } from '../src/tui/paint.ts';
import { QUIET_MS, ReadRule } from '../src/tui/read.ts';
import { BOLD, RED, clean, textWidth, widthOf } from '../src/tui/text.ts';
import { MIN_COLS, MIN_ROWS, WIDE_COLS, anchorAt, layout, logLines, resolveTop, reveal, richLines, type ListItem, type LogItem, type Model } from '../src/tui/view.ts';
import { VTerm, notAllowed } from './vterm.ts';

let failures = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
  }
};

let seed = 2026;
const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)];

/** Texts as an attacker, or just the world, would send them. */
const HOSTILE = [
  'plain', 'Ann Lee', 'two words here and more words to wrap around the edge of a pane',
  '\x1b[2J\x1b[Hcleared?', '\x1b]0;my title\x07', '\x1b]8;;https://evil.example\x1b\\click\x1b]8;;\x1b\\', '\x9b31mred', '\x1b[?1049l', '\x1b[?1000h\x1b[?1003h',
  'bell\x07\x07', 'back\b\b\b\bspace', 'cr\roverwrite', 'nul\x00nul', 'tab\there', 'del\x7f', '\x1bc', '\x1b[6n', '\x1b[1000C\x1b[1000Bfar', '\x1bP+q544e\x1b\\',
  'photo\u202Egnp.exe', '\u2066iso\u2069', '\u200ehidden\u200f', 'zero\u200bwidth\u2060join\ufeff',
  'Z' + '\u0301'.repeat(60) + 'algo', '\u4f60\u597d\u4e16\u754c', '\u{1F600}\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u{1F1E9}\u{1F1EA}', '\u05e9\u05dc\u05d5\u05dd abc', '\u0645\u0631\u062d\u0628\u0627',
  'a\nb\nc', '\u2028line\u2029', '', ' ', '\ud83d', 'https://example.com/a/very/long/path/that/does/not/break/anywhere/at/all/really',
];
const hostile = (): string => {
  let s = '';
  for (let k = rnd(3) + 1; k > 0; k--) s += pick(HOSTILE);
  return s;
};
/** Half of the time as the glue would hand it over (cleaned), half raw: the painter must hold either way. */
const text = (): string => (rnd(2) ? clean(hostile()) : hostile());

function randomModel(): Model {
  const items: ListItem[] = [];
  for (let i = rnd(14); i > 0; i--) {
    const kind = pick(['chat', 'chat', 'chat', 'request', 'head', 'archived', 'empty'] as const);
    items.push({ kind, key: `k${i}`, name: text(), preview: text(), time: pick(['12:03', '4 Dec', '', text()]), marks: pick(['', '(2)', 'pin mute (12)', text()]), fresh: !!rnd(2), open: !rnd(5) });
  }
  const log: LogItem[] = [];
  for (let i = rnd(18); i > 0; i--) {
    const k = rnd(10);
    if (k === 0) log.push({ kind: 'day', key: `d${i}`, text: text() });
    else if (k === 1) log.push({ kind: 'unread', key: `u${i}` });
    else if (k === 2) log.push({ kind: 'sys', key: `s${i}`, text: text() });
    else {
      log.push({
        kind: 'msg', key: `m${i}`, own: !!rnd(2), head: rnd(2) ? text() : null, time: pick(['12:03', '09:59', text()]),
        ...(rnd(4) ? {} : { quote: text() }), labels: rnd(5) ? [] : ['Forwarded'],
        blocks: rnd(6) ? [{ kind: 'p', spans: [{ text: hostile() }, { text: hostile(), b: true }, { text: 'link', href: hostile(), host: 'x' }] }] : [{ kind: 'pre', text: hostile(), lang: '' }, { kind: 'quote', blocks: [{ kind: 'list', ordered: !!rnd(2), items: [{ num: 3, blocks: [{ kind: 'p', spans: [{ text: hostile() }] }] }] }] }],
        extra: rnd(4) ? [] : [text()], reacts: rnd(4) ? '' : '\u{1F44D} 2   \u2764\ufe0f', tail: pick(['', 'read', 'edited \u00b7 delivered', 'NOT SENT', text()]), ...(rnd(6) ? {} : { bad: true }),
      });
    }
  }
  const msgs = log.filter((x) => x.kind === 'msg');
  const focus = pick(['list', 'box', 'log'] as const);
  return {
    status: pick(['online', 'OFFLINE', 'connecting\u2026']), title: text(), sub: text(), unread: rnd(30), focus,
    list: { items, sel: items.length ? rnd(items.length) : -1, top: rnd(6), filter: rnd(3) ? '' : text() },
    chat: rnd(5)
      ? {
          notices: rnd(3) ? [] : [{ text: text(), s: BOLD }], items: log, sel: msgs.length && rnd(2) ? pick(msgs).key : null,
          anchor: log.length && rnd(2) ? { key: pick(log).key, off: rnd(3) } : null, freshFrom: msgs.length && rnd(3) === 0 ? pick(msgs).key : null, closed: rnd(6) ? '' : text(),
        }
      : null,
    box: editOf(rnd(3) ? text() : ''), boxHead: rnd(4) ? '' : text(),
    alerts: rnd(5) ? [] : [{ text: text(), s: RED | BOLD }], hint: text(), flash: rnd(6) ? null : { text: text(), s: BOLD }, ask: rnd(8) ? '' : text(),
    overlay: rnd(9) ? null : { title: text(), lines: Array.from({ length: rnd(40) }, text), top: rnd(10) },
  };
}

// ---------- Cells ----------
{
  for (let cp = 0; cp < 0xa0; cp++) {
    if (cp >= 0x20 && cp < 0x7f) continue;
    const out = safeCell(`a${String.fromCharCode(cp)}`);
    check(`a cell never holds control U+${cp.toString(16)}`, out === 'a', JSON.stringify(out));
  }
  check('nor a direction mark or a line separator', safeCell('a\u202e') === 'a' && safeCell('\u2066') === '\ufffd' && safeCell('a\u2028') === 'a');
  check('a cell of nothing but controls is a visible mark', safeCell('\x1b') === '\ufffd');
  const sc = new Screen(20, 2);
  sc.put(0, 0, 'ab\x1b[31mcd\u202e\x07');
  const t = new VTerm(20, 2);
  t.write(sc.line(0, true));
  check('raw text put on the screen reaches the terminal as letters only', t.controls.length === 0 && notAllowed(t).length === 0 && t.text(0).startsWith('ab') && t.text(0).includes('[31mcd'), t.text(0));
  const wide = new Screen(6, 1);
  check('a wide letter that does not fit is left out, never half', wide.put(0, 0, 'abcde\u4f60') === 5 && wide.text(0) === 'abcde');
  wide.put(0, 0, '\u4f60\u597d\u4e16');
  wide.put(0, 1, 'x');
  check('writing over half of a wide letter leaves no half behind', wide.text(0) === ' x\u597d\u4e16', JSON.stringify(wide.text(0)));
  const clip = new Screen(10, 1);
  clip.put(0, 2, 'abcdefghij', 0, 4);
  check('text is cut at its block', clip.text(0) === '  abcd');
}

// ---------- The painter's own sequences ----------
{
  const t = new VTerm(60, 12);
  t.write('$ shell prompt\r\n$ cha7 tui\r\n');
  const shell = t.mainText();
  const before = t.controls.length;
  const out: string[] = [];
  const p = new Painter((s) => (out.push(s), t.write(s)), true);
  p.enter();
  check('enter: alternate screen, cursor hidden, paste and focus reports on', t.altOn && !t.cursorShown && t.paste && t.focus);
  const m = randomModel();
  p.paint(layout(m, 60, 12).frame, 60, 12);
  p.leave();
  check('leave: alternate screen off, cursor shown, paste and focus reports off', !t.altOn && t.cursorShown && !t.paste && !t.focus && !t.sync);
  check('the shell screen is as it was', t.mainText() === shell);
  check('nothing was scrolled into the scrollback', t.scrollback.length === 0);
  check('no control character was written', t.controls.length === before);
  check('leave twice writes once', (p.leave(), out.filter((s) => s === LEAVE).length === 1));
  check('no mouse mode, no title, no hyperlink in what is switched on', !/\?100[0-36]|\?1015|\x1b\]/.test(ENTER + LEAVE));
  const idle: string[] = [];
  const quiet = new Painter((s) => idle.push(s), true);
  quiet.leave();
  quiet.paint(layout(m, 60, 12).frame, 60, 12);
  check('a painter that never entered writes nothing', idle.length === 0);
}

// ---------- Hostile content: only the painter's own sequences ever arrive ----------
{
  let bad = '';
  let frames = 0;
  for (let n = 0; n < 400 && !bad; n++) {
    const cols = pick([30, 44, 79, 80, 100, 132, 200]);
    const rows = pick([9, 12, 24, 50]);
    const t = new VTerm(cols, rows);
    const p = new Painter((s) => t.write(s), !!rnd(2));
    p.enter();
    const m = randomModel();
    p.paint(layout(m, cols, rows).frame, cols, rows);
    frames++;
    const wrong = notAllowed(t);
    if (wrong.length) bad = `sequence ${JSON.stringify(wrong[0])}`;
    else if (t.controls.length) bad = `control character ${t.controls[0]}`;
    else if (t.overflow) bad = `text past the right edge at ${cols}x${rows}`;
    else if (/[\u202a-\u202e\u200e\u200f\u061c]/.test(t.dump())) bad = 'a direction mark on the screen';
    p.leave();
    if (notAllowed(t).length || t.controls.length || t.altOn) bad ||= 'leave';
  }
  check(`${frames} screens of hostile names and texts: no sequence but the painter's own, no control character, nothing past the edge`, !bad, bad);
}

// ---------- Changed lines only; the same as a full repaint ----------
{
  let bad = '';
  let cols = 100;
  let rows = 30;
  const a = new VTerm(cols, rows);
  let wrote = '';
  const pa = new Painter((s) => ((wrote += s), a.write(s)), true);
  pa.enter();
  let m = randomModel();
  let steps = 0;
  for (let n = 0; n < 600 && !bad; n++) {
    const k = rnd(10);
    if (k === 0) {
      cols = pick([30, 50, 79, 80, 81, 100, 140]);
      rows = pick([9, 10, 16, 24, 40]);
      a.resize(cols, rows);
      pa.reset();
    } else if (k < 4) m = randomModel();
    else if (k < 7) m = { ...m, box: editOf(m.box.text + pick(['a', ' ', '\u4f60', '\u{1F600}', '\n'])) };
    else if (k < 9) m = { ...m, list: { ...m.list, sel: m.list.items.length ? rnd(m.list.items.length) : -1 } };
    else m = { ...m, flash: { text: text(), s: BOLD }, unread: rnd(99) };
    const frame = layout(m, cols, rows).frame;
    wrote = '';
    pa.paint(frame, cols, rows);
    steps++;
    const b = new VTerm(cols, rows);
    const pb = new Painter((s) => b.write(s), true);
    pb.enter();
    pb.paint(frame, cols, rows);
    if (a.state() !== b.state()) {
      const ra = a.dump().split('\n');
      const rb = b.dump().split('\n');
      const y = ra.findIndex((l, i) => l !== rb[i]);
      bad = `step ${n} (kind ${k}) at ${cols}x${rows}, row ${y}: ${JSON.stringify(ra[y])} vs ${JSON.stringify(rb[y])}`;
    }
    if (notAllowed(a).length || a.controls.length) bad ||= 'a foreign sequence';
  }
  check(`${steps} random changes and resizes: the screen equals a full repaint every time`, !bad, bad);

  // One row changes: only that row is written.
  const t = new VTerm(90, 20);
  let sent = '';
  const p = new Painter((s) => ((sent += s), t.write(s)), true);
  p.enter();
  const base: Model = { ...randomModel(), overlay: null, ask: '', flash: null, hint: 'first hint', alerts: [] };
  p.paint(layout(base, 90, 20).frame, 90, 20);
  sent = '';
  p.paint(layout(base, 90, 20).frame, 90, 20);
  check('the same frame again writes nothing at all', sent === '');
  p.paint(layout({ ...base, hint: 'second hint' }, 90, 20).frame, 90, 20);
  const touched = new Set([...sent.matchAll(/\x1b\[(\d+);\d+H/g)].map((x) => Number(x[1])));
  const cursorRow = layout(base, 90, 20).frame.cursor;
  check('a change in one row writes that row only (and puts the cursor back)', [...touched].every((y) => y === 20 || y === (cursorRow ? cursorRow.y + 1 : 20)) && touched.has(20), [...touched].join(','));
  check('each frame is one write inside synchronized-output marks', sent.startsWith('\x1b[?2026h') && sent.endsWith('\x1b[?2026l'));
}

// ---------- A terminal that disagrees about widths ----------
{
  const m: Model = {
    status: 'online', title: 'Ann', sub: '', unread: 0, focus: 'box',
    list: { sel: 0, top: 0, filter: '', items: [{ kind: 'chat', key: 'a', name: '\u{1F600} Ann \u4f60\u597d', preview: 'e\u0301\u{1F1E9}\u{1F1EA} hi \u2764\ufe0f there', time: '12:03', marks: '(2)' }] },
    chat: {
      notices: [], sel: null, anchor: null, freshFrom: null, closed: '',
      items: [{ kind: 'msg', key: 'm', own: false, head: 'Ann \u{1F600}', time: '12:03', labels: [], blocks: [{ kind: 'p', spans: [{ text: 'one \u{1F600} two \u4f60 three \u2764\ufe0f four \u{1F468}\u200d\u{1F469}\u200d\u{1F467} five' }] }], extra: [], reacts: '', tail: 'read' }],
    },
    box: editOf('typing \u{1F600} here'), boxHead: '', alerts: [], hint: 'hint', flash: null, ask: '', overlay: null,
  };
  const frame = layout(m, 100, 16).frame;
  const right = new VTerm(100, 16);
  const pr = new Painter((s) => right.write(s), true);
  pr.enter();
  pr.paint(frame, 100, 16);
  for (const [name, w] of [
    ['draws every emoji one column wide', (g: string) => (widthOf(g) === 2 && /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]/u.test(g) ? 1 : widthOf(g))],
    ['draws CJK one column wide', (g: string) => (/[\u4e00-\u9fff]/.test(g) ? 1 : widthOf(g))],
    ['draws accented letters two columns wide', (g: string) => (g.length > 1 && /\p{M}/u.test(g) ? 2 : widthOf(g))],
  ] as const) {
    const odd = new VTerm(100, 16, w);
    const po = new Painter((s) => odd.write(s), true);
    po.enter();
    po.paint(frame, 100, 16);
    // Every plain letter stands in the column it stands in on a terminal that agrees.
    let bad = '';
    const a = right.dump().split('\n');
    for (let y = 0; y < 16 && !bad; y++) {
      const colsOf = (t: VTerm): Map<number, string> => {
        const out = new Map<number, string>();
        let x = 0;
        for (const cell of (t as unknown as { scr: { g: string }[][] }).scr[y]) {
          if (/^[\x21-\x7e\u2500-\u257f]$/.test(cell.g)) out.set(x, cell.g);
          x++;
        }
        return out;
      };
      const want = colsOf(right);
      const got = colsOf(odd);
      for (const [x, g] of want) if (got.get(x) !== g) bad = `row ${y} col ${x}: ${JSON.stringify(got.get(x))} instead of ${JSON.stringify(g)} in ${JSON.stringify(a[y])}`;
    }
    check(`a terminal that ${name}: every other column is still right`, !bad, bad);
  }
}

// ---------- Right-to-left text is isolated ----------
{
  const sc = new Screen(40, 1);
  sc.put(0, 0, 'Name: ');
  sc.put(0, 6, '\u05e9\u05dc\u05d5\u05dd', 0, 10);
  sc.put(0, 20, '12:03');
  const line = sc.line(0, true);
  const at = line.indexOf('\u2068');
  const end = line.indexOf('\u2069');
  check('a right-to-left run is wrapped in an isolate', at > 0 && end > at && line.slice(at, end).includes('\u05e9') && !line.slice(at, end).includes('12:03') && !line.slice(at, end).includes('Name'));
  check('what follows it is positioned again', /\u2069\x1b\[1;\d+H/.test(line), JSON.stringify(line));
  const t = new VTerm(40, 1);
  t.write(line);
  check('and stands in its column', t.text(0).indexOf('12:03') === 20, JSON.stringify(t.text(0)));
}

// ---------- A terminal that draws the isolate marks as cells (the Windows console) ----------
{
  const he = '\u05e9\u05dc\u05d5\u05dd';
  const build = (cols: number): Frame => ({
    cursor: null,
    rows: [
      [{ x: 0, text: `evil ${he} end` }, { x: cols - 4, text: he }],
      [{ x: 0, text: '\u2502 next row' }, { x: 12, text: he, s: BOLD }, { x: 16, text: '\u2502' }],
      [{ x: 0, text: he }, { x: cols - 5, text: `${he}\u4f60` }],
      [{ x: 0, text: 'last row stays as it is' }],
    ],
  });
  for (const cols of [30, 31, 40]) {
    const frame = build(cols);
    const plain = new VTerm(cols, 4);
    const cells = new VTerm(cols, 4, undefined, true);
    for (const t of [plain, cells]) {
      const p = new Painter((x) => t.write(x), true);
      p.enter();
      p.paint(frame, cols, 4);
      // Painted again after a change, as a running screen does.
      p.paint({ ...frame, rows: [frame.rows[0], [{ x: 0, text: `\u2502 ${he} changed` }, { x: 16, text: '\u2502' }], frame.rows[2], frame.rows[3]] }, cols, 4);
      p.paint(frame, cols, 4);
    }
    check(`${cols} columns: the screen is the same whether the terminal draws isolate marks as cells or not`, plain.dump() === cells.dump(), `\n${plain.dump()}\n--\n${cells.dump()}`);
    check('... the first letter is not lost, no mark is left in a cell, nothing ran past the edge or onto the next row', cells.text(0).startsWith(`evil ${he} end`) && !/[\u2066-\u2069]/.test(cells.dump()) && cells.overflow === 0 && cells.text(1).startsWith('\u2502 next row') && cells.text(3) === 'last row stays as it is', cells.dump());
  }
  // The whole layout with right-to-left names and texts.
  let bad = '';
  for (let n = 0; n < 120 && !bad; n++) {
    const cols = pick([30, 60, 80, 100]);
    const rows = pick([9, 24]);
    const m = randomModel();
    m.title = `${he} ${m.title}`;
    m.hint = `${m.hint} ${he}`;
    const frame = layout(m, cols, rows).frame;
    const plain = new VTerm(cols, rows);
    const cells = new VTerm(cols, rows, undefined, true);
    for (const t of [plain, cells]) {
      const p = new Painter((x) => t.write(x), true);
      p.enter();
      p.paint(frame, cols, rows);
    }
    if (plain.state() !== cells.state()) bad = `${cols}x${rows}`;
    if (cells.overflow) bad = `overflow at ${cols}x${rows}`;
  }
  check('120 random screens with right-to-left text: the same on both kinds of terminal', !bad, bad);
}

// ---------- Layout ----------
{
  const m = randomModel();
  const small = layout(m, MIN_COLS - 1, 30);
  check('too narrow: says so, plainly', small.info.small && draw(small.frame, MIN_COLS - 1, 30).text(0).startsWith('Too small'));
  const low = layout(m, 100, MIN_ROWS - 1);
  check('too low: says so', low.info.small && low.frame.cursor === null);
  for (const [c, r] of [[1, 1], [2, 5], [5, 2], [MIN_COLS, MIN_ROWS], [WIDE_COLS, MIN_ROWS], [400, 100]] as const) {
    let ok = true;
    try {
      for (let n = 0; n < 40; n++) {
        const f = layout(randomModel(), c, r).frame;
        if (f.rows.length !== Math.max(1, r)) ok = false;
        draw(f, c, r);
      }
    } catch {
      ok = false;
    }
    check(`any model lays out at ${c}x${r}`, ok);
  }
  const chatM: Model = {
    status: 'online', title: 'Ann', sub: 'timer 1 day', unread: 2, focus: 'box',
    list: { sel: 0, top: 0, filter: '', items: [{ kind: 'chat', key: 'a', name: 'Ann', preview: 'hello', time: '12:03', marks: '(2)', fresh: true, open: true }] },
    chat: { notices: [], sel: null, anchor: null, freshFrom: null, closed: '', items: [{ kind: 'msg', key: 'm1', own: false, head: 'Ann', time: '12:03', labels: [], blocks: [{ kind: 'p', spans: [{ text: 'hello' }] }], extra: [], reacts: '', tail: '' }] },
    box: editOf('hi'), boxHead: '', alerts: [], hint: 'hint', flash: null, ask: '', overlay: null,
  };
  const wide = layout(chatM, 100, 20);
  const ws = draw(wide.frame, 100, 20);
  const wtext = Array.from({ length: 20 }, (_, y) => ws.text(y)).join('\n');
  check('wide: the list and the chat side by side', wide.info.wide && /Ann +12:03 +\u2502/.test(wtext) && wtext.includes('hello') && wtext.includes('> hi'));
  check('the top line: connection, the chat, its timer, unread', /cha7 \u00b7 online +Ann \u00b7 timer 1 day +2 unread/.test(ws.text(0)), ws.text(0));
  check('the cursor is in the message box, after the text', wide.frame.cursor?.y === 18 && wide.frame.cursor?.x === 4);
  const narrow = layout(chatM, 60, 20);
  const ns = draw(narrow.frame, 60, 20);
  const ntext = Array.from({ length: 20 }, (_, y) => ns.text(y)).join('\n');
  check('narrow, in the chat: the chat alone', !narrow.info.wide && ntext.includes('hello') && !ntext.includes('(2)'));
  const nlist = layout({ ...chatM, focus: 'list' }, 60, 20);
  const ls = Array.from({ length: 20 }, (_, y) => draw(nlist.frame, 60, 20).text(y)).join('\n');
  check('narrow, in the list: the list alone, no message box', ls.includes('(2)') && !ls.includes('> hi') && !ls.includes('hello\n'));
  const grown = layout({ ...chatM, box: editOf('1\n2\n3\n4\n5\n6\n7\n8') }, 100, 30);
  const gs = Array.from({ length: 30 }, (_, y) => draw(grown.frame, 100, 30).text(y));
  check('the box grows to five rows, then scrolls: the caret row stays in view', gs.slice(24, 29).map((l) => l.trim().slice(-1)).join('') === '45678' && grown.frame.cursor?.y === 28, gs.slice(22, 30).join('|'));

  // Scrolling by anchor.
  const items: LogItem[] = Array.from({ length: 30 }, (_, i) => ({ kind: 'msg', key: `m${i}`, own: false, head: i % 5 === 0 ? 'Ann' : null, time: '12:03', labels: [], blocks: [{ kind: 'p', spans: [{ text: `message ${i} ` + 'word '.repeat(i % 7 * 6) }] }], extra: [], reacts: '', tail: '' }));
  const keys = logLines(items, 60, null).map((l) => l.key);
  check('no anchor: the newest row is the last on screen', resolveTop(keys, null, 10) === keys.length - 10);
  const anc = anchorAt(keys, 7, 10);
  check('an anchor names a message and a row in it, and finds its row again', !!anc && resolveTop(keys, anc, 10) === 7);
  const wider = logLines(items, 90, null).map((l) => l.key);
  check('after a resize the same message is still first', !!anc && wider[resolveTop(wider, anc, 10)] === anc.key);
  check('at the bottom the anchor is dropped', anchorAt(keys, keys.length - 10, 10) === null && anchorAt(keys, 9999, 10) === null);
  const rv = reveal(keys, keys.length - 10, 10, 'm3');
  const top = resolveTop(keys, rv, 10);
  check('a chosen message is brought into view', keys.slice(top, top + 10).includes('m3') && keys.indexOf('m3') >= top);
  const longer = [...items, ...Array.from({ length: 4 }, (_, i): LogItem => ({ kind: 'msg', key: `n${i}`, own: false, head: null, time: '12:09', labels: [], blocks: [{ kind: 'p', spans: [{ text: 'new' }] }], extra: [], reacts: '', tail: '' }))];
  const up = layout({ ...chatM, chat: { ...chatM.chat!, items: longer, anchor: { key: 'm2', off: 0 }, freshFrom: 'n0' } }, 100, 20);
  const us = Array.from({ length: 20 }, (_, y) => draw(up.frame, 100, 20).text(y)).join('\n');
  check('scrolled up with new messages under the view: says how many are below', /4 new messages below/.test(us), us);
  const stuck = layout({ ...chatM, chat: { ...chatM.chat!, items: longer, anchor: null, freshFrom: null } }, 100, 20);
  check('at the bottom: no such line', !Array.from({ length: 20 }, (_, y) => draw(stuck.frame, 100, 20).text(y)).join('\n').includes('below'));

  // Formatted text.
  const rich = richLines(
    [
      { kind: 'p', spans: [{ text: 'bold', b: true }, { text: ' and a ' }, { text: 'label', href: 'https://example.com/the/whole/address?x=1', host: 'example.com' }, { text: ' ' }, { text: 'secret', sp: 0 }, { text: ' more', sp: 0 }, { text: ' ' }, { text: 'x=1', code: true }] },
      { kind: 'list', ordered: false, items: [{ box: 'done', blocks: [{ kind: 'p', spans: [{ text: 'milk' }] }] }, { box: 'open', blocks: [{ kind: 'p', spans: [{ text: 'bread' }] }] }] },
      { kind: 'quote', blocks: [{ kind: 'p', spans: [{ text: 'quoted' }] }] },
    ],
    200,
  ).map((l) => l.map((c) => c.g).join(''));
  check('a link with its own text shows the whole address behind it', rich[0].includes('label <https://example.com/the/whole/address?x=1>'));
  check('a spoiler stays hidden', !rich[0].includes('secret') && !rich[0].includes('more') && rich[0].includes('\u2592\u2592\u2592'));
  check('code keeps its marks, a checklist its boxes, a quote its bar', rich[0].includes('`x=1`') && rich[1] === '[x] milk' && rich[2] === '[ ] bread' && rich[3] === '\u2502 quoted');
  check('every row of formatted text fits its width', richLines([{ kind: 'p', spans: [{ text: 'word '.repeat(80) + '\u4f60'.repeat(50) }] }], 23).every((l) => l.reduce((n, c) => n + c.w, 0) <= 23));
  check('a selected message is marked by a sign, not by colour alone', logLines(items, 60, 'm4').filter((l) => l.key === 'm4').every((l) => l.segs[0].text === '>'));
  check('widths: a hint never runs past the screen', textWidth(draw(layout({ ...chatM, hint: 'x'.repeat(500) }, 100, 20).frame, 100, 20).text(19)) <= 100);
}

// ---------- NO_COLOR ----------
{
  const m = { ...randomModel(), alerts: [{ text: 'error', s: RED | BOLD }], overlay: null };
  let plain = '';
  const p = new Painter((s) => (plain += s), false);
  p.enter();
  p.paint(layout(m, 100, 30).frame, 100, 30);
  check('without colours no colour code is written; bold and the like stay', [...plain.matchAll(/\x1b\[([0-9;]*)m/g)].every((x) => x[1].split(';').every((n) => Number(n) < 30)) && /\x1b\[0;1m/.test(plain));
  let col = '';
  const pc = new Painter((s) => (col += s), true);
  pc.enter();
  pc.paint(layout(m, 100, 30).frame, 100, 30);
  check('with colours only red, green and cyan of the standard ones are ever used', [...col.matchAll(/\x1b\[([0-9;]*)m/g)].every((x) => x[1].split(';').every((n) => ['0', '1', '2', '3', '4', '7', '9', '31', '32', '36'].includes(n))) && /;31m/.test(col));
}

// ---------- The read rule ----------
{
  const log: string[] = [];
  const rule = new ReadRule({ show: (on) => log.push(on ? 'on' : 'off'), mark: (c) => log.push(`mark ${c}`) });
  const took = (): string => log.splice(0).join(',');
  let now = 1_000_000;

  check('at the start nobody is looking', rule.looking === null && rule.due() === null && took() === '');
  rule.tick(now + 10 * QUIET_MS);
  check('time alone turns nothing on', took() === '' && rule.looking === null);
  rule.focus(true);
  check('the terminal getting the focus turns nothing on', took() === '' && rule.looking === null);
  rule.key(null, now);
  rule.key(null, now + 5);
  check('keys in the chat list turn nothing on', took() === '' && rule.looking === null);

  rule.key('ann', (now += 100), true);
  check('Enter opens a chat: looking, and the app marks it as it opens (no second mark)', took() === 'on' && rule.looking === 'ann');
  rule.key('ann', (now += 30_000));
  rule.key('ann', (now += 30_000));
  rule.tick(now + QUIET_MS - 1);
  check('keys in the chat keep it on; not off before a full minute without one', took() === '' && rule.looking === 'ann' && rule.due() === now + QUIET_MS);
  rule.tick(now + QUIET_MS);
  check('a minute without a key: off', took() === 'off' && rule.looking === null && rule.due() === null);
  rule.tick(now + 5 * QUIET_MS);
  check('and stays off, without a second "off"', took() === '');

  // A message arrives now: no call into the rule at all. The next key in the chat marks it.
  rule.key('ann', (now += 200_000));
  check('the next key in the chat: looking again, and what came meanwhile is marked', took() === 'on,mark ann');

  rule.focus(false);
  check('the terminal loses the focus: off at once', took() === 'off' && rule.looking === null);
  rule.focus(false);
  rule.focus(true);
  check('focus back: still off (no key was pressed)', took() === '' && rule.looking === null);
  rule.key('ann', (now += 50));
  check('a key after that: on, marked', took() === 'on,mark ann');

  rule.key(null, (now += 50));
  check('the keyboard leaves the chat (Tab to the list, a help page): off at once', took() === 'off');
  rule.key(null, (now += 50));
  check('moving through the list afterwards: nothing', took() === '');

  rule.key('ann', (now += 50));
  took();
  rule.key('bo', (now += 50), true);
  check('another chat is opened: off for the old one, on for the new (which marks itself)', took() === 'off,on' && rule.looking === 'bo');
  rule.key('ann', (now += 50));
  check('back in a chat that was open all along: marked by the rule', took() === 'off,on,mark ann');
  rule.off();
  rule.off();
  check('the chat is closed: off, once', took() === 'off' && rule.looking === null);

  const short = new ReadRule({ show: (on) => log.push(on ? 'on' : 'off'), mark: () => {} }, 500);
  short.key('ann', 0, true);
  short.tick(499);
  const still = short.looking;
  short.tick(500);
  check('the quiet time is the rule own number', still === 'ann' && short.looking === null && took() === 'on,off');
}

console.log(failures ? `\ntui-paint: ${failures} FAILED (${passed} passed)` : `tui-paint: all ${passed} passed`);
process.exit(failures ? 1 : 0);
