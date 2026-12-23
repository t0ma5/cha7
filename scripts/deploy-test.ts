// Unit test for the deploy of the one-Worker setup: scripts/deploy-logic.mjs
// (the decisions), scripts/instance-keys.mjs (the keys), and
// scripts/deploy-worker.mjs itself in dry mode (asks nothing of Cloudflare,
// sends nothing). Run: node scripts/deploy-test.ts

import { spawnSync } from 'node:child_process';
import { webcrypto as crypto } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOOTSTRAP_RE as SHARED_BOOTSTRAP_RE, fromB64url } from '../shared/src/index.ts';
// @ts-expect-error plain .mjs modules, no types
import { BOOTSTRAP_RE, makeVapidPair, randomSecret } from './instance-keys.mjs';
// @ts-expect-error plain .mjs modules, no types
import { LIVE_OVERRIDE, liveGuard, nameArg, planSecrets, readSecretList, workerName } from './deploy-logic.mjs';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------- the keys ----------
check('keys: the admin secret rule is the app\'s own', BOOTSTRAP_RE.source === SHARED_BOOTSTRAP_RE.source && BOOTSTRAP_RE.flags === SHARED_BOOTSTRAP_RE.flags);
const a = randomSecret();
const b = randomSecret();
check('keys: a random secret is 32 bytes, base64url', fromB64url(a)?.length === 32 && /^[A-Za-z0-9_-]{43}$/.test(a));
check('keys: never the same twice', a !== b);
check('keys: a random secret fits as an admin secret', BOOTSTRAP_RE.test(a));
const pair = await makeVapidPair();
const jwk = JSON.parse(pair.VAPID_PRIVATE_JWK);
check('keys: the push private key is a P-256 JWK with kty, crv, x, y, d and nothing else', Object.keys(jwk).sort().join() === 'crv,d,kty,x,y' && jwk.kty === 'EC' && jwk.crv === 'P-256');
check('keys: the push public key is the raw 65-byte point (87 characters)', pair.VAPID_PUBLIC.length === 87 && fromB64url(pair.VAPID_PUBLIC)?.length === 65 && fromB64url(pair.VAPID_PUBLIC)?.[0] === 4);
{
  // The two halves belong together: a signature by the private one verifies with the public one (as worker/src/push.ts uses them).
  const priv = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const pub = await crypto.subtle.importKey('raw', Buffer.from(pair.VAPID_PUBLIC, 'base64url'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const data = new TextEncoder().encode('cha7');
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, data);
  check('keys: the two halves of the push pair belong together', await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, data));
  check('keys: a new pair each time', (await makeVapidPair()).VAPID_PUBLIC !== pair.VAPID_PUBLIC);
}

// ---------- the Worker's name ----------
const cfg = '{\n  // a comment with "name": "not-this"\n  "name": "cha7",\n  "durable_objects": { "bindings": [{ "name": "INBOX" }] }\n}';
check('name: from wrangler.jsonc', workerName(cfg).name === 'cha7');
check('name: the form renamed the project: the build\'s name wins over the file', workerName(cfg, { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'my-chat' }).name === 'my-chat');
check('name: --name on the command line wins over both', workerName(cfg, { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'my-chat' }, ['--name', 'third']).name === 'third');
check('name: an empty build variable is not a name', workerName(cfg, { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: ' ' }).name === 'cha7');
check('name: no name -> stop', !!workerName('{}').stop);
check('name: a name Cloudflare would not take -> stop', !!workerName(cfg, {}, ['--name', 'Bad Name']).stop && !!workerName(cfg, {}, ['--name', '-x']).stop && !!workerName(cfg, { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'a"b' }).stop);

