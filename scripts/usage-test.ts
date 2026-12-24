// Unit test for shared/src/usage.ts: the GraphQL queries, reading Cloudflare's
// answers into one line per Free plan limit, and the thresholds. The answers
// are made up from the documented shape of the GraphQL Analytics API (no
// account is asked). Run: node scripts/usage-test.ts

import {
  FREE_LIMITS,
  TURN_FREE_BYTES,
  parseRowsBy,
  parseTurnMonth,
  parseYesterday,
  usageCut,
  queryStep,
  parseUsage,
  relayAllowanceUsed,
  sameUtcMonth,
  turnMonthQuery,
  usageBytes,
  usageCount,
  usageGroups,
  usageLevel,
  usagePercent,
  usagePercentText,
  usageQueries,
  usageTurnedAway,
  usageMode,
  emptyUsageParts,
  sumStore,
  storeMembers,
  MAX_USAGE_WAITING,
  type UsageAnswers,
  type UsageKey,
} from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

// ---------- queries ----------
const account = '0123456789abcdef0123456789abcdef';
const now = Date.UTC(2026, 11, 1, 15, 30, 12);
const q = usageQueries(account, now);
check('queries: one per dataset', Object.keys(q).join() === 'workers,pages,pagesScripts,doRequests,rows,duration,rowsBy,sqlStorage,kvStorage,turn,yesterday');
check('queries: every one names the account', Object.values(q).every((s) => s.includes(`accounts(filter: {accountTag: "${account}"})`)));
check(
  'workers: today from 00:00 UTC to now, by script',
  q.workers.includes('workersInvocationsAdaptive(limit: 9581, filter: {datetime_geq: "2026-12-01T00:00:00Z", datetime_leq: "2026-12-01T15:30:12.000Z"})') &&
    q.workers.includes('sum { requests } dimensions { scriptName }'),
  q.workers,
);
check('pages: its own dataset', q.pages.includes('pagesFunctionsInvocationsAdaptiveGroups(') && q.pages.includes('datetime_geq: "2026-12-01T00:00:00Z"'));
check(
  'pages by project: the same dataset, by script, as a query of its own',
  q.pagesScripts.includes('pagesFunctionsInvocationsAdaptiveGroups(') && q.pagesScripts.includes('sum { requests } dimensions { scriptName }') && !q.pages.includes('scriptName'),
);
check('doRequests: today by date', q.doRequests.includes('durableObjectsInvocationsAdaptiveGroups(limit: 681, filter: {date_geq: "2026-12-01"}) { sum { requests } }'));
check('rows: read and written', q.rows.includes('durableObjectsPeriodicGroups(limit: 681, filter: {date_geq: "2026-12-01"}) { sum { rowsRead rowsWritten } }'));
check('duration: active time, a query of its own', q.duration.includes('durableObjectsPeriodicGroups(limit: 681, filter: {date_geq: "2026-12-01"}) { sum { activeTime } }') && !q.rows.includes('activeTime'));
check('storage: from yesterday on', q.sqlStorage.includes('durableObjectsSqlStorageGroups(limit: 681, filter: {date_geq: "2026-11-30"}) { max { storedBytes } }'));
check('storage: the documented dataset too', q.kvStorage.includes('durableObjectsStorageGroups(limit: 681, filter: {date_geq: "2026-11-30"}) { max { storedBytes } }'));
check('queries: the day is UTC just before midnight', usageQueries(account, Date.UTC(2026, 11, 1, 23, 59, 59)).rows.includes('"2026-12-01"'));
check('queries: and just after', usageQueries(account, Date.UTC(2026, 11, 2, 0, 0, 1)).rows.includes('"2026-12-02"'));
for (const bad of ['', 'abc', account.toUpperCase(), `${account}"}) { x }`, account.slice(1) + '"']) {
  let threw = false;
  try {
    usageQueries(bad, now);
  } catch {
    threw = true;
  }
  check(`queries: account id ${JSON.stringify(bad.slice(0, 12))}… refused`, threw);
}

// Cloudflare repeats an old answer to a query that is word for word the same.
{
  const later = usageQueries(account, now + 96_000);
  const same = (Object.keys(q) as (keyof typeof q)[]).filter((k) => q[k] === later[k]);
  check('queries: 96 seconds later every one has another text', same.length === 0, same.join());
  const day = Date.UTC(2026, 11, 1);
  const steps = new Set(Array.from({ length: 900 }, (_, i) => queryStep(day + i * 96_000)));
  check('queries: no text comes back within a day', steps.size === 900 && Math.min(...steps) === 0 && Math.max(...steps) === 899);
}

// ---------- answers ----------
const answer = (dataset: string, groups: unknown[]) => ({ data: { viewer: { accounts: [{ [dataset]: groups }] } }, errors: null });
const failed = { data: null, errors: [{ message: 'unknown field "rowsRead"', path: null, extensions: { code: 'validation' } }] };

