// Brings a copy of cha7 (the private repo the "Deploy to Cloudflare" button
// made) up to cha7's newest version. Run by the "Update cha7" workflow in the
// copy (.github/workflows/update-cha7.yml), with a fresh clone of cha7 to
// read from:
//
//   node scripts/update-copy.mjs --upstream <cha7 clone> [--activity <file>] [--body <file>]
//
// with the copy's checkout as the working directory. It is the COPY's own
// script that runs (the one its owner merged), never the clone's: code just
// fetched from cha7 gets no write access to the copy. It changes files in
// that checkout and nothing else: no commit, no push. The workflow then
// puts the changes on the copy's main branch.
//
// Which version of cha7: the newest one that cha7's main branch has pointed
// at for 2 days, by the time GITHUB received the push (--activity: GitHub's
// list of pushes to cha7's main branch, saved by the workflow; without it
// this script asks GitHub itself, the one thing it uses the network for).
// The dates written inside commits are not used: whoever makes a commit
// chooses them. If that list can't be read, nothing is updated.
//
// The copy has no history in common with cha7 (it was seeded, not forked),
// so this is no git merge. It works on files:
// - the copy remembers the cha7 commit it is at (the file .cha7-upstream);
// - what cha7 changed since then is taken over: changed and new files are
//   set to cha7's version, removed files are removed;
// - files cha7 did not change are left alone, the owner's own files too;
// - on the first run (no .cha7-upstream yet) every file of cha7 is set to
//   cha7's version;
// - workflow files are never touched, and the Worker's name in
//   wrangler.jsonc stays the copy's.
//
// Prints what it did. For the workflow it writes to $GITHUB_OUTPUT:
// changed (true/false), short (the new commit, 7 characters).

import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ACTIVITY_PATH, MARKER, UPDATE_DELAY_MS, keepWorkerName, planUpdate, pullRequestBody, pushedBefore, readMarker } from './update-logic.mjs';

const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (msg) => {
  console.error(`[cha7] STOP: ${msg}`);
  process.exit(1);
};
const upstream = arg('--upstream') ? resolve(arg('--upstream')) : '';
const bodyFile = arg('--body');
const copy = process.cwd();
if (!upstream || !existsSync(join(upstream, '.git'))) fail('Give the cha7 clone: --upstream <folder>.');
if (resolve(upstream) === resolve(copy)) fail('Run this in the copy, not in the cha7 clone.');
if (!existsSync(join(copy, '.git'))) fail('The working directory is not a git checkout.');

const git = (dir, ...a) => {
  const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? '').replace(/\r\n/g, '\n') };
};
const lines = (s) => s.split('\n').filter((l) => l !== '');

const out = (k, v) => {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
};

// ---------- Which version: by the time GitHub received each push ----------
const NO_TIMES =
  'GitHub did not say when the commits of cha7 were pushed, so nothing was updated (an update is only taken once it has been on cha7 for 2 days). ' +
  'If this keeps happening, replace .github/workflows/update-cha7.yml in this repo with the current one: DOCS.md of cha7, "Updating a button instance".';
