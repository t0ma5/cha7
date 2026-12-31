// Passphrase-encrypted backup: identity, the chain of rotating keys, contacts
// (with block list), group chats and, optionally, chat history.
//
// The chain (see e2e.ts) is in the file as it was when the backup was made:
// a restore works out today's keys from it. So the file, with its passphrase,
// opens everything sealed to this account from about 40 days before its date
// on. Old backup files are worth deleting.
// scrypt (N=2^17, r=8, p=1) -> 32-byte key -> XChaCha20-Poly1305.
// The header (format, version, KDF params, salt) is authenticated as
// associated data, so it cannot be altered to weaken the KDF.

import { cleanUntil, muteFields, type MuteRow } from './mute.ts';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { FILE_MIME, HOST_RE, MAX_GROUP_MEMBERS, MAX_MENTIONS, PUBKEY_RE, canonB64url, canonical, cleanDeviceNames, cleanFileName, cleanName, type DeviceNames, fromB64url, fromUtf8, isAvatar, isTtl, parseCard, parseGroupState, parseLoc, randomBytes, reactionOf, toB64url, utf8 } from '@cha7/shared';
import type { StoredIdentity } from './identity.ts';
import type { Contact, GroupInfo, GroupInvite, MemberState, Message, SysLine } from './db.ts';
import type { Chain } from './e2e.ts';
import { packChain, unpackChain } from './keys.ts';
import { carryOnce, cleanOnce } from './once.ts';
import { groupStatus } from './groups.ts';
import { cleanHeld, type HeldPack } from './held.ts';

const FORMAT = 'cha7-backup';
/** v2: carries the chain of rotating keys. v1 files (account key only) are refused. */
const VERSION = 2;
const KDF = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1 } as const;
/** Refuse files asking for absurd work factors (a crafted file could freeze the tab). */
const MAX_N = 2 ** 20;
/** scrypt memory is about 128 * N * r bytes: cap at 256 MiB. */
const MAX_NR = 2 ** 21;

interface BackupFile {
  format: typeof FORMAT;
  v: number;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  nonce: string;
  ct: string;
}

export interface Payload {
  seed: string;
  /** The chain of rotating keys: oldest kept epoch and its chain key. */
  fs: { e: number; ck: string };
  name: string;
  cert: string;
  admin: boolean;
  created: number;
  /** Since Phase 5. Without them a restore would forget who is blocked. */
  contacts?: Contact[];
  /** Group chats (their rows, with the signed state). Optional: files from before group chats have none. */
  groups?: Contact[];
  messages?: Message[];
  /** Proofs of invites I made that weren't answered yet (so their "hello" is still recognised). */
  invites?: Record<string, number>;
  /** Admin only: names I gave members (key -> name), on my devices only. */
  labels?: Record<string, string>;
  /** The names of my devices (the ones they gave themselves and the ones I typed), like the names I gave contacts. */
  devices?: DeviceNames;
  /** My reminders and scheduled messages that still wait (lib/held.ts): the restored device shows them, and can put a reminder again. */
  held?: HeldPack;
}

export interface Restored {
  identity: StoredIdentity;
  chain: Chain;
  contacts: Contact[];
  groups: Contact[];
  messages: Message[];
  invites: Record<string, number>;
  labels: Record<string, string>;
  devices: DeviceNames;
  /** Checked and cleaned (lib/held.ts); none: undefined. */
  held?: HeldPack;
}

/** Where the admin's names for members are kept (this device, and backups). */
export const MEMBER_LABELS_KEY = 'memberLabels';

/** Only well-formed member names (43-char key -> cleaned name). */
export function validLabels(x: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof x !== 'object' || x === null) return out;
  for (const [k, v] of Object.entries(x as Record<string, unknown>).slice(0, 5000)) {
    const name = typeof v === 'string' ? cleanName(v) : '';
    if (/^[A-Za-z0-9_-]{43}$/.test(k) && name) out[k] = name;
  }
  return out;
}

/** Only well-formed invite proofs (43-char base64url -> expiry) that haven't expired. */
function validInvites(x: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof x !== 'object' || x === null) return out;
  const now = Date.now();
  for (const [k, v] of Object.entries(x as Record<string, unknown>).slice(0, 500)) {
    if (/^[A-Za-z0-9_-]{43}$/.test(k) && typeof v === 'number' && v > now) out[k] = v;
  }
  return out;
}

