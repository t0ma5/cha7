// Swipe actions on a message bubble.
//
// Horizontal drags only: the vertical axis belongs to the chat log, so the
// gesture never fights scrolling. The component owns the DOM and the pointer
// capture; this module is the pure decision table, so it can be tested in node
// (see scripts/swipe-test.ts).

export type SwipeAction = 'edit' | 'delete' | 'reply';

/** Movement below this is a tap, not a drag. Same slop on both axes. */
export const SWIPE_SLOP = 8;
/** Distance a bubble must travel before its action is armed. */
export const SWIPE_TRIGGER = 56;
/** Deleting is destructive and local-only (no undo), so it needs a longer pull. */
export const SWIPE_DELETE_TRIGGER = 104;

/** What the bubble is allowed to do, derived from the message and contact. */
export type SwipeAllowed = {
  out: boolean;
  deleted: boolean;
  canEdit: boolean;
  canReply: boolean;
};

/**
 * Axis lock: `0` still undecided, `1` horizontal (we handle it), `-1` vertical
 * (give the gesture back to the scroller). A clear diagonal is enough to lock.
 */
export function swipeAxis(dx: number, dy: number): 0 | 1 | -1 {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < SWIPE_SLOP && ay < SWIPE_SLOP) return 0;
  return ax > ay ? 1 : -1;
}

/**
 * The action a drag of `dx` would perform right now, or null when that
 * direction does nothing (swipe left on a received message, swipe right when
 * editing is not allowed).
 */
export function swipeAction(dx: number, ctx: SwipeAllowed): SwipeAction | null {
  if (ctx.deleted) return null;
  if (dx > 0) {
    if (ctx.out) return ctx.canEdit ? 'edit' : null;
    return ctx.canReply ? 'reply' : null;
  }
  if (dx < 0) return ctx.out ? 'delete' : null;
  return null;
}

/** Distance that commits `action`. */
export function swipeThreshold(action: SwipeAction): number {
  return action === 'delete' ? SWIPE_DELETE_TRIGGER : SWIPE_TRIGGER;
}

/** True while the bubble has travelled far enough to commit `action` on release. */
export function swipeArmed(dx: number, action: SwipeAction | null): boolean {
  return action !== null && Math.abs(dx) >= swipeThreshold(action);
}

/** Caps the visual travel so the bubble cannot be dragged off the row. */
export function swipeClamp(dx: number, action: SwipeAction): number {
  const limit = swipeThreshold(action) + 32;
  return Math.sign(dx) * Math.min(Math.abs(dx), limit);
}
