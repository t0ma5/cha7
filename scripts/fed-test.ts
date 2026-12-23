// Unit test for federation step 1 (shared/src/fed.ts): server addresses,
// contact links that name a server, the trusted list's rules, the request
// one server signs for another, which server a message came through, and the
// words a member reads when something can't cross. No servers.
// The two-server run is scripts/fed-smoke.ts. Run: node scripts/fed-test.ts

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  FED_OPS, FED_OUT_PER_MINUTE_PER_MEMBER, FED_PAYLOADS, FED_REQUESTS_PER_DAY_PER_INBOX, FED_REQUESTS_PER_MINUTE, FED_SENDS_PER_MINUTE_PER_INBOX, HOST_RE, MAX_FED_PEERS, PAYLOAD_TYPES, PROTOCOL_VERSION, fedCount,
  cleanHost, contactFragment, decodePayload, encodePayload, fedBlocked, fedOrigin, fedReasonText, fedRetryable, fedSigningBytes, fedStateText, fedUsable,
  homeMatches, inviteFragment, isLoopbackHost, parseContactLink, parseEnvelope, parseFragment, randomBytes, serverKeyFrom, signCert, signServer, takeHome, toB64url, utf8,
  verifyCert, verifyServer, versionGap, FED_KEEP_MS, FED_MEMBERS_KEPT, FED_MISS_MS, FedKept, FedMembers, type FedPeer, type FedReason,
  FedSuspects, FED_PROBE_EVERY_MS, fedAnswerBytes, FED_BLOB_BYTES_PER_DAY_PER_INBOX, FED_CHUNKS_PER_MINUTE, FED_CHUNKS_PER_MINUTE_PER_INBOX, FED_OUT_CHUNKS_PER_MINUTE_PER_MEMBER,
} from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const pub = toB64url(ed25519.getPublicKey(randomBytes(32)));
const other = toB64url(ed25519.getPublicKey(randomBytes(32)));

// ---------- addresses ----------
check('host: plain names, with a port only if there is one', ['chat.example.org', 'a.b', 'cha7.my-sub.workers.dev', '127.0.0.1:8802', 'localhost:8801'].every((h) => HOST_RE.test(h)));
check('host: no scheme, path, space, upper case, or junk', ['https://a.b', 'a.b/', 'a b.c', 'A.b', '-a.b', 'a..b', 'a.b:', 'a.b:x', '', 'a.b?x', 'a.b#c', '"a.b'].every((h) => !HOST_RE.test(h)));
check('clean: what an admin types becomes a host', cleanHost(' https://Chat.Example.org/ ') === 'chat.example.org' && cleanHost('chat.example.org') === 'chat.example.org' && cleanHost('http://127.0.0.1:8802/x?y#z') === '127.0.0.1:8802');
check('clean: the default port says nothing', cleanHost('https://chat.example.org:443') === 'chat.example.org' && cleanHost('chat.example.org:8443') === 'chat.example.org:8443');
check('clean: junk is no host', cleanHost('') === '' && cleanHost('not a host') === '' && cleanHost('javascript:alert(1)') === '' && cleanHost(42) === '' && cleanHost(null) === '' && cleanHost('x'.repeat(400)) === '');
check('origin: https for a real name', fedOrigin('chat.example.org') === 'https://chat.example.org' && fedOrigin('chat.example.org:8443') === 'https://chat.example.org:8443');
check('origin: a loopback host only in local development, over http', fedOrigin('127.0.0.1:8802') === null && fedOrigin('localhost:8801') === null && fedOrigin('127.0.0.1:8802', true) === 'http://127.0.0.1:8802' && isLoopbackHost('127.0.0.1:8802') && !isLoopbackHost('127.0.0.2'));
check('origin: a bare IP address, a single word or junk is no server', fedOrigin('10.0.0.1') === null && fedOrigin('192.168.1.5:8080', true) === null && fedOrigin('intranet') === null && fedOrigin('https://a.b') === null && fedOrigin('') === null);

