// Starred messages: which messages can carry a star. Pure, so the web app,
// the terminal client and the database's index all go by the one rule, and
// node can test it. A star is this device's own: nothing of it is sent.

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
