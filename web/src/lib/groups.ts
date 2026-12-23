// Group chats, the pure part (no storage, no network): who is in a group,
// how far a message of mine got with each member, the lines the chat shows
// about the group itself, member names and colours, and @mentions.
//
// (Not to be confused with group.ts, which groups consecutive bubbles.)
//
// A group chat is stored like any chat: a row in `contacts` whose `pub` is the
// group id (22 characters; a contact's key has 43) and which carries `group`,
// and message rows whose `peer` is that id. See shared/src/groups.ts for the
// signed state and DOCS.md "Group chats".

import { GROUP_ID_RE, MAX_GROUP_MEMBERS, MAX_MENTIONS, type GroupState } from '@cha7/shared';
import type { ReceiptKind } from '@cha7/shared';
import type { Contact, GroupInfo, MemberState, Message, MessageStatus, SysLine } from './db.ts';
import { timerText } from './expire.ts';

export const isGroupId = (s: string | null | undefined): s is string => typeof s === 'string' && GROUP_ID_RE.test(s);

/** Everyone on the group's list: the signed list minus those who said they left since. Some may not have said yes yet. */
export function listedMembers(g: Pick<GroupInfo, 'members' | 'gone'>): string[] {
  return g.gone?.length ? g.members.filter((p) => !g.gone!.includes(p)) : g.members;
}

/** Members who are in the group: the list minus those who were added but haven't said yes yet. */
export function activeMembers(g: Pick<GroupInfo, 'members' | 'gone' | 'pending'>): string[] {
  const listed = listedMembers(g);
  return g.pending?.length ? listed.filter((p) => !g.pending!.includes(p)) : listed;
}

/** Everyone a message of mine goes to. */
export const otherMembers = (g: Pick<GroupInfo, 'members' | 'gone' | 'pending'>, me: string): string[] => activeMembers(g).filter((p) => p !== me);

/** At most this many early "yes" answers are kept per group. */
const MAX_EARLY = 10;

// ---------- A message of mine: one job per member ----------

/**
 * The members of `mem` that still count for a message's ticks and its
 * "Delivered N/M": those who are in the group now. Left out: whoever left or
 * was removed since (their receipts are dropped, so they would hold the ticks
 * back for ever), whoever is on the list again but hasn't said yes, and
 * whoever I blocked (my inbox drops their receipts). Returns `mem` itself if
 * everyone counts.
 */
export function countedMem(
  mem: Record<string, MemberState> | undefined,
  g: Pick<GroupInfo, 'members' | 'gone' | 'pending'> | undefined,
  blocked: (pub: string) => boolean = () => false,
): Record<string, MemberState> {
  const all = mem ?? {};
  if (!g) return all;
  const active = new Set(activeMembers(g));
  const keep = Object.entries(all).filter(([p]) => active.has(p) && !blocked(p));
  return keep.length === Object.keys(all).length ? all : Object.fromEntries(keep);
}

/**
 * The one status a group message of mine shows, from what is known per
 * member (pass the members who count: `countedMem`): `sending` only while no
 * copy has left yet; `failed` if none could be sent; `sent` as soon as one
 * copy has left; `delivered` / `read` once every member has / read it. A copy
 * that still waits (that member's inbox is busy or full, or they have no key
 * published) holds the ticks at `sent`, it never brings the clock back: the
 * message is out, and the others' copies are not held up by it. Members it
 * couldn't reach at all don't hold the ticks back (the bubble names them).
 */
export function groupStatus(mem: Record<string, MemberState> | undefined): MessageStatus {
  const all = Object.values(mem ?? {});
  if (!all.length) return 'sent';
  const reached = all.filter((m) => m.st === 'sent');
  const waiting = all.some((m) => m.st === 'sending');
  if (!reached.length) return waiting ? 'sending' : 'failed';
  if (waiting) return 'sent';
  if (reached.every((m) => m.r)) return 'read';
  if (reached.every((m) => m.d || m.r)) return 'delivered';
  return 'sent';
}

/** "Delivered 2/3 · Read 1/3" for the message menu (pass the members who count: `countedMem`). `showRead` false: my read receipts are off, so theirs aren't shown either. */
export function groupTally(mem: Record<string, MemberState> | undefined, showRead: boolean): string {
  const all = Object.values(mem ?? {});
  if (!all.length) return '';
  const d = all.filter((m) => m.d || m.r).length;
  const r = all.filter((m) => m.r).length;
  return showRead ? `Delivered ${d}/${all.length} · Read ${r}/${all.length}` : `Delivered ${d}/${all.length}`;
}

