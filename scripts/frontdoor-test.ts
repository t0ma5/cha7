// Unit test for shared/src/frontdoor.ts: the one check-then-forward step that
// both Pages Functions and the Worker's fetch handler run. Unknown paths and
// junk never reach a Durable Object; a good request reaches the right one,
// unchanged. Run: node scripts/frontdoor-test.ts

import { CLOCK_HEADER, MEMBER_HEADER, REGISTRY_NAME, WAIT_HEADER, frontDoor, splitPath, type DoorNamespace } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

// ---------- the path split (as Pages' params.path) ----------
const same = (a: string[] | null, b: string[] | null) => JSON.stringify(a) === JSON.stringify(b);
check('split: /api/join', same(splitPath('/api/join', '/api/'), ['join']));
check('split: /inbox/<pub>/blob/<id>/3', same(splitPath('/inbox/k/blob/i/3', '/inbox/'), ['k', 'blob', 'i', '3']));
check('split: pieces are decoded', same(splitPath('/api/%6Aoin', '/api/'), ['join']));
check('split: not under the prefix -> null', splitPath('/apix/join', '/api/') === null && splitPath('/api', '/api/') === null && splitPath('/', '/api/') === null);
check('split: a piece that cannot be decoded -> null', splitPath('/api/%E0%A4%A', '/api/') === null);
check('split: empty pieces stay (no route takes them)', same(splitPath('/api/', '/api/'), ['']) && same(splitPath('/api/join/', '/api/'), ['join', '']));

// ---------- the door ----------
type Hit = { ns: string; name: string; req: Request };
const hits: Hit[] = [];
const ns = (label: string): DoorNamespace<string> => ({
  idFromName: (name) => name,
  get: (id) => ({
    fetch: async (req) => {
      hits.push({ ns: label, name: id, req });
      return new Response(`${label}:${id}`, { status: 299 });
    },
  }),
});
const env = { REGISTRY: ns('registry'), INBOX: ns('inbox') };

const O = 'https://chat.example.org';
const pub = 'iqfe_1cXrlbplbPKGt7Ib1mhE8ocdp9cNhCztgIm6TA';
const sig = 'S'.repeat(86);
const id22 = 'a'.repeat(22);
const now = Date.now();
const go = async (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
  hits.length = 0;
  const req = new Request(O + path, init);
  const res = await frontDoor(req, env, now);
  return { res, req, hit: hits[0] as Hit | undefined, n: hits.length };
};
const json = { 'Content-Type': 'application/json' };
/** A membership certificate by shape and date (the front door looks at no more): the end, a dot, a signature. */
const GOOD_CERT = `${now + 86_400_000}.${'s'.repeat(86)}`;

// Not ours: 404, nothing woken.
for (const p of ['/', '/wp-login.php', '/.env', '/api', '/inbox', '/apix/join', '/assets/x.js', '/api/', '/api/nope', '/api/join/', '/api/join/x', '/inbox/', '/inbox/not-a-key/ws', `/inbox/${pub}`, `/inbox/${pub}/`, `/inbox/${pub}/nope`, `/inbox/${pub}/ws/x`, `/inbox//ws`, '/api/%E0%A4%A']) {
  const r = await go(p);
  check(`not a path of ours: ${p} -> 404, no Durable Object`, r.res.status === 404 && r.n === 0, `${r.res.status} / ${r.n}`);
}
{
  const r = await go('/wp-login.php', { method: 'POST', body: 'x' });
  check('a POST to a junk path -> 404, no Durable Object', r.res.status === 404 && r.n === 0);
}

// /api: to the one registry, the same request object.
{
  const r = await go('/api/join', { method: 'POST', headers: json, body: '{}' });
  check('api: a good request reaches the registry', r.res.status === 299 && r.n === 1 && r.hit?.ns === 'registry' && r.hit.name === REGISTRY_NAME);
  check('api: the request is passed on unchanged', r.hit?.req === r.req);
  const enc = await go('/api/%6Aoin', { method: 'POST', headers: json, body: '{}' });
  check('api: an encoded action is the same action', enc.res.status === 299 && enc.hit?.ns === 'registry');
  const get = await go('/api/join');
  check('api: wrong method -> 405 before the registry', get.res.status === 405 && get.n === 0);
  check('api: a refusal says to wait', get.res.headers.get(WAIT_HEADER) !== null);
  const big = await go('/api/join', { method: 'POST', headers: { ...json, 'Content-Length': String(1024 * 1024) }, body: '{}' });
  check('api: declared body too big -> 413 before the registry', big.res.status === 413 && big.n === 0);
  const link = await go(`/api/linkget?id=${id22}&part=0`);
  check('api: linkget is a GET, and passes', link.res.status === 299 && link.hit?.ns === 'registry');
}

