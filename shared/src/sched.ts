// Held envelopes ("Remind me", "Send later") and the inbox alarm as a small
// scheduler. Pure: no storage, no network, no clock of its own.
//
// A held envelope is sealed and signed by the owner's app now and kept by the
// owner's own inbox until its time `at` (the envelope's `ts`). To the owner's
// own key it is a reminder: sealed to the owner's key of the delivery day, up
// to 4 weeks ahead. To someone else it is a scheduled message: sealed to a key
// their inbox hands out today, so at most about a week ahead.
//
// The inbox has one alarm and two uses for it: held envelopes and the
// retention cleanup. `schedDue` says which is due, `schedNext` when the alarm
// runs next; the cleanup's own time is kept by the inbox, so an alarm that
// comes for a held envelope never loses it.

import type { Envelope } from './protocol.ts';
import { HANDOFF_EPOCH, epochOf, rkeyExpiry } from './rkey.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** A reminder (held to myself): at most this far ahead. */
export const LATER_SELF_MAX_MS = 28 * DAY;
/** A scheduled message (held for someone else): at most this far ahead, and inside the key's time (below). */
export const LATER_PEER_MAX_MS = 7 * DAY;
/** A scheduled message leaves at least this long before the key it is sealed to expires. */
export const LATER_KEY_MARGIN_MS = 6 * 60 * MIN;
/** The soonest a held envelope may be due. */
export const LATER_MIN_AHEAD_MS = MIN;
/** The same on a local development server (DEV_MODE), so tests need not wait a minute. */
export const LATER_MIN_AHEAD_DEV_MS = 2_000;
/** Held envelopes per account: to myself, and to others. */
export const MAX_LATER_SELF = 50;
export const MAX_LATER_PEER = 20;
/** `later` frames an owner may send a minute. */
export const LATER_FRAMES_PER_MINUTE = 240;
/** A scheduled message that could not be handed over is tried again after these waits, then every hour. */
export const LATER_RETRY_STEPS_MS: readonly number[] = [1 * MIN, 5 * MIN, 15 * MIN, 60 * MIN];
/** Retries end this long before the key expires. */
export const LATER_GIVE_UP_MS = 10 * MIN;
/** The status of a scheduled message that ran out of time. */
export const LATER_TIMED_OUT = 408;
/** Due held envelopes one alarm run takes (the rest follow a second later). */
export const LATER_PER_RUN = 20;
/** The alarm never runs again sooner than this. */
export const SCHED_MIN_GAP_MS = 1_000;

/** The latest moment a message sealed to the key of epoch `k` may be scheduled for, seen from `now`. */
export function laterPeerLimit(now: number, k: number): number {
  return Math.min(now + LATER_PEER_MAX_MS, rkeyExpiry(k) - LATER_KEY_MARGIN_MS);
}

/**
 * May the inbox of `owner` hold this envelope until `at`? 0: yes. 400:
 * malformed, too soon or too far. 410: the key it is sealed to does not fit
 * the time. (The signature and the per-account limit are the caller's.)
 */
export function laterPutCheck(
  env: Pick<Envelope, 'from' | 'to' | 'ts' | 'k'>, at: number, now: number, owner: string, dev = false,
): 0 | 400 | 410 {
  if (!Number.isSafeInteger(at) || env.from !== owner || env.ts !== at) return 400;
  if (at < now + (dev ? LATER_MIN_AHEAD_DEV_MS : LATER_MIN_AHEAD_MS)) return 400;
  if (env.to === owner) {
    if (at > now + LATER_SELF_MAX_MS) return 400;
    // Sealed to my own key of the delivery day: every device of mine can work it out.
    return env.k === epochOf(at) ? 0 : 410;
  }
  if (at > now + LATER_PEER_MAX_MS) return 400;
  // A key their inbox hands out now, and still usable with room to spare at `at`.
  if (env.k <= HANDOFF_EPOCH || env.k > epochOf(now) + 1) return 410;
  return at <= rkeyExpiry(env.k) - LATER_KEY_MARGIN_MS ? 0 : 410;
}

/** Is this account at its limit? `self`: the new one is to myself. `held`: what is held now, without the one it replaces. */
export function laterFull(self: boolean, held: { self: number; peer: number }): boolean {
  return self ? held.self >= MAX_LATER_SELF : held.peer >= MAX_LATER_PEER;
}

/** What the answer of the recipient's inbox means for a scheduled message: handed over, try again, or failed for good. */
export function laterOutcome(status: number): 'done' | 'retry' | 'fail' {
  if (status === 202) return 'done';
  // Too fast, a full inbox, a busy or unreachable server: it may work later.
  if (status === 0 || status === 429 || status >= 500) return 'retry';
  return 'fail';
}

/**
 * When a scheduled message that could not be handed over is tried again.
 * `tries`: how often it failed so far (1 after the first). null: no time
 * left, the key it is sealed to (epoch `k`) expires too soon.
 */
export function laterRetryAt(tries: number, now: number, k: number): number | null {
  const step = LATER_RETRY_STEPS_MS[Math.min(Math.max(tries, 1), LATER_RETRY_STEPS_MS.length) - 1];
  const at = now + step;
  return at <= rkeyExpiry(k) - LATER_GIVE_UP_MS ? at : null;
}

// Who the alarm belongs to. While nothing is held, it is the cleanup's alone,
// as it always was: its time is the cleanup's time and nothing is written
// down (an ordinary message costs no row for this). The first held envelope
// starts "held mode": the cleanup's time is then kept by the inbox (`cl`: a
// time, or SCHED_NO_CLEANUP), because the alarm may now come for something
// else. When the last held envelope is gone, the alarm is the cleanup's again.

/** Held mode, and no cleanup is waiting. */
export const SCHED_NO_CLEANUP = 0;

/** Entering held mode: the cleanup's time is the alarm that is set now (none: no cleanup waits). */
export const schedEnter = (alarm: number | null): number => alarm ?? SCHED_NO_CLEANUP;

/**
 * Is the cleanup due at an alarm? `cl` undefined: not in held mode, so the
 * alarm is the cleanup's: yes. In held mode: only if its own time has come.
 */
export const schedCleanupDue = (cl: number | undefined, now: number): boolean => cl === undefined || (cl !== SCHED_NO_CLEANUP && cl <= now);

/** The cleanup's time as held mode keeps it: when it is due next (null: nothing to clean up). */
export const schedKeep = (next: number | null): number => next ?? SCHED_NO_CLEANUP;

/** After an alarm's work: does held mode go on? Only while a held envelope still waits (`held`: the next one's time). */
export const schedStay = (held: number | null): boolean => held !== null;

/**
 * What the alarm has to do now. `held`: when the earliest held envelope is
 * due (null: none). `cleanup`: when the cleanup is due (null: nothing to clean).
 */
export function schedDue(now: number, held: number | null, cleanup: number | null): { held: boolean; cleanup: boolean } {
  return { held: held !== null && held <= now, cleanup: cleanup !== null && cleanup <= now };
}

/**
 * When the alarm runs next: at the earlier of the two times, as they are
 * after this run's work. Never sooner than SCHED_MIN_GAP_MS from now. null:
 * nothing is waiting, no alarm is set.
 */
export function schedNext(now: number, held: number | null, cleanup: number | null): number | null {
  const next = held === null ? cleanup : cleanup === null ? held : Math.min(held, cleanup);
  return next === null ? null : Math.max(next, now + SCHED_MIN_GAP_MS);
}
