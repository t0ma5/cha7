// What the terminal sends, turned into keys, typed text, pastes and focus
// changes. Pure: text in, events out; the clock is passed in.
//
// Terminals differ in how they send a key (Windows Terminal, the old Windows
// console, xterm and its relatives, macOS Terminal): every form known for a
// key is taken. A sequence may arrive split over two reads; what is not
// complete waits for the next one. An ESC with nothing after it for
// ESC_WAIT_MS is the Esc key.
//
// Pasted text never acts as keys. With bracketed paste the terminal marks it,
// and everything between the marks is one `paste` event. Where a paste hides
// an end mark in its own text, what follows it in the same burst still belongs
// to the paste. Without bracketed paste (the old Windows console) a paste
// looks like fast typing: every event says whether it came alone (`solo`),
// and the screen acts on Enter and on command letters only then.

export type KeyName =
  | 'enter' | 'newline' | 'esc' | 'tab' | 'backtab' | 'backspace' | 'delete' | 'insert'
  | 'up' | 'down' | 'left' | 'right' | 'home' | 'end' | 'pageup' | 'pagedown' | 'f1'
  | 'char';

export type Ev =
  /** A key that is no text. `char`: a letter pressed with Ctrl or Alt (`ch`, lower case). */
  | { t: 'key'; name: KeyName; ch?: string; ctrl?: boolean; alt?: boolean; shift?: boolean; solo: boolean }
  /** Typed text: one letter, or several that arrived together. */
  | { t: 'text'; text: string; solo: boolean }
  /** Pasted text, as the terminal sent it (still to be cleaned). */
  | { t: 'paste'; text: string }
  /** The terminal window got or lost the focus. */
  | { t: 'focus'; on: boolean };

/** An ESC alone for this long is the Esc key. */
export const ESC_WAIT_MS = 50;
/** Input that follows other input sooner than this did not come from a finger: a paste, or keys held back by a slow line. */
export const BURST_MS = 20;
/** After a paste's end mark, what arrives within this time still belongs to the paste. */
export const PASTE_TAIL_MS = 50;

const PASTE_ON = '\x1b[200~';
const PASTE_OFF = '\x1b[201~';

/** Final byte of a CSI sequence. */
const isFinal = (c: number): boolean => c >= 0x40 && c <= 0x7e;

/** xterm's modifier number (1 + shift 1, alt 2, ctrl 4). */
function mods(n: number): { shift?: boolean; alt?: boolean; ctrl?: boolean } {
  const m = Math.max(0, n - 1);
  return { ...(m & 1 ? { shift: true } : {}), ...(m & 2 ? { alt: true } : {}), ...(m & 4 ? { ctrl: true } : {}) };
}

