// Unit test for the "Update cha7" workflow of a button copy:
// scripts/update-logic.mjs (the decisions) and scripts/update-copy.mjs itself,
// run on two small git repos made here (a stand-in for cha7, and a copy
// seeded from it with no history in common). No network, no GitHub.
// Run: node scripts/update-test.ts

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain .mjs module, no types
import { ACTIVITY_PAGE, ACTIVITY_PATH, MARKER, UPDATE_DELAY_MS, UPSTREAM_REPO, WORKFLOW_PATH, WORKFLOW_SOURCE, addWorkflowLink, keepWorkerName, planUpdate, pullRequestBody, pushedBefore, readMarker, repoOf, untouched } from './update-logic.mjs';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

// ---------- the marker ----------
check('marker: a commit id is read', readMarker(`${A}\n`) === A && readMarker(`  ${A}  some words\n`) === A);
check('marker: no file, an empty one, or other text -> none', readMarker(undefined) === '' && readMarker('') === '' && readMarker('main') === '' && readMarker(A.slice(1)) === '' && readMarker(A.toUpperCase()) === '');

// ---------- which version: by the time GitHub received the push ----------
{
  const DAY = 24 * 3600_000;
  const now = Date.UTC(2026, 11, 23, 12);
  const cutoff = now - UPDATE_DELAY_MS;
  const C = 'c'.repeat(40);
  const push = (after: string, at: number, more: Record<string, unknown> = {}) => ({ id: 1, before: A, after, ref: 'refs/heads/main', timestamp: new Date(at).toISOString(), activity_type: 'push', ...more });
  check('when: the wait is 2 days, and the question goes to cha7\'s main branch', UPDATE_DELAY_MS === 2 * DAY && ACTIVITY_PATH === `repos/${UPSTREAM_REPO}/activity?ref=refs/heads/main&per_page=100` && ACTIVITY_PAGE === 100);
  check('when: a push received 2 days ago or earlier may be taken, a later one not', JSON.stringify(pushedBefore([push(C, now - DAY), push(B, now - 3 * DAY), push(A, now - 9 * DAY)], cutoff)) === JSON.stringify([B, A]));
  check('when: exactly 2 days counts', JSON.stringify(pushedBefore([push(B, cutoff)], cutoff)) === JSON.stringify([B]) && JSON.stringify(pushedBefore([push(B, cutoff + 1)], cutoff)) === '[]');
  check('when: the order of the answer does not matter, newest push first', JSON.stringify(pushedBefore([push(A, now - 9 * DAY), push(B, now - 3 * DAY)], cutoff)) === JSON.stringify([B, A]));
  check('when: nothing old enough -> nothing to take (not an error)', JSON.stringify(pushedBefore([push(C, now - DAY)], cutoff)) === '[]' && JSON.stringify(pushedBefore([], cutoff)) === '[]');
  check('when: a commit named twice is listed once; a deleted branch is no commit', JSON.stringify(pushedBefore([push(B, now - 3 * DAY), push('0'.repeat(40), now - 4 * DAY), push(B, now - 5 * DAY)], cutoff)) === JSON.stringify([B]));
  const bad = [null, 'x', {}, { message: 'API rate limit exceeded' }, [push(B, now - 3 * DAY), null], [{ ...push(B, now - 3 * DAY), timestamp: 'soon' }], [{ ...push(B, now - 3 * DAY), timestamp: 5 }], [push('main', now - 3 * DAY)], [push(B.toUpperCase(), now - 3 * DAY)], [push(B, now - 3 * DAY, { ref: 'refs/heads/other' })]];
  check('when: an answer that is no list of pushes to main -> no update', bad.every((a) => pushedBefore(a, cutoff) === null));
  check('when: a full page with nothing old enough in it -> no update (older pushes may exist)', pushedBefore(Array.from({ length: ACTIVITY_PAGE }, (_, i) => push(C, now - i * 60_000)), cutoff) === null && pushedBefore(Array.from({ length: ACTIVITY_PAGE }, (_, i) => push(i ? C : B, i ? now - i * 60_000 : now - 3 * DAY)), cutoff)?.join() === B);
  check('when: no time at all -> no update', pushedBefore([push(B, now - 3 * DAY)], NaN) === null);
}

