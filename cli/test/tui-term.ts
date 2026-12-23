// A `cha7 tui` chat screen as a real child process, for the tests: its
// terminal is the test's (vterm.ts keeps the screen a real one would show),
// its keyboard is the child's stdin. tty-preload.mjs makes the child believe
// its pipes are a terminal.

import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VTerm, notAllowed } from './vterm.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRELOAD = join(HERE, 'tty-preload.mjs');
const DIST = join(HERE, '..', 'dist', 'cha7.mjs');

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Keys, as a terminal sends them. */
export const K = {
  enter: '\r', esc: '\x1b', tab: '\t', up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', home: '\x1b[H', end: '\x1b[F',
  pageUp: '\x1b[5~', pageDown: '\x1b[6~', backspace: '\x7f', ctrlC: '\x03', ctrlJ: '\n', ctrlU: '\x15', focusIn: '\x1b[I', focusOut: '\x1b[O',
} as const;

export class Term {
  readonly child: ChildProcess;
  readonly vt: VTerm;
  /** What the child wrote to stderr (its debug lines, and its last words). */
  err = '';
  /** Every byte the child wrote to its terminal. */
  raw = '';
  code: number | null = null;
  /** setRawMode calls, in order. */
  rawMode: boolean[] = [];
  readonly done: Promise<number>;

  constructor(args: string[], env: NodeJS.ProcessEnv, cols = 100, rows = 30) {
    this.vt = new VTerm(cols, rows);
    this.child = spawn(process.execPath, ['--import', `file://${PRELOAD.replace(/\\/g, '/')}`, DIST, ...args], {
      env: { ...env, CHA7_TEST_TTY: `${cols},${rows}`, TERM: 'xterm-256color' },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (d: string) => {
      this.raw += d;
      this.vt.write(d);
    });
    this.child.stderr!.on('data', (d) => (this.err += d));
    this.child.on('message', (m: { t?: string; on?: boolean }) => {
      if (m?.t === 'raw') this.rawMode.push(!!m.on);
    });
    this.child.stdin!.on('error', () => {});
    this.done = new Promise((resolve) => this.child.on('close', (code) => resolve((this.code = code ?? -1))));
  }

  /** The screen as text. */
  get screen(): string {
    return this.vt.dump();
  }

  /** One key press (or one paste): a write of its own, with a pause after it, as a person types. */
  async key(...keys: string[]): Promise<void> {
    for (const k of keys) {
      if (this.code !== null) return;
      this.child.stdin!.write(k);
      // (An Esc alone is told from the start of a longer key by the pause after it.)
      await sleep(k === K.esc ? 110 : 45);
    }
  }

  /** Types a text and presses Enter. */
  async line(text: string): Promise<void> {
    await this.key(text);
    // (Enter sends only when it comes alone: a clear pause before it, also when the child is busy.)
    await sleep(150);
    await this.key(K.enter);
  }

  /** Waits until the screen shows this (a text or a pattern). */
  async see(what: string | RegExp, ms = 15_000): Promise<boolean> {
    const end = Date.now() + ms;
    for (;;) {
      const s = this.screen;
      if (typeof what === 'string' ? s.includes(what) : what.test(s)) {
        // (No person answers sooner. A key within 20 ms of the one before counts as pasted text, and a busy child may have handled that one only just now.)
        await sleep(40);
        return true;
      }
      if (Date.now() > end || this.code !== null) return false;
      await sleep(25);
    }
  }

  /** Waits until the screen no longer shows this. */
  async gone(what: string | RegExp, ms = 15_000): Promise<boolean> {
    const end = Date.now() + ms;
    for (;;) {
      const s = this.screen;
      if (!(typeof what === 'string' ? s.includes(what) : what.test(s))) return true;
      if (Date.now() > end) return false;
      await sleep(25);
    }
  }

  resize(cols: number, rows: number): void {
    this.vt.resize(cols, rows);
    this.child.send({ t: 'resize', cols, rows });
  }
  signal(name: 'SIGINT' | 'SIGTERM' | 'SIGHUP'): void {
    this.child.send({ t: 'signal', name });
  }
  throwInside(): void {
    this.child.send({ t: 'throw' });
  }

  /** Ends the process the hard way: no handler runs. */
  async kill(): Promise<void> {
    if (this.code === null) this.child.kill('SIGKILL');
    await this.done;
  }

  /** After the process ended: is the terminal as a shell expects it? '' when it is, else what is wrong. */
  restored(): string {
    const v = this.vt;
    const wrong: string[] = [];
    if (v.altOn) wrong.push('still on the alternate screen');
    if (!v.cursorShown) wrong.push('the cursor is hidden');
    if (v.paste) wrong.push('bracketed paste is on');
    if (v.focus) wrong.push('focus reports are on');
    if (v.sync) wrong.push('a synchronized update was left open');
    if (this.rawMode[this.rawMode.length - 1] !== false) wrong.push(`raw mode was not switched off (${this.rawMode.join(',')})`);
    if (v.mainText().trim() !== '') wrong.push(`text on the shell's screen: ${JSON.stringify(v.mainText().trim().slice(0, 200))}`);
    if (v.scrollback.length) wrong.push(`${v.scrollback.length} lines in the scrollback`);
    return wrong.join('; ');
  }

  /** Did anything but the screen's own sequences reach the terminal? '' when not. */
  foreign(): string {
    const bad = notAllowed(this.vt);
    return [bad.length ? `sequences ${JSON.stringify(bad.slice(0, 3))}` : '', this.vt.controls.length ? `control characters ${this.vt.controls.slice(0, 5).join(',')}` : ''].filter(Boolean).join('; ');
  }
}
