// Unit test for group chats: the signed group state (shared/src/groups.ts),
// the group fields of payloads and mentions (shared/src/payload.ts), the
// reader list and "everyone has it" rule of a shared upload (shared/src/blob.ts),
// the outbox keys and per-member state of a group message (web/src/lib/outbox.ts,
// groups.ts), and what received group payloads write (web/src/lib/batch.ts):
// among them that leaving is final, and that being added (back) needs my yes.
// Run: node scripts/groups-test.ts
//
// (group-test.ts is something else: it tests how bubbles are grouped into runs.)

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MAX_BLOB_READERS, MAX_GROUP_MEMBERS, MAX_MENTIONS, CONFIG_RANGES, DEFAULT_CONFIG, parseConfig, parseClientFrame,
  blobPutSigningBytes, blobSharePutSigningBytes, chunkMaskAdd, chunkMaskAll, parseReaders, readersDone,
  decodePayload, encodePayload, groupSigningBytes, judgeGroupState, parseGroupState, validMentions, toB64url, fromB64url, randomBytes,
  type GroupState, type Payload, type UnsignedGroupState,
} from '../shared/src/index.ts';
import { batchNeeds, emptyState, planBatch, rowKey, type BatchCtx, type BatchNeeds, type BatchPlan, type BatchState, type BatchWrites, type Effect } from '../web/src/lib/batch.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';
import type { Incoming } from '../web/src/lib/inbox.ts';
import { countQueued, groupKey, groupKeyPrefix, messageKey, parseOutboxKey, receiptKey, replacesQueued } from '../web/src/lib/outbox.ts';
import {
  acceptInvite, activeMembers, countedMem, groupStatus, groupTally, insertMention, isGroupId, listedMembers, memberColour, memberReceipt, mentionMatches, mentionParts, mentionQuery,
  memberCopy, mentionsIn, otherMembers, sysId, sysLines, sysText, unreached, waitingFor, MEMBER_COLOURS,
} from '../web/src/lib/groups.ts';
import { cleanGroups, cleanMessages, unsentFailed } from '../web/src/lib/backup.ts';
import { GROUP_RECEIPT_DELAY_MS, RECEIPT_DELAY_MS, readOn, receiptDelay, receiptDue, receiptOut, receiptPerson, receiptsDue, restoredDue } from '../web/src/lib/receipts.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

// ---------- people with real keys ----------
const person = () => {
  const seed = ed25519.utils.randomSecretKey();
  const pub = toB64url(ed25519.getPublicKey(seed));
  return { pub, sign: (s: UnsignedGroupState): GroupState => ({ ...s, sig: toB64url(ed25519.sign(groupSigningBytes(s), seed)) }) };
};
const sigOk = (signer: string, s: GroupState) => {
  try {
    return ed25519.verify(fromB64url(s.sig)!, groupSigningBytes(s), fromB64url(signer)!);
  } catch {
    return false;
  }
};
const A = person(); // the owner
const B = person(); // me, in most checks
const C = person();
const D = person();
const X = person(); // not in the group
const GID = toB64url(randomBytes(16));
const v1 = A.sign({ id: GID, name: 'Trip', members: [A.pub, B.pub, C.pub], owner: A.pub, ver: 1 });
const held = (s: GroupState, out = false) => ({ owner: s.owner, ver: s.ver, members: s.members, out });

// ---------- signed state: shape ----------
check('a signed state parses', parseGroupState(v1)?.sig === v1.sig);
check('a group id is 22 characters, a key is not one', isGroupId(GID) && !isGroupId(A.pub));
check('no members is refused', parseGroupState({ ...v1, members: [] }) === null);
check(`more than ${MAX_GROUP_MEMBERS} members is refused`, parseGroupState({ ...v1, members: Array.from({ length: MAX_GROUP_MEMBERS + 1 }, () => person().pub).concat() }) === null);
check('the same member twice is refused', parseGroupState({ ...v1, members: [A.pub, B.pub, B.pub] }) === null);
check('an owner who is no member is refused', parseGroupState({ ...v1, owner: X.pub }) === null);
check('an empty name is refused', parseGroupState({ ...v1, name: '' }) === null);
check('a name that is not clean is refused', parseGroupState({ ...v1, name: ' Trip​ ' }) === null);
check('version 0 is refused', parseGroupState({ ...v1, ver: 0 }) === null);
check('a bad member key is refused', parseGroupState({ ...v1, members: [A.pub, 'short'] }) === null);
check('a bad group id is refused', parseGroupState({ ...v1, id: A.pub }) === null);
check('a missing signature is refused', parseGroupState({ ...v1, sig: undefined }) === null);
check('the signature covers every field', sigOk(A.pub, v1) && !sigOk(A.pub, { ...v1, name: 'Trap' }) && !sigOk(A.pub, { ...v1, ver: 2 }) && !sigOk(A.pub, { ...v1, members: [A.pub, B.pub, C.pub, X.pub] }) && !sigOk(A.pub, { ...v1, owner: B.pub }));
check('the max group size setting: default 3, from 3 to 10', DEFAULT_CONFIG.maxGroupSize === 3 && CONFIG_RANGES.maxGroupSize.join() === '3,10' && parseConfig({ maxGroupSize: 99 }).maxGroupSize === 10 && parseConfig({ maxGroupSize: 1 }).maxGroupSize === 3);
check('a shared file can have every other member as reader', MAX_BLOB_READERS === MAX_GROUP_MEMBERS - 1);

// ---------- signed state: accept / reject ----------
const judge = (o: Partial<Parameters<typeof judgeGroupState>[0]> & { next: GroupState }) => judgeGroupState({ me: B.pub, from: A.pub, sigOk, ...o });
check('first state: from its owner, signed by them, I am a member', judge({ next: v1 }).ok === true);
{
  const r = judge({ next: v1, from: C.pub });
  check('first state from someone who is not the owner is refused', !r.ok && r.why === 'sender');
}
{
  const forged = { ...A.sign({ ...v1 }), sig: C.sign({ ...v1 }).sig }; // names A as owner, signed by C
  const r = judge({ next: forged });
  check('first state with a wrong signer is refused', !r.ok && r.why === 'signer');
}
{
  const r = judgeGroupState({ me: X.pub, from: A.pub, sigOk, next: v1 });
  check('first state of a group I am not in is refused', !r.ok && r.why === 'notmember');
}
{
  // C makes a group that names C as owner and sends it: fine as a group. But C can't take over A's.
  const steal = C.sign({ ...v1, owner: C.pub, ver: 2 });
  const r = judge({ have: held(v1), next: steal, from: C.pub });
  check('a member cannot take a group over with their own signature', !r.ok);
}
const v2 = A.sign({ ...v1, name: 'Trip 2', ver: 2 });
check('a higher version signed by the owner is taken', judge({ have: held(v1), next: v2 }).ok === true);
{
  const r = judge({ have: held(v2), next: v1 });
  check('a lower version is refused', !r.ok && r.why === 'old');
  const same = judge({ have: held(v2), next: v2 });
  check('the same version again is refused', !same.ok && same.why === 'old');
}
{
  const byC = C.sign({ ...v1, name: 'Mine now', ver: 5 });
  const r = judge({ have: held(v1), next: byC, from: C.pub });
  check('a higher version signed by a member who is not the owner is refused', !r.ok);
  const relayed = judge({ have: held(v1), next: v2, from: C.pub });
  check('the owner\'s state passed on by another member is refused', !relayed.ok && relayed.why === 'sender');
  const tampered = judge({ have: held(v1), next: { ...v2, members: [A.pub, B.pub] } });
  check('a state changed after signing is refused', !tampered.ok && tampered.why === 'signer');
}
{
  const kicked = A.sign({ ...v1, members: [A.pub, C.pub], ver: 2 });
  const r = judge({ have: held(v1), next: kicked });
  check('a state without me is taken and says I am out', r.ok && r.out === true);
  const unknown = judge({ next: kicked });
  check('...but not for a group I never held', !unknown.ok && unknown.why === 'notmember');
}
// Handing the group over: signed by the old owner, naming the new one.
const v3 = A.sign({ ...v2, owner: C.pub, ver: 3 });
check('a handover signed by the old owner is taken', judge({ have: held(v2), next: v3 }).ok === true);
const v4 = C.sign({ ...v3, name: 'By C', ver: 4 });
check('the new owner\'s next state is taken', judge({ have: held(v3), next: v4, from: C.pub }).ok === true);
{
  const r = judge({ have: held(v3), next: A.sign({ ...v3, name: 'Still A?', ver: 4 }) });
  check('the old owner can no longer change the group', !r.ok);
}
{
  const missed = judge({ have: held(v2), next: v4, from: C.pub });
  check('a new owner\'s state without the handover is refused by a member who missed it', !missed.ok);
  check('...and taken when the handover comes along', judge({ have: held(v2), next: v4, via: v3, from: C.pub }).ok === true);
  const fakeVia = C.sign({ ...v2, owner: C.pub, ver: 3 });
  check('...but not with a handover the old owner did not sign', !judge({ have: held(v2), next: v4, via: fakeVia, from: C.pub }).ok);
}
{
  // I was removed; the owner adds me again later.
  const out = A.sign({ ...v1, members: [A.pub, C.pub], ver: 2 });
  const back = A.sign({ ...v1, ver: 3 });
  const r = judge({ have: held(out, true), next: back });
  check('added again by the owner: taken, and I am in', r.ok && r.out === false);
  // The group changed hands while I was out: its new owner (a member when I left) adds me.
  const byC = C.sign({ ...v1, owner: C.pub, ver: 9 });
  check('added again by a new owner who was a member when I left', judge({ have: held(out, true), next: byC, from: C.pub }).ok === true);
  const byX = X.sign({ id: GID, name: 'Trip', members: [X.pub, B.pub], owner: X.pub, ver: 9 });
  check('a stranger cannot bring me back into a group under their name', !judge({ have: held(out, true), next: byX, from: X.pub }).ok);
}

