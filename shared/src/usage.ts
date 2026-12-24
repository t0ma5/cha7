// "Usage today" for the admin: how much of Cloudflare's Free plan is used.
//
// The numbers come from Cloudflare's GraphQL Analytics API, asked by the
// registry (worker/src/registry.ts, action "usage") with two optional Worker
// secrets. Here: the queries, reading the answers, and the thresholds. No
// network, so all of it is unit-tested (scripts/usage-test.ts).
//
// Every limit is for the whole Cloudflare account and one UTC day, and so is
// every number: other projects on the same account are in them.

/** The Free plan's limits: per UTC day, storage in total. */
export const FREE_LIMITS = {
  /** Workers requests; Pages Functions count. */
  requests: 100_000,
  /** Durable Object requests. */
  doRequests: 100_000,
  /** SQL rows read by Durable Objects. */
  rowsRead: 5_000_000,
  /** SQL rows written by Durable Objects. */
  rowsWritten: 100_000,
  /**
   * Durable Object duration, in GB-s: the time objects were running (a
   * handler, a pending timer or fetch; a sleeping socket costs nothing),
   * billed as 128 MB each. 13,000 GB-s is 104,000 seconds of running time.
   */
  duration: 13_000,
  /** SQL data stored by Durable Objects: 5 GB. */
  storedBytes: 5_000_000_000,
} as const;

/**
 * Cloudflare Realtime's free allowance: 1,000 GB of data sent out a calendar
 * month (UTC), shared by TURN (the relay of calls and P2P chats) and the SFU.
 */
export const TURN_FREE_BYTES = 1_000_000_000_000;

export type UsageKey = keyof typeof FREE_LIMITS;
export const USAGE_KEYS = Object.keys(FREE_LIMITS) as UsageKey[];

/**
 * The Worker's name when cha7 runs as a Pages project plus this Worker (it
 * holds the Durable Objects; worker/wrangler.jsonc). As one Worker its name
 * is whatever the owner chose: the variable WORKER_NAME says it.
 * A Pages project's Functions run as "pages-worker--<id>-production".
 */
export const WORKER_SCRIPT = 'cha7-inbox';
const PAGES_SCRIPT_PREFIX = 'pages-worker--';

/**
 * How this instance is hosted, for the card's own count:
 * - 'pages': a Pages project (its Functions take the requests) plus the
 *   Worker "cha7-inbox". `name`: the Functions' script name if the admin set
 *   it (CF_PAGES_SCRIPT), else ''.
 * - 'worker': one Worker takes the requests. `name`: its name (WORKER_NAME).
 */
export interface UsageMode {
  mode: 'pages' | 'worker';
  name: string;
}

/**
 * The mode from the two Worker variables. CF_PAGES_SCRIPT set: Pages.
 * Else WORKER_NAME set: one Worker. Neither: Pages, with no name (cha7's own
 * count is then known only if it is the one project with Functions).
 * A value that is no script name counts as not set.
 */
export function usageMode(pagesScript: string | null | undefined, workerName: string | null | undefined): UsageMode {
  const p = (pagesScript ?? '').trim();
  if (PAGES_SCRIPT_RE.test(p)) return { mode: 'pages', name: p };
  const w = (workerName ?? '').trim();
  if (PAGES_SCRIPT_RE.test(w)) return { mode: 'worker', name: w };
  return { mode: 'pages', name: '' };
}

/** One limit. `used` null: Cloudflare gave no number for it. */
export interface UsageLine {
  key: UsageKey;
  used: number | null;
  limit: number;
}

/** One whole day's numbers by limit; one Cloudflare gave no number for is missing. */
export type UsageDay = Partial<Record<UsageKey, number>>;

/** What the registry knows by itself (no token needed). */
export interface UsageOwn {
  members: number;
  /** SQL rows the registry read today, and its daily limit (a server setting). */
  registryReads: number;
  registryReadLimit: number;
  /** SQL rows each inbox may read a day (a server setting). */
  inboxReadLimit: number;
  /** Days after which a device that never connected again is forgotten (a server setting). */
  deviceForgetDays: number;
}

