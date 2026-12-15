// Deploys cha7 as ONE Worker (the root wrangler.jsonc): `npm run deploy` at
// the repository root, after `npm run build`. It is the deploy command of a
// "Deploy to Cloudflare" button instance, and works from the command line
// too (after `npx wrangler login`).
//
//  1. Lists the Worker's secrets (names only).
//  2. Makes the ones that are missing: CERT_KEY and the Web Push key pair.
//     A secret that is there is never replaced: a new CERT_KEY would lock
//     every member out. If the list can't be read, the deploy stops.
//  3. ADMIN_BOOTSTRAP (your one-time admin secret): kept if the Worker has it
//     (the Deploy form sets it there before the build), else taken from this
//     deploy's environment, else the deploy stops.
//  4. Uploads code, files and the new secrets in one step, and tells the
//     Worker its own name (WORKER_NAME, for "Usage today").
//
// It prints names only, never a value. Extra arguments go to
// `wrangler deploy` (for example `npm run deploy -- --name my-cha7`).
//
//   CHA7_NEW_WORKER=1   say "this Worker has never been deployed", only if
//                       step 1 stops on a Worker that does not exist yet.
//                       Never on a Worker that exists: it would get new keys.
//   CHA7_DEPLOY_DRY=1   a local check: asks nothing of Cloudflare and sends
//                       nothing; the Worker's secret names come from
//                       CHA7_DRY_SECRETS (comma-separated)

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeVapidPair, randomSecret } from './instance-keys.mjs';
import { ADMIN_SECRET, planSecrets, readSecretList, workerName } from './deploy-logic.mjs';
import { UPSTREAM_REPO, WORKFLOW_PATH, WORKFLOW_SOURCE, addWorkflowLink, repoOf } from './update-logic.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const config = join(root, 'wrangler.jsonc');
const wranglerBin = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const extra = process.argv.slice(2);
const dry = process.env.CHA7_DEPLOY_DRY === '1';
const say = (s) => console.log(`[cha7] ${s}`);
const stop = (s, lines = []) => {
  for (const l of lines) console.error(`[cha7]   | ${l}`);
  console.error(`[cha7] STOP: ${s}`);
  console.error('[cha7] Nothing was deployed and no secret was changed.');
  process.exit(1);
};

// The app must be built, with its 404 page: without that page every unknown
// path would run the Worker's code and count as a request.
for (const f of ['index.html', '404.html'])
  if (!existsSync(join(root, 'web', 'dist', f))) stop(`web/dist/${f} is missing. Run \`npm run build\` first.`);

const named = workerName(readFileSync(config, 'utf8'), process.env, extra);
if (named.stop) stop(named.stop);
const name = named.name;
say(`Worker: ${name} (from ${named.from})`);