check('groups: found', usageGroups(answer('x', [{ sum: { requests: 1 } }]), 'x')?.length === 1);
check('groups: empty list is an answer', usageGroups(answer('x', []), 'x')?.length === 0);
check('groups: errors -> null', usageGroups(failed, 'x') === null);
check('groups: errors beside data -> null', usageGroups({ ...answer('x', []), errors: [{ message: 'no' }] }, 'x') === null);
check('groups: other dataset -> null', usageGroups(answer('y', []), 'x') === null);
check('groups: no account -> null', usageGroups({ data: { viewer: { accounts: [] } } }, 'x') === null);
for (const junk of [null, undefined, 'x', 7, [], { data: null }, { data: { viewer: null } }, { data: { viewer: { accounts: [{ x: 'no' }] } } }, { data: { viewer: { accounts: [{ x: [1] }] } } }])
  check(`groups: junk ${JSON.stringify(junk)} -> null`, usageGroups(junk, 'x') === null);

const full: UsageAnswers = {
  workers: answer('workersInvocationsAdaptive', [
    { sum: { requests: 120 }, dimensions: { scriptName: 'cha7-inbox' } },
    { sum: { requests: 30 }, dimensions: { scriptName: 'cha7-inbox' } }, // a second group of the same script
    { sum: { requests: 4000 }, dimensions: { scriptName: 'another-project' } },
  ]),
  pages: answer('pagesFunctionsInvocationsAdaptiveGroups', [{ sum: { requests: 61_000 } }]),
  doRequests: answer('durableObjectsInvocationsAdaptiveGroups', [{ sum: { requests: 82_345 } }]),
  rows: answer('durableObjectsPeriodicGroups', [{ sum: { rowsRead: 1_250_000, rowsWritten: 99_999 } }]),
  // 1,520 s of running time in two groups (microseconds): 190 GB-s at 128 MB.
  duration: answer('durableObjectsPeriodicGroups', [{ sum: { activeTime: 1_000_000_000 } }, { sum: { activeTime: 520_000_000 } }]),
  sqlStorage: answer('durableObjectsSqlStorageGroups', [{ max: { storedBytes: 700_000_000 } }, { max: { storedBytes: 812_000_000 } }]),
  kvStorage: answer('durableObjectsStorageGroups', [{ max: { storedBytes: 5 } }]),
};
const used = (a: UsageAnswers) => Object.fromEntries(parseUsage(a).lines.map((l) => [l.key, l.used])) as Record<UsageKey, number | null>;
const u = used(full);
check('parse: one line per limit, in order', parseUsage(full).lines.map((l) => l.key).join() === 'requests,doRequests,rowsRead,rowsWritten,duration,storedBytes');
check('parse: every line has its Free plan limit', parseUsage(full).lines.every((l) => l.limit === FREE_LIMITS[l.key]));
check('parse: requests = all Workers + Pages Functions', u.requests === 120 + 30 + 4000 + 61_000, String(u.requests));
check('parse: the Worker and the Pages part', parseUsage(full).parts.worker === 150 && parseUsage(full).parts.pages === 61_000);
check('parse: Durable Object requests', u.doRequests === 82_345);
check('parse: rows read and written', u.rowsRead === 1_250_000 && u.rowsWritten === 99_999);
check('parse: duration in GB-s (active time at 128 MB)', u.duration === 190 && FREE_LIMITS.duration === 13_000, String(u.duration));
check('parse: duration to one decimal', used({ ...full, duration: answer('durableObjectsPeriodicGroups', [{ sum: { activeTime: 30_500_000 } }]) }).duration === 3.8);
const noDur = used({ ...full, duration: failed });
check('parse: duration query refused (a field Cloudflare does not know) -> only that line is empty', noDur.duration === null && noDur.rowsWritten === 99_999 && noDur.doRequests === 82_345);
check('parse: duration never asked -> no number', used({ ...full, duration: undefined }).duration === null);
check('parse: stored = largest sample of the SQL dataset', u.storedBytes === 812_000_000, String(u.storedBytes));