export interface UsageResponse {
  /** False: the secrets CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID are not set (no `lines`). */
  setup: boolean;
  /** When these numbers were fetched (answers are reused for a few minutes). */
  at: number;
  /** Whole account, the UTC day of `at`. */
  lines: UsageLine[];
  /** The same for the whole UTC day before (no stored data: that is no daily number). Null: not known. */
  yesterday: UsageDay | null;
  /**
   * Of `requests`: the part of this Worker and of all Pages Functions on the
   * account (null: unknown). `own`: the requests of cha7's own Pages
   * Functions, when Cloudflare's numbers tell which project is cha7's (it is
   * the only one with Functions on the account, or the Worker variable
   * CF_PAGES_SCRIPT names it); null otherwise. `scripts`: the three busiest
   * projects, busiest first (empty when Cloudflare gave nothing by project):
   * who used the requests, and the names to choose from for CF_PAGES_SCRIPT.
   * `ownScript`: which of them is cha7's ('' if not known).
   *
   * `mode` 'worker' (cha7 runs as one Worker, see UsageMode): `own` and
   * `worker` are both that Worker's requests (null: Cloudflare's numbers
   * don't hold its name), `scripts` the three busiest Workers on the
   * account, `ownScript` its name when it is among Cloudflare's numbers.
   * `pages` stays the account's Pages Functions (other projects').
   * `workerName`: the Worker `worker` counts ("cha7-inbox" in Pages mode).
   */
  parts: { worker: number | null; pages: number | null; own: number | null; scripts: UsageScript[]; ownScript: string; mode: UsageMode['mode']; workerName: string };
  /**
   * TURN data sent out this calendar month (UTC), whole account, against
   * TURN_FREE_BYTES. Cloudflare samples these numbers: approximate.
   */
  turn: { used: number | null; limit: number };
  own: UsageOwn;
  /** What the inboxes hold, asked from each (null: none answered). Needs no token. */
  store: UsageStore | null;
  /** Today's rows written, by who and by hour (null: Cloudflare gave no breakdown, or not set up). */
  rows: UsageRows | null;
}

/**
 * Who wrote today's rows: the registry, the inboxes (and the busiest of
 * them, by account key), and Durable Objects that are neither (an inbox of a
 * removed member, or another project's). `hours`: rows written per UTC hour
 * of today, start of the hour in ms, in order; hours without rows left out.
 */
export interface UsageRows {
  registry: number;
  inboxes: number;
  other: number;
  busiest: { pub: string; written: number }[];
  hours: { at: number; written: number }[];
}

/** The busiest inboxes listed under rows written. */
export const MAX_USAGE_INBOXES = 3;

/** A device that hasn't connected for this many days counts as idle on the Usage card: what is stored for it waits. */
export const STORE_IDLE_DAYS = 7;
/** Inboxes asked for the Usage card, at most (Workers Free: 50 subrequests per request, 11 go to Cloudflare's API). */
export const STORE_REPORT_MAX = 38;

/** One inbox's answer (InboxDO.storeReport): sizes and counts only. */
export interface InboxStore {
  /** The inbox's database, as Cloudflare counts it (bytes). */
  db: number;
  /** Messages kept for a device that doesn't have them yet, and their size. */
  msgs: number;
  msgBytes: number;
  /** Photos, videos, audio and files kept (whole files, not chunks), and their size. */
  files: number;
  fileBytes: number;
  /** When the oldest of them came (ms; 0: nothing kept). */
  oldest: number;
  /** Devices not seen for STORE_IDLE_DAYS or more, and not online now. */
  idle: number;
  /** Whole days since the longest-away of them last connected (0: none is away). */
  idleDays: number;
}

/** The members listed under what waits, at most. */
export const MAX_USAGE_WAITING = 5;

/** One member's inbox on the Usage card: whose devices the data waits for. Counts and sizes only. */
export interface StoreMember {
  pub: string;
  msgs: number;
  msgBytes: number;
  files: number;
  fileBytes: number;
  idle: number;
  idleDays: number;
}

