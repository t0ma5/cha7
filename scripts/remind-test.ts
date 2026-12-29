// Unit test for web/src/lib/remind.ts: the times the sheet offers, the
// 4-week and 7-day rules, how a time is written, and the typed form in Notes.
// Days and hours are local time: the test runs in one fixed zone that has a
// summer time (set before any date is made).
// Run: node scripts/remind-test.ts

process.env.TZ = 'Europe/Vilnius';
export {};

const {
  DEFAULT_HOUR, EVENING_HOUR, dayAt, laterMax, laterOk, laterPresets, parseRemind, pickDays, remindMax, remindOk, remindPresets, soonest, toMinute, whenText, withSeconds,
} = await import('../web/src/lib/remind.ts');
const { LATER_MIN_AHEAD_MS, LATER_PEER_MAX_MS, LATER_SELF_MAX_MS } = await import('../shared/src/index.ts');

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A local moment. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();
const local = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const zoneOk = new Date(2026, 0, 15, 12).getTimezoneOffset() === -120 && new Date(2026, 6, 15, 12).getTimezoneOffset() === -180;
check('the test runs in a zone with summer time (TZ is honoured)', zoneOk);

// ---------- mute for a time (web/src/lib/mute.ts) ----------
{
  const { cleanUntil, muteUntil, isMuted, muteChoices, muteFields, muteText } = await import('../web/src/lib/mute.ts');
  const now = at(2026, 12, 17, 10, 20, 31);
  const p = muteChoices(now);
  check('mute: 1 hour, 8 hours, tomorrow 9:00, always', p.map((x) => (x.until ? local(x.until) : 'always')).join() === '2026-12-17 11:20,2026-12-17 18:20,2026-12-18 9:00,always');
  const night = muteChoices(at(2026, 12, 18, 1, 30))[2];
  check('mute at night: until this morning, not a day later', local(night.until) === '2026-12-18 9:00' && night.label === 'Until this morning, 9:00');
  check('a sheet left open for hours: the hour starts at the tap', muteUntil('hour', now + 5 * HOUR) === toMinute(now + 6 * HOUR) && muteUntil('always', now) === 0);
  check('muted until its end, not at it', isMuted({ muted: true, mutedUntil: now + 1 }, now) && !isMuted({ muted: true, mutedUntil: now }, now));
  check('muted without an end stays; an end without a mute is none', isMuted({ muted: true }, now) && !isMuted({ mutedUntil: now + 1 }, now));
  check('the row: an end only with a mute', JSON.stringify([muteFields(true, 5), muteFields(true), muteFields(false, 5)]) === '[{"muted":true,"mutedUntil":5},{"muted":true},{"muted":false}]');
  check('in words', muteText({ muted: true, mutedUntil: p[2].until }, now) === 'Muted until tomorrow, 9:00' && muteText({ muted: true }, now) === 'Muted' && muteText({ muted: true, mutedUntil: 1 }, now) === '');
  check('an end from a backup is a time or none', cleanUntil(7.5) === 7 && [NaN, Infinity, -1, 0, '9', null, {}].every((x) => cleanUntil(x) === 0));
}

// ---------- the presets ----------
{
  // Thursday 17 Dec 2026, 10:20 and a few seconds.
  const now = at(2026, 12, 17, 10, 20, 31);
  const p = remindPresets(now);
  check('four choices in the morning', p.map((x) => x.key).join() === 'hour,evening,tomorrow,week');
  check('in 1 hour, on the minute', local(p[0].at) === '2026-12-17 11:20' && p[0].at % MIN === 0);
  check('this evening is 18:00 today', local(p[1].at) === '2026-12-17 18:00' && EVENING_HOUR === 18 && p[1].label === 'This evening, 18:00');
  check('tomorrow is 9:00', local(p[2].at) === '2026-12-18 9:00' && DEFAULT_HOUR === 9);
  check('next week is Monday 9:00', local(p[3].at) === '2026-12-21 9:00' && new Date(p[3].at).getDay() === 1);
  check('"this evening" only before 17:00', remindPresets(at(2026, 12, 17, 16, 59)).some((x) => x.key === 'evening') && !remindPresets(at(2026, 12, 17, 17, 0)).some((x) => x.key === 'evening'));
  // 23:30: in an hour is tomorrow already; tomorrow 9:00 is still tomorrow.
  const late = remindPresets(at(2026, 12, 17, 23, 30));
  check('at 23:30: an hour on is the next day, tomorrow is the day after today', local(late[0].at) === '2026-12-18 0:30' && local(late[1].at) === '2026-12-18 9:00' && late.length === 3);
  // Month end and year end.
  check('at the end of a month', local(remindPresets(at(2027, 1, 31, 12))[2].at) === '2027-2-1 9:00');
  check('at the end of a year', local(remindPresets(at(2026, 12, 31, 12))[2].at) === '2027-1-1 9:00' && local(remindPresets(at(2026, 12, 31, 12))[3].at) === '2027-1-4 9:00');
  // On a Monday, next week is the Monday after; on a Sunday, tomorrow.
  check('on a Monday: the Monday after', local(remindPresets(at(2026, 12, 21, 8))[3].at) === '2026-12-28 9:00');
  check('on a Sunday: tomorrow', local(remindPresets(at(2026, 12, 20, 8))[3].at) === '2026-12-21 9:00');
  // The night the clocks go forward (29 Mar 2026, 3:00 becomes 4:00) and back (25 Oct 2026).
  const spring = remindPresets(at(2026, 3, 28, 12))[2].at;
  check('before a clock change: tomorrow 9:00 is 9:00 (23 hours later)', local(spring) === '2026-3-29 9:00' && spring - at(2026, 3, 28, 9) === 23 * HOUR);
  const autumn = remindPresets(at(2026, 10, 24, 12))[2].at;
  check('and in autumn (25 hours later)', local(autumn) === '2026-10-25 9:00' && autumn - at(2026, 10, 24, 9) === 25 * HOUR);
  check('send later offers two', laterPresets(now).map((x) => x.key).join() === 'hour,tomorrow');
}