/** Members a message of mine couldn't be sent to. */
export const unreached = (mem: Record<string, MemberState> | undefined): string[] =>
  Object.entries(mem ?? {}).filter(([, m]) => m.st === 'failed').map(([p]) => p);

/** Members whose copy of a message of mine still waits to go out. */
export const waitingFor = (mem: Record<string, MemberState> | undefined): string[] =>
  Object.entries(mem ?? {}).filter(([, m]) => m.st === 'sending').map(([p]) => p);

/**
 * One member's copy of a group message of mine left (`sent`), was refused for
 * good (`failed`), or never goes (`null`: they left or were removed while it
 * waited, so they are no longer someone it went to). Returns the row to
 * write, or undefined if there is nothing to change. Must be applied to the
 * row as it is stored NOW (db.ts `updateMessage`, one transaction): applied
 * to a copy read earlier, it writes over whatever arrived in between, e.g.
 * the receipt of a member who already has their copy.
 */
export function memberCopy(
  row: Message | undefined, member: string, st: 'sent' | 'failed' | null,
  statusOf: (mem: Record<string, MemberState>) => MessageStatus = groupStatus,
): Message | undefined {
  const cur = row?.mem?.[member];
  if (!row?.mem || !cur) return undefined;
  const mem = { ...row.mem };
  // (Answered for good, either way: `tried`, "a request was started", says nothing more.)
  const { tried: _tried, ...kept } = cur;
  if (st === null) delete mem[member];
  // A receipt proves it arrived, whatever the answer to the request was.
  else mem[member] = { ...kept, st: st === 'failed' && (cur.d || cur.r) ? 'sent' : st };
  return { ...row, mem, status: statusOf(mem) };
}

/** A receipt from one member: only ever forward. Returns the same object if nothing changed. */
export function memberReceipt(
  mem: Record<string, MemberState> | undefined, from: string, kind: ReceiptKind, at: number,
): Record<string, MemberState> | undefined {
  const cur = mem?.[from];
  if (!mem || !cur) return mem; // not someone this message went to
  if (kind === 'opened' ? cur.o : kind === 'delivered' ? cur.d || cur.r : cur.r) return mem;
  // A receipt proves it arrived, whatever this device knew about the send.
  // ("Opened", for a view-once message, says nothing about "read": that follows the read-receipts setting.)
  const next: MemberState = { ...cur, st: 'sent', d: cur.d ?? at, ...(kind === 'read' ? { r: at } : {}), ...(kind === 'opened' ? { o: at } : {}) };
  return { ...mem, [from]: next };
}

// ---------- Names and colours ----------

const shortKey = (pub: string) => `${pub.slice(0, 6)}…${pub.slice(-4)}`;

/**
 * A member's name: mine for them if they are a contact (or wrote to me), else
 * the name they gave themselves (as their messages or the owner told it),
 * else a short key.
 */
export function memberName(pub: string, contact: Pick<Contact, 'alias' | 'name'> | undefined, g: Pick<GroupInfo, 'names'> | undefined): string {
  return contact?.alias || contact?.name || g?.names?.[pub] || shortKey(pub);
}

/** The name a member gave themselves, if known (what an @mention inserts, so every member's app recognises it). */
export function ownName(pub: string, contact: Pick<Contact, 'name'> | undefined, g: Pick<GroupInfo, 'names'> | undefined): string {
  return contact?.name || g?.names?.[pub] || '';
}

/** How many name colours there are (classes mc0 … mc7 in the chat). */
export const MEMBER_COLOURS = 8;

/** A stable colour number per member: the same on every device, whatever the group. */
export function memberColour(pub: string): number {
  let h = 0;
  for (let i = 0; i < pub.length; i++) h = (h * 31 + pub.charCodeAt(i)) >>> 0;
  return h % MEMBER_COLOURS;
}

// ---------- Lines about the group itself ----------

/** What a group looked like before a new state, as far as the lines need it. */
export interface GroupBefore {
  name: string;
  members: string[];
  owner: string;
  gone?: string[];
  out?: boolean;
}