const COMMON = new Set([
  'password', 'password1', 'password123', '123456789012', 'qwertyuiop', 'qwertyuiopas',
  'iloveyou', 'letmein', 'welcome', 'admin', 'changeme', 'trustno1', 'passw0rd',
  'correcthorsebatterystaple', 'aaaaaaaaaaaa', 'abcdefghijkl', '111111111111',
]);

/** Returns a reason the passphrase is too weak, or null if it is acceptable. */
export function passphraseProblem(p: string, name = ''): string | null {
  const s = p.normalize('NFKC');
  if ([...s].length < 12) return 'Use at least 12 characters. A few random words work well.';
  const lower = s.toLowerCase().replace(/\s+/g, '');
  if (COMMON.has(lower)) return 'That passphrase is too common.';
  if (new Set(lower).size < 6) return 'Too repetitive. Mix more different characters or words.';
  if (name && lower.includes(name.toLowerCase().replace(/\s+/g, '')) && lower.length < name.length + 8)
    return "Don't build the passphrase around your name.";
  return null;
}

function headerBytes(f: Pick<BackupFile, 'v' | 'kdf'>): Uint8Array {
  const k = f.kdf;
  return canonical('cha7-backup-v2', [FORMAT, String(f.v), k.name, String(k.N), String(k.r), String(k.p), k.salt]);
}

function deriveKey(passphrase: string, salt: Uint8Array, N: number, r: number, p: number): Promise<Uint8Array> {
  return scryptAsync(utf8(passphrase.normalize('NFKC')), salt, { N, r, p, dkLen: 32, maxmem: 2 ** 31 });
}

/**
 * A backup key made from a passphrase once, with the salt it was made with:
 * what automatic backups keep instead of the passphrase (lib/autobackup.ts).
 * Files sealed with it open in "Restore" with that passphrase like any other.
 */
export interface BackupKey {
  /** 32 bytes: scrypt(passphrase, salt) with the parameters every new backup uses. */
  key: Uint8Array;
  /** The 16-byte salt, base64url (it goes into each file's header). */
  salt: string;
}

/** The slow step (scrypt, a few seconds) of making a backup, on its own. */
export async function deriveBackupKey(passphrase: string): Promise<BackupKey> {
  const salt = randomBytes(16);
  return { key: await deriveKey(passphrase, salt, KDF.N, KDF.r, KDF.p), salt: toB64url(salt) };
}

export interface BackupExtra {
  chain: Chain;
  contacts: Contact[];
  messages?: Message[];
  invites?: Record<string, number>;
  labels?: Record<string, string>;
  devices?: DeviceNames;
  held?: HeldPack;
}

export async function createBackup(id: StoredIdentity, passphrase: string, extra: BackupExtra): Promise<Blob> {
  return createBackupWithKey(id, await deriveBackupKey(passphrase), extra);
}

/** A backup file sealed with a key made earlier (a fresh nonce per file; the same format as createBackup's). */
export function createBackupWithKey(id: StoredIdentity, bk: BackupKey, extra: BackupExtra): Blob {
  const salt = fromB64url(bk.salt);
  if (bk.key.length !== 32 || !salt || salt.length !== 16) throw new Error('Bad backup key.');
  const key = bk.key;
  const nonce = randomBytes(24);
  const head = { v: VERSION, kdf: { ...KDF, salt: bk.salt } };
  const ct = xchacha20poly1305(key, nonce, headerBytes(head)).encrypt(utf8(JSON.stringify(buildPayload(id, extra))));
  const file: BackupFile = { format: FORMAT, ...head, nonce: toB64url(nonce), ct: toB64url(ct) };
  return new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
}

/** What a backup holds, before it is sealed: the account, its chain of rotating keys, contacts, group chats and (if given) chat history. */
export function buildPayload(id: StoredIdentity, extra: BackupExtra): Payload {
  return {
    seed: toB64url(id.seed),
    fs: packChain(extra.chain),
    name: id.name,
    cert: id.cert,
    admin: id.admin,
    created: id.created,
    // `extra.contacts` is the whole chat list: people and group chats go in apart.
    contacts: extra.contacts.filter((c) => !c.group),
    groups: extra.contacts.filter((c) => !!c.group),
    // A view-once message never goes into a backup with its content: only what it was.
    // A disappearing message that is past its time doesn't go in at all (one that
    // still has time does, with its time: a restore deletes it when it is due).
    messages: extra.messages?.filter((m) => m.exp === undefined || m.exp > Date.now()).map(carryOnce),
    invites: extra.invites,
    labels: extra.labels,
    devices: extra.devices && Object.keys(extra.devices).length ? extra.devices : undefined,
    held: extra.held,
  };
}

