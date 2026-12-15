// The decisions of scripts/update-copy.mjs (the "Update cha7" workflow of a
// button copy), apart from the git commands, so they can be tested
// (scripts/update-test.ts).

/** Where cha7 lives. A copy takes its updates from this repo's main branch. */
export const UPSTREAM_REPO = 't0ma5/cha7';
/** In the copy: the upstream commit it was last brought up to (one line). */
export const MARKER = '.cha7-upstream';
/** The workflow file in a copy, and its text kept where a build can read it. */
export const WORKFLOW_PATH = '.github/workflows/update-cha7.yml';
export const WORKFLOW_SOURCE = 'scripts/update-cha7.yml';

/**
 * Paths an update never writes or removes:
 * - workflow files: the token a workflow runs with may not change them
 *   (GitHub refuses the push);
 * - the marker (written at the end, by itself).
 */
export const untouched = (path) => path.startsWith('.github/workflows/') || path === MARKER;

const SHA_RE = /^[0-9a-f]{40}$/;
/** The commit in a marker file's text, or '' (no file, or not a commit id). */
export function readMarker(text) {
  const line = (text ?? '').trim().split(/\s+/)[0] ?? '';
  return SHA_RE.test(line) ? line : '';
}

/**
 * What to do to the copy's files.
 * - `diff`: the lines of `git diff --name-status --no-renames <marker> <new>`
 *   in the upstream repo, when the marker's commit is known there. Only what
 *   cha7 changed since then is touched: a file the owner changed and cha7
 *   didn't stays as it is.
 * - else (`diff` null: a first run, or a marker upstream doesn't know):
 *   every file cha7 has now is taken (`all`), and every path cha7 once had
 *   and removed (`everRemoved`) goes. Files only the copy has stay.
 * Returns { take: paths to copy from upstream, remove: paths to delete }.
 */
export function planUpdate({ diff, all = [], everRemoved = [] }) {
  const take = new Set();
  const remove = new Set();
  if (diff) {
    for (const line of diff) {
      const tab = line.indexOf('\t');
      if (tab < 1) continue;
      const kind = line[0];
      const path = line.slice(tab + 1);
      if (!path || untouched(path)) continue;
      if (kind === 'D') remove.add(path);
      else take.add(path);
    }
  } else {
    const now = new Set(all);
    for (const p of all) if (p && !untouched(p)) take.add(p);
    for (const p of everRemoved) if (p && !now.has(p) && !untouched(p)) remove.add(p);
  }
  return { take: [...take].sort(), remove: [...remove].sort() };
}

const NAME_RE = /^(\s*)"name"\s*:\s*"([^"]*)"/m;
/**
 * The copy's own Worker name stays: the Deploy form may have written it into
 * the copy's wrangler.jsonc. `mine`: the copy's file before the update,
 * `theirs`: upstream's. Returns the text to write.
 */
export function keepWorkerName(mine, theirs) {
  const name = NAME_RE.exec(mine ?? '')?.[2];
  if (!name || !NAME_RE.test(theirs)) return theirs;
  return theirs.replace(NAME_RE, (_all, indent) => `${indent}"name": "${name}"`);
}

/** "owner/repo" from a git remote URL, with any login in it left out. '' if it is not a GitHub repo. */
export function repoOf(remoteUrl) {
  const m = /github\.com[:/]+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec((remoteUrl ?? '').trim());
  return m ? `${m[1]}/${m[2]}` : '';
}

/**
 * A link that opens GitHub's editor in the copy with the workflow file
 * filled in: the owner only presses "Commit changes". '' when the repo or
 * the branch is not known.
 */
export function addWorkflowLink(repo, branch, workflowText) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '') || !/^[A-Za-z0-9_./-]+$/.test(branch ?? '') || !workflowText) return '';
  return `https://github.com/${repo}/new/${branch}?filename=${encodeURIComponent(WORKFLOW_PATH)}&value=${encodeURIComponent(workflowText)}`;
}

/** The pull request's text: what changed upstream, and what an update does to the owner's own edits. */
export function pullRequestBody({ from, to, subjects = [], firstRun }) {
  const short = (s) => s.slice(0, 7);
  const shown = subjects.slice(0, 30);
  return [
    firstRun ? `Brings this copy up to cha7 \`${short(to)}\`.` : `cha7 \`${short(from)}\` to \`${short(to)}\`.`,
    '',
    ...(shown.length ? ['What changed in cha7:', ...shown.map((s) => `- ${s.replace(/[\r\n]+/g, ' ').slice(0, 200)}`), ...(subjects.length > shown.length ? [`- and ${subjects.length - shown.length} more`] : []), ''] : []),
    ...(from && !firstRun ? [`All of it: https://github.com/${UPSTREAM_REPO}/compare/${from}...${to}`, ''] : []),
    'Merging this deploys it (Cloudflare builds this repo on every push to its main branch). Your keys, members and messages stay.',
    '',
    firstRun
      ? 'This is the first update of this copy, so every file of cha7 is set to cha7\'s version. If you changed one of them yourself, the difference shows below: put your change back after merging.'
      : 'Only files that cha7 changed are touched. If you changed one of those yourself, cha7\'s version replaces it here: the difference shows below, put your change back after merging.',
    'Files that only you have are never touched. The Worker\'s name in `wrangler.jsonc` stays yours.',
    '',
    `Before merging, look at the notes for versions that need care: https://github.com/${UPSTREAM_REPO}/blob/main/DOCS.md#deploy`,
  ].join('\n');
}