check('name: --name=other is the same as --name other', workerName(cfg, {}, ['--name=other']).name === 'other' && workerName(cfg, {}, ['--name=other']).from === '--name' && workerName(cfg, { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'my-chat' }, ['--minify', '--name=third']).name === 'third');
check('name: --name without a value -> stop, never another name', !!workerName(cfg, {}, ['--name']).stop && !!workerName(cfg, {}, ['--name=']).stop && !!workerName(cfg, { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'my-chat' }, ['--name=']).stop);
check('name: --name=Bad -> stop like any name Cloudflare would not take', !!workerName(cfg, {}, ['--name=Bad Name']).stop);
check('name: an argument that only starts like it is not a name', workerName(cfg, {}, ['--namespace', 'x', '--names=y']).name === 'cha7');
{
  const a = nameArg(['--minify', '--name', 'one', '--dry-run', '--name=two']);
  check('name: taken out of the arguments in both ways of writing it; the last one counts', a.name === 'two' && a.given && a.rest.join() === '--minify,--dry-run');
  check('name: no --name: nothing taken', !nameArg(['--minify']).given && nameArg(['--minify']).rest.join() === '--minify' && nameArg().name === '');
}

// ---------- deploy:live: only what is on GitHub ----------
{
  const clean = liveGuard({ status: '', pushed: true });
  check('live: a clean tree at origin/main goes on, with nothing to say', clean.stop === '' && clean.warn.length === 0);
  const dirty = liveGuard({ status: ' M web/src/lib/a.ts\nM  worker/src/b.ts\n', pushed: true });
  check('live: a tracked file with a change that is not committed -> stop, naming it and the way around', dirty.stop.includes('2 tracked files') && dirty.stop.includes('web/src/lib/a.ts') && dirty.stop.includes(LIVE_OVERRIDE));
  const staged = liveGuard({ status: 'A  new.ts\n', pushed: true });
  check('live: a staged new file is a change that is not committed -> stop', staged.stop.includes('1 tracked file has'));
  const unpushed = liveGuard({ status: '', pushed: false });
  check('live: HEAD not on origin/main -> stop', unpushed.stop.includes('not on origin/main') && unpushed.stop.includes(LIVE_OVERRIDE));
  const both = liveGuard({ status: ' M a.ts\n', pushed: false });
  check('live: both -> one stop that says both', both.stop.includes('1 tracked file has') && both.stop.includes('not on origin/main'));
  const untracked = liveGuard({ status: '?? .claude/\n?? notes.txt\n', pushed: true });
  check('live: untracked files only warn', untracked.stop === '' && untracked.warn.length === 1 && untracked.warn[0].includes('2 untracked files') && untracked.warn[0].includes('notes.txt'));
  const mixed = liveGuard({ status: '?? x.txt\n M a.ts\n', pushed: true });
  check('live: untracked next to a changed file: the stop is for the changed one, the warning stays', mixed.stop.includes('1 tracked file has') && !mixed.stop.includes('x.txt') && mixed.warn.length === 1);
  const forced = liveGuard({ status: ' M a.ts\n', pushed: false, allow: true });
  check(`live: ${LIVE_OVERRIDE} goes on, and says what it deploys`, forced.stop === '' && forced.warn.some((w: string) => w.includes('not on GitHub') && w.includes('a.ts')));
  check('live: git gives no answer -> stop (the override goes on)', liveGuard({ status: null, pushed: false }).stop.includes('git could not be asked') && liveGuard({ status: null, pushed: false, allow: true }).stop === '');
  const behind = liveGuard({ status: '', pushed: true, atTip: false });
  check('live: an older commit that is on origin/main goes on, with a warning', behind.stop === '' && behind.warn.some((w: string) => w.includes('older commit')));
  check('live: the override changes nothing on a clean, pushed tree', liveGuard({ status: '', pushed: true, allow: true }).warn.length === 0);
  // The script itself, dry: asks git about this folder, builds and sends nothing.
  const live = (args: string[] = []) => {
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'deploy-live.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CHA7_DEPLOY_DRY: '1' } });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const git = (...a: string[]) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' });
  const st = git('status', '--porcelain');
  if (st.status !== 0) console.log('SKIP  the dry runs of scripts/deploy-live.mjs (no git here)');
  else {
    const changed = st.stdout.split('\n').some((l) => l.trim() && !l.startsWith('??'));
    const isPushed = git('merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main').status === 0;
    const plain = live();
    if (changed || !isPushed) check('live, dry: this folder has changes that are not on GitHub -> stops before the build, exit 1', plain.code === 1 && plain.out.includes('STOP:') && plain.out.includes('Nothing was built or deployed') && !plain.out.includes('would run'), plain.out);
    else check('live, dry: this folder is what is on GitHub -> would build and deploy', plain.code === 0 && plain.out.includes('would run npm run build, then wrangler deploy'), plain.out);
    const over = live([LIVE_OVERRIDE, '--minify']);
    check(`live, dry: with ${LIVE_OVERRIDE} it goes on; the override is not passed to wrangler, other arguments are`, over.code === 0 && over.out.includes('would run npm run build, then wrangler deploy --minify in worker/') && !(over.out.split(String.fromCharCode(10)).find((l) => l.includes('would run')) ?? LIVE_OVERRIDE).includes(LIVE_OVERRIDE), over.out);
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  check('live: `npm run deploy:live` goes through the check; `npm run deploy` (the button) does not', pkg.scripts['deploy:live'] === 'node scripts/deploy-live.mjs' && pkg.scripts.deploy === 'node scripts/deploy-worker.mjs' && !readFileSync(join(root, 'scripts', 'deploy-worker.mjs'), 'utf8').includes('liveGuard'));
}

