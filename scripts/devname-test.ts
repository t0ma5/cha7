// Unit test for device names (shared/src/devicename.ts and the "Device names"
// part of shared/src/devices.ts): the name a device gives itself from its
// browser and system, the name shown (typed, else the device's own, else
// "Device ab12"), cleaning, the newest-wins rule, the sync item, and when a
// device tells its name. No browser, no server, no clock.
// Run: node scripts/devname-test.ts

import {
  DEVICE_NAME_KEEP_MS,
  MAX_DEVICE_NAMES,
  MAX_DEVICE_NAME_CHARS,
  applyDeviceName,
  autoDeviceName,
  cleanDeviceName,
  cleanDeviceNames,
  cliDeviceName,
  decodePayload,
  deviceLabel,
  encodePayload,
  mustTellDeviceName,
  newDeviceNames,
  pruneDeviceNames,
  untold,
  type DeviceNames,
  type Payload,
  type UaData,
} from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

// ---------- the name from the user agent ----------
const WEBKIT = 'AppleWebKit/537.36 (KHTML, like Gecko)';
const IOS = 'AppleWebKit/605.1.15 (KHTML, like Gecko)';
const UA: [string, string, number?][] = [
  ['Chrome on Windows', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${WEBKIT} Chrome/131.0.0.0 Safari/537.36`],
  ['Chrome on Mac', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${WEBKIT} Chrome/131.0.0.0 Safari/537.36`],
  ['Chrome on Linux', `Mozilla/5.0 (X11; Linux x86_64) ${WEBKIT} Chrome/131.0.0.0 Safari/537.36`],
  ['Chrome on ChromeOS', `Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${WEBKIT} Chrome/131.0.0.0 Safari/537.36`],
  ['Chrome on Android', `Mozilla/5.0 (Linux; Android 10; K) ${WEBKIT} Chrome/131.0.0.0 Mobile Safari/537.36`],
  ['Chrome on iPhone', `Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) ${IOS} CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1`],
  ['Chromium on Linux', `Mozilla/5.0 (X11; Linux x86_64) ${WEBKIT} Ubuntu Chromium/80.0.3987.87 Chrome/80.0.3987.87 Safari/537.36`],
  ['Edge on Windows', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${WEBKIT} Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0`],
  ['Edge on Mac', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${WEBKIT} Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0`],
  ['Edge on Android', `Mozilla/5.0 (Linux; Android 10; K) ${WEBKIT} Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0`],
  ['Edge on iPhone', `Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) ${IOS} Version/18.0 EdgiOS/131.0.2903.68 Mobile/15E148 Safari/605.1.15`],
  ['Edge on Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0.3538.102 Safari/537.36 Edge/18.19041'],
  ['Firefox on Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'],
  ['Firefox on Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0'],
  ['Firefox on Linux', 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'],
  ['Firefox on Linux', 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'],
  ['Firefox on Android', 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0'],
  ['Firefox on iPhone', `Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) ${IOS} FxiOS/133.0 Mobile/15E148 Safari/605.1.15`],
  ['Safari on Mac', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${IOS} Version/18.1 Safari/605.1.15`],
  ['Safari on iPhone', `Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) ${IOS} Version/18.1 Mobile/15E148 Safari/604.1`],
  ['Safari on iPad', `Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) ${IOS} Version/16.6 Mobile/15E148 Safari/604.1`],
  // An iPad asks for the desktop site: a "Macintosh" with a touch screen.
  ['Safari on iPad', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${IOS} Version/18.1 Safari/605.1.15`, 5],
  ['Safari on Mac', `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${IOS} Version/18.1 Safari/605.1.15`, 0],
  ['Samsung Internet on Android', `Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) ${WEBKIT} SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36`],
  ['Opera on Windows', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${WEBKIT} Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0`],
  ['Opera on Android', `Mozilla/5.0 (Linux; Android 10; K) ${WEBKIT} Chrome/130.0.0.0 Mobile Safari/537.36 OPR/86.0.0.0`],
  ['Vivaldi on Linux', `Mozilla/5.0 (X11; Linux x86_64) ${WEBKIT} Chrome/98.0.4758.102 Safari/537.36 Vivaldi/4.3`],
  ['Yandex on Windows', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${WEBKIT} Chrome/128.0.0.0 YaBrowser/24.10.0.0 Safari/537.36`],
  ['DuckDuckGo on Android', `Mozilla/5.0 (Linux; Android 14) ${WEBKIT} Chrome/131.0.0.0 Mobile DuckDuckGo/5 Safari/537.36`],
  // Unknown parts: the system alone, the browser alone, or "Browser".
  ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) SomethingNew/1.0'],
  ['Linux', 'Mozilla/5.0 (X11; Linux x86_64) SomethingNew/1.0'],
  ['Firefox', 'Mozilla/5.0 (PlayStation; rv:133.0) Gecko/20100101 Firefox/133.0'],
  ['Browser', 'SomethingNew/1.0'],
  ['Browser', ''],
];
for (const [want, ua, touch] of UA) {
  const got = autoDeviceName({ ua, ...(touch !== undefined ? { touch } : {}) });
  check(`user agent -> ${want}${touch !== undefined ? ` (touch points: ${touch})` : ''}`, got === want, `${got} <- ${ua}`);
}
check('no hints at all: "Browser"', autoDeviceName({}) === 'Browser' && autoDeviceName({ uaData: null }) === 'Browser');

