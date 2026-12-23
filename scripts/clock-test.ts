// Unit test for the clock correction and for giving up instead of looping:
// shared/src/clock.ts (the estimate, the refusal counter, the pace) and
// web/src/lib/clock.ts (signing with the corrected time, signing again after
// a refusal, not asking a server that keeps refusing). No server: fetch and
// the device clock are stand-ins. Run: node scripts/clock-test.ts

import {
  AUTH_SKEW_MS, CLOCK_HEADER, CLOCK_STEP_MS, ClockEstimate, GIVE_UP_MS, POKE_MIN_MS, Pace, REFUSALS_MAX, RESUME_AFTER_MS, Refusals, SAFE_SAVE_STEP_MS, SafeTime, clockOffText, prefilterInbox, refuse,
  serverTime,
} from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const HOUR = 3600_000;
const headers = (h: Record<string, string>) => new Headers(h);

// ---------- reading the server's time ----------
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
check('time: Cha7-Now is exact', serverTime(headers({ [CLOCK_HEADER]: String(T0 + 123) })) === T0 + 123);
check('time: Date is whole seconds, half a second is added', serverTime(headers({ Date: new Date(T0).toUTCString() })) === T0 + 500);
check('time: Cha7-Now wins over Date', serverTime(headers({ [CLOCK_HEADER]: String(T0 + 9), Date: new Date(T0 - HOUR).toUTCString() })) === T0 + 9);
check('time: no header -> none', serverTime(headers({})) === null);
check('time: junk -> none', serverTime(headers({ [CLOCK_HEADER]: 'soon', Date: 'yesterday' })) === null);
check('time: junk Cha7-Now falls back to Date', serverTime(headers({ [CLOCK_HEADER]: '-5', Date: new Date(T0).toUTCString() })) === T0 + 500);