// /inbox: to that member's inbox.
{
  const cert = { [MEMBER_HEADER]: GOOD_CERT, ...json };
  const r = await go(`/inbox/${pub}/send`, { method: 'POST', headers: cert, body: '{}' });
  check('inbox: a good send reaches that inbox', r.res.status === 299 && r.n === 1 && r.hit?.ns === 'inbox' && r.hit.name === pub);
  check('inbox: the request is passed on unchanged', r.hit?.req === r.req);
  const noCert = await go(`/inbox/${pub}/send`, { method: 'POST', headers: json, body: '{}' });
  check('inbox: a send without a certificate -> 403 before the inbox', noCert.res.status === 403 && noCert.n === 0);
  // A certificate that ended, or one in the format from before: answered here, no inbox wakes.
  const ended = await go(`/inbox/${pub}/send`, { method: 'POST', headers: { ...json, [MEMBER_HEADER]: `${now - 1000}.${'s'.repeat(86)}` }, body: '{}' });
  check('inbox: a send with an ended certificate -> 401 before the inbox, with the time and no wait', ended.res.status === 401 && ended.n === 0 && ended.res.headers.get(CLOCK_HEADER) === String(now) && ended.res.headers.get(WAIT_HEADER) === null);
  const old = await go(`/inbox/${pub}/send`, { method: 'POST', headers: { ...json, [MEMBER_HEADER]: 'c'.repeat(43) }, body: '{}' });
  check('inbox: a send with the certificate format from before -> 503 before the inbox (try later)', old.res.status === 503 && old.n === 0 && old.res.headers.get(WAIT_HEADER) !== null);
  // The owner asks their own inbox for a new certificate.
  const renew = await go(`/inbox/${pub}/cert`, { headers: { 'Cha7-Ts': String(now), 'Cha7-Sig': sig } });
  check('inbox: a request for a new certificate reaches that inbox', renew.res.status === 299 && renew.hit?.ns === 'inbox' && renew.hit.name === pub);
  const renewBad = await go(`/inbox/${pub}/cert`, { method: 'POST', headers: { 'Cha7-Ts': String(now), 'Cha7-Sig': sig } });
  check('inbox: ...with a wrong method -> 405 before the inbox', renewBad.res.status === 405 && renewBad.n === 0);

  const q = `ts=${now}&s=${sig}&d=${id22}`;
  const ws = await go(`/inbox/${pub}/ws?${q}`, { headers: { Upgrade: 'websocket', Origin: O } });
  check('inbox: a WebSocket connect from the own address passes', ws.res.status === 299 && ws.hit?.name === pub);
  const foreign = await go(`/inbox/${pub}/ws?${q}`, { headers: { Upgrade: 'websocket', Origin: 'https://evil.example' } });
  check('inbox: a WebSocket connect from another site -> 403 before the inbox', foreign.res.status === 403 && foreign.n === 0);
  const noOrigin = await go(`/inbox/${pub}/ws?${q}`, { headers: { Upgrade: 'websocket' } });
  check('inbox: a WebSocket connect with no Origin -> 403 before the inbox', noOrigin.res.status === 403 && noOrigin.n === 0);
  const stale = await go(`/inbox/${pub}/ws?ts=${now - 10 * 60_000}&s=${sig}&d=${id22}`, { headers: { Upgrade: 'websocket', Origin: O } });
  check('inbox: a stale connect -> 401 before the inbox', stale.res.status === 401 && stale.n === 0);

  const blob = await go(`/inbox/${pub}/blob/${id22}/0`, { method: 'DELETE' });
  check('inbox: a file path with a wrong method -> 405 before the inbox', blob.res.status === 405 && blob.n === 0);
}

// Each inbox is its own object: the name is the key in the path, nothing else.
{
  const other = 'b'.repeat(43);
  const cert = { [MEMBER_HEADER]: GOOD_CERT, ...json };
  const a = await go(`/inbox/${pub}/send`, { method: 'POST', headers: cert, body: '{}' });
  const b = await go(`/inbox/${other}/send`, { method: 'POST', headers: cert, body: '{}' });
  check('inbox: the object is named by the key in the path', a.hit?.name === pub && b.hit?.name === other);
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