// ---------- contact links ----------
const frag = contactFragment(pub, 'Ann', 'chat.example.org');
check('link: my contact link names my server', frag.startsWith(`c=${pub}.`) && frag.endsWith('&h=chat.example.org'));
check('link: no server given, none in the link', !contactFragment(pub, 'Ann').includes('&h=') && !contactFragment(pub, 'Ann', 'not a host').includes('&h='));
{
  const a = parseFragment(`#${frag}`);
  check('link: read back: the key, the name, the server', a?.kind === 'contact' && a.pub === pub && a.name === 'Ann' && a.h === 'chat.example.org');
  const b = parseFragment(`#${contactFragment(pub, 'Ann')}`);
  check('link: one without a server reads as before', b?.kind === 'contact' && b.pub === pub && b.h === '');
  check('link: junk after the name is refused', parseFragment(`#${contactFragment(pub, 'Ann')}&x=1`) === null && parseFragment(`#${contactFragment(pub, 'Ann')}&h=`) === null && parseFragment(`#${contactFragment(pub, 'Ann')}&h=Bad Host`) === null && parseFragment(`#${frag}&more`) === null);
  const inv = parseFragment(`#${inviteFragment('t'.repeat(22), pub, 'Ann')}`);
  check('link: an invite link carries no server (an invite is for this server)', inv?.kind === 'invite' && inv.inviter.pub === pub && !inviteFragment('t'.repeat(22), pub, 'Ann').includes('&h='));
}
const MINE = 'mine.example.org';
{
  const full = `https://chat.example.org/#${frag}`;
  const p = parseContactLink(full, MINE);
  check('paste: a full link from another server -> that server is their home', p?.pub === pub && p.name === 'Ann' && p.home === 'chat.example.org');
  check('paste: only the part from # on -> the server it names', parseContactLink(`#${frag}`, MINE)?.home === 'chat.example.org' && parseContactLink(frag, MINE)?.home === 'chat.example.org');
  check('paste: a link of my own server -> a contact here', parseContactLink(`https://${MINE}/#${contactFragment(pub, 'Ann', MINE)}`, MINE)?.home === '' && parseContactLink(`#${contactFragment(pub, 'Ann', MINE)}`, MINE)?.home === '');
  check('paste: an old link without a server -> the address it points at', parseContactLink(`https://chat.example.org/#${contactFragment(pub, 'Ann')}`, MINE)?.home === 'chat.example.org' && parseContactLink(`https://${MINE}/#${contactFragment(pub, 'Ann')}`, MINE)?.home === '');
  check('paste: a bare key, or a fragment with no server -> here', parseContactLink(pub, MINE)?.home === '' && parseContactLink(`#${contactFragment(pub, 'Ann')}`, MINE)?.home === '');
  check('paste: a link that names one server and points at another is refused', parseContactLink(`https://evil.example/#${frag}`, MINE) === null);
  check('paste: an invite link, a device link or junk is no contact', parseContactLink(`https://x.example/#${inviteFragment('t'.repeat(22), pub, 'Ann')}`, MINE) === null && parseContactLink('hello', MINE) === null && parseContactLink('', MINE) === null);
  check('paste: the port is part of the server (two local servers are two servers)', parseContactLink(`http://127.0.0.1:8802/#${contactFragment(pub, 'Ann', '127.0.0.1:8802')}`, '127.0.0.1:8801')?.home === '127.0.0.1:8802');
}

// ---------- the sync item between my own devices ----------
{
  const withHome = decodePayload(encodePayload({ t: 'sync', op: 'contact', peer: pub, status: 'accepted', name: 'Ann', alias: '', h: 'chat.example.org' }));
  check('sync: a contact on another server tells my other devices which server', withHome?.t === 'sync' && withHome.op === 'contact' && withHome.h === 'chat.example.org');
  const plain = decodePayload(encodePayload({ t: 'sync', op: 'contact', peer: pub, status: 'accepted', name: 'Ann', alias: '' }));
  check('sync: a contact here carries none', plain?.t === 'sync' && plain.op === 'contact' && plain.h === undefined);
  check('sync: a server that is no host is refused', decodePayload(utf8(JSON.stringify({ t: 'sync', op: 'contact', peer: pub, status: 'accepted', name: 'Ann', alias: '', h: 'Not A Host' }))) === null);
}

// ---------- the trusted list ----------
const peer = (over: Partial<FedPeer> = {}): FedPeer => ({ host: 'chat.example.org', key: other, added: 1, paused: false, state: 'ok', v: PROTOCOL_VERSION, at: 1, ...over });
check('list: at most 10 servers', MAX_FED_PEERS === 10);
check('list: usable when added or connected, also before the other side confirmed or while it is down', fedUsable(peer()) && fedUsable(peer({ state: 'added' })) && fedUsable(peer({ state: 'refused' })) && fedUsable(peer({ state: 'down' })));
check('list: not usable when paused, when its key changed, or when versions differ', !fedUsable(peer({ paused: true })) && !fedUsable(peer({ state: 'key' })) && !fedUsable(peer({ state: 'version', v: PROTOCOL_VERSION - 1 })) && !fedUsable(null) && !fedUsable(undefined));
check('list: why not: untrusted, paused, key', fedBlocked(null) === 'untrusted' && fedBlocked(undefined) === 'untrusted' && fedBlocked(peer({ paused: true })) === 'paused' && fedBlocked(peer({ state: 'key' })) === 'key' && fedBlocked(peer()) === null);
check('list: a pause wins over everything else', fedBlocked(peer({ paused: true, state: 'key' })) === 'paused');
check('list: version: says which side is behind', fedBlocked(peer({ state: 'version', v: PROTOCOL_VERSION - 1 })) === 'behind' && fedBlocked(peer({ state: 'version', v: PROTOCOL_VERSION + 1 })) === 'ahead');
check('list: the operations of the card (announce: "tell them this address", step 4)', FED_OPS.join() === 'list,probe,add,pause,resume,remove,check,announce');