// ---------- the estimate ----------
{
  const e = new ClockEstimate();
  check('estimate: nothing known -> no correction', e.offset === 0 && !e.known);
  // The device clock is right: answers differ by the network and the rounding of Date only.
  check('estimate: a right clock is not corrected', !e.add(T0 + 700, T0, T0 + 200) && e.offset === 0 && e.known);
  check('estimate: ...nor by a few seconds', !e.add(T0 + 4000, T0, T0 + 100) && e.offset === 0);
}
{
  // Set by hand an hour ahead (flew east, automatic time off): the server is an hour behind the device.
  const e = new ClockEstimate();
  check('estimate: the first answer is enough', e.add(T0 - HOUR + 50, T0, T0 + 100) && e.offset === -HOUR);
  check('estimate: the same again changes nothing', !e.add(T0 - HOUR + 900, T0, T0 + 100) && e.offset === -HOUR);
  check('estimate: a second of noise changes nothing', !e.add(T0 - HOUR - 1200, T0, T0 + 100) && e.offset === -HOUR);
  // One odd answer among good ones.
  check('estimate: one odd answer changes nothing', !e.add(T0 + 5 * HOUR, T0, T0 + 100) && e.offset === -HOUR);
  check('estimate: ...and the next good one keeps it', !e.add(T0 - HOUR + 50, T0, T0 + 100) && e.offset === -HOUR);
  // The person sets the clock right: the newest two agree.
  check('estimate: a new value is not taken from one answer', !e.add(T0 + 50, T0, T0 + 100) && e.offset === -HOUR);
  check('estimate: ...but from two that agree', e.add(T0 + 60, T0, T0 + 100) && e.offset === 0);
}
{
  const e = new ClockEstimate();
  e.add(T0 + 50, T0, T0 + 100);
  e.add(T0 + 50, T0, T0 + 100);
  // The server itself said the timestamp was wrong and gave its time.
  check('estimate: a refusal with the time counts at once', e.add(T0 + 2 * HOUR + 50, T0, T0 + 100, true) && e.offset === 2 * HOUR);
  check('estimate: an answer that took too long is ignored', !e.add(T0, T0, T0 + 11_000) && e.offset === 2 * HOUR);
  check('estimate: the clock set while the request was out is ignored', !e.add(T0, T0, T0 - 500) && e.offset === 2 * HOUR);
  check('estimate: an absurd time is ignored', !e.add(T0 + 20 * 365 * 86_400_000, T0, T0 + 100, true) && e.offset === 2 * HOUR);
  check('estimate: junk is ignored', !e.add(NaN, T0, T0 + 100, true) && e.offset === 2 * HOUR);
}
{
  const e = new ClockEstimate();
  e.restore(-HOUR);
  check('estimate: the remembered correction is used until an answer comes', e.offset === -HOUR && !e.known);
  check('estimate: the first answer replaces it (the clock was set right meanwhile)', e.add(T0 + 50, T0, T0 + 100) && e.offset === 0 && e.known);
  e.restore(5 * HOUR);
  check('estimate: nothing is restored over an answer', e.offset === 0);
  const f = new ClockEstimate();
  f.restore(NaN);
  f.restore(50 * 365 * 86_400_000);
  check('estimate: a junk remembered value is not used', f.offset === 0);
}
{
  // Small steps: 4 s stays uncorrected, 6 s is corrected, and it does not flap around the step.
  const e = new ClockEstimate();
  check('estimate: 4 s off is left alone', !e.add(T0 + 4000, T0, T0) && e.offset === 0);
  check('estimate: 6 s off is corrected', e.add(T0 + 6000, T0, T0) && e.offset === 6000);
  check('estimate: back to 4 s: no change (less than the step)', !e.add(T0 + 4000, T0, T0) && !e.add(T0 + 4000, T0, T0) && e.offset === 6000);
  check('estimate: step constant', CLOCK_STEP_MS === 5000);
}
{
  // The time for deleting: the earlier of the two clocks, never running back.
  const DAY = 24 * HOUR;
  const t = new SafeTime();
  check('delete time: both clocks agree -> that time', t.now(T0, T0, true) === T0 && t.mark === T0);
  check('delete time: the server names a time a year ahead -> the device clock counts', t.now(T0 + 1000, T0 + 365 * DAY, true) === T0 + 1000);
  check('delete time: the device clock is set a year ahead -> the server time counts', t.now(T0 + 365 * DAY, T0 + 2000, true) === T0 + 2000);
  check('delete time: the device clock is set back a week -> it does not run back', t.now(T0 - 7 * DAY, T0 + 3000, true) === T0 + 2000);
  check('delete time: the server names a time a week back -> it does not run back', t.now(T0 + 4000, T0 - 7 * DAY, true) === T0 + 2000);
  check('delete time: and goes on once the clocks do', t.now(T0 + HOUR, T0 + HOUR + 500, true) === T0 + HOUR);
  const u = new SafeTime();
  check('delete time: before the server was heard the mark does not rise', u.now(T0 + 30 * DAY, T0 + 30 * DAY, false) === T0 + 30 * DAY && u.mark === 0);
  check('delete time: it rises with an answer read', u.now(T0, T0 + 200, true) === T0 && u.mark === T0);
  u.restore(T0 + 90 * DAY);
  check('delete time: a remembered mark holds while the clocks disagree', u.now(T0, T0 + 2 * HOUR, true) === T0 + 90 * DAY && u.now(T0, T0, false) === T0 + 90 * DAY);
  check('delete time: both clocks agree on an earlier time -> the mark was wrong, taken back', u.now(T0 + 5000, T0 + 5200, true) === T0 + 5000 && u.mark === T0 + 5000);
  u.restore('soon');
  u.restore(-5);
  check('delete time: a junk remembered mark is not used', u.mark === T0 + 5000);
  const v = new SafeTime();
  v.now(T0, T0, true);
  check('delete time: saved once', v.dump() === T0 && v.dump() === null);
  v.now(T0 + SAFE_SAVE_STEP_MS - 1, T0 + SAFE_SAVE_STEP_MS - 1, true);
  check('delete time: not saved again for a few minutes', v.dump() === null);
  v.now(T0 + SAFE_SAVE_STEP_MS, T0 + SAFE_SAVE_STEP_MS, true);
  check('delete time: saved again ten minutes on', v.dump() === T0 + SAFE_SAVE_STEP_MS);
}
check('text: an hour', clockOffText(-HOUR) === '60 min' && clockOffText(HOUR + 20_000) === '60 min');
check('text: minutes, hours, days', clockOffText(90_000) === '2 min' && clockOffText(3 * HOUR) === '3 hours' && clockOffText(72 * HOUR) === '3 days' && clockOffText(20_000) === '1 min');