// ---------- payloads: group fields and mentions ----------
const round = (p: unknown) => decodePayload(new TextEncoder().encode(JSON.stringify(p)));
const tx = (more: object) => round({ t: 'text', text: 'hi', name: 'N', ...more });
check('a text with a group id round-trips', (tx({ g: GID }) as { g?: string } | null)?.g === GID);
check('a text without a group id has none', tx({}) !== null && !('g' in (tx({}) as object)));
check('a malformed group id is refused', tx({ g: 'nope' }) === null && tx({ g: A.pub }) === null && tx({ g: 5 }) === null);
check('mentions in a group message round-trip', JSON.stringify((tx({ g: GID, mentions: [B.pub, C.pub] }) as { mentions?: string[] }).mentions) === JSON.stringify([B.pub, C.pub]));
check('mentions outside a group are refused', tx({ mentions: [B.pub] }) === null);
check('a mention that is no key is refused', tx({ g: GID, mentions: ['@bob'] }) === null);
check('the same person mentioned twice is refused', tx({ g: GID, mentions: [B.pub, B.pub] }) === null);
check('an empty mention list is refused', tx({ g: GID, mentions: [] }) === null);
check(`more than ${MAX_MENTIONS} mentions are refused`, tx({ g: GID, mentions: Array.from({ length: MAX_MENTIONS + 1 }, () => person().pub) }) === null);
check('only members count as mentioned', validMentions([B.pub, X.pub, C.pub], v1.members).join() === [B.pub, C.pub].join() && validMentions(undefined, v1.members).length === 0);
const blob = { id: 'b'.repeat(22), key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 100 };
const media = (more: object, b: object = blob) => round({ t: 'media', kind: 'image', name: 'N', blob: b, mime: 'image/jpeg', ...more });
check('group media says whose inbox holds the file', (media({ g: GID }, { ...blob, at: A.pub }) as { blob: { at?: string } }).blob.at === A.pub);
check('1:1 media has no such field', !('at' in (media({}) as { blob: object }).blob));
check('a malformed blob owner is refused', media({ g: GID }, { ...blob, at: 'me' }) === null);
for (const t of ['edit', 'delete', 'react', 'receipt'] as const) {
  const base = t === 'edit' ? { t, id: 'i'.repeat(22), text: 'x' } : t === 'delete' ? { t, id: 'i'.repeat(22) } : t === 'react' ? { t, id: 'i'.repeat(22), e: '👍' } : { t, kind: 'read', ids: ['i'.repeat(22)] };
  check(`${t}: group id round-trips, a malformed one is refused`, (round({ ...base, g: GID }) as { g?: string } | null)?.g === GID && round({ ...base, g: 'x' }) === null && round(base) !== null);
}
check('a group state payload round-trips', (round({ t: 'gstate', state: v1, names: { [A.pub]: ' Ann ' } }) as { names?: Record<string, string> } | null)?.names?.[A.pub] === 'Ann');
check('a group state payload with a malformed state is refused', round({ t: 'gstate', state: { ...v1, members: [] } }) === null && round({ t: 'gstate', state: v1, via: { ...v3, sig: 'x' } }) === null);
check('names for more people than a group can have are refused', round({ t: 'gstate', state: v1, names: Object.fromEntries(Array.from({ length: MAX_GROUP_MEMBERS + 1 }, () => [person().pub, 'n'])) }) === null);
check('leaving a group round-trips', (round({ t: 'gleave', g: GID }) as { g?: string } | null)?.g === GID && round({ t: 'gleave', g: A.pub }) === null);
check('sync: a group id is a chat like a key', round({ t: 'sync', op: 'read', peer: GID }) !== null && round({ t: 'sync', op: 'read', peer: 'x' }) === null);
check('sync: a sent group message keeps its mentions', ((round({ t: 'sync', op: 'msg', peer: GID, msg: { id: 'i'.repeat(22), ts: 1, kind: 'text', text: 'x', mentions: [C.pub] } }) as { msg?: { mentions?: string[] } } | null)?.msg?.mentions ?? []).join() === C.pub);
check('sync: mentions in a 1:1 copy are refused', round({ t: 'sync', op: 'msg', peer: A.pub, msg: { id: 'i'.repeat(22), ts: 1, kind: 'text', text: 'x', mentions: [C.pub] } }) === null);
check('sync: a group is no contact', round({ t: 'sync', op: 'contact', peer: GID, status: 'accepted', name: '', alias: '' }) === null);
check('a full group state with names and a handover fits one envelope', encodePayload({
  t: 'gstate',
  state: { ...v1, members: Array.from({ length: MAX_GROUP_MEMBERS }, () => person().pub) },
  via: { ...v1, members: Array.from({ length: MAX_GROUP_MEMBERS }, () => person().pub) },
  names: Object.fromEntries(Array.from({ length: MAX_GROUP_MEMBERS }, () => [person().pub, 'ñ'.repeat(32)])),
} as Payload).length < 8000);

// ---------- inbox frames: members of my groups ----------
{
  const f = parseClientFrame(JSON.stringify({ t: 'contacts', accepted: [A.pub], blocked: [], group: [C.pub] }));
  check('the contact list can name group members', f?.t === 'contacts' && f.group?.join() === C.pub);
  const old = parseClientFrame(JSON.stringify({ t: 'contacts', accepted: [A.pub], blocked: [] }));
  check('...and need not', old?.t === 'contacts' && old.group === undefined);
  check('a malformed group member list is refused', parseClientFrame(JSON.stringify({ t: 'contacts', accepted: [], blocked: [], group: ['x'] })) === null);
  const one = parseClientFrame(JSON.stringify({ t: 'contact', pub: C.pub, state: 'group' }));
  check('one person can be set to "group"', one?.t === 'contact' && one.state === 'group');
}

// ---------- shared upload: readers and when everyone has the file ----------
check('no readers header: a plain upload', parseReaders(null, A.pub) === undefined);
check('readers parse', parseReaders(`${B.pub},${C.pub}`, A.pub)?.join() === [B.pub, C.pub].join());
check('an empty readers header is malformed', parseReaders('', A.pub) === null);
check('the owner is no reader of their own file', parseReaders(`${B.pub},${A.pub}`, A.pub) === null);
check('the same reader twice is malformed', parseReaders(`${B.pub},${B.pub}`, A.pub) === null);
check('a reader that is no key is malformed', parseReaders(`${B.pub},x`, A.pub) === null);
check(`more than ${MAX_BLOB_READERS} readers is malformed`, parseReaders(Array.from({ length: MAX_BLOB_READERS + 1 }, () => person().pub).join(','), A.pub) === null);
check(`${MAX_BLOB_READERS} readers are fine`, parseReaders(Array.from({ length: MAX_BLOB_READERS }, () => person().pub).join(','), A.pub)?.length === MAX_BLOB_READERS);
{
  const b = (x: Uint8Array) => Buffer.from(x).toString('hex');
  const plain = b(blobPutSigningBytes(A.pub, blob.id, 0, 1, 5, 'h'));
  const shared = b(blobSharePutSigningBytes(A.pub, blob.id, 0, 1, 5, 'h', [B.pub]));
  check('a shared upload is signed differently from a plain one', plain !== shared);
  check('the readers are inside the signature', shared !== b(blobSharePutSigningBytes(A.pub, blob.id, 0, 1, 5, 'h', [B.pub, C.pub])) && shared !== b(blobSharePutSigningBytes(A.pub, blob.id, 0, 1, 5, 'h', [C.pub])));
}
check('chunk masks: all of 3 chunks', chunkMaskAll(3) === 0b111 && chunkMaskAll(7) === 127);
check('a chunk given twice counts once', chunkMaskAdd(chunkMaskAdd(0, 1), 1) === 0b10);
check('not done while a reader misses a chunk', !readersDone([0b111, 0b101], 3));
check('not done while a reader has nothing', !readersDone([0b111, 0], 3));
check('done once every reader has every chunk', readersDone([0b111, 0b111], 3));
check('a one-chunk file: one fetch each', readersDone([1, 1, 1], 1) && !readersDone([1, 0, 1], 1));

// ---------- outbox: one job per member ----------
{
  const id = 'm'.repeat(22);
  const k = parseOutboxKey(groupKey(GID, id, B.pub));
  check('a member\'s copy round-trips: sent to that member\'s inbox', k?.type === 'gmessage' && k.peer === B.pub && k.gid === GID && k.id === id);
  check('each member has their own job', groupKey(GID, id, B.pub) !== groupKey(GID, id, C.pub));
  check('all jobs of one message share a prefix', [B.pub, C.pub].every((p) => groupKey(GID, id, p).startsWith(groupKeyPrefix(GID, id))) && !groupKey(GID, 'n'.repeat(22), B.pub).startsWith(groupKeyPrefix(GID, id)));
  check('a group job without a member is rejected', parseOutboxKey(`g ${GID} ${id}`) === null);
  check('a group message counts once as queued, however many members wait', countQueued([groupKey(GID, id, B.pub), groupKey(GID, id, C.pub), messageKey(A.pub, 'x'), receiptKey(B.pub, 'read', ['y'], GID)]) === 2);
  const r = parseOutboxKey(receiptKey(B.pub, 'read', ['a', 'b'], GID));
  check('a group receipt goes to the sender and names the group', r?.type === 'receipt' && r.peer === B.pub && r.g === GID && r.ids.join() === 'a,b');
  const plain = parseOutboxKey(receiptKey(B.pub, 'read', ['a']));
  check('a 1:1 receipt names no group', plain?.type === 'receipt' && plain.g === undefined);
  check('a reaction replaces one for the same message in the same group only', replacesQueued({ t: 'react', id, e: '👍', g: GID }, { t: 'react', id, e: '❤️', g: GID }) && !replacesQueued({ t: 'react', id, e: '👍', g: GID }, { t: 'react', id, e: '❤️' }));
}
{
  const s = (st: 'sending' | 'sent' | 'failed', d?: number, r?: number) => ({ st, ...(d ? { d } : {}), ...(r ? { r } : {}) });
  check('sending while no copy has left', groupStatus({ b: s('sending'), c: s('sending') }) === 'sending');
  check('sent once every copy left', groupStatus({ b: s('sent'), c: s('sent') }) === 'sent');
  check('delivered only when every member has it', groupStatus({ b: s('sent', 5), c: s('sent') }) === 'sent' && groupStatus({ b: s('sent', 5), c: s('sent', 6) }) === 'delivered');
  check('read only when every member read it', groupStatus({ b: s('sent', 5, 7), c: s('sent', 6) }) === 'delivered' && groupStatus({ b: s('sent', 5, 7), c: s('sent', 6, 8) }) === 'read');
  check('failed only if no copy went out', groupStatus({ b: s('failed'), c: s('failed') }) === 'failed' && groupStatus({ b: s('failed'), c: s('sent') }) === 'sent');
  check('a member it could not reach does not hold the ticks back, and is named', groupStatus({ b: s('failed'), c: s('sent', 5, 6) }) === 'read' && unreached({ b: s('failed'), c: s('sent') }).join() === 'b');
  check('nobody else in the group: sent', groupStatus({}) === 'sent');
  check('the tally counts delivered and read', groupTally({ b: s('sent', 5, 7), c: s('sent', 6), d: s('sent') }, true) === 'Delivered 2/3 · Read 1/3');
  check('read receipts off: the tally shows delivered only', groupTally({ b: s('sent', 5, 7), c: s('sent') }, false) === 'Delivered 1/2');
  const mem = { b: s('sent'), c: s('failed') };
  const d1 = memberReceipt(mem, 'b', 'delivered', 10)!;
  check('a delivered receipt notes the time for that member', d1.b.d === 10 && d1.c === mem.c);
  check('a second delivered receipt changes nothing', memberReceipt(d1, 'b', 'delivered', 99) === d1);
  const r1 = memberReceipt(d1, 'b', 'read', 20)!;
  check('a read receipt keeps the delivered time', r1.b.d === 10 && r1.b.r === 20);
  check('delivered after read changes nothing', memberReceipt(r1, 'b', 'delivered', 30) === r1);
  check('a read receipt alone counts as delivered too', memberReceipt(mem, 'b', 'read', 20)!.b.d === 20);
  check('a receipt from someone it did not go to is ignored', memberReceipt(mem, 'x', 'read', 20) === mem);
  check('a receipt proves a copy arrived, even one thought failed', memberReceipt(mem, 'c', 'delivered', 5)!.c.st === 'sent');
}