// ---------- the list of secrets ----------
const ok = (names: string[]) => ({ status: 0, stdout: JSON.stringify(names.map((name) => ({ name, type: 'secret_text' }))), stderr: '' });
check('list: names read', readSecretList(ok(['CERT_KEY', 'ADMIN_BOOTSTRAP'])).names.join() === 'CERT_KEY,ADMIN_BOOTSTRAP');
check('list: an empty list is a Worker with no secrets', readSecretList(ok([])).names.length === 0);
check('list: the list among other lines (a banner before, a notice after) is still read', readSecretList({ status: 0, stdout: ' wrangler 4.173.1\n--------\n[\n  { "name": "CERT_KEY", "type": "secret_text" }\n]\nA notice.\n', stderr: '' }).names?.join() === 'CERT_KEY');
check('list: an empty list among other lines is no secrets, not a failure', readSecretList({ status: 0, stdout: 'banner\n[]\n', stderr: '' }).names?.length === 0);
check('list: not JSON -> stop', !!readSecretList({ status: 0, stdout: 'Secrets:\n- CERT_KEY', stderr: '' }).stop);
check('list: JSON of another shape -> stop', !!readSecretList({ status: 0, stdout: '{"a":1}', stderr: '' }).stop && !!readSecretList({ status: 0, stdout: '[1,2]', stderr: '' }).stop);
for (const said of ['Worker "cha7" not found.', 'This Worker does not exist on your account. [code: 10007]', 'workers.api.error.script_not_found', 'A request to the Cloudflare API failed.\n  script not found [code: 10007]'])
  check(`list: "${said.split('\n')[0].slice(0, 44)}" -> no Worker yet`, readSecretList({ status: 1, stdout: '', stderr: said }).none === true);
check('list: no Worker yet keeps what wrangler said (for the log)', readSecretList({ status: 1, stdout: '', stderr: 'Worker "cha7" not found.' }).said.join() === 'Worker "cha7" not found.');
for (const said of ['Authentication error [code: 10000]', 'fetch failed', 'You are not logged in.', 'Too many requests', ''])
  check(`list: "${said}" -> stop (never taken for "no Worker yet")`, !!readSecretList({ status: 1, stdout: '', stderr: said }).stop);