/** GitHub's list of pushes to cha7's main branch: from the workflow's file, or asked for here. null: not readable. */
async function readActivity() {
  const file = arg('--activity');
  try {
    if (file) return JSON.parse(readFileSync(file, 'utf8'));
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    const res = await fetch(`https://api.github.com/${ACTIVITY_PATH}`, {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'cha7-update', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}
const allowed = pushedBefore(await readActivity(), Date.now() - UPDATE_DELAY_MS);
if (!allowed) fail(NO_TIMES);
// Only a commit that is still part of cha7's main branch: one that was taken back since is passed over.
const tip = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/heads/main'].find((r) => git(upstream, 'rev-parse', '--verify', '--quiet', `${r}^{commit}`).ok);
if (!tip) fail('Could not find the main branch in the cha7 clone.');
const pick = allowed.find((sha) => git(upstream, 'cat-file', '-e', `${sha}^{commit}`).ok && git(upstream, 'merge-base', '--is-ancestor', sha, tip).ok);
if (!pick) {
  console.log('[cha7] Nothing on cha7 has been there for 2 days yet.');
  out('changed', 'false');
  process.exit(0);
}
// (Files as they are in cha7, whatever this machine's line-ending setting.)
if (!git(upstream, '-c', 'core.autocrlf=false', 'checkout', '--quiet', '--detach', pick).ok) fail('Could not check out that version of cha7.');

const head = git(upstream, 'rev-parse', 'HEAD');
if (!head.ok || head.out.trim() !== pick) fail('Could not read the cha7 clone.');
const to = pick;
const from = readMarker(existsSync(join(copy, MARKER)) ? readFileSync(join(copy, MARKER), 'utf8') : '');
out('short', to.slice(0, 7));

if (from === to) {
  console.log(`[cha7] Up to date: this copy is at cha7 ${to.slice(0, 7)}.`);
  out('changed', 'false');
  process.exit(0);
}

// What cha7 changed since the commit this copy is at; everything, if that is not known.
const known = from && git(upstream, 'cat-file', '-e', `${from}^{commit}`).ok && git(upstream, 'merge-base', '--is-ancestor', from, to).ok;
let plan;
if (known) {
  const d = git(upstream, '-c', 'core.quotepath=off', 'diff', '--name-status', '--no-renames', from, to);
  if (!d.ok) fail('Could not compare the two versions of cha7.');
  plan = planUpdate({ diff: lines(d.out) });
} else {
  const all = git(upstream, '-c', 'core.quotepath=off', 'ls-tree', '-r', '--name-only', 'HEAD');
  const gone = git(upstream, '-c', 'core.quotepath=off', 'log', '--diff-filter=D', '--no-renames', '--name-only', '--format=');
  if (!all.ok) fail('Could not list the files of cha7.');
  plan = planUpdate({ diff: null, all: lines(all.out), everRemoved: gone.ok ? lines(gone.out) : [] });
}
console.log(`[cha7] ${known ? `cha7 ${from.slice(0, 7)} to ${to.slice(0, 7)}` : `First update of this copy, to cha7 ${to.slice(0, 7)}`}: ${plan.take.length} file(s) to take, ${plan.remove.length} to remove.`);

const inside = (base, p) => {
  const full = resolve(base, p);
  if (!full.startsWith(resolve(base) + (process.platform === 'win32' ? '\\' : '/'))) fail(`A path outside the folder: ${p}`);
  return full;
};
const CONFIG = 'wrangler.jsonc';
const myConfig = existsSync(join(copy, CONFIG)) ? readFileSync(join(copy, CONFIG), 'utf8') : '';
for (const p of plan.take) {
  const src = inside(upstream, p);
  if (!existsSync(src)) continue; // listed, but not a plain file in this checkout
  const dst = inside(copy, p);
  mkdirSync(dirname(dst), { recursive: true });
  if (p === CONFIG) writeFileSync(dst, keepWorkerName(myConfig, readFileSync(src, 'utf8')));
  else copyFileSync(src, dst);
}
for (const p of plan.remove) rmSync(inside(copy, p), { force: true });

// Did anything change besides the marker? (Workflow files and such are skipped: an update of only those is none.)
const status = git(copy, 'status', '--porcelain', '--untracked-files=all');
const dirty = lines(status.out).filter((l) => l.slice(3).replace(/^"|"$/g, '') !== MARKER);
if (!dirty.length) {
  console.log('[cha7] Nothing to update: the files are the same already.');
  out('changed', 'false');
  process.exit(0);
}
writeFileSync(join(copy, MARKER), `${to}\n`);
if (bodyFile) {
  const log = known ? git(upstream, 'log', '--no-merges', '--format=%s', `${from}..${to}`) : { ok: false, out: '' };
  writeFileSync(bodyFile, pullRequestBody({ from, to, subjects: log.ok ? lines(log.out) : [], firstRun: !known }) + '\n');
}
console.log(`[cha7] ${dirty.length} file(s) changed in this checkout.`);
out('changed', 'true');
