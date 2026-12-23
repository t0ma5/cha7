// What one received message does to the bot's state. Pure (no network): it
// runs inside the state file's lock, on the newest state, so two cha7
// processes that both got the same envelope take it once.
//
// The bot is not a chat app. It keeps:
//  - messages from its OWNER's 1:1 chat (for `cha7 read` and `cha7 listen`);
//  - the groups its owner put it in (to send to them): the signed state,
//    judged by the same rules as the app (shared/src/groups.ts);
//  - the chats' disappearing-messages timers, so what it sends honours them.
// Everything else (other people's messages, group messages, receipts,
// reactions, calls, sync) is dropped. Nothing received is ever run from here.

import {
  blobKey,
  groupSigningBytes,
  isTtl,
  judgeGroupState,
  type GroupStatePayload,
  type Payload,
} from '@cha7/shared';
import { applyState, earlyJoin, listedMembers, memberJoined } from '../../web/src/lib/groups.ts';
import { verify } from '../../web/src/lib/identity.ts';
import type { BotState, OwnerMsg } from './state.ts';

export interface Item {
  id: string;
  from: string;
  /** The sender's clock. */
  ts: number;
  /** When the server got it. */
  at: number;
  /** null: decrypted, but a type this build doesn't know. */
  payload: Payload | null;
}

/** What has to happen outside the state file after a batch was taken. */
export interface Effects {
  /** Owner messages that arrived: a `delivered` receipt goes back. */
  delivered: string[];
  /** Files in my own inbox that the bot will never fetch: the server may let them go. */
  blobdone: { id: string; by: string }[];
  /** A group's members changed: my inbox must hear who is no stranger. */
  members: boolean;
  /** Something for `cha7 read` / `cha7 listen` arrived. */
  inbox: boolean;
  /** Something was queued for sending (a group "yes"). */
  outbox: boolean;
  /** Short lines for the log (no message text). */
  notes: string[];
}

export const noEffects = (): Effects => ({ delivered: [], blobdone: [], members: false, inbox: false, outbox: false, notes: [] });

const MAX_SEEN = 5000;
const SEEN_KEEP_MS = 40 * 86_400_000;
const MAX_INBOX = 500;
const KEEP_READ = 50;
const MAX_PEER_KEYS = 200;
const short = (pub: string) => pub.slice(0, 8);

export const seenKey = (from: string, id: string): string => `${id}.${from.slice(0, 8)}`;

const sigOk = (signer: string, s: Parameters<typeof groupSigningBytes>[0] & { sig: string }): boolean => verify(signer, s.sig, groupSigningBytes(s));

/** Takes one message. false: it was taken before (a duplicate). */
export function applyIncoming(d: BotState, me: string, m: Item, now: number, fx: Effects): boolean {
  const key = seenKey(m.from, m.id);
  if (d.seen[key]) return false;
  d.seen[key] = now;
  const p = m.payload;
  if (!p) {
    fx.notes.push(`dropped a message of an unknown type from ${short(m.from)}`);
    return true;
  }
  const owner = d.owner?.pub;
  const at = Math.min(m.at, now);

  if (p.t === 'text' || p.t === 'media' || p.t === 'contact' || p.t === 'loc') {
    // A file sent to my own inbox is never fetched: let the server delete it.
    if (p.t === 'media' && (!p.blob.at || p.blob.at === me)) fx.blobdone.push({ id: blobKey(p.blob), by: m.from });
    if (p.g !== undefined) {
      // Group messages are not read. A message from someone still "invited" counts as their yes, as in the app.
      const row = d.groups[p.g];
      if (row?.group && !row.group.out && listedMembers(row.group).includes(m.from)) d.groups[p.g] = memberJoined(row, m.from);
      return true;
    }
    if (m.from !== owner) {
      fx.notes.push(`ignored a message from ${short(m.from)} (not the owner)`);
      return true;
    }
    const exp = p.ttl ? Math.min(m.ts, now) + p.ttl * 1000 : undefined;
    if (exp !== undefined && exp <= now) return true; // a disappearing message past its time
    const base = { id: m.id, ts: m.ts, at, read: false, order: 'new' as const, ...(exp !== undefined ? { exp } : {}) };
    let msg: OwnerMsg;
    if (p.t === 'text') {
      // View once: the content is never written to the state file.
      msg = { ...base, kind: 'text', text: p.once ? '' : p.text, ...(p.once ? { once: true as const } : {}), ...(p.fwd ? { fwd: true as const } : {}) };
    } else if (p.t === 'media') {
      msg = {
        ...base, kind: 'file', text: p.once ? '' : (p.caption ?? ''), fname: p.fname ?? p.kind,
        ...(p.once ? { once: true as const } : {}), ...(p.fwd ? { fwd: true as const } : {}),
      };
    } else if (p.t === 'contact') msg = { ...base, kind: 'contact', text: p.cname, ...(p.fwd ? { fwd: true as const } : {}) };
    else msg = { ...base, kind: 'location', text: `${p.lat}, ${p.lon}` };
    d.inbox.push(msg);
    fx.delivered.push(m.id);
    fx.inbox = true;
    return true;
  }

  if (p.t === 'edit' || p.t === 'delete') {
    // The owner changed or took back a message the bot has not used yet.
    if (m.from !== owner || p.g !== undefined) return true;
    const i = d.inbox.findIndex((x) => x.id === p.id);
    if (i < 0 || d.inbox[i].order !== 'new' || d.inbox[i].read) return true;
    if (p.t === 'delete') d.inbox.splice(i, 1);
    else if (d.inbox[i].kind === 'text' && !d.inbox[i].once) d.inbox[i] = { ...d.inbox[i], text: p.text };
    return true;
  }

  if (p.t === 'timer') {
    if (!isTtl(p.ttl) && p.ttl !== 0) return true;
    let chat: string;
    if (p.g !== undefined) {
      const g = d.groups[p.g]?.group;
      if (!g || g.out || !listedMembers(g).includes(m.from)) return true;
      chat = p.g;
    } else if (m.from === owner) chat = m.from;
    else return true;
    const when = Math.min(p.at, now);
    if (when > (d.timers[chat]?.at ?? 0)) d.timers[chat] = { ttl: p.ttl, at: when };
    return true;
  }

  if (p.t === 'gstate') {
    groupState(d, me, m, p, now, fx);
    return true;
  }

  if (p.t === 'gjoin') {
    const row = d.groups[p.g];
    const g = row?.group;
    if (!row || !g || g.out || m.from === me) return true;
    if (!g.members.includes(m.from)) d.groups[p.g] = earlyJoin(row, m.from);
    else if (!g.gone?.includes(m.from)) d.groups[p.g] = memberJoined(row, m.from);
    return true;
  }

  if (p.t === 'gleave') {
    const row = d.groups[p.g];
    const g = row?.group;
    if (!row || !g || g.out || m.from === me || !listedMembers(g).includes(m.from)) return true;
    if (m.from === g.owner) return true; // an owner hands the group over first
    d.groups[p.g] = { ...row, group: { ...g, gone: [...(g.gone ?? []), m.from] } };
    return true;
  }

  // hello (the bot makes no invites), receipt, react, pin, avatar, sync, p2p, keys: nothing to do.
  return true;
}

