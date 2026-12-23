// Unit test for shared/src/origin.ts: which page addresses an instance takes
// (ALLOWED_ORIGINS, or its own address when that is not set), and which
// address a push names as contact. Also: which POST /share the service worker
// takes as a share from the device (web/public/sw.js `shareAllowed`).
// Run: node scripts/origin-test.ts

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { allowedOrigins, originAllowed, pushContact } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const OWN = 'https://chat.example.org';
const LIVE = 'https://cha7.pages.dev,https://cha7.boxtaiwan.com';

// ---------- the list ----------
check('list: not set -> empty', allowedOrigins(undefined).length === 0 && allowedOrigins(null).length === 0);
check('list: empty or only commas and spaces -> empty', allowedOrigins('').length === 0 && allowedOrigins(' , ,').length === 0);
check('list: trimmed, empty entries dropped', JSON.stringify(allowedOrigins(' https://a.example , ,https://b.example,')) === '["https://a.example","https://b.example"]');

// ---------- who may connect ----------
// Not set: only the own address.
for (const raw of [undefined, null, '', '  ', ',', ' , ']) {
  const label = raw === undefined ? 'unset' : raw === null ? 'null' : JSON.stringify(raw);
  check(`not set (${label}): the own address passes`, originAllowed(OWN, raw, OWN));
  check(`not set (${label}): another site is refused`, !originAllowed('https://evil.example', raw, OWN));
  check(`not set (${label}): no Origin is refused`, !originAllowed('', raw, OWN));
}
check('not set: the same host over http is another address', !originAllowed('http://chat.example.org', undefined, OWN));
check('not set: another port is another address', !originAllowed('https://chat.example.org:8443', undefined, OWN));
check('not set: a local page passes only on the local server itself', originAllowed('http://127.0.0.1:8801', undefined, 'http://127.0.0.1:8801') && !originAllowed('http://127.0.0.1:8801', undefined, OWN));

// Set: only the list (as the live instance).
check('set: a listed address passes', originAllowed('https://cha7.pages.dev', LIVE, 'https://cha7.pages.dev') && originAllowed('https://cha7.boxtaiwan.com', LIVE, 'https://cha7.pages.dev'));
check('set: another site is refused', !originAllowed('https://evil.example', LIVE, 'https://cha7.pages.dev'));
check('set: the own address is refused when it is not on the list', !originAllowed(OWN, LIVE, OWN));
check('set: no Origin is refused', !originAllowed('', LIVE, 'https://cha7.pages.dev'));
check('set: no Origin is refused even with an empty entry in the list', !originAllowed('', 'https://cha7.pages.dev,', OWN) && !originAllowed('', ',https://cha7.pages.dev', OWN));
check('set: part of a listed address is not a match', !originAllowed('https://cha7.pages.dev.evil.example', LIVE, OWN) && !originAllowed('https://cha7.pages', LIVE, OWN));

// ---------- the push contact ----------
check('push: the address the device subscribed from', pushContact(OWN, undefined) === OWN);
check('push: it wins over the list', pushContact('https://cha7.boxtaiwan.com', LIVE) === 'https://cha7.boxtaiwan.com');
check('push: a subscription without one -> the first of the list', pushContact(null, LIVE) === 'https://cha7.pages.dev' && pushContact(undefined, LIVE) === 'https://cha7.pages.dev' && pushContact('', LIVE) === 'https://cha7.pages.dev');
check('push: the first USABLE entry of the list', pushContact(null, 'http://localhost:8788, https://chat.example.org') === OWN);
check('push: neither -> no contact, never another instance', pushContact(null, undefined) === '' && pushContact(null, '') === '' && pushContact(null, 'http://localhost:8788') === '');
check('push: a stored value that is no https address is not used', pushContact('javascript:alert(1)', undefined) === '' && pushContact('https://a.example/path', undefined) === '' && pushContact('http://chat.example.org', LIVE) === 'https://cha7.pages.dev');
check('push: local addresses only in local development', pushContact('http://127.0.0.1:8801', undefined) === '' && pushContact('http://127.0.0.1:8801', undefined, true) === 'http://127.0.0.1:8801' && pushContact('http://localhost:8788', undefined, true) === 'http://localhost:8788');
check('push: local development still refuses other http hosts', pushContact('http://chat.example.org', undefined, true) === '');

// ---------- shared into the app: POST /share in the service worker (web/public/sw.js) ----------
{
  // The worker is a plain script: it is run here with stand-ins, and its own function is asked.
  const ctx = vm.createContext({ self: { addEventListener() {}, location: { origin: OWN } }, URL, Response, Number });
  vm.runInContext(readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8'), ctx);
  const allowed = (o: { mode?: string; destination?: string; referrer?: string; headers?: Record<string, string> }): boolean =>
    vm.runInContext('shareAllowed', ctx)({ mode: 'navigate', destination: 'document', referrer: '', ...o, headers: new Headers(o.headers ?? {}) }, OWN);
  check('share: from the share sheet (a page load nobody started, no referrer) -> taken', allowed({}) && allowed({ headers: { 'Sec-Fetch-Site': 'none' } }) && allowed({ headers: { Origin: 'null' } }));
  check('share: from the app itself -> taken', allowed({ referrer: `${OWN}/`, headers: { 'Sec-Fetch-Site': 'same-origin', Origin: OWN } }));
  check('share: from an app that names itself (android-app://) -> taken', allowed({ referrer: 'android-app://com.example.photos/' }));
  check('share: a form on another site -> not taken', !allowed({ referrer: 'https://other.example/page' }) && !allowed({ headers: { 'Sec-Fetch-Site': 'cross-site' } }) && !allowed({ headers: { Origin: 'https://other.example' } }));
  check('share: a sister address is another site', !allowed({ headers: { 'Sec-Fetch-Site': 'same-site' } }) && !allowed({ referrer: 'https://files.example.org/' }));
  check('share: a referrer that is no address -> not taken', !allowed({ referrer: 'not an address' }));
  check('share: inside a frame, or not a page load -> not taken', !allowed({ destination: 'iframe' }) && !allowed({ mode: 'cors' }) && !allowed({ mode: 'no-cors' }));
  check('share: a body that says it is over the limit is not read', !allowed({ headers: { 'Content-Length': String(600 * 1024 * 1024) } }) && allowed({ headers: { 'Content-Length': String(100 * 1024 * 1024) } }));
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
