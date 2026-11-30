// Unit test for web/src/lib/swipe.ts. Run: node scripts/swipe-test.ts

import {
  DBL_NO_REPLY,
  dblReply,
  inRects,
  textAtPoint,
  type CaretDoc,
  SWIPE_DELETE_TRIGGER,
  SWIPE_NO_START,
  SWIPE_SLOP,
  SWIPE_TRIGGER,
  swipeAction,
  swipeArmed,
  swipeAxis,
  swipeClamp,
  type SwipeAllowed,
} from '../web/src/lib/swipe.ts';
import { menuMove } from '../web/src/lib/focus.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const mine = (patch: Partial<SwipeAllowed> = {}): SwipeAllowed => ({
  out: true,
  deleted: false,
  canEdit: true,
  canReply: false,
  ...patch,
});
const theirs = (patch: Partial<SwipeAllowed> = {}): SwipeAllowed => ({
  out: false,
  deleted: false,
  canEdit: false,
  canReply: true,
  ...patch,
});

// Axis lock
check('a tap stays undecided', swipeAxis(2, 3) === 0);
check('a clear horizontal drag locks horizontal', swipeAxis(30, 10) === 1);
check('a clear vertical drag locks vertical', swipeAxis(10, 30) === -1);
check('a diagonal drag gives the axis to the larger move', swipeAxis(-20, 25) === -1 && swipeAxis(25, -20) === 1);
check('the slop is symmetric', swipeAxis(SWIPE_SLOP - 1, 0) === 0 && swipeAxis(SWIPE_SLOP + 1, 0) === 1);

// Own messages: right = edit, left = delete for me
check('own message swiped right edits', swipeAction(40, mine()) === 'edit');
check('own message swiped left deletes for me', swipeAction(-40, mine()) === 'delete');
check('own message swiped right outside the edit window does nothing', swipeAction(40, mine({ canEdit: false })) === null);
check('a deleted message ignores both directions', swipeAction(40, mine({ deleted: true })) === null && swipeAction(-40, mine({ deleted: true })) === null);
check('no movement is not an action', swipeAction(0, mine()) === null && swipeAction(0, theirs()) === null);

// Received messages: right = quote reply, left = nothing
check('received message swiped right quotes', swipeAction(40, theirs()) === 'reply');
check('received message swiped left does nothing', swipeAction(-40, theirs()) === null);
check('replying is blocked when the contact is blocked', swipeAction(40, theirs({ canReply: false })) === null);

// Photo, audio and file messages: the same table (the caller passes canEdit /
// canReply; a media message's caption can be edited like a text).
check('own media swiped right edits its caption', swipeAction(40, mine({ canEdit: true })) === 'edit');
check('own media past the edit window does nothing on a right swipe', swipeAction(40, mine({ canEdit: false })) === null);
check("someone else's media swiped right quotes", swipeAction(40, theirs()) === 'reply');
// Where a swipe may not start (a CSS selector the component matches the touch against).
{
  const no = SWIPE_NO_START.split(',').map((x) => x.trim());
  check('no swipe starts on the audio seek bar, a link or a text field', ['input', 'a', 'textarea'].every((x) => no.includes(x)));
  check('a swipe may start on a photo or a play button', !no.includes('button') && !no.includes('img'));
}

// Arming and thresholds
check('short drags do not arm', !swipeArmed(SWIPE_TRIGGER - 1, 'edit') && !swipeArmed(-(SWIPE_DELETE_TRIGGER - 1), 'delete'));
check('a full drag arms edit and reply', swipeArmed(SWIPE_TRIGGER, 'edit') && swipeArmed(SWIPE_TRIGGER, 'reply'));
check('delete needs a longer pull than edit', SWIPE_DELETE_TRIGGER > SWIPE_TRIGGER);
check('a delete-length pull does not arm delete early', !swipeArmed(SWIPE_DELETE_TRIGGER - 1, 'delete') && swipeArmed(-SWIPE_DELETE_TRIGGER, 'delete'));
check('nothing arms without an action', !swipeArmed(500, null));

// Visual cap
check('travel is capped past the threshold', swipeClamp(500, 'edit') === SWIPE_TRIGGER + 32);
check('travel keeps its direction', swipeClamp(-500, 'delete') === -(SWIPE_DELETE_TRIGGER + 32));
check('small travel is untouched', swipeClamp(12, 'reply') === 12);

// Message menu keys (web/src/lib/focus.ts): six reactions in a row, then four items.
{
  const row = {};
  const menu = [row, row, row, row, row, row, null, null, null, null];
  check('menu: Right moves along the reaction row', menuMove('ArrowRight', 0, menu) === 1 && menuMove('ArrowRight', 4, menu) === 5);
  check('menu: Right wraps at the end of the row', menuMove('ArrowRight', 5, menu) === 0);
  check('menu: Left moves back and wraps', menuMove('ArrowLeft', 3, menu) === 2 && menuMove('ArrowLeft', 0, menu) === 5);
  check('menu: Left / Right do nothing on a plain item', menuMove('ArrowLeft', 7, menu) === -1 && menuMove('ArrowRight', 7, menu) === -1);
  check('menu: Down leaves the row from any reaction', menuMove('ArrowDown', 0, menu) === 6 && menuMove('ArrowDown', 3, menu) === 6);
  check('menu: Up from the row wraps to the last item', menuMove('ArrowUp', 2, menu) === 9);
  check('menu: Up into the row lands on its first reaction', menuMove('ArrowUp', 6, menu) === 0);
  check('menu: Down from the last item wraps into the row', menuMove('ArrowDown', 9, menu) === 0);
  check('menu: Up / Down between plain items', menuMove('ArrowDown', 6, menu) === 7 && menuMove('ArrowUp', 8, menu) === 7);
  check('menu: Home and End', menuMove('Home', 4, menu) === 0 && menuMove('End', 4, menu) === 9);
  check('menu: nothing focused yet', menuMove('ArrowDown', -1, menu) === 0 && menuMove('ArrowUp', -1, menu) === 9);
  check('menu: other keys and an empty menu do nothing', menuMove('a', 0, menu) === -1 && menuMove('ArrowDown', 0, []) === -1);
  const plain = [null, null, null];
  check('menu: without a row the arrows walk and wrap', menuMove('ArrowDown', 2, plain) === 0 && menuMove('ArrowUp', 0, plain) === 2);
  check('menu: a row alone stays put on Up / Down', menuMove('ArrowDown', 1, [row, row]) === 1);
}

