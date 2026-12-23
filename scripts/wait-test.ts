// Unit test for shared/src/wait.ts (the server tells an app to wait: reading
// the wait from an answer or a close, and `Holds`, which keeps a target alone
// until then) and for web/src/lib/clock.ts `heldFetch` (a held request is not
// sent). No server: fetch and the device clock are stand-ins.
// Run: node scripts/wait-test.ts

import {
  Holds, WAIT_AUTH_S, WAIT_CLOSE, WAIT_HEADER, WAIT_JITTER_MAX_MS, WAIT_KEEP_MS, WAIT_MAX_S, WAIT_RESUME_MS, closeWait, retryAfter, scopeOf, untilMidnight, untilNextMinute,
  waitReason,
  REGISTRY_SIGNED_BLOCK, REGISTRY_SIGNED_PER_DAY, REGISTRY_SIGNED_PER_MINUTE, signedAdd, signedOver, signedStart,
} from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const pub = 'iqfe_1cXrlbplbPKGt7Ib1mhE8ocdp9cNhCztgIm6TA';
const other = 'Zqfe_1cXrlbplbPKGt7Ib1mhE8ocdp9cNhCztgIm6TA';
const headers = (h: Record<string, string>) => new Headers(h);

// ---------- what a wait is for ----------
check('scope: every request to one inbox is one target', new Set([`/inbox/${pub}/send`, `/inbox/${pub}/key`, `/inbox/${pub}/blob/${'a'.repeat(22)}/0?n=1`, `/inbox/${pub}/ws?ts=1`, `/inbox/${pub}/lock`, `/inbox/${pub}`].map(scopeOf)).size === 1);
check('scope: ...named by its key', scopeOf(`/inbox/${pub}/send`) === `/inbox/${pub}`);
check('scope: another inbox is another target', scopeOf(`/inbox/${other}/send`) !== scopeOf(`/inbox/${pub}/send`));
check('scope: an action of the registry, without its query', scopeOf('/api/pkget?id=abc') === '/api/pkget' && scopeOf('/api/join') === '/api/join');
check('scope: a whole address works too', scopeOf(`https://cha7.example/inbox/${pub}/send`) === `/inbox/${pub}` && scopeOf(`wss://cha7.example/inbox/${pub}/ws?ts=1`) === `/inbox/${pub}`);
check('scope: plain files and junk have none', scopeOf('/version.json?t=1') === null && scopeOf('/inbox/short/send') === null && scopeOf('/apix/join') === null && scopeOf(`/inbox/${pub}x/send`) === null && scopeOf('') === null);

// ---------- reading a wait ----------
check('header: seconds', retryAfter(headers({ [WAIT_HEADER]: '37' })) === 37 && retryAfter(headers({ 'retry-after': ' 900 ' })) === 900);
check('header: none, or not seconds -> no wait', retryAfter(headers({})) === null && retryAfter(headers({ [WAIT_HEADER]: 'Wed, 21 Oct 2026 07:28:00 GMT' })) === null && retryAfter(headers({ [WAIT_HEADER]: '-5' })) === null && retryAfter(headers({ [WAIT_HEADER]: '1.5' })) === null);
check('header: at least 1 s', retryAfter(headers({ [WAIT_HEADER]: '0' })) === 1);
check('header: at most 25 hours, whatever a server says', retryAfter(headers({ [WAIT_HEADER]: '999999999' })) === WAIT_MAX_S && WAIT_MAX_S === 25 * 3600);
check('header: a number too long to be seconds is no wait', retryAfter(headers({ [WAIT_HEADER]: '9'.repeat(12) })) === null);
check('close: 1013 "wait N"', closeWait(1013, 'wait 42') === 42 && WAIT_CLOSE === 1013 && closeWait(1013, waitReason(41.2)) === 42);
check('close: 1013 without a reason (Cloudflare) -> no wait', closeWait(1013, '') === null && closeWait(1013, 'daily limit') === null && closeWait(1013, 'wait soon') === null && closeWait(1013, 'wait 5 s') === null);
check('close: another code -> no wait', closeWait(1000, 'wait 42') === null && closeWait(4001, 'wait 42') === null);
check('close: clamped like a header', closeWait(1013, 'wait 0') === 1 && closeWait(1013, 'wait 99999999') === WAIT_MAX_S);