// ---------- what is taken, what is removed ----------
check('never touched: workflow files and the marker', untouched('.github/workflows/update-cha7.yml') && untouched('.github/workflows/other.yml') && untouched(MARKER) && !untouched('.github/ISSUE_TEMPLATE/config.yml') && !untouched('wrangler.jsonc'));
{
  const p = planUpdate({ diff: ['M\tworker/src/inbox.ts', 'A\tweb/public/404.html', 'D\told/file.ts', 'M\t.github/workflows/update-cha7.yml', 'D\t.github/workflows/gone.yml', `A\t${MARKER}`, 'M\tname with spaces.md', 'T\tscripts/x.mjs', ''] });
  check('since the last update: changed and new files are taken', p.take.join() === 'name with spaces.md,scripts/x.mjs,web/public/404.html,worker/src/inbox.ts', p.take.join());
  check('since the last update: removed files are removed', p.remove.join() === 'old/file.ts');
  check('since the last update: workflow files and the marker are left out, both ways', !p.take.some(untouched) && !p.remove.some(untouched));
  check('since the last update: nothing changed -> nothing to do', planUpdate({ diff: [] }).take.length === 0 && planUpdate({ diff: [] }).remove.length === 0);
}
{
  const p = planUpdate({ diff: null, all: ['README.md', 'worker/src/inbox.ts', '.github/workflows/update-cha7.yml', 'back/again.ts'], everRemoved: ['old/file.ts', 'back/again.ts', 'old/file.ts', '.github/workflows/gone.yml'] });
  check('first update: every file of cha7 is taken, workflow files left out', p.take.join() === 'README.md,back/again.ts,worker/src/inbox.ts', p.take.join());
  check('first update: what cha7 once had and removed goes; a path that came back stays', p.remove.join() === 'old/file.ts', p.remove.join());
}

// ---------- the Worker's name ----------
const mine = '{\n  // my copy\n  "name": "my-chat",\n  "main": "worker/src/index.ts"\n}\n';
const theirs = '{\n  // cha7\n  "name": "cha7",\n  "main": "worker/src/index.ts",\n  "durable_objects": { "bindings": [{ "name": "INBOX" }] }\n}\n';
check('name: the copy\'s Worker name stays, the rest is cha7\'s', keepWorkerName(mine, theirs) === theirs.replace('"name": "cha7"', '"name": "my-chat"'));
check('name: only the first "name" (the Worker\'s) is changed', keepWorkerName(mine, theirs).includes('{ "name": "INBOX" }'));
check('name: the same name -> cha7\'s file as it is', keepWorkerName(theirs, theirs) === theirs);
check('name: a copy without the file, or without a name -> cha7\'s file', keepWorkerName('', theirs) === theirs && keepWorkerName('{}', theirs) === theirs);

// ---------- the repo and the link ----------
check('repo: from an https address', repoOf('https://github.com/miclusty/cha7.git') === 'miclusty/cha7' && repoOf('https://github.com/miclusty/cha7\n') === 'miclusty/cha7');
check('repo: a login in the address is left out', repoOf('https://x-access-token:ghs_SECRETSECRET@github.com/miclusty/my.chat.git') === 'miclusty/my.chat');
check('repo: from an ssh address', repoOf('git@github.com:miclusty/cha7.git') === 'miclusty/cha7');
check('repo: not GitHub, or nothing -> none', repoOf('https://gitlab.com/a/b.git') === '' && repoOf('') === '' && repoOf(undefined) === '');
const yaml = readFileSync(join(root, WORKFLOW_SOURCE), 'utf8');
{
  const link = addWorkflowLink('miclusty/cha7', 'main', yaml);
  const u = new URL(link);
  check('link: GitHub\'s editor for a new file in the copy, on its branch', u.origin === 'https://github.com' && u.pathname === '/miclusty/cha7/new/main');
  check('link: the file name and the whole workflow text are in it', u.searchParams.get('filename') === WORKFLOW_PATH && u.searchParams.get('value') === yaml);
  check('link: short enough for an address (under 8,000 characters)', link.length < 8000, String(link.length));
  check('link: none without a repo, a branch or the text', addWorkflowLink('', 'main', yaml) === '' && addWorkflowLink('a/b', '', yaml) === '' && addWorkflowLink('a/b', 'main', '') === '' && addWorkflowLink('a/b c', 'main', yaml) === '' && addWorkflowLink('a/b', 'x y', yaml) === '');
}

