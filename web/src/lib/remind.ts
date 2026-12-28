// "Remind me" and "Send later": the times the sheet offers, the limits, how a
// time is written, and the typed form in Notes (`remind me … in 8 days`).
// Pure (no storage, no network; the clock is handed in), so it can be tested
// in node. Days and hours are the device's own (local time): "Fri 9:00" is
// 9:00 where I am when I set it.

import { LATER_MIN_AHEAD_MS, LATER_PEER_MAX_MS, LATER_SELF_MAX_MS } from '@cha7/shared';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A day without a time is this hour. */
export const DEFAULT_HOUR = 9;
/** "This evening". */
export const EVENING_HOUR = 18;
/** Offered only before this hour. */
const EVENING_UNTIL_HOUR = 17;

export const REMIND_TOO_FAR = 'Up to 4 weeks ahead.';
export const LATER_TOO_FAR = 'Up to 7 days ahead.';
export const NEEDS_CONNECTION = 'Needs a connection.';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** One choice of the sheet. */
export interface Preset {
  key: 'hour' | 'evening' | 'tomorrow' | 'week';
  label: string;
  at: number;
}

/** Local day `days` after the day of `now`, at `hour`:`minute`. (Built from the calendar, so a clock change in between is no matter.) */
export function dayAt(now: number, days: number, hour: number, minute = 0): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, hour, minute, 0, 0).getTime();
}

/** The whole minute a time falls in. */
export const toMinute = (at: number): number => Math.floor(at / MIN) * MIN;

/** The latest time a reminder may be set for, to the minute. */
export const remindMax = (now: number): number => toMinute(now + LATER_SELF_MAX_MS);
/** The latest time a message may be scheduled for (the key it is sealed to may allow a little less). */
export const laterMax = (now: number): number => toMinute(now + LATER_PEER_MAX_MS);
/** The soonest: the next whole minute that is far enough ahead for the inbox. */
export const soonest = (now: number): number => toMinute(now + LATER_MIN_AHEAD_MS) + MIN;

/** May a reminder be set for `at`? At least a minute ahead, at most 4 weeks. */
export const remindOk = (at: number, now: number): boolean => Number.isFinite(at) && at >= now + LATER_MIN_AHEAD_MS && at <= now + LATER_SELF_MAX_MS;
/** May a message be scheduled for `at`? At least a minute ahead, at most 7 days. */
export const laterOk = (at: number, now: number): boolean => Number.isFinite(at) && at >= now + LATER_MIN_AHEAD_MS && at <= now + LATER_PEER_MAX_MS;

/** Days from today's (local) Monday-to-Sunday position to the next Monday: 1 to 7. */
function toNextMonday(now: number): number {
  const wd = new Date(now).getDay(); // 0 = Sunday
  return ((8 - wd) % 7) || 7;
}

/** What the "Remind me" sheet offers. */
export function remindPresets(now: number): Preset[] {
  const out: Preset[] = [{ key: 'hour', label: 'In 1 hour', at: toMinute(now + HOUR) }];
  if (new Date(now).getHours() < EVENING_UNTIL_HOUR) out.push({ key: 'evening', label: `This evening, ${EVENING_HOUR}:00`, at: dayAt(now, 0, EVENING_HOUR) });
  out.push({ key: 'tomorrow', label: `Tomorrow, ${DEFAULT_HOUR}:00`, at: dayAt(now, 1, DEFAULT_HOUR) });
  out.push({ key: 'week', label: `Next week (Mon, ${DEFAULT_HOUR}:00)`, at: dayAt(now, toNextMonday(now), DEFAULT_HOUR) });
  return out;
}

/** What the "Send later" sheet offers. */
export function laterPresets(now: number): Preset[] {
  return [
    { key: 'hour', label: 'In 1 hour', at: toMinute(now + HOUR) },
    { key: 'tomorrow', label: `Tomorrow, ${DEFAULT_HOUR}:00`, at: dayAt(now, 1, DEFAULT_HOUR) },
  ];
}