// ---------- the server's side: how long ----------
{
  const noon = Date.UTC(2026, 11, 10, 12, 0, 0);
  check('to midnight: from noon, 12 hours', untilMidnight(noon) === 12 * 3600);
  check('to midnight: one second before -> 1 s', untilMidnight(noon + 12 * HOUR - 1000) === 1 && untilMidnight(noon + 12 * HOUR - 1) === 1);
  check('to midnight: at 00:00 sharp, the whole day (the limit was hit today)', untilMidnight(noon + 12 * HOUR) === 86_400);
  check('to the next minute: 20 s in -> 40 s', untilNextMinute(noon + 20_000) === 40 && untilNextMinute(noon + 59_999) === 1 && untilNextMinute(noon) === 60);
  check('a bad signature: 15 minutes', WAIT_AUTH_S === 900);
}

// ---------- holds ----------
const A = `/inbox/${pub}`;
const B = `/inbox/${other}`;
{
  const h = new Holds(() => 0); // no extra seconds
  let t = 1_000_000;
  check('holds: nothing held -> go', h.wait(A, t) === 0 && h.pass(A, t) && h.until(A, t) === 0);
  check('holds: an answer with a wait holds its target', h.note(A, headers({ [WAIT_HEADER]: '600' }), t) === t + 600_000 && h.wait(A, t) === 600_000 && !h.pass(A, t));
  check('holds: ...and no other', h.wait(B, t) === 0 && h.pass(B, t) && h.wait('/api/join', t) === 0);
  check('holds: it counts down', h.wait(A, t + 100_000) === 500_000 && h.until(A, t + 100_000) === t + 600_000);
  check('holds: a person right away: not yet (the refused request was the last try)', !h.resume(A, t + 5000) && !h.resume(A, t + WAIT_RESUME_MS - 1) && !h.pass(A, t + 5000));
  t += WAIT_RESUME_MS;
  check('holds: a person a minute later: one try', h.resume(A, t) && h.wait(A, t) === 0 && h.until(A, t) > 0);
  check('holds: asked twice before it went: still one try', h.resume(A, t + 5) && h.pass(A, t + 10) && !h.pass(A, t + 11) && h.wait(A, t + 11) > 0);
  check('holds: ...and not a second one for a minute', !h.resume(A, t + 1000) && !h.resume(A, t + WAIT_RESUME_MS - 1) && h.resume(A, t + WAIT_RESUME_MS));
  // That try was answered with a wait again: held again, from now.
  t += WAIT_RESUME_MS;
  check('holds: the try refused too: the new wait counts', h.pass(A, t) && h.note(A, headers({ [WAIT_HEADER]: '300' }), t) === t + 300_000 && !h.pass(A, t) && !h.resume(A, t + 10));
  // Accepted: over.
  t += WAIT_RESUME_MS;
  check('holds: an answer without a wait ends it', h.resume(A, t) && h.pass(A, t) && h.note(A, headers({}), t) === 0 && h.wait(A, t) === 0 && h.pass(A, t) && h.pass(A, t));
  check('holds: a person with nothing held: nothing to open', !h.resume(A, t));
  h.hold(A, 30, t);
  check('holds: over when its time is', h.wait(A, t + 29_999) === 1 && h.wait(A, t + 30_000) === 0 && h.pass(A, t + 30_000) && h.until(A, t + 30_000) === 0);
  h.hold(A, 30, t);
  check('holds: clear ends it (the inbox said hello)', h.clear(A) && !h.clear(A) && h.pass(A, t));
}
{
  // Limits on what a server can ask for.
  const h = new Holds(() => 0);
  const t = 5 * DAY;
  check('holds: at most 25 hours', h.hold(A, 10 * 24 * 3600, t) === t + WAIT_MAX_S * 1000);
  check('holds: at least 1 s', h.hold(B, 0, t) === t + 1000 && h.hold(B, -5, t) === t + 1000 && h.hold(B, NaN, t) === t + 1000);
  // The device clock is set back (or forward) while something is held: never "wait a week".
  h.hold(A, 3600, t);
  check('holds: clock set back -> over', h.wait(A, t - HOUR) === 0 && h.pass(A, t - HOUR));
  h.hold(A, 3600, t);
  check('holds: clock set forward -> over', h.wait(A, t + 2 * HOUR) === 0);
}
{
  // The extra seconds: up to 5%, at most 5 minutes; so not every app comes back at 00:00:00.
  const t = 7 * DAY;
  const most = new Holds(() => 1);
  check('jitter: 5% on a short wait', most.hold(A, 60, t) === t + 63_000);
  check('jitter: at most 5 minutes on a long one', most.hold(A, 12 * 3600, t) === t + 12 * HOUR + WAIT_JITTER_MAX_MS && WAIT_JITTER_MAX_MS === 300_000);
  check('jitter: a wait of 25 hours with its extra is still a wait', most.hold(A, WAIT_MAX_S, t) === t + WAIT_MAX_S * 1000 + WAIT_JITTER_MAX_MS && most.wait(A, t) > 0);
  const real = new Holds();
  const ends = new Set<number>();
  let ok = true;
  for (let i = 0; i < 200; i++) {
    const u = real.hold(`/api/x${'abcdefghij'[i % 10]}`, 3600, t);
    ok &&= u >= t + HOUR && u <= t + HOUR + 180_000;
    ends.add(u);
  }
  check('jitter: never earlier than asked, and spread out', ok && ends.size > 150, String(ends.size));
}
{
  // Over a reload (or to the next `cha7 send`).
  const t = 9 * DAY;
  const h = new Holds(() => 0);
  h.hold(A, 3600, t);
  h.hold(B, 60, t); // to the next minute: not worth keeping
  h.hold('/api/turn', WAIT_KEEP_MS / 1000 + 1, t);
  const saved = h.dump(t);
  check('dump: only waits of more than 2 minutes', JSON.stringify(Object.keys(saved).sort()) === JSON.stringify(['/api/turn', A].sort()) && saved[A][0] === t + HOUR && saved[A][1] === t);
  check('dump: what is over is not in it', Object.keys(h.dump(t + 2 * HOUR)).length === 0);
  const again = new Holds(() => 0);
  again.restore(JSON.parse(JSON.stringify(saved)), t + 60_000);
  check('restore: held as before', again.wait(A, t + 60_000) === HOUR - 60_000 && !again.pass(A, t + 60_000) && again.wait(B, t + 60_000) === 0);
  check('restore: a person may try once the last try is a minute old', again.resume(A, t + 60_000) && again.pass(A, t + 60_000) && !again.pass(A, t + 60_000));
  // A reload is not a new try: the last one is kept.
  const soon = new Holds(() => 0);
  soon.restore(JSON.parse(JSON.stringify(saved)), t + 30_000);
  check('restore: a reload right after a try gets no new one', !soon.resume(A, t + 30_000) && !soon.pass(A, t + 30_000) && soon.resume(A, t + 60_000));
  // The clock was set back: the last try lies in the future, so it counts as long ago.
  const back = new Holds(() => 0);
  back.restore({ [A]: [t + HOUR, t + 10 * 60_000] }, t);
  check('restore: a last try in the future does not block a person', back.resume(A, t) && back.pass(A, t));
  const late = new Holds(() => 0);
  late.restore(saved, t + 2 * HOUR);
  check('restore: what is over is dropped', late.wait(A, t + 2 * HOUR) === 0 && Object.keys(late.dump(t + 2 * HOUR)).length === 0);
  // The clock was changed while the app was closed: a wait further away than any server may ask for.
  const far = new Holds(() => 0);
  far.restore({ [A]: [t + 26 * HOUR, t], [B]: [t + 24 * HOUR, t] }, t);
  check('restore: further away than 25 hours is dropped', far.wait(A, t) === 0 && far.wait(B, t) === 24 * HOUR);
  const junk = new Holds(() => 0);
  junk.restore(
    {
      '/version.json': [t + HOUR, t],
      [`${A}/send`]: [t + HOUR, t],
      'x': [t + HOUR, t],
      [B]: 'soon',
      '/api/join': [Infinity, t],
      '/api/turn': [t + HOUR, NaN],
      '/api/pkget': t + HOUR,
      '/api/invite': [t + HOUR],
    },
    t,
  );
  junk.restore(null, t);
  junk.restore('holds', t);
  junk.restore([t + HOUR], t);
  check('restore: junk is ignored', Object.keys(junk.dump(t)).length === 0 && junk.pass(A, t) && junk.pass(B, t));
  const kept = new Holds(() => 0);
  kept.hold(A, 600, t);
  kept.restore({ [A]: [t + 5 * HOUR, t] }, t);
  check('restore: nothing is put over a wait noted since the start', kept.until(A, t) === t + 600_000);
}
{
  // What it is for: an inbox over its daily limit, asked by itself all day.
  // Before: once a minute, 1,440 requests. Now: the one that was told to wait, and one after midnight.
  const h = new Holds();
  const start = Date.UTC(2026, 11, 10, 0, 5, 0);
  const midnight = Date.UTC(2026, 11, 11, 0, 0, 0);
  let sent = 0;
  let firstAfter = 0;
  for (let now = start; now < midnight + 10 * 60_000; now += 60_000) {
    if (!h.pass(A, now)) continue;
    sent++;
    if (now < midnight) h.note(A, headers({ [WAIT_HEADER]: String(untilMidnight(now)) }), now);
    else {
      firstAfter ||= now;
      h.note(A, headers({}), now);
    }
  }
  check('a day over the limit: 1 refused request, then the first after 00:00 UTC', sent - (firstAfter ? (midnight + 10 * 60_000 - firstAfter) / 60_000 : 0) === 1 && firstAfter >= midnight && firstAfter <= midnight + 6 * 60_000, `${sent}, ${(firstAfter - midnight) / 1000} s after`);
}
{
  // Many targets: old ones make room.
  const h = new Holds(() => 0);
  const t = 11 * DAY;
  const key = (i: number) => `/inbox/${String(i).padStart(43, 'A')}`;
  for (let i = 0; i < 2500; i++) h.hold(key(i), 600, t);
  check('holds: the list stays small, the newest are held', Object.keys(h.dump(t)).length <= 2000 && h.wait(key(2499), t) === 600_000);
}