check('parse: no SQL storage dataset -> the documented one', used({ ...full, sqlStorage: failed }).storedBytes === 5);
check('parse: no storage at all -> no number', used({ ...full, sqlStorage: failed, kvStorage: undefined }).storedBytes === null);
const noRows = used({ ...full, rows: failed });
check('parse: rows query refused -> only those two lines are empty', noRows.rowsRead === null && noRows.rowsWritten === null && noRows.requests === 65_150 && noRows.doRequests === 82_345);
check('parse: a rows answer without the fields -> no number', used({ ...full, rows: answer('durableObjectsPeriodicGroups', [{ sum: { cpuTime: 3 } }]) }).rowsRead === null);
check('parse: no Pages answer -> no request total (it would be too low)', used({ ...full, pages: failed }).requests === null);
check('parse: ...but the Worker part is still known', parseUsage({ ...full, pages: failed }).parts.worker === 150);
check('parse: no Workers answer -> no request total', used({ ...full, workers: undefined }).requests === null);
check('queries: no limit is over the 10,000 Cloudflare takes', Object.values(usageQueries(account, Date.UTC(2026, 11, 1, 23, 59, 59))).every((x) => [...x.matchAll(/limit: ([0-9]+)/g)].every((m) => Number(m[1]) <= 10_000)));
// An answer as long as the limit is cut off, and says nothing of it.
const groupsOf = (n: number) => answer('x', Array.from({ length: n }, () => ({ sum: { requests: 1 } })));
check('cut: fewer groups than the limit is whole', !usageCut(groupsOf(99), 'x(limit: 100, …)') && !usageCut(answer('x', []), 'x(limit: 100, …)'));
check('cut: as many as the limit is cut off', usageCut(groupsOf(100), 'x(limit: 100, …)'));
check('cut: junk is no cut answer (and no crash)', [null, undefined, 7, failed, { data: {} }].every((x) => !usageCut(x, 'x(limit: 1, …)')));
// Yesterday: one query, read by the same rules.
check(
  'yesterday: the whole UTC day before, not a minute of today',
  q.yesterday.includes('datetime_geq: "2026-11-30T00:00:00Z", datetime_leq: "2026-11-30T23:59:59.999Z"') && q.yesterday.includes('date_geq: "2026-11-30", date_leq: "2026-11-30"') && !q.yesterday.includes('_leq: "2026-12-01'),
  q.yesterday,
);
const yday = (over: Record<string, unknown> = {}) => ({
  data: { viewer: { accounts: [{
    workers: [{ sum: { requests: 690 }, dimensions: { scriptName: 'cha7' } }, { sum: { requests: 5 }, dimensions: { scriptName: 'pages-worker--1-production' } }],
    pages: [{ sum: { requests: 5 } }], objects: [{ sum: { requests: 900 } }], rows: [{ sum: { rowsRead: 7_000, rowsWritten: 400, activeTime: 80_000_000 } }], ...over,
  }] } }, errors: null,
});
const y = parseYesterday(yday());
check('yesterday: every daily number, nothing counted twice', JSON.stringify(y) === JSON.stringify({ requests: 695, doRequests: 900, rowsRead: 7_000, rowsWritten: 400, duration: 10 }), JSON.stringify(y));
check('yesterday: a part without a number is left out', parseYesterday(yday({ rows: null }))?.rowsWritten === undefined && parseYesterday(yday({ rows: null }))?.doRequests === 900);
check('yesterday: refused or missing -> null', parseYesterday(failed) === null && parseYesterday(undefined) === null);
const zeros = used({
  workers: answer('workersInvocationsAdaptive', []),
  pages: answer('pagesFunctionsInvocationsAdaptiveGroups', []),
  doRequests: answer('durableObjectsInvocationsAdaptiveGroups', []),
  rows: answer('durableObjectsPeriodicGroups', []),
  duration: answer('durableObjectsPeriodicGroups', []),
  sqlStorage: answer('durableObjectsSqlStorageGroups', []),
});
check('parse: nothing happened today -> zeros', Object.values(zeros).every((v) => v === 0), JSON.stringify(zeros));
check('parse: nothing answered (wrong token) -> no numbers', Object.values(used({ workers: failed, pages: failed, doRequests: failed, rows: failed, sqlStorage: failed, kvStorage: failed })).every((v) => v === null));
check('parse: no answers at all -> no numbers', Object.values(used({})).every((v) => v === null));
// Should Pages Functions also show up among the Workers scripts, they are counted once.
const twice: UsageAnswers = {
  ...full,
  workers: answer('workersInvocationsAdaptive', [
    { sum: { requests: 150 }, dimensions: { scriptName: 'cha7-inbox' } },
    { sum: { requests: 61_000 }, dimensions: { scriptName: 'pages-worker--1234567-production' } },
  ]),
};
check('parse: Pages Functions listed in both datasets are counted once', used(twice).requests === 61_150, String(used(twice).requests));
check('parse: ...and no total when the Pages dataset gave nothing', used({ ...twice, pages: failed }).requests === null);
const doReq = (v: unknown) => used({ ...full, doRequests: answer('durableObjectsInvocationsAdaptiveGroups', [{ sum: { requests: v } }]) }).doRequests;
check('parse: negative or non-number sums -> no number', doReq(-1) === null && doReq('9') === null && doReq(null) === null);

