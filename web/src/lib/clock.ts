// The app's clock: the device clock, corrected by what the server says.
//
// A device clock that is off by more than 2 minutes makes the server refuse
// everything this device signs (shared/src/clock.ts tells the story). So the
// difference to the server's time is learned from answers the app gets
// anyway, and `clockNow()` is the device clock plus that difference.
//
// Which clock where:
// - `clockNow()` for everything that is compared with a time from the server
//   or from another person: the timestamp in a signature, the epoch of the
//   rotating keys (and deleting old ones), a message's time, edit and delete
//   windows, disappearing and view-once timers, when an invite or a relay
//   credential runs out. All of these then agree with the other side, also
//   on a device whose clock is wrong.
// - `Date.now()` for how long something took on this device (timeouts,
//   backoff, "at most once per 30 s"): a correction that arrives in between
//   must not look like an hour that passed.
// A clock that is right within 5 seconds is not corrected at all, so on
// almost every device both are the same number.
//
// What a wrong clock shows: times in a chat are the server's time, so on a
// phone set an hour ahead by hand a message sent "now" shows an hour earlier
// than the phone's own clock. Settings › General says why.
//
// - `sweepNow()` for everything that deletes for good (disappearing messages
//   that are due, view-once messages nobody opened, notes out of the trash,
//   old rotating keys, old seen-ids): the earlier of the two clocks above,
//   which never runs back (shared/src/clock.ts `SafeTime`). What is shown
//   goes by `clockNow()`: a message past its time is hidden at once, and
//   deleted when both clocks say so.
//
// The server is trusted with the time for signing, as it always was: it is
// the one that accepts or refuses a timestamp. It can't read or forge anything
// with it, and by itself it can't make this device delete anything early:
// that takes the device's own clock too. Old rotating keys are only deleted
// right after the inbox accepted a connect, a few days' worth at a time
// (keys.ts `prune`).

import { CLOCK_HEADER, CLOCK_STEP_MS, CLOCK_TELL_MS, ClockEstimate, Holds, Refusals, SafeTime, scopeOf, serverTime } from '@cha7/shared';
import { diag } from './diag.ts';

const est = new ClockEstimate();
const listeners = new Set<() => void>();

/** Now, by the server's clock as well as this device knows it (ms). */
export const clockNow = (): number => Date.now() + est.offset;
/** What is added to the device clock (ms; 0: the clock is right, or nothing is known). */
export const clockOffset = (): number => est.offset;
/** The server's time was read since the app started. */
export const clockKnown = (): boolean => est.known;
/** How far the device clock is off, if that is worth telling the person (else 0). Above 0: the clock is slow. */
export const clockTell = (): number => (Math.abs(est.offset) >= CLOCK_TELL_MS ? est.offset : 0);

const safe = new SafeTime();
/** Now, for deleting things for good: the earlier of the device clock and `clockNow()`, never running back. */
export const sweepNow = (): number => safe.now(Date.now(), clockNow(), est.known);
/** The highest time `sweepNow` handed out, remembered from last time (kv "clockHigh"). */
export const sweepRestore = (mark: unknown): void => safe.restore(mark);
/** That time, if it is worth saving again; else null. */
export const sweepDump = (): number | null => safe.dump();

/** The correction remembered from last time (kv "clockOffset"): used until the server's time is read again. */
export function clockRestore(offset: unknown): void {
  if (typeof offset !== 'number' || est.known) return;
  est.restore(offset);
  if (est.offset) diag(`clock: starting with the remembered correction of ${secs(est.offset)}`);
}