/**
 * An opened backup, checked and cleaned: every contact, group and message goes
 * through the same checks as one that arrives. `damaged`: what to say when
 * the account's own parts are missing.
 */
export function parsePayload(p: Payload, damaged = 'Backup file is damaged.'): Restored {
  if (typeof p !== 'object' || p === null) throw new Error(damaged);
  const seed = typeof p.seed === 'string' ? fromB64url(p.seed) : null;
  const chain = unpackChain(p.fs);
  if (!seed || seed.length !== 32 || typeof p.cert !== 'string' || !chain) throw new Error(damaged);
  const groups = cleanGroups(p.groups);
  return {
    chain,
    identity: {
      v: 1,
      seed,
      name: String(p.name ?? ''),
      cert: p.cert,
      admin: p.admin === true,
      created: Number(p.created) || Date.now(),
      backedUpAt: Date.now(),
    },
    contacts: cleanContacts(p.contacts),
    groups,
    messages: cleanMessages(p.messages, groups),
    invites: validInvites(p.invites),
    labels: validLabels(p.labels),
    devices: cleanDeviceNames(p.devices),
    held: cleanHeld(p.held),
  };
}

// ---------- Passkey backup (lib/passkeycrypto.ts): the data blob ----------

/** What a passkey backup's data blob holds: a backup without the seed (the passkey's wrap has it) and without messages. */
export type PasskeyPayload = Omit<Payload, 'seed' | 'messages' | 'fs'> & {
  /** The chain as it is. Only while a saved passkey has no box keys yet (one saved before the chain was sealed per passkey). */
  fs?: Payload['fs'];
  /** The chain, one sealed copy per passkey (wrap id -> passkeycrypto.ts `sealChainFor`). */
  fsFor?: Record<string, string>;
};

/** The chain as a copy of it is sealed (and as `fs` carries it): JSON text. */
export const chainText = (c: Chain): string => JSON.stringify(packChain(c));

/**
 * A chat's row as it goes into a passkey backup: no profile photo (size) and
 * nothing of the last message (content: its text, who sent it, its album;
 * the unread count goes with it).
 */
function leanRow(c: Contact): Contact {
  const { av: _av, lastText: _lt, lastOut: _lo, lastAl: _la, lastAlN: _ln, ...rest } = c;
  return { ...rest, lastText: '', unread: 0 };
}

/**
 * The data blob's JSON: the account (no seed), contacts, group chats, open
 * invites, member names. Never messages. The chain: with `copies` (wrap id
 * -> sealed copy) it goes in as those copies only, and as it is too only if
 * `plainToo` (a passkey without box keys is still saved). Without `copies`:
 * as it is (what the hash of the content is taken over; never uploaded).
 */
export function passkeyPayload(id: StoredIdentity, extra: Omit<BackupExtra, 'messages'>, copies?: Record<string, string>, plainToo = false): string {
  const { seed: _s, messages: _m, fs, ...rest } = buildPayload(id, { ...extra, messages: undefined });
  // Never messages: of the reminders only that they are set (no quote), and no scheduled message at all.
  const rem = rest.held?.rem?.map(({ q: _q, ...r }) => r);
  const lean: PasskeyPayload = {
    ...(copies ? { fsFor: copies, ...(plainToo ? { fs } : {}) } : { fs }),
    ...rest,
    contacts: rest.contacts?.map(leanRow),
    groups: rest.groups?.map(leanRow),
    held: rem?.length ? { rem } : undefined,
  };
  return JSON.stringify(lean);
}

/**
 * An opened data blob, with the seed its passkey gave: checked and cleaned
 * like a backup file. `openCopy`: opens this passkey's copy of the chain
 * (given all copies, returns chainText; null when there is none for it and
 * the blob carries the chain as it is, `plain`; throws otherwise).
 * Throws with a user-facing message.
 */