// ---------- limits per friend server ----------
{
  const MIN = 60_000;
  const DAY = 86_400_000;
  const t0 = 29_000_000 * MIN; // the start of a minute
  const counts = new Map<string, { win: number; n: number }>();
  const take = (key: string, limit: number, now: number, win = MIN) => fedCount(counts, key, limit, now, win);
  let ok = 0;
  for (let i = 0; i < FED_REQUESTS_PER_MINUTE + 5; i++) if (take('in:server', FED_REQUESTS_PER_MINUTE, t0 + i)) ok++;
  check('limit: a friend server gets 600 requests a minute, the rest are refused', ok === 600 && FED_REQUESTS_PER_MINUTE === 600);
  check('limit: another server has its own count', take('in:other', FED_REQUESTS_PER_MINUTE, t0 + 500));
  check('limit: still refused at the end of that minute', !take('in:server', FED_REQUESTS_PER_MINUTE, t0 + MIN - 1));
  check('limit: the next minute starts at zero', take('in:server', FED_REQUESTS_PER_MINUTE, t0 + MIN));
  check('limit: a refused request is not counted', counts.get('in:server')?.n === 1);
  ok = 0;
  for (let i = 0; i < 40; i++) if (take('fed:server', FED_SENDS_PER_MINUTE_PER_INBOX, t0)) ok++;
  check('limit: 30 a minute to one inbox', ok === 30);
  ok = 0;
  for (let i = 0; i < 310; i++) if (take('out:member', FED_OUT_PER_MINUTE_PER_MEMBER, t0)) ok++;
  check('limit: 300 a minute passed on for one member', ok === 300 && FED_OUT_PER_MINUTE_PER_MEMBER === 300);
  {
    // Two tiers per inbox and friend server: people the owner knows (accepted, group) and everyone else.
    const L = await import('../shared/src/index.ts');
    check('limit: people the owner knows get far more than strangers (300 a minute, 10,000 a day vs 30 and 500)', L.FED_KNOWN_SENDS_PER_MINUTE_PER_INBOX === 300 && L.FED_KNOWN_REQUESTS_PER_DAY_PER_INBOX === 10_000 && L.FED_SENDS_PER_MINUTE_PER_INBOX === 30 && L.FED_REQUESTS_PER_DAY_PER_INBOX === 500);
    check('limit: one member can\'t use up a friend server\'s whole minute (300 passed on vs 600 taken)', L.FED_OUT_PER_MINUTE_PER_MEMBER < L.FED_REQUESTS_PER_MINUTE);
    check('limit: file chunks 300 a minute per server, 80 per inbox, 200 passed on per member, 300 MB a day per inbox', L.FED_CHUNKS_PER_MINUTE === 300 && L.FED_CHUNKS_PER_MINUTE_PER_INBOX === 80 && L.FED_OUT_CHUNKS_PER_MINUTE_PER_MEMBER === 200 && L.FED_BLOB_BYTES_PER_DAY_PER_INBOX === 300 * 1024 * 1024);
  }
  {
    // The list of strangers an inbox counts: bounded as a whole, per friend server, and in time.
    const L = await import('../shared/src/index.ts');
    check('strangers: 500 in all, 100 through one friend server, forgotten after 90 days', L.MAX_STRANGERS === 500 && L.MAX_STRANGERS_PER_SERVER === 100 && L.STRANGER_KEEP_DAYS === 90 && L.MAX_STRANGERS_PER_SERVER < L.MAX_STRANGERS);
    check('strangers: room below both caps, none at either', L.strangerRoom(0, null) && L.strangerRoom(499, null) && !L.strangerRoom(500, null) && L.strangerRoom(120, 99) && !L.strangerRoom(120, 100) && !L.strangerRoom(500, 0));
    check('strangers: one friend server at its cap leaves room for this server and for the others', L.strangerRoom(100, null) && L.strangerRoom(100, 0));
  }
  const day0 = Math.floor(t0 / DAY) * DAY;
  ok = 0;
  for (let i = 0; i < FED_REQUESTS_PER_DAY_PER_INBOX + 20; i++) if (take('day:server', FED_REQUESTS_PER_DAY_PER_INBOX, day0 + i * 60_000, DAY)) ok++;
  check('limit: 500 a day to one inbox, counted over the whole UTC day', ok === 500);
  check('limit: ...until 00:00 UTC', !take('day:server', FED_REQUESTS_PER_DAY_PER_INBOX, day0 + DAY - 1, DAY) && take('day:server', FED_REQUESTS_PER_DAY_PER_INBOX, day0 + DAY, DAY));
  const small = new Map<string, { win: number; n: number }>();
  for (let i = 0; i < 12; i++) fedCount(small, `k${i}`, 5, t0, MIN, 10);
  check('limit: the counts cannot grow without end', small.size <= 11);
  check('limit: a limit of 0 lets nothing through', !fedCount(new Map(), 'x', 0, t0));
}