check('list: a failure with exit 1 and a JSON list on stdout is still a failure', !!readSecretList({ status: 1, stdout: '[]', stderr: 'timeout' }).stop);
check('list: the owner says it is the first deploy (CHA7_NEW_WORKER=1) -> no Worker yet', readSecretList({ status: 1, stdout: '', stderr: 'words not known here' }, true).none === true);
check('list: ...but a list that was read is used whatever the owner says', readSecretList(ok(['CERT_KEY']), true).names.join() === 'CERT_KEY');

// ---------- what to make, what to keep ----------
const GOOD = 'abcdefghijklmnopqrstuv-_';
const all = ['CERT_KEY', 'VAPID_PRIVATE_JWK', 'VAPID_PUBLIC', 'ADMIN_BOOTSTRAP'];
{
  // The Deploy button: the form has put ADMIN_BOOTSTRAP on the Worker before the build.
  const p = planSecrets(['ADMIN_BOOTSTRAP']);
  check('plan: the button\'s first deploy: the three keys are made, the admin secret is kept', p.make.join() === 'CERT_KEY,VAPID_PRIVATE_JWK,VAPID_PUBLIC' && p.kept.join() === 'ADMIN_BOOTSTRAP' && p.admin === 'kept' && !p.stop);
}
{
  const p = planSecrets(all);
  check('plan: a later deploy: nothing made, all four kept', p.make.length === 0 && p.kept.join() === all.join() && p.admin === 'kept');
  const q = planSecrets(all, GOOD);
  check('plan: a later deploy never replaces the admin secret from the environment', q.make.length === 0 && q.admin === 'kept');
  const r = planSecrets([...all, 'TURN_KEY_ID', 'CF_ANALYTICS_TOKEN']);
  check('plan: other secrets on the Worker change nothing', r.make.length === 0 && r.kept.join() === all.join());
}
{
  // From the command line: no Worker yet, the admin secret in the environment.
  const p = planSecrets([], GOOD);
  check('plan: first deploy from the command line: all four go up, the admin secret from the environment', p.make.join() === all.join() && p.kept.length === 0 && p.admin === 'env');
  check('plan: spaces around the admin secret are cut', planSecrets([], `  ${GOOD}\n`).admin === 'env');
}
check('plan: no admin secret anywhere -> stop, nothing made', !!planSecrets([]).stop && planSecrets([]).make === undefined && !!planSecrets(['CERT_KEY', 'VAPID_PRIVATE_JWK', 'VAPID_PUBLIC'], '  ').stop);
for (const bad of ['short', 'has spaces in it but is long enough', 'x'.repeat(129), 'ümlaut-ümlaut-ümlaut-ümlaut', 'abcdefghijklmnopqrstu' + String.fromCharCode(9) + 'x'])
  check(`plan: an admin secret that does not fit (${bad.slice(0, 12)}…) -> stop`, !!planSecrets([], bad).stop);
// A password generator's secret, symbols and all, fits.
check('plan: a secret with symbols is taken', planSecrets([], 'Q7!x:Kp>2}mJ*ihc@Y$r^w&L(9)<#%').admin === 'env');
check('plan: only one half of the push pair on the Worker -> stop', !!planSecrets(['CERT_KEY', 'ADMIN_BOOTSTRAP', 'VAPID_PUBLIC']).stop && !!planSecrets(['CERT_KEY', 'ADMIN_BOOTSTRAP', 'VAPID_PRIVATE_JWK']).stop);
check('plan: a push pair but no CERT_KEY -> stop (not made by guess)', !!planSecrets(['ADMIN_BOOTSTRAP', 'VAPID_PRIVATE_JWK', 'VAPID_PUBLIC']).stop);
{
  const p = planSecrets(['CERT_KEY', 'ADMIN_BOOTSTRAP']);
  check('plan: CERT_KEY there, no push pair: only the pair is made, CERT_KEY is never made again', p.make.join() === 'VAPID_PRIVATE_JWK,VAPID_PUBLIC' && p.kept.join() === 'CERT_KEY,ADMIN_BOOTSTRAP');
}