export function parsePasskeyPayload(json: string, seed: Uint8Array, openCopy?: (copies: Record<string, string>, plain: boolean) => string | null): Restored {
  const damaged = 'This passkey backup is damaged.';
  let p: PasskeyPayload;
  try {
    p = JSON.parse(json) as PasskeyPayload;
  } catch {
    throw new Error(damaged);
  }
  if (typeof p !== 'object' || p === null) throw new Error(damaged);
  // The chain sealed for the passkey in hand comes first; `openCopy` throws if there is none for it.
  let fs: unknown = p.fs;
  if (typeof p.fsFor === 'object' && p.fsFor !== null && !Array.isArray(p.fsFor) && openCopy) {
    const text = openCopy(p.fsFor, p.fs !== undefined);
    if (text !== null) {
      try {
        fs = JSON.parse(text);
      } catch {
        throw new Error(damaged);
      }
    }
  }
  const rows = (x: unknown) => (Array.isArray(x) ? (x as Contact[]).filter((c) => typeof c === 'object' && c !== null).map(leanRow) : undefined);
  const r = parsePayload({ ...p, fs: fs as Payload['fs'], seed: toB64url(seed), messages: undefined, contacts: rows(p.contacts), groups: rows(p.groups) }, damaged);
  // No backup file was saved by this: the reminder goes by the passkey instead.
  return { ...r, identity: { ...r.identity, backedUpAt: null } };
}

export function backupFileName(name: string): string {
  const safe = name.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 24) || 'me';
  const d = new Date().toISOString().slice(0, 10);
  return `cha7-backup-${safe}-${d}.json`;
}

/** Decrypts a backup file. Throws with a user-facing message. */
export async function restoreBackup(fileText: string, passphrase: string): Promise<Restored> {
  let f: BackupFile;
  try {
    f = JSON.parse(fileText) as BackupFile;
  } catch {
    throw new Error('That is not a cha7 backup file.');
  }
  const k = f?.kdf;
  if (f?.format === FORMAT && f.v === 1) throw new Error('This backup was made by an older cha7 and can no longer be restored.');
  if (f?.format !== FORMAT || f.v !== VERSION || k?.name !== 'scrypt') throw new Error('That is not a cha7 backup file.');
  if (
    !Number.isInteger(k.N) || k.N < 2 ** 14 || k.N > MAX_N || (k.N & (k.N - 1)) !== 0 ||
    !Number.isInteger(k.r) || k.r < 1 || k.r > 16 || !Number.isInteger(k.p) || k.p < 1 || k.p > 4 ||
    k.N * k.r > MAX_NR
  ) {
    throw new Error('Backup file has unsupported settings.');
  }
  const salt = fromB64url(k.salt);
  const nonce = fromB64url(f.nonce);
  const ct = fromB64url(f.ct);
  if (!salt || salt.length < 16 || !nonce || nonce.length !== 24 || !ct) throw new Error('Backup file is damaged.');

  const key = await deriveKey(passphrase, salt, k.N, k.r, k.p);
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(key, nonce, headerBytes(f)).decrypt(ct);
  } catch {
    throw new Error('Wrong passphrase, or the file was changed.');
  }
  return parsePayload(JSON.parse(fromUtf8(plain)) as Payload);
}

const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** Contacts from a backup or a device link: valid ones only, keys in their
 *  one canonical spelling, names cleaned like any other untrusted name. */
export function cleanContacts(list: unknown): Contact[] {
  if (!Array.isArray(list)) return [];
  return (list as Contact[])
    .filter(validContact)
    .map((c) => {
      const { ttl: _t, ttlAt: _ta, verified: _v, pinned: _p, archived: _a, pinMsg: _pm, pinMsgAt: _pa, av: _av, avSent: _as, avWait: _aw, avAsk: _aa, avTold: _at, muted: _m, mutedUntil: _mu, ...rest } = c;
      return { ...rest, pub: canonB64url(c.pub, 32) ?? c.pub, name: cleanName(c.name), alias: cleanName(c.alias), ...chatFlags(c), ...muteOf(c), ...(c.verified === true ? { verified: true } : {}), ...photoParts(c) };
    });
}

/**
 * The profile-photo parts of a contact's row (their photo; on the row of the
 * chat with myself, mine; and which of mine they were sent), checked like a
 * photo that arrives: one that doesn't pass is left out, the contact stays.
 */
function photoParts(c: Contact): Pick<Contact, 'av' | 'avSent' | 'avWait'> {
  const stamp = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
  const av = c.av as { at?: unknown; img?: unknown } | undefined;
  const at = typeof av === 'object' && av !== null ? stamp(av.at) : 0;
  const img = at && av!.img !== undefined ? (isAvatar(av!.img) ? av!.img : null) : undefined;
  const sent = stamp(c.avSent);
  return {
    ...(at && img !== null ? { av: { at, ...(img ? { img } : {}) } } : {}),
    ...(sent ? { avSent: sent } : {}),
    ...(c.avWait === true ? { avWait: true } : {}),
  };
}

