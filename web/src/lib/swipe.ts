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
 * Desktop: a double-click with the mouse on a message, mine or theirs, starts
 * a reply (what Reply in the menu does). Only on the bubble's background: a
 * double-click on the text selects the word, as in any page (`textAtPoint`).
 * Not on what has a click of its own: links, buttons (the photo, play, speed,
 * a quote), spoilers, the audio controls, fields, the menu. The closed bubble
 * of a view-once message is a button too, but it counts as the bubble (`.once`).
 */
export const DBL_NO_REPLY = 'a, button:not(.once), [role="button"], input, textarea, select, audio, video, img, .menu';

/** What a double-click needs to know of the message: is it gone (deleted, a system line), can I write in this chat. */
export type DblAllowed = { deleted: boolean; canReply: boolean };

/**
 * Does a double-click start a reply? `pointer`: the kind of pointer that
 * pressed the bubble last. `onText`: the click was on a letter (the browser
 * selects the word; no reply).
 */
export function dblReply(pointer: string, selecting: boolean, allowed: DblAllowed, onText = false): boolean {
  return pointer === 'mouse' && !selecting && !onText && !allowed.deleted && allowed.canReply;
}

type RectLike = { left: number; right: number; top: number; bottom: number };

/** Is the point inside one of the boxes? An empty box (a line break) holds nothing. */
export function inRects(x: number, y: number, rects: Iterable<RectLike>): boolean {
  for (const r of rects) if (r.right > r.left && r.bottom > r.top && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
  return false;
}

/** The little of a text node, a document and a selection that `textAtPoint` uses (so the test can stand in for them). */
type TextLike = { nodeType: number; data?: string; parentElement: { closest(sel: string): unknown } | null };
type RangeLike = { setStart(n: never, o: number): void; setEnd(n: never, o: number): void; getClientRects(): Iterable<RectLike> };
export type CaretDoc = {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: unknown; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => { startContainer: unknown; startOffset: number } | null;
  createRange(): RangeLike;
};
export type SelectionLike = { isCollapsed: boolean; rangeCount: number; getRangeAt(i: number): { getClientRects(): Iterable<RectLike> } } | null | undefined;

/**
 * Is the point on a letter inside `within`? Asked of the browser: the caret
 * position under the point (caretPositionFromPoint: Firefox, and the newer
 * Chrome and Safari; caretRangeFromPoint: the older ones), then whether the
 * point lies in the box of the character before or after that caret. So the
 * empty rest of a line, the padding and the space around the time are not
 * text, though the caret lands in a text node there too. Text that can't be
 * selected (`unselectable`: a spoiler's cover) and the label of a button are
 * not text either. Without either API: what the double-click itself selected
 * (`sel`), if the point is in it.
 */
export function textAtPoint(
  doc: CaretDoc,
  x: number,
  y: number,
  within: { contains(n: never): boolean },
  unselectable: (el: never) => boolean = () => false,
  sel?: SelectionLike,
): boolean {
  let node: unknown;
  let offset = 0;
  if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    node = p?.offsetNode;
    offset = p?.offset ?? 0;
  } else if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y);
    node = r?.startContainer;
    offset = r?.startOffset ?? 0;
  } else {
    return !!sel && !sel.isCollapsed && sel.rangeCount > 0 && inRects(x, y, sel.getRangeAt(0).getClientRects());
  }
  const t = node as TextLike | null | undefined;
  if (!t || t.nodeType !== 3 || typeof t.data !== 'string' || !within.contains(t as never)) return false;
  const el = t.parentElement;
  if (!el || el.closest('button, [role="button"]') || unselectable(el as never)) return false;
  const range = doc.createRange();
  // The caret sits between two characters: the point is on the one before or the one after, or on neither.
  for (const from of [offset - 1, offset]) {
    if (from < 0 || from + 1 > t.data.length) continue;
    range.setStart(t as never, from);
    range.setEnd(t as never, from + 1);
    if (inRects(x, y, range.getClientRects())) return true;
  }
  return false;
}
