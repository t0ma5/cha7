// Unit test for shared/src/prefilter.ts: junk is refused before any Durable
// Object, well-formed requests pass. Run: node scripts/prefilter-test.ts

import { CLOCK_HEADER, MEMBER_HEADER, H_FROM, H_SIG, H_TS, H_NONCE, H_READERS, MAX_PK_DATA_BYTES, WAIT_AUTH_S, WAIT_HEADER, prefilterApi, prefilterInbox, refuse, retryAfter, type InboxRoute } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const O = 'https://cha7.pages.dev';
const pub = 'iqfe_1cXrlbplbPKGt7Ib1mhE8ocdp9cNhCztgIm6TA';
const sig = 'S'.repeat(86);
const id22 = 'a'.repeat(22);
const now = Date.now();
const ws: InboxRoute = { inbox: pub, action: 'ws' };
const send: InboxRoute = { inbox: pub, action: 'send' };
const blob: InboxRoute = { inbox: pub, action: 'blob', blobId: id22, idx: 0 };
const req = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => new Request(O + path, init);
const wsReq = (q: string, origin = O) =>
  req(`/inbox/${pub}/ws?${q}`, { headers: { Upgrade: 'websocket', Origin: origin } });
const goodQ = `ts=${now}&s=${sig}&d=${id22}`;

check('ws: well-formed passes', prefilterInbox(ws, wsReq(goodQ), now) === null);
check('ws: no upgrade -> 426', prefilterInbox(ws, req(`/inbox/${pub}/ws?${goodQ}`), now) === 426);
check('ws: foreign origin -> 403', prefilterInbox(ws, wsReq(goodQ, 'https://evil.example'), now) === 403);
check('ws: local dev origin passes', prefilterInbox(ws, wsReq(goodQ, 'http://localhost:5173'), now) === null);
check('ws: stale ts -> 401', prefilterInbox(ws, wsReq(`ts=${now - 10 * 60_000}&s=${sig}&d=${id22}`), now) === 401);
check('ws: missing signature -> 401', prefilterInbox(ws, wsReq(`ts=${now}&d=${id22}`), now) === 401);
check('ws: no nonce in the URL any more (an old app that still sends one passes here, the inbox refuses its signature)', prefilterInbox(ws, wsReq(`${goodQ}&n=${id22}`), now) === null);
check('ws: missing device -> 400', prefilterInbox(ws, wsReq(`ts=${now}&s=${sig}`), now) === 400);

const cert = { [MEMBER_HEADER]: 'c'.repeat(43), 'Content-Type': 'application/json' };
check('send: well-formed passes', prefilterInbox(send, req(`/inbox/${pub}/send`, { method: 'POST', headers: cert, body: '{}' }), now) === null);
check('send: GET -> 405', prefilterInbox(send, req(`/inbox/${pub}/send`), now) === 405);
check('send: no certificate -> 403', prefilterInbox(send, req(`/inbox/${pub}/send`, { method: 'POST', body: '{}' }), now) === 403);
check(
  'send: declared body too big -> 413',
  prefilterInbox(send, req(`/inbox/${pub}/send`, { method: 'POST', headers: { ...cert, 'Content-Length': String(10 * 1024 * 1024) } }), now) === 413,
);

const putH = { [H_FROM]: pub, [H_SIG]: sig, [H_TS]: String(now), [MEMBER_HEADER]: 'c'.repeat(43) };
check('blob PUT: well-formed passes', prefilterInbox(blob, req(`/inbox/${pub}/blob/${id22}/0?n=1`, { method: 'PUT', headers: putH, body: 'x' }), now) === null);
check('blob PUT: no signature -> 400', prefilterInbox(blob, req(`/inbox/${pub}/blob/${id22}/0?n=1`, { method: 'PUT', headers: { ...putH, [H_SIG]: '' }, body: 'x' }), now) === 400);
check('blob GET: no nonce -> 401', prefilterInbox(blob, req(`/inbox/${pub}/blob/${id22}/0`, { headers: { [H_TS]: String(now), [H_SIG]: sig } }), now) === 401);
check('blob GET: well-formed passes', prefilterInbox(blob, req(`/inbox/${pub}/blob/${id22}/0`, { headers: { [H_TS]: String(now), [H_SIG]: sig, [H_NONCE]: id22 } }), now) === null);
// Group media: a shared upload names its readers; a reader's download says who they are.
const reader = 'Zqfe_1cXrlbplbPKGt7Ib1mhE8ocdp9cNhCztgIm6TA';
const blobPut = (h: Record<string, string>) => prefilterInbox(blob, req(`/inbox/${pub}/blob/${id22}/0?n=1`, { method: 'PUT', headers: { ...putH, ...h }, body: 'x' }), now);
check('blob PUT with readers passes', blobPut({ [H_READERS]: `${reader},${pub}` }) === null);
check('blob PUT with an empty readers header -> 400', blobPut({ [H_READERS]: '' }) === 400);
check('blob PUT with junk in the readers header -> 400', blobPut({ [H_READERS]: 'a b;c' }) === 400);
check('blob PUT with an over-long readers header -> 400', blobPut({ [H_READERS]: 'a'.repeat(1000) }) === 400);
const getH = { [H_TS]: String(now), [H_SIG]: sig, [H_NONCE]: id22 };
const blobGet = (h: Record<string, string>) => prefilterInbox(blob, req(`/inbox/${pub}/blob/${id22}/0`, { headers: { ...getH, ...h } }), now);
check('blob GET by a reader with a certificate passes', blobGet({ [H_FROM]: reader, [MEMBER_HEADER]: 'c'.repeat(43) }) === null);
check('blob GET by a reader without a certificate -> 403', blobGet({ [H_FROM]: reader }) === 403);
check('blob GET with a malformed reader key -> 400', blobGet({ [H_FROM]: 'me', [MEMBER_HEADER]: 'c'.repeat(43) }) === 400);
check('blob DELETE -> 405', prefilterInbox(blob, req(`/inbox/${pub}/blob/${id22}/0`, { method: 'DELETE' }), now) === 405);

