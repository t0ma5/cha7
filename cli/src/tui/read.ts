// When does a chat count as looked at? Pure: the clock is passed in.
//
// A terminal can't tell whether anyone looks at it. So an open chat counts
// as read only while its owner shows signs of being there:
//
//   on   with a key pressed while the keyboard is in the open chat
//        (opening a chat with Enter is such a key);
//   off  after QUIET_MS without a key in it,
//        at once when the terminal says it lost the focus,
//        at once when the keyboard leaves the chat (to the chat list, to a
//        help page) or the chat is closed.
//
// Starting the program, a resize, the terminal getting the focus back, moving
// through the chat list and messages arriving are no such sign: nothing is
// marked read by them. A message that arrives while "off" stays unread; the
// next key in the chat turns "on" again, and only then is it marked.

export const QUIET_MS = 60_000;

export interface ReadHooks {
  /** The app is told that someone looks (true) or doesn't (false): its "page visible". */
  show(on: boolean): void;
  /** Looking began in a chat that was open already: what is unread in it is marked now. */
  mark(chat: string): void;
}

export class ReadRule {
  private chat: string | null = null;
  private at = 0;
  private readonly hooks: ReadHooks;
  private readonly quiet: number;

  constructor(hooks: ReadHooks, quiet = QUIET_MS) {
    this.hooks = hooks;
    this.quiet = quiet;
  }

  /** The chat that counts as looked at right now, or null. */
  get looking(): string | null {
    return this.chat;
  }

  /**
   * A key was pressed. `chat`: the open chat, if the keyboard is in it once
   * the key has done its work; null when it is anywhere else. `opened`: this
   * key opens that chat (the app marks it read itself as it opens).
   */
  key(chat: string | null, now: number, opened = false): void {
    if (chat === null) return this.off();
    if (this.chat === chat) {
      this.at = now;
      return;
    }
    if (this.chat !== null) this.off();
    this.chat = chat;
    this.at = now;
    this.hooks.show(true);
    if (!opened) this.hooks.mark(chat);
  }

  /** The terminal reported its focus. Getting it back is no key: nothing turns on. */
  focus(on: boolean): void {
    if (!on) this.off();
  }

  /** The chat was closed, or the program is about to stop. */
  off(): void {
    if (this.chat === null) return;
    this.chat = null;
    this.hooks.show(false);
  }

  /** Time passed. */
  tick(now: number): void {
    if (this.chat !== null && now - this.at >= this.quiet) this.off();
  }

  /** When `tick` has something to do next (null: never). */
  due(): number | null {
    return this.chat === null ? null : this.at + this.quiet;
  }
}