/** Called when the correction changes, when the app stops or starts asking a server that refuses it, and when a wait the server asked for begins or ends. */
export function onClock(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const tell = () => {
  for (const fn of listeners) fn();
};

const secs = (ms: number) => `${ms > 0 ? '+' : ''}${Math.round(ms / 1000)} s`;

/**
 * The server's time from one answer (`sent`, `got`: the device clock when the
 * request left and when the answer came). `sure`: the server said the
 * timestamp was wrong. Returns true if the correction changed.
 */
export function noteTime(server: number | null, sent: number, got: number, sure = false): boolean {
  if (server === null) return false;
  const before = est.offset;
  if (!est.add(server, sent, got, sure)) return false;
  diag(`clock: device clock is ${secs(-est.offset)} off, correcting (was ${secs(before)})`);
  tell();
  return true;
}

/** The same, from a fetch answer's headers (`Cha7-Now`, else `Date`). */
export function noteReply(res: Response, sent: number, got: number): boolean {
  return noteTime(serverTime(res.headers), sent, got, res.status === 401 && res.headers.has(CLOCK_HEADER));
}

let syncing: Promise<boolean> | null = null;
const SYNC_TIMEOUT_MS = 8_000;

/**
 * Asks the server what time it is, the cheapest way: /version.json is a
 * plain file, so this costs no Function request (web/public/_routes.json).
 * The service worker leaves it alone, and it is never taken from a cache.
 * Resolves true if an answer came (the server can be reached). One at a time.
 */
export function syncClock(): Promise<boolean> {
  syncing ??= (async () => {
    // A request that hangs (a phone just waking up) must not hold up what waits for this.
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), SYNC_TIMEOUT_MS);
    try {
      const sent = Date.now();
      const res = await fetch(`/version.json?t=${sent}`, { cache: 'no-store', signal: stop.signal });
      const got = Date.now();
      noteReply(res, sent, got);
      return serverTime(res.headers) !== null;
    } catch {
      return false; // offline: nothing to compare with
    } finally {
      clearTimeout(timer);
      syncing = null;
    }
  })();
  return syncing;
}

// ---------- Told to wait ----------

/**
 * Until when the server asked this device to leave an inbox or an action
 * alone (shared/src/wait.ts). A request for one of those is not sent.
 */
const holds = new Holds();
/** What was last handed out for saving (see `heldDump`). */
let heldSaved = '{}';

/** Thrown for a request that was not sent: the server asked to wait, until `until` (the device clock). */
export class HeldError extends Error {
  readonly until: number;
  constructor(until: number) {
    super(heldText(until));
    this.until = until;
  }
}