// ---------- the script itself, dry ----------
const built = existsSync(join(root, 'web', 'dist', 'index.html')) && existsSync(join(root, 'web', 'dist', '404.html'));
if (!built) {
  console.log('SKIP  the dry runs of scripts/deploy-worker.mjs (web/dist is not built: npm run build)');
} else {
  const temps = () => readdirSync(tmpdir()).filter((f) => f.startsWith('cha7-deploy-')).length;
  const before = temps();
  const run = (env: Record<string, string>, args: string[] = []) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ADMIN_BOOTSTRAP|CHA7_|CLOUDFLARE_|WORKERS_CI)/.test(k)));
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'deploy-worker.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...clean, CHA7_DEPLOY_DRY: '1', ...env } });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const first = run({ CHA7_DRY_SECRETS: 'ADMIN_BOOTSTRAP' });
  check('dry: the button\'s first deploy goes through', first.code === 0, first.out);
  check('dry: ...makes the three keys, keeps the admin secret', first.out.includes('secrets made now: CERT_KEY, VAPID_PRIVATE_JWK, VAPID_PUBLIC') && first.out.includes('secrets kept: ADMIN_BOOTSTRAP') && first.out.includes('ADMIN_BOOTSTRAP: on the Worker already, kept'));
  check('dry: ...and would upload them with the code in one step, telling the Worker its name', /would run wrangler deploy --config wrangler\.jsonc --name cha7 --var WORKER_NAME:cha7 --keep-vars --secrets-file <temp file>/.test(first.out), first.out);
  const again = run({ CHA7_DRY_SECRETS: 'ADMIN_BOOTSTRAP,CERT_KEY,VAPID_PRIVATE_JWK,VAPID_PUBLIC' });
  check('dry: a second deploy makes nothing and sends no secrets file', again.code === 0 && again.out.includes('secrets made now: (none)') && again.out.includes('secrets kept: CERT_KEY, VAPID_PRIVATE_JWK, VAPID_PUBLIC, ADMIN_BOOTSTRAP') && !again.out.includes('--secrets-file'));
  const renamed = run({ CHA7_DRY_SECRETS: 'ADMIN_BOOTSTRAP', CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'my-chat' });
  check('dry: a project renamed in the form: that Worker, and that name for the Usage card', renamed.code === 0 && renamed.out.includes('--name my-chat --var WORKER_NAME:my-chat'), renamed.out);
  const SECRET = 'Zq9-secret-value-that-must-not-show_1';
  const cli = run({ ADMIN_BOOTSTRAP: SECRET });
  check('dry: from the command line: the admin secret is taken from the environment', cli.code === 0 && cli.out.includes("taken from this deploy's environment") && cli.out.includes('secrets made now: CERT_KEY, VAPID_PRIVATE_JWK, VAPID_PUBLIC'));
  check('dry: no value is ever printed', !cli.out.includes(SECRET) && !/[A-Za-z0-9_-]{43}/.test(cli.out.replace(/[A-Z_]{20,}/g, '')) && !cli.out.includes('"kty"'), cli.out);
  const none = run({});
  check('dry: no admin secret anywhere -> stops with what to do, exit 1', none.code === 1 && none.out.includes('STOP: ADMIN_BOOTSTRAP is not set') && none.out.includes('Nothing was deployed') && !none.out.includes('would run'));
  const bad = run({ ADMIN_BOOTSTRAP: 'too short' });
  check('dry: an admin secret that does not fit -> stops, and does not print it', bad.code === 1 && bad.out.includes('STOP: ADMIN_BOOTSTRAP must be 22 to 128') && !bad.out.includes('too short'));
  const half = run({ CHA7_DRY_SECRETS: 'ADMIN_BOOTSTRAP,CERT_KEY,VAPID_PUBLIC' });
  check('dry: half a push pair -> stops', half.code === 1 && half.out.includes('STOP: Only one half'));
  const extra = run({ CHA7_DRY_SECRETS: 'ADMIN_BOOTSTRAP' }, ['--name', 'other', '--minify']);
  check('dry: extra arguments go to wrangler deploy, --name once', extra.code === 0 && extra.out.includes('--name other --var WORKER_NAME:other --keep-vars --minify') && (extra.out.split('would run')[1]?.match(/--name/g) ?? []).length === 1, extra.out);
  const eq = run({ CHA7_DRY_SECRETS: 'ADMIN_BOOTSTRAP' }, ['--name=other', '--minify']);
  check('dry: --name=other deploys to that Worker, and is not passed on a second time', eq.code === 0 && eq.out.includes('Worker: other (from --name)') && eq.out.includes('--name other --var WORKER_NAME:other --keep-vars --minify') && !eq.out.includes('--name=other'), eq.out);
  const noValue = run({ CHA7_DRY_SECRETS: 'ADMIN_BOOTSTRAP' }, ['--name']);
  check('dry: --name without a value -> stops, nothing deployed', noValue.code === 1 && noValue.out.includes('STOP: --name needs a value') && !noValue.out.includes('would run'), noValue.out);
  check('dry: no temp file with secrets is left behind', temps() === before, `${before} -> ${temps()}`);

  // The "Update cha7" workflow: a copy that came without it is told how to add it.
  const all4 = 'ADMIN_BOOTSTRAP,CERT_KEY,VAPID_PRIVATE_JWK,VAPID_PUBLIC';
  const ci = { CHA7_DRY_SECRETS: all4, WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main' };
  const TOKEN = 'ghs_TokenThatMustNotShow123';
  const hint = run({ ...ci, CHA7_DRY_NO_WORKFLOW: '1', CHA7_DRY_REMOTE: `https://x-access-token:${TOKEN}@github.com/miclusty/cha7.git` });
  check('dry: a copy without the update workflow gets a link to add it, in its own repo', hint.code === 0 && hint.out.includes('has no "Update cha7" workflow') && hint.out.includes('https://github.com/miclusty/cha7/new/main?filename=.github%2Fworkflows%2Fupdate-cha7.yml&value='), hint.out.slice(0, 900));
  check('dry: ...and that nothing else is needed (no GitHub setting: updates go straight to main)', hint.out.includes('updates by itself') && !hint.out.includes('Allow GitHub Actions'));
  check('dry: ...never a login from the repo\'s address', !hint.out.includes(TOKEN) && !hint.out.includes('x-access-token'));
  const noRepo = run({ ...ci, CHA7_DRY_NO_WORKFLOW: '1', CHA7_DRY_REMOTE: '' });
  check('dry: the repo is not known -> says which file to make, no link', noRepo.code === 0 && noRepo.out.includes('make the file .github/workflows/update-cha7.yml') && !noRepo.out.includes('/new/'));
  const has = run({ ...ci, CHA7_DRY_REMOTE: 'https://github.com/miclusty/cha7.git' });
  check('dry: a copy that has the workflow is told nothing', has.code === 0 && !has.out.includes('Update cha7'));
  const local = run({ CHA7_DRY_SECRETS: all4, CHA7_DRY_NO_WORKFLOW: '1', CHA7_DRY_REMOTE: 'https://github.com/miclusty/cha7.git' });
  check('dry: outside Cloudflare\'s builds nothing is said about it', local.code === 0 && !local.out.includes('Update cha7'));
  const own = run({ ...ci, CHA7_DRY_NO_WORKFLOW: '1', CHA7_DRY_REMOTE: 'https://github.com/t0ma5/cha7.git' });
  check('dry: cha7\'s own repo is never told to add it', own.code === 0 && !own.out.includes('Update cha7'));
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