/**
 * The lines a new state adds to the chat: who made the group, was invited or
 * removed, the new name, the new owner. (That someone joined is said when
 * their "yes" arrives, not here.)
 */
export function sysLines(old: GroupBefore | undefined, next: GroupState, me: string): SysLine[] {
  // A group I wasn't in: one line says it. Coming into one I was out of (or was invited to) is my own "yes".
  if (!old || old.out) {
    if (!next.members.includes(me)) return [];
    if (old) return [{ t: 'join', who: me }];
    return [next.ver === 1 ? { t: 'create', by: next.owner } : { t: 'add', who: me, by: next.owner }];
  }
  const lines: SysLine[] = [];
  if (old.name !== next.name) lines.push({ t: 'rename', name: next.name, by: old.owner });
  // Added after the group was made: they are asked first.
  for (const p of next.members) if (!old.members.includes(p)) lines.push({ t: 'invite', who: p, by: old.owner });
  // Someone who already said they left got their line then.
  for (const p of old.members) if (!next.members.includes(p) && !old.gone?.includes(p)) lines.push({ t: 'remove', who: p, by: old.owner });
  if (old.owner !== next.owner) lines.push({ t: 'owner', who: next.owner });
  return lines;
}

/**
 * Id of a line's row: made from the group's version and the line (not
 * random), so the same state taken twice, or on two devices, gives the same
 * rows. 22 characters like every message id.
 */
export function sysId(ver: number, tag: string): string {
  return `sys${ver.toString(36).padStart(7, '0').slice(-7)}${tag.replace(/[^A-Za-z0-9_-]/g, '').padEnd(12, '0').slice(0, 12)}`;
}

/** A line as text. `nameOf`: a member's name ("You" is put in here for my own key). */
export function sysText(s: SysLine, nameOf: (pub: string) => string, me: string): string {
  const who = s.who ? (s.who === me ? 'You' : nameOf(s.who)) : '';
  const by = s.by ? (s.by === me ? 'You' : nameOf(s.by)) : '';
  switch (s.t) {
    case 'create':
      return `${by} created the group`;
    case 'add':
      return s.who === me ? `${by} added you` : `${by} added ${who}`;
    case 'invite':
      return s.who === me ? `${by} invited you` : `${by} invited ${who}`;
    case 'join':
      return s.who === me ? 'You joined' : `${who} joined`;
    case 'remove':
      return s.who === me ? 'You were removed' : `${by} removed ${who}`;
    case 'leave':
      return s.who === me ? 'You left' : `${who} left`;
    case 'rename':
      return `${by} named the group “${s.name ?? ''}”`;
    case 'owner':
      return s.who === me ? 'You are now the owner' : `${who} is now the owner`;
    case 'timer':
      return timerText(by, s.ttl);
    case 'pin':
      return `${by} pinned a message`;
  }
}

/** A line without names, where there are none to hand (chat list, notifications). */
export function sysPreview(s: SysLine): string {
  return {
    create: 'Group created', add: 'Member added', invite: 'Member invited', join: 'Member joined', remove: 'Member removed',
    leave: 'Member left', rename: 'Group renamed', owner: 'New owner',
    timer: s.ttl ? 'Disappearing messages on' : 'Disappearing messages off',
    pin: 'Message pinned',
  }[s.t];
}

/** The row of a line. */
export function sysRow(gid: string, ver: number, tag: string, line: SysLine, ts: number): Message {
  return { peer: gid, id: sysId(ver, tag), out: false, kind: 'text', text: '', sys: line, ts, status: 'seen' };
}

/** Tag of the line "X joined" (with the group's version it is the row's id: the same on every device). */
export const joinTag = (who: string): string => `J${who.slice(0, 11)}`;

/**
 * Takes a (checked) state into the chat's row: the new member list, name and
 * owner, and the lines for the chat. `out`: I am not in it any more.
 * `pending`: who hasn't said yes yet, as the owner tells it (used only when
 * this device wasn't in the group before; otherwise it knows by itself).
 */