// No banner and no notices among the output that is read (the list of secrets is JSON).
const wrangler = (args, opts = {}) => spawnSync(process.execPath, [wranglerBin, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' }, ...opts });

// 1. The Worker's secrets.
const listed = dry
  ? { status: 0, stdout: JSON.stringify((process.env.CHA7_DRY_SECRETS ?? '').split(',').filter(Boolean).map((n) => ({ name: n, type: 'secret_text' }))), stderr: '' }
  : wrangler(['secret', 'list', '--config', config, '--name', name, '--format', 'json']);
const list = readSecretList(listed, process.env.CHA7_NEW_WORKER === '1');
if (list.stop)
  stop(
    `${list.stop} If, and only if, a Worker named "${name}" has never been deployed on this account, run it again with the environment variable CHA7_NEW_WORKER=1. On a Worker that exists, that would make a new membership key and lock every member out.`,
    list.said,
  );
if (list.none) {
  say('no Worker with this name yet: a first deploy. What `wrangler secret list` said:');
  for (const l of list.said) console.log(`[cha7]   | ${l}`);
}
const onWorker = list.names ?? [];
say(`secrets on the Worker: ${onWorker.join(', ') || '(none)'}`);

// 2. and 3. What is missing.
const plan = planSecrets(onWorker, process.env[ADMIN_SECRET] ?? '');
if (plan.stop) stop(plan.stop);
const fresh = {};
if (plan.make.includes('CERT_KEY')) fresh.CERT_KEY = randomSecret();
if (plan.make.includes('VAPID_PUBLIC')) Object.assign(fresh, await makeVapidPair());
if (plan.make.includes(ADMIN_SECRET)) fresh[ADMIN_SECRET] = (process.env[ADMIN_SECRET] ?? '').trim();
say(`${ADMIN_SECRET}: ${plan.admin === 'kept' ? 'on the Worker already, kept' : "taken from this deploy's environment"}`);
say(`secrets made now: ${plan.make.filter((n) => n !== ADMIN_SECRET).join(', ') || '(none)'}`);
say(`secrets kept: ${plan.kept.join(', ') || '(none)'}`);

// 4. Code, files and new secrets in one step. --keep-vars: variables set in the dashboard stay.
const args = ['deploy', '--config', config, '--name', name, '--var', `WORKER_NAME:${name}`, '--keep-vars', ...extra.filter((a, i) => a !== '--name' && extra[i - 1] !== '--name')];
let dir = '';
if (Object.keys(fresh).length) {
  dir = mkdtempSync(join(tmpdir(), 'cha7-deploy-'));
  const file = join(dir, 'secrets.json');
  writeFileSync(file, JSON.stringify(fresh), { mode: 0o600 });
  args.push('--secrets-file', file);
}
let code = 1;
try {
  if (dry) {
    say(`dry: would run wrangler ${args.map((a) => (a.endsWith('secrets.json') ? '<temp file>' : a === config ? 'wrangler.jsonc' : a)).join(' ')}`);
    code = 0;
  } else {
    code = wrangler(args, { stdio: 'inherit' }).status ?? 1;
  }
} finally {
  if (dir) rmSync(dir, { recursive: true, force: true });
}
if (code !== 0) {
  console.error(`[cha7] wrangler deploy failed (exit ${code}).`);
  process.exit(code);
}
if (!dry) {
  say('deployed.');
  if (plan.admin === 'env' || plan.make.includes('CERT_KEY'))
    say('First time: open your new address with /#admin= and your admin secret at the end, once, to become the admin. Then save a backup (Settings > Backup).');
}

// 5. A copy made by the Deploy button does not follow cha7 by itself. Its
// "Update cha7" workflow does that; if the copy came without it, say how to
// add it. Only in Cloudflare's own builds, and only names and links.
const inCi = process.env.WORKERS_CI === '1' || process.env.WORKERS_CI === 'true';
const hasWorkflow = dry && process.env.CHA7_DRY_NO_WORKFLOW === '1' ? false : existsSync(join(root, ...WORKFLOW_PATH.split('/')));
if (inCi && !hasWorkflow) {
  const remote = dry ? (process.env.CHA7_DRY_REMOTE ?? '') : (spawnSync('git', ['-C', root, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8' }).stdout ?? '');
  const repo = repoOf(remote);
  if (repo !== UPSTREAM_REPO) {
    const source = join(root, ...WORKFLOW_SOURCE.split('/'));
    const link = addWorkflowLink(repo, process.env.WORKERS_CI_BRANCH ?? '', existsSync(source) ? readFileSync(source, 'utf8') : '');
    say('This copy has no "Update cha7" workflow, so it will not hear of new versions.');
    if (link) {
      say('To add it, open this link, signed in to GitHub, and press "Commit changes":');
      console.log(link);
    } else say(`To add it: in your copy on GitHub, make the file ${WORKFLOW_PATH} with the text of ${WORKFLOW_SOURCE}.`);
    say('Then, once: Settings > Actions > General > "Allow GitHub Actions to create and approve pull requests".');
  }
}
