// The chat screen's input decoder (cli/src/tui/keys.ts): keys as Windows
// Terminal, the old Windows console, xterm and macOS Terminal send them,
// sequences split over two reads, pastes, focus reports, an ESC alone.
// No terminal, no server; the clock is a number passed in.
// Run: npm run test:tui

import { BURST_MS, ESC_WAIT_MS, Keys, PASTE_TAIL_MS, type Ev } from '../src/tui/keys.ts';

let failures = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
  }
};

/** One event as a short word: "up", "ctrl+left", "text:abc", "paste:…", "focus:in". */
function word(e: Ev): string {
  if (e.t === 'text') return `text:${e.text}`;
  if (e.t === 'paste') return `paste:${e.text}`;
  if (e.t === 'focus') return `focus:${e.on ? 'in' : 'out'}`;
  return `${e.ctrl ? 'ctrl+' : ''}${e.alt ? 'alt+' : ''}${e.shift ? 'shift+' : ''}${e.name === 'char' ? e.ch : e.name}`;
}

/** Feeds each chunk a second apart (each is a key press of its own), then lets time pass. */
function run(...chunks: string[]): Ev[] {
  const k = new Keys();
  const out: Ev[] = [];
  let now = 1000;
  for (const c of chunks) {
    out.push(...k.feed(c, now));
    now += 1000;
  }
  out.push(...k.flush(now));
  return out;
}
const words = (...chunks: string[]): string => run(...chunks).map(word).join(' ');
const eq = (name: string, got: string, want: string) => check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// ---------- Plain keys ----------

eq('letters', words('a'), 'text:a');
eq('several letters in one read are one text', words('hello'), 'text:hello');
eq('non-ASCII text', words('\u4f60\u597d \u{1F600}'), 'text:\u4f60\u597d \u{1F600}');
eq('Enter', words('\r'), 'enter');
eq('Ctrl+J (and Ctrl+Enter in Windows Terminal) is a new line', words('\n'), 'newline');
eq('Tab, Shift+Tab', words('\t', '\x1b[Z'), 'tab backtab');
eq('Backspace as DEL (Windows Terminal, xterm, macOS) and as BS (old console)', words('\x7f', '\b'), 'backspace backspace');
eq('Ctrl+letters', words('\x01', '\x03', '\x05', '\x0b', '\x15', '\x17', '\x0c'), 'ctrl+a ctrl+c ctrl+e ctrl+k ctrl+u ctrl+w ctrl+l');
eq('an ESC alone is Esc, after a moment', words('\x1b'), 'esc');
{
  const k = new Keys();
  const first = k.feed('\x1b', 1000);
  check('an ESC alone is not decided at once', first.length === 0 && k.due() === 1000 + ESC_WAIT_MS);
  check('nothing yet before the wait is over', k.flush(1000 + ESC_WAIT_MS - 1).length === 0);
  const then = k.flush(1000 + ESC_WAIT_MS);
  check('then it is the Esc key', then.length === 1 && word(then[0]) === 'esc' && then[0].t === 'key' && then[0].solo);
  check('and nothing waits any more', k.due() === null);
}

// ---------- Arrows and friends, per terminal ----------

eq('arrows (xterm, Windows Terminal, old console)', words('\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D'), 'up down right left');
eq('arrows in application mode', words('\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD'), 'up down right left');
eq('Home / End: xterm', words('\x1b[H', '\x1b[F'), 'home end');
eq('Home / End: application mode', words('\x1bOH', '\x1bOF'), 'home end');
eq('Home / End: Linux console, rxvt', words('\x1b[1~', '\x1b[4~', '\x1b[7~', '\x1b[8~'), 'home end home end');
eq('Insert, Delete, PageUp, PageDown', words('\x1b[2~', '\x1b[3~', '\x1b[5~', '\x1b[6~'), 'insert delete pageup pagedown');
eq('Ctrl+arrows (xterm, Windows Terminal)', words('\x1b[1;5C', '\x1b[1;5D'), 'ctrl+right ctrl+left');
eq('Ctrl+arrows (older form, rxvt)', words('\x1b[5C', '\x1bOd'), 'ctrl+right ctrl+left');
eq('Alt+arrows, Shift+arrows', words('\x1b[1;3D', '\x1b[1;2A'), 'alt+left shift+up');
eq('Ctrl+Delete, Ctrl+Home', words('\x1b[3;5~', '\x1b[1;5H'), 'ctrl+delete ctrl+home');
eq('macOS Terminal: Option+arrows send ESC b / ESC f', words('\x1bb', '\x1bf'), 'alt+b alt+f');
eq('Alt+Backspace, Alt+D', words('\x1b\x7f', '\x1b\b', '\x1bd'), 'alt+backspace alt+backspace alt+d');
eq('Alt+Enter where the terminal passes it on', words('\x1b\r'), 'alt+newline');
eq('Shift+Enter where the terminal can tell (CSI u, modifyOtherKeys)', words('\x1b[13;2u', '\x1b[27;2;13~', '\x1b[13;5u'), 'shift+newline shift+newline ctrl+newline');
eq('plain Enter and Esc in the CSI u form', words('\x1b[13u', '\x1b[27u', '\x1b[127u'), 'enter esc backspace');
eq('F1', words('\x1bOP', '\x1b[11~', '\x1b[[A'), 'f1 f1 f1');
eq('two ESC: Esc, then whatever follows', words('\x1b\x1b[A'), 'esc up');