/**
 * All inboxes together. `asked`: how many were asked (all members, at most
 * STORE_REPORT_MAX); `answered`: how many answered. `idleDays`: the longest
 * any device is away. `members`: whose inbox holds something or has a device
 * away, most waiting first, at most MAX_USAGE_WAITING; `more`: how many
 * such members the list leaves out.
 */
export interface UsageStore extends InboxStore {
  asked: number;
  answered: number;
  members: StoreMember[];
  more: number;
}

/**
 * By member: the inboxes that hold something for a device, or have a device
 * away STORE_IDLE_DAYS or more. `pubs[i]` is the owner of `parts[i]`. Most
 * bytes waiting first, then most things, then the device away longest. A
 * number an inbox didn't give counts as 0.
 */
export function storeMembers(pubs: string[], parts: (InboxStore | null)[]): { members: StoreMember[]; more: number } {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const all: StoreMember[] = [];
  parts.forEach((p, i) => {
    const pub = pubs[i];
    if (!p || typeof pub !== 'string' || !pub) return;
    const m: StoreMember = { pub, msgs: n(p.msgs), msgBytes: n(p.msgBytes), files: n(p.files), fileBytes: n(p.fileBytes), idle: n(p.idle), idleDays: n(p.idleDays) };
    if (m.msgs || m.files || m.idle) all.push(m);
  });
  all.sort(
    (x, y) =>
      y.msgBytes + y.fileBytes - (x.msgBytes + x.fileBytes) ||
      y.msgs + y.files - (x.msgs + x.files) ||
      y.idleDays - x.idleDays ||
      y.idle - x.idle ||
      (x.pub < y.pub ? -1 : x.pub > y.pub ? 1 : 0),
  );
  return { members: all.slice(0, MAX_USAGE_WAITING), more: Math.max(0, all.length - MAX_USAGE_WAITING) };
}

/**
 * Adds the inboxes' answers up (an inbox that didn't answer is left out).
 * `pubs`: the owner of each part, in the same order, for the list by member.
 */
export function sumStore(asked: number, parts: (InboxStore | null)[], pubs: string[] = []): UsageStore | null {
  const got = parts.filter((p): p is InboxStore => !!p);
  if (!got.length) return null;
  const sum = (k: keyof InboxStore) => got.reduce((n, p) => n + (Number.isFinite(p[k]) ? p[k] : 0), 0);
  const olds = got.map((p) => p.oldest).filter((t) => t > 0);
  return {
    ...storeMembers(pubs, parts),
    idleDays: got.reduce((n, p) => Math.max(n, Number.isFinite(p.idleDays) ? p.idleDays : 0), 0),
    asked,
    answered: got.length,
    db: sum('db'),
    msgs: sum('msgs'),
    msgBytes: sum('msgBytes'),
    files: sum('files'),
    fileBytes: sum('fileBytes'),
    oldest: olds.length ? Math.min(...olds) : 0,
    idle: sum('idle'),
  };
}

/**
 * One Pages project's Functions today, by the name Cloudflare runs them under
 * ("pages-worker--<id>-production"). In Worker mode: one Worker, by its name.
 */
export interface UsageScript {
  name: string;
  requests: number;
}

/** A script name as it may be set in CF_PAGES_SCRIPT or WORKER_NAME. */
export const PAGES_SCRIPT_RE = /^[A-Za-z0-9_-]{1,100}$/;
/** The busiest projects listed on the card. */
export const MAX_USAGE_SCRIPTS = 3;

/** A Cloudflare account id: 32 hex characters. */
export const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/;

export type UsageQuery = 'workers' | 'pages' | 'pagesScripts' | 'doRequests' | 'rows' | 'duration' | 'rowsBy' | 'sqlStorage' | 'kvStorage' | 'turn' | 'yesterday';

/** A Durable Object is billed as 128 MB while it runs: GB-s per microsecond of active time. */
export const DO_GB_PER_ACTIVE_US = 0.125 / 1_000_000;