// ---------- what the Worker remembers (so a message between servers wakes no registry) ----------
{
  const MIN = 60_000;
  const t0 = 1_800_000_000_000;
  const mk = (host: string, over: Partial<FedPeer> = {}): FedPeer => ({ host, key: `${host}-key`, added: 1, paused: false, state: 'ok', v: PROTOCOL_VERSION, at: 1, ...over });
  let stored: FedPeer[] = [mk('a.example')];
  let loads = 0;
  const kept = new FedKept<FedPeer[]>(async () => {
    loads++;
    return stored;
  });
  check('kept: five minutes, and a miss is looked up again after one', FED_KEEP_MS === 5 * MIN && FED_MISS_MS === MIN);
  check('kept: the first message asks the registry once', (await kept.get(t0)).length === 1 && loads === 1);
  for (let i = 1; i <= 200; i++) await kept.get(t0 + i * 1000);
  check('kept: the next 200 messages in the same minutes ask nobody', loads === 1);
  check('kept: still remembered just before five minutes', (await kept.get(t0 + FED_KEEP_MS - 1)) === stored && loads === 1);
  stored = [mk('a.example'), mk('b.example')];
  check('kept: after five minutes the list is read again, once', (await kept.get(t0 + FED_KEEP_MS)).length === 2 && loads === 2 && (await kept.get(t0 + FED_KEEP_MS + 5)).length === 2 && loads === 2);

  // A server that is not on the list (junk, or added a moment ago on another Worker instance).
  const t1 = t0 + FED_KEEP_MS;
  const find = async (now: number, key: string) => (await kept.get(now)).find((p) => p.key === key) ?? (await kept.get(now, true)).find((p) => p.key === key) ?? null;
  for (let i = 0; i < 500; i++) await find(t1 + 10 + i, `junk-${i}`);
  check('kept: 500 requests from servers that are not on the list ask the registry not once (the whole list is remembered)', loads === 2);
  stored = [...stored, mk('new.example')];
  check('kept: a server added elsewhere is not known in the first minute', (await find(t1 + FED_MISS_MS - 1, 'new.example-key')) === null && loads === 2);
  check('kept: ...and is found after a minute (one read)', (await find(t1 + FED_MISS_MS, 'new.example-key'))?.host === 'new.example' && loads === 3);
  const before = loads;
  for (let i = 0; i < 300; i++) await find(t1 + FED_MISS_MS + 100 + i * 100, `junk-${i}`);
  check('kept: junk makes the Worker ask at most once a minute', loads === before);
  for (let i = 0; i < 10 * 60; i++) await find(t1 + FED_MISS_MS + i * 1000, `junk-${i}`);
  check('kept: ...ten minutes of junk, a request a second: at most ten reads', loads - before <= 10 && loads - before >= 9, String(loads - before));
  const quiet = loads;
  for (let i = 0; i < 100; i++) await find(t1 + 20 * MIN + i, 'a.example-key');
  check('kept: a server that is on the list never causes a second read', loads === quiet + 1);

  // The admin's own change applies at once where it was made.
  const t2 = t1 + 30 * MIN;
  await kept.get(t2);
  const n = loads;
  stored = stored.map((p) => (p.host === 'a.example' ? { ...p, paused: true } : p));
  check('kept: a pause made on another Worker instance is not seen yet...', fedBlocked((await kept.get(t2 + 1000)).find((p) => p.host === 'a.example')) === null && loads === n);
  check('kept: ...but within five minutes', fedBlocked((await kept.get(t2 + FED_KEEP_MS)).find((p) => p.host === 'a.example')) === 'paused');
  stored = stored.filter((p) => p.host !== 'b.example');
  kept.forget();
  check('kept: a change made through this Worker (it forgets) applies to the very next request', !(await kept.get(t2 + FED_KEEP_MS + 1)).some((p) => p.host === 'b.example'));

  // An answer asked for before the admin's change must not come back as the remembered list.
  let release: (v: FedPeer[]) => void = () => {};
  const slow = new FedKept<FedPeer[]>(() => new Promise<FedPeer[]>((r) => (release = r)));
  const first = slow.get(t0);
  slow.forget();
  release([mk('old.example')]);
  await first;
  let again = 0;
  const slow2 = new FedKept<FedPeer[]>(async () => (again++, [mk('x.example')]));
  const mark = slow2.mark();
  slow2.forget();
  slow2.put([mk('old.example')], t0, mark);
  check('kept: an answer the admin\'s change overtook is not kept', (await slow2.get(t0 + 1))[0].host === 'x.example' && again === 1);
  slow2.put([mk('fresh.example')], t0 + 2, slow2.mark());
  check('kept: a fresh list that came with another answer is kept', (await slow2.get(t0 + 3))[0].host === 'fresh.example' && again === 1);

  // While one read runs, others get the copy there is, and no second read starts.
  let running = 0;
  let open: (v: number) => void = () => {};
  const one = new FedKept<number>(() => (running++, new Promise<number>((r) => (open = r))));
  one.put(1, t0);
  const stale = one.get(t0 + FED_KEEP_MS);
  const others = await Promise.all([one.get(t0 + FED_KEEP_MS + 1), one.get(t0 + FED_KEEP_MS + 2)]);
  open(2);
  check('kept: while one read runs, the others use the copy there is', others.join() === '1,1' && (await stale) === 2 && running === 1 && (await one.get(t0 + FED_KEEP_MS + 3)) === 2);
  let fails = 0;
  const broken = new FedKept<number>(async () => {
    if (fails++ === 0) throw new Error('registry down');
    return 7;
  });
  const err = await broken.get(t0).then(() => '', (e: Error) => e.message);
  check('kept: a read that fails keeps nothing; the next request tries again', err === 'registry down' && (await broken.get(t0 + 1)) === 7);
  check('kept: a clock that jumped back is not trusted', (await kept.get(0)) !== undefined && loads > n);

  // "Is this one of my members?"
  const m = new FedMembers();
  check('members: not known at first', m.get('ann', t0) === undefined);
  m.set('ann', true, t0);
  m.set('rem', false, t0);
  check('members: yes and no are both remembered', m.get('ann', t0 + 1) === true && m.get('rem', t0 + FED_KEEP_MS - 1) === false);
  check('members: for five minutes, then asked again', m.get('ann', t0 + FED_KEEP_MS) === undefined && m.size === 1);
  m.set('ann', true, t0);
  m.forget();
  check('members: a removal made through this Worker forgets them all at once', m.get('ann', t0 + 1) === undefined && m.size === 0);
  for (let i = 0; i < FED_MEMBERS_KEPT + 500; i++) m.set(`k${i}`, true, t0);
  check('members: the memory cannot grow without end', m.size <= FED_MEMBERS_KEPT);
}