/** Muted, and until when. */
const muteOf = (c: Contact): MuteRow => (c.muted === true ? muteFields(true, cleanUntil(c.mutedUntil)) : {});

/** What a chat's row carries on top of the contact or group: pin, archive, the disappearing-messages timer and the pinned message. Checked. */
function chatFlags(c: Contact): Pick<Contact, 'pinned' | 'archived' | 'ttl' | 'ttlAt' | 'pinMsg' | 'pinMsgAt'> {
  const stamp = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
  const at = stamp(c.ttlAt);
  const pinAt = stamp(c.pinMsgAt);
  const pm = c.pinMsg as { id?: unknown; by?: unknown } | undefined;
  const pin = pm && typeof pm === 'object' && typeof pm.id === 'string' && ID_RE.test(pm.id) && typeof pm.by === 'string' && KEY_RE.test(pm.by) ? { id: pm.id, by: pm.by } : null;
  return {
    ...(c.pinned === true ? { pinned: true } : {}),
    ...(c.archived === true ? { archived: true } : {}),
    ...(isTtl(c.ttl) ? { ttl: c.ttl } : {}),
    ...(at ? { ttlAt: at } : {}),
    ...(pin && pinAt ? { pinMsg: pin } : {}),
    ...(pinAt ? { pinMsgAt: pinAt } : {}),
  };
}

/** A reaction of a row as it comes back: the one emoji in its one spelling, or nothing (shared/src/emoji.ts). */
const reactOf = (x: unknown): string | undefined => reactionOf(x) ?? undefined;

/**
 * Group chats from a backup or a device link: only rows whose state is
 * well-formed (shared/src/groups.ts: sizes, no duplicates, an owner who is a
 * member, a clean name), with names cleaned and everything else reduced to
 * what a group row may hold. The signatures are not checked again here: the
 * file is my own, like the contact list in it.
 */
export function cleanGroups(list: unknown): Contact[] {
  if (!Array.isArray(list)) return [];
  const out: Contact[] = [];
  const seen = new Set<string>();
  for (const c of (list as Contact[]).slice(0, 2000)) {
    if (typeof c !== 'object' || c === null || typeof c.group !== 'object' || c.group === null) continue;
    const g = c.group as GroupInfo;
    const state = parseGroupState({ id: c.pub, name: typeof c.name === 'string' ? cleanName(c.name) : '', members: g.members, owner: g.owner, ver: g.ver, sig: g.sig, homes: g.homes });
    if (!state || seen.has(state.id)) continue;
    seen.add(state.id);
    const names: Record<string, string> = {};
    if (typeof g.names === 'object' && g.names !== null) {
      // Current and former members (former ones name the "removed" / "left" lines).
      for (const [p, n] of Object.entries(g.names as Record<string, unknown>).slice(0, 4 * MAX_GROUP_MEMBERS)) {
        if (PUBKEY_RE.test(p) && typeof n === 'string' && cleanName(n)) names[p] = cleanName(n);
      }
    }
    const gone = Array.isArray(g.gone) ? state.members.filter((p) => g.gone!.includes(p) && p !== state.owner) : [];
    const pending = Array.isArray(g.pending) ? state.members.filter((p) => g.pending!.includes(p) && p !== state.owner) : [];
    const early = Array.isArray(g.early) ? [...new Set(g.early.filter((p) => typeof p === 'string' && PUBKEY_RE.test(p) && !state.members.includes(p)))].slice(0, 10) : [];
    const via = g.via === undefined ? null : parseGroupState(g.via);
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0);
    const outOf = g.out === 'left' || g.out === 'removed' || g.out === 'invited' ? g.out : undefined;
    const invite = outOf ? cleanInvite(g.invite, state.id) : null;
    // A row that is only an invitation is nothing without it.
    if (outOf === 'invited' && !invite) continue;
    out.push({
      pub: state.id, name: state.name, alias: typeof c.alias === 'string' ? cleanName(c.alias) : '', status: 'accepted',
      added: num(c.added), lastTs: num(c.lastTs), lastText: typeof c.lastText === 'string' ? c.lastText.slice(0, 200) : '',
      lastOut: c.lastOut === true, unread: Math.floor(num(c.unread)),
      ...chatFlags(c),
      ...muteOf(c),
      group: {
        members: state.members, owner: state.owner, ver: state.ver, sig: state.sig,
        // Members on other servers: the servers' keys (signed with the state) and their addresses.
        ...(state.homes ? { homes: state.homes, ...cleanHosts(g.hosts, state.homes) } : {}),
        ...(gone.length ? { gone } : {}),
        ...(pending.length && !outOf ? { pending } : {}),
        ...(early.length && !outOf ? { early } : {}),
        ...(outOf ? { out: outOf } : {}),
        ...(invite ? { invite } : {}),
        ...(outOf && num(g.declined) ? { declined: Math.floor(num(g.declined)) } : {}),
        ...(Object.keys(names).length ? { names } : {}),
        ...(num(g.mentions) ? { mentions: Math.floor(num(g.mentions)) } : {}),
        ...(via && via.id === state.id ? { via } : {}),
      },
    });
  }
  return out;
}