// ---------- members, names, lines ----------
check('members who said they left are not written to', activeMembers({ members: ['a', 'b', 'c'], gone: ['b'] }).join() === 'a,c');
check('a member keeps one colour', memberColour(A.pub) === memberColour(A.pub) && memberColour(A.pub) >= 0 && memberColour(A.pub) < MEMBER_COLOURS);
{
  const name = (p: string) => ({ [A.pub]: 'Ann', [B.pub]: 'Bo', [C.pub]: 'Cy', [D.pub]: 'Di' })[p] ?? '?';
  const lines = (old: Parameters<typeof sysLines>[0], next: GroupState, me = B.pub) => sysLines(old, next, me).map((l) => sysText(l, name, me));
  const before = { name: v1.name, members: v1.members, owner: v1.owner };
  check('a new group: who created it', lines(undefined, v1).join('|') === 'Ann created the group');
  check('joining an older group: who added me', lines(undefined, v2).join('|') === 'Ann added you');
  check('a rename', lines(before, v2).join('|') === 'Ann named the group “Trip 2”');
  check('a member added: they are asked first, so the line says invited', lines(before, A.sign({ ...v1, members: [...v1.members, D.pub], ver: 2 })).join('|') === 'Ann invited Di');
  check('coming into a group I was out of is my own yes', lines({ ...before, out: true }, v2).join('|') === 'You joined');
  check('someone joined', sysText({ t: 'join', who: C.pub }, name, B.pub) === 'Cy joined' && sysText({ t: 'invite', who: B.pub, by: A.pub }, name, B.pub) === 'Ann invited you');
  check('members who have not said yes are on the list, not in the group', listedMembers({ members: ['a', 'b', 'c'], gone: ['b'] }).join() === 'a,c' && activeMembers({ members: ['a', 'b', 'c'], pending: ['c'] }).join() === 'a,b' && otherMembers({ members: ['a', 'b', 'c'], pending: ['c'] }, 'a').join() === 'b');
  check('a member removed', lines(before, A.sign({ ...v1, members: [A.pub, B.pub], ver: 2 })).join('|') === 'Ann removed Cy');
  check('me removed', lines(before, A.sign({ ...v1, members: [A.pub, C.pub], ver: 2 })).join('|') === 'You were removed');
  check('someone who left is not "removed" again', lines({ ...before, gone: [C.pub] }, A.sign({ ...v1, members: [A.pub, B.pub], ver: 2 })).length === 0);
  check('a new owner', lines(before, A.sign({ ...v1, owner: C.pub, ver: 2 })).join('|') === 'Cy is now the owner');
  check('me as new owner', lines(before, A.sign({ ...v1, owner: B.pub, ver: 2 })).join('|') === 'You are now the owner');
  check('leaving', sysText({ t: 'leave', who: C.pub }, name, B.pub) === 'Cy left' && sysText({ t: 'leave', who: B.pub }, name, B.pub) === 'You left');
  check('a line\'s row id is a message id, the same every time', /^[A-Za-z0-9_-]{22}$/.test(sysId(3, '0')) && sysId(3, '0') === sysId(3, '0') && sysId(3, '0') !== sysId(3, '1') && sysId(3, '0') !== sysId(4, '0'));
}

// ---------- @mentions ----------
check('"@" at the start opens the list', mentionQuery('@', 1)?.q === '' && mentionQuery('@an', 3)?.q === 'an');
check('"@" after a space opens the list', mentionQuery('hi @a', 5)?.start === 3);
check('an "@" inside a word (an e-mail address) does not', mentionQuery('me@site', 7) === null);
check('a line break ends it', mentionQuery('@ann\nmore', 9) === null);
check('only up to the cursor counts', mentionQuery('@ann and more', 4)?.q === 'ann');
{
  const r = insertMention('hi @an there', 3, 6, 'Ann Lee');
  check('picking a member writes "@Name " and puts the cursor behind it', r.text === 'hi @Ann Lee  there' && r.caret === 12);
  const ms = [{ pub: 'a', name: 'Ann' }, { pub: 'j', name: 'Joanna' }, { pub: 'b', name: 'Bo' }];
  check('matches: names starting with it first, then containing it', mentionMatches(ms, 'an').map((m) => m.pub).join() === 'a,j' && mentionMatches(ms, '').length === 3);
  const people = [{ pub: 'a', names: ['Ann', 'Annie'] }, { pub: 'l', names: ['Ann Lee'] }, { pub: 'b', names: ['Bo'] }];
  check('a text names the members whose "@Name" is in it (the longest name wins)', mentionsIn('hey @Bo, and @Ann Lee!', people).join() === 'l,b' && mentionsIn('(@Annie) "@Ann"', people).join() === 'a');
  check('"@Bobby" does not mention Bo', mentionsIn('hey @Bobby', people).length === 0);
  check('an e-mail address mentions nobody', mentionsIn('write to x@Bo', people).length === 0);
  check('no "@": nobody', mentionsIn('hey Bo', people).length === 0);
  const parts = mentionParts('hi @Ann Lee and @Ann.', ['Ann', 'Ann Lee']);
  check('highlight: the longest name wins', parts.filter((p) => p.mention).map((p) => p.text).join('|') === '@Ann Lee|@Ann' && parts.map((p) => p.text).join('') === 'hi @Ann Lee and @Ann.');
  check('highlight: nothing to mark leaves the text whole', mentionParts('plain @nobody', ['Ann']).length === 1);
}

// ---------- received group payloads (batch.ts) ----------
const NOW = 1_800_000_000_000;
class Db {
  contacts = new Map<string, Contact>();
  messages = new Map<string, Message>();
  seen = new Set<string>();
  ctx: BatchCtx;
  constructor(me: string) {
    this.ctx = { me, now: NOW, active: null, hidden: false, autoOk: () => true, fileId: (peer, id) => `file ${peer} ${id}`, invitesKey: 'inv', groupSigOk: sigOk };
  }
  of(peer: string): Message[] {
    return [...this.messages.values()].filter((m) => m.peer === peer).sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  }
  load(needs: BatchNeeds, all = false): BatchState {
    const s = emptyState();
    for (const c of this.contacts.values()) s.contacts.set(c.pub, structuredClone(c));
    const hold = (m: Message | undefined) => m && s.messages.set(rowKey(m.peer, m.id), structuredClone(m));
    for (const [peer, id] of needs.seen) if (this.seen.has(rowKey(peer, id))) s.seen.add(rowKey(peer, id));
    for (const [peer, id] of needs.rows) hold(this.messages.get(rowKey(peer, id)));
    for (const peer of needs.last) hold(this.of(peer).at(-1));
    for (const peer of needs.unread) for (const m of this.of(peer)) if (!m.out && m.status === 'received') hold(m);
    for (const peer of needs.files) s.files.set(peer, this.of(peer).filter((m) => m.media).map((m) => m.media!.id));
    if (all) for (const m of this.messages.values()) hold(m);
    return s;
  }
  write(w: BatchWrites): void {
    for (const peer of w.cleared) for (const m of this.of(peer)) this.messages.delete(rowKey(m.peer, m.id));
    for (const m of w.rows) this.messages.set(rowKey(m.peer, m.id), structuredClone(m));
    for (const s of w.seen) this.seen.add(rowKey(s.peer, s.id));
    for (const pub of w.gone) this.contacts.delete(pub);
    for (const c of w.contacts) this.contacts.set(c.pub, structuredClone(c));
  }
  run(items: Incoming[]): BatchPlan {
    const needs = batchNeeds(items, this.ctx);
    const plan = planBatch(this.load(needs), items, this.ctx);
    // The same must come out with every row at hand: the needs cover every lookup.
    const full = planBatch(this.load(needs, true), items, this.ctx);
    const canon = (p: BatchPlan) => JSON.stringify([p.writes.rows.map((r) => JSON.stringify(r)).sort(), p.writes.contacts.map((r) => JSON.stringify(r)).sort(), p.effects]);
    if (canon(plan) !== canon(full)) check('the needs cover every lookup of the plan', false, JSON.stringify(items.map((m) => m.payload?.t)));
    this.write(plan.writes);
    return plan;
  }
}
let n = 0;
const mid = () => `e${String(++n).padStart(21, '0')}`;
const env = (from: string, payload: Payload, more: Partial<Incoming> = {}): Incoming => ({ id: mid(), from, ts: NOW - 60_000, at: NOW - 60_000, payload, ...more });
const person2 = (pub: string, status: Contact['status'], name: string): Contact => ({ pub, name, alias: '', status, added: 1, lastTs: 0, lastText: '', lastOut: false, unread: 0 });
const eff = <T extends Effect['t']>(p: BatchPlan, t: T) => p.effects.filter((e) => e.t === t) as Extract<Effect, { t: T }>[];
/** B's device: A is a contact, C is not. */
const mine = () => {
  const d = new Db(B.pub);
  d.contacts.set(A.pub, person2(A.pub, 'accepted', 'Ann'));
  return d;
};

