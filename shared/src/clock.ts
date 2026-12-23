// A device clock that is wrong, and what to do about it.
//
// Every signed request carries a timestamp, and the server refuses one that
// is more than 2 minutes off (AUTH_SKEW_MS). A phone whose clock was set by
// hand (a flight one time zone east, "automatic time" off) is an hour off:
// without help, nothing it signs is ever accepted.
//
// So the app learns the server's time from the answers it gets anyway: the
// HTTP `Date` header (whole seconds: plenty for a 2 minute window), the
// `Cha7-Now` header on a refused timestamp, the `now` of the inbox's hello.
// It keeps the difference and signs with the device clock plus that.
//
// Here: the pure half (reading an answer's time, the estimate, when to stop
// asking a server that keeps refusing). No network, no storage: unit-tested
// (scripts/clock-test.ts). The app's half is web/src/lib/clock.ts.

/** On a 401 for a timestamp outside the window: the server's time, in ms. */
export const CLOCK_HEADER = 'Cha7-Now';

/** An answer that took longer than this says too little about the time. */
export const CLOCK_MAX_TRIP_MS = 10_000;
/**
 * The correction changes only when the estimate moved this far. So a clock
 * that is right (within 5 s) is never corrected at all, and the seconds the
 * `Date` header rounds away never make the app's time jump back and forth.
 */
export const CLOCK_STEP_MS = 5_000;
/** From here on the app tells the person that the clock is off. */
export const CLOCK_TELL_MS = 60_000;
/** A difference of more than this can't be a clock: the answer is ignored (10 years). */
const CLOCK_ABSURD_MS = 10 * 365 * 86_400_000;

/**
 * The server's time in an answer's headers, in ms; null if it has none.
 * `Cha7-Now` is exact. `Date` is cut to the second, so half a second is added.
 */
export function serverTime(headers: { get(name: string): string | null }): number | null {
  const exact = headers.get(CLOCK_HEADER);
  if (exact && /^\d{1,16}$/.test(exact)) return Number(exact);
  const date = Date.parse(headers.get('Date') ?? '');
  return Number.isFinite(date) ? date + 500 : null;
}

/**
 * How far the device clock is behind the server's (negative: ahead), from
 * answers. One answer is enough to start. After that a new value counts once
 * two of the last three answers agree on it: a single odd answer changes
 * nothing. `sure`: the server itself said the
 * timestamp was wrong and gave its time, so this value replaces the others.
 */
export class ClockEstimate {
  private samples: number[] = [];
  /** The correction in use (ms to add to the device clock). */
  offset = 0;
  /** An answer was read since the app started (the correction is not just the one remembered). */
  known = false;

  /** Starts from the correction remembered from last time, until an answer says otherwise. */
  restore(offset: number): void {
    if (!this.known && Number.isFinite(offset) && Math.abs(offset) < CLOCK_ABSURD_MS) this.offset = Math.round(offset);
  }

  /**
   * One answer: the server's time `server`, the device clock when the request
   * left (`sent`) and when the answer came (`got`). Returns true if the
   * correction changed.
   */
  add(server: number, sent: number, got: number, sure = false): boolean {
    const trip = got - sent;
    // (A trip below zero: the device clock was set while the request was out.)
    if (!Number.isFinite(server) || trip < 0 || trip > CLOCK_MAX_TRIP_MS) return false;
    const sample = Math.round(server - (sent + got) / 2);
    if (Math.abs(sample) > CLOCK_ABSURD_MS) return false;
    this.samples = sure ? [sample] : [...this.samples, sample].slice(-3);
    this.known = true;
    // The first answer counts as it is. Later ones need another of the last
    // three to agree (also right after the clock was set: the second answer).
    const s = this.samples;
    if (s.length > 1 && !s.slice(0, -1).some((x) => Math.abs(x - sample) < CLOCK_STEP_MS)) return false;
    if (Math.abs(sample - this.offset) < CLOCK_STEP_MS) return false;
    // Within the step of "right": no correction at all.
    this.offset = Math.abs(sample) < CLOCK_STEP_MS ? 0 : sample;
    return true;
  }
}

// ---------- The time for deleting ----------

/** The mark is saved again once it moved this far (not on every sweep). */
export const SAFE_SAVE_STEP_MS = 10 * 60_000;

/**
 * The time by which this device deletes things for good (a disappearing
 * message that is due, a view-once message nobody opened, a note out of the
 * trash, old rotating keys, old seen-ids). Signing needs the server's time,
 * whatever it says. Deleting can't be taken back, so it goes by the EARLIER
 * of the two clocks: the device's own and the one corrected by the server.
 * Nothing is deleted before both say its time has come. So neither a server
 * that names a time far ahead nor a device clock set ahead deletes anything
 * early by itself.
 *
 * And it never runs back: the highest time handed out so far is remembered
 * (`mark`, kept over restarts by the app). A clock that is set back, or a
 * server that names a time long past, does not keep anything alive that was
 * due. The mark only rises from a time the server's clock stood behind too
 * (`known`: an answer was read since the app started). It is taken back in
 * one case: both clocks agree with each other (within a minute) on an
 * earlier time, so it was the mark that was wrong.
 *
 * The price: on a device whose own clock is behind, things go that much
 * later than on the other side (they are hidden in time, by the corrected
 * clock; only the deleting waits).
 */