/**
 * A waiting invitation back into a group, from a backup or a device link: its
 * state well-formed and of this group, the rest reduced to what it may hold.
 * (Like the group's own state, the signature was checked when it arrived.)
 */
/** The addresses kept with a group's servers (server key -> host): only for servers the state names, only real hosts. */
function cleanHosts(x: unknown, homes: string[]): { hosts?: Record<string, string> } {
  const hosts: Record<string, string> = {};
  if (typeof x === 'object' && x !== null) {
    for (const [k, v] of Object.entries(x as Record<string, unknown>).slice(0, 4 * MAX_GROUP_MEMBERS)) {
      if (homes.includes(k) && typeof v === 'string' && HOST_RE.test(v)) hosts[k] = v;
    }
  }
  return Object.keys(hosts).length ? { hosts } : {};
}

function cleanInvite(x: unknown, gid: string): GroupInvite | null {
  if (typeof x !== 'object' || x === null) return null;
  const i = x as GroupInvite;
  const state = parseGroupState(i.state);
  if (!state || state.id !== gid || typeof i.by !== 'string' || !PUBKEY_RE.test(i.by)) return null;
  const names: Record<string, string> = {};
  if (typeof i.names === 'object' && i.names !== null) {
    for (const [p, n] of Object.entries(i.names as Record<string, unknown>).slice(0, MAX_GROUP_MEMBERS)) {
      if (PUBKEY_RE.test(p) && typeof n === 'string' && cleanName(n)) names[p] = cleanName(n);
    }
  }
  const pending = Array.isArray(i.pending) ? state.members.filter((p) => i.pending!.includes(p) && p !== state.owner) : [];
  return {
    state, by: i.by, at: typeof i.at === 'number' && Number.isFinite(i.at) && i.at > 0 ? i.at : 0,
    ...(Object.keys(names).length ? { names } : {}),
    ...(pending.length ? { pending } : {}),
    ...(state.homes ? cleanHosts(i.hosts, state.homes) : {}),
  };
}

const SYS_KINDS = ['create', 'add', 'invite', 'join', 'remove', 'leave', 'rename', 'owner', 'timer', 'pin'];

/** A line about the chat itself, reduced to what it may hold. undefined: malformed. */
function cleanSys(s: unknown): SysLine | undefined {
  if (typeof s !== 'object' || s === null || !SYS_KINDS.includes((s as SysLine).t)) return undefined;
  const x = s as SysLine;
  const sys: SysLine = { t: x.t };
  if (typeof x.who === 'string' && KEY_RE.test(x.who)) sys.who = x.who;
  if (typeof x.by === 'string' && KEY_RE.test(x.by)) sys.by = x.by;
  if (typeof x.name === 'string') sys.name = cleanName(x.name);
  if (isTtl(x.ttl)) sys.ttl = x.ttl;
  return sys;
}