{
  const d = mine();
  const p = d.run([env(A.pub, { t: 'gstate', state: v1, names: { [C.pub]: 'Cy' } })]);
  const g = d.contacts.get(GID);
  check('a state from a contact who owns the group makes the group chat', g?.group?.ver === 1 && g.name === 'Trip' && g.status === 'accepted' && g.group.members.length === 3);
  check('the owner\'s names fill in members who are no contacts', g?.group?.names?.[C.pub] === 'Cy');
  check('the chat gets a line', d.of(GID).length === 1 && d.of(GID)[0].sys?.t === 'create');
  check('my inbox is told about the members', eff(p, 'members')[0]?.pubs.sort().join() === [A.pub, C.pub].sort().join());
  // The same state again (another envelope): nothing changes.
  const before = JSON.stringify([...d.messages.values()]);
  d.run([env(A.pub, { t: 'gstate', state: v1 })]);
  check('the same version again changes nothing', JSON.stringify([...d.messages.values()]) === before);

  // A message from C, who is not my contact.
  const m = env(C.pub, { t: 'text', text: 'hello @Bo', name: 'Cyrus', g: GID, mentions: [B.pub, X.pub] });
  d.ctx.hidden = true;
  d.contacts.set(GID, { ...d.contacts.get(GID)!, muted: true });
  const p2 = d.run([m]);
  d.ctx.hidden = false;
  const row = d.messages.get(rowKey(GID, m.id));
  check('a member\'s message is stored in the group chat, with its sender', row?.from === C.pub && row.peer === GID && row.status === 'received');
  check('no contact is made for a member who is none', !d.contacts.has(C.pub));
  check('mentions keep only members', row?.mentions?.join() === B.pub);
  const g2 = d.contacts.get(GID)!;
  check('the chat counts it unread, and the mention of me', g2.unread === 1 && g2.group?.mentions === 1);
  check('the list line names the sender by the name they gave themselves', g2.lastText === 'Cyrus: hello @Bo' && g2.group?.names?.[C.pub] === 'Cyrus');
  check('the receipt goes to the sender and names the group', eff(p2, 'receipt')[0]?.peer === C.pub && eff(p2, 'receipt')[0]?.g === GID);
  check('a mention of me notifies even though the group is muted', eff(p2, 'notify').length === 1 && eff(p2, 'notify')[0].pub === GID);
  const quiet = env(C.pub, { t: 'text', text: 'no mention', name: 'Cyrus', g: GID });
  d.ctx.hidden = true;
  check('a muted group is quiet otherwise', eff(d.run([quiet]), 'notify').length === 0);
  d.ctx.hidden = false;

  // Not from a member, not my group, an id used before.
  const fromX = env(X.pub, { t: 'text', text: 'let me in', name: 'X', g: GID });
  d.run([fromX]);
  check('a message from someone who is no member is dropped', !d.messages.has(rowKey(GID, fromX.id)) && !d.contacts.has(X.pub));
  const other = env(C.pub, { t: 'text', text: 'x', name: 'C', g: toB64url(randomBytes(16)) });
  d.run([other]);
  check('a message for a group I do not hold is dropped', d.messages.size === d.of(GID).length);
  const clash = env(A.pub, { t: 'text', text: 'overwrite', name: 'A', g: GID }, { id: m.id });
  d.run([clash]);
  check('a message under an id the chat already has is not written over', d.messages.get(rowKey(GID, m.id))?.text === 'hello @Bo');

  // Edit and delete: only by whoever wrote it.
  d.run([env(A.pub, { t: 'edit', id: m.id, text: 'hacked', g: GID })]);
  check('another member cannot edit it', d.messages.get(rowKey(GID, m.id))?.text === 'hello @Bo');
  d.run([env(C.pub, { t: 'edit', id: m.id, text: 'hello all', g: GID })]);
  check('its author can', d.messages.get(rowKey(GID, m.id))?.text === 'hello all');
  d.run([env(A.pub, { t: 'react', id: m.id, e: '👍', g: GID }), env(C.pub, { t: 'react', id: m.id, e: '❤️', g: GID })]);
  check('each member has their own reaction', JSON.stringify(d.messages.get(rowKey(GID, m.id))?.reacts) === JSON.stringify({ [A.pub]: '👍', [C.pub]: '❤️' }));
  d.run([env(A.pub, { t: 'react', id: m.id, e: '', g: GID })]);
  check('and takes only their own back', JSON.stringify(d.messages.get(rowKey(GID, m.id))?.reacts) === JSON.stringify({ [C.pub]: '❤️' }));
  d.run([env(A.pub, { t: 'delete', id: m.id, g: GID })]);
  check('another member cannot delete it', !d.messages.get(rowKey(GID, m.id))?.deleted);
  d.run([env(C.pub, { t: 'delete', id: m.id, g: GID })]);
  check('its author can, and the reactions go with it', d.messages.get(rowKey(GID, m.id))?.deleted === true && !d.messages.get(rowKey(GID, m.id))?.reacts);

  // Receipts for a message of mine, per member.
  const out: Message = { peer: GID, id: 'o'.repeat(22), out: true, kind: 'text', text: 'mine', ts: NOW - 5000, status: 'sent', mem: { [A.pub]: { st: 'sent' }, [C.pub]: { st: 'sent' } } };
  d.messages.set(rowKey(GID, out.id), out);
  d.run([env(A.pub, { t: 'receipt', kind: 'read', ids: [out.id], g: GID }, { at: NOW - 1000 })]);
  let o = d.messages.get(rowKey(GID, out.id))!;
  check('one member\'s receipt is noted with its time; the message is not "read" yet', o.mem?.[A.pub].r === NOW - 1000 && o.status === 'sent');
  d.run([env(C.pub, { t: 'receipt', kind: 'delivered', ids: [out.id], g: GID })]);
  o = d.messages.get(rowKey(GID, out.id))!;
  check('delivered once every member has it', o.status === 'delivered');
  d.run([env(C.pub, { t: 'receipt', kind: 'read', ids: [out.id], g: GID })]);
  check('read once every member read it', d.messages.get(rowKey(GID, out.id))?.status === 'read');
  d.run([env(X.pub, { t: 'receipt', kind: 'read', ids: [out.id], g: GID })]);
  check('a receipt from a non-member changes nothing', !d.messages.get(rowKey(GID, out.id))?.mem?.[X.pub]);

  // A member leaves; then the owner's next version.
  const p3 = d.run([env(C.pub, { t: 'gleave', g: GID })]);
  check('a member who left is no longer written to', activeMembers(d.contacts.get(GID)!.group!).join() === [A.pub, B.pub].join() && d.of(GID).some((x) => x.sys?.t === 'leave' && x.sys.who === C.pub));
  check('only the owner publishes the state without them', eff(p3, 'gdrop').length === 0);
  const late = env(C.pub, { t: 'text', text: 'after leaving', name: 'C', g: GID });
  d.run([late]);
  check('a message from someone who left is dropped', !d.messages.has(rowKey(GID, late.id)));
  d.run([env(A.pub, { t: 'gleave', g: GID })]);
  check('the owner cannot just leave', activeMembers(d.contacts.get(GID)!.group!).includes(A.pub));

  // Removed by the owner.
  const p4 = d.run([env(A.pub, { t: 'gstate', state: A.sign({ ...v1, members: [A.pub], ver: 2 }) })]);
  const gone = d.contacts.get(GID)!;
  check('removed: the chat stays, read-only, with a line', gone.group?.out === 'removed' && d.of(GID).some((x) => x.sys?.t === 'remove' && x.sys.who === B.pub));
  check('my inbox is told: the members may be strangers again', eff(p4, 'members').length === 1);
  const after = env(A.pub, { t: 'text', text: 'you there?', name: 'A', g: GID });
  d.run([after]);
  check('nothing arrives in a group I am out of', !d.messages.has(rowKey(GID, after.id)));
}
{
  // Who may put me in a group.
  const d = mine();
  const byC = C.sign({ id: toB64url(randomBytes(16)), name: 'Spam', members: [C.pub, B.pub, A.pub], owner: C.pub, ver: 1 });
  d.run([env(C.pub, { t: 'gstate', state: byC })]);
  check('someone who is no contact of mine cannot put me in a group', !d.contacts.has(byC.id));
  d.contacts.set(C.pub, person2(C.pub, 'blocked', 'Cy'));
  d.run([env(C.pub, { t: 'gstate', state: byC })]);
  check('nor can someone I blocked', !d.contacts.has(byC.id));
  d.run([env(C.pub, { t: 'gstate', state: v1 })]);
  check('a state passed on by a non-owner is not taken', !d.contacts.has(GID));
  const forged = { ...v1, sig: C.sign({ ...v1 }).sig };
  d.run([env(A.pub, { t: 'gstate', state: forged })]);
  check('a state with a wrong signature is not taken', !d.contacts.has(GID));
  // In the group, a blocked member's messages are dropped.
  d.run([env(A.pub, { t: 'gstate', state: v1 })]);
  const blocked = env(C.pub, { t: 'text', text: 'hi', name: 'C', g: GID });
  d.run([blocked]);
  check('block wins in a group too', d.contacts.has(GID) && !d.messages.has(rowKey(GID, blocked.id)));
}
{
  // The owner's own devices, and what my other device did.
  const d = new Db(A.pub);
  d.run([env(A.pub, { t: 'gstate', state: v1 })]);
  check('a state I signed on another device of mine is taken here', d.contacts.get(GID)?.group?.owner === A.pub);
  const p = d.run([env(C.pub, { t: 'gleave', g: GID })]);
  check('a member left my group: I publish the next version', eff(p, 'gdrop')[0]?.who === C.pub && eff(p, 'gdrop')[0]?.g === GID);
  const sent: Payload = { t: 'sync', op: 'msg', peer: GID, msg: { id: 's'.repeat(22), ts: NOW - 100, kind: 'text', text: 'from my phone', mentions: [B.pub, X.pub] } };
  d.run([env(A.pub, sent)]);
  const row = d.messages.get(rowKey(GID, 's'.repeat(22)));
  check('my own group message from another device: stored with who it went to', row?.out === true && Object.keys(row.mem ?? {}).join() === B.pub && row.mentions?.join() === B.pub);
  d.run([env(B.pub, { t: 'receipt', kind: 'read', ids: ['s'.repeat(22)], g: GID })]);
  check('...so receipts count on this device too', d.messages.get(rowKey(GID, 's'.repeat(22)))?.status === 'read');
  d.run([env(A.pub, { t: 'sync', op: 'msg', peer: toB64url(randomBytes(16)), msg: { id: 't'.repeat(22), ts: 1, kind: 'text', text: 'x' } })]);
  check('a synced message for a group this device does not hold makes no chat', d.contacts.size === 1);
  d.run([env(A.pub, { t: 'gleave', g: GID })]);
  check('I left on another device of mine: this one shows "You left"', d.contacts.get(GID)?.group?.out === 'left');
  const p2 = d.run([env(A.pub, { t: 'sync', op: 'remove', peer: GID })]);
  check('the chat removed on another device of mine goes here too', !d.contacts.has(GID) && d.of(GID).length === 0 && eff(p2, 'members').length === 1);
}