// ---------- the refusal counter ----------
{
  const r = new Refusals();
  let t = 1_000_000;
  let gave = false;
  for (let i = 1; i < REFUSALS_MAX; i++) gave ||= r.refused(t += 1000);
  check('refusals: four in a row is not giving up', !gave && !r.stopped && r.n === 4 && r.wait(t) === 0);
  check('refusals: an accepted one starts from zero', !r.ok() && r.n === 0);
  for (let i = 1; i < REFUSALS_MAX; i++) r.refused(t += 1000);
  check('refusals: the fifth gives up', r.refused(t += 1000) && r.stopped);
  check('refusals: then 15 minutes of nothing', r.wait(t) === GIVE_UP_MS && r.wait(t + GIVE_UP_MS - 1) === 1 && r.wait(t + GIVE_UP_MS) === 0);
  check('refusals: a person right away: not yet (the last try is a moment old)', !r.resume(t + 5000) && !r.resume(t + RESUME_AFTER_MS - 1));
  check('refusals: a person a minute later: one try', r.resume(t + RESUME_AFTER_MS));
  check('refusals: ...and not a second one at once', !r.resume(t + RESUME_AFTER_MS + 10));
  t += RESUME_AFTER_MS + 500;
  check('refusals: that try refused too: no new "gave up", the long wait again', !r.refused(t) && r.stopped && r.wait(t) === GIVE_UP_MS);
  // The long timer: one try, then the wait starts again whatever comes of it.
  t += GIVE_UP_MS;
  check('refusals: after 15 minutes one try by itself', r.wait(t) === 0);
  r.trying(t);
  check('refusals: while that try is out, nothing else goes', r.wait(t + 10) === GIVE_UP_MS - 10 && !r.resume(t + 10));
  check('refusals: accepted: all open again', r.ok() && !r.stopped && r.n === 0 && r.wait(t) === 0 && !r.resume(t));
  // Worst case of requests while a server refuses for a whole day: 5, then one per 15 minutes.
  const d = new Refusals();
  let sent = 0;
  let next = 0;
  for (let now = 0; now < 86_400_000; now += 1000) {
    if (now < next || d.wait(now) > 0) continue;
    if (d.stopped) d.trying(now);
    sent++;
    d.refused(now);
    next = d.stopped ? 0 : now + 1000; // before giving up: at the very least a second apart
  }
  check('refusals: a server that refuses all day gets about 100 requests, not 20,000', sent >= REFUSALS_MAX + 90 && sent <= REFUSALS_MAX + 96, String(sent));
  // A device clock set back in between never means "wait an hour".
  const b = new Refusals(2);
  b.refused(5 * HOUR);
  b.refused(5 * HOUR);
  check('refusals: clock set back -> the wait is over, a person may try', b.wait(4 * HOUR) === 0 && b.resume(4 * HOUR));
}

// ---------- the pace of forced reconnects ----------
{
  const p = new Pace();
  check('pace: the first goes', p.wait(50) === 0 && p.go(50));
  check('pace: the next within 30 s does not', !p.go(51) && !p.go(50 + POKE_MIN_MS - 1) && p.wait(50 + 10_000) === POKE_MIN_MS - 10_000);
  check('pace: after 30 s it does', p.go(50 + POKE_MIN_MS));
  let n = 0;
  const q = new Pace();
  for (let now = 1; now <= 3600_000; now += 250) if (q.go(now)) n++; // "visible"/"online" four times a second for an hour
  check('pace: an hour of events four times a second -> 120 forced connects at most', n === 120, String(n));
  check('pace: clock set back -> goes', p.go(10));
}

