// Starred messages: which messages can carry a star. Pure, so the web app,
// the terminal client and the database's index all go by the one rule, and
// node can test it. A star is mine alone: it follows to my other devices
// (a `star` payload, shared/src/payload.ts), and nobody else learns of it.

/** What of a message the rule looks at. */
export type StarRow = { deleted?: unknown; sys?: unknown; once?: unknown; trash?: unknown; rmd?: unknown };

/**
 * Can this message be starred? Not a deleted one (nothing is left of it), not
 * a line about the chat itself, not a view-once message (it is meant to go),
 * not a note in the trash, and not a reminder that arrived (it is no message
 * of the chat). A message that stops being one of these loses its place in
 * the starred list with it (db.ts keeps the index by this rule).
 */
export function canStar(m: StarRow): boolean {
  return !m.deleted && !m.sys && !m.once && !m.trash && !m.rmd;
}

/** What of a message the stars look at. */
export type StarState = StarRow & { starred?: boolean; starAt?: number };

/** kv: this device told my other devices the stars it had from before stars were synced (once per device). */
export const STARS_TOLD_KEY = 'starsTold';

/**
 * The time a star from before stars were synced goes out under: the oldest
 * there is. So it stars a message nobody has chosen about since (every
 * device ends with the stars of all), and loses against any choice made
 * since, wherever and whenever that was.
 */
export const OLD_STAR_AT = 1;

/**
 * A star choice (mine here, or one made on another device of mine) meets a
 * row: the row as it is to be written, or undefined when nothing changes.
 * The newest choice wins by its time, never one from this device's future
 * (`now`); two at the same time: the star wins, on every device alike. The
 * same choice again changes nothing. An unstarred row keeps the time of
 * that choice (`starAt` without `starred`), so an older star that arrives
 * late does not come back. What can't be starred gets no star.
 */
export function applyStar<M extends StarState>(row: M, on: boolean, at: number, now: number): M | undefined {
  const when = Math.min(at, now);
  const had = row.starAt ?? 0;
  const is = !!row.starred;
  if (when < had || (when === had && (is || !on))) return undefined;
  if (on && !canStar(row)) return undefined;
  // The same choice, newer: only its time is kept, so an older one in between still loses.
  const { starred: _s, starAt: _a, ...rest } = row;
  return { ...rest, ...(on ? { starred: true } : {}), starAt: when } as M;
}