// ---------- the name from navigator.userAgentData ----------
const junk = { brand: 'Not_A Brand', version: '24' };
const chromium = { brand: 'Chromium', version: '131' };
const CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${WEBKIT} Chrome/131.0.0.0 Safari/537.36`;
const DATA: [string, UaData, string?][] = [
  ['Chrome on Windows', { brands: [{ brand: 'Google Chrome', version: '131' }, chromium, junk], platform: 'Windows', mobile: false }],
  ['Chrome on Mac', { brands: [junk, chromium, { brand: 'Google Chrome', version: '131' }], platform: 'macOS' }],
  ['Chrome on Linux', { brands: [{ brand: 'Google Chrome' }, chromium], platform: 'Linux' }],
  ['Chrome on Android', { brands: [{ brand: 'Google Chrome' }, chromium, junk], platform: 'Android', mobile: true }],
  ['Chrome on ChromeOS', { brands: [{ brand: 'Google Chrome' }, chromium], platform: 'Chrome OS' }],
  ['Edge on Windows', { brands: [{ brand: 'Microsoft Edge', version: '131' }, chromium, junk], platform: 'Windows' }],
  ['Edge on Android', { brands: [chromium, { brand: 'Microsoft Edge' }], platform: 'Android', mobile: true }],
  ['Brave on Windows', { brands: [{ brand: 'Brave', version: '131' }, chromium, junk], platform: 'Windows' }],
  ['Brave on Linux', { brands: [chromium, junk, { brand: 'Brave' }], platform: 'Linux' }],
  ['Opera on Windows', { brands: [{ brand: 'Opera', version: '115' }, chromium, junk], platform: 'Windows' }],
  ['Samsung Internet on Android', { brands: [{ brand: 'Samsung Internet' }, chromium], platform: 'Android', mobile: true }],
  ['Chromium on Linux', { brands: [chromium, junk], platform: 'Linux' }],
  // The data says less than the user agent: the user agent fills in.
  ['Chrome on Windows', { brands: [junk], platform: 'Windows' }, CHROME_UA],
  ['Chrome on Windows', { brands: [], platform: '' }, CHROME_UA],
  ['Chrome on Windows', {}, CHROME_UA],
  ['Windows', { brands: [junk], platform: 'Windows' }],
  ['Chrome', { brands: [{ brand: 'Google Chrome' }], platform: 'Fuchsia' }],
  // The data wins over the user agent where both speak (Edge's user agent also says Chrome).
  ['Edge on Windows', { brands: [{ brand: 'Microsoft Edge' }, chromium], platform: 'Windows' }, CHROME_UA],
];
for (const [want, uaData, ua] of DATA) {
  const got = autoDeviceName({ uaData, ...(ua ? { ua } : {}) });
  check(`userAgentData -> ${want}${ua ? ' (with a user agent)' : ''}`, got === want, `${got} <- ${JSON.stringify(uaData)}`);
}
check('Brave says Chrome everywhere: navigator.brave tells', autoDeviceName({ ua: CHROME_UA, brave: true }) === 'Brave on Windows' && autoDeviceName({ uaData: { brands: [{ brand: 'Google Chrome' }, chromium], platform: 'macOS' }, brave: true }) === 'Brave on Mac');
check('Brave on an iPhone has Safari\'s user agent', autoDeviceName({ ua: UA[19][1], brave: true }) === 'Brave on iPhone');
check('navigator.brave never renames another browser', autoDeviceName({ ua: UA[12][1], brave: true }) === 'Firefox on Windows');
check('junk in the hints is no crash and no name from it', autoDeviceName({ ua: 42 as unknown as string, uaData: { brands: [null as never, { brand: 7 as never }], platform: 9 as never } }) === 'Browser');
check('every name is short and clean', [...UA.map((u) => autoDeviceName({ ua: u[1] })), ...DATA.map((d) => autoDeviceName({ uaData: d[1] }))].every((n) => n.length > 0 && n.length <= MAX_DEVICE_NAME_CHARS && cleanDeviceName(n) === n && !/\d/.test(n)));

// ---------- the command line ----------
check('CLI: named after the system only', cliDeviceName('win32') === 'cha7 CLI on Windows' && cliDeviceName('darwin') === 'cha7 CLI on Mac' && cliDeviceName('linux') === 'cha7 CLI on Linux');
check('CLI: an unknown system is left out', cliDeviceName('freebsd') === 'cha7 CLI' && cliDeviceName(undefined) === 'cha7 CLI' && cliDeviceName('') === 'cha7 CLI');

// ---------- cleaning ----------
check('40 characters at most', MAX_DEVICE_NAME_CHARS === 40 && cleanDeviceName('x'.repeat(100)) === 'x'.repeat(40));
check('...counted in characters, not UTF-16 units', [...cleanDeviceName('📱'.repeat(60))].length === 40);
check('control characters go, also line breaks and tabs', cleanDeviceName('Lap\u0000top\u0007\u001b[31m') === 'Laptop[31m' && cleanDeviceName('My\r\nphone\tblue') === 'My phone blue');
check('format characters go (zero width, direction overrides, BOM)', cleanDeviceName('Pho​ne‮﻿⁦x') === 'Phonex' && cleanDeviceName('a b c') === 'a b c');
check('spaces are trimmed and folded', cleanDeviceName('   My   work    laptop  ') === 'My work laptop');
check('a cut never leaves a space at the end', cleanDeviceName(`${'x'.repeat(39)} yz`) === 'x'.repeat(39));
check('not a string: no name', cleanDeviceName(undefined) === '' && cleanDeviceName(7) === '' && cleanDeviceName({ toString: () => 'x' }) === '');
check('other scripts and emoji stay', cleanDeviceName('Мой телефон 📱') === 'Мой телефон 📱' && cleanDeviceName('書斎のPC') === '書斎のPC');

// ---------- the name shown ----------
const A = 'devAAAAAAAAAAAAAAAAAAA';
const B = 'devBBBBBBBBBBBBBBBBBBB';
const C = 'devCCCCCCCCCCCCCCCCCCC';
const T = 1_800_000_000_000;
{
  check('no name known: "Device" and 4 characters of the id', deviceLabel(A) === 'Device devA' && deviceLabel(A, {}) === 'Device devA' && deviceLabel(A, { [B]: { auto: 'Chrome on Windows', autoAt: T } }) === 'Device devA');
  check('the device\'s own name', deviceLabel(A, { [A]: { auto: 'Chrome on Windows', autoAt: T } }) === 'Chrome on Windows');
  check('a name I typed beats it', deviceLabel(A, { [A]: { auto: 'Chrome on Windows', autoAt: T + 9, name: 'Work laptop', at: T } }) === 'Work laptop');
  check('...also without a name of its own', deviceLabel(A, { [A]: { name: 'Work laptop', at: T } }) === 'Work laptop');
  check('a name I took away: the device\'s own again', deviceLabel(A, { [A]: { auto: 'Safari on iPhone', autoAt: T, name: '', at: T + 5 } }) === 'Safari on iPhone' && deviceLabel(A, { [A]: { name: '', at: T } }) === 'Device devA');
  check('a stored name is cleaned when shown', deviceLabel(A, { [A]: { name: 'Lap‮top\n', at: T } }) === 'Laptop' && deviceLabel(A, { [A]: { name: '​', at: T, auto: 'Edge on Android', autoAt: T } }) === 'Edge on Android');
  check('an id like a property name is no name', deviceLabel('toString', {}) === 'Device toSt' && deviceLabel('__proto__', {}) === 'Device __pr');
}

// ---------- the newest wins ----------
{
  let n: DeviceNames = {};
  const set = (dev: string, name: string, auto: boolean, at: number, now = T + 1_000_000) => {
    const next = applyDeviceName(n, { dev, name, auto, at }, now);
    if (next) n = next;
    return !!next;
  };
  check('a first name is taken', set(A, 'Chrome on Windows', true, T) && n[A].auto === 'Chrome on Windows' && n[A].autoAt === T);
  check('the same again changes nothing', !set(A, 'Chrome on Windows', true, T));
  check('an older one is ignored', !set(A, 'Firefox on Windows', true, T - 1) && n[A].auto === 'Chrome on Windows');
  check('a newer one wins', set(A, 'Edge on Windows', true, T + 1) && n[A].auto === 'Edge on Windows' && n[A].autoAt === T + 1);
  check('a typed name is its own thing: any time, beside the device\'s own', set(A, 'Work laptop', false, T - 500) && n[A].name === 'Work laptop' && n[A].auto === 'Edge on Windows' && deviceLabel(A, n) === 'Work laptop');
  check('a newer own name never touches the typed one', set(A, 'Chrome on Windows', true, T + 2) && n[A].name === 'Work laptop' && deviceLabel(A, n) === 'Work laptop');
  check('an older rename loses, a newer one wins', !set(A, 'Old', false, T - 501) && set(A, 'New laptop', false, T - 400) && n[A].name === 'New laptop');
  check('taking the name away is a change like any other (kept as "", with its time)', set(A, '', false, T - 300) && n[A].name === '' && n[A].at === T - 300 && deviceLabel(A, n) === 'Chrome on Windows');
  check('...so an older name does not come back', !set(A, 'New laptop', false, T - 350) && deviceLabel(A, n) === 'Chrome on Windows');
  check('the same time twice: the name that sorts later, on every device', set(B, 'alpha', false, T) && set(B, 'beta', false, T) && !set(B, 'alpha', false, T) && n[B].name === 'beta');
  check('a name is cleaned and cut on the way in', set(C, `  Kitchen\u0000 tablet${'!'.repeat(60)}`, false, T) && n[C].name === `Kitchen tablet${'!'.repeat(26)}` && [...n[C].name!].length === 40);
  check('a device never has an empty name of its own', !set(C, '', true, T + 5) && !set(C, '​ \n', true, T + 5) && n[C].auto === undefined);
  check('a time in the future counts as now (a clock that runs ahead pins nothing)', set(C, 'Ahead', false, T + 10_000, T + 100) && n[C].at === T + 100 && set(C, 'Right', false, T + 101, T + 200) && n[C].name === 'Right');
  check('a bad id or time is refused', !set('short', 'x', false, T) && !set(A, 'x', false, 0) && !set(A, 'x', false, -5) && !set(A, 'x', false, 1.5) && !set(A, 'x', false, NaN));
  check('a device not listed anywhere still gets its name (it may be listed later)', set('newDDDDDDDDDDDDDDDDDDD', 'Safari on iPad', true, T) && deviceLabel('newDDDDDDDDDDDDDDDDDDD', n) === 'Safari on iPad');
  const before = JSON.stringify(n);
  applyDeviceName(n, { dev: A, name: 'Another', auto: false, at: T + 50 }, T + 1000);
  check('the record handed in is never changed', JSON.stringify(n) === before);

  // Many names: the ones untouched longest go, never the one just set.
  let many: DeviceNames = {};
  const id = (i: number) => `d${String(i).padStart(3, '0')}`.padEnd(22, 'x');
  for (let i = 0; i < MAX_DEVICE_NAMES + 8; i++) many = applyDeviceName(many, { dev: id(i), name: `Phone ${i}`, auto: false, at: T + i }, T + 1000) ?? many;
  check(`at most ${MAX_DEVICE_NAMES} names are kept, the newest`, Object.keys(many).length === MAX_DEVICE_NAMES && !many[id(0)] && !many[id(7)] && !!many[id(8)] && !!many[id(MAX_DEVICE_NAMES + 7)]);
  const old = applyDeviceName(many, { dev: 'old'.padEnd(22, 'y'), name: 'Late news', auto: false, at: T - 99 }, T + 1000)!;
  check('...and the one just set stays, however old its time', Object.keys(old).length === MAX_DEVICE_NAMES && old['old'.padEnd(22, 'y')].name === 'Late news' && !old[id(8)]);
}

// ---------- what is kept (storage, a backup, a device link) ----------
{
  const raw = {
    [A]: { auto: 'Chrome on Windows', autoAt: T, name: 'Work\u0000 laptop', at: T + 1, extra: 'x' },
    [B]: { name: '', at: T + 2 },
    [C]: { auto: 'Safari on iPhone' }, // no time: not kept
    short: { name: 'x', at: T },
    ['bad id with spaces!!!!']: { name: 'x', at: T },
    ['e'.repeat(22)]: 'a string',
    ['f'.repeat(22)]: { name: 7, at: T, auto: '', autoAt: T },
    ['g'.repeat(22)]: { name: 'x'.repeat(500), at: T },
    ['h'.repeat(22)]: { name: 'no time', at: 'soon' },
  };
  const c = cleanDeviceNames(raw);
  check('only well-formed entries are kept, cleaned', Object.keys(c).sort().join() === [A, B, 'g'.repeat(22)].sort().join() && c[A].name === 'Work laptop' && c[A].auto === 'Chrome on Windows' && !('extra' in c[A]) && c['g'.repeat(22)].name === 'x'.repeat(40));
  check('a name taken away is kept as taken away', c[B].name === '' && c[B].at === T + 2);
  check('cleaning twice gives the same', JSON.stringify(cleanDeviceNames(c)) === JSON.stringify(c));
  check('junk gives no names', [undefined, null, 7, 'x', [], [{ name: 'x', at: T }]].every((x) => Object.keys(cleanDeviceNames(x)).length === 0));
  const big: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) big[`k${String(i).padStart(3, '0')}`.padEnd(22, 'z')] = { name: `n${i}`, at: T + i };
  const cut = cleanDeviceNames(big);
  check(`a record with too many names is cut to the ${MAX_DEVICE_NAMES} newest`, Object.keys(cut).length === MAX_DEVICE_NAMES && Object.values(cut).every((e) => e.at! >= T + 100 - MAX_DEVICE_NAMES));
}

// ---------- names of devices that are gone ----------
{
  const names: DeviceNames = { [A]: { auto: 'Chrome on Windows', autoAt: T }, [B]: { name: 'Old phone', at: T }, [C]: { auto: 'Firefox on Linux', autoAt: T + DEVICE_NAME_KEEP_MS } };
  const now = T + DEVICE_NAME_KEEP_MS + 5;
  check('every device is listed: nothing goes', pruneDeviceNames(names, [A, B, C], now) === null);
  const p = pruneDeviceNames(names, [A], now);
  check('a device not listed for a day loses its name', !!p && !!p[A] && !p[B]);
  check('...one named just now stays (its entry in the list may still come)', !!p && !!p[C]);
  check('a listed device keeps its name however old', pruneDeviceNames({ [A]: { auto: 'x', autoAt: 1 } }, [A], now) === null);
}

// ---------- the sync item ----------
{
  const ME = 'me'.padEnd(43, 'M');
  const GROUP = 'g'.repeat(22);
  const item = (more: Record<string, unknown> = {}) => ({ t: 'sync', op: 'devname', peer: ME, dev: A, name: 'Chrome on Windows', auto: true, at: T, ...more });
  const parse = (o: unknown) => decodePayload(new TextEncoder().encode(JSON.stringify(o)));
  const ok = parse(item());
  check('a device\'s own name parses', JSON.stringify(ok) === JSON.stringify(item()));
  check('it survives encode and decode', JSON.stringify(decodePayload(encodePayload(ok as Payload))) === JSON.stringify(item()));
  const typed = parse(item({ name: '  Work‮ laptop\n', auto: false }));
  check('a typed name is cleaned on receive', typed?.t === 'sync' && typed.op === 'devname' && typed.name === 'Work laptop' && typed.auto === false);
  const cleared = parse(item({ name: '', auto: false }));
  check('an empty typed name (taken away) is allowed', cleared?.t === 'sync' && cleared.op === 'devname' && cleared.name === '');
  check('an empty own name is refused', parse(item({ name: '' })) === null && parse(item({ name: '​' })) === null);
  const long = parse(item({ name: 'y'.repeat(160), auto: false }));
  check('a long name is cut to 40', long?.t === 'sync' && long.op === 'devname' && long.name === 'y'.repeat(40));
  check('an absurdly long one is refused outright', parse(item({ name: 'y'.repeat(161) })) === null);
  check('bad fields are refused', [
    item({ dev: 'short' }), item({ dev: 7 }), item({ dev: `${A}x` }), item({ name: 7 }), item({ auto: 'yes' }), item({ auto: undefined }),
    item({ at: 0 }), item({ at: -1 }), item({ at: 1.5 }), item({ at: '1' }), item({ peer: GROUP }), item({ peer: 'nobody' }),
  ].every((x) => parse(x) === null));
  check('unknown fields are dropped', !('host' in (parse(item({ host: 'my-pc.local' })) as object)));
}

// ---------- telling my other devices ----------
{
  const name = 'Chrome on Windows';
  check('one device: nothing to tell', !mustTellDeviceName(undefined, name, []));
  check('never told: tell', mustTellDeviceName(undefined, name, [B]) && mustTellDeviceName(null, name, [B]) && mustTellDeviceName('x', name, [B]) && mustTellDeviceName({ name }, name, [B]));
  check('told the same name to the same devices: nothing', !mustTellDeviceName({ name, ids: [B, C] }, name, [B, C]) && !mustTellDeviceName({ name, ids: [B, C] }, name, [C]));
  check('the name changed: tell', mustTellDeviceName({ name: 'Edge on Windows', ids: [B] }, name, [B]));
  check('a device that was not told: tell', mustTellDeviceName({ name, ids: [B] }, name, [B, C]));
  check('no name: nothing', !mustTellDeviceName(undefined, '', [B]));
}
{
  // A device that tells its name for the first time may have missed mine (it ran an older app): it gets mine again, once.
  const me = 'me000000';
  const ph = 'ph000000';
  const lp = 'lp000000';
  const prev: DeviceNames = { [me]: { auto: 'Brave on Windows', autoAt: 1 } };
  const next: DeviceNames = { ...prev, [ph]: { auto: 'Brave on Android', autoAt: 2 } };
  check('answer: a device whose name is new here', JSON.stringify(newDeviceNames(prev, next, me)) === JSON.stringify([ph]));
  check('answer: the same name again: no answer (never back and forth)', newDeviceNames(next, next, me).length === 0);
  check('answer: never to myself', newDeviceNames({}, next, me).every((id) => id !== me));
  check('answer: a changed name counts as new', newDeviceNames(next, { ...next, [ph]: { auto: 'Chrome on Android', autoAt: 3 } }, me).join() === ph);
  check('answer: a typed name alone is not an announcement', newDeviceNames(prev, { ...prev, [lp]: { name: 'Work', at: 4 } }, me).length === 0);
  const t = untold({ name: 'Brave on Windows', ids: [ph, lp] }, [ph]);
  check('answer: that device is told again', !!t && t.ids.join() === lp && mustTellDeviceName(t, 'Brave on Windows', [ph, lp]));
  check('answer: nothing kept yet: nothing to take back', untold(undefined, [ph]) === null && untold({ ids: 5 }, [ph]) === null);
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