export class SafeTime {
  /** The highest time handed out (0: none yet). */
  mark = 0;
  private saved = 0;

  /** The mark remembered from last time. */
  restore(mark: unknown): void {
    if (typeof mark !== 'number' || !Number.isFinite(mark) || mark <= 0) return;
    this.mark = Math.max(this.mark, Math.floor(mark));
    this.saved = this.mark;
  }

  /** `device`: the device clock. `corrected`: with the server's correction. `known`: the server's time was read since the app started. */
  now(device: number, corrected: number, known: boolean): number {
    const lo = Math.min(device, corrected);
    if (!Number.isFinite(lo)) return this.mark;
    if (lo >= this.mark) {
      if (known) this.mark = lo;
      return lo;
    }
    if (known && Math.abs(device - corrected) < CLOCK_TELL_MS) this.mark = lo;
    return this.mark;
  }

  /** The mark, if it is worth saving again (it moved ten minutes on, or was taken back); else null. */
  dump(): number | null {
    if (this.mark === this.saved || (this.mark > this.saved && this.mark - this.saved < SAFE_SAVE_STEP_MS)) return null;
    this.saved = this.mark;
    return this.mark;
  }
}

/** "about 1 hour", "12 min": how far off, for the notice. */
export function clockOffText(offset: number): string {
  const min = Math.round(Math.abs(offset) / 60_000);
  if (min < 90) return `${Math.max(1, min)} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`;
}

// ---------- Giving up instead of looping ----------

/** Refusals in a row after which the app stops trying by itself. */
export const REFUSALS_MAX = 5;
/** Then it tries once by itself this often. */
export const GIVE_UP_MS = 15 * 60_000;
/** A person coming back to the app makes it try again, if the last try is at least this old. */
export const RESUME_AFTER_MS = 60_000;
/** Coming to the front or back online forces a new connect at most this often. */
export const POKE_MIN_MS = 30_000;

/**
 * Counts answers that say "not you" (401, 403, or a connect the server
 * turned away) in a row. After REFUSALS_MAX of them the app stops trying by
 * itself: a server that refuses this device five times will refuse it the
 * sixth time too, and every try costs a request. It tries again once every
 * GIVE_UP_MS, and when a person does something (`resume`). Each of those
 * tries is one try: refused again, it waits again. An accepted one starts
 * the count from zero.
 *
 * Times are the device clock (Date.now()): only how long ago matters. A
 * clock set back in between counts as "long ago", never as "wait an hour".
 */
export class Refusals {
  /** Refusals in a row. */
  n = 0;
  /** When the app gave up (0: it hasn't). */
  private gaveUpAt = 0;
  /** When the last try after giving up was let through. */
  private triedAt = 0;
  // Plain fields (no parameter properties): the unit tests load this file with Node's type stripping.
  readonly max: number;

  constructor(max: number = REFUSALS_MAX) {
    this.max = max;
  }

  get stopped(): boolean {
    return this.gaveUpAt > 0;
  }

  /** One more refusal. Returns true if this one made the app give up. */
  refused(now: number): boolean {
    this.n++;
    if (this.gaveUpAt) {
      // The one try after giving up was refused too: wait the long time again.
      this.gaveUpAt = now;
      return false;
    }
    if (this.n < this.max) return false;
    this.gaveUpAt = now;
    this.triedAt = now;
    return true;
  }

  /** Accepted. Returns true if the app had given up before. */
  ok(): boolean {
    const was = this.gaveUpAt > 0;
    this.n = 0;
    this.gaveUpAt = 0;
    this.triedAt = 0;
    return was;
  }

  /** How long until the app may try by itself (0: now). */
  wait(now: number): number {
    if (!this.gaveUpAt) return 0;
    const since = now - this.gaveUpAt;
    return since < 0 || since >= GIVE_UP_MS ? 0 : GIVE_UP_MS - since;
  }

  /** A try goes out now (by itself after the long wait, or after `resume`): the long wait starts again. */
  trying(now: number): void {
    if (!this.gaveUpAt) return;
    this.triedAt = now;
    this.gaveUpAt = now;
  }

  /**
   * A person is here (the app came to the front, they tapped "Try again",
   * they sent something). True: try once now. False: the last try was a
   * moment ago, or nothing was given up.
   */
  resume(now: number): boolean {
    if (!this.gaveUpAt) return false;
    const since = now - this.triedAt;
    if (since >= 0 && since < RESUME_AFTER_MS) return false;
    this.triedAt = now;
    return true;
  }
}

/**
 * Lets something through at most once per `every` ms (a forced reconnect when
 * the app comes to the front: a phone can fire "visible" and "online" many
 * times in a row). Device clock; a clock set back lets the next one through.
 */
export class Pace {
  private last = 0;
  readonly every: number;

  constructor(every: number = POKE_MIN_MS) {
    this.every = every;
  }

  /** How long until the next one may go (0: now). */
  wait(now: number): number {
    if (!this.last) return 0;
    const since = now - this.last;
    return since < 0 || since >= this.every ? 0 : this.every - since;
  }

  /** True (and counted) if one may go now. */
  go(now: number): boolean {
    if (this.wait(now) > 0) return false;
    this.last = now;
    return true;
  }
}