/**
 * The second the envelope is really due: 0 to 59 random seconds into the
 * minute I picked, so the push does not leave on the full minute. A time
 * that is not a full minute (typed as "in 8 days": that long from now)
 * stays as it is. Never past `max` (the limit to the millisecond).
 */
export function withSeconds(at: number, max: number, rnd: () => number = Math.random): number {
  return Math.min(at % MIN ? at : at + Math.floor(rnd() * 60) * 1000, max);
}

const two = (n: number): string => String(n).padStart(2, '0');

/** "Fri 25 Dec, 9:00"; "Today, 18:00" and "Tomorrow, 9:00" for those two days; the year only when it is another one. */
export function whenText(at: number, now: number): string {
  const d = new Date(at);
  const time = `${d.getHours()}:${two(d.getMinutes())}`;
  if (dayAt(at, 0, 0) === dayAt(now, 0, 0)) return `Today, ${time}`;
  if (dayAt(at, 0, 0) === dayAt(now, 1, 0)) return `Tomorrow, ${time}`;
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year}, ${time}`;
}

/** The days the picker offers: today and the days after it, up to the day of `max`. */
export function pickDays(now: number, max: number): { at: number; label: string }[] {
  const out: { at: number; label: string }[] = [];
  for (let i = 0; i < 60; i++) {
    const at = dayAt(now, i, 0);
    if (at > max) break;
    const d = new Date(at);
    out.push({ at, label: i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}` });
  }
  return out;
}

// ---------- The typed form in Notes ----------
//
// A note whose first line starts with "remind me" and has a time right after
// that or at its end. English only, on purpose narrow: what is not understood
// is a plain note, and the chip above the message box shows what was.

/** What the typed form says: a time, or one past the 4 weeks. */
export type Typed = { at: number } | { far: true };

const UNITS: Record<string, number> = {
  m: MIN, min: MIN, mins: MIN, minute: MIN, minutes: MIN,
  h: HOUR, hr: HOUR, hrs: HOUR, hour: HOUR, hours: HOUR,
  d: DAY, day: DAY, days: DAY,
  w: 7 * DAY, week: 7 * DAY, weeks: 7 * DAY,
};
const WEEKDAYS: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
const MONTH_NAMES: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

const IN_RE = /^in (\d{1,3}) ?([a-z]+)$/;
const TIME_RE = /^(\d{1,2})(?::(\d{2}))? ?(am|pm)?$/;
const DOT_DATE_RE = /^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})?$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const NAME_DATE_RE = /^(\d{1,2})\.? ([a-z]+)$/;

/** A time of day: [hour, minute], or null. "9" alone is none (it needs ":00", "am" or "pm"). */
function timeOf(s: string): [number, number] | null {
  const m = TIME_RE.exec(s);
  if (!m || (m[2] === undefined && m[3] === undefined)) return null;
  let h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3] === 'pm' ? 12 : 0);
  }
  return h <= 23 && min <= 59 ? [h, min] : null;
}

/** A real calendar day (31.02. is none): its local midnight, or null. */
function dateOf(y: number, mo: number, d: number): number | null {
  const t = new Date(y, mo, d, 0, 0, 0, 0);
  return t.getFullYear() === y && t.getMonth() === mo && t.getDate() === d ? t.getTime() : null;
}

/** A day: its local midnight; null if it is none. A date without a year is its next time (today counts). */
function dayOf(s: string, now: number): number | null {
  const today = dayAt(now, 0, 0);
  if (s === 'today') return today;
  if (s === 'tomorrow') return dayAt(now, 1, 0);
  if (s in WEEKDAYS) {
    const ahead = (WEEKDAYS[s] - new Date(now).getDay() + 7) % 7 || 7; // the same weekday: a week from now
    return dayAt(now, ahead, 0);
  }
  const year = new Date(now).getFullYear();
  const next = (mo: number, d: number): number | null => {
    const t = dateOf(year, mo, d);
    return t !== null && t >= today ? t : dateOf(year + 1, mo, d);
  };
  let m = ISO_DATE_RE.exec(s);
  if (m) return dateOf(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = DOT_DATE_RE.exec(s);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]) - 1;
    if (m[3] === undefined) return next(mo, d);
    return dateOf(m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]), mo, d);
  }
  m = NAME_DATE_RE.exec(s);
  if (m && m[2] in MONTH_NAMES) return next(MONTH_NAMES[m[2]], Number(m[1]));
  return null;
}