// ---------- leaving is final; being added (back) needs my yes ----------
{
  const snap = (d: Db) => JSON.stringify([d.contacts.get(GID), d.of(GID)]);
  const d = mine();
  d.run([env(A.pub, { t: 'gstate', state: v1 })]);
  const got = env(C.pub, { t: 'text', text: 'before', name: 'Cy', g: GID });
  d.run([got]);
  const out: Message = { peer: GID, id: 'o'.repeat(22), out: true, kind: 'text', text: 'mine', ts: NOW - 5000, status: 'sent', mem: { [A.pub]: { st: 'sent' }, [C.pub]: { st: 'sent' } } };
  d.messages.set(rowKey(GID, out.id), out);
  // I leave (on another device of mine: the same payload this device would send).
  d.run([env(B.pub, { t: 'gleave', g: GID })]);
  check('I left: the chat stays, read-only', d.contacts.get(GID)?.group?.out === 'left');
  const left = snap(d);
  const after = env(C.pub, { t: 'text', text: 'after', name: 'Cy', g: GID });
  const p = d.run([
    after,
    env(C.pub, { t: 'media', kind: 'image', name: 'Cy', blob: { id: 'B'.repeat(22), key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 10, at: C.pub }, mime: 'image/webp', g: GID }),
    env(C.pub, { t: 'react', id: got.id, e: '👍', g: GID }),
    env(C.pub, { t: 'edit', id: got.id, text: 'changed', g: GID }),
    env(C.pub, { t: 'delete', id: got.id, g: GID }),
    env(A.pub, { t: 'receipt', kind: 'read', ids: [out.id], g: GID }),
    env(A.pub, { t: 'gstate', state: A.sign({ ...v1, name: 'New name', members: [A.pub, C.pub], ver: 2 }) }),
    env(A.pub, { t: 'gstate', state: A.sign({ ...v1, name: 'New name', members: [A.pub, C.pub, D.pub], ver: 3 }) }),
    env(C.pub, { t: 'gleave', g: GID }),
    env(C.pub, { t: 'gjoin', g: GID, ver: 3 }),
    env(B.pub, { t: 'sync', op: 'msg', peer: GID, msg: { id: 's'.repeat(22), ts: NOW - 100, kind: 'text', text: 'from my other device' } }),
    env(B.pub, { t: 'sync', op: 'edit', at: Date.now(), peer: GID, id: out.id, text: 'edited elsewhere' }),
    env(B.pub, { t: 'sync', op: 'react', peer: GID, id: got.id, e: '❤️' }),
  ]);
  check('after I left: messages, photos, reactions, edits, deletes and receipts are dropped', snap(d) === left && !d.messages.has(rowKey(GID, after.id)));
  check('after I left: a rename, a member change, a leave and a join change nothing', d.contacts.get(GID)?.name === 'Trip' && d.contacts.get(GID)?.group?.ver === 1 && d.contacts.get(GID)?.group?.members.length === 3);
  check('after I left: no receipt is sent, nothing is fetched, no pop-up, my inbox is told nothing', p.effects.length === 0);
  check('after I left: nothing of it is written at all (only the seen markers)', p.writes.rows.length === 0 && p.writes.contacts.length === 0 && p.writes.seen.length > 0);

  // The owner adds me back.
  const v4 = A.sign({ ...v1, name: 'Trip again', ver: 4 });
  d.ctx.hidden = true;
  const p2 = d.run([env(A.pub, { t: 'gstate', state: v4, names: { [C.pub]: 'Cy' } })]);
  d.ctx.hidden = false;
  let g = d.contacts.get(GID)!.group!;
  check('added back: not taken, kept as an invitation', g.out === 'left' && g.ver === 1 && g.invite?.state.ver === 4 && g.invite.by === A.pub && d.contacts.get(GID)!.name === 'Trip');
  check('added back: the chat itself is untouched (no line)', JSON.stringify(d.of(GID)) === JSON.stringify(JSON.parse(left)[1]));
  check('added back: a pop-up asks, my inbox is told nothing yet', eff(p2, 'notify')[0]?.body.includes('added you back') === true && eff(p2, 'members').length === 0);
  const waiting = env(C.pub, { t: 'text', text: 'welcome back', name: 'Cy', g: GID });
  const p3 = d.run([waiting, env(A.pub, { t: 'receipt', kind: 'read', ids: [out.id], g: GID })]);
  check('until Join: messages are still dropped, and no receipt goes out', !d.messages.has(rowKey(GID, waiting.id)) && p3.effects.length === 0 && d.messages.get(rowKey(GID, out.id))?.status === 'sent');

  // Who can't invite me back.
  {
    const e = mine();
    e.run([env(A.pub, { t: 'gstate', state: v1 }), env(B.pub, { t: 'gleave', g: GID })]);
    e.run([env(C.pub, { t: 'gstate', state: v4 })]);
    check('an invitation passed on by someone else is not one', !e.contacts.get(GID)?.group?.invite);
    e.run([env(A.pub, { t: 'gstate', state: { ...v4, sig: C.sign({ ...v4 }).sig } })]);
    check('nor one with a wrong signature', !e.contacts.get(GID)?.group?.invite);
    e.run([env(C.pub, { t: 'gstate', state: C.sign({ ...v1, owner: C.pub, ver: 9 }) })]);
    check('a member when I left can add me back as the new owner, but only if they are my contact', !e.contacts.get(GID)?.group?.invite);
    e.contacts.set(A.pub, person2(A.pub, 'request', 'Ann'));
    e.run([env(A.pub, { t: 'gstate', state: v4 })]);
    check('nor the owner once they are no accepted contact of mine', !e.contacts.get(GID)?.group?.invite);
    e.contacts.set(A.pub, person2(A.pub, 'blocked', 'Ann'));
    e.run([env(A.pub, { t: 'gstate', state: A.sign({ ...v4, ver: 5 }) })]);
    check('nor someone I blocked', !e.contacts.get(GID)?.group?.invite);
  }

  // Ignore (here: on another device of mine; this one follows).
  d.run([env(B.pub, { t: 'sync', op: 'gignore', peer: GID, ver: 4 })]);
  g = d.contacts.get(GID)!.group!;
  check('Ignore: the card goes, I stay out, the version is remembered', !g.invite && g.out === 'left' && g.declined === 4);
  const ignored = env(C.pub, { t: 'text', text: 'hello?', name: 'Cy', g: GID });
  d.run([ignored, env(A.pub, { t: 'gstate', state: v4 })]);
  check('Ignore keeps dropping, and the same invitation sent again does not ask again', !d.messages.has(rowKey(GID, ignored.id)) && !d.contacts.get(GID)!.group!.invite);
  const v5 = A.sign({ ...v4, ver: 5 });
  d.run([env(A.pub, { t: 'gstate', state: v5 })]);
  check('a later re-add shows the card again', d.contacts.get(GID)!.group!.invite?.state.ver === 5);
  // The owner takes it back before I answered.
  d.run([env(A.pub, { t: 'gstate', state: A.sign({ ...v4, members: [A.pub, C.pub], ver: 6 }) })]);
  check('an invitation taken back goes away, and nothing else changes', !d.contacts.get(GID)!.group!.invite && d.contacts.get(GID)!.group!.ver === 1);
  // Asked again, and a newer version replaces the waiting one.
  const v7 = A.sign({ ...v4, ver: 7 });
  const v8 = A.sign({ ...v4, name: 'Trip 8', members: [A.pub, B.pub, C.pub, D.pub], ver: 8 });
  d.run([env(A.pub, { t: 'gstate', state: v7 }), env(A.pub, { t: 'gstate', state: v8, pending: [B.pub, D.pub] }), env(A.pub, { t: 'gstate', state: v7 })]);
  check('the newest invitation is the one that waits', d.contacts.get(GID)!.group!.invite?.state.ver === 8);

  // Join (here: on another device of mine; this one takes the invitation it holds).
  const p4 = d.run([env(B.pub, { t: 'gjoin', g: GID, ver: 8 })]);
  g = d.contacts.get(GID)!.group!;
  check('Join: I take that state and am a member again', !g.out && !g.invite && g.ver === 8 && d.contacts.get(GID)!.name === 'Trip 8' && g.members.includes(B.pub));
  check('Join: the chat says so, and my inbox learns the members', d.of(GID).some((x) => x.sys?.t === 'join' && x.sys.who === B.pub) && eff(p4, 'members').length === 1);
  check('Join: who else has not said yes comes from the owner (never me)', g.pending?.join() === D.pub);
  const back = env(C.pub, { t: 'text', text: 'good to see you', name: 'Cy', g: GID });
  const p5 = d.run([back, env(A.pub, { t: 'receipt', kind: 'read', ids: [out.id], g: GID })]);
  check('Join restores: messages arrive and are receipted, receipts count again', d.messages.get(rowKey(GID, back.id))?.text === 'good to see you' && eff(p5, 'receipt').length === 1 && d.messages.get(rowKey(GID, out.id))?.mem?.[A.pub].r !== undefined);
  check('what was dropped while I was out stays dropped', !d.messages.has(rowKey(GID, after.id)) && !d.messages.has(rowKey(GID, waiting.id)) && !d.messages.has(rowKey(GID, ignored.id)));
  d.run([env(B.pub, { t: 'gjoin', g: GID, ver: 8 })]);
  check('a second yes changes nothing', d.of(GID).filter((x) => x.sys?.t === 'join' && x.sys.who === B.pub).length === 1);
}
{
  // Removed by the owner: just as final.
  const d = mine();
  d.run([env(A.pub, { t: 'gstate', state: v1 }), env(A.pub, { t: 'gstate', state: A.sign({ ...v1, members: [A.pub, C.pub], ver: 2 }) })]);
  check('removed: the state that removes me is the last one taken', d.contacts.get(GID)?.group?.out === 'removed' && d.contacts.get(GID)?.group?.ver === 2);
  const before = JSON.stringify([d.contacts.get(GID), d.of(GID)]);
  const late = env(A.pub, { t: 'text', text: 'still there?', name: 'Ann', g: GID });
  d.run([late, env(A.pub, { t: 'gstate', state: A.sign({ ...v1, name: 'Renamed', members: [A.pub, C.pub], ver: 3 }) })]);
  check('removed: later messages and renames are dropped', JSON.stringify([d.contacts.get(GID), d.of(GID)]) === before);
  d.run([env(A.pub, { t: 'gstate', state: A.sign({ ...v1, name: 'Renamed', ver: 4 }) })]);
  const c = d.contacts.get(GID)!;
  check('removed, then added back: only the card', c.group?.out === 'removed' && c.group.invite?.state.ver === 4 && c.name === 'Trip');
  const done = acceptInvite(c, { me: B.pub, now: NOW });
  check('Join takes the invitation\'s state (name, members, version)', done?.contact.name === 'Renamed' && done.contact.group?.ver === 4 && !done.contact.group?.out && !done.contact.group?.invite && done.lines[0]?.t === 'join');
  check('nothing to accept without an invitation', acceptInvite({ ...c, group: { ...c.group!, invite: undefined } }, { me: B.pub, now: NOW }) === null && acceptInvite(d.contacts.get(A.pub)!, { me: B.pub, now: NOW }) === null);
}
{
  // Added to a group that already existed: asked first. Only a group made with me in it is joined at once.
  const d = mine();
  const v2x = A.sign({ ...v1, ver: 2 });
  d.ctx.hidden = true;
  const p = d.run([env(A.pub, { t: 'gstate', state: v2x, names: { [C.pub]: 'Cy' }, pending: [B.pub] })]);
  d.ctx.hidden = false;
  const c = d.contacts.get(GID);
  check('added to an existing group: a row that is only the invitation', c?.group?.out === 'invited' && c.group.invite?.state.ver === 2 && d.of(GID).length === 0 && eff(p, 'members').length === 0);
  check('...with a pop-up that asks (not "back")', eff(p, 'notify')[0]?.body === 'Ann added you. Join?');
  const early = env(C.pub, { t: 'text', text: 'hi new one', name: 'Cy', g: GID });
  d.run([early]);
  check('...and its messages dropped until I join', !d.messages.has(rowKey(GID, early.id)));
  const d2 = mine();
  d2.run([env(A.pub, { t: 'gstate', state: v2x })]);
  d2.run([env(B.pub, { t: 'sync', op: 'gignore', peer: GID, ver: 2 })]);
  check('Ignore: the row goes with the invitation', !d2.contacts.has(GID));
  d2.run([env(A.pub, { t: 'gstate', state: A.sign({ ...v1, ver: 3 }) })]);
  check('a later version asks again', d2.contacts.get(GID)?.group?.out === 'invited');
  d2.run([env(A.pub, { t: 'gstate', state: A.sign({ ...v1, members: [A.pub, C.pub], ver: 4 }) })]);
  check('taken back: the row goes', !d2.contacts.has(GID));
  d.run([env(B.pub, { t: 'gjoin', g: GID, ver: 2 })]);
  check('Join: the group chat, with a line', d.contacts.get(GID)?.group?.out === undefined && d.contacts.get(GID)?.group?.ver === 2 && d.of(GID).length === 1 && d.of(GID)[0].sys?.t === 'join');
  const x = mine();
  x.contacts.set(C.pub, person2(C.pub, 'accepted', 'Cy'));
  x.run([env(C.pub, { t: 'gstate', state: C.sign({ id: toB64url(randomBytes(16)), name: 'Brand new', members: [C.pub, B.pub, A.pub], owner: C.pub, ver: 1 }) })]);
  check('a new group from a contact is still joined at once', [...x.contacts.values()].some((y) => y.name === 'Brand new' && !y.group?.out && !y.group?.invite));
}
{
  // The other members: someone added is on the list, in the group only after their yes.
  const d = new Db(C.pub); // C's device; A (the owner) is a contact
  d.contacts.set(A.pub, person2(A.pub, 'accepted', 'Ann'));
  d.run([env(A.pub, { t: 'gstate', state: v1 })]);
  check('a new group: nobody is pending', !d.contacts.get(GID)?.group?.pending);
  const add = A.sign({ ...v1, members: [...v1.members, D.pub], ver: 2 });
  d.run([env(A.pub, { t: 'gstate', state: add })]);
  let g = d.contacts.get(GID)!.group!;
  check('someone added later is pending: on the list, not written to', g.pending?.join() === D.pub && !activeMembers(g).includes(D.pub) && listedMembers(g).includes(D.pub) && d.of(GID).some((x) => x.sys?.t === 'invite' && x.sys.who === D.pub));
  d.run([env(A.pub, { t: 'gstate', state: A.sign({ ...add, name: 'Trip 3', ver: 3 }) })]);
  check('...and stays pending through the next version', d.contacts.get(GID)!.group!.pending?.join() === D.pub);
  d.run([env(X.pub, { t: 'gjoin', g: GID, ver: 3 })]);
  const p = d.run([env(D.pub, { t: 'gjoin', g: GID, ver: 3 })]);
  g = d.contacts.get(GID)!.group!;
  check('their yes: in the group, and the chat says "joined"', !g.pending && activeMembers(g).includes(D.pub) && d.of(GID).filter((x) => x.sys?.t === 'join' && x.sys.who === D.pub).length === 1 && p.writes.contacts.length === 1);
  d.run([env(D.pub, { t: 'gjoin', g: GID, ver: 3 })]);
  check('a yes twice says it once', d.of(GID).filter((x) => x.sys?.t === 'join').length === 1);
  check('a yes from a stranger is only remembered (bounded), and names nobody', d.contacts.get(GID)!.group!.early?.join() === X.pub && !d.of(GID).some((x) => x.sys?.who === X.pub));

  // The yes that came before the state that adds them.
  const e = new Db(C.pub);
  e.contacts.set(A.pub, person2(A.pub, 'accepted', 'Ann'));
  e.run([env(A.pub, { t: 'gstate', state: v1 }), env(D.pub, { t: 'gjoin', g: GID, ver: 2 }), env(A.pub, { t: 'gstate', state: add })]);
  check('a yes that arrived before the state counts', !e.contacts.get(GID)!.group!.pending && !e.contacts.get(GID)!.group!.early && activeMembers(e.contacts.get(GID)!.group!).includes(D.pub));

  // The yes got lost: their first message says the same.
  const f = new Db(C.pub);
  f.contacts.set(A.pub, person2(A.pub, 'accepted', 'Ann'));
  f.run([env(A.pub, { t: 'gstate', state: v1 }), env(A.pub, { t: 'gstate', state: add })]);
  const first = env(D.pub, { t: 'text', text: 'here I am', name: 'Di', g: GID });
  f.run([first]);
  check('a message from a pending member is taken and counts as their yes', f.messages.get(rowKey(GID, first.id))?.text === 'here I am' && !f.contacts.get(GID)!.group!.pending && f.of(GID).some((x) => x.sys?.t === 'join' && x.sys.who === D.pub));

  // The owner's own device.
  const o = new Db(A.pub);
  o.run([env(A.pub, { t: 'gstate', state: v1 }), env(A.pub, { t: 'gstate', state: add })]);
  check('the owner too waits for the yes', o.contacts.get(GID)!.group!.pending?.join() === D.pub);
  o.run([env(A.pub, { t: 'gstate', state: A.sign({ ...v1, ver: 3 }) })]);
  check('removing someone still pending takes them off the list', !o.contacts.get(GID)!.group!.pending && o.contacts.get(GID)!.group!.members.length === 3);

  // Payloads.
  check('a yes round-trips', (round({ t: 'gjoin', g: GID, ver: 3 }) as { ver?: number } | null)?.ver === 3);
  check('a malformed yes is refused', round({ t: 'gjoin', g: A.pub, ver: 3 }) === null && round({ t: 'gjoin', g: GID }) === null && round({ t: 'gjoin', g: GID, ver: 0 }) === null && round({ t: 'gjoin', g: GID, ver: 1.5 }) === null);
  check('the owner\'s pending list round-trips', JSON.stringify((round({ t: 'gstate', state: add, pending: [D.pub] }) as { pending?: string[] } | null)?.pending) === JSON.stringify([D.pub]));
  check('a pending list naming a non-member, the owner, or someone twice is refused', round({ t: 'gstate', state: add, pending: [X.pub] }) === null && round({ t: 'gstate', state: add, pending: [A.pub] }) === null && round({ t: 'gstate', state: add, pending: [D.pub, D.pub] }) === null && round({ t: 'gstate', state: add, pending: 'x' }) === null);
  check('ignoring an invitation syncs to my devices, for a group only', round({ t: 'sync', op: 'gignore', peer: GID, ver: 4 }) !== null && round({ t: 'sync', op: 'gignore', peer: A.pub, ver: 4 }) === null && round({ t: 'sync', op: 'gignore', peer: GID }) === null);
}

