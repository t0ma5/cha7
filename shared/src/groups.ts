// Group chats: the signed group state and the rule for taking a new one.
//
// A group has no server side. Every message is sealed once per member with
// the same 1:1 envelopes as any chat (pairwise fan-out), so the server never
// learns which messages belong together or that a group exists. What makes a
// set of people a group is this state, signed by the group's owner and sent
// to every member inside an encrypted `gstate` payload.
//
// A group may have members on several servers that trust each other
// (federation step 3, shared/src/fed.ts). Then the state also says where each
// member lives: `homes`, one server KEY per member (a server is known by its
// key; its address may change). It is part of what the owner signs. A group
// whose members all live on one server has no `homes`, and is signed exactly
// as before.

import { canonical, MSG_ID_RE, PUBKEY_RE, SIG_RE } from './protocol.ts';
import { cleanName } from './membership.ts';

/** Signature context of a group state (its own, like every other signature). */
export const CTX_GROUP = 'cha7-group-v1';
/** Group id: 16 random bytes, base64url (22 chars; a public key has 43, so the two never mix). */
export const GROUP_ID_RE = MSG_ID_RE;
/** Most members a group can ever have, owner included (the admin's "Max group size" is at most this). */
export const MAX_GROUP_MEMBERS = 10;
/**
 * Most people a group can have, me included, for a voice call in it: every
 * two people in a call have their own connection (6 of them for 4 people),
 * and each device sends its voice once per other person.
 */
export const GROUP_CALL_MAX = 4;
/** People needed to create a group: the creator and two contacts. */
export const MIN_GROUP_CREATE = 3;
/** Most people one message can mention. */
export const MAX_MENTIONS = 10;
/** Highest version a group state can have. */
export const MAX_GROUP_VER = 2 ** 31;

export interface GroupState {
  /** 16 random bytes, base64url. */
  id: string;
  name: string;
  /** Account keys of the members, owner included, no duplicates. */
  members: string[];
  /** The member who may change the group (and hand it to another member). */
  owner: string;
  /** Rises by one with every change; a state is only taken if its `ver` is higher than the one held. */
  ver: number;
  /** Ed25519 by the owner who made this version (for a handover: the previous owner). */
  sig: string;
  /**
   * Only when the members live on more than one server: the public key of
   * each member's server, in the order of `members` (as many entries). Signed
   * with the rest.
   */
  homes?: string[];
}

export type UnsignedGroupState = Omit<GroupState, 'sig'>;

/**
 * Canonical, length-prefixed bytes of everything in the state (the member
 * count stops a name or member moving between fields). With `homes`: the
 * mark "h" and the servers' keys follow the members.
 */
export function groupSigningBytes(s: UnsignedGroupState): Uint8Array {
  return canonical(CTX_GROUP, [s.id, String(s.ver), s.owner, s.name, String(s.members.length), ...s.members, ...(s.homes ? ['h', ...s.homes] : [])]);
}

/** The key of the server `pub` lives on, as the group's state says ('' if the state names no servers, or not this member). */
export function groupHome(s: Pick<GroupState, 'members' | 'homes'> | undefined | null, pub: string): string {
  if (!s?.homes) return '';
  const i = s.members.indexOf(pub);
  return i >= 0 ? (s.homes[i] ?? '') : '';
}

/**
 * `homes` for a state, from each member's server key: left out (undefined)
 * when all members live on one server, so such a group is signed as it
 * always was.
 */
export function groupHomes(keys: readonly string[]): string[] | undefined {
  return new Set(keys).size > 1 ? [...keys] : undefined;
}

