// Consecutive-message grouping for the chat log.
//
// A run is a stretch of messages from the same side, sent within a short
// window, on the same day, none of them deleted. Runs get tighter spacing,
// joined corners and one timestamp at the end, instead of repeating the whole
// footer under every bubble. Pure, so it can be tested in node.

/** Messages further apart than this start a new visual block. */
export const GROUP_WINDOW_MS = 3 * 60_000;

/** `from`: in a group chat, who sent a received message. `sys`: a line about the group, never part of a run. */
export type Groupable = { out: boolean; ts: number; deleted?: boolean; from?: string; sys?: unknown };

/** True when `b` visually continues the run started by `a`. */
export function sameRun(a: Groupable | undefined, b: Groupable | undefined): boolean {
  if (!a || !b) return false;
  if (a.out !== b.out || a.deleted || b.deleted) return false;
  // In a group chat a run is one member's messages; a line about the group breaks it.
  if (a.sys || b.sys || (a.from ?? '') !== (b.from ?? '')) return false;
  const gap = b.ts - a.ts;
  if (gap < 0 || gap > GROUP_WINDOW_MS) return false;
  // A date separator always starts a new block, even at 23:59 -> 00:01.
  return new Date(a.ts).toDateString() === new Date(b.ts).toDateString();
}

/** True when the message at `i` is the first of its run. */
export function runStart(list: readonly Groupable[], i: number): boolean {
  return i === 0 || !sameRun(list[i - 1], list[i]);
}

/** True when the message at `i` is the last of its run. */
export function runEnd(list: readonly Groupable[], i: number): boolean {
  return i === list.length - 1 || !sameRun(list[i], list[i + 1]);
}