// ---------- cha7's own Pages Functions ----------
const CHA7 = 'pages-worker--1234567-production';
const OTHER = 'pages-worker--7654321-production';
const byScript = (rows: [string, number][]) => answer('pagesFunctionsInvocationsAdaptiveGroups', rows.map(([scriptName, requests]) => ({ sum: { requests }, dimensions: { scriptName } })));
const parts = (a: UsageAnswers, own = '') => parseUsage(a, usageMode(own, undefined)).parts;
check('own: no answer by project -> not known, nothing listed', parts(full).own === null && parts(full).scripts.length === 0);
check('own: the query refused -> not known, the total is still there', parts({ ...full, pagesScripts: failed }).own === null && used({ ...full, pagesScripts: failed }).requests === 65_150);
const one = { ...full, pagesScripts: byScript([[CHA7, 20_000], [CHA7, 938]]) };
check('own: one project with Functions on the account: that is cha7', parts(one).own === 20_938 && parts(one).ownScript === CHA7 && parts(one).scripts.length === 1, JSON.stringify(parts(one)));
const two = { ...full, pagesScripts: byScript([[OTHER, 40_062], [CHA7, 20_938]]) };
check('own: several projects and none named: not known', parts(two).own === null && parts(two).ownScript === '');
check('own: ...they are listed, busiest first', parts(two).scripts.map((x) => `${x.name} ${x.requests}`).join() === `${OTHER} 40062,${CHA7} 20938`);
check('own: named (CF_PAGES_SCRIPT): that one, marked in the list', parts(two, CHA7).own === 20_938 && parts(two, CHA7).ownScript === CHA7 && parts(two, CHA7).scripts.length === 2);
check('own: a name that matches nothing is not "0": the list shows what there is', parts(two, 'pages-worker--1-production').own === null && parts(two, 'pages-worker--1-production').scripts.length === 2);
check('own: nothing ran today -> 0', parts({ ...full, pagesScripts: byScript([]) }).own === 0 && parts({ ...full, pagesScripts: byScript([]) }, CHA7).own === 0);
check('own: a group without a name or a number -> not known', parts({ ...full, pagesScripts: answer('pagesFunctionsInvocationsAdaptiveGroups', [{ sum: { requests: 5 } }]) }).own === null);
check('own: the list is the three busiest', parts({ ...full, pagesScripts: byScript(Array.from({ length: 30 }, (_, i): [string, number] => [`pages-worker--${i}-production`, i])) }).scripts.map((x) => x.requests).join() === '29,28,27');
check('own: the totals do not change with it', used(two).requests === u.requests && parts(two).pages === 61_000);
check('own: Pages mode says so, and names the Worker it counts', parts(two, CHA7).mode === 'pages' && parts(two, CHA7).workerName === 'cha7-inbox' && parts(two).mode === 'pages' && parts(two).workerName === 'cha7-inbox');

// ---------- which way of hosting (the two Worker variables) ----------
const sameMode = (m: { mode: string; name: string }, mode: string, name: string) => m.mode === mode && m.name === name;
check('mode: CF_PAGES_SCRIPT set -> Pages, that name', sameMode(usageMode(CHA7, undefined), 'pages', CHA7));
check('mode: CF_PAGES_SCRIPT wins over WORKER_NAME (the live instance during the move)', sameMode(usageMode(CHA7, 'cha7-inbox'), 'pages', CHA7));
check('mode: only WORKER_NAME -> one Worker, that name', sameMode(usageMode(undefined, 'my-cha7'), 'worker', 'my-cha7') && sameMode(usageMode('', ' cha7-inbox '), 'worker', 'cha7-inbox'));
check('mode: neither -> Pages with no name', sameMode(usageMode(undefined, undefined), 'pages', '') && sameMode(usageMode('', ''), 'pages', '') && sameMode(usageMode(null, null), 'pages', ''));
check('mode: a value that is no script name counts as not set', sameMode(usageMode('no spaces"}', 'my-cha7'), 'worker', 'my-cha7') && sameMode(usageMode(undefined, 'a b'), 'pages', '') && sameMode(usageMode(undefined, 'x'.repeat(101)), 'pages', ''));
check('mode: nothing asked of Cloudflare (not set up) -> empty parts that still say the mode',
  JSON.stringify(emptyUsageParts(usageMode(undefined, 'my-cha7'))) === JSON.stringify({ worker: null, pages: null, own: null, scripts: [], ownScript: '', mode: 'worker', workerName: 'my-cha7' }) &&
    JSON.stringify(emptyUsageParts(usageMode(CHA7, undefined))) === JSON.stringify({ worker: null, pages: null, own: null, scripts: [], ownScript: '', mode: 'pages', workerName: 'cha7-inbox' }) &&
    emptyUsageParts(usageMode(undefined, undefined)).mode === 'pages');