// ---------- the app's half: a held request is not sent ----------
const g = globalThis as Record<string, unknown>;
let real = Date.UTC(2026, 11, 10, 12, 0, 0);
Date.now = () => real;
const calls: string[] = [];
/** What the stand-in server answers next: a status and, maybe, a wait. */
let answer: { status: number; wait?: number } = { status: 200 };
g.fetch = async (url: string) => {
  calls.push(url);
  real += 40;
  return new Response(null, { status: answer.status, headers: answer.wait === undefined ? {} : { [WAIT_HEADER]: String(answer.wait) } });
};
const { HeldError, heldDump, heldFetch, heldGo, heldOver, heldRestore, heldText, heldTill, heldUntil, holdFor, onClock, resumeHeld, signedFetch } = await import('../web/src/lib/clock.ts');
let told = 0;
onClock(() => told++);
const send = `/inbox/${other}/send`;
const key = `/inbox/${other}/key`;
const mine = `/inbox/${pub}/ws`;
const held = async (p: Promise<unknown>) => p.then(() => 0, (e: unknown) => (e instanceof HeldError ? e.until : -1));

{
  check('app: nothing held -> sent', (await heldFetch(send)).status === 200 && calls.length === 1 && heldUntil(send) === 0 && told === 0);
  check('app: a plain file is never held', (await heldFetch('/version.json')).status === 200 && calls.length === 2);
  // Their inbox is over its daily limit.
  answer = { status: 503, wait: 3600 };
  const res = await heldFetch(send);
  const until = heldUntil(send);
  check('app: the refusal comes back as it is, and the wait is noted', res.status === 503 && calls.length === 3 && until >= real + 3600_000 - 100 && until <= real + 3600_000 + 180_000 && told === 1);
  answer = { status: 200 };
  let thrown = 0;
  for (let i = 0; i < 50; i++) thrown += (await held(heldFetch(send))) === until ? 1 : 0;
  check('app: then nothing goes to that inbox by itself (50 tries, no request)', thrown === 50 && calls.length === 3);
  check('app: ...whatever is asked of it (a key lookup of the outbox)', (await held(signedFetch(() => ({ url: key }), true))) === until && calls.length === 3);
  check('app: another inbox and the registry are not held', (await heldFetch(`/inbox/${pub}/send`)).status === 200 && (await heldFetch('/api/turn')).status === 200 && calls.length === 5);
  check('app: the error says until when', /^The server asked this device to wait until \d/.test(heldText(until)) && new HeldError(until).message === heldText(until));
  // A person sends to them: one try, a minute after the refusal at the earliest.
  check('app: a person at once: not yet', !resumeHeld(send, 'test') && (await held(heldFetch(send, undefined, true))) === until && calls.length === 5);
  real += WAIT_RESUME_MS;
  answer = { status: 503, wait: 3000 };
  check('app: a person a minute later: one request', (await heldFetch(send, undefined, true)).status === 503 && calls.length === 6);
  check('app: ...refused again: held again, also for a person', (await held(heldFetch(send, undefined, true))) > 0 && (await held(heldFetch(send))) > 0 && calls.length === 6);
  // The admin raised the limit: the next try of a person is taken, and the wait is over.
  real += WAIT_RESUME_MS;
  answer = { status: 202 };
  const before = told;
  check('app: a try that is taken ends the wait', resumeHeld(send, 'test') && heldUntil(send) === 0 && heldTill(send) > 0 && (await heldFetch(send)).status === 202 && heldTill(send) === 0 && told === before + 1);
  check('app: ...for every request', (await heldFetch(send)).status === 202 && (await heldFetch(key)).status === 202 && calls.length === 9);
  // A request of a person that is signed (an admin action): one try a minute, too.
  answer = { status: 429, wait: 7200 };
  check('app: a signed request of a person is refused with a wait', (await signedFetch(() => ({ url: '/api/turn' }))).status === 429 && calls.length === 10);
  check('app: ...and the same again at once is not sent', (await held(signedFetch(() => ({ url: '/api/turn' })))) > 0 && calls.length === 10);
  real += WAIT_RESUME_MS;
  check('app: ...a minute later it is', (await signedFetch(() => ({ url: '/api/turn' }))).status === 429 && calls.length === 11);
}
{
  // The inbox's socket: closed with 1013 "wait N", so no connect until then.
  check('app: my own inbox is free', heldGo(mine) === 0);
  const before = told;
  const until = holdFor(mine, 600);
  check('app: a close with a wait holds my inbox', until > real && heldGo(mine) === until && heldUntil(`/inbox/${pub}/send`) === until && told === before + 1);
  check('app: a person coming back at once: no connect', !resumeHeld(mine, 'test') && heldGo(mine) === until);
  real += WAIT_RESUME_MS;
  check('app: a minute later: one connect', resumeHeld(mine, 'test') && heldGo(mine) === 0 && heldGo(mine) === until);
  heldOver(mine);
  check('app: hello ends the wait', heldGo(mine) === 0 && heldTill(mine) === 0 && told === before + 2);
  heldOver(mine);
  check('app: ...and says so once', told === before + 2);
}
{
  // Over a reload: kv "holds".
  const first = heldDump();
  check('app: the long waits are handed out for saving', !!first && first['/api/turn'][0] > real && Object.keys(first).length === 1, JSON.stringify(first));
  check('app: nothing changed -> nothing to save', heldDump() === null);
  holdFor(mine, 30);
  check('app: a short wait is not saved', heldDump() === null);
  holdFor(mine, 3600);
  const second = heldDump();
  check('app: a new long one is', !!second && second[`/inbox/${pub}`][0] > real);
  heldOver(mine);
  check('app: ...and its end too', Object.keys(heldDump() ?? { x: 1 }).join() === '/api/turn');
  heldRestore({ [`/inbox/${other}`]: [real + 2 * HOUR, real], [`/inbox/${pub}`]: [real + 40 * HOUR, real], junk: 5 });
  check('app: restored: held without a request; too far away or junk: dropped', (await held(heldFetch(send))) === real + 2 * HOUR && heldGo(mine) === 0 && heldDump() === null);
}