// ---------- the workflow file ----------
check('workflow: the file in .github and the text the deploy links to are the same', readFileSync(join(root, WORKFLOW_PATH), 'utf8') === yaml);
check('workflow: never runs in cha7\'s own repo', yaml.includes(`if: github.repository != '${UPSTREAM_REPO}'`));
{
  // A fork updates with GitHub's Sync fork: the workflow does nothing there (every later step waits for copy == true).
  const steps = yaml.split('\n      - ').slice(1);
  const later = steps.filter((st) => !st.startsWith('name: Fork or copy?'));
  check('workflow: does nothing in a fork (asks GitHub, then every later step is skipped)', yaml.includes('--jq .fork') && later.length >= 4 && later.every((st) => st.includes("steps.where.outputs.copy == 'true'")));
}
check('workflow: takes cha7 from its public address', yaml.includes(`git clone --quiet https://github.com/${UPSTREAM_REPO}.git`));
check("workflow: runs the copy's own update script, never the one just fetched", yaml.includes('run: node scripts/update-copy.mjs --upstream') && !yaml.includes('RUNNER_TEMP/cha7/scripts/'));
check('workflow: may write the copy\'s files, nothing more (no pull requests, so no GitHub setting to change)', /permissions:\n  contents: write\nconcurrency:/.test(yaml) && !/(actions|workflows|id-token|packages|deployments|pull-requests): write/.test(yaml));
check('workflow: daily and by hand, never on push', /schedule:\n    - cron: '17 5 \* \* \*'/.test(yaml) && yaml.includes('workflow_dispatch:') && !/\n  push:/.test(yaml) && !/pull_request/.test(yaml.split('jobs:')[0]));
check('workflow: takes only what has been on cha7 for 2 days (time to take back a bad commit)', yaml.includes('rev-list -1 --before="2 days ago" HEAD') && yaml.includes('checkout --quiet "$AT"') && yaml.includes("steps.get.outputs.ok == 'true'"));
check('workflow: asks GitHub when each push was received, and hands the answer to the update script', yaml.includes(`gh api "${ACTIVITY_PATH}" > "$RUNNER_TEMP/activity.json"`) && yaml.includes('--activity "$RUNNER_TEMP/activity.json"'));
{
  const get = yaml.split('\n      - ').find((st) => st.includes('name: Get cha7, 2 days back')) ?? '';
  check('workflow: no answer from GitHub -> the run stops before anything is taken', /if ! gh api [^\n]*; then\n\s+echo "::error::[^\n]*\n\s+exit 1\n\s+fi/.test(get) && get.indexOf('exit 1') < get.indexOf('ok=true'));
}
check('workflow: every action is named by its commit, not by a tag', (yaml.match(/uses: \S+/g) ?? []).length === 1 && (yaml.match(/uses: \S+/g) ?? []).every((u) => /@[0-9a-f]{40}$/.test(u)));
check('workflow: puts the update on the copy\'s own main branch, which Cloudflare deploys', yaml.includes('git push --quiet origin "HEAD:$BASE"') && !yaml.includes('gh pr'));
check('workflow: no secret is used but the run\'s own token', (yaml.match(/\$\{\{[^}]*\}\}/g) ?? []).every((x) => /github\.token|steps\.take\.outputs\.short/.test(x)), (yaml.match(/\$\{\{[^}]*\}\}/g) ?? []).join(' '));
check('workflow: no tabs, and no line a YAML reader trips on', !yaml.includes('\t') && yaml.split('\n').every((l) => !/^\s*-\s*$/.test(l)));

// ---------- the pull request text ----------
{
  const body = pullRequestBody({ from: A, to: B, subjects: ['Fix one', 'Add two\nsecond line'], firstRun: false });
  check('text: from and to, the changes, the compare link', body.includes('`aaaaaaa` to `bbbbbbb`') && body.includes('- Fix one') && body.includes('- Add two second line') && body.includes(`https://github.com/${UPSTREAM_REPO}/compare/${A}...${B}`));
  check('text: says what happens to the owner\'s own edits', body.includes('Only files that cha7 changed are touched') && body.includes('never touched'));
  const first = pullRequestBody({ from: '', to: B, subjects: [], firstRun: true });
  check('text: a first update says every file is set to cha7\'s', first.includes('first update of this copy') && !first.includes('/compare/'));
  const many = pullRequestBody({ from: A, to: B, subjects: Array.from({ length: 45 }, (_, i) => `c${i}`), firstRun: false });
  check('text: a long list is cut', many.includes('- c29') && !many.includes('- c30') && many.includes('- and 15 more'));
  check('text: no credit lines', !/co-authored|generated with/i.test(body + first));
}