/**
 * A number that is another one every 96 seconds of the UTC day, 0 to 899.
 * Cloudflare answers a query that is word for word the same from memory, for
 * a quarter of an hour at least, and doesn't say so: a query with only the
 * date in it showed the morning's number later in the day (measured on
 * another project, 24 December 2026). A comment in the query doesn't help,
 * another `limit` does. So this goes into every query's limit.
 */
export const queryStep = (now: number): number => Math.floor((now % 86_400_000) / 96_000);

/**
 * One GraphQL query per dataset, not one for all: a field Cloudflare doesn't
 * know fails the whole query it is in, and then only that line is missing.
 * `accountTag` must match ACCOUNT_ID_RE (it goes into the query text).
 * Storage is asked from yesterday on: early in the day today has no sample yet.
 */
export function usageQueries(accountTag: string, now: number): Record<UsageQuery, string> {
  if (!ACCOUNT_ID_RE.test(accountTag)) throw new Error('bad account id');
  const day = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
  const since = `datetime_geq: "${day}T00:00:00Z", datetime_leq: "${new Date(now).toISOString()}"`;
  // A sum over everything is one group: 100 to 999 is room enough. By script, or by object and hour, there
  // are many, and Cloudflare cuts what is over the limit without a word (usageCut looks for that).
  const step = queryStep(now);
  const many = MANY_GROUPS + step;
  const q = (dataset: string, filter: string, fields: string, limit = 100 + step) => usageQuery(accountTag, dataset, filter, fields, limit);
  return {
    workers: q('workersInvocationsAdaptive', since, 'sum { requests } dimensions { scriptName }', many),
    pages: q('pagesFunctionsInvocationsAdaptiveGroups', since, 'sum { requests }'),
    // The same by project, as its own query: should the dataset not know the field, only cha7's own count is missing.
    pagesScripts: q('pagesFunctionsInvocationsAdaptiveGroups', since, 'sum { requests } dimensions { scriptName }', many),
    doRequests: q('durableObjectsInvocationsAdaptiveGroups', `date_geq: "${day}"`, 'sum { requests }'),
    rows: q('durableObjectsPeriodicGroups', `date_geq: "${day}"`, 'sum { rowsRead rowsWritten }'),
    // The time the objects were running (microseconds), a query of its own: should Cloudflare not know the field, only the duration line is missing.
    duration: q('durableObjectsPeriodicGroups', `date_geq: "${day}"`, 'sum { activeTime }'),
    // Rows written by Durable Object and hour, a query of its own: should Cloudflare not know a field, only the breakdown is missing.
    rowsBy: q('durableObjectsPeriodicGroups', `date_geq: "${day}"`, 'sum { rowsWritten } dimensions { objectId datetimeHour }', many),
    sqlStorage: q('durableObjectsSqlStorageGroups', `date_geq: "${yesterday}"`, 'max { storedBytes }'),
    kvStorage: q('durableObjectsStorageGroups', `date_geq: "${yesterday}"`, 'max { storedBytes }'),
    turn: turnMonthQuery(accountTag, now),
    yesterday: yesterdayQuery(accountTag, now),
  };
}

/** The lowest limit of a query with many groups (inboxes times hours). Cloudflare takes 10,000 at most; queryStep adds up to 899. */
const MANY_GROUPS = 9_000;

/**
 * Yesterday's whole day (UTC), all numbers in one query: it is only for
 * comparison, so should Cloudflare refuse it, today's lines are still there.
 */
function yesterdayQuery(accountTag: string, now: number): string {
  const day = new Date(now - 86_400_000).toISOString().slice(0, 10);
  const step = queryStep(now);
  const on = `date_geq: "${day}", date_leq: "${day}"`;
  const time = `datetime_geq: "${day}T00:00:00Z", datetime_leq: "${day}T23:59:59.999Z"`;
  return usageAccount(
    accountTag,
    [
      `workers: ${usageNode('workersInvocationsAdaptive', time, 'sum { requests } dimensions { scriptName }', MANY_GROUPS + step)}`,
      `pages: ${usageNode('pagesFunctionsInvocationsAdaptiveGroups', time, 'sum { requests }', 100 + step)}`,
      `objects: ${usageNode('durableObjectsInvocationsAdaptiveGroups', on, 'sum { requests }', 100 + step)}`,
      `rows: ${usageNode('durableObjectsPeriodicGroups', on, 'sum { rowsRead rowsWritten activeTime }', 100 + step)}`,
    ].join(' '),
  );
}