const TILDE: Record<number, KeyName> = { 1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end', 11: 'f1' };
const LETTER: Record<string, KeyName> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', P: 'f1', Z: 'backtab' };
/** rxvt: Ctrl+arrow as ESC O a/b/c/d. */
const RXVT_CTRL: Record<string, KeyName> = { a: 'up', b: 'down', c: 'right', d: 'left' };

type Raw = { t: 'key'; name: KeyName; ch?: string; ctrl?: boolean; alt?: boolean; shift?: boolean } | { t: 'text'; text: string } | { t: 'paste'; text: string } | { t: 'focus'; on: boolean };

export class Keys {
  /** The start of a sequence that is not complete yet. */
  private buf = '';
  /** Inside a bracketed paste: its text so far (null: not in one). */
  private paste: string | null = null;
  /** The paste's end mark came: what follows at once is still added (see PASTE_TAIL_MS). */
  private tail = false;
  private lastAt = -Infinity;

  /** When `flush` should be called (a time as passed to `feed`), or null when nothing waits. */
  due(): number | null {
    if (this.paste !== null && this.tail) return this.lastAt + PASTE_TAIL_MS;
    if (this.buf && this.paste === null) return this.lastAt + ESC_WAIT_MS;
    return null;
  }

  /** Time passed with nothing new: a paste that ended is given out, an ESC alone is the Esc key. */
  flush(now: number): Ev[] {
    const out: Ev[] = [];
    if (this.paste !== null && this.tail && now - this.lastAt >= PASTE_TAIL_MS) {
      out.push({ t: 'paste', text: this.paste });
      this.paste = null;
      this.tail = false;
    }
    if (this.buf && this.paste === null && now - this.lastAt >= ESC_WAIT_MS) {
      // Half a sequence that never got its end: an ESC alone is the key, anything longer is dropped.
      const only = this.buf === '\x1b';
      this.buf = '';
      if (only) out.push({ t: 'key', name: 'esc', solo: true });
    }
    return out;
  }

  feed(chunk: string, now: number): Ev[] {
    const quick = now - this.lastAt < BURST_MS;
    const raw: Raw[] = [];
    // A paste whose burst was over before this came: it is given out first, and this is looked at by itself.
    let before = 0;
    if (this.paste !== null && this.tail && now - this.lastAt >= PASTE_TAIL_MS) {
      raw.push({ t: 'paste', text: this.paste });
      this.paste = null;
      this.tail = false;
      before = 1;
    }
    const hadBuf = this.buf !== '';
    this.lastAt = now;
    let s = this.buf + chunk;
    this.buf = '';
    while (s) {
      if (this.paste !== null) {
        s = this.inPaste(s);
        continue;
      }
      const i = s.indexOf(PASTE_ON);
      const head = i < 0 ? s : s.slice(0, i);
      const left = this.parse(head, raw, i < 0);
      if (i < 0) {
        this.buf = left;
        break;
      }
      this.paste = '';
      this.tail = false;
      s = s.slice(i + PASTE_ON.length);
    }
    const solo = raw.length - before === 1 && !quick && !hadBuf && !this.buf && this.paste === null;
    return raw.map((e) => (e.t === 'key' || e.t === 'text' ? { ...e, solo } : e));
  }

  /** Inside a paste: takes text up to the end mark. Returns what is left to look at. */
  private inPaste(s: string): string {
    if (this.tail) {
      // Past an end mark: all of this still belongs to the paste; further marks are no text.
      // Whatever looks like a key sequence in it is no text either.
      this.paste += s.replace(/\x1b\[[0-9;?<=>]*[@-~]/g, '');
      return '';
    }
    const j = s.indexOf(PASTE_OFF);
    if (j < 0) {
      // The end mark may be cut in two by the read: keep back what could be its start.
      let keep = 0;
      for (let n = Math.min(PASTE_OFF.length - 1, s.length); n > 0; n--) {
        if (PASTE_OFF.startsWith(s.slice(s.length - n))) {
          keep = n;
          break;
        }
      }
      this.paste += s.slice(0, s.length - keep);
      this.buf = s.slice(s.length - keep);
      return '';
    }
    this.paste += s.slice(0, j);
    this.tail = true;
    return s.slice(j + PASTE_OFF.length);
  }

  /**
   * Keys and text outside a paste. Returns the start of a sequence that is
   * not complete (only when `last`: more may come with the next read).
   */
  private parse(s: string, out: Raw[], last: boolean): string {
    let text = '';
    const flushText = () => {
      if (text) out.push({ t: 'text', text });
      text = '';
    };
    const key = (name: KeyName, m: { shift?: boolean; alt?: boolean; ctrl?: boolean; ch?: string } = {}) => {
      flushText();
      out.push({ t: 'key', name, ...m });
    };
    let i = 0;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if (c === 0x1b || c === 0x9b) {
        const csi8 = c === 0x9b;
        const n = csi8 ? 0x5b : s.charCodeAt(i + 1);
        if (!csi8 && i + 1 >= s.length) {
          if (last) {
            flushText();
            return s.slice(i);
          }
          key('esc');
          i++;
          continue;
        }
        const body = csi8 ? i + 1 : i + 2;
        if (n === 0x5b) {
          // CSI: parameters, then one final byte.
          let j = body;
          while (j < s.length && !isFinal(s.charCodeAt(j))) j++;
          if (j >= s.length || (s[j] === '[' && j === body && j + 1 >= s.length)) {
            if (last && s.length - i < 64) {
              flushText();
              return s.slice(i);
            }
            i = s.length;
            continue;
          }
          const params = s.slice(body, j);
          const fin = s[j];
          i = j + 1;
          if (fin === '[' && params === '') {
            // Linux console: a function key is ESC [ [ and one letter (A is F1).
            if (s[i] === 'A') key('f1');
            i++;
            continue;
          }
          if (fin === 'M' && params === '') {
            i += 3; // an old mouse report (never asked for): its three bytes are no text
            continue;
          }
          this.csi(params, fin, key, out, flushText);
          continue;
        }
        if (n === 0x4f) {
          // SS3: one letter (arrows and Home/End in "application" mode, F1).
          if (body >= s.length) {
            if (last) {
              flushText();
              return s.slice(i);
            }
            i = s.length;
            continue;
          }
          const ch = s[body];
          i = body + 1;
          if (LETTER[ch] && ch !== 'Z') key(LETTER[ch]);
          else if (RXVT_CTRL[ch]) key(RXVT_CTRL[ch], { ctrl: true });
          continue;
        }
        if (n === 0x5d || n === 0x50 || n === 0x5f || n === 0x5e || n === 0x58) {
          // OSC, DCS, APC, PM, SOS: an answer from the terminal, never a key. Dropped up to its end.
          let j = body;
          let endAt = -1;
          for (; j < s.length; j++) {
            const d = s.charCodeAt(j);
            if (d === 0x07 || d === 0x9c) {
              endAt = j + 1;
              break;
            }
            if (d === 0x1b && s[j + 1] === '\\') {
              endAt = j + 2;
              break;
            }
          }
          if (endAt < 0) {
            if (last && s.length - i < 4096) {
              flushText();
              return s.slice(i);
            }
            i = s.length;
            continue;
          }
          i = endAt;
          continue;
        }
        // ESC and one more character: Alt with that key.
        i = body;
        if (n === 0x0d || n === 0x0a) key('newline', { alt: true });
        else if (n === 0x7f || n === 0x08) key('backspace', { alt: true });
        else if (n === 0x1b) {
          key('esc');
          i = body - 1; // the second ESC starts over
        } else if (n >= 0x20 && n < 0x7f) key('char', { alt: true, ch: s[body - 1].toLowerCase() });
        else if (n >= 0xd800 && n <= 0xdbff) i = body + 1;
        continue;
      }
      if (c < 0x20 || c === 0x7f) {
        i++;
        if (c === 0x0d) key('enter');
        else if (c === 0x0a) key('newline');
        else if (c === 0x09) key('tab');
        else if (c === 0x7f || c === 0x08) key('backspace');
        else if (c >= 0x01 && c <= 0x1a) key('char', { ctrl: true, ch: String.fromCharCode(c + 0x60) });
        continue;
      }
      if (c >= 0x80 && c <= 0x9f) {
        i++; // any other C1 control: no text
        continue;
      }
      text += s[i];
      i++;
    }
    flushText();
    return '';
  }

  private csi(
    params: string,
    fin: string,
    key: (name: KeyName, m?: { shift?: boolean; alt?: boolean; ctrl?: boolean; ch?: string }) => void,
    out: Raw[],
    flushText: () => void,
  ): void {
    // Anything with a private marker (a mouse report, an answer to a question): no key.
    if (/[^0-9;]/.test(params)) return;
    const p = params === '' ? [] : params.split(';').map((x) => (x === '' ? 0 : Number(x)));
    if (fin === 'I' || fin === 'O') {
      if (p.length) return;
      flushText();
      out.push({ t: 'focus', on: fin === 'I' });
      return;
    }
    if (fin === '~') {
      if (p[0] === 201 || p[0] === 200) return; // a paste mark with no paste around it
      // xterm "modifyOtherKeys": ESC [ 27 ; modifier ; code ~
      if (p[0] === 27 && p.length === 3) return this.other(p[2], p[1], key);
      const name = TILDE[p[0]];
      if (name) key(name, mods(p[1] ?? 1));
      return;
    }
    if (fin === 'u') return this.other(p[0] ?? 0, p[1] ?? 1, key); // the "CSI u" form
    const name = LETTER[fin];
    if (!name) return;
    if (fin === 'Z') return key('backtab');
    // ESC [ 1 ; 5 C, and the short form ESC [ 5 C of older terminals.
    key(name, mods(p.length >= 2 ? p[1] : p.length === 1 && p[0] > 1 ? p[0] : 1));
  }

  /** A key sent by its code with a modifier number (Shift+Enter and the like, where the terminal tells them apart). */
  private other(code: number, mod: number, key: (name: KeyName, m?: { shift?: boolean; alt?: boolean; ctrl?: boolean; ch?: string }) => void): void {
    const m = mods(mod);
    const held = !!(m.shift || m.alt || m.ctrl);
    if (code === 13 || code === 10) return key(held ? 'newline' : 'enter', m);
    if (code === 27) return key('esc');
    if (code === 9) return key(m.shift ? 'backtab' : 'tab');
    if (code === 127 || code === 8) return key('backspace', m);
    if (code >= 0x20 && code < 0x7f && (m.ctrl || m.alt)) return key('char', { ...m, ch: String.fromCharCode(code).toLowerCase() });
  }
}
