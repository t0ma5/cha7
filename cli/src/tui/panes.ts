// The three pages the chat screen lays over the chats: a list to pick from
// (forward to, starred, scheduled, who is in a new group), a line to type in
// (a contact's link, a message for later) and one message to read (a long
// note, a checklist). What is in them and which keys move it; what a choice
// does is the screen's (screen.ts). No terminal, no clock of its own.
//
// Every text of a row was cleaned (text.ts `clean`) by whoever made it.

import { EMPTY, backspace, del, delWordLeft, delWordRight, editOf, end, home, insert, killToEnd, killToStart, left, moveRow, right, wordLeft, wordRight, type Edit } from './edit.ts';
import type { Ev } from './keys.ts';
import { cleanTyped, graphemes } from './text.ts';

/** The usual line editing: the text after a key, or null when the key is none of it. `width`: the columns a row of the box has. */
export function editKey(b: Edit, ev: Ev, width: number): Edit | null {
  if (ev.t === 'text' || ev.t === 'paste') return insert(b, cleanTyped(ev.text));
  if (ev.t !== 'key') return null;
  const word = ev.ctrl || ev.alt;
  switch (ev.name) {
    case 'left': return word ? wordLeft(b) : left(b);
    case 'right': return word ? wordRight(b) : right(b);
    case 'home': return home(b);
    case 'end': return end(b);
    case 'backspace': return word ? delWordLeft(b) : backspace(b);
    case 'delete': return word ? delWordRight(b) : del(b);
    case 'up': return moveRow(b, -1, width);
    case 'down': return moveRow(b, 1, width);
    case 'char':
      if (ev.ctrl) {
        switch (ev.ch) {
          case 'a': return home(b);
          case 'e': return end(b);
          case 'w': return delWordLeft(b);
          case 'u': return killToStart(b);
          case 'k': return killToEnd(b);
          case 'b': return left(b);
          case 'f': return right(b);
          case 'd': return del(b);
          default: return null;
        }
      }
      if (ev.alt) return ev.ch === 'b' ? wordLeft(b) : ev.ch === 'f' ? wordRight(b) : ev.ch === 'd' ? delWordRight(b) : null;
      return null;
    default: return null;
  }
}

// ---------- A list to pick from ----------

export interface PickRow {
  key: string;
  text: string;
}

export interface PickOptions {
  title: string;
  /** The rows as they are now (asked for again with every key and every frame). */
  rows(): PickRow[];
  /** How many may be ticked with Tab (1: none is ticked, Enter takes the chosen row). */
  max: number;
  /** Said when there is no row at all. */
  empty: string;
  hint: string;
  /** Enter: the ticked rows in the list's order, or the chosen one when none is ticked. */
  pick(keys: string[]): void;
}

const FILTER_MAX = 80;

export class Picker {
  readonly o: PickOptions;
  /** When it came up: an Enter in the rhythm of the one before it picks nothing. */
  readonly at: number;
  filter = '';
  top = 0;
  /** What was picked is being worked on: the page stays, and no key does anything. */
  busy = false;
  readonly ticked = new Set<string>();
  private key: string | null = null;
  private index = 0;

  constructor(o: PickOptions, at: number) {
    this.o = o;
    this.at = at;
  }

  shown(): PickRow[] {
    const q = this.filter.trim().toLowerCase();
    const rows = this.o.rows();
    return q ? rows.filter((r) => r.text.toLowerCase().includes(q)) : rows;
  }

  /** The chosen row: it stays on its entry when rows come and go around it, and near its place when the entry goes. */
  sel(rows = this.shown()): number {
    const i = this.key === null ? -1 : rows.findIndex((r) => r.key === this.key);
    this.index = i >= 0 ? i : Math.max(0, Math.min(rows.length - 1, this.index));
    this.key = rows[this.index]?.key ?? null;
    return rows.length ? this.index : -1;
  }

  /** What Enter takes. An entry that is gone, or that was ticked and is filtered out of sight, is told apart: the second still counts. */
  chosen(): string[] {
    const all = this.o.rows();
    const ticked = all.filter((r) => this.ticked.has(r.key)).map((r) => r.key);
    if (ticked.length) return ticked;
    const rows = this.shown();
    const i = this.sel(rows);
    return i >= 0 ? [rows[i].key] : [];
  }