/** Yesterday's numbers from the answer to yesterdayQuery, read by the rules of today's (parseUsage); null if there are none. */
export function parseYesterday(answer: unknown): UsageDay | null {
  const as = (part: string, dataset: string) => {
    const groups = usageGroups(answer, part);
    return groups && { data: { viewer: { accounts: [{ [dataset]: groups }] } } };
  };
  const rows = as('rows', 'durableObjectsPeriodicGroups');
  const { lines } = parseUsage({
    workers: as('workers', 'workersInvocationsAdaptive'),
    pages: as('pages', 'pagesFunctionsInvocationsAdaptiveGroups'),
    doRequests: as('objects', 'durableObjectsInvocationsAdaptiveGroups'),
    rows,
    duration: rows,
  });
  const out: UsageDay = {};
  for (const l of lines) if (l.used !== null) out[l.key] = l.used;
  return Object.keys(out).length ? out : null;
}

/**
 * The answer is cut off: it holds as many groups as the query's (lowest)
 * limit allows. Cloudflare gives no error then, and a sum over it would be
 * too low, so such an answer counts as none.
 */
export function usageCut(answer: unknown, query: string): boolean {
  const limits = [...query.matchAll(/limit: ([0-9]+)/g)].map((m) => Number(m[1]));
  const viewer = isObj(answer) && isObj(answer.data) ? answer.data.viewer : null;
  const accounts = isObj(viewer) ? viewer.accounts : null;
  if (!limits.length || !Array.isArray(accounts) || !isObj(accounts[0])) return false;
  return Object.values(accounts[0]).some((g) => Array.isArray(g) && g.length >= Math.min(...limits));
}

const usageNode = (dataset: string, filter: string, fields: string, limit: number) => `${dataset}(limit: ${limit}, filter: {${filter}}) { ${fields} }`;
const usageAccount = (accountTag: string, nodes: string) => `{ viewer { accounts(filter: {accountTag: "${accountTag}"}) { ${nodes} } } }`;
const usageQuery = (accountTag: string, dataset: string, filter: string, fields: string, limit: number) => usageAccount(accountTag, usageNode(dataset, filter, fields, limit));

const TURN_DATASET = 'callsTurnUsageAdaptiveGroups';

/**
 * TURN data sent out since the 1st of this month, 00:00 UTC (whole account).
 * A query of its own too: the registry asks it alone now and then, to know
 * whether the month's allowance is used up (see relayAllowanceUsed).
 *
 * Two parts in the one query, `before` (the days until yesterday; not on the
 * 1st) and `today`: Cloudflare samples, and asked for a long time at once a
 * few big events of today (a long video call) can be missing altogether.
 */
export function turnMonthQuery(accountTag: string, now: number): string {
  if (!ACCOUNT_ID_RE.test(accountTag)) throw new Error('bad account id');
  // Whole days, as Cloudflare's own TURN examples filter (date_geq / date_leq).
  const today = new Date(now).toISOString().slice(0, 10);
  const first = `${today.slice(0, 7)}-01`;
  const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
  const part = (name: string, from: string, to: string) => `${name}: ${usageNode(TURN_DATASET, `date_geq: "${from}", date_leq: "${to}"`, 'sum { egressBytes }', 100 + queryStep(now))}`;
  return usageAccount(accountTag, (today === first ? '' : `${part('before', first, yesterday)} `) + part('today', today, today));
}

/** This month's TURN bytes from the answer to turnMonthQuery; null if Cloudflare gave no number. */
export function parseTurnMonth(answer: unknown): number | null {
  const sum = (part: string) => {
    const groups = usageGroups(answer, part);
    return groups && total(groups, 'egressBytes');
  };
  const today = sum('today');
  if (today === null) return null;
  // (On the 1st there are no days before, and the query doesn't ask for them.)
  if (!hasPart(answer, 'before')) return today;
  const before = sum('before');
  return before === null ? null : before + today;
}