// ---------- backups and device links ----------
{
  const row: Contact = {
    pub: GID, name: ' Trip ', alias: '', status: 'accepted', added: 1, lastTs: 5, lastText: 'x', lastOut: false, unread: 2,
    group: { members: v1.members, owner: v1.owner, ver: 1, sig: v1.sig, names: { [C.pub]: ' Cy​', [X.pub]: 'Former', bad: 'x' }, gone: [C.pub, X.pub], out: 'left', mentions: 1 },
  };
  const [g] = cleanGroups([row]);
  check('a group row comes back cleaned (a former member keeps a name, junk keys go)', g?.pub === GID && g.name === 'Trip' && g.group?.names?.[C.pub] === 'Cy' && g.group?.names?.[X.pub] === 'Former' && !('bad' in (g.group?.names ?? {})) && g.group?.gone?.join() === C.pub && g.group?.out === 'left');
  check('rows that are no group, or whose state is malformed, are dropped', cleanGroups([{ ...row, group: undefined }, { ...row, group: { ...row.group!, members: [] } }, { ...row, pub: A.pub }, null, 5]).length === 0);
  check('no group list at all: none', cleanGroups(undefined).length === 0);
  {
    const v9 = A.sign({ ...v1, ver: 9 });
    const [w] = cleanGroups([{ ...row, group: { ...row.group!, invite: { state: v9, by: A.pub, at: 5, names: { [C.pub]: ' Cy ', junk: 'x' }, pending: [C.pub, X.pub] }, declined: 3, pending: [C.pub] } }]);
    check('a waiting invitation comes along, cleaned', w?.group?.invite?.state.ver === 9 && w.group.invite.by === A.pub && w.group.invite.names?.[C.pub] === 'Cy' && !('junk' in (w.group.invite.names ?? {})) && w.group.invite.pending?.join() === C.pub && w.group.declined === 3 && !w.group.pending);
    check('an invitation for another group, or a malformed one, is left out', !cleanGroups([{ ...row, group: { ...row.group!, invite: { state: { ...v9, id: toB64url(randomBytes(16)) }, by: A.pub, at: 5 } } }])[0]?.group?.invite && !cleanGroups([{ ...row, group: { ...row.group!, invite: { state: v9, by: 'x', at: 5 } } }])[0]?.group?.invite);
    check('a row that was only an invitation is nothing without it', cleanGroups([{ ...row, group: { ...row.group!, out: 'invited' } }]).length === 0 && cleanGroups([{ ...row, group: { ...row.group!, out: 'invited', invite: { state: v9, by: A.pub, at: 5 } } }]).length === 1);
    const [inG] = cleanGroups([{ ...row, group: { members: v1.members, owner: v1.owner, ver: 1, sig: v1.sig, pending: [C.pub, A.pub, X.pub], early: [X.pub, C.pub, 'junk'] } }]);
    check('who is pending comes along (members only, never the owner)', inG?.group?.pending?.join() === C.pub && inG.group.early?.join() === X.pub);
  }
  const msgs = [
    { peer: GID, id: 'a'.repeat(22), out: false, text: 'hi', ts: 1, status: 'seen', from: C.pub, mentions: [B.pub, 'junk'], reacts: { [A.pub]: '👍', [C.pub]: 'x' } },
    { peer: GID, id: 'b'.repeat(22), out: true, text: 'mine', ts: 2, status: 'sending', mem: { [A.pub]: { st: 'sent', d: 5 }, [C.pub]: { st: 'sending' }, junk: { st: 'sent' } } },
    { peer: GID, id: 'c'.repeat(22), out: false, text: '', ts: 3, status: 'seen', sys: { t: 'add', who: C.pub, by: 'junk' } },
    { peer: toB64url(randomBytes(16)), id: 'd'.repeat(22), out: false, text: 'orphan', ts: 4, status: 'seen' },
    { peer: A.pub, id: 'e'.repeat(22), out: false, text: '1:1', ts: 5, status: 'seen', from: C.pub, mem: {} },
  ] as unknown as Message[];
  const clean = cleanMessages(msgs, [g]);
  check('group messages come with their group; one without its group is dropped', clean.length === 4 && !clean.some((m) => m.text === 'orphan'));
  check('the group parts of a row are cleaned', clean[0].from === C.pub && clean[0].mentions?.join() === B.pub && JSON.stringify(clean[0].reacts) === JSON.stringify({ [A.pub]: '👍' }) && Object.keys(clean[1].mem ?? {}).length === 2 && clean[2].sys?.who === C.pub && clean[2].sys?.by === undefined);
  check('a 1:1 row carries no group parts', clean[3].from === undefined && clean[3].mem === undefined);
  check('without the groups, no group message comes back', cleanMessages(msgs).length === 1);
  const failed = unsentFailed(clean[1]);
  check('a group message still on its way comes back with the unsent copies failed', failed.mem?.[C.pub].st === 'failed' && failed.mem?.[A.pub].st === 'sent' && failed.status === 'delivered');
  check('...also when its status no longer said sending (a copy had left)', unsentFailed({ ...clean[1], status: 'sent' }).mem?.[C.pub].st === 'failed');
}

