// `npm run deploy:live`: builds the app and deploys the Worker in worker/
// (cha7's own live server). The live site must run exactly what is on
// GitHub's main, so before anything is built this stops when:
//   - a tracked file has a change that is not committed, or
//   - HEAD is not on origin/main (not pushed).
// Untracked files only get a warning. To deploy anyway:
//   npm run deploy:live -- --allow-unpushed
// Other arguments go to `wrangler deploy`.
//
// The friends' deploy (`npm run deploy`, scripts/deploy-worker.mjs: the
// "Deploy to Cloudflare" button) does not come through here.
//
//   CHA7_DEPLOY_DRY=1   a local check: the questions to git are asked, then
//                       it says what it would run; nothing is built or sent.

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIVE_OVERRIDE, liveGuard } from './deploy-logic.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const allow = args.includes(LIVE_OVERRIDE);
const extra = args.filter((a) => a !== LIVE_OVERRIDE);
const dry = process.env.CHA7_DEPLOY_DRY === '1';
const say = (s) => console.log(`[cha7] ${s}`);

const git = (...a) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' });
const status = git('status', '--porcelain');
const head = git('rev-parse', 'HEAD');
const tip = git('rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main');
const known = status.status === 0 && head.status === 0;
const atTip = known && tip.status === 0 && head.stdout.trim() === tip.stdout.trim();
const pushed = atTip || (known && tip.status === 0 && git('merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main').status === 0);

const guard = liveGuard({ status: known ? status.stdout : null, pushed, atTip, allow });
for (const w of guard.warn) console.warn(`[cha7] WARNING: ${w}`);
if (guard.stop) {
  console.error(`[cha7] STOP: ${guard.stop}`);
  console.error('[cha7] Nothing was built or deployed.');
  process.exit(1);
}

const wranglerBin = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
if (dry) {
  say(`dry: would run npm run build, then wrangler deploy${extra.length ? ` ${extra.join(' ')}` : ''} in worker/`);
  process.exit(0);
}
const build = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: true });
if (build.status !== 0) {
  console.error('[cha7] STOP: the build failed. Nothing was deployed.');
  process.exit(build.status ?? 1);
}
const deploy = spawnSync(process.execPath, [wranglerBin, 'deploy', ...extra], { cwd: join(root, 'worker'), stdio: 'inherit' });
process.exit(deploy.status ?? 1);
