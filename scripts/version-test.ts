// Unit test for shared/src/version.ts and the built /version.json: the file
// says the build, the protocol version and the build day; the app's update
// check looks at the build alone. Run: node scripts/version-test.ts
// (the checks of the built file need `npm run build` first).

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION, readVersion, updateBuild, versionFile } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------- what the build writes ----------
const at = Date.UTC(2026, 11, 15, 23, 59, 59);
const f = versionFile('0123456789abcdef0123', at);
check('file: build, v and built, nothing else', JSON.stringify(f) === `{"build":"0123456789abcdef0123","v":${PROTOCOL_VERSION},"built":"2026-12-15"}`, JSON.stringify(f));
check('file: v is the protocol version constant, never typed twice', f.v === PROTOCOL_VERSION && Number.isInteger(PROTOCOL_VERSION));
check('file: built is the UTC day, the day only', versionFile('x', at + 1000).built === '2026-12-16' && versionFile('x', Date.UTC(2027, 0, 1)).built === '2027-01-01' && /^\d{4}-\d{2}-\d{2}$/.test(f.built));

// ---------- the app's update check: `build` alone ----------
const OWN = '0123456789abcdef0123';
check('update: the same build is no update', updateBuild(f, OWN) === null);
check('update: another build is', updateBuild({ ...f, build: 'ffffffffffffffffffff' }, OWN) === 'ffffffffffffffffffff');
check('update: a new build day with the same build is no update', updateBuild({ ...f, built: '2027-01-01' }, OWN) === null);
check('update: another protocol version with the same build is no update', updateBuild({ ...f, v: PROTOCOL_VERSION + 1 }, OWN) === null);
check('update: a file from before (only `build`) still works, both ways', updateBuild({ build: OWN }, OWN) === null && updateBuild({ build: 'other' }, OWN) === 'other');
check('update: the static site\'s file (another build) makes an open app offer "Update"', updateBuild({ build: 'static-site' }, OWN) === 'static-site');
check('update: no build, an empty one, junk: no update', updateBuild({}, OWN) === null && updateBuild({ build: '' }, OWN) === null && updateBuild({ build: 5 }, OWN) === null && updateBuild(null, OWN) === null && updateBuild('x', OWN) === null && updateBuild([], OWN) === null);
check('update: a page that does not know its own build takes any build as newer (as before)', updateBuild(f, '') === f.build);

// ---------- another server's file, read with care ----------
check('read: all three fields', JSON.stringify(readVersion(f)) === JSON.stringify({ build: f.build, v: f.v, built: f.built }));
check('read: a file from before says "unknown" for the new fields, no error', JSON.stringify(readVersion({ build: 'abc' })) === '{"build":"abc","v":null,"built":null}');
check('read: v must be a whole number above 0', readVersion({ v: '5' }).v === null && readVersion({ v: 5.5 }).v === null && readVersion({ v: 0 }).v === null && readVersion({ v: -1 }).v === null && readVersion({ v: 7 }).v === 7);
check('read: built must be a day', readVersion({ built: '2026-12-15T10:00:00Z' }).built === null && readVersion({ built: 'yesterday' }).built === null && readVersion({ built: 20261215 }).built === null);
check('read: junk gives three unknowns', JSON.stringify(readVersion(null)) === '{"build":null,"v":null,"built":null}' && JSON.stringify(readVersion('<html>')) === '{"build":null,"v":null,"built":null}' && readVersion({ build: 'x'.repeat(65) }).build === null);

// ---------- the built file ----------
const dist = join(root, 'web', 'dist');
if (!existsSync(join(dist, 'version.json'))) {
  console.log('SKIP  the built /version.json (web/dist is not built: npm run build)');
} else {
  const raw = readFileSync(join(dist, 'version.json'), 'utf8');
  const built = JSON.parse(raw) as Record<string, unknown>;
  check('built: build, v, built', Object.keys(built).join() === 'build,v,built', raw);
  check('built: the build is 20 hex characters', typeof built.build === 'string' && /^[0-9a-f]{20}$/.test(built.build));
  check('built: v is this code\'s protocol version', built.v === PROTOCOL_VERSION);
  const today = new Date().toISOString().slice(0, 10);
  check('built: the day is a day, not in the future', typeof built.built === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(built.built) && built.built <= today, String(built.built));
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const own = /<meta name="cha7-build" content="([0-9a-f]{20})"/.exec(html)?.[1] ?? '';
  check('built: the page knows the same build, so a fresh page sees no update', own === built.build && updateBuild(built, own) === null);
  check('built: nothing else is in the file (no name, no address, no counts)', raw.length < 80);
  const site = join(root, 'web', 'dist-pages', 'version.json');
  if (existsSync(site)) {
    const s = JSON.parse(readFileSync(site, 'utf8')) as Record<string, unknown>;
    // The landing site has no app and no server behind it: it says no protocol version.
    check('landing site: its file has another build and no protocol version', s.build === 'static-site' && s.v === undefined && s.built === undefined && readVersion(s).v === null);
  }
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