// ---------- ticks and "Delivered N/M": who counts, and what a waiting copy does ----------
{
  const s = (st: 'sending' | 'sent' | 'failed', d?: number, r?: number) => ({ st, ...(d ? { d } : {}), ...(r ? { r } : {}) });
  // BUG 1: one member's copy that waits (a full or busy inbox, no key) put the clock on a message the others had read.
  check('a copy that still waits never brings the clock back: the message is out', groupStatus({ b: s('sent', 5, 6), c: s('sending') }) === 'sent' && groupStatus({ b: s('sent'), c: s('sending') }) === 'sent');
  check('...the clock shows only while no copy has left', groupStatus({ b: s('sending'), c: s('sending') }) === 'sending' && groupStatus({ b: s('sending'), c: s('failed') }) === 'sending');
  check('...and the ticks wait for that member (not "read" before everyone has it)', groupStatus({ b: s('sent', 5, 6), c: s('sending') }) !== 'read' && waitingFor({ b: s('sent'), c: s('sending') }).join() === 'c');

  // BUG 2: a member who left / was removed / I blocked was still counted: their receipt never comes, the ticks never moved on.
  const mem = { [A.pub]: s('sent', 5, 6), [C.pub]: s('sent'), [D.pub]: s('sent', 7, 8) };
  const g = { members: [A.pub, B.pub, C.pub, D.pub] };
  check('everyone in the group counts', countedMem(mem, g) === mem && groupStatus(countedMem(mem, g)) === 'sent' && groupTally(countedMem(mem, g), true) === 'Delivered 2/3 · Read 2/3');
  check('a member who left is not counted: the others read it, so it is read', groupStatus(countedMem(mem, { ...g, gone: [C.pub] })) === 'read' && groupTally(countedMem(mem, { ...g, gone: [C.pub] }), true) === 'Delivered 2/2 · Read 2/2');
  check('a member who was removed is not counted', groupStatus(countedMem(mem, { members: [A.pub, B.pub, D.pub] })) === 'read' && Object.keys(countedMem(mem, { members: [A.pub, B.pub, D.pub] })).length === 2);
  check('a member who is back on the list but has not said yes is not counted', groupTally(countedMem(mem, { ...g, pending: [C.pub] }), true) === 'Delivered 2/2 · Read 2/2');
  check('a member I blocked is not counted (my inbox drops their receipts)', groupStatus(countedMem(mem, g, (p) => p === C.pub)) === 'read');
  check('I am never counted', !(B.pub in countedMem({ ...mem, [B.pub]: s('sent') }, { members: [A.pub, C.pub, D.pub] })));
  check('a copy still waiting for someone who left does not hold the message at the clock', groupStatus(countedMem({ [A.pub]: s('sent', 5), [C.pub]: s('sending') }, { ...g, gone: [C.pub] })) === 'delivered');
  check('without the group at hand every member counts', countedMem(mem, undefined) === mem);

  // BUG 3: a member's copy was marked sent on a row read earlier, and written back over a receipt that came in between.
  const row: Message = { peer: GID, id: 'r'.repeat(22), out: true, kind: 'text', text: 'x', ts: 1, status: 'sending', mem: { [A.pub]: s('sending'), [C.pub]: s('sending') } };
  const stale = structuredClone(row); // read before the batch
  const afterA = memberCopy(row, A.pub, 'sent')!;
  const fresh: Message = { ...afterA, mem: memberReceipt(afterA.mem, A.pub, 'delivered', 50)! }; // the batch: A's receipt, committed
  const lost = memberCopy({ ...stale, mem: { ...stale.mem, [A.pub]: s('sent') } }, C.pub, 'sent')!; // what read-then-write stored
  check('(the bug: marking the next copy sent on a row read earlier loses the receipt)', lost.mem?.[A.pub].d === undefined);
  const kept = memberCopy(fresh, C.pub, 'sent')!;
  check('marking a copy sent on the stored row keeps a receipt that arrived meanwhile', kept.mem?.[A.pub].d === 50 && kept.mem?.[C.pub].st === 'sent' && kept.status === 'sent');
  check('a copy is marked once it left: the status follows', afterA.status === 'sent' && afterA.mem?.[A.pub].st === 'sent' && afterA.mem?.[C.pub].st === 'sending');
  check('a refusal after their receipt does not undo it', memberCopy(fresh, A.pub, 'failed')!.mem?.[A.pub].st === 'sent');
  // "A request with this copy was started" (`tried`) ends with the answer: sent, or refused for good.
  const trying: Message = { ...row, mem: { [A.pub]: { st: 'sending', tried: true }, [C.pub]: { st: 'sending', tried: true } } };
  check('a copy that is sent or refused no longer says "a request was started"', memberCopy(trying, A.pub, 'sent')!.mem?.[A.pub].tried === undefined && memberCopy(trying, A.pub, 'failed')!.mem?.[A.pub].tried === undefined && memberCopy(trying, A.pub, 'sent')!.mem?.[C.pub].tried === true);
  check('a refused copy is failed; with no copy out, so is the message', memberCopy(memberCopy(row, A.pub, 'failed'), C.pub, 'failed')!.status === 'failed');
  const dropped = memberCopy(fresh, C.pub, null)!;
  check('a copy that never goes (they left while it waited): no longer someone it went to', !(C.pub in dropped.mem!) && dropped.status === 'delivered');
  check('nothing to change for someone it did not go to, or a row that is gone', memberCopy(row, X.pub, 'sent') === undefined && memberCopy(undefined, A.pub, 'sent') === undefined);
  check('the status is worked out from who counts', memberCopy(fresh, C.pub, 'sent', (m) => groupStatus(countedMem(m, { members: [A.pub, B.pub] })))!.status === 'delivered');
}
{
  // The same in a received batch: a receipt works the status out from the members who count now.
  const d = mine();
  d.run([env(A.pub, { t: 'gstate', state: A.sign({ ...v1, members: [A.pub, B.pub, C.pub, D.pub] }) })]);
  const out: Message = { peer: GID, id: 'o'.repeat(22), out: true, kind: 'text', text: 'mine', ts: NOW - 5000, status: 'sent', mem: { [A.pub]: { st: 'sent' }, [C.pub]: { st: 'sent' }, [D.pub]: { st: 'sending' } } };
  d.messages.set(rowKey(GID, out.id), out);
  d.run([env(A.pub, { t: 'receipt', kind: 'read', ids: [out.id], g: GID })]);
  check('a receipt while another copy waits: noted, one tick, no clock', d.messages.get(rowKey(GID, out.id))?.status === 'sent' && d.messages.get(rowKey(GID, out.id))?.mem?.[A.pub].r !== undefined);
  // D's receipt before this device knew their copy had left (the answer to the request comes later): it proves it arrived.
  d.run([env(D.pub, { t: 'receipt', kind: 'read', ids: [out.id], g: GID })]);
  check('a receipt that overtakes the answer to the request proves the copy left', d.messages.get(rowKey(GID, out.id))?.mem?.[D.pub].st === 'sent');
  // C leaves without having read it; then the next receipt comes.
  d.run([env(C.pub, { t: 'gleave', g: GID })]);
  const o2: Message = { ...out, id: 'p'.repeat(22), mem: { [A.pub]: { st: 'sent' }, [C.pub]: { st: 'sent' }, [D.pub]: { st: 'sent', d: 1, r: 2 } } };
  d.messages.set(rowKey(GID, o2.id), o2);
  d.run([env(A.pub, { t: 'receipt', kind: 'read', ids: [o2.id], g: GID })]);
  check('after a member left, their missing receipt no longer holds the ticks back', d.messages.get(rowKey(GID, o2.id))?.status === 'read');
  // Someone I blocked: my inbox drops what they send, their receipt will never come.
  const o3: Message = { ...out, id: 'q'.repeat(22), mem: { [A.pub]: { st: 'sent' }, [D.pub]: { st: 'sent' } } };
  d.messages.set(rowKey(GID, o3.id), o3);
  d.contacts.set(D.pub, person2(D.pub, 'blocked', 'Di'));
  d.run([env(A.pub, { t: 'receipt', kind: 'delivered', ids: [o3.id], g: GID })]);
  check('a member I blocked does not hold the ticks back', d.messages.get(rowKey(GID, o3.id))?.status === 'delivered');
  // The copy of a message another device of mine sent: who it went to is who is in the group now.
  d.contacts.delete(D.pub);
  const sid = 's'.repeat(22);
  d.run([env(B.pub, { t: 'sync', op: 'msg', peer: GID, msg: { id: sid, ts: NOW - 100, kind: 'text', text: 'from my other device' } })]);
  const sy = d.messages.get(rowKey(GID, sid))!;
  check('my message from another device: its members are those in the group now (not me, not who left)', Object.keys(sy.mem ?? {}).sort().join() === [A.pub, D.pub].sort().join() && sy.status === 'sent');
  d.run([env(A.pub, { t: 'receipt', kind: 'read', ids: [sid], g: GID }), env(D.pub, { t: 'receipt', kind: 'read', ids: [sid], g: GID })]);
  check('...and their receipts are noted here too', d.messages.get(rowKey(GID, sid))?.status === 'read');
  // A receipt sent to me 1:1 (no group named) for a group message matches nothing.
  const o4: Message = { ...out, id: 't'.repeat(22), mem: { [A.pub]: { st: 'sent' } } };
  d.messages.set(rowKey(GID, o4.id), o4);
  const before = JSON.stringify(d.messages.get(rowKey(GID, o4.id)));
  d.run([env(A.pub, { t: 'receipt', kind: 'read', ids: [o4.id] })]);
  check('a receipt that does not name the group is not taken for a group message', JSON.stringify(d.messages.get(rowKey(GID, o4.id))) === before);
}
{
  // BUG 4: two people added together. D says yes first; that "yes" reaches me while my own invitation still waits.
  const d = mine();
  const v2x = A.sign({ ...v1, members: [A.pub, B.pub, C.pub, D.pub], ver: 2 });
  d.run([env(A.pub, { t: 'gstate', state: v2x, pending: [B.pub, D.pub] })]);
  check('invited together with D: both wait', d.contacts.get(GID)?.group?.out === 'invited' && d.contacts.get(GID)?.group?.invite?.pending?.join() === [B.pub, D.pub].join());
  const p = d.run([env(D.pub, { t: 'gjoin', g: GID, ver: 2 }), env(X.pub, { t: 'gjoin', g: GID, ver: 2 })]);
  const inv = d.contacts.get(GID)!.group!;
  check('their yes while I still wait is kept with my invitation, and nothing else changes', inv.out === 'invited' && inv.invite?.pending?.join() === B.pub && d.of(GID).length === 0 && p.effects.length === 0);
  d.run([env(B.pub, { t: 'gjoin', g: GID, ver: 2 })]);
  const g = d.contacts.get(GID)!.group!;
  check('after my own Join they are in the group for me: my messages go to them', !g.out && !g.pending && otherMembers(g, B.pub).includes(D.pub));
}

