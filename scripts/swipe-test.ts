// Unit test for web/src/lib/swipe.ts. Run: node scripts/swipe-test.ts

import {
  SWIPE_DELETE_TRIGGER,
  SWIPE_SLOP,
  SWIPE_TRIGGER,
  swipeAction,
  swipeArmed,
  swipeAxis,
  swipeClamp,
  type SwipeAllowed,
} from '../web/src/lib/swipe.ts';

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

console.log(failures === 0 ? '\nAll swipe checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
