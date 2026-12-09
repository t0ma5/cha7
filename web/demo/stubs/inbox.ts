// Demo stand-in for lib/inbox.ts: no socket, no server. "Online" at once;
// everything sent is taken (and handed to demo/hub.ts, whose made-up people
// answer through `deliver`, the app's own receive path).

import type { Payload } from '@cha7/shared';
import type { Identity } from '../../src/lib/identity.ts';
import type { Incoming, InboxOptions, Outgoing, Taken } from '../../src/lib/inbox.ts';
import { SendError } from '../../src/lib/inbox.ts';
import { hub } from '../hub.ts';

export { SendError, heldError, outcome, refusedError } from '../../src/lib/inbox.ts';
export type { Incoming, InboxOptions, KeyState, Outgoing, Status, Taken } from '../../src/lib/inbox.ts';

export class Inbox {
  ended = false;

  constructor(
    private me: Identity,
    private opts: InboxOptions,
    _keys: unknown,
  ) {
    hub.setMe(me.pub);
    hub.attach(this);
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
        maxGroup: 20,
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
}
