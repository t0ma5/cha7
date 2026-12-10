// Unit test for the idle-device question (shared/src/devices.ts: idleDevice,
// idleSnoozed, deviceLabel): which of my devices the app asks to forget.
// No server, no clock: every time is passed in.
// Run: node scripts/idle-test.ts

import { IDLE_ASK_MS, IDLE_FORGET_SOON_MS, IDLE_SNOOZE_MS, deviceLabel, idleDevice, idleSnoozed, type DeviceInfo } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const now = Date.UTC(2026, 11, 10, 12);
const ME = 'meAAAAAAAAAAAAAAAAAAAA';
const OLD = 'oldBBBBBBBBBBBBBBBBBBB';
const OLDER = 'oldrCCCCCCCCCCCCCCCCCC';
const NEW = 'newDDDDDDDDDDDDDDDDDDD';
const dev = (id: string, awayMs: number, on = false): DeviceInfo => ({ id, added: now - 100 * DAY, seen: now - awayMs, push: false, on });
const me = dev(ME, 0, true);

check('constants: 3 days away, 3 days of "Not now", 1 day before the server forgets', IDLE_ASK_MS === 3 * DAY && IDLE_SNOOZE_MS === 3 * DAY && IDLE_FORGET_SOON_MS === DAY);

// ---------- which device ----------
check('no list yet (not connected): nothing', idleDevice([], ME, now) === null);
check('only this device: nothing', idleDevice([me], ME, now) === null);
check('another device seen today: nothing', idleDevice([me, dev(NEW, 5 * HOUR)], ME, now) === null);
check('one minute short of 3 days: nothing', idleDevice([me, dev(OLD, 3 * DAY - 60_000)], ME, now) === null);
{
  const r = idleDevice([me, dev(OLD, 3 * DAY)], ME, now);
  check('exactly 3 days: asked, "3 days"', r?.id === OLD && r.days === 3 && r.seen === now - 3 * DAY);
}
{
  const r = idleDevice([me, dev(OLD, 9 * DAY + 23 * HOUR)], ME, now);
  check('days are whole days, rounded down', r?.id === OLD && r.days === 9);
}
check('the longest away first', idleDevice([me, dev(OLD, 4 * DAY), dev(OLDER, 9 * DAY), dev(NEW, HOUR)], ME, now)?.id === OLDER);
check('...whatever the order of the list', idleDevice([dev(OLDER, 9 * DAY), me, dev(OLD, 4 * DAY)], ME, now)?.id === OLDER);

// ---------- never this device, never one that is connected ----------
check('this device is never asked about, however old its "seen"', idleDevice([dev(ME, 40 * DAY)], ME, now) === null && idleDevice([dev(ME, 40 * DAY), dev(OLD, 4 * DAY)], ME, now)?.id === OLD);
check('a device connected now is not idle, however old its "seen"', idleDevice([me, dev(OLD, 20 * DAY, true)], ME, now) === null);
check('...the next one is asked about instead', idleDevice([me, dev(OLDER, 20 * DAY, true), dev(OLD, 4 * DAY)], ME, now)?.id === OLD);
check('a "seen" that is no time: nothing', idleDevice([me, { ...dev(OLD, 0), seen: 0 }, { ...dev(OLDER, 0), seen: NaN }], ME, now) === null);

// ---------- "Not now" ----------
{
  const devices = [me, dev(OLD, 4 * DAY), dev(OLDER, 9 * DAY)];
  const s1 = idleSnoozed({}, devices, OLDER, now);
  check('"Not now": hidden for 3 days', s1[OLDER] === now + 3 * DAY && Object.keys(s1).length === 1);
  check('...then the next device is asked about', idleDevice(devices, ME, now, s1)?.id === OLD);
  const s2 = idleSnoozed(s1, devices, OLD, now + HOUR);
  check('both put off: nothing', idleDevice(devices, ME, now + HOUR, s2) === null && Object.keys(s2).length === 2);
  check('one millisecond before the 3 days are over: still hidden', idleDevice(devices, ME, now + 3 * DAY - 1, s1)?.id === OLD);
  const later = idleDevice(devices, ME, now + 3 * DAY, s1);
  check('after 3 days it is asked again, with the days it has been away by then', later?.id === OLDER && later.days === 12);
  // The record is cleaned when it is written: devices that are gone and waits that are over.
  const s3 = idleSnoozed({ ...s1, goneEEEEEEEEEEEEEEEEEE: now + 9 * DAY }, [me, dev(OLD, 4 * DAY)], OLD, now + HOUR);
  check('a new "Not now" drops devices that are gone', Object.keys(s3).join() === OLD);
  const s4 = idleSnoozed(s1, devices, OLD, now + 4 * DAY);
  check('...and waits that are over', Object.keys(s4).join() === OLD && s4[OLD] === now + 7 * DAY);
  check('a stored record that is junk hides nothing', idleDevice(devices, ME, now, { [OLDER]: 'soon' as unknown as number })?.id === OLDER && idleDevice(devices, ME, now, { toString: now + DAY })?.id === OLDER);
}

// ---------- the server forgets it soon anyway ----------
{
  const d6 = [me, dev(OLD, 6 * DAY)];
  check('forget after 7 days, away 6: the server does it within a day, nothing', idleDevice(d6, ME, now, {}, 7) === null);
  check('forget after 7 days, away 6 days less a minute: asked', idleDevice([me, dev(OLD, 6 * DAY - 60_000)], ME, now, {}, 7)?.id === OLD);
  check('forget after 30 days, away 6: asked', idleDevice(d6, ME, now, {}, 30)?.id === OLD);
  check('past the days already (the cleanup has not run yet): nothing', idleDevice([me, dev(OLD, 8 * DAY)], ME, now, {}, 7) === null);
  check('the days are not known (0): that rule is left out', idleDevice(d6, ME, now, {}, 0)?.id === OLD && idleDevice(d6, ME, now)?.id === OLD);
  check('forget after 3 days (the shortest): never asked', idleDevice([me, dev(OLD, 3 * DAY), dev(OLDER, 10 * DAY)], ME, now, {}, 3) === null);
  check('one device is about to go, another is not: the other is asked about', idleDevice([me, dev(OLDER, 29 * DAY + HOUR), dev(OLD, 5 * DAY)], ME, now, {}, 30)?.id === OLD);
}

// ---------- the name ----------
check('no name known: "Device" and the start of its id', deviceLabel(OLD) === 'Device oldB');
check('the name is the one Settings > Devices shows: the one I typed, else the device\'s own', deviceLabel(OLD, { [OLD]: { auto: 'Safari on iPhone', autoAt: now } }) === 'Safari on iPhone' && deviceLabel(OLD, { [OLD]: { auto: 'Safari on iPhone', autoAt: now, name: 'Old phone', at: now } }) === 'Old phone');

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