// ---------- cha7 as one Worker (WORKER_NAME) ----------
const W = 'my-cha7';
const byWorker = (rows: [string, number][]) => answer('workersInvocationsAdaptive', rows.map(([scriptName, requests]) => ({ sum: { requests }, dimensions: { scriptName } })));
const wparts = (a: UsageAnswers, name = W) => parseUsage(a, usageMode(undefined, name)).parts;
const wused = (a: UsageAnswers, name = W) => Object.fromEntries(parseUsage(a, usageMode(undefined, name)).lines.map((l) => [l.key, l.used])) as Record<UsageKey, number | null>;
const alone: UsageAnswers = { ...full, workers: byWorker([[W, 900], [W, 334]]), pages: answer('pagesFunctionsInvocationsAdaptiveGroups', []), pagesScripts: byScript([]) };
check('worker: the only Worker on the account: its requests are cha7\'s own', wparts(alone).own === 1_234 && wparts(alone).worker === 1_234 && wparts(alone).ownScript === W && wparts(alone).mode === 'worker' && wparts(alone).workerName === W, JSON.stringify(wparts(alone)));
check('worker: ...and the day\'s total is those requests', wused(alone).requests === 1_234 && wparts(alone).pages === 0);
const shared: UsageAnswers = { ...full, workers: byWorker([['another-project', 4_000], [W, 1_234], ['third', 7], ['fourth', 3]]), pagesScripts: byScript([[OTHER, 61_000]]) };
check('worker: other projects on the account: own is this Worker only, the total is all of them', wparts(shared).own === 1_234 && wused(shared).requests === 4_000 + 1_234 + 7 + 3 + 61_000, String(wused(shared).requests));
check('worker: the list is the busiest Workers, not Pages projects, this one marked', wparts(shared).scripts.map((x) => `${x.name} ${x.requests}`).join() === `another-project 4000,${W} 1234,third 7` && wparts(shared).ownScript === W);
check('worker: Pages Functions of other projects are still told', wparts(shared).pages === 61_000);
check('worker: cha7-inbox is no special name here', wparts(full).own === null && wparts(full, 'cha7-inbox').own === 150 && wparts(full, 'cha7-inbox').workerName === 'cha7-inbox');
check('worker: a name that is not among the Workers is not "0": the list shows what there is', wparts(shared, 'misspelt').own === null && wparts(shared, 'misspelt').worker === null && wparts(shared, 'misspelt').ownScript === '' && wparts(shared, 'misspelt').scripts.length === 3);
check('worker: no Worker ran today -> 0', wparts({ ...full, workers: byWorker([]) }).own === 0 && wparts({ ...full, workers: byWorker([]) }).scripts.length === 0);
check('worker: the Workers query refused -> not known, nothing listed, no total', wparts({ ...full, workers: failed }).own === null && wparts({ ...full, workers: failed }).scripts.length === 0 && wused({ ...full, workers: failed }).requests === null);
check('worker: a group without a name or a number -> not known', wparts({ ...full, workers: answer('workersInvocationsAdaptive', [{ sum: { requests: 5 } }]) }).own === null && wparts({ ...full, workers: answer('workersInvocationsAdaptive', [{ sum: {}, dimensions: { scriptName: W } }]) }).own === null);
const mixed: UsageAnswers = { ...full, workers: byWorker([[W, 150], [CHA7, 61_000]]), pagesScripts: byScript([[CHA7, 61_000]]) };
check('worker: Pages Functions that show up among the Workers are not listed as Workers, and counted once', wparts(mixed).scripts.map((x) => x.name).join() === W && wparts(mixed).own === 150 && wused(mixed).requests === 61_150, JSON.stringify(wparts(mixed)));
check('worker: the Pages query by project is not needed', wparts({ ...shared, pagesScripts: failed }).own === 1_234 && wparts({ ...shared, pagesScripts: undefined }).scripts.length === 3);
check('worker: the other lines are the same in both modes', JSON.stringify(parseUsage(full, usageMode(undefined, W)).lines) === JSON.stringify(parseUsage(full).lines) && JSON.stringify(parseUsage(full, usageMode(undefined, W)).turn) === JSON.stringify(parseUsage(full).turn));
check('worker: the loop warning works on the Worker\'s own count', usageTurnedAway(wparts({ ...shared, workers: byWorker([[W, 20_938]]) }).own, 1_332) === 19_606 && usageTurnedAway(wparts(shared, 'misspelt').own, 1_332) === null);
// After the live site has moved onto cha7-inbox: CF_PAGES_SCRIPT removed, WORKER_NAME = cha7-inbox.
const moved = parseUsage(full, usageMode('', 'cha7-inbox')).parts;
check('worker: the live instance after its move counts cha7-inbox and looks for no Pages script', moved.mode === 'worker' && moved.own === 150 && moved.ownScript === 'cha7-inbox' && moved.scripts.every((x) => !x.name.startsWith('pages-worker--')));

// ---------- "something is retrying in a loop" ----------
check('loop: the day of the wrong clock (20,938 Function requests, 1,332 inbox requests) warns', usageTurnedAway(20_938, 1_332) === 19_606);
check('loop: a normal day does not (every passed request is an inbox request too)', usageTurnedAway(1_400, 1_332) === null && usageTurnedAway(30_000, 82_345) === null);
check('loop: a quiet server with some junk does not', usageTurnedAway(1_900, 0) === null && usageTurnedAway(2_000, 0) === null);
check('loop: the rule is three times the inbox requests plus 2,000', usageTurnedAway(5_000, 1_000) === null && usageTurnedAway(5_001, 1_000) === 4_001);
check('loop: a missing number never warns', usageTurnedAway(null, 5) === null && usageTurnedAway(50_000, null) === null);