  /** Moves, ticks and filters. 'full': no more can be ticked. True: the key was used. */
  handle(ev: Ev, height: number): boolean | 'full' {
    const rows = this.shown();
    const at = this.sel(rows);
    const go = (i: number): true => {
      this.index = Math.max(0, Math.min(rows.length - 1, i));
      this.key = rows[this.index]?.key ?? null;
      return true;
    };
    const filter = (s: string): true => {
      this.filter = s.slice(0, FILTER_MAX);
      this.key = null;
      this.index = 0;
      return true;
    };
    if (ev.t === 'text' || ev.t === 'paste') return filter(this.filter + cleanTyped(ev.text).replace(/\s+/g, ' '));
    if (ev.t !== 'key') return false;
    const page = Math.max(1, height - 1);
    switch (ev.name) {
      case 'up': return go(at - 1);
      case 'down': return go(at + 1);
      case 'pageup': return go(at - page);
      case 'pagedown': return go(at + page);
      case 'home': return go(0);
      case 'end': return go(rows.length - 1);
      case 'backspace': return filter(ev.alt || ev.ctrl ? '' : graphemes(this.filter).slice(0, -1).join(''));
      case 'tab': {
        const row = rows[at];
        if (this.o.max < 2 || !row) return true;
        if (this.ticked.delete(row.key)) return true;
        // (What was ticked and is no longer in the list takes no place.)
        const here = new Set(this.o.rows().map((r) => r.key));
        for (const k of this.ticked) if (!here.has(k)) this.ticked.delete(k);
        if (this.ticked.size >= this.o.max) return 'full';
        this.ticked.add(row.key);
        return true;
      }
      default: return false;
    }
  }

  /** The rows as they are drawn, and which of them is chosen. */
  lines(): { lines: string[]; sel: number } {
    const rows = this.shown();
    const sel = this.sel(rows);
    if (!rows.length) return { lines: [`  ${this.filter.trim() ? 'Nothing matches.' : this.o.empty}`], sel: -1 };
    return { lines: rows.map((r, i) => `${i === sel ? '>' : ' '} ${this.o.max > 1 ? (this.ticked.has(r.key) ? '[x] ' : '[ ] ') : ''}${r.text}`), sel };
  }

  /** Keeps the chosen row on the page. */
  scroll(sel: number, height: number): number {
    if (sel >= 0) {
      if (sel < this.top) this.top = sel;
      else if (sel >= this.top + height) this.top = sel - height + 1;
    }
    return this.top;
  }
}

// ---------- A line to type in ----------

export interface FormOptions {
  title: string;
  /** What is asked, under the line. */
  lines: string[];
  /** What stands in the line at the start. */
  text?: string;
  /** More than one row of text may be typed (Ctrl+J, a paste). */
  multi?: boolean;
  hint: string;
  /** The chat it writes to: the page goes when that chat goes. */
  pub?: string;
  /** Enter. The page closes when it is done; what it throws is said, and the page stays with the text. */
  submit(text: string): Promise<void> | void;
  /** Esc, or the program ends: what was typed so far. */
  cancel?(text: string): void;
}

/** The most text a line takes (a contact's link is far shorter; a message is checked by the app when it is sent). */
const FORM_LIMIT = 40_000;

export class Form {
  readonly o: FormOptions;
  readonly at: number;
  edit: Edit;
  /** Enter was pressed and is still being worked on: no second one, no change. */
  busy = false;

  constructor(o: FormOptions, at: number) {
    this.o = o;
    this.at = at;
    this.edit = o.text ? editOf(cleanTyped(o.text)) : EMPTY;
  }

  handle(ev: Ev, width: number): void {
    if (this.busy) return;
    let next: Edit | null;
    if (ev.t === 'key' && (ev.name === 'enter' || ev.name === 'newline')) next = this.o.multi ? insert(this.edit, '\n') : null;
    else if ((ev.t === 'text' || ev.t === 'paste') && !this.o.multi) next = insert(this.edit, cleanTyped(ev.text).replace(/\s*\n\s*/g, ' '));
    else next = editKey(this.edit, ev, width);
    if (next && next.text.length <= FORM_LIMIT) this.edit = next;
  }
}