/** "14:32" on this device's clock (with the day, if that is not today). */
function heldTime(until: number): string {
  const d = new Date(until);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${time} (${d.toLocaleDateString([], { weekday: 'short' })})`;
}

/** What the person is told about a wait. */
export const heldText = (until: number): string => `The server asked this device to wait until ${heldTime(until)}.`;

/** Until when requests to `url`'s inbox or action are held back by themselves (0: they aren't, or a person's try is open). */
export function heldUntil(url: string): number {
  const scope = scopeOf(url);
  const now = Date.now();
  return scope && holds.wait(scope, now) > 0 ? holds.until(scope, now) : 0;
}

/** The same, whether or not a person's try is open: for what the person is told. */
export function heldTill(url: string): number {
  const scope = scopeOf(url);
  return scope ? holds.until(scope, Date.now()) : 0;
}

/**
 * A person did something that needs `url`'s inbox or action (sent to them,
 * came back to the app, tapped "Try again"): the next request there goes,
 * once, if the last try is a minute old. True if a try was opened.
 */
export function resumeHeld(url: string, why: string): boolean {
  const scope = scopeOf(url);
  if (!scope || !holds.resume(scope, Date.now())) return false;
  diag(`wait: one try may go (${why})`);
  return true;
}

/**
 * A request to `url` is about to go another way than `heldFetch` (the inbox's
 * WebSocket). 0: go (a person's try, if that is why, is used up now). Else:
 * don't, it is held until then.
 */
export function heldGo(url: string): number {
  const scope = scopeOf(url);
  const now = Date.now();
  return !scope || holds.pass(scope, now) ? 0 : holds.until(scope, now);
}

/** The server said to wait in another way than an HTTP answer (a WebSocket close 1013 `wait N`). Returns until when. */
export function holdFor(url: string, seconds: number): number {
  const scope = scopeOf(url);
  if (!scope) return 0;
  const until = holds.hold(scope, seconds, Date.now());
  diag(`wait: told to wait ${Math.round(seconds)} s`);
  tell();
  return until;
}

/** The server took this device again (the inbox said hello): a wait there was is over. */
export function heldOver(url: string): void {
  const scope = scopeOf(url);
  if (scope && holds.clear(scope)) tell();
}

/** The waits worth keeping over a reload (kv "holds"), or null if nothing changed since the last call. */
export function heldDump(): Record<string, [number, number]> | null {
  const d = holds.dump(Date.now());
  const s = JSON.stringify(d);
  if (s === heldSaved) return null;
  heldSaved = s;
  return d;
}

/** The waits remembered from last time. */
export function heldRestore(saved: unknown): void {
  holds.restore(saved, Date.now());
  heldSaved = JSON.stringify(holds.dump(Date.now()));
}

/**
 * fetch for /inbox/* and /api/*. A target the server asked to leave alone is
 * not asked: HeldError, no request. `person`: someone is waiting for this
 * very request (a tap, not a retry the app makes by itself), so it may go
 * once a minute all the same; the answer says whether the wait is over.
 * The answer's `Retry-After` starts (or renews) a wait; one without ends it.
 */
export async function heldFetch(url: string, init?: RequestInit, person = false): Promise<Response> {
  const scope = scopeOf(url);
  if (!scope) return fetch(url, init);
  const now = Date.now();
  if (person) holds.resume(scope, now);
  if (!holds.pass(scope, now)) throw new HeldError(holds.until(scope, now));
  const res = await fetch(url, init);
  const was = holds.until(scope, Date.now());
  const until = holds.note(scope, res.headers, Date.now());
  if (until) diag(`wait: ${res.status}, told to wait ${Math.round((until - Date.now()) / 1000)} s`);
  if (until || was) tell();
  return res;
}

// ---------- Signed requests ----------

/**
 * 401s in a row for requests this device signed, each already signed again
 * with the server's time: the server does not take this device's signature
 * (shared/src/clock.ts `Refusals`). After five, requests marked `gated` are
 * not sent for 15 minutes, or until a person does something.
 */
export const signedRefusals = new Refusals();

/** A person asked for one more try (see `resumeSigned`). */
let granted = false;

/** Thrown for a `gated` request that was not sent: the server keeps refusing this device. */
export class RefusedError extends Error {
  constructor() {
    super("The server keeps refusing this device. cha7 tries again by itself later.");
  }
}

/** A person did something (came back, sent, tapped "Try again"): requests may be tried again. */
export function resumeSigned(why: string): void {
  if (!signedRefusals.resume(Date.now())) return;
  granted = true;
  diag(`refused: a signed request may be tried again (${why})`);
}

/**
 * A request with a timestamp in its signature. `make(ts)` builds it for that
 * time. Its answer tells the server's time; a 401 that turns out to come from
 * a wrong clock is signed again with the right time, once. So a wrong clock
 * costs one extra request, one time, not a refusal for ever.
 *
 * `gated`: a request the app makes by itself, again and again (key lookups
 * and files of the outbox). Not sent (RefusedError) while the server keeps
 * refusing this device, nor (HeldError) while the server asked to wait. One
 * that is not gated is a person's: it gets one try a minute during a wait.
 */
export async function signedFetch(make: (ts: number) => { url: string; init?: RequestInit }, gated = false): Promise<Response> {
  if (gated && signedRefusals.stopped) {
    const now = Date.now();
    if (signedRefusals.wait(now) > 0 && !granted) throw new RefusedError();
    granted = false;
    signedRefusals.trying(now);
    diag('refused: trying one signed request again');
  }
  for (let again = false; ; again = true) {
    const used = est.offset;
    const sent = Date.now();
    const { url, init } = make(sent + used);
    const res = await heldFetch(url, init, !gated);
    noteReply(res, sent, Date.now());
    if (res.status !== 401) {
      if (signedRefusals.ok()) {
        diag('refused: a signed request was accepted again');
        tell();
      }
      return res;
    }
    if (!again && Math.abs(est.offset - used) >= CLOCK_STEP_MS) {
      diag('clock: refused with the old time, signing again');
      continue;
    }
    const gaveUp = signedRefusals.refused(Date.now());
    diag(`refused: 401 for a signed request (${signedRefusals.n} in a row)${gaveUp ? ', giving up for 15 min' : ''}`);
    if (gaveUp) tell();
    return res;
  }
}
