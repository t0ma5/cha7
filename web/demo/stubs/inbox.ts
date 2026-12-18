// Demo stand-in for lib/inbox.ts: no socket, no server. "Online" at once;
// everything sent is taken (and handed to demo/hub.ts, whose made-up people
// answer through `deliver`, the app's own receive path).

import type { Payload } from '@cha7/shared';
import type { Identity } from '../../src/lib/identity.ts';
import type { Incoming, InboxOptions, Outgoing, Taken } from '../../src/lib/inbox.ts';
import { SendError } from '../../src/lib/inbox.ts';
import { hub } from '../hub.ts';

export { SendError, heldError, outcome, refusedError } from '../../src/lib/inbox.ts';
export type { HeldEntry, Incoming, InboxOptions, KeyState, Outgoing, Status, Taken } from '../../src/lib/inbox.ts';
import type { HeldEntry } from '../../src/lib/inbox.ts';

/** Remind me and Send later in the demo: held here (in this page) and let go at their time, while the page is open. */
interface Held {
  to: string;
  id: string;
  at: number;
  payload: Payload;
  timer: ReturnType<typeof setTimeout> | undefined;
}
/** setTimeout can't wait longer than about 24.8 days: later ones are held, and let go only if the page is still open then. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** What the demo's data says my inbox holds already (demo/fixtures.ts), taken by the inbox when the app makes it. */
const preHeld: { to: string; id: string; at: number; payload: Payload }[] = [];
export function demoHold(to: string, id: string, at: number, payload: Payload): void {
  preHeld.push({ to, id, at, payload });
}

export class Inbox {
  ended = false;
  private heldNow = new Map<string, Held>();

  constructor(
    private me: Identity,
    private opts: InboxOptions,
    _keys: unknown,
  ) {
    hub.setMe(me.pub);
    hub.attach(this);
    for (const h of preHeld.splice(0)) {
      if (h.to === me.pub) void this.holdForMe(h.id, h.at, h.payload);
      else void this.sendLater(h.to, h.id, h.at, h.payload);
    }
  }

  start(): void {
    this.opts.onKeys?.('ready');
    this.opts.onStatus('connecting');
    setTimeout(() => {
      const now = Date.now();
      this.opts.onStatus('online');
      this.opts.onHello({
        t: 'hello',
        device: this.opts.deviceId(),
        devices: [{ id: this.opts.deviceId(), added: now - 40 * 86400_000, seen: now, push: false, on: true }],
        vapid: '',
        maxGroup: 10,
      });
    }, 400);
  }

  stop(): void {}
  setAway(_away: boolean): void {}
  poke(): void {}
  sendFrame(_frame: unknown): void {}
  /** Nobody in the demo waits for keys. */
  waits(_to: string): boolean {
    return false;
  }
  /** Nor is anyone told to wait: there is no server. */
  held(_to: string): number {
    return 0;
  }
  askAgain(_why: string, _to?: string): void {}

  async send(to: string, id: string, ts: number, payload: Payload, push = false, ring = false): Promise<void> {
    const [r] = await this.sendMany(to, [{ id, ts, payload, push, ring }]);
    if (r) throw r;
  }

  async sendMany(to: string, items: Outgoing[]): Promise<(SendError | null)[]> {
    hub.sent(to, items);
    return items.map(() => null);
  }

  deliver(items: Incoming[]): Promise<Taken[]> {
    return this.opts.onBatch(items);
  }

  // ---------- Held envelopes (the server's `later` table, in the page) ----------

  private hold(to: string, id: string, at: number, payload: Payload, go: () => Promise<void>): void {
    const key = `${to} ${id}`;
    const old = this.heldNow.get(key);
    if (old) clearTimeout(old.timer);
    const wait = Math.max(0, at - Date.now());
    const timer =
      wait > MAX_TIMER_MS
        ? undefined
        : setTimeout(() => {
            if (this.heldNow.get(key)?.timer !== timer) return;
            this.heldNow.delete(key);
            void go().catch(() => {});
          }, wait);
    this.heldNow.set(key, { to, id, at, payload, timer });
  }

  /** A reminder: at its time it arrives on "my devices" (this page) the way the server hands it over. */
  async holdForMe(id: string, at: number, payload: Payload): Promise<void> {
    const me = this.me.pub;
    this.hold(me, id, at, payload, async () => {
      await this.deliver([{ id, from: me, ts: at, at: Date.now(), payload }]);
    });
  }

  /** A scheduled message: at its time "my inbox hands it over" (202), then the made-up person gets it and answers. */
  async sendLater(to: string, id: string, at: number, payload: Payload): Promise<void> {
    this.hold(to, id, at, payload, async () => {
      await this.opts.onLater?.({ id, to, s: 202 });
      hub.sent(to, [{ id, ts: at, payload, push: false }]);
    });
  }

  async laterDel(to: string, id: string): Promise<number> {
    const key = `${to} ${id}`;
    const h = this.heldNow.get(key);
    if (!h) return 404;
    clearTimeout(h.timer);
    this.heldNow.delete(key);
    return 200;
  }

  async laterList(): Promise<HeldEntry[] | null> {
    return [...this.heldNow.values()].map((h) => ({ id: h.id, to: h.to, at: h.at, s: 0 }));
  }

  laterAck(_to: string, _id: string): void {}
}