/** The group-chat parts of a message row, reduced to what they may hold (anything malformed is left out). */
function cleanGroupParts(m: Message): Pick<Message, 'from' | 'mentions' | 'mem' | 'reacts' | 'sys'> {
  const out: Pick<Message, 'from' | 'mentions' | 'mem' | 'reacts' | 'sys'> = {};
  if (typeof m.from === 'string' && KEY_RE.test(m.from)) out.from = m.from;
  if (Array.isArray(m.mentions)) {
    const list = [...new Set(m.mentions.filter((p) => typeof p === 'string' && KEY_RE.test(p)))].slice(0, MAX_MENTIONS);
    if (list.length) out.mentions = list;
  }
  if (typeof m.mem === 'object' && m.mem !== null) {
    const mem: Record<string, MemberState> = {};
    for (const [k, v] of Object.entries(m.mem).slice(0, MAX_GROUP_MEMBERS)) {
      if (!KEY_RE.test(k) || typeof v !== 'object' || v === null) continue;
      if (v.st !== 'sending' && v.st !== 'sent' && v.st !== 'failed') continue;
      mem[k] = { st: v.st, ...(typeof v.d === 'number' ? { d: v.d } : {}), ...(typeof v.r === 'number' ? { r: v.r } : {}), ...(typeof v.o === 'number' ? { o: v.o } : {}) };
    }
    out.mem = mem;
  }
  if (typeof m.reacts === 'object' && m.reacts !== null && !m.deleted) {
    const reacts: Record<string, string> = {};
    for (const [k, v] of Object.entries(m.reacts).slice(0, MAX_GROUP_MEMBERS)) {
      const e = reactOf(v);
      if (KEY_RE.test(k) && e) reacts[k] = e;
    }
    if (Object.keys(reacts).length) out.reacts = reacts;
  }
  const sys = cleanSys(m.sys);
  if (sys) out.sys = sys;
  return out;
}

/** When the receipts for a 1:1 message of mine came (Message.rc): only real times, only on my own message. */
function receiptTimesOf(m: Message): Pick<Message, 'rc'> {
  const rc = m.rc as { d?: unknown; r?: unknown } | undefined;
  if (!m.out || typeof rc !== 'object' || rc === null) return {};
  const stamp = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : undefined);
  const d = stamp(rc.d);
  const r = stamp(rc.r);
  return d || r ? { rc: { ...(d ? { d } : {}), ...(r ? { r } : {}) } } : {};
}

/** A message that was still on its way when the backup or link was made comes back as failed, with a retry button. */
export function unsentFailed(m: Message): Message {
  if (!m.out) return m;
  // (A view-once message among them can't be sent again from here: its content didn't come along.)
  if (!m.mem) return m.status === 'sending' ? { ...m, status: 'failed' } : m;
  // A group message: the copies that hadn't gone out. (The ones that had keep their state.) Its status
  // says "sending" only while no copy has left, so the copies are looked at, not the status.
  if (!Object.values(m.mem).some((v) => v.st === 'sending')) return m;
  const mem = Object.fromEntries(Object.entries(m.mem).map(([k, v]) => [k, v.st === 'sending' ? { ...v, st: 'failed' as const } : v]));
  return { ...m, mem, status: groupStatus(mem) };
}

/**
 * A photo, audio or file row from a backup or a device link: the file itself
 * never comes along, so the row says it isn't here (my other devices can be
 * asked for it), and a "removed from this device" mark of the old device is
 * not this one's.
 */
function cleanMediaMeta(media: NonNullable<Message['media']>): NonNullable<Message['media']> {
  const { removed, ...rest } = media;
  return rest.have || removed ? { ...rest, have: false, error: 'Not on this device' } : rest;
}

/** A shared file from a backup or a device link keeps the rules of a received
 *  one: no type a browser could act on, a clean name, nothing to show. */
function cleanFileMeta(media: NonNullable<Message['media']>): NonNullable<Message['media']> {
  const { w: _w, h: _h, dur: _d, thumb: _t, ...rest } = media;
  return { ...rest, mime: FILE_MIME, fname: cleanFileName(typeof media.fname === 'string' ? media.fname.slice(0, 1000) : '') };
}

/** A row's star as it comes back: the star only if it is one, the time of the choice only if it is a time (never one ahead of now). */
function starOf(m: Message, now: number): Pick<Message, 'starred' | 'starAt'> {
  const at = typeof m.starAt === 'number' && Number.isSafeInteger(m.starAt) && m.starAt > 0 ? Math.min(m.starAt, now) : undefined;
  return { ...(m.starred === true ? { starred: true } : {}), ...(at !== undefined ? { starAt: at } : {}) };
}

/** Messages from a backup or a device link: valid ones only, canonical peer
 *  keys, reactions only if they are one emoji (anything else is
 *  dropped from the message, as is a reaction on a deleted one), and shared
 *  files only as files to save. `groups`: the group chats that came along;
 *  a message of a group chat is kept only if its group did (and only there
 *  do the group parts of a row stay). A view-once message comes back
 *  without any content, whatever the file says (a row whose `once` part is
 *  malformed is dropped). */