/** Both times are in the same calendar month (UTC). */
export const sameUtcMonth = (a: number, b: number): boolean => new Date(a).toISOString().slice(0, 7) === new Date(b).toISOString().slice(0, 7);

/**
 * The month's relay allowance is used up: video must not go over a relayed
 * path any more (voice and direct calls go on). A missing number is "no".
 */
export function relayAllowanceUsed(used: number | null, limit: number = TURN_FREE_BYTES): boolean {
  return used !== null && used >= limit;
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const count = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.round(x) : null);

/**
 * The groups of one dataset in a GraphQL answer, or null when the answer has
 * errors or another shape. An empty list is an answer too: nothing happened.
 */
export function usageGroups(answer: unknown, dataset: string): Obj[] | null {
  if (!isObj(answer) || (Array.isArray(answer.errors) && answer.errors.length)) return null;
  const viewer = isObj(answer.data) ? answer.data.viewer : null;
  const accounts = isObj(viewer) ? viewer.accounts : null;
  if (!Array.isArray(accounts) || !isObj(accounts[0])) return null;
  const groups = accounts[0][dataset];
  return Array.isArray(groups) && groups.every(isObj) ? groups : null;
}

/** The answer holds this part, whatever is in it. */
function hasPart(answer: unknown, part: string): boolean {
  const viewer = isObj(answer) && isObj(answer.data) ? answer.data.viewer : null;
  const accounts = isObj(viewer) ? viewer.accounts : null;
  return Array.isArray(accounts) && isObj(accounts[0]) && part in accounts[0];
}

/** Adds up `group.sum[field]` over the groups; null if a group has no such number. */
function total(groups: Obj[], field: string): number | null {
  let n = 0;
  for (const g of groups) {
    const v = isObj(g.sum) ? count(g.sum[field]) : null;
    if (v === null) return null;
    n += v;
  }
  return n;
}

/** The largest `group.max[field]`; null if a group has no such number. */
function largest(groups: Obj[], field: string): number | null {
  let n = 0;
  for (const g of groups) {
    const v = isObj(g.max) ? count(g.max[field]) : null;
    if (v === null) return null;
    n = Math.max(n, v);
  }
  return n;
}

/** The GraphQL answers by query; a query that failed is null or missing. */
export type UsageAnswers = Partial<Record<UsageQuery, unknown>>;

/** The parts of the card when nothing was asked of Cloudflare (not set up). */
export function emptyUsageParts(m: UsageMode): UsageResponse['parts'] {
  return { worker: null, pages: null, own: null, scripts: [], ownScript: '', mode: m.mode, workerName: m.mode === 'worker' ? m.name : WORKER_SCRIPT };
}

/** Requests by script name, busiest first. Null: a group without a name or a number. */
function byScriptName(groups: Obj[], script: (g: Obj) => string): UsageScript[] | null {
  const per = new Map<string, number>();
  for (const g of groups) {
    const n = isObj(g.sum) ? count(g.sum.requests) : null;
    if (n === null || !script(g)) return null;
    per.set(script(g), (per.get(script(g)) ?? 0) + n);
  }
  return [...per].map(([name, requests]) => ({ name, requests })).sort((x, y) => y.requests - x.requests);
}

/**
 * Turns Cloudflare's answers into one line per limit. `m`: how the instance
 * is hosted and the name its own requests are counted under (usageMode).
 */
