// Connection to the user's own inbox (WebSocket) plus sending to others (POST).
// Reconnects with exponential backoff and jitter, but not while offline or
// hidden (unless background pop-ups need the socket); keepalive pings are
// answered by the DO without waking it. Messages are acked only after the app
// has stored them, so a crash between receive and save loses nothing. A frame
// of received messages is decrypted as a whole and handed over as one batch
// (one database transaction, one screen update), then acked with one frame.
// Requests are what the Free plan runs out of first, so: sync copies for my
// other devices go over the open socket (20 frames = 1 request), and several
// envelopes to one inbox go in one POST.

import { diag } from './diag.ts';
import {
  MAX_BATCH,
  MAX_BODY_BYTES,
  MAX_TEXT_BYTES,
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  PUSH_HEADER,
  PUBKEY_RE,
  authSigningBytes,
  envelopeSigningBytes,
  parseEnvelope,
  randomBytes,
  toB64url,
  utf8,
  type ClientFrame,
  type Envelope,
  type Payload,
  type ServerFrame,
} from '@cha7/shared';
import { verify, type Identity } from './identity.ts';
import { openDetailed, seal } from './e2e.ts';

export type Status = 'connecting' | 'online' | 'offline' | 'removed' | 'forgotten';

/** `retryable`: no network or server trouble, try again later. Otherwise give up. */
export class SendError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status = 0,
  ) {
    super(message);
  }
}

export interface Incoming {
  id: string;
  from: string;
  /** The sender's clock (claimed). */
  ts: number;
  /** When the server got it: its stamp for stored messages, else now (live). The sender can't set this. */
  at: number;
  /**
   * null: it decrypted fine but its type is unknown, so this app may be out
   * of date. From people I trust (contacts and my own devices) it can be left
   * on the server for a newer app; from anyone else it is junk.
   */
  payload: Payload | null;
}

/**
 * What became of one received message: `done` = stored, or dropped for good
 * (ack it); `wait` = left on the server for a newer app; `failed` = could not
 * be stored (no ack, it comes again).
 */
export type Taken = 'done' | 'wait' | 'failed';

export interface InboxOptions {
  onStatus(s: Status): void;
  /**
   * The messages of one frame, in order (up to 200 that waited on the server,
   * or 1 live one). Must resolve once they are safely stored, with what became
   * of each. A rejection counts as `failed` for all of them.
   */
  onBatch(items: Incoming[]): Promise<Taken[]>;
  /** Called on every (re)connect; the frame that syncs the contact list, or null to skip. */
  contactsFrame(): Promise<ClientFrame | null>;
  /** This device's id (sent with every connect so the inbox tracks acks per device). */
  deviceId(): string;
  /** First frame after connecting: my devices and the push key. */
  onHello(f: Extract<ServerFrame, { t: 'hello' }>): void;
  /** Answer to a test push (Settings › Notifications). */
  onPushTest?(f: Extract<ServerFrame, { t: 'pushtest' }>): void;
  /** Keep reconnecting while the page is hidden (background pop-ups are on). */
  keepAliveHidden?(): boolean;
}

/** One envelope to send. `push`: wake the recipient's closed apps (real messages only). */
export interface Outgoing {
  id: string;
  ts: number;
  payload: Payload;
  push?: boolean;
}

/** Under Cloudflare's ~100 s idle cutoff; fewer pings, fewer billed frames. */
const PING_MS = 50_000;
/**
 * A connection can die without the browser noticing (the phone slept, it
 * switched networks, a router dropped the idle connection): it still looks
 * open, nothing comes through, and the browser may take minutes to give up.
 * So a ping must be answered ("pong", answered by the server even while it
 * sleeps) within this long, or the connection is replaced at once.
 */