// ---------- desktop: double-click replies ----------
check('double-click with the mouse on their message replies', dblReply('mouse', false, theirs()));
check('not with touch or a pen (swipe and long-press there)', !dblReply('touch', false, theirs()) && !dblReply('pen', false, theirs()) && !dblReply('', false, theirs()));
check('on my own message too', dblReply('mouse', false, { deleted: false, canReply: true }));
check('not on the text: the word is selected instead', !dblReply('mouse', false, theirs(), true) && dblReply('mouse', false, theirs(), false));
check('not on a deleted message', !dblReply('mouse', false, theirs({ deleted: true })));
check('not while selecting messages', !dblReply('mouse', true, theirs()));
check('not when replying is off (blocked, left the group)', !dblReply('mouse', false, theirs({ canReply: false })));
check('not on links, buttons, the photo, audio or fields', ['a', 'button:not(.once)', 'img', 'audio', 'input', 'textarea', '.menu'].every((x) => DBL_NO_REPLY.split(', ').includes(x)));
check('a view-once bubble counts as the bubble', !DBL_NO_REPLY.split(', ').includes('button'));
check('spoilers (role=button) and media controls never reply', ['[role="button"]', 'video', 'select'].every((x) => DBL_NO_REPLY.split(', ').includes(x)));

// ---------- double-click: on the text, or on the bubble's background? ----------
{
  const box = (left: number, top: number, w = 10, h = 20) => ({ left, top, right: left + w, bottom: top + h });
  check('a point in a box, on its edge, outside it', inRects(5, 5, [box(0, 0)]) && inRects(10, 20, [box(0, 0)]) && !inRects(11, 5, [box(0, 0)]) && !inRects(5, 21, [box(0, 0)]));
  check('an empty box (a line break) holds nothing; any of several boxes counts', !inRects(0, 5, [box(0, 0, 0)]) && inRects(25, 5, [box(0, 0), box(20, 0)]) && !inRects(5, 5, []));

  // A fake page: "hello" on one line, each letter 10 px wide and 20 high, starting at x = 100. The bubble is wider.
  const el = (inButton = false) => ({ closest: (_: string) => (inButton ? {} : null) });
  const text = { nodeType: 3, data: 'hello', parentElement: el() };
  const inBtn = { nodeType: 3, data: 'hello', parentElement: el(true) };
  const bubble = { contains: (n: unknown) => n === text || n === inBtn };
  const caretAt = (x: number) => Math.max(0, Math.min(5, Math.round((x - 100) / 10)));
  const range = () => {
    let a = 0;
    let b = 0;
    return { setStart: (_: never, o: number) => void (a = o), setEnd: (_: never, o: number) => void (b = o), getClientRects: () => [{ left: 100 + a * 10, right: 100 + b * 10, top: 0, bottom: 20 }] };
  };
  const firefox = (node: unknown = text): CaretDoc => ({ caretPositionFromPoint: (x) => ({ offsetNode: node, offset: caretAt(x) }), createRange: range });
  const safari = (node: unknown = text): CaretDoc => ({ caretRangeFromPoint: (x) => ({ startContainer: node, startOffset: caretAt(x) }), createRange: range });
  for (const [name, doc] of [['caretPositionFromPoint', firefox()], ['caretRangeFromPoint', safari()]] as const) {
    check(`${name}: on a letter (its left half, its right half, the first, the last)`, [112, 118, 101, 149].every((x) => textAtPoint(doc, x, 10, bubble)));
    check(`${name}: the empty rest of the line, the padding before it, above and below are background`, !textAtPoint(doc, 180, 10, bubble) && !textAtPoint(doc, 90, 10, bubble) && !textAtPoint(doc, 120, 30, bubble) && !textAtPoint(doc, 120, -4, bubble));
  }
  check('the caret in an element, not in text (a photo, the gap between rows): background', !textAtPoint(firefox({ nodeType: 1, parentElement: null }), 120, 10, bubble) && !textAtPoint({ caretPositionFromPoint: () => null, createRange: range }, 120, 10, bubble));
  check("text of another bubble: not this one's", !textAtPoint(firefox(), 120, 10, { contains: () => false }));
  check("text that can't be selected and a button's label: background", !textAtPoint(firefox(), 120, 10, bubble, () => true) && !textAtPoint(safari(inBtn), 120, 10, bubble));
  const old: CaretDoc = { createRange: range };
  const selected = { isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ getClientRects: () => [box(100, 0, 50)] }) };
  check('neither API: the word the double-click selected, if the point is in it', textAtPoint(old, 120, 10, bubble, undefined, selected) && !textAtPoint(old, 180, 10, bubble, undefined, selected) && !textAtPoint(old, 120, 10, bubble, undefined, { ...selected, isCollapsed: true }) && !textAtPoint(old, 120, 10, bubble));
}

console.log(failures === 0 ? '\nAll swipe checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