export function parseUsage(a: UsageAnswers, m: UsageMode = { mode: 'pages', name: '' }): { lines: UsageLine[]; parts: UsageResponse['parts']; turn: UsageResponse['turn'] } {
  const ownScript = m.mode === 'pages' ? m.name : '';
  const workers = usageGroups(a.workers, 'workersInvocationsAdaptive');
  const pagesGroups = usageGroups(a.pages, 'pagesFunctionsInvocationsAdaptiveGroups');
  const pages = pagesGroups && total(pagesGroups, 'requests');
  const script = (g: Obj) => (isObj(g.dimensions) && typeof g.dimensions.scriptName === 'string' ? g.dimensions.scriptName : '');
  // Should the Workers numbers also hold the Pages Functions (as scripts named
  // "pages-worker--…"), they are left out there once the Pages dataset has
  // answered, so nothing is counted twice.
  const plain = workers && total(pages === null ? workers : workers.filter((g) => !script(g).startsWith(PAGES_SCRIPT_PREFIX)), 'requests');

  let parts: UsageResponse['parts'];
  if (m.mode === 'worker') {
    // One Worker takes the requests: its own count is its line among the Workers
    // (Pages Functions that show up there are other projects', and left out).
    const list = workers && byScriptName(workers.filter((g) => !script(g).startsWith(PAGES_SCRIPT_PREFIX)), script);
    const named = list?.find((x) => x.name === m.name);
    // (No Worker ran today at all: 0. A name that is not among them is not "0": it may be misspelt.)
    const own = !list ? null : named ? named.requests : list.length === 0 ? 0 : null;
    parts = { worker: own, pages, own, scripts: (list ?? []).slice(0, MAX_USAGE_SCRIPTS), ownScript: named?.name ?? '', mode: 'worker', workerName: m.name };
  } else {
    const worker = workers && total(workers.filter((g) => script(g) === WORKER_SCRIPT), 'requests');
    // Pages Functions by project. cha7's own: the one named, or the only one there is.
    const byScript = usageGroups(a.pagesScripts, 'pagesFunctionsInvocationsAdaptiveGroups');
    const list = byScript && byScriptName(byScript, script);
    const scripts = list ?? [];
    const named = ownScript ? scripts.find((x) => x.name === ownScript) : undefined;
    // (Nothing ran today at all: cha7's own count is 0 too. A name that matches nothing is not "0": it may be misspelt.)
    const own = !list ? null : named ? named.requests : scripts.length === 0 ? 0 : scripts.length === 1 && !ownScript ? scripts[0].requests : null;
    parts = { worker, pages, own, scripts: scripts.slice(0, MAX_USAGE_SCRIPTS), ownScript: own === null ? '' : (named?.name ?? scripts[0]?.name ?? ''), mode: 'pages', workerName: WORKER_SCRIPT };
  }

  const doGroups = usageGroups(a.doRequests, 'durableObjectsInvocationsAdaptiveGroups');
  const rows = usageGroups(a.rows, 'durableObjectsPeriodicGroups');
  const active = usageGroups(a.duration, 'durableObjectsPeriodicGroups');
  const activeUs = active && total(active, 'activeTime');
  const sql = usageGroups(a.sqlStorage, 'durableObjectsSqlStorageGroups');
  const kv = usageGroups(a.kvStorage, 'durableObjectsStorageGroups');
  const stored = (sql && largest(sql, 'storedBytes')) ?? (kv && largest(kv, 'storedBytes'));

  const used: Record<UsageKey, number | null> = {
    // Without the Workers numbers there is no total; without the Pages ones it would be too low.
    requests: plain === null || pages === null ? null : plain + pages,
    doRequests: doGroups && total(doGroups, 'requests'),
    rowsRead: rows && total(rows, 'rowsRead'),
    rowsWritten: rows && total(rows, 'rowsWritten'),
    // GB-s, to one decimal (a quiet day is a few GB-s).
    duration: activeUs === null ? null : Math.round(activeUs * DO_GB_PER_ACTIVE_US * 10) / 10,
    storedBytes: stored,
  };
  return {
    lines: USAGE_KEYS.map((key) => ({ key, used: used[key], limit: FREE_LIMITS[key] })),
    parts,
    turn: { used: parseTurnMonth(a.turn), limit: TURN_FREE_BYTES },
  };
}

/**
 * Today's rows written by who and by hour, from the rowsBy answer.
 * `registry`: the registry's object id; `inboxes`: object id -> account key
 * of every member's inbox. Null when Cloudflare gave no usable breakdown.
 */