// ---------- TURN data this month ----------
const mid = Date.UTC(2026, 11, 17, 9, 5, 3);
check(
  'turn: since the 1st of the month 00:00 UTC, egress bytes, whole account',
  turnMonthQuery(account, mid).includes('before: callsTurnUsageAdaptiveGroups(limit: 440, filter: {date_geq: "2026-12-01", date_leq: "2026-12-16"}) { sum { egressBytes } } today: callsTurnUsageAdaptiveGroups(limit: 440, filter: {date_geq: "2026-12-17", date_leq: "2026-12-17"}) { sum { egressBytes } }') &&
    turnMonthQuery(account, mid).includes(`accounts(filter: {accountTag: "${account}"})`),
  turnMonthQuery(account, mid),
);
check('turn: the same query is among the card\'s', usageQueries(account, mid).turn === turnMonthQuery(account, mid));
check('turn: the month is UTC just before it ends', turnMonthQuery(account, Date.UTC(2026, 11, 31, 23, 59, 59)).includes('date_geq: "2026-12-31", date_leq: "2026-12-31"'));
check('turn: and just after', turnMonthQuery(account, Date.UTC(2027, 0, 1, 0, 0, 1)).includes('date_geq: "2027-01-01", date_leq: "2027-01-01"') && !turnMonthQuery(account, Date.UTC(2027, 0, 1, 0, 0, 1)).includes('before'));
let turnThrew = false;
try {
  turnMonthQuery('abc', mid);
} catch {
  turnThrew = true;
}
check('turn: a bad account id is refused', turnThrew);
const turnAnswer = (groups: unknown[]) => answer('today', groups);
const turnParts = (before: unknown) => ({ data: { viewer: { accounts: [{ before, today: [{ sum: { egressBytes: 2_000 } }] }] } }, errors: null });
check('turn: the days before and today are added', parseTurnMonth(turnParts([{ sum: { egressBytes: 5_000 } }])) === 7_000 && parseTurnMonth(turnParts([])) === 2_000);
check('turn: the days before without a number -> no number, not a too low one', parseTurnMonth(turnParts([{ sum: {} }])) === null && parseTurnMonth(turnParts(null)) === null);
check('turn: groups are added up', parseTurnMonth(turnAnswer([{ sum: { egressBytes: 40_000_000_000 } }, { sum: { egressBytes: 1_300_000_000 } }])) === 41_300_000_000);
check('turn: nothing relayed this month -> 0', parseTurnMonth(turnAnswer([])) === 0);
check('turn: query refused or missing -> no number', parseTurnMonth(failed) === null && parseTurnMonth(undefined) === null && parseTurnMonth(turnAnswer([{ sum: { ingressBytes: 5 } }])) === null);
const withTurn = parseUsage({ ...full, turn: turnAnswer([{ sum: { egressBytes: 812_000_000_000 } }]) });
check('turn: on the card against 1,000 GB', withTurn.turn.used === 812_000_000_000 && withTurn.turn.limit === TURN_FREE_BYTES && TURN_FREE_BYTES === 1_000_000_000_000);
check('turn: no answer -> no number, the day\'s lines are still there', parseUsage(full).turn.used === null && parseUsage(full).lines.length === 6);
check('turn: the other lines do not change with it', JSON.stringify(withTurn.lines) === JSON.stringify(parseUsage(full).lines));
check('turn: 80% warns, 100% is full', usageLevel(799_999_999_999, TURN_FREE_BYTES) === 'ok' && usageLevel(800_000_000_000, TURN_FREE_BYTES) === 'attn' && usageLevel(TURN_FREE_BYTES, TURN_FREE_BYTES) === 'full');
check('relay guard: below the allowance video may be relayed', !relayAllowanceUsed(0) && !relayAllowanceUsed(999_999_999_999));
check('relay guard: at or over it, not', relayAllowanceUsed(TURN_FREE_BYTES) && relayAllowanceUsed(1_200_000_000_000));
check('relay guard: no number is not "used up"', !relayAllowanceUsed(null));
check('month: the same UTC month', sameUtcMonth(Date.UTC(2026, 11, 1, 0, 0, 0), Date.UTC(2026, 11, 31, 23, 59, 59)));
check('month: the next month, and the same month a year on, are not', !sameUtcMonth(Date.UTC(2026, 11, 31, 23, 59, 59), Date.UTC(2027, 0, 1, 0, 0, 0)) && !sameUtcMonth(Date.UTC(2026, 11, 5), Date.UTC(2027, 11, 5)));