// ---------- versions ----------
check('version: the same', versionGap(5, 5) === 'same as yours');
check('version: they are behind, by how many', versionGap(5, 4) === 'protocol 4, yours is 5: they are 1 behind' && versionGap(7, 4).endsWith('they are 3 behind'));
check('version: you are behind', versionGap(5, 6) === 'protocol 6, yours is 5: you are 1 behind');
check('version: not said -> unknown, never an error', versionGap(5, 0) === 'unknown version' && versionGap(5, NaN) === 'unknown version' && versionGap(5, 5.5) === 'unknown version');
check('card: the connection line', fedStateText(peer()) === 'connected' && fedStateText(peer({ paused: true })) === 'paused' && fedStateText(peer({ state: 'added' })) === 'added, not confirmed' && fedStateText(peer({ state: 'key' })).includes('key changed') && fedStateText(peer({ state: 'refused' })).includes('not added you') && fedStateText(peer({ state: 'version', v: 4 }), 5).includes('they are 1 behind'));

// ---------- what a member reads ----------
const reasons: FedReason[] = ['untrusted', 'paused', 'key', 'behind', 'ahead', 'refused', 'down', 'busy', 'unsupported'];
check('words: every reason names the server', reasons.every((r) => fedReasonText(r, 'chat.example.org').includes('chat.example.org')));
check('words: an untrusted server is said clearly', fedReasonText('untrusted', 'x.example').includes("isn't trusted by your admin"));
check('words: a version gap says which admin has to update', fedReasonText('behind', 'x.example').includes('Its admin has to update') && fedReasonText('ahead', 'x.example').includes('Your admin has to update'));
check('words: an unknown reason still gives a sentence', fedReasonText('whatever', 'x.example').includes('x.example'));
check('words: what waits in the outbox, and what does not', ['paused', 'behind', 'ahead', 'down', 'busy'].every(fedRetryable) && ['untrusted', 'key', 'refused', 'unsupported', 'whatever'].every((r) => !fedRetryable(r)));

// ---------- what crosses (step 2: a whole 1:1 chat) ----------
check('payloads: text and what belongs to a text chat cross', ['text', 'edit', 'delete', 'react', 'receipt', 'timer'].every((t) => FED_PAYLOADS.includes(t)));
check('payloads: files, profile photos, calls and P2P chats cross (step 2)', ['media', 'avatar', 'p2p'].every((t) => FED_PAYLOADS.includes(t)));
check('payloads: groups and group calls cross (step 3)', ['gcall', 'gstate', 'gleave', 'gjoin'].every((t) => FED_PAYLOADS.includes(t)));
check('payloads: my own devices\' items never cross', ['sync', 'keys'].every((t) => !FED_PAYLOADS.includes(t)));
check('payloads: every type that crosses is a real payload type', FED_PAYLOADS.every((t) => PAYLOAD_TYPES.includes(t)));
check('words: "unsupported" names the server and no longer lists what is missing', fedReasonText('unsupported', 'x.example').includes('x.example') && !/files|calls|group/.test(fedReasonText('unsupported', 'x.example')));

// ---------- file chunks: counted by amount ----------
{
  const MIN = 60_000;
  const DAY = 86_400_000;
  const t0 = Date.UTC(2026, 11, 16, 10);
  const bytes = new Map<string, { win: number; n: number }>();
  const MB = 1024 * 1024;
  check('bytes: a chunk counts its size', fedCount(bytes, 'srv', 3 * MB, t0, DAY, 50, 1.5 * MB) && bytes.get('srv')!.n === 1.5 * MB);
  check('bytes: a second one up to the limit exactly is taken', fedCount(bytes, 'srv', 3 * MB, t0 + 1, DAY, 50, 1.5 * MB) && bytes.get('srv')!.n === 3 * MB);
  check('bytes: one that would go over is refused and not counted', !fedCount(bytes, 'srv', 3 * MB, t0 + 2, DAY, 50, 1) && bytes.get('srv')!.n === 3 * MB);
  check('bytes: a new UTC day starts at zero', fedCount(bytes, 'srv', 3 * MB, t0 + DAY, DAY, 50, 1.5 * MB) && bytes.get('srv')!.n === 1.5 * MB);
  const one = new Map<string, { win: number; n: number }>();
  check('bytes: a single chunk bigger than the whole limit is refused', !fedCount(one, 'srv', MB, t0, DAY, 50, 2 * MB) && !one.get('srv')?.n);
  check('count: without an amount it still counts one per request', fedCount(one, 'r', 2, t0, MIN) && fedCount(one, 'r', 2, t0, MIN) && !fedCount(one, 'r', 2, t0, MIN));
  check('limits: per-inbox chunks are below the per-server ones, the day\'s bytes hold two full files at least', FED_CHUNKS_PER_MINUTE_PER_INBOX < FED_CHUNKS_PER_MINUTE && FED_BLOB_BYTES_PER_DAY_PER_INBOX >= 50 * MB && FED_OUT_CHUNKS_PER_MINUTE_PER_MEMBER > 0);
}