// ---------- the Functions: a 401 tells the time ----------
{
  const stale = refuse(401, T0);
  check('refuse: 401 carries the server time', stale.status === 401 && stale.headers.get(CLOCK_HEADER) === String(T0) && stale.headers.get('X-Content-Type-Options') === 'nosniff');
  check('refuse: other answers do not', refuse(403, T0).headers.get(CLOCK_HEADER) === null && refuse(400, T0).headers.get(CLOCK_HEADER) === null && refuse(403, T0).status === 403);
  // The incident: a connect signed an hour ahead is refused before any inbox, and the answer says what time it is.
  const ws = (ts: number) =>
    new Request(`https://x.test/inbox/${'A'.repeat(43)}/ws?ts=${ts}&s=${'s'.repeat(86)}&d=${'d'.repeat(22)}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://x.test' },
    });
  const route = { inbox: 'A'.repeat(43), action: 'ws' } as Parameters<typeof prefilterInbox>[0];
  check('prefilter: a connect an hour ahead is refused with 401', prefilterInbox(route, ws(T0 + HOUR), T0) === 401);
  check('prefilter: ...signed with the corrected time it passes', prefilterInbox(route, ws(T0 + HOUR - HOUR), T0) === null);
}

// ---------- the app's half: signing with the corrected time ----------
const g = globalThis as Record<string, unknown>;
/** The device clock: an hour ahead of the server's (`real`), which moves with `tick`. */
let real = T0;
let skew = HOUR;
Date.now = () => real + skew;
type Call = { url: string; ts: number };
const calls: Call[] = [];
/** How the stand-in server answers: 'time' = like the real one (401 with the time when the timestamp is off), or a fixed status. */
let server: 'time' | 'date' | number = 'time';
g.fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
  const ts = Number(init?.headers?.ts ?? NaN);
  calls.push({ url, ts });
  real += 40; // the answer takes a moment
  if (typeof server === 'number') return new Response(null, { status: server, headers: { Date: new Date(real).toUTCString() } });
  if (url.startsWith('/version.json')) return new Response('{}', { status: 200, headers: { Date: new Date(real).toUTCString() } });
  const off = Math.abs(real - ts) > AUTH_SKEW_MS;
  // 'date': a server from before this change (no Cha7-Now; every answer still has a Date).
  if (off) return new Response(null, { status: 401, headers: server === 'time' ? { [CLOCK_HEADER]: String(real) } : { Date: new Date(real).toUTCString() } });
  return new Response(null, { status: 200, headers: { Date: new Date(real).toUTCString() } });
};
const { HeldError, RefusedError, clockKnown, clockNow, clockOffset, clockRestore, clockTell, heldUntil, noteTime, onClock, resumeSigned, signedFetch, signedRefusals, syncClock } = await import(
  '../web/src/lib/clock.ts'
);
const req = (ts: number) => ({ url: '/inbox/x/key', init: { headers: { ts: String(ts) } } });
const near = (a: number, b: number, by = 2000) => Math.abs(a - b) <= by;
let told = 0;
onClock(() => told++);

check('app: nothing known -> the device clock', clockOffset() === 0 && !clockKnown() && clockNow() === Date.now() && clockTell() === 0);
{
  // The first signed request of a device an hour ahead.
  const res = await signedFetch(req);
  check('app: refused once, signed again with the server time, accepted', res.status === 200 && calls.length === 2, `${res.status}, ${calls.length} requests`);
  check('app: the first was signed with the device clock', near(calls[0].ts, T0 + HOUR));
  check('app: the second with the server time', near(calls[1].ts, real));
  check('app: the correction is an hour back', near(clockOffset(), -HOUR) && clockKnown() && near(clockNow(), real));
  check('app: the person is told (a minute or more), and the listeners too', near(clockTell(), -HOUR) && told === 1);
  check('app: that refusal does not count (it was the clock)', signedRefusals.n === 0);
  calls.length = 0;
  const again = await signedFetch(req);
  check('app: from then on one request, signed right', again.status === 200 && calls.length === 1 && near(calls[0].ts, real));
}
{
  // The person sets the clock right while the app is open.
  skew = 0;
  calls.length = 0;
  const res = await signedFetch(req);
  check('app: clock set right: one refusal, signed again, accepted', res.status === 200 && calls.length === 2 && clockOffset() === 0, `${res.status}, ${calls.length}, ${clockOffset()}`);
  check('app: nothing to tell any more', clockTell() === 0);
}
{
  // A server without Cha7-Now (the app is deployed before the Worker): the Date header of the 401 does it.
  server = 'date';
  skew = -2 * HOUR; // two hours behind
  calls.length = 0;
  const first = await signedFetch(req);
  // One answer does not move an estimate that two others made: this request is refused...
  check('app (Date only): the first refusal is not enough to move a settled clock', first.status === 401 && calls.length === 1 && clockOffset() === 0);
  const second = await signedFetch(req);
  check('app (Date only): the second one agrees: corrected and accepted', second.status === 200 && near(clockOffset(), 2 * HOUR) && calls.length === 3, `${second.status}, ${clockOffset()}, ${calls.length}`);
  check('app (Date only): above 0 means slow', clockTell() > 0);
  signedRefusals.ok();
  server = 'time';
}
{
  // /version.json: a plain file, asked when a connect was turned away.
  skew = 30 * 60_000;
  calls.length = 0;
  const a = syncClock();
  const b = syncClock();
  check('app: sync is one request at a time', a === b);
  check('app: sync reached the server', (await a) === true && calls.length === 1 && calls[0].url.startsWith('/version.json'));
  await syncClock();
  check('app: two answers that agree: corrected by half an hour', near(clockOffset(), -30 * 60_000), String(clockOffset()));
  check('app: hello carries the time too', !noteTime(real, Date.now(), Date.now()) && near(clockOffset(), -30 * 60_000));
  g.fetch = ((orig) => async (url: string, init: unknown) => (url.startsWith('/version.json') ? Promise.reject(new Error('offline')) : (orig as (u: string, i: unknown) => Promise<Response>)(url, init)))(g.fetch);
  check('app: sync without a network says so', (await syncClock()) === false);
}
{
  // A server that refuses this device's signature whatever the time: no loop.
  server = 401;
  calls.length = 0;
  for (let i = 0; i < REFUSALS_MAX; i++) await signedFetch(req, true);
  check('app: five 401s, each sent once (the clock was not the reason)', calls.length === REFUSALS_MAX && signedRefusals.stopped, String(calls.length));
  let thrown = 0;
  for (let i = 0; i < 50; i++) await signedFetch(req, true).catch((e: unknown) => (thrown += e instanceof RefusedError ? 1 : 0));
  check('app: then the app stops asking by itself (50 tries, no request)', thrown === 50 && calls.length === REFUSALS_MAX);
  real += 5000;
  resumeSigned('test');
  await signedFetch(req, true).catch(() => thrown++);
  check('app: a person a moment later: still not', calls.length === REFUSALS_MAX);
  real += RESUME_AFTER_MS;
  resumeSigned('test');
  await signedFetch(req, true);
  await signedFetch(req, true).catch(() => {});
  check('app: a person a minute later: one request, not two', calls.length === REFUSALS_MAX + 1, String(calls.length));
  real += GIVE_UP_MS;
  await signedFetch(req, true);
  await signedFetch(req, true).catch(() => {});
  check('app: 15 minutes later: one request by itself', calls.length === REFUSALS_MAX + 2, String(calls.length));
  // What a person asks for by hand (an admin action, the app lock) is always sent.
  await signedFetch(req);
  check('app: a request that is not gated is sent all the same', calls.length === REFUSALS_MAX + 3);
  server = 'time';
  real += GIVE_UP_MS;
  const res = await signedFetch(req, true);
  check('app: accepted again: open', res.status === 200 && !signedRefusals.stopped);
  calls.length = 0;
  await signedFetch(req, true);
  await signedFetch(req, true);
  check('app: ...for every request', calls.length === 2);
}
{
  // A refusal that says how long to wait (shared/src/wait.ts; scripts/wait-test.ts has the rest):
  // a gated call to that inbox makes no request until then, and is no refusal to count.
  const inbox = `/inbox/${'W'.repeat(43)}`;
  const key = (ts: number) => ({ url: `${inbox}/key`, init: { headers: { ts: String(ts) } } });
  const plain = g.fetch;
  let wait: string | null = '600';
  g.fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, ts: Number(init?.headers?.ts ?? NaN) });
    real += 40;
    return new Response(null, { status: wait ? 429 : 200, headers: { Date: new Date(real).toUTCString(), ...(wait ? { 'Retry-After': wait } : {}) } });
  };
  calls.length = 0;
  const first = await signedFetch(key, true);
  check('held: the refusal with a wait comes back as it is', first.status === 429 && calls.length === 1 && heldUntil(`${inbox}/key`) > Date.now());
  let thrown = 0;
  for (let i = 0; i < 50; i++) await signedFetch(key, true).catch((e: unknown) => (thrown += e instanceof HeldError ? 1 : 0));
  check('held: a gated call makes no request while the wait runs (50 tries)', thrown === 50 && calls.length === 1, `${thrown}, ${calls.length}`);
  check('held: that is not the server refusing this device', !signedRefusals.stopped && signedRefusals.n === 0);
  check('held: another inbox is asked as before', (await signedFetch(req, true)).status === 429 && calls.length === 2 && calls[1].url === '/inbox/x/key');
  real += 11 * 60_000; // the wait (and its few extra seconds) is over
  wait = null;
  check('held: after the wait, one request by itself', (await signedFetch(key, true)).status === 200 && calls.length === 3 && heldUntil(`${inbox}/key`) === 0);
  g.fetch = plain;
}
{
  clockRestore(-5 * HOUR);
  check('app: a remembered correction is not put over what the server said', near(clockOffset(), -30 * 60_000));
}

if (failures) {
  console.log(`${failures} clock check(s) failed.`);
  process.exit(1);
}
console.log('All clock checks passed.');