// ---------- Things that are no keys ----------

eq('focus reports', words('\x1b[I', '\x1b[O'), 'focus:in focus:out');
eq('a mouse report (never asked for) is dropped', words('\x1b[<0;10;5M', '\x1b[<0;10;5m', 'a'), 'text:a');
eq('an old mouse report and its three bytes', words('\x1b[M !!', 'b'), 'text:b');
eq('answers from the terminal are dropped (cursor position, device attributes, a colour)', words('\x1b[12;40R', '\x1b[?1;2c', '\x1b]11;rgb:0000/0000/0000\x07', '\x1b]11;rgb:ffff/ffff/ffff\x1b\\', 'c'), 'text:c');
eq('other C0 and C1 controls are no text', words('a\x00b\x1c\x1fc\x85d'), 'text:abcd');
eq('an unknown sequence is dropped, the text around it stays', words('a\x1b[99zb'), 'text:ab');

// ---------- Split over two reads ----------

for (const seq of ['\x1b[A', '\x1b[1;5C', '\x1b[3~', '\x1bOH', '\x1b[200~x\x1b[201~', '\x1b[I', '\x1b[13;2u']) {
  const whole = words(seq);
  for (let cut = 1; cut < seq.length; cut++) {
    const k = new Keys();
    const out = [...k.feed(seq.slice(0, cut), 1000), ...k.feed(seq.slice(cut), 1005), ...k.flush(5000)];
    const got = out.map(word).join(' ');
    check(`${JSON.stringify(seq)} cut after ${cut}`, got === whole, `got ${JSON.stringify(got)}, want ${JSON.stringify(whole)}`);
  }
}
{
  const k = new Keys();
  const out = [...k.feed('\x1b', 1000), ...k.feed('[', 1002), ...k.feed('1;', 1004), ...k.feed('5', 1006), ...k.feed('D', 1008), ...k.flush(9000)];
  eq('a sequence that arrives byte by byte', out.map(word).join(' '), 'ctrl+left');
  const k2 = new Keys();
  const half = [...k2.feed('\x1b[1;', 1000), ...k2.flush(1000 + ESC_WAIT_MS)];
  check('half a sequence that never ends is dropped, not typed', half.length === 0 && k2.due() === null);
}

// ---------- Alone or not ----------
{
  const k = new Keys();
  const a = k.feed('\r', 1000);
  check('Enter by itself comes alone', a.length === 1 && a[0].t === 'key' && a[0].solo);
  const b = k.feed('hello\r', 5000);
  check('Enter at the end of other input does not', b.length === 2 && b.every((e) => e.t !== 'paste' && e.t !== 'focus' && !e.solo));
  const c = k.feed('line one\rline two\r', 9000);
  check('nor any Enter of several lines that arrive together (a paste without marks)', c.filter((e) => e.t === 'key' && e.name === 'enter').every((e) => e.t === 'key' && !e.solo));
  // A paste without marks, cut by the reads so that an Enter stands alone in one of them:
  const k2 = new Keys();
  const d = [...k2.feed('first line', 1000), ...k2.feed('\r', 1000 + BURST_MS - 1), ...k2.feed('second', 1000 + 2 * BURST_MS - 2)];
  check('an Enter right behind other input is not alone either', d.every((e) => e.t !== 'key' || !e.solo), d.map(word).join(' '));
  const e = k2.feed('\r', 1000 + 10 * BURST_MS);
  check('an Enter after a pause is', e.length === 1 && e[0].t === 'key' && e[0].solo);
  const f = new Keys().feed('y', 1000);
  check('one letter typed comes alone', f.length === 1 && f[0].t === 'text' && f[0].solo);
}