/** Strict shape check. Returns a clean copy or null (bad sizes, duplicates, an owner who isn't a member, an unclean name). */
export function parseGroupState(x: unknown): GroupState | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (typeof o.id !== 'string' || !GROUP_ID_RE.test(o.id)) return null;
  if (typeof o.name !== 'string' || o.name === '' || o.name.length > 200 || cleanName(o.name) !== o.name) return null;
  if (!Array.isArray(o.members) || o.members.length < 1 || o.members.length > MAX_GROUP_MEMBERS) return null;
  for (const m of o.members) if (typeof m !== 'string' || !PUBKEY_RE.test(m)) return null;
  const members = o.members as string[];
  if (new Set(members).size !== members.length) return null;
  if (typeof o.owner !== 'string' || !members.includes(o.owner)) return null;
  if (typeof o.ver !== 'number' || !Number.isSafeInteger(o.ver) || o.ver < 1 || o.ver > MAX_GROUP_VER) return null;
  if (typeof o.sig !== 'string' || !SIG_RE.test(o.sig)) return null;
  // Servers: one key per member, and more than one server (else the state would have none).
  if (o.homes !== undefined) {
    if (!Array.isArray(o.homes) || o.homes.length !== members.length) return null;
    for (const h of o.homes) if (typeof h !== 'string' || !PUBKEY_RE.test(h)) return null;
    if (new Set(o.homes as string[]).size < 2) return null;
  }
  return { id: o.id, name: o.name, members: [...members], owner: o.owner, ver: o.ver, sig: o.sig, ...(o.homes !== undefined ? { homes: [...(o.homes as string[])] } : {}) };
}

/** What a device holds of a group when a new state arrives. */
export interface HeldGroup {
  owner: string;
  ver: number;
  members: string[];
  /** I am no longer in it (I left, or was removed). */
  out?: boolean;
}

export type GroupVerdict =
  | { ok: true; /** I am not in the new member list: the chat becomes read-only. */ out: boolean }
  | { ok: false; why: 'id' | 'old' | 'sender' | 'signer' | 'notmember' };

/**
 * May this device take `next` as the group's state?
 *
 * - A group this device doesn't hold: signed by the `owner` it names, sent by
 *   that owner, and I am one of its members.
 * - A group it holds: a higher `ver`, signed by the owner this device knows
 *   and sent by them. (A handover is such a state: signed by the old owner,
 *   naming the new one.) If the owner changed and this device missed that
 *   state, `via` (the handover state, which the new owner sends along) bridges
 *   one step: `via` signed by the owner I know, `next` by the owner `via` names.
 * - A group I am out of (left or removed): either of the above; the first one
 *   then also needs a higher `ver` and an owner who was a member when I left.
 *
 * `sigOk(signer, state)` checks the Ed25519 signature over groupSigningBytes.
 */
export function judgeGroupState(o: {
  have?: HeldGroup;
  next: GroupState;
  via?: GroupState;
  me: string;
  /** Sender of the envelope the state came in. */
  from: string;
  sigOk: (signer: string, s: GroupState) => boolean;
}): GroupVerdict {
  const { have, next, via, me, from, sigOk } = o;
  const out = !next.members.includes(me);
  const fresh = (): GroupVerdict => {
    if (out) return { ok: false, why: 'notmember' };
    if (from !== next.owner) return { ok: false, why: 'sender' };
    if (!sigOk(next.owner, next)) return { ok: false, why: 'signer' };
    return { ok: true, out: false };
  };
  if (!have) return fresh();
  if (next.ver <= have.ver) return { ok: false, why: 'old' };
  if (from === have.owner) {
    if (sigOk(have.owner, next)) return { ok: true, out };
  } else if (
    via && via.id === next.id && via.ver > have.ver && via.ver < next.ver && via.owner === from && next.owner === from &&
    sigOk(have.owner, via) && sigOk(from, next)
  ) {
    return { ok: true, out };
  }
  // Out of the group, and whoever owns it now adds me again.
  if (have.out && have.members.includes(next.owner)) return fresh();
  return { ok: false, why: from === have.owner || from === next.owner ? 'signer' : 'sender' };
}

/** The mentions of a message that name members of its group (others are dropped), at most MAX_MENTIONS. */
export function validMentions(mentions: readonly string[] | undefined, members: readonly string[]): string[] {
  if (!mentions?.length) return [];
  const set = new Set(members);
  return [...new Set(mentions)].filter((p) => set.has(p)).slice(0, MAX_MENTIONS);
}