const PONG_WAIT_MS = 10_000;
/** The same check when the app comes back to the front or the network changes: a shorter wait. */
const PONG_WAIT_RESUME_MS = 4_000;
/** A connect that hasn't opened by then is given up and tried again (a waking phone's first try can hang). */
const CONNECT_TIMEOUT_MS = 10_000;
/** Coming back to the app with a connect pending longer than this: start a fresh one. */
const STALE_CONNECT_MS = 5_000;
/** A probe ran out but frames were still arriving this recently: the connection is busy, not dead (give it once more). */
const BUSY_GRACE_MS = 2_000;
/** How long a `self` frame waits for the server's answer before falling back to HTTP. */
const SELF_WAIT_MS = 5_000;
/** Bytes per batched POST (the server allows MAX_BATCH bodies of MAX_BODY_BYTES). */
const BATCH_BYTES = MAX_BATCH * MAX_BODY_BYTES;
const MAX_BACKOFF_MS = 30_000;
/** Verifying and decrypting a big frame gives the page a turn about once per drawn frame. */
const SLICE_MS = 16;
/**
 * After this many connects in a row that never got a "hello" (about 2 min of
 * failures: the server is down, or this inbox reached its daily read limit),
 * retries slow to every 5–10 min, so a paused inbox doesn't cost thousands of
 * requests a day. Opening or refocusing the app still tries at once.
 */
const SLOW_AFTER_ATTEMPTS = 8;
const SLOW_BACKOFF_MS = 10 * 60_000;

export class Inbox {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  /** Frames are processed one at a time, in order. */
  private queue: Promise<void> = Promise.resolve();
  /** `self` frames waiting for the server's `sent`, by envelope id. */
  private selfWait = new Map<string, (status: number) => void>();
  /** Gave up reconnecting while hidden/offline; poke() resumes. */
  private parked = false;
  /**
   * Pings sent and pongs received on the current connection. A probe waits
   * for its own pong (not just any frame: one buffered before the connection
   * died would make a dead one look alive).
   */
  private pings = 0;
  private pongs = 0;
  /** A ping is out and its answer awaited: until when (performance.now). */
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probeUntil = 0;
  private probeSentAt = 0;
  /** When the current connect started: performance.now (for timings) and Date.now (iOS stops performance.now while suspended). */
  private connectAt = 0;
  private connectWall = 0;
  /** Last frame of any kind on the current connection (Date.now: performance.now stops while iOS suspends): a busy connection isn't dead. */
  private lastFrameAt = 0;
  /** A probe already got one extension for a busy connection. */
  private probeExtended = false;
  /** How many `unconfirmed` frames were sent before the ping now out (its pong confirms only those). */
  private unconfirmedAtPing = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Contact / file-done / forget frames sent since the last pong: sent again if the connection turns out dead. */
  private unconfirmed: ClientFrame[] = [];

  constructor(
    private me: Identity,
    private opts: InboxOptions,
  ) {}

  /** The account was removed, or this device forgotten: no more connects or sends (each would cost requests for nothing). */
  ended = false;

  start(): void {
    if (this.ended) return;
    this.closed = false;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    this.stopProbe();
    // Frames not yet confirmed go out again after a later start().
    this.later = [...this.unconfirmed, ...this.later].slice(0, 500);
    this.unconfirmed = [];
    this.unconfirmedAtPing = 0;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    if (this.timer) clearTimeout(this.timer);
    if (this.ping) clearInterval(this.ping);
    this.ws?.close(1000);
    this.ws = null;
  }

  private away = false;

  /**
   * Tells the inbox whether this app is in the background. A hidden app (a
   * frozen phone keeps its socket open) counts as offline: messages for it
   * are stored and pushed instead of held for an ack that won't come.
   */
  setAway(away: boolean): void {
    if (this.away === away) return;
    this.away = away;
    this.sendFrame({ t: away ? 'away' : 'here' });
  }

  /** Changes that must reach the server even if the socket is down right now. */
  private later: ClientFrame[] = [];

