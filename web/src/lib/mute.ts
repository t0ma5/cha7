// Muting a chat for a time: the choices, and whether a chat is muted now.
// The end stays on the chat's row and is compared with the clock wherever it
// matters. Nothing is written when it passes: a write at that moment could
// meet a message coming in, and lose its unread count. Pure, so node can
// test it. Kept on this device only, as mute always was.

import { DEFAULT_HOUR, dayAt, toMinute, whenText } from './remind.ts';

const HOUR = 3600_000;

/** What of a chat's row says that it is muted. */
export type MuteRow = { muted?: boolean; mutedUntil?: number };

/** Is this chat muted at `now`? Without an end: until it is unmuted by hand. */
export const isMuted = (c: MuteRow, now: number): boolean => !!c.muted && (!c.mutedUntil || c.mutedUntil > now);

/** The row's two fields for "muted until `until`" (0: always), or for not muted. */
export const muteFields = (muted: boolean, until = 0): MuteRow => (muted ? { muted: true, ...(until ? { mutedUntil: until } : {}) } : { muted: false });

/** One choice of the sheet. `until` 0: always. */
export interface MuteChoice {
  key: 'hour' | 'hours' | 'morning' | 'always';
  label: string;
  until: number;
}

/** Before this hour it is still last night: "until the morning" is today's. */
const NIGHT_UNTIL_HOUR = 5;

/** What "Mute" offers. */
export function muteChoices(now: number): MuteChoice[] {
  const night = new Date(now).getHours() < NIGHT_UNTIL_HOUR;
  return [
    { key: 'hour', label: 'For 1 hour', until: toMinute(now + HOUR) },
    { key: 'hours', label: 'For 8 hours', until: toMinute(now + 8 * HOUR) },
    { key: 'morning', label: `Until ${night ? 'this morning' : 'tomorrow'}, ${DEFAULT_HOUR}:00`, until: dayAt(now, night ? 0 : 1, DEFAULT_HOUR) },
    { key: 'always', label: 'Always', until: 0 },
  ];
}

/** The end of a choice that was picked now. (The sheet may have been open for hours, on a phone that slept.) */
export const muteUntil = (key: MuteChoice['key'], now: number): number => muteChoices(now).find((x) => x.key === key)?.until ?? 0;

/** An end within a sentence: "today, 18:00", "tomorrow, 9:00", "Fri 25 Dec, 9:00". */
export const untilText = (until: number, now: number): string => whenText(until, now).replace(/^(Today|Tomorrow)/, (w) => w.toLowerCase());

/** "Muted until tomorrow, 9:00", "Muted"; '' when it is not muted now. */
export function muteText(c: MuteRow, now: number): string {
  if (!isMuted(c, now)) return '';
  return c.mutedUntil ? `Muted until ${untilText(c.mutedUntil, now)}` : 'Muted';
}

/** The end of a mute from a backup: a time, or none. */
export const cleanUntil = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.floor(x) : 0);