export function applyState(
  c: Contact | undefined,
  next: GroupState,
  o: { me: string; now: number; out: boolean; names?: Record<string, string>; pending?: string[]; hosts?: Record<string, string> },
): { contact: Contact; lines: SysLine[] } {
  const g = c?.group;
  // Who is on the list without having said yes: whoever this state adds (after
  // the group was made), and whoever was already waiting. A "yes" that came
  // before this state counts.
  const waits = (p: string) => p !== o.me && p !== next.owner && next.members.includes(p);
  const pending = g && !g.out
    ? next.members.filter((p) => waits(p) && (g.pending?.includes(p) || (!g.members.includes(p) && !g.early?.includes(p))))
    : (o.pending ?? []).filter(waits);
  const early = (g?.early ?? []).filter((p) => !next.members.includes(p));
  const lines = sysLines(c && g ? { name: c.name, members: g.members, owner: g.owner, gone: g.gone, out: !!g.out } : undefined, next, o.me);
  // Names I already hold win (they came from the members' own messages); the owner's fill the gaps.
  // Former members keep theirs, so "Ann removed Cat" still names Cat (bounded: oldest dropped).
  const names: Record<string, string> = { ...(g?.names ?? {}) };
  for (const p of next.members) {
    const n = names[p] || o.names?.[p];
    if (n) names[p] = n;
  }
  const keys = Object.keys(names);
  for (const p of keys.slice(0, Math.max(0, keys.length - 4 * MAX_GROUP_MEMBERS))) if (!next.members.includes(p)) delete names[p];
  // The state that made someone else owner is kept: the new owner sends it along (see judgeGroupState).
  const via = g && g.owner !== next.owner ? next : g?.owner === next.owner ? g.via : undefined;
  // Members on other servers: the servers' keys are part of the signed state. Their addresses are a hint:
  // what this device already holds wins (my own server told it), the owner's fill the gaps.
  const hosts = next.homes ? Object.fromEntries(next.homes.map((k) => [k, g?.hosts?.[k] ?? o.hosts?.[k] ?? '']).filter(([, h]) => h)) : {};
  const group: GroupInfo = {
    members: next.members, owner: next.owner, ver: next.ver, sig: next.sig,
    ...(next.homes ? { homes: next.homes, ...(Object.keys(hosts).length ? { hosts } : {}) } : {}),
    ...(pending.length && !o.out ? { pending } : {}),
    ...(early.length && !o.out ? { early } : {}),
    ...(Object.keys(names).length ? { names } : {}),
    // Removed, unless I had left myself. (A waiting invitation, or an ignored one, ends here either way.)
    ...(o.out ? { out: g?.out === 'left' ? ('left' as const) : ('removed' as const) } : {}),
    ...(g?.mentions && !o.out ? { mentions: g.mentions } : {}),
    ...(via ? { via } : {}),
  };
  const base: Contact = c ?? { pub: next.id, name: next.name, alias: '', status: 'accepted', added: o.now, lastTs: 0, lastText: '', lastOut: false, unread: 0 };
  const last = lines[lines.length - 1];
  return {
    contact: {
      ...base, name: next.name, status: 'accepted', group,
      ...(last ? { lastTs: Math.max(base.lastTs, o.now), lastText: sysPreview(last), lastOut: false } : {}),
    },
    lines,
  };
}

/**
 * My "yes" to a waiting invitation: its state is taken as if it had just
 * arrived, and the chat says "You joined". null if there is nothing to accept.
 */
export function acceptInvite(c: Contact, o: { me: string; now: number }): { contact: Contact; lines: SysLine[] } | null {
  const g = c.group;
  const inv = g?.invite;
  if (!g || !g.out || !inv || !inv.state.members.includes(o.me)) return null;
  const { invite: _i, declined: _d, ...rest } = g;
  return applyState({ ...c, group: rest }, inv.state, { me: o.me, now: o.now, out: false, names: inv.names, pending: inv.pending, hosts: inv.hosts });
}

/** A member said yes (or wrote to the group, which says the same): no longer pending. Returns the same row if they weren't. */
export function memberJoined(c: Contact, who: string): Contact {
  const g = c.group;
  if (!g?.pending?.includes(who)) return c;
  const { pending: _p, ...rest } = g;
  const pending = g.pending.filter((p) => p !== who);
  return { ...c, group: { ...rest, ...(pending.length ? { pending } : {}) } };
}

/** A "yes" from someone the list doesn't name (yet): kept, so the state that adds them finds it. */
export function earlyJoin(c: Contact, who: string): Contact {
  const g = c.group;
  if (!g || g.early?.includes(who)) return c;
  return { ...c, group: { ...g, early: [...(g.early ?? []), who].slice(-MAX_EARLY) } };
}