  /**
   * Sends a frame if connected. Contact changes, "file done" and "forget
   * device" wait for the next connect instead of being lost (a removal isn't
   * covered by the contact list sent on connect).
   */
  sendFrame(frame: ClientFrame): void {
    const keep = frame.t === 'contact' || frame.t === 'blobdone' || frame.t === 'unlink';
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
      if (keep && this.unconfirmed.length < 500) this.unconfirmed.push(frame);
      return;
    }
    if (frame.t === 'contact' || frame.t === 'blobdone' || frame.t === 'unlink') {
      if (this.later.length < 500) this.later.push(frame);
    }
  }

  /**
   * Reconnect immediately (e.g. the tab became visible or the network came
   * back). With a connection that looks open, check it's really alive first:
   * after a night away it often isn't.
   */
  poke(): void {
    if (this.closed) return;
    this.attempt = 0; // a person is here: no long wait left over from a night of failed tries
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) this.probe(PONG_WAIT_RESUME_MS);
      else if (this.ws.readyState === WebSocket.CONNECTING && Date.now() - this.connectWall > STALE_CONNECT_MS) {
        diag('resume: connect pending too long, starting a fresh one');
        this.replace(this.ws, true);
      }
      return;
    }
    diag(this.parked ? 'resume: connecting (was parked)' : 'resume: connecting');
    this.parked = false;
    if (this.timer) clearTimeout(this.timer);
    this.attempt = 0;
    this.connect();
  }

  private connect(): void {
    if (this.ended) return;
    this.opts.onStatus('connecting');
    this.connectAt = performance.now();
    this.connectWall = Date.now();
    this.pings = 0;
    this.pongs = 0;
    this.probeExtended = false;
    diag(`connect (try ${this.attempt + 1})`);
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    const sig = this.me.sign(authSigningBytes(this.me.pub, location.origin, ts, nonce));
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/inbox/${this.me.pub}/ws?ts=${ts}&n=${nonce}&s=${sig}&d=${this.opts.deviceId()}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
        diag(`connect timed out after ${CONNECT_TIMEOUT_MS / 1000} s`);
        this.replace(ws, false);
      }
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      // The backoff resets only once this socket has stayed up for a while
      // (see onFrame 'hello'): a socket closed right after opening keeps backing off.
      // A new socket starts as "here" on the server.
      if (this.away) ws.send(JSON.stringify({ t: 'away' } satisfies ClientFrame));
      this.opts.onStatus('online');
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      diag(`open after ${Math.round(performance.now() - this.connectAt)} ms`);
      this.ping = setInterval(() => this.probe(PONG_WAIT_MS), PING_MS);
      this.opts
        .contactsFrame()
        .then((f) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (f) ws.send(JSON.stringify(f));
          // Then the changes made while offline (after the full list, so a removal wins).
          const queued = this.later;
          this.later = [];
          for (const q of queued) {
            ws.send(JSON.stringify(q));
            if (this.unconfirmed.length < 500) this.unconfirmed.push(q); // confirmed by the next pong
          }
        })
        .catch(() => {});
    };
    ws.onmessage = (ev) => {
      if (this.ws === ws) this.lastFrameAt = Date.now();
      if (ev.data === 'pong') {
        if (this.ws !== ws) return;
        this.pongs++;
        if (this.probeTimer && this.pongs >= this.pings) {
          diag(`pong in ${Math.round(performance.now() - this.probeSentAt)} ms`);
          this.stopProbe();
        }
        // The frames sent before that ping got through.
        this.unconfirmed.splice(0, this.unconfirmedAtPing);
        this.unconfirmedAtPing = 0;
        return;
      }
      this.queue = this.queue.then(() => this.onFrame(ws, ev.data)).catch(() => {});
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws && this.ws) return; // an old connection, already replaced
      diag(`closed (code ${ev.code}${ev.wasClean ? '' : ', not clean'})`);
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      this.stopProbe();
      if (this.ws === ws) this.ws = null;
      for (const done of this.selfWait.values()) done(0); // fall back to HTTP
      this.selfWait.clear();
      if (ev.code !== 4001 && ev.code !== 4003) {
        // What may have been lost with the connection goes out again on the next one.
        this.later = [...this.unconfirmed, ...this.later].slice(0, 500); // older ones first
      }
      this.unconfirmed = [];
      this.unconfirmedAtPing = 0;
      if (ev.code === 4001 || ev.code === 4003) {
        // 4001: the server ended this account. 4003: another device of mine
        // forgot this one. Reconnecting would only fail.
        this.closed = true;
        this.ended = true;
        this.opts.onStatus(ev.code === 4001 ? 'removed' : 'forgotten');
        return;
      }
      this.opts.onStatus('offline');
      // 1013 "try again later": the inbox is over its daily limit. Go slow at once.
      if (ev.code === 1013) this.attempt = Math.max(this.attempt, SLOW_AFTER_ATTEMPTS);
      if (!this.closed) this.scheduleReconnect();
    };
  }

  /**
   * Sends a ping; if its pong hasn't come within `waitMs`, the connection is
   * replaced. A probe already running is shortened to `waitMs` if that is sooner.
   */
  private probe(waitMs: number): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    if (this.probeTimer) {
      if (now + waitMs < this.probeUntil) this.armProbe(ws, waitMs);
      return;
    }
    try {
      ws.send('ping');
    } catch {
      diag('ping failed to send');
      return this.replace(ws, true);
    }
    this.pings++;
    this.probeSentAt = now;
    this.probeExtended = false;
    this.unconfirmedAtPing = this.unconfirmed.length;
    this.armProbe(ws, waitMs);
  }

  private armProbe(ws: WebSocket, waitMs: number): void {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeUntil = performance.now() + waitMs;
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.ws !== ws || this.pongs >= this.pings) return;
      // Still receiving (a backlog on a slow link: the pong waits behind it)? Once more, then judge.
      if (!this.probeExtended && Date.now() - this.lastFrameAt < BUSY_GRACE_MS) {
        this.probeExtended = true;
        diag('no pong yet, but frames still arriving: waiting a little longer');
        return this.armProbe(ws, waitMs);
      }
      diag(`no pong within ${waitMs / 1000} s: connection dead, replacing it`);
      this.replace(ws, true);
    }, waitMs);
  }

  private stopProbe(): void {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
  }

  /**
   * Drops a dead (or hanging) connection without waiting for the browser to
   * notice. `now`: connect again at once; otherwise with the usual backoff
   * (a connect that timed out shouldn't be hammered).
   */
  private replace(ws: WebSocket, now: boolean): void {
    if (this.ws !== ws) return;
    ws.onopen = ws.onmessage = ws.onclose = null;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    // What may have gone into the dead connection goes out again on the next one.
    this.later = [...this.unconfirmed, ...this.later].slice(0, 500); // older ones first
    this.unconfirmed = [];
    this.unconfirmedAtPing = 0;
    try {
      ws.close();
    } catch {
      // already gone
    }
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    this.stopProbe();
    this.ws = null;
    for (const done of this.selfWait.values()) done(0); // fall back to HTTP
    this.selfWait.clear();
    this.opts.onStatus('offline');
    if (this.closed) return;
    if (!now) return this.scheduleReconnect();
    if (!navigator.onLine || (document.hidden && !this.opts.keepAliveHidden?.())) {
      diag('parked (hidden or offline)');
      this.parked = true; // poke() on "visible" / "online" connects
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.attempt = 0;
    this.connect();
  }

  private scheduleReconnect(): void {
    // Each connect costs requests: none while offline, and none while hidden
    // unless pop-ups need the socket (push covers closed apps). poke() on
    // "visible" / "online" picks it up again.
    if (!navigator.onLine || (document.hidden && !this.opts.keepAliveHidden?.())) {
      diag('parked (hidden or offline)');
      this.parked = true;
      return;
    }
    const cap = this.attempt >= SLOW_AFTER_ATTEMPTS ? SLOW_BACKOFF_MS : MAX_BACKOFF_MS;
    const base = Math.min(cap, 1000 * 2 ** this.attempt);
    this.attempt++;
    const delay = base / 2 + Math.random() * (base / 2);
    diag(`next try in ${(delay / 1000).toFixed(1)} s`);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  private async onFrame(ws: WebSocket, data: unknown): Promise<void> {
    if (typeof data !== 'string' || data === 'pong') return;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    const f = frame as { t?: unknown; envs?: unknown };
    if (f.t === 'pushtest') {
      const r = frame as Extract<ServerFrame, { t: 'pushtest' }>;
      if (typeof r.s === 'number' && Array.isArray(r.results)) this.opts.onPushTest?.(r);
      return;
    }
    if (f.t === 'sent') {
      const r = frame as { id?: unknown; s?: unknown };
      if (typeof r.id === 'string' && typeof r.s === 'number') {
        this.selfWait.get(r.id)?.(r.s);
        this.selfWait.delete(r.id);
      }
      return;
    }
    if (f.t === 'hello') {
      diag(`hello after ${Math.round(performance.now() - this.connectAt)} ms`);
      // Authenticated and served: if it also stays up 10 s, start backoff from scratch.
      setTimeout(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) this.attempt = 0;
      }, 10_000);
      const h = frame as Extract<ServerFrame, { t: 'hello' }>;
      if (typeof h.device === 'string' && Array.isArray(h.devices) && typeof h.vapid === 'string') this.opts.onHello(h);
      return;
    }
    if (f.t !== 'msgs' || !Array.isArray(f.envs)) return;
    const began = performance.now();
    const ks = Array.isArray((frame as { ks?: unknown }).ks) ? ((frame as { ks: unknown[] }).ks) : [];

    // First verify and decrypt the whole frame (nothing is stored yet), then
    // hand it over as one batch: one database transaction for all of it.
    type AckKey = { from: string; id: string; k?: number };
    /** Per envelope of the frame: its ack, or null while it must stay on the server. */
    const acks: (AckKey | null)[] = [];
    const items: Incoming[] = [];
    /** Where each item's ack goes in `acks`. */
    const slots: { n: number; key: AckKey }[] = [];
    let slice = began;
    for (let n = 0; n < f.envs.length; n++) {
      // Checking 200 signatures in one go would freeze the page for a moment: let it draw in between.
      if (performance.now() - slice > SLICE_MS) {
        await breathe();
        slice = performance.now();
      }
      const env = parseEnvelope(f.envs[n]);
      if (!env) continue;
      // The stored seq comes back with the ack: the server deletes by key, no lookup.
      const k = typeof ks[n] === 'number' && (ks[n] as number) > 0 ? (ks[n] as number) : undefined;
      const key: AckKey = k ? { from: env.from, id: env.id, k } : { from: env.from, id: env.id };
      if (env.to === this.me.pub && verify(env.from, env.sig, envelopeSigningBytes(env))) {
        const { payload, unknown } = openDetailed(this.me.seed, this.me.pub, env);
        if (payload || unknown) {
          items.push({ id: env.id, from: env.from, ts: env.ts, at: k ? Math.floor(k / 1000) : Date.now(), payload });
          slots.push({ n: acks.length, key });
          acks.push(null);
          continue;
        }
      }
      // Ack garbage too (bad signature, can't decrypt), so it doesn't sit in the inbox forever.
      acks.push(key);
    }
    const opened = Math.round(performance.now() - began);
    let failed = 0;
    if (items.length) {
      // Couldn't store them (e.g. storage full): no ack, they come again later.
      const taken = await this.opts.onBatch(items).catch(() => items.map((): Taken => 'failed'));
      slots.forEach((s, i) => {
        // `wait`: from a newer app, not acked, so it stays on the server until this app updates.
        if (taken[i] === 'done') acks[s.n] = s.key;
        else if (taken[i] !== 'wait') failed++;
      });
    }
    // Only what is stored (or junk) is acked: one frame for the whole batch.
    const keys = acks.filter((a) => a !== null);
    if (keys.length && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: 'ack', keys } satisfies ClientFrame));
    }
    const stored = ks.some((x) => typeof x === 'number');
    if (stored || failed) {
      const ms = Math.round(performance.now() - began);
      diag(`received ${f.envs.length} (${stored ? 'waiting on the server' : 'live'}) in ${ms} ms (decrypting ${opened}, storing ${ms - opened})${failed ? `, ${failed} not stored` : ''}`);
    }
  }

  /** Encrypts and signs one envelope. Throws SendError (not retryable) on bad input. */
  private seal(to: string, o: Outgoing): Envelope {
    if (!PUBKEY_RE.test(to)) throw new SendError('That is not a valid contact key.', false);
    const payload = o.payload;
    if (payload.t === 'text') {
      const n = utf8(payload.text).length;
      if (n === 0) throw new SendError('Message is empty.', false);
      if (n > MAX_TEXT_BYTES) throw new SendError('Message is over 10 KB.', false);
    }
    const header = { v: PROTOCOL_VERSION, id: o.id, from: this.me.pub, to, ts: o.ts, nonce: toB64url(randomBytes(24)) };
    let ct: string;
    try {
      ct = seal(this.me.seed, header, payload);
    } catch (e) {
      throw new SendError(e instanceof Error ? e.message : 'Could not encrypt.', false);
    }
    const unsigned = { ...header, ct };
    return { ...unsigned, sig: this.me.sign(envelopeSigningBytes(unsigned)) };
  }

  /** One envelope. Throws SendError with a user-facing reason on failure. */
  async send(to: string, id: string, ts: number, payload: Payload, push = false): Promise<void> {
    const [r] = await this.sendMany(to, [{ id, ts, payload, push }]);
    if (r) throw r;
  }

  /**
   * Several envelopes to one inbox, in order. Returns one result per item
   * (null = sent, else the SendError). Items that can't be sealed fail alone.
   * To myself with the socket open: `self` frames instead of HTTP.
   */
  async sendMany(to: string, items: Outgoing[]): Promise<(SendError | null)[]> {
    const out: (SendError | null)[] = items.map(() => null);
    const envs: { i: number; env: Envelope; push: boolean }[] = [];
    items.forEach((o, i) => {
      try {
        envs.push({ i, env: this.seal(to, o), push: !!o.push });
      } catch (e) {
        out[i] = e instanceof SendError ? e : new SendError('Could not send.', false);
      }
    });
    let rest = envs;
    if (to === this.me.pub && this.ws?.readyState === WebSocket.OPEN) {
      const res = await Promise.all(envs.map((e) => this.sendSelf(e.env)));
      rest = envs.filter((_, k) => res[k] === 0); // no answer: try HTTP
      envs.forEach((e, k) => {
        if (res[k]) out[e.i] = outcome(res[k]); // 202 = held for my other devices
      });
    }
    // Chunks that fit one POST each (count and bytes).
    let chunk: typeof envs = [];
    let bytes = 2;
    const flush = async () => {
      if (!chunk.length) return;
      const part = chunk;
      chunk = [];
      bytes = 2;
      const res = await this.post(to, part.map((p) => p.env), part.some((p) => p.push));
      part.forEach((p, k) => (out[p.i] = res[k]));
    };
    for (const e of rest) {
      const size = JSON.stringify(e.env).length + 1;
      if (chunk.length >= MAX_BATCH || bytes + size > BATCH_BYTES) await flush();
      chunk.push(e);
      bytes += size;
    }
    await flush();
    return out;
  }

  /** `self` frame; resolves with the server's status, or 0 if no answer (use HTTP). */
  private sendSelf(env: Envelope): Promise<number> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve(0);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.selfWait.delete(env.id);
        resolve(0);
      }, SELF_WAIT_MS);
      this.selfWait.set(env.id, (s) => {
        clearTimeout(timer);
        resolve(s);
      });
      try {
        ws.send(JSON.stringify({ t: 'self', env } satisfies ClientFrame));
      } catch {
        this.selfWait.delete(env.id);
        clearTimeout(timer);
        resolve(0);
      }
    });
  }

  /** One POST: a single envelope as before, several as a JSON array. */
  private async post(to: string, envs: Envelope[], push: boolean): Promise<(SendError | null)[]> {
    const all = (e: SendError | null) => envs.map(() => e);
    if (this.ended) return all(new SendError('Account removed, sorry.', false, 403));
    let res: Response;
    try {
      res = await fetch(`/inbox/${to}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: this.me.cert, [PUSH_HEADER]: push ? '1' : '0' },
        body: JSON.stringify(envs.length === 1 ? envs[0] : envs),
      });
    } catch {
      return all(new SendError('No connection.', true));
    }
    if (envs.length === 1 || res.status !== 200) return all(outcome(res.status));
    const body = (await res.json().catch(() => null)) as { s?: unknown } | null;
    const s = Array.isArray(body?.s) && body.s.length === envs.length ? (body.s as unknown[]) : null;
    if (!s) return all(new SendError('Send failed (bad answer).', true));
    return s.map((x) => outcome(typeof x === 'number' ? x : 500));
  }
}

/**
 * Hands the thread back to the page for one turn (drawing, taps). Not a
 * timer: those are slowed to one a second while the app is in the background.
 */
function breathe(): Promise<void> {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(0);
  });
}

/** Server answer for one envelope: 202 = accepted (null), anything else = its SendError. */
export function outcome(status: number): SendError | null {
  return status === 202 ? null : statusError(status);
}

/** HTTP-like status -> SendError. 5xx and 429: try later. 403: membership. Other 4xx: never goes. */
function statusError(status: number): SendError {
  if (status === 403)
    return new SendError('Your membership was not accepted. Restore your backup or ask for a new invite.', false, 403);
  if (status === 413) return new SendError('Too big for the server. Send a smaller photo or a shorter recording.', false, 413);
  if (status === 400)
    return new SendError("The server refused this message. Check that this device's date and time are right, then send it again.", false, 400);
  if (status === 429) return new SendError('Sending too fast. It goes out by itself in a moment.', true, 429);
  if (status === 507)
    return new SendError(
      "Their inbox is full: 1,000 of your messages are waiting for them to open cha7. It goes out by itself once they do.",
      true,
      507,
    );
  if (status === 503) return new SendError('The server is busy or reached its daily limit. It goes out by itself later.', true, 503);
  return new SendError(`Send failed (${status}).`, status >= 500, status);
}
