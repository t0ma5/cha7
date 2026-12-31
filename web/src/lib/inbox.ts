// Connection to the user's own inbox (WebSocket) plus sending to others (POST).
// Reconnects with exponential backoff and jitter, but not while offline or
// hidden (unless background pop-ups need the socket); keepalive pings are
// answered by the DO without waking it. Messages are acked only after the app
// has stored them, so a crash between receive and save loses nothing. A frame
// of received messages is decrypted as a whole and handed over as one batch
// (one database transaction, one screen update), then acked with one frame.
// Requests are what the Free plan runs out of first, so: sync copies for my
// other devices go over the open socket (20 frames = 1 request), and several
// envelopes to one inbox go in one POST. And where the server says how long
// to wait (an inbox over its daily limit, too many connects a minute), it is
// left alone until then: no connect, no send (lib/clock.ts `heldFetch`).
//
// Rotating keys (forward secrecy, see e2e.ts and keys.ts): every envelope is
// sealed to the rotating keys of the recipient (X25519 and ML-KEM-768) and
// announces the sender's own, so people who write to each other never ask the
// server for a key. The ML-KEM key is big, so it rides along once per contact
// and epoch, not in every envelope. Only the first message to someone (or the
// first after more than a week of silence) costs one lookup. My own keys are
// published over the socket that is open anyway, about once a week.

import { diag } from './diag.ts';
import { HeldError, RefusedError, clockNow, clockOffset, heldFetch, heldGo, heldOver, heldText, heldTill, heldUntil, holdFor, noteTime, resumeHeld, signedFetch, sweepNow, syncClock } from './clock.ts';
import { CertError, certRefused, certTake, memberCert } from './cert.ts';
import {
  CLOCK_STEP_MS,
  GIVE_UP_MS,
  HANDOFF_EPOCH,
  H_FROM,
  H_SIG,
  H_TS,
  MAX_BATCH,
  MAX_BODY_BYTES,
  MAX_TEXT_BYTES,
  MEMBER_HEADER,
  MSG_ID_RE,
  PROTOCOL_VERSION,
  PUSH_HEADER,
  PUSH_OVER,
  PUSH_RING,
  PUBKEY_RE,
  DEVICE_RE,
  Pace,
  RETENTION_MS,
  RETRY_HEADER,
  Refusals,
  authSigningBytes,
  challengeSigningBytes,
  CHALLENGE_RE,
  closeWait,
  envelopeSigningBytes,
  parseEnvelope,
  randomBytes,
  rkeyGetSigningBytes,
  rkeyWithoutPq,
  unlinkProofOk,
  toB64url,
  utf8,
  FED_PAYLOADS,
  FED_REASON_HEADER,
  routeHeaders,
  routeLearned,
  routeHost,
  type FedRoute,
  fedReasonText,
  fedRetryable,
  homeMatches,
  takeHome,
  epochOf,
  laterPeerLimit,
  type ClientFrame,
  type Envelope,
  type Payload,
  type ServerFrame,
} from '@cha7/shared';
import { verify, type Identity } from './identity.ts';
import { openDetailed, seal, type PubKeys } from './e2e.ts';
import type { EpochKeys, KeyRing, Next } from './keys.ts';

/**
 * - removed: the server ended this account.
 * - forgotten: another device of mine forgot this one, and the server showed
 *   the statement signed by my account key (the app wipes this device).
 * - unproven: the server turned this device away as forgotten without that
 *   proof. Nothing is deleted on its word; the app only stops connecting.
 */
export type Status = 'connecting' | 'online' | 'offline' | 'removed' | 'forgotten' | 'unproven';

/**
 * `retryable`: no network or server trouble, try again later. Otherwise give up.
 * `until`: not sent at all, the server asked to leave that inbox alone until then (see `heldError`).
 */
/** A change to a scheduled message came while my inbox was handing that message over. */
export const LATER_LEAVING = 'It is being sent right now, as it was. The change was not kept.';

export class SendError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status = 0,
    readonly until = 0,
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
  /** Another device of mine has it already (the server says so): it told the sender "delivered", this one doesn't again. */
  got?: true;
  /** It came through another server (my server says which): the sender lives there, and answers go there. */
  home?: string;
}

/**
 * What became of one received message: `done` = stored, or dropped for good
 * (ack it); `quiet` = the same, in a chat that is muted here (a hidden app says
 * so with the ack, and the server doesn't push this device for it); `wait` =
 * left on the server for a newer app; `failed` = could not be stored (no ack,
 * it comes again).
 */
export type Taken = 'done' | 'quiet' | 'wait' | 'failed';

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
  /** Another device of mine just connected (a new one, or one away for over an hour). */
  onDevSeen?(id: string, seen: number): void;
  /** Answer to a test push (Settings › Notifications). */
  onPushTest?(f: Extract<ServerFrame, { t: 'pushtest' }>): void;
  /** Keep reconnecting while the page is hidden (background pop-ups are on). */
  keepAliveHidden?(): boolean;
  /**
   * This device's rotating keys changed state: `ready` (it can send and
   * read), `starting` (a new chain is being published) or `waiting` (another
   * device of mine has to hand the chain over).
   */
  onKeys?(state: KeyState): void;
  /**
   * true: the server turned this device's connects away five times in a row
   * while it could be reached, so the inbox stopped trying by itself (it
   * tries once every 15 minutes, and when a person comes back). false: it
   * connected again.
   */
  onRefused?(stopped: boolean): void;
  /**
   * true: for five minutes no connect got to the server at all, though the
   * device says it is online (a network that blocks the server). false: over.
   */
  onUnreachable?(on: boolean): void;
  /**
   * Where a contact lives (federation, shared/src/fed.ts): undefined for
   * someone this app does not know yet, '' for a contact on my own server, a
   * host for one on another server. With a host, the key lookup and the send
   * for that contact carry it, and my server passes them on.
   */
  homeOf?(pub: string): string | undefined;
  /**
   * How to reach someone who lives on another server: that server's address
   * and key, as far as this app knows them (a contact's row; for a member of
   * a group who is no contact, what the group's signed state says). Null:
   * on my own server.
   */
  routeOf?(pub: string): FedRoute | null;
  /** Addresses a contact's server had before the app followed its move (a message that waited on my server since then carries one of them). */
  homeWas?(pub: string): string[];
  /**
   * My own server said where a server is now, or which key it has: with an
   * answer about `pub` (`had`: what the app had named), or with a message
   * that came through it (`was`: addresses it had before it moved). The app
   * keeps it with the contacts and groups on that server.
   */
  onServer?(o: { pub: string; had: FedRoute | null; was: string[]; now: { home: string; key: string } }): void;
  /**
   * What became of a message I scheduled for `to` (Send later): `s` 202, my
   * inbox handed it over; anything else, it failed for good. Waited for, so
   * what the inbox sends next finds the message in its chat.
   */
  onLater?(o: { id: string; to: string; s: number }): Promise<void>;
}

/** One envelope my inbox holds for later, as its list says it: `s` 0 waiting, else the status it failed with. */
export interface HeldEntry {
  id: string;
  to: string;
  at: number;
  s: number;
}

export type KeyState = 'ready' | 'starting' | 'waiting';
/** Rotating keys to seal to (or to announce): their epoch and the two public keys. */
type RKey = EpochKeys;