/**
 * A group's signed state. The app asks its user before joining a group that
 * already existed; the bot has nobody to ask, so its rule is: it comes INTO a
 * group only when its owner sent the state (and, by judgeGroupState, owns and
 * signed the group). A group it is in then follows the usual rules.
 */
function groupState(d: BotState, me: string, m: Item, p: GroupStatePayload, now: number, fx: Effects): void {
  const next = p.state;
  const row = d.groups[next.id];
  const g = row?.group;
  const inIt = !!g && !g.out;
  if (!inIt && m.from !== d.owner?.pub) {
    fx.notes.push(`ignored a group invitation from ${short(m.from)} (not the owner)`);
    return;
  }
  const v = judgeGroupState({
    have: g ? { owner: g.owner, ver: g.ver, members: g.members, ...(g.out ? { out: true } : {}) } : undefined,
    next, via: p.via, me, from: m.from, sigOk,
  });
  if (!v.ok) return;
  const at = Math.min(m.at, now);
  if (v.out) {
    if (inIt) {
      d.groups[next.id] = applyState(row, next, { me, now: at, out: true }).contact;
      fx.members = true;
      fx.notes.push('removed from a group');
    }
    return;
  }
  const { contact } = applyState(row, next, { me, now: at, out: false, names: p.names, pending: p.pending });
  d.groups[next.id] = contact;
  for (const [pub, name] of Object.entries(contact.group?.names ?? {})) if (pub !== me && !d.contacts[pub]) d.contacts[pub] = name;
  fx.members = true;
  if (!inIt) {
    fx.notes.push('joined a group');
    // A group that existed before: every other member hears the bot's "yes" (a new group needs none).
    if (next.ver > 1) {
      for (const to of next.members) {
        if (to === me) continue;
        d.outbox.push({ id: newId(), ts: now, to, payload: { t: 'gjoin', g: next.id, ver: next.ver }, push: false, tries: 0 });
      }
      fx.outbox = true;
    }
  }
}

function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Keeps the state file small: old seen ids, read messages, expired ones. */
export function tidy(d: BotState, now: number): void {
  const seen = Object.entries(d.seen).filter(([, t]) => now - t < SEEN_KEEP_MS);
  if (seen.length !== Object.keys(d.seen).length || seen.length > MAX_SEEN) {
    seen.sort((a, b) => a[1] - b[1]);
    d.seen = Object.fromEntries(seen.slice(-MAX_SEEN));
  }
  const orders = Object.entries(d.orders).filter(([, t]) => now - t < SEEN_KEEP_MS);
  if (orders.length !== Object.keys(d.orders).length) d.orders = Object.fromEntries(orders.slice(-MAX_SEEN));
  let inbox = d.inbox.filter((x) => x.exp === undefined || x.exp > now);
  const read = inbox.filter((x) => x.read && x.order === 'done');
  if (read.length > KEEP_READ) {
    const drop = new Set(read.slice(0, read.length - KEEP_READ).map((x) => x.id));
    inbox = inbox.filter((x) => !drop.has(x.id));
  }
  if (inbox.length > MAX_INBOX) inbox = inbox.slice(-MAX_INBOX);
  if (inbox.length !== d.inbox.length) d.inbox = inbox;
  // Rotating keys of people who once wrote to the bot: only the owner's and group members' are ever needed again.
  const rk = Object.keys(d.kv).filter((k) => k.startsWith('rk:'));
  if (rk.length > MAX_PEER_KEYS) {
    const keep = new Set<string>(d.owner ? [d.owner.pub] : []);
    for (const g of Object.values(d.groups)) for (const p of g.group?.members ?? []) keep.add(p);
    for (const k of rk) if (!keep.has(k.slice(3))) delete d.kv[k];
  }
}