// ---------- a friend server whose answer could not be checked ----------
{
  const s = new FedSuspects();
  const t0 = 1_000_000;
  check('suspects: a server nobody doubts is clear', s.state('a.example', t0) === 'clear' && s.size === 0);
  s.probed('a.example', t0);
  check('suspects: just asked who it is: nothing goes there for a minute', s.state('a.example', t0) === 'wait' && s.state('a.example', t0 + FED_PROBE_EVERY_MS - 1) === 'wait');
  check('suspects: after the minute it may be asked again', s.state('a.example', t0 + FED_PROBE_EVERY_MS) === 'probe');
  check('suspects: a clock that went back does not lock it for good', s.state('a.example', t0 - 5) === 'probe');
  check('suspects: other servers are not affected', s.state('b.example', t0) === 'clear');
  s.clear('a.example');
  check('suspects: proved itself: clear again', s.state('a.example', t0 + 1) === 'clear' && s.size === 0);
  const many = new FedSuspects(10);
  for (let i = 0; i < 50; i++) many.probed(`s${i}.example`, t0);
  many.probed('one-more.example', t0);
  check('suspects: memory stays bounded (emptied past 50)', many.size === 1 && many.state('one-more.example', t0) === 'wait');
  check('suspects: the window can be set', new FedSuspects(10).state('x', 0) === 'clear' && (() => { const q = new FedSuspects(10); q.probed('x', 0); return q.state('x', 9) === 'wait' && q.state('x', 10) === 'probe'; })());
}

// ---------- the request between servers ----------
const mineKey = await serverKeyFrom(randomBytes(32));
const theirKey = await serverKeyFrom(randomBytes(32));
const cert = await signCert(mineKey, pub, Date.now());
const base = { key: mineKey.pub, to: 'chat.example.org', method: 'POST', path: `/inbox/${other}/send`, ts: Date.now(), body: toB64url(randomBytes(32)), from: pub, cert };
const sig = await signServer(mineKey, fedSigningBytes(base));
check('request: signed with the sending server\'s key', await verifyServer(mineKey.pub, sig, fedSigningBytes(base)));
check('request: not by another server', !(await verifyServer(theirKey.pub, sig, fedSigningBytes(base))));
for (const [what, changed] of [
  ['another receiving server (a request is worth nothing elsewhere)', { ...base, to: 'evil.example' }],
  ['another path (another inbox)', { ...base, path: `/inbox/${pub}/send` }],
  ['another method', { ...base, method: 'GET' }],
  ['another time', { ...base, ts: base.ts + 1 }],
  ['another body', { ...base, body: toB64url(randomBytes(32)) }],
  ['another member', { ...base, from: other }],
  ['another certificate', { ...base, cert: await signCert(mineKey, pub, Date.now() + 1000) }],
  ['another key named', { ...base, key: theirKey.pub }],
] as const)
  check(`request: the signature does not hold for ${what}`, !(await verifyServer(mineKey.pub, sig, fedSigningBytes(changed))));
check('request: fields cannot run into each other', toB64url(fedSigningBytes({ ...base, from: 'ab', cert: 'c' })) !== toB64url(fedSigningBytes({ ...base, from: 'a', cert: 'bc' })));
// The member's certificate is its own server's signature: the receiving server checks it with the pinned key.
check('request: a remote member\'s certificate verifies with their server\'s key', await verifyCert(mineKey.pub, pub, cert, Date.now()));
check('request: ...and not with mine, nor for another member', !(await verifyCert(theirKey.pub, pub, cert, Date.now())) && !(await verifyCert(mineKey.pub, other, cert, Date.now())));
check('request: a server whose key changed signs with a key nobody pinned', mineKey.pub !== (await serverKeyFrom(randomBytes(32))).pub);
check('request: the query is part of the signed path (a chunk\'s ?n= cannot be changed on the way)', !(await verifyServer(mineKey.pub, await signServer(mineKey, fedSigningBytes({ ...base, path: `/inbox/${other}/blob/x/0?n=2` })), fedSigningBytes({ ...base, path: `/inbox/${other}/blob/x/0?n=3` }))));

// ---------- the answering server signs its answer ----------
{
  const answer = await signServer(theirKey, fedAnswerBytes(theirKey.pub, sig, 202));
  check('answer: signed by the answering server over this request and status', await verifyServer(theirKey.pub, answer, fedAnswerBytes(theirKey.pub, sig, 202)));
  check('answer: worthless for another request', !(await verifyServer(theirKey.pub, answer, fedAnswerBytes(theirKey.pub, await signServer(mineKey, fedSigningBytes({ ...base, ts: base.ts + 1 })), 202))));
  check('answer: worthless with another status', !(await verifyServer(theirKey.pub, answer, fedAnswerBytes(theirKey.pub, sig, 200))));
  check('answer: a server holding another key cannot make one for the pinned key', !(await verifyServer(theirKey.pub, await signServer(mineKey, fedAnswerBytes(theirKey.pub, sig, 202)), fedAnswerBytes(theirKey.pub, sig, 202))));
  check('answer: not the same bytes as a request (another context)', toB64url(fedAnswerBytes(theirKey.pub, sig, 202)) !== toB64url(fedSigningBytes(base)));
}