export type Ring = boolean | 'over';

/**
 * One envelope to send. `push`: wake the recipient's closed apps (real messages only).
 * `ring`: a call's offer; their closed apps show "Incoming call" (only ever set for that payload). 'over': that
 * call no longer rings, and they stop.
 */
export interface Outgoing {
  id: string;
  ts: number;
  payload: Payload;
  push?: boolean;
  ring?: Ring;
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
/** How long a `later` frame waits for the inbox's answer (there is no other way to ask: it counts as "no connection"). */
const LATER_WAIT_MS = 8_000;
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
/** The server counts as unreachable after this many connects in a row that never got to it, over at least this long, while online. */
const UNREACHABLE_MISSES = 5;
const UNREACHABLE_MS = 5 * 60_000;
/**
 * Someone with no rotating key published (they haven't opened the updated
 * app, or they are gone): asked again after this long, doubling up to the
 * max, so a message that waits for them costs a few requests a day, not one
 * per outbox retry.
 */
const NO_KEY_MIN_MS = 10 * 60_000;
const NO_KEY_MAX_MS = 6 * 3600_000;
const WAITING_FOR_KEYS = 'This device is waiting for its keys. Open cha7 on your other device.';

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
  /** `later` frames waiting for the inbox's answer, by "<op> <recipient> <id>"; and whoever asked for the list. */
  private laterWait = new Map<string, (status: number) => void>();
  private listWait: ((list: HeldEntry[] | null) => void) | null = null;
  /** When this session began (the app's clock, like a message's time): what was written before may have been sent in an earlier one. */
  private since = clockNow();
  private begun = false;
  /** Envelopes handed to the network in this session, by "<inbox> <id>". */
  private tried = new Set<string>();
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
  /**
   * The socket the inbox has said `hello` on: it answered the challenge, so
   * frames may go out on it. Before that the inbox closes a socket for any
   * frame but the answer.
   */
  private authed: WebSocket | null = null;
  /** The current socket, if frames can be sent on it. */
  private get live(): WebSocket | null {
    return this.ws && this.ws === this.authed && this.ws.readyState === WebSocket.OPEN ? this.ws : null;
  }
  /** Contact / file-done / forget frames sent since the last pong: sent again if the connection turns out dead. */
  private unconfirmed: ClientFrame[] = [];

  /** Rotating-key lookups under way, and people who had none: pub -> { ask again from, next wait }. */
  private lookups = new Map<string, Promise<RKey>>();
  private noKey = new Map<string, { until: number; wait: number; old: boolean }>();
  private keyState: KeyState | null = null;

  constructor(
    private me: Identity,
    private opts: InboxOptions,
    private keys: KeyRing,
  ) {}

  /** The account was removed, or this device forgotten: no more connects or sends (each would cost requests for nothing). */
  ended = false;
  /** The server showed a valid signed statement that this device was forgotten (see `unlinkProven`). */
  private unlinked = false;

  /** Is this `unlinked` frame a statement by my own account key that this very device is forgotten? */
  private unlinkProven(data: string): boolean {
    try {
      return unlinkProofOk(JSON.parse(data), this.me.pub, this.opts.deviceId(), clockNow(), verify);
    } catch {
      return false;
    }
  }

  start(): void {
    if (this.ended) return;
    this.closed = false;
    if (!this.begun) {
      // Only now is the remembered clock correction in (see lib/clock.ts).
      this.begun = true;
      this.since = clockNow();
      this.keys.clock = clockNow;
    }
    this.tellKeys();
    this.connect();
  }