/** The state a group row holds, as it was signed. */
export function stateOf(c: Contact): GroupState | null {
  const g = c.group;
  return g ? { id: c.pub, name: c.name, members: g.members, owner: g.owner, ver: g.ver, sig: g.sig, ...(g.homes ? { homes: g.homes } : {}) } : null;
}

/**
 * The server a member of some group lives on, as the groups' signed states
 * say (for someone who is no contact of mine): its key, and its address if
 * known. Also from an invitation that waits, so my "yes" finds its way.
 * Null: no group names a server for them.
 */
export function memberHome(groups: readonly Pick<Contact, 'group'>[], pub: string): { key: string; host: string } | null {
  for (const c of groups) {
    const g = c.group;
    if (!g) continue;
    for (const s of [g.out ? undefined : g, g.invite ? { ...g.invite.state, hosts: g.invite.hosts } : undefined]) {
      if (!s?.homes) continue;
      const i = s.members.indexOf(pub);
      const key = i >= 0 ? s.homes[i] : '';
      if (key) return { key, host: s.hosts?.[key] ?? '' };
    }
  }
  return null;
}

// ---------- @mentions ----------

/**
 * Is the cursor in an @mention being typed? An "@" at the start of the text
 * or after a space, then up to 32 characters without a line break, up to the
 * cursor. Returns where the "@" is and what was typed after it.
 */
export function mentionQuery(text: string, caret: number): { start: number; q: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0 || (at > 0 && !/\s/.test(before[at - 1]))) return null;
  const q = before.slice(at + 1);
  if (q.length > 32 || /[\n\r@]/.test(q)) return null;
  return { start: at, q };
}

/** Members whose name starts with (or contains) what was typed, best first. */
export function mentionMatches<T extends { name: string }>(members: T[], q: string): T[] {
  const s = q.trim().toLowerCase();
  if (!s) return members;
  const starts = members.filter((m) => m.name.toLowerCase().startsWith(s));
  const has = members.filter((m) => !starts.includes(m) && m.name.toLowerCase().includes(s));
  return [...starts, ...has];
}

/** Puts "@Name " where the mention was being typed. Returns the new text and cursor. */
export function insertMention(text: string, start: number, caret: number, name: string): { text: string; caret: number } {
  const ins = `@${name} `;
  return { text: text.slice(0, start) + ins + text.slice(caret), caret: start + ins.length };
}

/**
 * The members a text mentions: those whose "@Name" (any of their names) is
 * in it, as mentionParts finds them (so "@Ann Lee" names Ann Lee, not Ann).
 * At most MAX_MENTIONS.
 */
export function mentionsIn(text: string, members: { pub: string; names: string[] }[]): string[] {
  if (!text.includes('@')) return [];
  const found = new Set(mentionParts(text, members.flatMap((m) => m.names)).filter((p) => p.mention).map((p) => p.text.slice(1)));
  return members.filter((m) => m.names.some((n) => found.has(n))).map((m) => m.pub).slice(0, MAX_MENTIONS);
}

/**
 * Splits a piece of text at the given "@Name" tokens, for highlighting.
 * Longest names first, so "@Ann Lee" isn't cut at "@Ann". A mention starts
 * the text or follows a space or an opening bracket or quote (not the "@" of
 * an e-mail address) and doesn't run on into a longer word ("@Bobby" is not Bo).
 */
export function mentionParts(text: string, names: string[]): { text: string; mention?: true }[] {
  const toks = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length).map((n) => `@${n}`);
  if (!toks.length || !text.includes('@')) return [{ text }];
  const out: { text: string; mention?: true }[] = [];
  let plain = '';
  let i = 0;
  while (i < text.length) {
    const opens = text[i] === '@' && (i === 0 || /[\s([{"'“‘]/.test(text[i - 1]));
    const tok = opens ? toks.find((t) => text.startsWith(t, i) && !/[\p{L}\p{N}_]/u.test(text[i + t.length] ?? ' ')) : undefined;
    if (!tok) {
      plain += text[i++];
      continue;
    }
    if (plain) out.push({ text: plain });
    plain = '';
    out.push({ text: tok, mention: true });
    i += tok.length;
  }
  if (plain) out.push({ text: plain });
  return out;
}