// ---------- Read receipts: the two settings ----------
{
  const on = { read: true, groupRead: true };
  const std = { read: true, groupRead: false }; // a new install
  const off = { read: false, groupRead: true };
  check('a new install: read receipts go in 1:1 chats, not in groups', receiptOut('read', std, false) === 'read' && receiptOut('read', std, true) === 'delivered');
  check('"Read receipts in groups" on: they go in groups too', receiptOut('read', on, true) === 'read' && receiptOut('read', on, false) === 'read');
  check('read receipts off: none anywhere, whatever the group switch says', receiptOut('read', off, false) === 'delivered' && receiptOut('read', off, true) === 'delivered' && receiptOut('read', { read: false, groupRead: false }, true) === 'delivered');
  check('"delivered" goes as it is', [on, std, off].every((s) => receiptOut('delivered', s, true) === 'delivered' && receiptOut('delivered', s, false) === 'delivered'));
  check('"opened" (view once) always goes, in groups too', [on, std, off].every((s) => receiptOut('opened', s, true) === 'opened' && receiptOut('opened', s, false) === 'opened'));
  check('two-way: their "read" is shown exactly where mine is sent', [on, std, off].every((s) => [false, true].every((g) => readOn(s, g) === (receiptOut('read', s, g) === 'read'))));
  check('...so by default a group message of mine stops at delivered, a 1:1 one does not', !readOn(std, true) && readOn(std, false) && readOn(on, true) && !readOn(off, false));
}

// ---------- Receipts: how long they wait (group receipts ride along) ----------
{
  const T = 1_000_000;
  const P = A.pub;
  const Q = C.pub;
  check('a group receipt waits a minute, a 1:1 one 3 s', GROUP_RECEIPT_DELAY_MS === 60_000 && RECEIPT_DELAY_MS === 3000);
  check('"delivered" and "read" of a group message wait long', receiptDelay('delivered', true) === GROUP_RECEIPT_DELAY_MS && receiptDelay('read', true) === GROUP_RECEIPT_DELAY_MS);
  check('1:1 receipts wait 3 s', receiptDelay('delivered', false) === RECEIPT_DELAY_MS && receiptDelay('read', false) === RECEIPT_DELAY_MS);
  check('"opened" (view once) waits 3 s in any chat', receiptDelay('opened', true) === RECEIPT_DELAY_MS && receiptDelay('opened', false) === RECEIPT_DELAY_MS);
  const first = receiptDue(undefined, 'delivered', true, T);
  check('a new group batch is due a minute after its first receipt', first === T + GROUP_RECEIPT_DELAY_MS);
  check('more messages from the same author do not push it back: one receipt for the burst', receiptDue(first, 'delivered', true, T + 40_000) === first);
  check('"opened" in the same batch pulls it up to 3 s', receiptDue(first, 'opened', true, T + 1000) === T + 1000 + RECEIPT_DELAY_MS);
  check('a 1:1 batch is due after 3 s', receiptDue(undefined, 'read', false, T) === T + RECEIPT_DELAY_MS);
  check('a batch is kept per person, or per person and group', receiptPerson(P) === P && receiptPerson(`${P} ${GID}`) === P);

  const waiting: [string, number][] = [[`${P} ${GID}`, T + 60_000], [P, T + 3000], [`${Q} ${GID}`, T + 50_000]];
  const early = receiptsDue(waiting, T + 1000);
  check('nothing is due yet: the timer is set for the first one', early.people.length === 0 && early.wait === 2000);
  const at3 = receiptsDue(waiting, T + 3000);
  check('a due 1:1 batch takes the group batch for the same person along (one request)', at3.people.length === 1 && at3.people[0] === P);
  check('...and the other person waits on', at3.wait === 47_000);
  const at60 = receiptsDue(waiting, T + 60_000);
  check('everything due goes, nothing left to wait for', at60.people.length === 2 && at60.wait === null);
  check('nothing waiting: no timer', receiptsDue([], T).people.length === 0 && receiptsDue([], T).wait === null);
  check('a time too far away (the clock was set back) counts as due', receiptsDue([[P, T + GROUP_RECEIPT_DELAY_MS + 1]], T).people[0] === P && receiptsDue([[P, T + GROUP_RECEIPT_DELAY_MS]], T).people.length === 0);

  check('after a restart the wait goes on from where it was', restoredDue(T + 20_000, T + 5000) === T + 20_000);
  check('...and what was due while the app was closed leaves at once', receiptsDue([[P, restoredDue(T + 20_000, T + 90_000)]], T + 90_000).people[0] === P);
  check('a saved time is never later than a new receipt would be', restoredDue(T + 10 * GROUP_RECEIPT_DELAY_MS, T) === T + GROUP_RECEIPT_DELAY_MS);
  check('saved without a time: due now', restoredDue(undefined, T) === T && restoredDue('x', T) === T && restoredDue(NaN, T) === T);
}

console.log(failures === 0 ? '\nAll group chat checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