// ---------- which server a message came through ----------
const env = { v: PROTOCOL_VERSION, id: 'i'.repeat(22), from: pub, to: other, ts: 1, k: 1, ek: 'e', kc: 'c', re: 1, rk: 'r', ct: 'x', sig: 's' };
{
  const t = takeHome({ ...env, h: 'chat.example.org' });
  check('home: taken off the envelope my server hands out', t.home === 'chat.example.org' && !('h' in (t.env as object)) && Object.keys(t.env as object).length === 12);
  const local = takeHome(env);
  check('home: a message from my own server has none', local.home === '' && local.env === env);
  const bad = takeHome({ ...env, h: 'Not A Host' });
  check('home: one that is no host stays on the envelope, which then fails the strict check', bad.home === '' && 'h' in (bad.env as object) && parseEnvelope(bad.env) === null);
  check('home: a sender cannot put one on an envelope (the server takes no such field)', parseEnvelope({ ...env, h: 'chat.example.org' }) === null);
  check('home: junk in, junk out', takeHome(null).home === '' && takeHome('x').home === '' && takeHome(7).home === '');
}
check('pin: someone I do not know yet may write from anywhere', homeMatches(undefined, '') && homeMatches(undefined, 'chat.example.org'));
check('pin: a contact on my server is taken only from my server', homeMatches('', '') && !homeMatches('', 'chat.example.org'));
check('pin: a contact on another server only through that server', homeMatches('chat.example.org', 'chat.example.org') && !homeMatches('chat.example.org', 'evil.example') && !homeMatches('chat.example.org', ''));

// ---------- step 4: a server moves, a server is removed ----------
{
  const { fedMove, fedResolve, fedRemove, fedAdd, fedLive, parseMove, moveBody, FED_WAS_KEPT, FED_GONE_KEPT } = await import('../shared/src/index.ts');
  const K1 = toB64url(randomBytes(32));
  const K2 = toB64url(randomBytes(32));
  const row = (host: string, key: string, extra: Partial<FedPeer> = {}): FedPeer => ({ host, key, added: 1, paused: false, state: 'ok', v: PROTOCOL_VERSION, at: 1, ...extra });
  const list = [row('one.example', K1), row('two.example', K2)];

  const moved = fedMove(list, K1, 'new.example');
  check('move: the row takes the new address, the old one goes to "was"', !!moved && moved[0].host === 'new.example' && JSON.stringify(moved[0].was) === '["one.example"]' && moved[1].host === 'two.example');
  check('move: nothing to do when it is there already, or no such key', fedMove(list, K1, 'one.example') === null && fedMove(list, toB64url(randomBytes(32)), 'x.example') === null);
  check('move: never onto the address of another server on the list', fedMove(list, K1, 'two.example') === null);
  check('move: a non-address is refused', fedMove(list, K1, 'Not A Host') === null);
  let chain: FedPeer[] = list;
  for (const h of ['a.example', 'b.example', 'c.example', 'd.example', 'e.example']) chain = fedMove(chain, K1, h) ?? chain;
  check(`move: at most ${FED_WAS_KEPT} earlier addresses are kept, newest first`, chain[0].host === 'e.example' && chain[0].was?.length === FED_WAS_KEPT && chain[0].was?.[0] === 'd.example');
  const back = fedMove(moved!, K1, 'one.example');
  check('move: moving back takes the address out of "was" (no address twice)', !!back && back[0].host === 'one.example' && !back[0].was?.includes('one.example') && back[0].was?.includes('new.example') === true);

  check('resolve: by key first (the app knows it), even under an old address', fedResolve(moved!, 'one.example', K1)?.host === 'new.example');
  check('resolve: by the address now', fedResolve(moved!, 'new.example')?.key === K1);
  check('resolve: by an address it had (a contact kept under the old one)', fedResolve(moved!, 'one.example')?.key === K1);
  check('resolve: nothing for an unknown address', fedResolve(moved!, 'nobody.example') === null);

  const removed = fedRemove(list, 'two.example', 5);
  check('remove: the row stays, marked gone (so members get the right reason)', removed.length === 2 && removed[1].gone === true && fedLive(removed).length === 1);
  check('remove: a removed server is not usable, and blocked as "removed"', !fedUsable(removed[1]) && fedBlocked(removed[1]) === 'removed');
  check('resolve: a live server wins over a removed one; a removed one is still found', fedResolve(removed, 'two.example')?.gone === true && fedResolve(removed, 'one.example')?.gone !== true);
  let many: FedPeer[] = [];
  for (let i = 0; i < FED_GONE_KEPT + 4; i++) many = fedRemove([...many, row(`g${i}.example`, toB64url(randomBytes(32)))], `g${i}.example`, 100 + i);
  check(`remove: at most ${FED_GONE_KEPT} removed servers are remembered, the newest`, many.length === FED_GONE_KEPT && many.every((p) => p.gone) && many.some((p) => p.host === `g${FED_GONE_KEPT + 3}.example`) && !many.some((p) => p.host === 'g0.example'));
  const readded = fedAdd(removed, row('two.example', K2));
  check('add: adding a removed server again forgets its "gone" row', readded.filter((p) => p.host === 'two.example').length === 1 && !readded.some((p) => p.gone));
  const taken = fedAdd(moved!, row('one.example', toB64url(randomBytes(32))));
  check('add: a new server at an address another one had takes it out of that one\'s "was"', !taken[0].was?.includes('one.example'));
  check('move: onto an address a removed server had: that row is forgotten', (fedMove([row('one.example', K1), { ...row('old.example', K2), gone: true }], K1, 'old.example') ?? []).length === 1);

  check('move body: {"at": host}, nothing else', parseMove(moveBody('new.example')) === 'new.example' && parseMove('{"at":"new.example","x":1}') === '' && parseMove('{"at":"Not A Host"}') === '' && parseMove('junk') === '' && parseMove('null') === '');
}