/** Local midnight `day`, at `h`:`min`. */
function at(day: number, h: number, min: number): number {
  const d = new Date(day);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, min, 0, 0).getTime();
}

/** A whole time expression ("in 8 days", "fri 9:00", "24.12. 9am", "tomorrow"): its moment, or null. */
function whenOf(expr: string, now: number): number | null {
  const s = expr.toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const rel = IN_RE.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const unit = UNITS[rel[2]];
    return unit && n > 0 ? now + n * unit : null;
  }
  // A day, a time, or both in either order; "on" and "at" may stand before them.
  const words = s.split(' ').filter((w) => w !== 'on' && w !== 'at');
  if (!words.length || words.length > 5) return null;
  for (let cut = words.length; cut >= 0; cut--) {
    for (const dayFirst of [true, false]) {
      const a = words.slice(0, cut).join(' ');
      const b = words.slice(cut).join(' ');
      const dayText = dayFirst ? a : b;
      const timeText = dayFirst ? b : a;
      const day = dayText ? dayOf(dayText, now) : null;
      const time = timeText ? timeOf(timeText) : null;
      if ((dayText && day === null) || (timeText && !time)) continue;
      if (day !== null) return at(day, time ? time[0] : DEFAULT_HOUR, time ? time[1] : 0);
      if (time) {
        // A time alone: today, or tomorrow if that hour is over.
        const today = at(dayAt(now, 0, 0), time[0], time[1]);
        return today > now ? today : at(dayAt(now, 1, 0), time[0], time[1]);
      }
    }
  }
  return null;
}

/**
 * A time typed by itself ("18:00", "tomorrow 9:00", "in 2 hours", also "2h"),
 * for the terminal client's /later and /remind: its moment, or null when it
 * is not understood as a whole. It may lie in the past or too far ahead.
 */
export function parseWhen(expr: string, now: number): number | null {
  const s = expr.trim();
  if (!s || s.length > 60) return null;
  return whenOf(s, now) ?? (/^\d/.test(s) ? whenOf(`in ${s}`, now) : null);
}

/**
 * The reminder a note's text asks for, or null (a plain note). Only the
 * first line counts; it must start with "remind me" and carry the time right
 * after that or at its end. A time in the past, `in 0 days`, a day that does
 * not exist or a line with code in it is a plain note. Past 4 weeks: `far`.
 */
export function parseRemind(text: string, now: number): Typed | null {
  const line = text.split('\n', 1)[0].trim();
  if (line.includes('`')) return null;
  const lead = /^remind me\b[\s,:]*/i.exec(line);
  // (A line separator in the middle of the line: not a reminder, as before.)
  if (!lead || /[\r\u2028\u2029]/.test(line.slice(lead[0].length))) return null;
  const words = line.slice(lead[0].length).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  let found: number | null = null;
  // A number right next to the run belongs to it ("tomorrow 25:00"): then the run was not understood as a whole.
  const loose = (w: string | undefined) => w === undefined || !/^\d/.test(w);
  // The longest run of words that is a time: at the start, else at the end.
  for (let n = Math.min(6, words.length); n >= 1 && found === null; n--) {
    if (loose(words[n])) found = whenOf(words.slice(0, n).join(' '), now);
  }
  for (let n = Math.min(6, words.length); n >= 1 && found === null; n--) {
    if (loose(words[words.length - n - 1])) found = whenOf(words.slice(words.length - n).join(' '), now);
  }
  if (found === null || found < now + LATER_MIN_AHEAD_MS) return null;
  return found > now + LATER_SELF_MAX_MS ? { far: true } : { at: found };
}