// ---------- the script on real git repos ----------
const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
if (!hasGit) {
  console.log('SKIP  the runs of scripts/update-copy.mjs (git not found)');
} else {
  const tmp = mkdtempSync(join(tmpdir(), 'cha7-update-test-'));
  try {
    const up = join(tmp, 'cha7');
    const copy = join(tmp, 'copy');
    const git = (dir: string, ...a: string[]) => {
      const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const put = (dir: string, files: Record<string, string | null>) => {
      for (const [p, text] of Object.entries(files)) {
        const full = join(dir, p);
        if (text === null) rmSync(full, { force: true });
        else {
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, text);
        }
      }
    };
    const read = (dir: string, p: string) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), 'utf8') : null);
    const commit = (dir: string, msg: string) => {
      git(dir, 'add', '-A');
      git(dir, 'commit', '--quiet', '-m', msg);
      return git(dir, 'rev-parse', 'HEAD');
    };
    const DAY = 24 * 3600_000;
    /** GitHub's record of a push to main: `sha` became the tip `daysAgo` days ago. */
    const pushed = (sha: string, daysAgo: number) => ({ before: A, after: sha, ref: 'refs/heads/main', timestamp: new Date(Date.now() - daysAgo * DAY).toISOString(), activity_type: 'push' });
    /** `activity`: what GitHub says was pushed when (default: cha7's newest commit, 3 days ago). A string: the file's text as it is. */
    const run = (body?: string, activity?: unknown) => {
      const outFile = join(tmp, `out-${Math.random().toString(36).slice(2)}`);
      const actFile = join(tmp, `act-${Math.random().toString(36).slice(2)}.json`);
      const act = activity ?? [pushed(git(up, 'rev-parse', 'main'), 3)];
      writeFileSync(actFile, typeof act === 'string' ? act : JSON.stringify(act));
      const r = spawnSync(process.execPath, [join(root, 'scripts', 'update-copy.mjs'), '--upstream', up, '--activity', actFile, ...(body ? ['--body', body] : [])], { cwd: copy, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: outFile } });
      // (The script leaves the clone at the version it took; the next commit here goes on main again.)
      git(up, 'checkout', '--quiet', 'main');
      return { code: r.status, text: `${r.stdout}\n${r.stderr}`, outputs: existsSync(outFile) ? readFileSync(outFile, 'utf8') : '' };
    };
    // (Not through `git` above: it trims, and a status line may start with a space.)
    const dirty = () => (spawnSync('git', ['-C', copy, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).stdout ?? '').split('\n').filter(Boolean).map((l) => l.slice(3)).sort().join();

    // cha7, three commits old; one file was removed along the way.
    mkdirSync(up);
    git(up, 'init', '--quiet', '-b', 'main');
    put(up, { 'README.md': 'cha7 v1\n', 'wrangler.jsonc': '{\n  "name": "cha7",\n  "v": 1\n}\n', 'worker/src/inbox.ts': 'inbox v1\n', 'old/gone.ts': 'old\n', '.github/workflows/update-cha7.yml': 'workflow v1\n' });
    commit(up, 'one');
    put(up, { 'old/gone.ts': null, 'worker/src/inbox.ts': 'inbox v2\n' });
    const seedAt = commit(up, 'two');

    // The copy: seeded from cha7 at "two", but as one new commit (no history in common),
    // without .github, renamed, with an own file, an own edit, and a file cha7 has removed since.
    mkdirSync(copy);
    git(copy, 'init', '--quiet', '-b', 'main');
    put(copy, { 'README.md': 'cha7 v1\nmy own note\n', 'wrangler.jsonc': '{\n  "name": "my-chat",\n  "v": 1\n}\n', 'worker/src/inbox.ts': 'inbox v2\n', 'old/gone.ts': 'old\n', 'mine/notes.md': 'mine\n' });
    commit(copy, 'seed');

    // First update, cha7 unchanged since the seed.
    let r = run(join(tmp, 'body1.md'));
    check('run: the first update goes through', r.code === 0, r.text);
    check('run: ...tells the workflow there is something, and the new version', r.outputs.includes('changed=true') && r.outputs.includes(`short=${seedAt.slice(0, 7)}`), r.outputs);
    check('run: ...sets every file of cha7 to cha7\'s (an own edit of such a file is replaced)', read(copy, 'README.md') === 'cha7 v1\n');
    check('run: ...removes what cha7 removed long ago', read(copy, 'old/gone.ts') === null);
    check('run: ...keeps the copy\'s own file', read(copy, 'mine/notes.md') === 'mine\n');
    check('run: ...keeps the copy\'s Worker name', read(copy, 'wrangler.jsonc') === '{\n  "name": "my-chat",\n  "v": 1\n}\n');
    check('run: ...does not bring a workflow file', read(copy, '.github/workflows/update-cha7.yml') === null);
    check('run: ...notes the version it is at', read(copy, MARKER) === `${seedAt}\n`);
    check('run: ...and touches nothing else', dirty() === `${MARKER},README.md,old/gone.ts`, dirty());
    check('run: ...writes the pull request text (a first update)', (read(tmp, 'body1.md') ?? '').includes('first update of this copy'));
    commit(copy, 'merged update 1');

    // Nothing new.
    r = run();
    check('run: nothing new -> says so, changes nothing', r.code === 0 && r.outputs.includes('changed=false') && r.text.includes('Up to date') && dirty() === '', r.text);

    // The owner changes a cha7 file and adds the workflow; cha7 moves on.
    put(copy, { 'worker/src/inbox.ts': 'inbox v2\nmy patch\n', 'README.md': 'cha7 v1\nmy note again\n', '.github/workflows/update-cha7.yml': 'my workflow\n' });
    commit(copy, 'my changes');
    put(up, { 'README.md': 'cha7 v2\n', 'wrangler.jsonc': '{\n  "name": "cha7",\n  "v": 2\n}\n', 'web/new.html': 'new\n', '.github/workflows/update-cha7.yml': 'workflow v2\n' });
    commit(up, 'three: readme, config, a new page');
    put(up, { 'web/new.html': 'new, better\n' });
    const three = commit(up, 'four: the page again');
    r = run(join(tmp, 'body2.md'));
    check('run: a later update goes through', r.code === 0 && r.outputs.includes('changed=true'), r.text);
    check('run: ...takes what cha7 changed (changed and new files)', read(copy, 'README.md') === 'cha7 v2\n' && read(copy, 'web/new.html') === 'new, better\n');
    check('run: ...leaves a file alone that only the owner changed', read(copy, 'worker/src/inbox.ts') === 'inbox v2\nmy patch\n');
    check('run: ...takes the new config but keeps the Worker\'s name', read(copy, 'wrangler.jsonc') === '{\n  "name": "my-chat",\n  "v": 2\n}\n');
    check('run: ...never touches a workflow file, though cha7 changed its own', read(copy, '.github/workflows/update-cha7.yml') === 'my workflow\n');
    check('run: ...moves the marker', read(copy, MARKER) === `${three}\n`);
    check('run: ...and touches nothing else', dirty() === `${MARKER},README.md,web/new.html,wrangler.jsonc`, dirty());
    const body2 = read(tmp, 'body2.md') ?? '';
    check('run: ...lists what changed in cha7, newest first, with the compare link', body2.includes('- four: the page again') && body2.includes('- three: readme, config, a new page') && body2.includes(`/compare/${seedAt}...${three}`), body2);
    commit(copy, 'merged update 2');

    // cha7 removes a file, and changes only a workflow file in another commit.
    put(up, { 'web/new.html': null });
    const five = commit(up, 'five: the page goes');
    r = run();
    check('run: a file cha7 removed is removed', r.code === 0 && read(copy, 'web/new.html') === null && read(copy, MARKER) === `${five}\n`);
    commit(copy, 'merged update 3');
    put(up, { '.github/workflows/update-cha7.yml': 'workflow v3\n' });
    commit(up, 'six: only the workflow');
    r = run();
    check('run: cha7 changed only workflow files -> nothing to update, the marker stays', r.code === 0 && r.outputs.includes('changed=false') && dirty() === '' && read(copy, MARKER) === `${five}\n`, r.text);

    // A marker cha7 does not know (a rewritten history): everything again, nothing lost of the owner's own files.
    put(copy, { [MARKER]: `${'c'.repeat(40)}\n` });
    commit(copy, 'odd marker');
    put(up, { 'README.md': 'cha7 v3\n' });
    const seven = commit(up, 'seven');
    r = run();
    check('run: an unknown marker -> a full update, as the first time', r.code === 0 && r.text.includes('First update') && read(copy, 'README.md') === 'cha7 v3\n' && read(copy, MARKER) === `${seven}\n` && read(copy, 'mine/notes.md') === 'mine\n');
    check('run: ...which replaces the owner\'s edit of a cha7 file (the pull request shows it)', read(copy, 'worker/src/inbox.ts') === 'inbox v2\n');

    // The wait goes by when GitHub received a push, whatever the commits say about themselves.
    commit(copy, 'merged update 4');
    put(up, { 'README.md': 'cha7 v4\n' });
    git(up, 'add', '-A');
    // (This commit claims to be a month old.)
    spawnSync('git', ['-C', up, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', 'commit', '--quiet', '-m', 'eight', '--date', '2026-11-01T00:00:00Z'], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2026-11-01T00:00:00Z' } });
    const eight = git(up, 'rev-parse', 'HEAD');
    r = run(undefined, [pushed(eight, 1), pushed(seven, 5)]);
    check('run: a commit pushed a day ago is not taken, though its own date says a month', r.code === 0 && r.outputs.includes('changed=false') && read(copy, 'README.md') === 'cha7 v3\n' && read(copy, MARKER) === `${seven}\n` && dirty() === '', r.text);
    r = run(undefined, [pushed(eight, 1)]);
    check('run: nothing has been there for 2 days -> nothing is taken', r.code === 0 && r.outputs.includes('changed=false') && r.text.includes('Nothing on cha7 has been there for 2 days') && dirty() === '', r.text);
    for (const [what, act] of [['an error instead of a list', '{"message":"API rate limit exceeded"}'], ['no JSON', '<html>'], ['an entry without a time', JSON.stringify([{ after: eight, ref: 'refs/heads/main' }])]] as const) {
      r = run(undefined, act);
      check(`run: GitHub's answer is ${what} -> stops, nothing is updated`, r.code === 1 && r.text.includes('STOP') && !r.outputs.includes('changed=true') && read(copy, 'README.md') === 'cha7 v3\n' && dirty() === '', r.text);
    }
    {
      // A push that was taken back (main no longer holds it): passed over for the one before it.
      const takenBack = 'd'.repeat(40);
      git(up, 'branch', 'side', 'main');
      put(up, { 'README.md': 'not for anyone\n' });
      const orphan = commit(up, 'taken back');
      git(up, 'reset', '--quiet', '--hard', eight);
      r = run(undefined, [pushed(orphan, 3), pushed(takenBack, 4), pushed(seven, 5)]);
      check('run: a commit that was taken back from main is passed over', r.code === 0 && r.outputs.includes('changed=false') && read(copy, 'README.md') === 'cha7 v3\n' && read(copy, MARKER) === `${seven}\n`, r.text);
    }
    r = run(undefined, [pushed(eight, 2.5), pushed(seven, 5)]);
    check('run: once the push is 2 days old it is taken', r.code === 0 && r.outputs.includes('changed=true') && read(copy, 'README.md') === 'cha7 v4\n' && read(copy, MARKER) === `${eight}\n`, r.text);

    // Wrong use.
    const bad = spawnSync(process.execPath, [join(root, 'scripts', 'update-copy.mjs'), '--upstream', up], { cwd: up, encoding: 'utf8' });
    check('run: in the cha7 clone itself -> stops', bad.status === 1 && `${bad.stderr}`.includes('STOP'));
    const none = spawnSync(process.execPath, [join(root, 'scripts', 'update-copy.mjs')], { cwd: copy, encoding: 'utf8' });
    check('run: without --upstream -> stops', none.status === 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