// ---------- the limits ----------
{
  const now = at(2026, 12, 17, 10, 20, 31);
  check('a reminder: a minute to 4 weeks, to the millisecond', remindOk(now + LATER_MIN_AHEAD_MS, now) && !remindOk(now + LATER_MIN_AHEAD_MS - 1, now) && remindOk(now + LATER_SELF_MAX_MS, now) && !remindOk(now + LATER_SELF_MAX_MS + 1, now));
  check('4 weeks and a minute is refused', !remindOk(now + 28 * DAY + MIN, now) && remindOk(now + 28 * DAY - MIN, now));
  check('the past, and no number', !remindOk(now - 1, now) && !remindOk(NaN, now));
  check('a scheduled message: a minute to 7 days', laterOk(now + MIN, now) && laterOk(now + LATER_PEER_MAX_MS, now) && !laterOk(now + 7 * DAY + MIN, now));
  check('the latest minute that may be picked', remindMax(now) === toMinute(now + 28 * DAY) && remindOk(remindMax(now), now) && !remindOk(remindMax(now) + MIN, now) && laterOk(laterMax(now), now));
  check('the soonest minute that may be picked', soonest(now) % MIN === 0 && remindOk(soonest(now), now) && soonest(now) - now < 3 * MIN);
  // Random seconds: inside the minute, and never past the limit.
  const m = at(2026, 12, 25, 9, 0);
  check('0 to 59 seconds are added', withSeconds(m, Infinity, () => 0) === m && withSeconds(m, Infinity, () => 0.999) === m + 59_000 && withSeconds(m, Infinity, () => 0.5) === m + 30_000);
  check('a time that is not a full minute stays as it is', withSeconds(m + 17_123, Infinity, () => 0.5) === m + 17_123);
  check('never past the limit', withSeconds(remindMax(now), now + LATER_SELF_MAX_MS, () => 0.999) <= now + LATER_SELF_MAX_MS && remindOk(withSeconds(remindMax(now), now + LATER_SELF_MAX_MS, () => 0.999), now));
  // The picker: today up to the last day inside the limit.
  const days = pickDays(now, remindMax(now));
  check('the picker offers today and 28 more days', days.length === 29 && days[0].label === 'Today' && days[1].label === 'Tomorrow' && days[2].label === 'Sat 19 Dec' && local(days[28].at) === '2027-1-14 0:00');
  check('for a scheduled message: today and 7 more', pickDays(now, laterMax(now)).length === 8);
  check('dayAt builds from the calendar', local(dayAt(now, 14, 7, 5)) === '2026-12-31 7:05' && local(dayAt(now, 15, 0)) === '2027-1-1 0:00');
}

// ---------- how a time is written ----------
{
  const now = at(2026, 12, 17, 10, 20);
  check('today and tomorrow by name', whenText(at(2026, 12, 17, 18, 0), now) === 'Today, 18:00' && whenText(at(2026, 12, 18, 9, 5), now) === 'Tomorrow, 9:05');
  check('another day', whenText(at(2026, 12, 25, 9, 0), now) === 'Fri 25 Dec, 9:00');
  check('another year says so', whenText(at(2027, 1, 4, 9, 0), now) === 'Mon 4 Jan 2027, 9:00');
}