// ---------- signed registry actions: one member's count (shared/src/protocol.ts) ----------
{
  // 12:00:00 UTC of some day.
  const T = Math.floor(1_800_000_000_000 / DAY) * DAY + 12 * HOUR;
  const today = Math.floor(T / DAY);
  check('signed: the limits are far above what the app asks for', REGISTRY_SIGNED_PER_MINUTE === 60 && REGISTRY_SIGNED_PER_DAY === 2000 && REGISTRY_SIGNED_BLOCK === 10);
  const c = signedStart(undefined, T);
  check('signed: a member seen for the first time starts at nothing', c.n === 0 && c.saved === 0 && signedOver(c, T) === '');
  const first = signedAdd(c, T);
  check('signed: the first action stores the count a block ahead', first?.day === today && first.n === REGISTRY_SIGNED_BLOCK && c.n === 1);
  const quiet: unknown[] = [];
  for (let i = 1; i < REGISTRY_SIGNED_BLOCK; i++) quiet.push(signedAdd(c, T + i));
  check('signed: the rest of the block stores nothing', quiet.every((x) => x === null) && c.n === REGISTRY_SIGNED_BLOCK);
  check('signed: the next block is stored when it starts', signedAdd(c, T + 20)?.n === 2 * REGISTRY_SIGNED_BLOCK);
  // The minute.
  const m = signedStart(undefined, T);
  for (let i = 0; i < REGISTRY_SIGNED_PER_MINUTE - 1; i++) signedAdd(m, T + i);
  check('signed: under the minute\'s limit: not refused', signedOver(m, T + 100) === '');
  signedAdd(m, T + 100);
  check('signed: at the minute\'s limit: refused for the rest of that minute', signedOver(m, T + 200) === 'minute' && signedOver(m, T + 59_999) === 'minute');
  check('signed: the next minute is open again', signedOver(m, T + 60_000) === '' && (signedAdd(m, T + 60_000), m.inMin === 1));
  // The day.
  const d = signedStart({ day: today, n: REGISTRY_SIGNED_PER_DAY - 1 }, T);
  check('signed: one under the day\'s limit: not refused', signedOver(d, T) === '');
  signedAdd(d, T);
  check('signed: at the day\'s limit: refused until the UTC day ends', signedOver(d, T + 5 * HOUR) === 'day' && signedOver(d, T + 12 * HOUR - 1) === 'day' && signedOver(d, T + 12 * HOUR) === '');
  signedAdd(d, T + 12 * HOUR);
  check('signed: a new day starts the count over, and stores it', d.n === 1 && d.day === today + 1 && d.saved === REGISTRY_SIGNED_BLOCK);
  // Out of memory in between: what was stored counts in full (never fewer than were made).
  const woke = signedStart({ day: today, n: 40 }, T);
  check('signed: after a sleep the stored count is the count', woke.n === 40 && woke.saved === 40 && signedAdd(woke, T)?.n === 40 + REGISTRY_SIGNED_BLOCK);
  check('signed: a count stored on another day is not today\'s', signedStart({ day: today - 1, n: 1999 }, T).n === 0);
  check('signed: a stored value that is no count is no count', [null, 'x', { day: today }, { day: today, n: -5 }, { day: today, n: 1.5 }, { day: today, n: '9' }].every((x) => signedStart(x, T).n === 0));
  check('signed: the day limit holds across sleeps: a block is used up per wake at most', (() => {
    let stored: unknown;
    let made = 0;
    for (let wake = 0; wake < 1000; wake++) {
      const x = signedStart(stored, T);
      if (signedOver(x, T)) break;
      const s = signedAdd(x, T);
      made++;
      if (s) stored = s;
    }
    return made === REGISTRY_SIGNED_PER_DAY / REGISTRY_SIGNED_BLOCK;
  })());
}

if (failures) {
  console.log(`${failures} wait check(s) failed.`);
  process.exit(1);
}
console.log('All wait checks passed.');
