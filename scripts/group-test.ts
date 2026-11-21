// Unit test for web/src/lib/group.ts. Run: node scripts/group-test.ts

import { GROUP_WINDOW_MS, runEnd, runStart, sameRun } from '../web/src/lib/group.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const base = new Date(2026, 0, 5, 12, 0, 0).getTime();
const at = (minutes: number, out = false, deleted = false) => ({ out, ts: base + minutes * 60_000, deleted });

check('a missing side never joins', !sameRun(undefined, at(0)));
check('a missing side never joins (right)', !sameRun(at(0), undefined));
check('two messages a minute apart join', sameRun(at(0), at(1)));
check('the same timestamp joins', sameRun(at(0), at(0)));
check('exactly the window joins', sameRun(at(0), at(GROUP_WINDOW_MS / 60_000)));
check('one ms past the window does not', !sameRun(at(0), { out: false, ts: base + GROUP_WINDOW_MS + 1 }));
check('opposite sides do not join', !sameRun(at(0, false), at(1, true)));
check('my own messages join', sameRun(at(0, true), at(1, true)));
check('a deleted message does not join', !sameRun(at(0), at(1, false, true)));
check('a deleted message does not join (left)', !sameRun(at(0, false, true), at(1)));
check('out-of-order timestamps do not join', !sameRun(at(2), at(1)));

// A midnight boundary starts a new block even two minutes apart.
const late = new Date(2026, 0, 5, 23, 59, 0).getTime();
const early = new Date(2026, 0, 6, 0, 1, 0).getTime();
check('a date change does not join', !sameRun({ out: false, ts: late }, { out: false, ts: early }));

// runStart / runEnd over a list: two from them, then two from me.
const list = [at(0), at(1), at(2, true), at(3, true)];
check('runStart marks the first message', runStart(list, 0));
check('runStart skips the middle of a run', !runStart(list, 1));
check('runStart marks a sender change', runStart(list, 2));
check('runEnd skips the middle of a run', !runEnd(list, 0));
check('runEnd marks the end of a run', runEnd(list, 1));
check('runEnd marks the last message', runEnd(list, 3));
check('a single message is both ends', runStart([at(0)], 0) && runEnd([at(0)], 0));

// In a two-message run, one side of each bubble stays joined.
check('a two-run: first ends, second starts', !runEnd(list, 2) && !runStart(list, 3));
check('a two-run: separator between it seen', runEnd(list, 1) && runStart(list, 2));

// Deleted messages split runs on both sides of the hole.
const holed = [at(0), at(1, false, true), at(2)];
check('a deleted hole starts a run', runStart(holed, 1) && runStart(holed, 2));
check('a deleted hole ends a run', runEnd(holed, 0) && runEnd(holed, 1));

// Group chats: a run is one member's messages, and a line about the group breaks it.
const by = (min: number, from: string) => ({ out: false, ts: base + min * 60_000, from });
check('two members in a row are two runs', !sameRun(by(0, 'ann'), by(1, 'bo')) && sameRun(by(0, 'ann'), by(1, 'ann')));
check('a line about the group is never part of a run', !sameRun(by(0, 'ann'), { ...by(1, 'ann'), sys: { t: 'leave' } }));

console.log(failures === 0 ? '\nAll group checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
