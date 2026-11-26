// Swipe actions on a message bubble.
//
// Horizontal drags only: the vertical axis belongs to the chat log, so the
// gesture never fights scrolling. The component owns the DOM and the pointer
// capture; this module is the pure decision table, so it can be tested in node
// (see scripts/swipe-test.ts).
//
// The table doesn't look at what kind of message it is: a photo, audio or
// file message swipes like a text one (edit on mine = edit its caption).

export type SwipeAction = 'edit' | 'delete' | 'reply';

/** Movement below this is a tap, not a drag. Same slop on both axes. */
export const SWIPE_SLOP = 8;
/** Distance a bubble must travel before its action is armed. */
export const SWIPE_TRIGGER = 56;
/** Deleting is destructive and local-only (no undo), so it needs a longer pull. */
export const SWIPE_DELETE_TRIGGER = 104;

/**
 * A touch that starts on one of these never becomes a swipe: they have a drag
 * or a long-press of their own (the audio seek bar is an `input`, links, text
 * fields), or sit outside the bubble's gesture (the message menu and its
 * button). Other buttons in a bubble only take taps (a photo, play / pause,
 * the speed button, a quote), so a swipe may start on them: photo, audio and
 * file messages swipe like text ones.
 */
export const SWIPE_NO_START = 'a, input, textarea, select, audio, video, pre, .menu, .more';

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

/**
 * Desktop: a double-click with the mouse on someone else's message starts a
 * reply (what a swipe right does on a touch screen). Not on what has a click
 * of its own: links, buttons (the photo, play, speed, a quote), the audio
 * controls, fields, the menu. The closed bubble of a view-once message is a
 * button too, but it counts as the bubble (`.once`).
 */
export const DBL_NO_REPLY = 'a, button:not(.once), [role="button"], input, textarea, select, audio, video, img, .menu';

/** Does a double-click start a reply? `pointer`: the kind of pointer that pressed the bubble last. */
export function dblReply(pointer: string, selecting: boolean, allowed: SwipeAllowed): boolean {
  return pointer === 'mouse' && !selecting && !allowed.deleted && !allowed.out && allowed.canReply;
}