export function parseRowsBy(answer: unknown, registry: string, inboxes: Map<string, string>): UsageRows | null {
  const groups = usageGroups(answer, 'durableObjectsPeriodicGroups');
  if (!groups) return null;
  const out: UsageRows = { registry: 0, inboxes: 0, other: 0, busiest: [], hours: [] };
  const perInbox = new Map<string, number>();
  const perHour = new Map<number, number>();
  for (const g of groups) {
    const n = isObj(g.sum) ? count(g.sum.rowsWritten) : null;
    const d = isObj(g.dimensions) ? g.dimensions : null;
    const id = d && typeof d.objectId === 'string' ? d.objectId : null;
    const hour = d && typeof d.datetimeHour === 'string' ? Date.parse(d.datetimeHour) : NaN;
    if (n === null || id === null || !Number.isFinite(hour)) return null;
    if (!n) continue;
    const pub = inboxes.get(id);
    if (id === registry) out.registry += n;
    else if (pub) {
      out.inboxes += n;
      perInbox.set(pub, (perInbox.get(pub) ?? 0) + n);
    } else out.other += n;
    perHour.set(hour, (perHour.get(hour) ?? 0) + n);
  }
  out.busiest = [...perInbox]
    .map(([pub, written]) => ({ pub, written }))
    .sort((x, y) => y.written - x.written)
    .slice(0, MAX_USAGE_INBOXES);
  out.hours = [...perHour].map(([at, written]) => ({ at, written })).sort((x, y) => x.at - y.at);
  return out;
}

/**
 * Requests that cha7's Functions turned away before any inbox, when there are
 * far too many of them: null while things look normal, or when a number is
 * missing. Almost every request the Functions pass on is a Durable Object
 * request too, so Function requests far above Durable Object requests mean
 * something asks again and again and is refused each time (a device with a
 * wrong clock did that on 4 December 2026: 19,600 of 20,900). The margin is
 * wide (three times, plus 2,000) because the two numbers are counted apart:
 * the Durable Object one is for the whole account and holds every WebSocket
 * message.
 */
export function usageTurnedAway(ownPages: number | null, doRequests: number | null): number | null {
  if (ownPages === null || doRequests === null) return null;
  return ownPages > 3 * doRequests + 2_000 ? ownPages - doRequests : null;
}

/** From this share of a limit on, a line is marked. */
export const USAGE_ATTN_PERCENT = 80;

/** Whole percent of the limit used, rounded down (99.9% is not "100%"), never below 0. */
export function usagePercent(used: number, limit: number): number {
  if (!(limit > 0) || !(used > 0)) return 0;
  return Math.floor((used / limit) * 100);
}

/**
 * The percent as shown: one decimal below 10% (rounded down, so a little use
 * never reads "0%": 315 of 100,000 is "0.3"), whole percent from 10% on.
 */
export function usagePercentText(used: number, limit: number): string {
  if (!(limit > 0) || !(used > 0)) return '0';
  const p = (used / limit) * 100;
  if (p >= 10) return String(Math.floor(p));
  const tenth = Math.floor(p * 10) / 10;
  return tenth > 0 ? tenth.toFixed(1) : '<0.1';
}

/** 'attn' from 80% of the limit, 'full' from 100%. */
export function usageLevel(used: number, limit: number): 'ok' | 'attn' | 'full' {
  const p = usagePercent(used, limit);
  return p >= 100 ? 'full' : p >= USAGE_ATTN_PERCENT ? 'attn' : 'ok';
}

/** 1234567 -> "1,234,567". */
export function usageCount(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+$)/g, ',');
}

/** Bytes as MB below 1 GB, else GB (decimal, like Cloudflare's 5 GB). */
export function usageBytes(n: number): string {
  if (n < 1_000_000_000) return `${n < 10_000_000 ? (n / 1_000_000).toFixed(1) : Math.round(n / 1_000_000)} MB`;
  if (n % 1_000_000_000 === 0) return `${usageCount(n / 1_000_000_000)} GB`;
  return `${(n / 1_000_000_000).toFixed(2)} GB`;
}