// ---------- the typed form ----------
{
  // Thursday 17 Dec 2026, 10:20.
  const now = at(2026, 12, 17, 10, 20);
  const when = (text: string) => {
    const r = parseRemind(text, now);
    return r === null ? 'none' : 'far' in r ? 'far' : local(r.at);
  };
  check('in N days, at the end', when('remind me to call the bank in 8 days') === '2026-12-25 10:20');
  check('a weekday and a time, right after "remind me"', when('remind me Fri 9:00 to send the invoice') === '2026-12-18 9:00');
  check('in N minutes / hours / weeks', when('remind me in 30 minutes') === '2026-12-17 10:50' && when('Remind me in 2 hours to stretch') === '2026-12-17 12:20' && when('remind me in 2 weeks') === '2026-12-31 10:20');
  check('short units', when('remind me in 45 min') === '2026-12-17 11:05' && when('remind me in 3h') === '2026-12-17 13:20' && when('remind me in 1 day') === '2026-12-18 10:20');
  check('today with a time', when('remind me today 18:00') === '2026-12-17 18:00');
  check('tomorrow, with and without a time', when('remind me tomorrow') === '2026-12-18 9:00' && when('remind me tomorrow 9:30 standup') === '2026-12-18 9:30' && when('remind me to pack tomorrow at 7am') === '2026-12-18 7:00');
  check('a weekday without a time is 9:00', when('remind me on Monday') === '2026-12-21 9:00' && when('remind me to water the plants sat') === '2026-12-19 9:00');
  check('the same weekday is a week from now', when('remind me thursday') === '2026-12-24 9:00');
  check('dates: 24.12. / 24.12.26 / 24 Dec / 2026-12-24', when('remind me 24.12. presents') === '2026-12-24 9:00' && when('remind me 24.12.26') === '2026-12-24 9:00' && when('remind me 24 Dec') === '2026-12-24 9:00' && when('remind me 2026-12-24') === '2026-12-24 9:00');
  check('a date with a time', when('remind me 24.12. 18:30') === '2026-12-24 18:30' && when('remind me to call mum 24 Dec 9 pm') === '2026-12-24 21:00' && when('remind me 9am 24.12.') === '2026-12-24 9:00');
  check('times: 9:00, 9am, 9 pm, 12am, 12pm', when('remind me tomorrow 9am') === '2026-12-18 9:00' && when('remind me tomorrow 9 pm') === '2026-12-18 21:00' && when('remind me tomorrow 12am') === '2026-12-18 0:00' && when('remind me tomorrow 12pm') === '2026-12-18 12:00');
  check('a time alone: today if it is still to come, else tomorrow', when('remind me 18:00') === '2026-12-17 18:00' && when('remind me at 9:00') === '2026-12-18 9:00');
  check('with a comma or a colon after "remind me"', when('remind me: tomorrow') === '2026-12-18 9:00' && when('Remind me, in 2 hours') === '2026-12-17 12:20');
  check('only the first line counts', when('remind me tomorrow\nand more\nin 3 days') === '2026-12-18 9:00' && when('shopping\nremind me tomorrow') === 'none');
  check('a year that has passed is the past', when('remind me 24.12.25') === 'none');
  check('a date without a year that has passed is next year: too far', when('remind me 1.12.') === 'far');

  // Must not match.
  check('"remind me" in the middle', when('please remind me tomorrow') === 'none' && when('note: remind me in 2 days') === 'none');
  check('not another word', when('remind meeting tomorrow') === 'none' && when('reminder tomorrow') === 'none');
  check('in code', when('`remind me tomorrow`') === 'none' && when('remind me to run `cron` tomorrow') === 'none');
  check('the past', when('remind me today 8:00') === 'none' && when('remind me 2026-12-16') === 'none');
  check('in 0 days', when('remind me in 0 days') === 'none' && when('remind me in 0 minutes') === 'none');
  check('a day that does not exist', when('remind me 31.02.') === 'none' && when('remind me 2027-02-30') === 'none' && when('remind me 32 Dec') === 'none');
  check('a time that does not exist', when('remind me tomorrow 25:00') === 'none' && when('remind me tomorrow 13pm') === 'none' && when('remind me tomorrow 9:75') === 'none');
  check('no time at all', when('remind me to call the bank') === 'none' && when('remind me') === 'none' && when('remind me 8') === 'none');
  check('past 4 weeks', when('remind me in 5 weeks') === 'far' && when('remind me in 29 days') === 'far' && when('remind me 2027-03-01') === 'far' && when('remind me in 28 days') === '2027-1-14 10:20');
  check('less than a minute ahead', when('remind me in 1 minute') === '2026-12-17 10:21' && parseRemind('remind me 10:20', now + 30_000) !== null && when('remind me today 10:20') === 'none');
}

console.log(failures === 0 ? '\nAll remind checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