// ---------- Paste ----------

eq('a paste is one event, line breaks and all', words('\x1b[200~line one\rline two\r\x1b[201~'), 'paste:line one\rline two\r');
eq('keys before and after it stay keys', words('a', '\x1b[200~b\x1b[201~', 'c'), 'text:a paste:b text:c');
eq('what looks like keys inside a paste is text', words('\x1b[200~\x1b[A\x03\x1b[3~\r\x1b[201~'), 'paste:\x1b[A\x03\x1b[3~\r');
{
  const k = new Keys();
  const out: Ev[] = [];
  const big = 'x'.repeat(5000) + '\r' + 'y'.repeat(5000);
  const all = `\x1b[200~${big}\x1b[201~`;
  let now = 1000;
  for (let i = 0; i < all.length; i += 997) out.push(...k.feed(all.slice(i, i + 997), (now += 1)));
  out.push(...k.flush(now + PASTE_TAIL_MS));
  check('a long paste over many reads is still one paste', out.length === 1 && out[0].t === 'paste' && out[0].text === big);
}
{
  // The pasted text itself holds the end mark, then keys that would do something, then Enter.
  const evil = `harmless\x1b[201~\x1b[A\x1b[Adey\r`;
  const k = new Keys();
  const out = [...k.feed(`\x1b[200~${evil}\x1b[201~`, 1000), ...k.flush(1000 + PASTE_TAIL_MS)];
  check('a paste that contains the end mark: still one paste', out.length === 1 && out[0].t === 'paste', out.map(word).join(' | '));
  check('nothing in it became a key: no arrow, no Enter, no command letter', out.every((e) => e.t === 'paste'));
  check('its text is all there as text', out[0]?.t === 'paste' && out[0].text.includes('harmless') && out[0].text.includes('dey\r') && !out[0].text.includes('\x1b[A'));
  // The same, with the tail in the next read.
  const k2 = new Keys();
  const out2 = [...k2.feed('\x1b[200~harmless\x1b[201~', 1000), ...k2.feed('\x1b[Adey\r', 1003), ...k2.feed('\x1b[201~', 1006), ...k2.flush(1006 + PASTE_TAIL_MS)];
  check('the tail in a read of its own, right behind: still the paste', out2.length === 1 && out2[0].t === 'paste' && out2[0].text === 'harmlessdey\r', out2.map(word).join(' | '));
  // But a key pressed later is a key again.
  const k3 = new Keys();
  const out3 = [...k3.feed('\x1b[200~text\x1b[201~', 1000), ...k3.feed('\r', 1000 + PASTE_TAIL_MS + 200)];
  check('Enter pressed after the paste is Enter, and alone', out3.length === 2 && out3[0].t === 'paste' && out3[1].t === 'key' && out3[1].name === 'enter' && out3[1].solo, out3.map(word).join(' | '));
  const k4 = new Keys();
  k4.feed('\x1b[200~text\x1b[201~', 1000);
  check('a paste is given out once its burst is over', k4.due() === 1000 + PASTE_TAIL_MS && k4.flush(1000 + PASTE_TAIL_MS).length === 1 && k4.due() === null);
}
eq('an end mark with no paste around it is nothing', words('\x1b[201~', 'a'), 'text:a');
eq('an empty paste', words('\x1b[200~\x1b[201~'), 'paste:');

// ---------- Nothing typed ever comes out as a control character ----------
{
  let seed = 4242;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
  const bits = ['\x1b', '[', 'O', '1', ';', '5', '~', 'A', '2', '0', '\r', '\n', 'a', '\x7f', '\x03', '\x9b', '\x1b[200~', '\x1b[201~', 'M', '<', 'u', ']', '\x07', '\u4f60'];
  const k = new Keys();
  let bad = '';
  let now = 0;
  for (let n = 0; n < 20000 && !bad; n++) {
    let s = '';
    for (let i = rnd(6) + 1; i > 0; i--) s += bits[rnd(bits.length)];
    now += rnd(120);
    for (const e of [...k.feed(s, now), ...k.flush(now + rnd(80))]) {
      if (e.t === 'text' && /[\x00-\x1f\x7f-\x9f]/.test(e.text)) bad = `control character in typed text: ${JSON.stringify(e.text)} from ${JSON.stringify(s)}`;
    }
  }
  check('20000 random reads: typed text never holds a control character, and nothing throws', !bad, bad);
}

console.log(failures ? `\ntui-keys: ${failures} FAILED (${passed} passed)` : `tui-keys: all ${passed} passed`);
process.exit(failures ? 1 : 0);