const key: InboxRoute = { inbox: pub, action: 'key' };
const keyH = { [H_FROM]: pub, [H_SIG]: sig, [H_TS]: String(now), [MEMBER_HEADER]: 'c'.repeat(43) };
check('key lookup: well-formed passes', prefilterInbox(key, req(`/inbox/${pub}/key`, { headers: keyH }), now) === null);
check('key lookup: POST -> 405', prefilterInbox(key, req(`/inbox/${pub}/key`, { method: 'POST', headers: keyH }), now) === 405);
check('key lookup: no signature -> 400', prefilterInbox(key, req(`/inbox/${pub}/key`, { headers: { ...keyH, [H_SIG]: '' } }), now) === 400);
check('key lookup: stale ts -> 401', prefilterInbox(key, req(`/inbox/${pub}/key`, { headers: { ...keyH, [H_TS]: String(now - 10 * 60_000) } }), now) === 401);
check('key lookup: no certificate -> 403', prefilterInbox(key, req(`/inbox/${pub}/key`, { headers: { ...keyH, [MEMBER_HEADER]: '' } }), now) === 403);

check('api: join POST passes', prefilterApi('join', req('/api/join', { method: 'POST', body: '{}' }), now) === null);
check('api: join GET -> 405', prefilterApi('join', req('/api/join'), now) === 405);
check('api: linkget well-formed passes', prefilterApi('linkget', req(`/api/linkget?id=${id22}&part=0`), now) === null);
check('api: linkget bad id -> 400', prefilterApi('linkget', req('/api/linkget?id=x&part=0'), now) === 400);
check('api: linkdone without id -> 400', prefilterApi('linkdone', req('/api/linkdone', { method: 'POST' }), now) === 400);

// Passkey backup: an open GET by id, a signed binary upload, three signed JSON actions.
check('api: pkget well-formed passes', prefilterApi('pkget', req(`/api/pkget?id=${id22}`), now) === null);
check('api: pkget POST -> 405', prefilterApi('pkget', req(`/api/pkget?id=${id22}`, { method: 'POST' }), now) === 405);
check('api: pkget without id -> 400', prefilterApi('pkget', req('/api/pkget'), now) === 400);
check('api: pkget junk id -> 400', prefilterApi('pkget', req('/api/pkget?id=../x'), now) === 400 && prefilterApi('pkget', req(`/api/pkget?id=${id22}a`), now) === 400);
const dataH = { [H_FROM]: pub, [H_SIG]: sig, [H_TS]: String(now) };
const pkData = (h: Record<string, string>, method = 'POST') => prefilterApi('pkdata', req('/api/pkdata', { method, headers: { ...dataH, ...h }, ...(method === 'POST' ? { body: 'x' } : {}) }), now);
check('api: pkdata well-formed passes', pkData({}) === null && prefilterApi('pkdata', req('/api/pkdata?first=1', { method: 'POST', headers: dataH, body: 'x' }), now) === null);
check('api: pkdata GET -> 405', pkData({}, 'GET') === 405);
check('api: pkdata no signature -> 400', pkData({ [H_SIG]: '' }) === 400);
check('api: pkdata malformed key -> 400', pkData({ [H_FROM]: 'me' }) === 400);
check('api: pkdata no timestamp -> 400', pkData({ [H_TS]: 'soon' }) === 400);
check('api: pkdata stale ts -> 401', pkData({ [H_TS]: String(now - 10 * 60_000) }) === 401);
check('api: pkdata declared body over 256 KB -> 413', pkData({ 'Content-Length': String(MAX_PK_DATA_BYTES + 1) }) === 413);
check('api: pkdata declared body of 256 KB passes', pkData({ 'Content-Length': String(MAX_PK_DATA_BYTES) }) === null);
for (const a of ['pkput', 'pkdel', 'pklist'] as const) {
  check(`api: ${a} POST passes`, prefilterApi(a, req(`/api/${a}`, { method: 'POST', body: '{}' }), now) === null);
  check(`api: ${a} GET -> 405`, prefilterApi(a, req(`/api/${a}`), now) === 405);
  check(`api: ${a} declared body over 4 KB -> 413`, prefilterApi(a, req(`/api/${a}`, { method: 'POST', headers: { 'Content-Length': '5000' } }), now) === 413);
}

// What a refusal says (shared/src/wait.ts): wait 15 minutes, except the 401, which tells the time instead
// (a device with a wrong clock signs again at once: it must not be told to wait).
for (const status of [400, 403, 405, 413, 426]) {
  const r = refuse(status, now);
  check(`refuse ${status}: wait 15 minutes, no server time`, r.status === status && r.headers.get(WAIT_HEADER) === String(WAIT_AUTH_S) && retryAfter(r.headers) === 900 && r.headers.get(CLOCK_HEADER) === null);
}
{
  const r = refuse(401, now);
  check('refuse 401: the server time, and no wait', r.status === 401 && r.headers.get(CLOCK_HEADER) === String(now) && r.headers.get(WAIT_HEADER) === null && retryAfter(r.headers) === null);
  check('refuse: never sniffed, no body', [400, 401, 403].every((s) => refuse(s, now).headers.get('X-Content-Type-Options') === 'nosniff' && refuse(s, now).body === null));
}

if (failures) {
  console.log(`${failures} prefilter check(s) failed.`);
  process.exit(1);
}
console.log('All prefilter checks passed.');