export function cleanMessages(list: unknown, groups: Contact[] = []): Message[] {
  if (!Array.isArray(list)) return [];
  const gids = new Set(groups.map((g) => g.pub));
  const out: Message[] = [];
  const now = Date.now();
  for (const m of (list as Message[]).filter((x) => validMessage(x) && (KEY_RE.test(x.peer) || gids.has(x.peer)))) {
    // `rcv` (when this device got it) is the other device's own clock: not carried over.
    const { reactMe, reactThem, starred: _st, starAt: _sa, rcv: _rcv, from: _f, mentions: _mn, mem: _me, reacts: _rs, sys: _sy, once: _o, ttl: _tl, exp: _ex, al: _al, card: _cd, loc: _lc, rc: _rc, rmd: _rd, ...rest } = m;
    // A reminder that arrived (my notes): which message it is about, if that is well-formed. Only on a received row.
    const rd = m.rmd as { peer?: unknown; id?: unknown } | undefined;
    const rmd =
      !m.out && !m.deleted && typeof rd === 'object' && rd !== null && typeof rd.peer === 'string' && (KEY_RE.test(rd.peer) || ID_RE.test(rd.peer)) && typeof rd.id === 'string' && ID_RE.test(rd.id)
        ? { peer: rd.peer, id: rd.id }
        : undefined;
    // A shared contact or place: checked like a received one (a malformed one drops the row). An album id: kept if it is one.
    const card = m.card === undefined || m.deleted ? undefined : typeof m.card === 'object' && m.card !== null ? parseCard(m.card.pub, m.card.name, m.card.h, m.card.hk) : null;
    const loc = m.loc === undefined || m.deleted ? undefined : typeof m.loc === 'object' && m.loc !== null ? parseLoc(m.loc.lat, m.loc.lon, m.loc.acc) : null;
    if (card === null || loc === null || (card && loc)) continue;
    const al = typeof m.al === 'string' && ID_RE.test(m.al) && m.kind === 'image' && !m.once ? m.al : undefined;
    const once = m.once === undefined || m.deleted ? undefined : cleanOnce(m.once, m.out);
    if (once === null) continue;
    // A disappearing message: kept with its time, unless that has passed (or the row is malformed).
    if (m.exp !== undefined && (typeof m.exp !== 'number' || !Number.isFinite(m.exp) || m.exp <= now)) continue;
    // A 1:1 chat has two kinds of line: the disappearing-messages timer was changed, a message was pinned.
    const line = m.sys !== undefined && !gids.has(m.peer) ? cleanSys(m.sys) : undefined;
    if (m.sys !== undefined && !gids.has(m.peer) && line?.t !== 'timer' && line?.t !== 'pin') continue;
    const media = rest.media && typeof rest.media === 'object' ? cleanMediaMeta(rest.media) : undefined;
    const row: Message = {
      ...rest,
      ...(m.exp !== undefined ? { exp: m.exp, ...(isTtl(m.ttl) ? { ttl: m.ttl } : {}) } : {}),
      ...(gids.has(m.peer) ? cleanGroupParts(m) : line ? { sys: line } : {}),
      ...(media ? { media: media.kind === 'file' ? cleanFileMeta(media) : media } : {}),
      peer: canonB64url(m.peer, 32) ?? m.peer,
      ...(reactOf(reactMe) && !m.deleted ? { reactMe: reactOf(reactMe) } : {}),
      ...(reactOf(reactThem) && !m.deleted ? { reactThem: reactOf(reactThem) } : {}),
      ...(once ? { once } : {}),
      ...(al ? { al } : {}),
      ...(card ? { card } : {}),
      ...(loc ? { loc } : {}),
      ...(rmd ? { rmd } : {}),
      ...starOf(m, now),
      ...receiptTimesOf(m),
    };
    out.push(carryOnce(row));
  }
  return out;
}

export function validContact(c: Contact): boolean {
  return (
    typeof c === 'object' && c !== null && KEY_RE.test(c.pub) &&
    ['accepted', 'blocked', 'request'].includes(c.status) &&
    typeof c.name === 'string' && typeof c.alias === 'string'
  );
}

export function validMessage(m: Message): boolean {
  return (
    // `peer`: a contact's key, or a group chat's id.
    typeof m === 'object' && m !== null && (KEY_RE.test(m.peer) || ID_RE.test(m.peer)) && ID_RE.test(m.id) &&
    typeof m.text === 'string' && typeof m.ts === 'number' && typeof m.out === 'boolean'
  );
}