// ---------- thresholds ----------
check('percent: 0', usagePercent(0, 100_000) === 0);
check('percent: half', usagePercent(50_000, 100_000) === 50);
check('percent: 79.999% -> 79', usagePercent(79_999, 100_000) === 79);
check('percent: 99.999% is not 100', usagePercent(99_999, 100_000) === 99);
check('percent: over the limit', usagePercent(150_000, 100_000) === 150);
check('shown percent: 315 of 100,000 -> 0.3', usagePercentText(315, 100_000) === '0.3');
check('shown percent: 68,252 of 5,000,000 -> 1.3', usagePercentText(68_252, 5_000_000) === '1.3');
check('shown percent: tiny -> <0.1', usagePercentText(5, 100_000) === '<0.1');
check('shown percent: none -> 0', usagePercentText(0, 100_000) === '0');
check('shown percent: 84,000 -> 84 (whole from 10%)', usagePercentText(84_000, 100_000) === '84');
check('percent: junk -> 0', usagePercent(-5, 100) === 0 && usagePercent(5, 0) === 0 && usagePercent(NaN, 100) === 0);
check('level: below 80% ok', usageLevel(79_999, 100_000) === 'ok');
check('level: 80% attn', usageLevel(80_000, 100_000) === 'attn');
check('level: 99.9% attn', usageLevel(99_999, 100_000) === 'attn');
check('level: 100% full', usageLevel(100_000, 100_000) === 'full' && usageLevel(5_000_001, 5_000_000) === 'full');
check('level: rows read at 4,000,000 of 5,000,000 attn', usageLevel(4_000_000, FREE_LIMITS.rowsRead) === 'attn');

// ---------- text ----------
check('count: thousands', usageCount(0) === '0' && usageCount(999) === '999' && usageCount(1000) === '1,000' && usageCount(5_000_000) === '5,000,000' && usageCount(82_345) === '82,345');
const bytes = [0, 1_500_000, 812_000_000, 1_250_000_000, FREE_LIMITS.storedBytes].map(usageBytes).join(' | ');
check('bytes: MB and GB', bytes === '0.0 MB | 1.5 MB | 812 MB | 1.25 GB | 5 GB', bytes);
check('bytes: the relay allowance', usageBytes(TURN_FREE_BYTES) === '1,000 GB' && usageBytes(41_300_000_000) === '41.30 GB', usageBytes(TURN_FREE_BYTES));

// ---------- What the inboxes hold ----------

const a = { db: 1_000_000, msgs: 3, msgBytes: 9_000, files: 1, fileBytes: 2_000_000, oldest: 5_000, idle: 1, idleDays: 9 };
const b = { db: 500_000, msgs: 0, msgBytes: 0, files: 0, fileBytes: 0, oldest: 0, idle: 0, idleDays: 0 };
const c = { db: 250_000, msgs: 1, msgBytes: 1_000, files: 2, fileBytes: 3_000_000, oldest: 2_000, idle: 2, idleDays: 21 };
const st = sumStore(4, [a, null, b, c]);
check('store: sums the answers', !!st && st.db === 1_750_000 && st.msgs === 4 && st.msgBytes === 10_000 && st.files === 3 && st.fileBytes === 5_000_000 && st.idle === 3, JSON.stringify(st));
check('store: counts who was asked and who answered', st?.asked === 4 && st?.answered === 3);
check('store: oldest is the earliest, an empty inbox (0) does not count', st?.oldest === 2_000);
check('store: nothing kept anywhere: oldest 0', sumStore(1, [b])?.oldest === 0);
check('store: nobody answered: null', sumStore(2, [null, null]) === null && sumStore(0, []) === null);
check('store: the longest any device is away', st?.idleDays === 21 && sumStore(1, [b])?.idleDays === 0);