// ---------- step 4: earlier addresses on a received message ----------
{
  const env = { v: PROTOCOL_VERSION, id: 'i'.repeat(22), from: pub, to: other, ts: 1, k: 1, ek: 'e', kc: 'c', re: 1, rk: 'r', ct: 'x', sig: 's' };
  const t = takeHome({ ...env, h: 'new.example', hw: ['one.example'] });
  check('mark: the addresses a moved server had come along', t.home === 'new.example' && JSON.stringify(t.was) === '["one.example"]' && !('hw' in (t.env as object)));
  check('mark: an "hw" that is no list of addresses makes the envelope unreadable', takeHome({ ...env, h: 'new.example', hw: ['Not A Host'] }).home === '' && takeHome({ ...env, h: 'new.example', hw: 'one.example' }).home === '');
  check('mark: no more than the kept number of old addresses', takeHome({ ...env, h: 'new.example', hw: ['a.example', 'b.example', 'c.example', 'd.example'] }).home === '');
  check('pin: a contact kept under an old address of that server is still theirs', homeMatches('one.example', 'new.example', ['one.example']));
  check('pin: ...but not one of another server, nor one on my own server', !homeMatches('evil.example', 'new.example', ['one.example']) && !homeMatches('', 'new.example', ['one.example']));
}

// ---------- step 4: a shared contact card carries the person's server ----------
{
  const { parseCard } = await import('../shared/src/index.ts');
  const sk = toB64url(randomBytes(32));
  check('card: a key and a name (someone on the sender\'s server)', parseCard(pub, 'Bea')?.h === undefined);
  check('card: with the server they live on, and its key', parseCard(pub, 'Bea', 'chat.example.org', sk)?.h === 'chat.example.org' && parseCard(pub, 'Bea', 'chat.example.org', sk)?.hk === sk);
  check('card: a server key without the server is refused', parseCard(pub, 'Bea', undefined, sk) === null);
  check('card: junk for a server is refused', parseCard(pub, 'Bea', 'Not A Host') === null && parseCard(pub, 'Bea', 'chat.example.org', 'short') === null);
}

// ---------- step 3: a group's members on several servers ----------
{
  const { parseGroupState, groupSigningBytes, groupHome } = await import('../shared/src/index.ts');
  const m = [pub, other, toB64url(randomBytes(32))];
  const sA = toB64url(randomBytes(32));
  const sB = toB64url(randomBytes(32));
  const base = { id: toB64url(randomBytes(16)), name: 'Hike', members: m, owner: pub, ver: 1, sig: 's'.repeat(86) };
  check('group: a one-server group has no servers and reads as before', parseGroupState(base)?.homes === undefined);
  const g = parseGroupState({ ...base, homes: [sA, sA, sB] });
  check('group: one server key per member, on more than one server', JSON.stringify(g?.homes) === JSON.stringify([sA, sA, sB]) && groupHome(g, m[2]) === sB && groupHome(g, m[0]) === sA);
  check('group: servers of the wrong length are refused', parseGroupState({ ...base, homes: [sA, sB] }) === null);
  check('group: all members on one server, yet listed: refused (a one-server group has none)', parseGroupState({ ...base, homes: [sA, sA, sA] }) === null);
  check('group: junk for a server key is refused', parseGroupState({ ...base, homes: [sA, 'x', sB] }) === null);
  const plain = toB64url(groupSigningBytes(base));
  check('group: signed as before when it has no servers', plain === toB64url(groupSigningBytes({ ...base })));
  check('group: the servers are part of what the owner signs', plain !== toB64url(groupSigningBytes({ ...base, homes: [sA, sA, sB] })) && toB64url(groupSigningBytes({ ...base, homes: [sA, sA, sB] })) !== toB64url(groupSigningBytes({ ...base, homes: [sA, sB, sB] })));
  check('group: groupHome of someone not in it, or of a one-server group, is ""', groupHome(g, toB64url(randomBytes(32))) === '' && groupHome(parseGroupState(base), m[0]) === '');
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