  private tellKeys(): void {
    const s: KeyState = this.keys.ready ? 'ready' : this.keys.waiting ? 'waiting' : 'starting';
    if (s === this.keyState) return;
    this.keyState = s;
    this.opts.onKeys?.(s);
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
   * frozen phone keeps its socket open) is pushed, and the inbox waits only
   * half a second for its ack: a hidden desktop tab acks and nothing is
   * stored for it; a frozen phone doesn't, and is not waited for again until
   * it acks something or says `here`.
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
    const ws = this.live;
    if (ws) {
      ws.send(JSON.stringify(frame));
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
    this.askAgain('resume');
    const now = Date.now();
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) this.probe(PONG_WAIT_RESUME_MS);
      else if (this.ws.readyState === WebSocket.CONNECTING && now - this.connectWall > STALE_CONNECT_MS && this.pokes.go(now)) {
        diag('resume: connect pending too long, starting a fresh one');
        this.replace(this.ws, true);
      }
      return;
    }
    if (heldTill(this.own)) {
      // The server said until when to leave this inbox alone. A person is
      // here: one try, if the last one is a minute old. Else the wait stays.
      resumeHeld(this.own, 'a person is here');
      if (heldUntil(this.own)) {
        if (!this.timer) this.waitHeld();
        return;
      }
    } else if (this.refusals.stopped) {
      // The server keeps turning this device away. A person is here: one more
      // try, if the last one is a minute old. Else the long wait stays.
      if (!this.refusals.resume(now)) {
        if (!this.timer) this.waitLong();
        return;
      }
      diag('refused: resumed (a person is here), connecting once');
    } else if (!this.pokes.go(now)) {
      // "visible" and "online" can come many times in a row on a phone: a
      // forced connect at most once per 30 s. The try already set stays.
      if (!this.timer) {
        this.parked = false;
        this.timer = setTimeout(() => {
          this.timer = null;
          this.poke();
        }, this.pokes.wait(now));
      }
      return;
    } else {
      diag(this.parked ? 'resume: connecting (was parked)' : 'resume: connecting');
      this.attempt = 0; // a person is here: no long wait left over from a night of failed tries
    }
    this.parked = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.connect();
  }

  /** Forced reconnects (the app came to the front, the network came back): at most one per 30 s. */
  private pokes = new Pace();
  /** Connects signed again at once after the clock turned out wrong: at most one per 30 s. */
  private resigns = new Pace();
  /** Connects in a row that the server turned away while it could be reached (see `refusedConnect`). */
  private refusals = new Refusals();

  /** The inbox stopped connecting by itself: the server keeps turning this device away. */
  get refused(): boolean {
    return this.refusals.stopped;
  }

  /**
   * A connect that never opened. The browser hides why (a 401 looks the same
   * as no network), so the server is asked for the time with a request for a
   * plain file, which costs nothing (lib/clock.ts `syncClock`). An answer
   * means the server is there and turned this connect away. If the clock
   * turned out to be wrong, the connect is signed again at once with the
   * right time. If not, it counts: after five in a row the inbox stops trying
   * by itself (`waitLong`), instead of asking for ever what it won't get.
   * `used`: the clock correction the connect was signed with.
   */
  private async refusedConnect(used: number): Promise<void> {
    const reached = navigator.onLine && (await syncClock());
    if (this.closed || this.ws || this.timer) return; // stopped, or connecting again already
    const now = Date.now();
    if (reached) this.reached();
    if (reached && Math.abs(clockOffset() - used) >= CLOCK_STEP_MS && this.resigns.go(now)) {
      diag('clock: the connect was signed with the wrong time, connecting again');
      return this.connect();
    }
    if (reached) {
      const gaveUp = this.refusals.refused(now);
      diag(`refused: the server turned the connect away (${this.refusals.n} in a row)`);
      if (gaveUp) {
        diag('refused: gave up connecting, one try every 15 min');
        this.opts.onRefused?.(true);
      }
      if (this.refusals.stopped) return this.waitLong();
    } else this.notReached();
    this.scheduleReconnect();
  }

  /** Connects in a row that never got to the server, though the device says it is online; and since when. */
  private misses = 0;
  private missSince = 0;
  private unreachable = false;

  /**
   * A connect that did not reach the server at all. A short drop is nothing
   * to talk about. But five in a row over five minutes, with the device
   * online, is a network that blocks the server (some block all of
   * pages.dev, by DNS or by name): the app says so, since "Offline" would
   * send the person looking at their own connection.
   */
  private notReached(): void {
    if (!navigator.onLine) return this.reached();
    const now = Date.now();
    if (!this.misses++ || now < this.missSince) this.missSince = now;
    if (this.unreachable || this.misses < UNREACHABLE_MISSES || now - this.missSince < UNREACHABLE_MS) return;
    this.unreachable = true;
    diag(`unreachable: ${this.misses} connects in ${Math.round((now - this.missSince) / 60_000)} min never got to the server, though online`);
    this.opts.onUnreachable?.(true);
  }

  /** The server answered (or the device is offline, which is its own story). */
  private reached(): void {
    this.misses = 0;
    if (!this.unreachable) return;
    this.unreachable = false;
    diag('unreachable: over');
    this.opts.onUnreachable?.(false);
  }

  /** Stopped (see `refusedConnect`): one try by itself after the long wait. */
  private waitLong(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closed || this.ws) return;
      if (!navigator.onLine || (document.hidden && !this.opts.keepAliveHidden?.())) {
        diag('parked (hidden or offline)');
        this.parked = true; // poke() on "visible" / "online" tries
        return;
      }
      this.refusals.trying(Date.now());
      diag('refused: trying to connect once');
      this.connect();
    }, this.refusals.wait(Date.now()) || GIVE_UP_MS);
  }

  /** My own inbox, as the waits are kept (lib/clock.ts): the server may ask to leave it alone for a while. */
  private get own(): string {
    return `/inbox/${this.me.pub}/ws`;
  }

  /** Is `to`'s inbox left alone right now because the server asked for it? (Nothing is sent there; a flush skips it.) */
  held(to: string): number {
    return heldUntil(`/inbox/${to}/send`);
  }

  /**
   * The server said how long to leave this inbox alone (over its daily
   * limit: until 00:00 UTC; too many connects: until the next minute). No
   * connect before that: each one would cost a request and be turned away.
   * Then one try, like any other. A person coming back gets one sooner (`poke`).
   */
  private waitHeld(): void {
    const wait = Math.max(1000, heldTill(this.own) - Date.now());
    diag(`wait: no connect for ${Math.round(wait / 1000)} s (the server asked)`);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closed || this.ws) return;
      if (!navigator.onLine || (document.hidden && !this.opts.keepAliveHidden?.())) {
        diag('parked (hidden or offline)');
        this.parked = true; // poke() on "visible" / "online" tries
        return;
      }
      this.connect();
    }, wait);
  }

  private connect(): void {
    if (this.ended) return;
    // Told to wait: no request. (0: nothing is held, or this is the one try a person got.)
    if (heldGo(this.own)) {
      this.opts.onStatus('offline');
      return this.waitHeld();
    }
    this.opts.onStatus('connecting');
    this.connectAt = performance.now();
    this.connectWall = Date.now();
    this.pings = 0;
    this.pongs = 0;
    this.probeExtended = false;
    this.leftWaiting = false;
    diag(`connect (try ${this.attempt + 1})`);
    // Signed with the app's clock: the device clock, corrected by the server's time.
    const used = clockOffset();
    const ts = Date.now() + used;
    let opened = false;
    const device = this.opts.deviceId();
    const sig = this.me.sign(authSigningBytes(this.me.pub, location.origin, ts, device));
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/inbox/${this.me.pub}/ws?ts=${ts}&s=${sig}&d=${device}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    this.authed = null;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    // Until the inbox says hello: the socket must open, and the challenge be answered and taken.
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws === ws && this.authed !== ws) {
        diag(`connect timed out after ${CONNECT_TIMEOUT_MS / 1000} s${opened ? ' (open, but no hello)' : ''}`);
        if (!opened) this.notReached();
        this.replace(ws, false);
      }
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      opened = true;
      this.reached();
      diag(`open after ${Math.round(performance.now() - this.connectAt)} ms`);
      // Nothing is sent yet: the inbox sends its challenge first and takes only the answer (see `ready`).
    };
    /** The inbox's challenge, signed: the only frame it takes before its hello. Once per socket. */
    let answered = false;
    const answer = (data: string) => {
      if (answered) return;
      let c: unknown;
      try {
        c = (JSON.parse(data) as { c?: unknown }).c;
      } catch {
        return;
      }
      if (typeof c !== 'string' || !CHALLENGE_RE.test(c) || ws.readyState !== WebSocket.OPEN) return;
      answered = true;
      ws.send(JSON.stringify({ t: 'auth', s: this.me.sign(challengeSigningBytes(this.me.pub, location.origin, device, c)) } satisfies ClientFrame));
    };
    /** The first hello on this socket: the inbox took the answer, the connection is usable. */
    const ready = () => {
      this.authed = ws;
      // The backoff resets only once this socket has stayed up for a while
      // (see onFrame 'hello'): a socket closed right after opening keeps backing off.
      // A new socket starts as "here" on the server.
      if (this.away) ws.send(JSON.stringify({ t: 'away' } satisfies ClientFrame));
      // Before the outbox is flushed (onStatus): whoever had no keys may have them by now.
      this.askAgain('connected');
      this.opts.onStatus('online');
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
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
      if (typeof ev.data === 'string' && ev.data.startsWith('{"t":"challenge"')) {
        if (this.ws === ws) answer(ev.data);
        return;
      }
      // Here, not in the frame queue: what waits to be sent goes out before anything else is handled.
      if (this.ws === ws && this.authed !== ws && answered && typeof ev.data === 'string' && ev.data.startsWith('{"t":"hello"')) ready();
      // The proof that this device was forgotten comes right before the close:
      // checked here, not in the frame queue, so the close handler finds it.
      if (typeof ev.data === 'string' && ev.data.startsWith('{"t":"unlinked"')) {
        if (this.ws === ws) this.unlinked = this.unlinkProven(ev.data);
        return;
      }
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
      if (this.authed === ws) this.authed = null;
      for (const done of this.selfWait.values()) done(0); // fall back to HTTP
      this.selfWait.clear();
      this.laterGone();
      if (ev.code !== 4001 && ev.code !== 4003) {
        // What may have been lost with the connection goes out again on the next one.
        this.later = [...this.unconfirmed, ...this.later].slice(0, 500); // older ones first
      }
      this.unconfirmed = [];
      this.unconfirmedAtPing = 0;
      if (ev.code === 4001 || ev.code === 4003) {
        // 4001: the server ended this account. 4003: another device of mine
        // forgot this one. Reconnecting would only fail.
        // 4003 wipes this device, so the server's word is not enough for it:
        // only the statement signed by my own account key, seen on this socket.
        this.closed = true;
        this.ended = true;
        this.opts.onStatus(ev.code === 4001 ? 'removed' : this.unlinked ? 'forgotten' : 'unproven');
        return;
      }
      this.opts.onStatus('offline');
      // 1013 "try again later" with `wait N`: the inbox says for how long (it is over its daily
      // limit, or this was one connect too many this minute). Kept also if the app is stopped now.
      const wait = closeWait(ev.code, ev.reason);
      if (wait !== null) holdFor(this.own, wait);
      // 1013 without that (Cloudflare's own): go slow at once.
      else if (ev.code === 1013) this.attempt = Math.max(this.attempt, SLOW_AFTER_ATTEMPTS);
      if (this.closed) return;
      if (wait !== null) return this.waitHeld();
      // Never opened: turned away by the server (a wrong clock?), or the server wasn't reached.
      if (!opened) void this.refusedConnect(used);
      else this.scheduleReconnect();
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
    this.laterGone();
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
    if (f.t === 'later') {
      const r = frame as { op?: unknown; id?: unknown; to?: unknown; s?: unknown; list?: unknown };
      if (r.op === 'list') {
        const done = this.listWait;
        this.listWait = null;
        done?.(Array.isArray(r.list) ? r.list.filter(heldEntry) : null);
      } else if (typeof r.id === 'string' && MSG_ID_RE.test(r.id) && typeof r.to === 'string' && PUBKEY_RE.test(r.to) && typeof r.s === 'number') {
        if (r.op === 'done') await this.opts.onLater?.({ id: r.id, to: r.to, s: r.s }).catch(() => {});
        else if (r.op === 'put' || r.op === 'del') {
          const key = `${r.op} ${r.to} ${r.id}`;
          const done = this.laterWait.get(key);
          this.laterWait.delete(key);
          done?.(r.s);
        }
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
      // The server's time, as exact as it gets without asking (the frame is a few ms old).
      if (typeof h.now === 'number') noteTime(h.now, Date.now(), Date.now());
      if (this.refusals.ok()) {
        diag('refused: connected again');
        this.opts.onRefused?.(false);
      }
      // Taken again: a wait the server had asked for is over (a person's try, after the admin raised a limit).
      heldOver(this.own);
      // A membership certificate for the next 7 days comes with every hello (lib/cert.ts).
      certTake(h.cert);
      if (typeof h.device === 'string' && Array.isArray(h.devices) && typeof h.vapid === 'string') {
        await this.keysHello(ws, h).catch(() => diag('keys: could not be stored'));
        this.opts.onHello(h);
      }
      return;
    }
    if (f.t === 'devseen') {
      const d = frame as { id?: unknown; seen?: unknown };
      if (typeof d.id === 'string' && DEVICE_RE.test(d.id) && typeof d.seen === 'number' && Number.isFinite(d.seen)) this.opts.onDevSeen?.(d.id, d.seen);
      return;
    }
    if (f.t === 'rkeys') {
      // The answer to my publish: a chain made here counts only once the inbox took it.
      await this.keysNext(ws, await this.keys.sync((frame as { rk?: unknown }).rk, this.alone, clockNow(), true)).catch(() => {});
      return;
    }
    if (f.t !== 'msgs' || !Array.isArray(f.envs)) return;
    const began = performance.now();
    const ks = Array.isArray((frame as { ks?: unknown }).ks) ? ((frame as { ks: unknown[] }).ks) : [];
    // Envelopes another device of mine has already (indexes into the frame): no "delivered" from this one.
    const gotRaw = (frame as { got?: unknown }).got;
    const got = new Set(Array.isArray(gotRaw) ? gotRaw.filter((x): x is number => typeof x === 'number') : []);
    // No chain on this device yet: nothing can be opened. Everything stays on
    // the server (no ack) except the handoff this device is waiting for.
    if (!this.keys.ready) return this.awaitHandoff(ws, f.envs, ks);

    // First verify and decrypt the whole frame (nothing is stored yet), then
    // hand it over as one batch: one database transaction for all of it.
    type AckKey = { from: string; id: string; k?: number; q?: 1 };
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
      // The stored seq comes back with the ack: the server deletes by key, no lookup.
      const k = typeof ks[n] === 'number' && (ks[n] as number) > 0 ? (ks[n] as number) : undefined;
      // One that came through another server carries that server's address (`h`, set by my own
      // server from its admin's list): taken off before the strict check.
      const { env: bare, home, was } = takeHome(f.envs[n]);
      const env = parseEnvelope(bare);
      if (!env) {
        // Not an envelope of this protocol version (one that waited on the
        // server since before an update): nothing can read it, so it goes.
        const junk = junkKey(f.envs[n], k);
        if (junk) acks.push(junk);
        continue;
      }
      const key: AckKey = k ? { from: env.from, id: env.id, k } : { from: env.from, id: env.id };
      // A contact's server is fixed when they are added: something in their name that came
      // through another server (or, for a contact on another server, through none) is dropped.
      const known = env.from === this.me.pub ? undefined : this.opts.homeOf?.(env.from);
      // (One that waited on my server since before that server moved still carries the address it had then.)
      const waited = known !== undefined && home !== '' && (this.opts.homeWas?.(env.from) ?? []).includes(home);
      if (!waited && !homeMatches(known, home, was)) {
        diag('dropped a message that came through another server than its sender lives on');
        acks.push(key);
        continue;
      }
      // Their server moved (my own server says so: it came through an address that server did not have when
      // they were added, and the old one is among those it had): the contact follows to the new address.
      const moved = !waited && known !== undefined && known !== home;
      if (env.to === this.me.pub && verify(env.from, env.sig, envelopeSigningBytes(env))) {
        // Signed by them: the rotating keys it announces are theirs. Replies need no lookup.
        this.keys.learn(env.from, env.re, env.rk, env.rm, env.ts, clockNow());
        // Something from them arrived: what waits for their keys is tried again (see `lookup`).
        if (this.noKey.delete(env.from)) diag('keys: heard from someone who had none, asking again');
        const { payload, unknown } = openDetailed(this.me.seed, this.me.pub, env, (e) => this.keys.secretFor(e));
        if (payload?.t === 'keys') {
          // A device of mine without the chain asks for it. Answered here, never stored.
          if (env.from === this.me.pub && payload.op === 'ask' && env.k !== HANDOFF_EPOCH) void this.giveChain({ x: payload.hx, m: payload.hm });
          acks.push(key);
          continue;
        }
        // (Only for a message they really signed.)
        if (moved) this.opts.onServer?.({ pub: env.from, had: { home: known, key: '' }, was, now: { home, key: '' } });
        if (payload || unknown) {
          items.push({ id: env.id, from: env.from, ts: env.ts, at: k ? Math.floor(k / 1000) : clockNow(), payload, ...(got.has(n) ? { got: true as const } : {}), ...(home ? { home } : {}) });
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
        // The mark only where it matters: a live one, while the server thinks of this device as hidden.
        else if (taken[i] === 'quiet') acks[s.n] = this.away && !s.key.k ? { ...s.key, q: 1 } : s.key;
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

  // ---------- Rotating keys ----------

  /** The account has no other device (from the last hello). */
  private alone = false;

  /** How to reach someone on another server (its address and key, as far as known); null: they live on mine. */
  private route(pub: string): FedRoute | null {
    if (pub === this.me.pub) return null;
    const r = this.opts.routeOf?.(pub);
    return r && (r.home || r.key) ? r : null;
  }

  /** My server's answer names the server a request for `pub` went to: kept if it is news (it moved, or its key was not known). */
  private learn(pub: string, had: FedRoute | null, res: Response): void {
    if (!had) return;
    const now = routeLearned(res, had);
    if (now) this.opts.onServer?.({ pub, had, was: [], now });
  }
  /** Messages came on this connection while there was no chain to open them with (they were left on the server). */
  private leftWaiting = false;

  /** After a connect: delete keys that are past their time, then bring the server's copy and mine in line. */
  private async keysHello(ws: WebSocket, h: Extract<ServerFrame, { t: 'hello' }>): Promise<void> {
    const now = clockNow();
    this.alone = h.devices.length <= 1;
    const keep = typeof h.keep === 'number' && h.keep > 0 ? Math.min(RETENTION_MS, h.keep) : RETENTION_MS;
    // The inbox just accepted a connect signed with the app's clock. Keys are
    // deleted by the earlier of that clock and the device's own, a few days'
    // worth at a time: neither clock alone, if wrong, deletes keys still needed.
    await this.keys.prune(sweepNow(), keep, Date.now());
    await this.keysNext(ws, await this.keys.sync(h.rk, this.alone, now));
  }

  private async keysNext(ws: WebSocket, next: Next): Promise<void> {
    const was = this.keyState;
    if (next.publish && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(next.publish));
    if (next.ask) void this.askForChain(next.ask);
    this.tellKeys();
    if (this.keyState !== 'ready' || was === 'ready') return;
    // Messages that arrived before the chain was confirmed were left on the server: a new connection brings them again.
    if (this.leftWaiting) return this.replace(ws, true);
    // What waited for the chain can go out now.
    if (this.ws?.readyState === WebSocket.OPEN) this.opts.onStatus('online');
  }

  /** An envelope from me to me that isn't one of the app's messages (key handoff): socket first, else HTTP. */
  private async sendOwn(env: Envelope): Promise<boolean> {
    const s = await this.sendSelf(env, this.retried(this.me.pub, env));
    if (s) return s === 202;
    // No answer on the socket: HTTP (a retry, if the frame went out).
    return (await this.post(this.me.pub, [env], false, false, this.retried(this.me.pub, env)))[0] === null;
  }

  /** Asks my other devices for the chain. Sealed to the account's published key, which they can open. */
  private async askForChain(once: PubKeys): Promise<void> {
    const now = clockNow();
    const mine = this.keys.mine(now);
    let ok = false;
    try {
      ok = !!mine && (await this.sendOwn(this.envelope(this.me.pub, mine, mine, { id: toB64url(randomBytes(16)), ts: now, payload: { t: 'keys', op: 'ask', hx: once.x, hm: once.m } })));
    } catch {
      // could not seal: counts as not sent
    }
    if (!ok) await this.keys.askFailed().catch(() => {});
  }

  /** Hands the chain to a device of mine that asked: sealed to its one-time keys (epoch 0), so only it can open this. */
  private async giveChain(once: PubKeys): Promise<void> {
    const now = clockNow();
    const mine = this.keys.mine(now);
    const payload = this.keys.give(once.x);
    if (!mine || !payload) return;
    try {
      await this.sendOwn(this.envelope(this.me.pub, { e: HANDOFF_EPOCH, ...once }, mine, { id: toB64url(randomBytes(16)), ts: now, payload }));
      diag('keys: chain handed to another device of mine');
    } catch {
      // a bad one-time key: nothing to answer
    }
  }

  /**
   * A frame of messages while this device has no chain: only the handoff it
   * asked for can be opened. Once the chain is in, the connection is replaced
   * so everything that was left on the server comes again.
   */
  private async awaitHandoff(ws: WebSocket, envs: unknown[], ks: unknown[]): Promise<void> {
    for (let n = 0; n < envs.length; n++) {
      const env = parseEnvelope(envs[n]);
      if (!env || env.k !== HANDOFF_EPOCH || env.from !== this.me.pub || env.to !== this.me.pub) continue;
      if (!verify(env.from, env.sig, envelopeSigningBytes(env))) continue;
      const { payload } = openDetailed(this.me.seed, this.me.pub, env, (e) => this.keys.secretFor(e));
      if (payload?.t !== 'keys' || payload.op !== 'give' || !(await this.keys.install(payload).catch(() => false))) continue;
      const k = typeof ks[n] === 'number' && (ks[n] as number) > 0 ? (ks[n] as number) : undefined;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ t: 'ack', keys: [k ? { from: env.from, id: env.id, k } : { from: env.from, id: env.id }] } satisfies ClientFrame));
      }
      this.tellKeys();
      this.replace(ws, true);
      return;
    }
    if (envs.length) this.leftWaiting = true;
  }

  /** The keys for an envelope to `to`: theirs to seal to, mine to announce. Throws SendError. */
  private async sealKeys(to: string): Promise<{ their: RKey; mine: RKey }> {
    if (!PUBKEY_RE.test(to)) throw new SendError('That is not a valid contact key.', false);
    const now = clockNow(); // the epoch of the keys: the server's time, not a wrong device clock
    const mine = this.keys.ready ? this.keys.mine(now) : null;
    if (!mine) throw new SendError(this.keys.waiting ? WAITING_FOR_KEYS : 'Setting up encryption. It goes out by itself in a moment.', true);
    if (to === this.me.pub) return { their: mine, mine };
    return { their: (await this.keys.peer(to, now)) ?? (await this.lookup(to)), mine };
  }

  /** Does something for `to` wait because they had no usable keys when last asked? (A flush sends to such inboxes last.) */
  waits(to: string): boolean {
    return this.noKey.has(to);
  }

  /**
   * A moment when waiting for the long backoff makes no sense: I just sent
   * something to `to`, or (no `to`: everyone) the app came to the front, the
   * network came back, or the socket opened. The next send asks their inbox
   * for keys again at once. The backoff itself is kept, for the retries the
   * outbox makes by itself in the background: those still cost only a few
   * requests a day per person.
   */
  askAgain(why: string, to?: string): void {
    // Writing to someone whose inbox the server asked to leave alone: a person's one try a minute.
    if (to !== undefined) resumeHeld(`/inbox/${to}/send`, why);
    const now = Date.now();
    let n = 0;
    for (const [pub, none] of to === undefined ? this.noKey : [[to, this.noKey.get(to)] as const]) {
      if (!none || none.until <= now) continue;
      this.noKey.set(pub, { ...none, until: 0 });
      n++;
    }
    if (n) diag(`keys: asking again for ${n} without keys (${why})`);
  }

  /** Asks `to`'s inbox for their current rotating key (one request at a time per person). */
  private lookup(to: string): Promise<RKey> {
    const none = this.noKey.get(to);
    if (none && none.until > Date.now()) return Promise.reject(none.old ? needsUpdateError() : noKeyError());
    let p = this.lookups.get(to);
    if (!p) {
      p = this.fetchKey(to).finally(() => this.lookups.delete(to));
      this.lookups.set(to, p);
    }
    return p;
  }

  private async fetchKey(to: string): Promise<RKey> {
    if (this.ended) throw new SendError('Account removed, sorry.', false, 403);
    let res: Response;
    try {
      // A certificate that is good now (a new one is fetched first if not): one that ended is never sent.
      const cert = await memberCert(this.me);
      // Someone on another server: my server passes the lookup on (it must have that server on its list).
      const far = this.route(to);
      // (Signed again with the server's time if a wrong clock got it refused; not asked at all while the server keeps refusing this device.)
      res = await signedFetch(
        (ts) => ({
          url: `/inbox/${to}/key`,
          init: { headers: { [H_FROM]: this.me.pub, [H_TS]: String(ts), [H_SIG]: this.me.sign(rkeyGetSigningBytes(to, this.me.pub, ts)), [MEMBER_HEADER]: cert, ...routeHeaders(far) } },
        }),
        true,
      );
      this.learn(to, far, res);
    } catch (e) {
      if (e instanceof RefusedError) throw refusedError();
      if (e instanceof HeldError) throw heldError(e.until);
      if (e instanceof CertError) throw certWaitError();
      throw new SendError('No connection.', true);
    }
    // Another server could not be asked: say why (not trusted, paused, behind, no answer).
    const fed = fedError(res, this.route(to));
    if (fed) throw fed;
    // The certificate was not taken: once, the next try fetches a new one first.
    if ((res.status === 401 || res.status === 403) && certRefused()) throw certWaitError();
    if (res.status !== 200 && res.status !== 404) throw statusError(res.status);
    const now = Date.now(); // for the waits below; the keys go by the app's clock
    const record: unknown = res.status === 200 ? await res.json().catch(() => null) : null;
    // The record must carry their signature and still be usable: the server can only hand it on or hold it back.
    if (record && this.keys.learnRecord(to, record, clockNow())) {
      const k = await this.keys.peer(to, clockNow());
      if (k) {
        this.noKey.delete(to);
        return k;
      }
    }
    const wait = Math.min(NO_KEY_MAX_MS, (this.noKey.get(to)?.wait ?? NO_KEY_MIN_MS / 2) * 2);
    if (this.noKey.size > 2000) this.noKey.clear();
    // Keys from before hybrid sealing (no ML-KEM key): nothing is sealed to X25519 alone.
    const old = rkeyWithoutPq(record);
    this.noKey.set(to, { until: now + wait, wait, old });
    throw old ? needsUpdateError() : noKeyError();
  }

  /** Signs an envelope sealed to `their` keys. `tell`: it carries my ML-KEM key too (`rm`). */
  private envelope(to: string, their: RKey, mine: RKey, o: Outgoing, tell = false): Envelope {
    const head = { v: PROTOCOL_VERSION, id: o.id, from: this.me.pub, to, ts: o.ts, k: their.e, re: mine.e, rk: mine.x, ...(tell ? { rm: mine.m } : {}) };
    const unsigned = seal(this.me.seed, head, their, o.payload);
    return { ...unsigned, sig: this.me.sign(envelopeSigningBytes(unsigned)) };
  }

  /** Encrypts and signs one envelope. Throws SendError (not retryable) on bad input. */
  private seal(to: string, o: Outgoing, k: { their: RKey; mine: RKey }, tell = false): Envelope {
    const payload = o.payload;
    // To someone on another server everything of a chat or a group goes (FED_PAYLOADS); what is only for my own devices is refused here, before anything is sealed.
    const far = this.route(to);
    if (far && !FED_PAYLOADS.includes(payload.t)) throw new SendError(fedReasonText('unsupported', routeHost(far)), false, 403);
    if (payload.t === 'text') {
      const n = utf8(payload.text).length;
      if (n === 0) throw new SendError('Message is empty.', false);
      if (n > MAX_TEXT_BYTES) throw new SendError('Message is over 10 KB.', false);
    }
    try {
      return this.envelope(to, k.their, k.mine, o, tell);
    } catch (e) {
      throw new SendError(e instanceof Error ? e.message : 'Could not encrypt.', false);
    }
  }

  /**
   * Before someone on another server (`home`) is added: can my server pass
   * things on to that server at all? One key lookup. Throws (with the reason,
   * in plain words) when it can't and nothing the member does will change
   * that: the server isn't on my admin's list, its key changed, or it doesn't
   * take my server. No answer right now, a pause, or no key published yet
   * are no reason not to add them: messages wait.
   * Returns what my server said about that server: its address now and its
   * key (null: it said nothing, e.g. it could not be asked right now).
   * `key`: that server's key, if the app has it (a shared contact card).
   */
  async reachable(pub: string, home: string, key = ''): Promise<FedRoute | null> {
    let res: Response;
    try {
      const cert = await memberCert(this.me);
      res = await signedFetch((ts) => ({
        url: `/inbox/${pub}/key`,
        init: { headers: { [H_FROM]: this.me.pub, [H_TS]: String(ts), [H_SIG]: this.me.sign(rkeyGetSigningBytes(pub, this.me.pub, ts)), [MEMBER_HEADER]: cert, ...routeHeaders({ home, key }) } },
      }));
    } catch {
      throw new Error('No connection. Try again in a moment.');
    }
    const reason = res.headers.get(FED_REASON_HEADER);
    if (reason && !fedRetryable(reason)) throw new Error(fedReasonText(reason, home));
    return routeLearned(res, null);
  }

  /** One envelope. Throws SendError with a user-facing reason on failure. */
  async send(to: string, id: string, ts: number, payload: Payload, push = false, ring: Ring = false): Promise<void> {
    const [r] = await this.sendMany(to, [{ id, ts, payload, push, ring }]);
    if (r) throw r;
  }

  /**
   * Several envelopes to one inbox, in order. Returns one result per item
   * (null = sent, else the SendError). Items that can't be sealed fail alone.
   * To myself with the socket open: `self` frames instead of HTTP.
   */
  async sendMany(to: string, items: Outgoing[]): Promise<(SendError | null)[]> {
    const out: (SendError | null)[] = items.map(() => null);
    // The server asked to leave that inbox alone: nothing is sealed or asked, it all waits.
    // (Not for my own inbox while its socket is open: sync copies go over that.)
    const held = to === this.me.pub && this.live ? 0 : this.held(to);
    if (held) return items.map(() => heldError(held));
    const envs: { i: number; env: Envelope; push: boolean; ring: Ring }[] = [];
    // Sealed now, to the newest key known for them: nothing sealed earlier waits in the outbox.
    let keys: { their: RKey; mine: RKey };
    try {
      keys = await this.sealKeys(to);
    } catch (e) {
      const err = e instanceof SendError ? e : new SendError('Could not send.', true);
      return items.map(() => err);
    }
    // My ML-KEM key of this epoch goes with the first envelope, if they haven't had it from this device yet.
    const tell = this.keys.untold(to, keys.mine.e);
    items.forEach((o, i) => {
      try {
        envs.push({ i, env: this.seal(to, o, keys, tell && !envs.length), push: !!o.push, ring: o.ring ?? false });
      } catch (e) {
        out[i] = e instanceof SendError ? e : new SendError('Could not send.', false);
      }
    });
    let rest = envs;
    // ("My other devices stop ringing" goes by HTTP: a frame has no mark for it.)
    if (to === this.me.pub && this.live && !envs.some((e) => e.ring)) {
      const res = await Promise.all(envs.map((e) => this.sendSelf(e.env, this.retried(to, e.env))));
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
      // A ring goes alone (the server takes the mark only for a single envelope).
      // Every one is counted as tried (no short cut), and one retry marks the request.
      const retry = part.map((p) => this.retried(to, p.env)).some(Boolean);
      const res = await this.post(to, part.map((p) => p.env), part.some((p) => p.push), part.length === 1 ? part[0].ring : false, retry);
      part.forEach((p, k) => (out[p.i] = res[k]));
    };
    for (const e of rest) {
      const size = JSON.stringify(e.env).length + 1;
      if (chunk.length >= MAX_BATCH || bytes + size > BATCH_BYTES || e.ring || chunk[0]?.ring) await flush();
      chunk.push(e);
      bytes += size;
    }
    await flush();
    // Their inbox took the envelope with my ML-KEM key: the next ones go without it.
    if (tell && envs.length && out[envs[0].i] === null) this.keys.told(to, keys.mine.e);
    // 410: their inbox says that key is too old to seal to. Ask for the current one next time.
    if (out.some((e) => e?.status === 410)) this.keys.forgetPeer(to);
    return out;
  }

  /**
   * Is this a retry: an envelope with this id may have reached that inbox
   * before (handed to the network in this session, or written before it began,
   * so maybe sent by an earlier one)? The inbox is told (RETRY_HEADER, `retry`
   * on a `self` frame): only then does it look for a copy it already holds.
   * Counts this try. Guessing "yes" too often only costs the inbox a lookup;
   * a missed "yes" at worst a second copy, which the receiving app drops.
   */
  private retried(to: string, env: Envelope): boolean {
    const key = `${to} ${env.id}`;
    const again = env.ts < this.since || this.tried.has(key);
    if (this.tried.size > 5000) this.tried.clear();
    this.tried.add(key);
    return again;
  }

  /** `self` frame; resolves with the server's status, or 0 if no answer (use HTTP). */
  private sendSelf(env: Envelope, retry: boolean): Promise<number> {
    const ws = this.live;
    if (!ws) return Promise.resolve(0);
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
        ws.send(JSON.stringify({ t: 'self', env, ...(retry ? { retry: true as const } : {}) } satisfies ClientFrame));
      } catch {
        this.selfWait.delete(env.id);
        clearTimeout(timer);
        resolve(0);
      }
    });
  }

  // ---------- Held envelopes: reminders and scheduled messages (shared/src/sched.ts) ----------

  /** The connection is gone: nobody answers the `later` frames that were out. */
  private laterGone(): void {
    for (const done of this.laterWait.values()) done(0);
    this.laterWait.clear();
    const list = this.listWait;
    this.listWait = null;
    list?.(null);
  }

  /** A `put` or `del` frame; resolves with the inbox's status, or 0 if no answer came (not connected). */
  private laterAsk(op: 'put' | 'del', to: string, id: string, frame: ClientFrame): Promise<number> {
    const ws = this.live;
    if (!ws) return Promise.resolve(0);
    const key = `${op} ${to} ${id}`;
    return new Promise((resolve) => {
      const done = (s: number) => {
        clearTimeout(timer);
        resolve(s);
      };
      const timer = setTimeout(() => {
        if (this.laterWait.get(key) === done) this.laterWait.delete(key);
        resolve(0);
      }, LATER_WAIT_MS);
      this.laterWait.get(key)?.(0); // an earlier ask for the same one gives up
      this.laterWait.set(key, done);
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        this.laterWait.delete(key);
        done(0);
      }
    });
  }

  private async put(env: Envelope, at: number, far: FedRoute | null, tooFar: string): Promise<void> {
    const s = await this.laterAsk('put', env.to, env.id, { t: 'later', op: 'put', at, env, ...(far?.home ? { h: far.home } : {}), ...(far?.key ? { hk: far.key } : {}) });
    if (s === 202) return;
    if (s === 0) throw new SendError('Needs a connection.', true);
    if (s === 400) throw new SendError(tooFar, false, 400);
    if (s === 410) throw new SendError('The key for that day did not fit. Try again.', true, 410);
    if (s === 507) throw new SendError(env.to === this.me.pub ? 'You have 50 reminders already. Remove one first.' : '20 messages are scheduled already. Send or delete one first.', false, 507);
    if (s === 429) throw new SendError('Too fast. Try again in a moment.', true, 429);
    // The one this would replace is going out at this moment, as it was: the change is not kept.
    if (s === 409) throw new SendError(env.to === this.me.pub ? 'That reminder is arriving right now.' : LATER_LEAVING, false, 409);
    throw new SendError(`The server did not take it (${s}).`, s >= 500, s);
  }

  /**
   * A reminder: an envelope from me to me that my own inbox holds until `at`
   * and then delivers to every device of mine. Sealed now, to my own key of
   * the delivery day (worked out from the chain, like every device of mine
   * will), with `ts` = `at`. Resolves once the inbox holds it. Throws SendError.
   */
  async holdForMe(id: string, at: number, payload: Payload): Promise<void> {
    if (!this.live) throw new SendError('Needs a connection.', true);
    const mine = this.keys.ready ? this.keys.mine(clockNow()) : null;
    const their = mine ? this.keys.mineAt(epochOf(at)) : null;
    if (!mine || !their) throw new SendError(this.keys.waiting ? WAITING_FOR_KEYS : 'Setting up encryption. Try again in a moment.', true);
    let env: Envelope;
    try {
      env = this.envelope(this.me.pub, their, mine, { id, ts: at, payload });
    } catch (e) {
      throw new SendError(e instanceof Error ? e.message : 'Could not encrypt.', false);
    }
    await this.put(env, at, null, 'Up to 4 weeks ahead.');
  }

  /**
   * A scheduled message: sealed and signed now, with `ts` = `at`, held by my
   * own inbox and handed to `to`'s inbox at that time. Sealed to a key their
   * inbox hands out today (one lookup if the one held is older and `at` is
   * past what it allows), so `at` is at most about a week ahead. Resolves
   * once my inbox holds it. Throws SendError.
   */
  async sendLater(to: string, id: string, at: number, payload: Payload): Promise<void> {
    if (!this.live) throw new SendError('Needs a connection.', true);
    if (to === this.me.pub) throw new SendError('Scheduled messages are for someone else.', false);
    const now = clockNow();
    const keys = await this.sealKeys(to);
    if (at > laterPeerLimit(now, keys.their.e) && keys.their.e < epochOf(now)) {
      // An older key of theirs: today's gives the most time.
      this.keys.forgetPeer(to);
      keys.their = await this.lookup(to);
    }
    if (at > laterPeerLimit(now, keys.their.e)) throw new SendError('Up to 7 days ahead.', false, 400);
    const env = this.seal(to, { id, ts: at, payload }, keys, this.keys.untold(to, keys.mine.e));
    try {
      await this.put(env, at, this.route(to), 'Up to 7 days ahead.');
    } catch (e) {
      if (e instanceof SendError && e.status === 410) this.keys.forgetPeer(to);
      throw e;
    }
  }

  /** Takes a held envelope back. 200: removed. 404: not held (it went already, or never was). 0: no answer. */
  laterDel(to: string, id: string): Promise<number> {
    return this.laterAsk('del', to, id, { t: 'later', op: 'del', to, id });
  }

  /** What my inbox holds for later; null: no answer. */
  laterList(): Promise<HeldEntry[] | null> {
    const ws = this.live;
    if (!ws) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (list: HeldEntry[] | null) => {
        clearTimeout(timer);
        resolve(list);
      };
      const timer = setTimeout(() => {
        if (this.listWait === done) this.listWait = null;
        resolve(null);
      }, LATER_WAIT_MS);
      this.listWait?.(null);
      this.listWait = done;
      try {
        ws.send(JSON.stringify({ t: 'later', op: 'list' } satisfies ClientFrame));
      } catch {
        this.listWait = null;
        done(null);
      }
    });
  }

  /** I saw that this scheduled message failed: the inbox lets its record go. */
  laterAck(to: string, id: string): void {
    this.sendFrame({ t: 'later', op: 'ack', to, id });
  }

  /** One POST: a single envelope as before, several as a JSON array. */
  private async post(to: string, envs: Envelope[], push: boolean, ring: Ring = false, retry = false): Promise<(SendError | null)[]> {
    const all = (e: SendError | null) => envs.map(() => e);
    if (this.ended) return all(new SendError('Account removed, sorry.', false, 403));
    let res: Response;
    try {
      // A certificate that is good now (a new one is fetched first if not): one that ended is never sent.
      const cert = await memberCert(this.me);
      const far = this.route(to);
      res = await heldFetch(`/inbox/${to}/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MEMBER_HEADER]: cert,
          // Someone on another server: my server passes the envelopes on.
          ...routeHeaders(far),
          [PUSH_HEADER]: ring === 'over' ? PUSH_OVER : ring ? PUSH_RING : push ? '1' : '0',
          ...(retry ? { [RETRY_HEADER]: '1' } : {}),
        },
        body: JSON.stringify(envs.length === 1 ? envs[0] : envs),
      });
      this.learn(to, far, res);
    } catch (e) {
      if (e instanceof HeldError) return all(heldError(e.until));
      if (e instanceof CertError) return all(certWaitError());
      return all(new SendError('No connection.', true));
    }
    // Another server could not be reached, or does not take it: say why.
    const fed = fedError(res, this.route(to));
    if (fed) return all(fed);
    // The certificate was not taken (ended by the server's clock, or not its own): once, the
    // next try fetches a new one first. The message stays in the outbox meanwhile.
    if ((res.status === 401 || res.status === 403) && certRefused()) return all(certWaitError());
    // 429 with a reason: not "too fast" but this sender's daily share of their inbox is used up (it works again after 00:00 UTC).
    if (res.status === 429 && /daily limit/i.test(await res.text().catch(() => '')))
      return all(new SendError("You reached today's limit at their inbox. It goes out by itself after 00:00 UTC.", true, 429));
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

/** A well-formed entry of the inbox's list of held envelopes. */
function heldEntry(x: unknown): x is HeldEntry {
  const o = x as HeldEntry | null;
  return typeof o === 'object' && o !== null && typeof o.id === 'string' && MSG_ID_RE.test(o.id) && typeof o.to === 'string' && PUBKEY_RE.test(o.to) && typeof o.at === 'number' && typeof o.s === 'number';
}

/** The ack for something in a `msgs` frame that isn't an envelope this app reads, if it at least says whose and which. */
function junkKey(raw: unknown, k: number | undefined): { from: string; id: string; k?: number } | null {
  const o = raw as { from?: unknown; id?: unknown } | null;
  if (typeof o !== 'object' || o === null || typeof o.from !== 'string' || typeof o.id !== 'string') return null;
  if (!PUBKEY_RE.test(o.from) || !MSG_ID_RE.test(o.id)) return null;
  return k ? { from: o.from, id: o.id, k } : { from: o.from, id: o.id };
}

/**
 * A request for someone on another server (`home`) that my server, or
 * theirs, did not take: the reason is in a header (shared/src/fed.ts). Null:
 * not such an answer.
 */
function fedError(res: Response, far: FedRoute | null): SendError | null {
  const reason = res.headers.get(FED_REASON_HEADER);
  if (!reason || !far) return null;
  // The address my server names in its answer is the one that server has now.
  return new SendError(fedReasonText(reason, routeLearned(res, null)?.home || routeHost(far)), fedRetryable(reason), res.status);
}

/** This device is getting a new membership certificate from its inbox: the message waits in the outbox. */
const certWaitError = () => new SendError('Checking in with the server. It goes out by itself in a moment.', true, 503);
/** They have no usable rotating key published: the message waits in the outbox. */
const noKeyError = () => new SendError("They haven't opened the updated cha7 yet. It goes out by itself once they do.", true, 404);
/** Their published keys have no ML-KEM key: their app is from before hybrid sealing. The message waits; it is never sealed the old way. */
const needsUpdateError = () => new SendError('They need to update cha7. It goes out by itself once they do.', true, 404);

/**
 * A request that was not sent: the server refused this device's signature
 * five times in a row (lib/clock.ts). It waits in the outbox like for a busy
 * server (503), and goes out once a request is accepted again.
 */
export const refusedError = () => new SendError("The server keeps refusing this device. Check its date and time. It goes out by itself once that works.", true, 503);

/**
 * A request that was not sent: the server said until when to leave that
 * inbox alone (lib/clock.ts `heldFetch`). It waits in the outbox, costs no
 * request and is not a failure: it goes out by itself after that time.
 */
export const heldError = (until: number) => new SendError(`${heldText(until)} It goes out by itself then.`, true, 503, until);

/** Server answer for one envelope: 202 = accepted (null), anything else = its SendError. */
export function outcome(status: number): SendError | null {
  return status === 202 ? null : statusError(status);
}

/** HTTP-like status -> SendError. 5xx and 429: try later. 403: membership. Other 4xx: never goes. */
function statusError(status: number): SendError {
  if (status === 403)
    return new SendError('Your membership was not accepted. Restore your backup or ask for a new invite.', false, 403);
  // 401: the signature's time or the signature itself was refused, also after signing again with the server's time (lib/clock.ts). Never retried by itself.
  if (status === 401)
    return new SendError("The server refused this device's signature. Check that its date and time are right, then send it again.", false, 401);
  if (status === 413) return new SendError('Too big for the server. Send a smaller photo or a shorter recording.', false, 413);
  if (status === 400)
    return new SendError("The server refused this message. Check that this device's date and time are right, then send it again.", false, 400);
  if (status === 429) return new SendError('Sending too fast. It goes out by itself in a moment.', true, 429);
  if (status === 410) return new SendError('Their key changed. It goes out by itself in a moment.', true, 410);
  if (status === 507)
    return new SendError(
      "Their inbox is full: 1,000 of your messages are waiting for them to open cha7. It goes out by itself once they do.",
      true,
      507,
    );
  if (status === 503) return new SendError('The server is busy or reached its daily limit. It goes out by itself later.', true, 503);
  return new SendError(`Send failed (${status}).`, status >= 500, status);
}