// ---------- ...and whose devices it waits for ----------
check('by member: without the owners nothing is listed', st?.members.length === 0 && st?.more === 0);
const stBy = sumStore(4, [a, null, b, c], ['PA', 'PN', 'PB', 'PC']);
check(
  'by member: most bytes waiting first; an inbox with nothing, or without an answer, is left out',
  stBy?.members.map((m) => m.pub).join() === 'PC,PA' && stBy?.more === 0,
  JSON.stringify(stBy?.members),
);
check(
  'by member: counts and sizes of that inbox only',
  JSON.stringify(stBy?.members[1]) === JSON.stringify({ pub: 'PA', msgs: 3, msgBytes: 9_000, files: 1, fileBytes: 2_000_000, idle: 1, idleDays: 9 }),
  JSON.stringify(stBy?.members[1]),
);
check('by member: the totals do not change with it', JSON.stringify({ ...stBy, members: [], more: 0 }) === JSON.stringify(st));
const empty = { db: 1, msgs: 0, msgBytes: 0, files: 0, fileBytes: 0, oldest: 0 };
const awayOnly = { ...empty, idle: 1, idleDays: 30 };
const small = { ...empty, msgs: 2, msgBytes: 500, idle: 0, idleDays: 0 };
const many = { ...empty, msgs: 9, msgBytes: 500, idle: 0, idleDays: 0 };
const tie = storeMembers(['AWAY', 'SMALL', 'MANY', 'AWAY2'], [awayOnly, small, many, { ...awayOnly, idleDays: 8 }]);
check(
  'by member: a device away with nothing waiting is listed too, last; equal sizes: most things first, then away longest',
  tie.members.map((m) => m.pub).join() === 'MANY,SMALL,AWAY,AWAY2',
  JSON.stringify(tie.members),
);
const crowd = storeMembers(
  Array.from({ length: 12 }, (_, i) => `P${i}`),
  Array.from({ length: 12 }, (_, i) => ({ ...empty, msgs: 1, msgBytes: i < 10 ? 100 * (i + 1) : 0, idle: 0, idleDays: 0 })),
);
check(`by member: the ${MAX_USAGE_WAITING} with the most, the rest counted`, MAX_USAGE_WAITING === 5 && crowd.members.map((m) => m.pub).join() === 'P9,P8,P7,P6,P5' && crowd.more === 7, JSON.stringify(crowd));
check('by member: equal in all: by key, so the order never jumps', storeMembers(['B', 'A'], [small, small]).members.map((m) => m.pub).join() === 'A,B');
// An inbox still running older code gives no days; junk numbers count as 0, never NaN or negative.
const old = storeMembers(['OLD', 'JUNK', ''], [{ ...empty, idle: 1 } as never, { ...empty, msgs: -3, files: NaN, idle: '2', idleDays: Infinity } as never, small]);
check('by member: no days given -> 0 days, junk -> not listed, no owner -> not listed', JSON.stringify(old) === JSON.stringify({ members: [{ pub: 'OLD', msgs: 0, msgBytes: 0, files: 0, fileBytes: 0, idle: 1, idleDays: 0 }], more: 0 }), JSON.stringify(old));
check('by member: an old answer does not break the totals', sumStore(1, [{ ...empty, idle: 1 } as never], ['OLD'])?.idleDays === 0);
check('by member: nothing but counts, sizes and the owner', Object.keys(stBy?.members[0] ?? {}).sort().join() === 'fileBytes,files,idle,idleDays,msgBytes,msgs,pub');

// ---------- rows written by who and by hour ----------
check('rowsBy: by object and hour', q.rowsBy.includes('durableObjectsPeriodicGroups(limit: 9581, filter: {date_geq: "2026-12-01"}) { sum { rowsWritten } dimensions { objectId datetimeHour } }'));
const rowsAnswer = (groups: unknown[]) => ({ data: { viewer: { accounts: [{ durableObjectsPeriodicGroups: groups }] } } });
const g = (objectId: string, hour: string, rowsWritten: number) => ({ sum: { rowsWritten }, dimensions: { objectId, datetimeHour: hour } });
const inboxes = new Map([['in1', 'PUB1'], ['in2', 'PUB2'], ['in3', 'PUB3'], ['in4', 'PUB4']]);
const rb = parseRowsBy(
  rowsAnswer([
    g('reg', '2026-12-01T08:00:00Z', 100),
    g('in1', '2026-12-01T08:00:00Z', 50),
    g('in1', '2026-12-01T09:00:00Z', 70),
    g('in2', '2026-12-01T09:00:00Z', 200),
    g('in3', '2026-12-01T01:00:00Z', 5),
    g('in4', '2026-12-01T01:00:00Z', 1),
    g('gone', '2026-12-01T09:00:00Z', 9),
    g('in4', '2026-12-01T10:00:00Z', 0),
  ]),
  'reg',
  inboxes,
);
check('rowsBy: registry, inboxes, other', rb?.registry === 100 && rb?.inboxes === 326 && rb?.other === 9, JSON.stringify(rb));
check('rowsBy: busiest inboxes first, three at most', rb?.busiest.map((b) => `${b.pub}:${b.written}`).join() === 'PUB2:200,PUB1:120,PUB3:5', JSON.stringify(rb?.busiest));
check(
  'rowsBy: per hour in order, empty hours left out',
  rb?.hours.map((h) => `${new Date(h.at).getUTCHours()}:${h.written}`).join() === '1:6,8:150,9:279',
  JSON.stringify(rb?.hours),
);
check('rowsBy: nothing today -> empty, not null', JSON.stringify(parseRowsBy(rowsAnswer([]), 'reg', inboxes)) === JSON.stringify({ registry: 0, inboxes: 0, other: 0, busiest: [], hours: [] }));
check('rowsBy: errors -> null', parseRowsBy({ errors: [{ message: 'unknown field datetimeHour' }] }, 'reg', inboxes) === null);
check('rowsBy: a group without objectId -> null', parseRowsBy(rowsAnswer([{ sum: { rowsWritten: 3 }, dimensions: { datetimeHour: '2026-12-01T01:00:00Z' } }]), 'reg', inboxes) === null);
check('rowsBy: no answer -> null', parseRowsBy(undefined, 'reg', inboxes) === null);

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll usage checks passed');
