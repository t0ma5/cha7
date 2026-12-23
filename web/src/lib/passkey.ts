// Passkey backup: the account key saved to a passkey (iCloud Keychain, Google
// Password Manager, 1Password, a security key), and contacts, groups and keys
// kept at the server as one sealed blob that any unlocked device refreshes.
// The chain of rotating keys is in that blob once per saved passkey, each
// copy sealed to keys only that passkey gives: a device refreshes them
// without the passkey (it knows the public halves), opening one takes it.
// On a new device "Restore with passkey" brings the account back. Messages
// and photos are not part of it. The crypto is in passkeycrypto.ts, the
// server's part in worker/src/registry.ts (pk*). See DOCS "Passkey backup".
//
// The passkey belongs to this address (RP ID = location.hostname, like the
// app lock's): one saved on another address of the same server does not show
// up here.

import { DEVICE_NAMES_KEY, PK_DATA_UNNAMED, cleanDeviceNames, fromUtf8, randomBytes, toB64url, fromB64url, utf8 } from '@cha7/shared';
import { MEMBER_LABELS_KEY, chainText, parsePasskeyPayload, passkeyPayload, type Restored } from './backup.ts';
import { MY_INVITES_KEY, PkApiError, pkData, pkDel, pkGet, pkList, pkPut, type MyInvites } from './api.ts';
import { kvDel, kvGet, kvSet, kvUpdate, listContacts } from './db.ts';
import type { Identity } from './identity.ts';
import { loadChain } from './keys.ts';
import { heldForBackup } from './heldstore.ts';
import { holdAutoLock } from './lock.svelte.ts';
import { PK_PRF_INPUT, PkError, dataHash, makeWrap, openChainFor, openData, openMeta, openWrap, pkBox, pkId, sealChainFor, sealData, sealMeta, type PkMeta } from './passkeycrypto.ts';
import { bioError, bytesOf, deviceBound, forgetPasskey, passkeysHere, prfInput, prfMissing, prfOf } from './webauthn.ts';

// ---------- What this device remembers ----------

/** kv row. Sealed like every other row while the app lock is on. */
export const PASSKEY_KEY = 'passkeyBackup';

/** A saved passkey as this device knows it, for sealing the chain to it. */
export interface PkTo {
  id: string;
  /** Its public box keys ('' none known). */
  box: string;
  /** Saved before the chain was sealed per passkey (its label opens and names no box keys): until it is used once, the chain stays in the blob as it is. */
  old?: true;
}

/** Box keys this device worked out from a passkey that was just used, still to be written into its label at the server. */
interface PkUp {
  id: string;
  wrap: string;
  box: string;
}

export interface PasskeyState {
  v: 1;
  /** Passkeys saved for this account, as last heard from the server. */
  n: number;
  /** Hash of the data last uploaded from this device ('' none yet). */
  hash: string;
  /** When the data at the server was last known to be fresh (uploaded here, or seen there). */
  at: number;
  /** When this device last looked whether an upload is due. */
  seen: number;
  /** The account's keys changed: upload at the next chance, not a day later. */
  stale?: boolean;
  /** When the last upload failed. */
  tried?: number;
  /** Why the backup is not being kept fresh (cleared by the next upload that works). */
  error?: string;
  /** The saved passkeys as last listed. None: list them before the next upload. */
  to?: PkTo[];
  /** Labels still to be given their box keys. */
  up?: PkUp[];
  /** An upload from here had every passkey with box keys: from then on this device never uploads the chain as it is again. */
  sealed?: true;
}

const isState = (x: unknown): x is PasskeyState => {
  const s = x as PasskeyState | null;
  return typeof s === 'object' && s !== null && s.v === 1 && typeof s.n === 'number' && typeof s.hash === 'string' && typeof s.at === 'number' && typeof s.seen === 'number';
};

export async function loadPasskeyState(): Promise<PasskeyState | null> {
  const s = await kvGet<unknown>(PASSKEY_KEY);
  return isState(s) && s.n > 0 ? s : null;
}

/** A passkey backup is on and its data is being kept fresh: the "No backup yet" reminder stays away. */
export const passkeyOk = (s: PasskeyState | null): boolean => !!s && s.n > 0 && !s.error;

async function saveState(s: PasskeyState): Promise<PasskeyState> {
  await kvSet(PASSKEY_KEY, s);
  return s;
}

/** The account's keys changed (a new chain of rotating keys): the data at the server is refreshed at the next chance. */
export async function passkeyStale(): Promise<void> {
  await kvUpdate<unknown>(PASSKEY_KEY, (s) => (isState(s) ? { ...s, stale: true } : s));
}

/** The passkey a restore was just made with: its box keys go into its label if they are not there yet. */
let restoredWith: PkUp | null = null;

/** This device was just restored from a passkey: it knows there is one, and refreshes the data soon. */
export async function passkeyRestored(): Promise<void> {
  const up = restoredWith;
  restoredWith = null;
  await kvSet(PASSKEY_KEY, { v: 1, n: 1, hash: '', at: 0, seen: 0, ...(up ? { up: [up] } : {}) } satisfies PasskeyState);
}

// ---------- Can it be offered here? ----------

export const passkeySupported = passkeysHere;

/** Why a passkey backup can't be offered here, or '' when it can be tried. Asked when the settings open, never in a tap. */
export async function passkeyProblem(): Promise<string> {
  if (!passkeysHere()) return 'This browser has no passkeys. Save a backup file instead.';
  if (await prfMissing()) return "This browser's passkeys can't keep a key for cha7. Save a backup file instead.";
  return '';
}

// ---------- Lines for the screen ----------

const NO_KEY = "This password manager can't keep a key for cha7.";
/**
 * Windows Hello passkeys stay on the PC: never a backup. On Windows the card
 * says so before the tap, and the browser is asked to offer the phone first.
 */
export const onWindows = (): boolean => deviceWord() === 'Windows';
/** What to pick in the Windows passkey dialog (its own words). */
export const WINDOWS_PICK = 'pick "iPhone, iPad or Android device" and scan the QR code with your phone';

/** A passkey that stays on this device was just made: refused, and what to do. */
function deviceOnly(): string {
  if (onWindows()) return `Windows Hello is not accepted: its passkey stays on this PC, so it is no backup. Nothing was saved. Save again and ${WINDOWS_PICK}. You can delete the unused "cha7 backup" in Windows Settings › Accounts › Passkeys.`;
  return 'This passkey stays on this device only, so it is no backup. Nothing was saved. Save again with a password manager that syncs, or a security key.';
}
/** That same passkey picked at Restore. */
function deviceOnlyRestore(): string {
  if (onWindows()) return 'This is a Windows Hello passkey: cha7 never accepts those as a backup, so there is none for it. Delete it in Windows Settings › Accounts › Passkeys, then restore with the passkey on your phone, or a backup file.';
  return 'This passkey stays on this device only: cha7 never accepts those as a backup, so there is none for it. Restore with another passkey, or a backup file.';
}
const NO_OPEN = "This backup doesn't open. It was changed, or it belongs to another passkey.";
const NEWER = 'This backup was made by a newer cha7. Update the app and try again.';
const TOO_BIG = 'Too many contacts and groups for a passkey backup. Use a backup file.';
const NO_CHAIN = 'This backup holds no keys for this passkey yet. Open cha7 on a device you still use, wait a minute, then try again.';

/** Any failure as one short line. */
export function pkLine(e: unknown): string {
  if (e instanceof PkError) return e.why === 'version' ? NEWER : e.why === 'big' ? TOO_BIG : e.why === 'prf' ? NO_KEY : e.why === 'chain' ? NO_CHAIN : NO_OPEN;
  return e instanceof Error && e.message ? e.message : 'That did not work. Try again.';
}

// ---------- The passkey itself ----------

/** A passkey that was just made. `prf` null: it has to be asked for its key once more (a second tap). */
export interface PkCreated {
  cred: Uint8Array;
  transports?: string[];
  prf: Uint8Array | null;
  /** Where it was saved from, for the list. */
  label: string;
}

function deviceWord(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Linux/.test(ua)) return 'Linux';
  return 'this device';
}

function labelOf(c: PublicKeyCredential, transports: string[] | undefined): string {
  if (c.authenticatorAttachment === 'cross-platform') return transports?.includes('hybrid') ? 'Phone, by QR code' : 'Security key';
  return `Saved on ${deviceWord()}`;
}

/**
 * Step 1 of saving: makes the passkey. MUST be called straight from a tap:
 * nothing is awaited before the browser's passkey call (Safari refuses it
 * otherwise). `name`: my name, so the password manager's list says whose
 * backup it is. `exclude`: passkeys already saved on this address (a
 * password manager that holds one of them says so instead of making a second).
 * Throws when this passkey can't be a backup; nothing is saved anywhere then.
 */
export async function pkCreate(name: string, exclude: Uint8Array[] = []): Promise<PkCreated> {
  holdAutoLock();
  const user = `cha7 backup · ${name}`.slice(0, 64);
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.create({
      publicKey: {
        rp: { id: location.hostname, name: 'cha7' },
        user: { id: randomBytes(16), name: user, displayName: user },
        challenge: randomBytes(32),
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        // Discoverable: a blank device must find it without knowing its id. No attachment: a security key or a phone by QR code may be used.
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: exclude.map((id) => ({ type: 'public-key' as const, id: id as Uint8Array<ArrayBuffer> })),
        attestation: 'none',
        timeout: 120_000,
        extensions: prfInput(PK_PRF_INPUT),
        // Windows: the phone (QR code) or a security key first, not Windows Hello (WebAuthn level 3 hints; ignored where unknown).
        ...(onWindows() ? { hints: ['hybrid', 'security-key'] } : {}),
      } as PublicKeyCredentialCreationOptions,
    })) as PublicKeyCredential | null;
  } catch (e) {
    if ((e as { name?: string } | null)?.name === 'InvalidStateError') throw new Error('This password manager already holds a cha7 backup passkey for this address.');
    throw bioError(e);
  }
  if (!c) throw new Error('No passkey was made.');
  const cred = new Uint8Array(c.rawId);
  const transports = (c.response as AuthenticatorAttestationResponse).getTransports?.();
  const nothing = (line: string) => {
    forgetPasskey(cred, location.hostname);
    return new Error(`${line} Nothing was saved.`);
  };
  if (deviceBound(c)) {
    // Windows Hello and the like keep it anyway (they don't hear forgetPasskey): say where to delete it.
    forgetPasskey(cred, location.hostname);
    throw new Error(deviceOnly());
  }
  const prf = prfOf(c);
  if (!prf.results?.first && !prf.enabled) throw nothing(NO_KEY);
  return { cred, ...(transports?.length ? { transports } : {}), prf: prf.results?.first ? bytesOf(prf.results.first) : null, label: labelOf(c, transports) };
}

/** Asks a passkey for its key. The browser call is the first thing that happens (see pkCreate). `creds` empty: the browser shows every passkey of this address. */
async function ask(creds: { id: Uint8Array; transports?: string[] }[]): Promise<Uint8Array> {
  return (await askFull(creds)).prf;
}

/** ask(), and whether the picked passkey stays on this device only. */
async function askFull(creds: { id: Uint8Array; transports?: string[] }[]): Promise<{ prf: Uint8Array; bound: boolean }> {
  holdAutoLock();
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.get({
      publicKey: {
        challenge: randomBytes(32),
        rpId: location.hostname,
        allowCredentials: creds.map((k) => ({ type: 'public-key' as const, id: k.id as Uint8Array<ArrayBuffer>, ...(k.transports?.length ? { transports: k.transports as AuthenticatorTransport[] } : {}) })),
        userVerification: 'required',
        timeout: 120_000,
        extensions: prfInput(PK_PRF_INPUT),
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw bioError(e);
  }
  const first = c ? prfOf(c).results?.first : undefined;
  if (!first) throw new Error("This passkey gave no key. It can't hold a cha7 backup.");
  const out = bytesOf(first);
  if (out.length < 32) throw new Error("This passkey gave no key. It can't hold a cha7 backup.");
  return { prf: out, bound: !!c && deviceBound(c) };
}

/** Step 2 (a second tap), where the new passkey gave no key when it was made. Returns its key. */
export async function pkConfirm(c: PkCreated): Promise<Uint8Array> {
  return ask([{ id: c.cred, transports: c.transports }]);
}

/** A passkey that was made but is not going to be used: the password manager is told, where the browser can. */
export function pkAbandon(c: PkCreated): void {
  forgetPasskey(c.cred, location.hostname);
}

// ---------- The data blob ----------

interface Built {
  /** The sealed blob to upload. */
  blob: Uint8Array<ArrayBuffer>;
  /** Hash of what is in it and whom it is sealed for (the sealing itself is random). */
  hash: string;
  ids: string[];
  /** Every passkey has box keys: the chain is in the blob as sealed copies only. */
  sealed: boolean;
}

/**
 * The data blob, with one copy of the chain sealed to each passkey in `to`.
 * `plainOk`: a passkey saved before box keys existed may still have the
 * chain as it is in the blob (false once this device saw every passkey with
 * box keys: it never goes back).
 */
async function buildData(me: Identity, to: PkTo[], plainOk: boolean): Promise<Built> {
  const chain = await loadChain();
  if (!chain) throw new Error('This device has no keys yet. Open cha7 on your other device once, then try again.');
  const extra = {
    chain,
    contacts: await listContacts(),
    invites: (await kvGet<MyInvites>(MY_INVITES_KEY)) ?? undefined,
    labels: (await kvGet<Record<string, string>>(MEMBER_LABELS_KEY)) ?? undefined,
    devices: cleanDeviceNames(await kvGet<unknown>(DEVICE_NAMES_KEY)),
    held: await heldForBackup(),
  };
  const plainToo = plainOk && to.some((r) => !r.box && r.old);
  const copies: Record<string, string> = {};
  const text = utf8(chainText(chain));
  for (const r of to) if (r.box) copies[r.id] = sealChainFor(r.box, me.pub, r.id, text);
  const whom = to.map((r) => `${r.id}:${r.box ? dataHash(r.box) : ''}`).sort().join(',');
  return {
    blob: sealData(me.seed, passkeyPayload(me, extra, copies, plainToo)),
    hash: dataHash(`${passkeyPayload(me, extra)}|${whom}|${plainToo ? 1 : 0}`),
    ids: to.map((r) => r.id),
    sealed: to.length > 0 && to.every((r) => !!r.box),
  };
}

/** What the server holds under `id`, opened with the passkey's key `prf`. Throws unless it is this very account's and all of it opens. */
function openBackup(prf: Uint8Array, got: { wrap: string; data: Uint8Array }, pub?: string): Restored {
  const w = openWrap(prf, got.wrap);
  if (pub !== undefined && w.pub !== pub) throw new PkError('account');
  return parsePasskeyPayload(openData(w.seed, w.pub, got.data), w.seed, (copies, plain) => {
    const copy = Object.hasOwn(copies, w.id) ? copies[w.id] : undefined;
    if (typeof copy !== 'string') {
      // A passkey saved before the chain was sealed per passkey: the blob still carries the chain as it is.
      if (plain) return null;
      throw new PkError('chain');
    }
    return fromUtf8(openChainFor(prf, w.pub, w.id, copy));
  });
}

/**
 * My saved passkeys from the server, for the list and for sealing. A label
 * that has no box keys gets them here if this device worked them out (`up`).
 * Box keys this device already knows for an id are kept whatever the label
 * says. A label that doesn't open is no passkey to seal for, old or new.
 */
async function listed(me: Identity, s: PasskeyState | null): Promise<{ rows: PkRow[]; to: PkTo[]; up: PkUp[] }> {
  const list = await pkList(me);
  const rows: PkRow[] = [];
  const to: PkTo[] = [];
  let up = s?.up ?? [];
  for (const k of list.keys) {
    let meta = openMeta(me.seed, k.id, k.meta);
    const mine = up.find((u) => u.id === k.id);
    if (meta && !meta.box && mine) {
      try {
        const next = { ...meta, box: mine.box };
        await pkPut(me, k.id, mine.wrap, sealMeta(me.seed, k.id, next));
        meta = next;
      } catch {
        // tried again with the next list
      }
    }
    if (mine && meta?.box) up = up.filter((u) => u.id !== k.id);
    const box = s?.to?.find((r) => r.id === k.id)?.box || meta?.box || '';
    rows.push({ id: k.id, at: k.at, meta });
    to.push({ id: k.id, box, ...(!box && meta ? { old: true as const } : {}) });
  }
  // What was worked out for a passkey that is no longer saved is dropped.
  up = up.filter((u) => list.keys.some((k) => k.id === u.id));
  return { rows, to, up };
}

const withList = (s: PasskeyState, to: PkTo[], up: PkUp[]): PasskeyState => {
  const { up: _u, to: _t, ...rest } = s;
  return { ...rest, n: to.length, to, ...(up.length ? { up } : {}) };
};

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------- Saving ----------

/**
 * Step 3: with the passkey's key in hand, the data blob (with a copy of the
 * chain sealed to the new passkey and to every other saved one) and the wrap
 * go to the server, and then the whole restore is tried once (fetch, open
 * the wrap, open the data and this passkey's copy of the chain). Only if
 * that works does the backup count. If anything fails after the passkey was
 * made, the wrap is removed again and the password manager is told to
 * forget the passkey.
 */
export async function pkSave(me: Identity, c: PkCreated, prf: Uint8Array): Promise<PasskeyState> {
  const { id, wrap } = makeWrap(prf, me.seed);
  try {
    const box = pkBox(prf);
    const meta = sealMeta(me.seed, id, { label: c.label, host: location.hostname, cred: toB64url(c.cred), created: Date.now(), box });
    const old = await loadPasskeyState();
    let have = await listed(me, old);
    const all = (): PkTo[] => [...have.to.filter((r) => r.id !== id), { id, box }];
    let to = all();
    let built = await buildData(me, to, !old?.sealed);
    for (let tries = 0; ; tries++) {
      try {
        await pkData(me, built.blob, true, built.ids);
        break;
      } catch (e) {
        // Another device of mine uploaded a moment ago, without a copy for this passkey: this one has to land after it.
        // Or it saved a passkey this device has not listed yet: listed again, sealed for that one too.
        if (!(e instanceof PkApiError && (e.status === 409 || e.status === PK_DATA_UNNAMED)) || tries >= 3) throw e;
        if (e.status === 409) await wait(1500);
        else {
          have = await listed(me, old);
          to = all();
          built = await buildData(me, to, !old?.sealed);
        }
      }
    }
    await pkPut(me, id, wrap, meta);
    const got = await pkGet(id);
    if (!got) throw new Error('The server did not keep the backup.');
    openBackup(prf, got, me.pub);
    const now = Date.now();
    return await saveState({ v: 1, n: to.length, hash: built.hash, at: now, seen: now, to, ...(have.up.length ? { up: have.up } : {}), ...(built.sealed || old?.sealed ? { sealed: true as const } : {}) });
  } catch (e) {
    void pkDel(me, id).catch(() => {});
    pkAbandon(c);
    throw new Error(`${pkLine(e)} Nothing was saved. Delete "cha7 backup" in your password manager.`);
  }
}

// ---------- The list, checking, removing ----------

export interface PkRow {
  id: string;
  /** When the server stored it. */
  at: number;
  /** Its label, or null when it doesn't open (not sealed by this account). */
  meta: PkMeta | null;
}

/** My saved passkeys, from the server. What this device remembers follows it (a passkey saved or removed on another device). */
export async function pkRows(me: Identity): Promise<{ rows: PkRow[]; state: PasskeyState | null }> {
  const old = await loadPasskeyState();
  const { rows, to, up } = await listed(me, old);
  if (!rows.length) {
    await kvDel(PASSKEY_KEY);
    return { rows, state: null };
  }
  const state = await saveState(withList(old ?? { v: 1, n: rows.length, hash: '', at: 0, seen: 0 }, to, up));
  return { rows, state };
}

const credOf = (row: PkRow): { id: Uint8Array }[] => {
  const id = row.meta?.cred ? fromB64url(row.meta.cred) : null;
  return id && id.length ? [{ id }] : [];
};

/**
 * "Check passkey": the whole restore, tried with this passkey. Catches a
 * passkey that was deleted in the password manager. Nothing is written,
 * except for a passkey whose label has no box keys yet (saved before the
 * chain was sealed per passkey) or that the stored data holds no copy of the
 * chain for: its box keys go into its label, the data is uploaded again with
 * a copy for it, and the restore is tried once more. MUST be called straight
 * from a tap.
 */
export async function pkCheck(me: Identity, row: PkRow): Promise<void> {
  const prf = await ask(credOf(row));
  if (pkId(prf) !== row.id) throw new Error('That is a different passkey. Pick the one this line is for.');
  const got = await pkGet(row.id);
  if (!got) throw new Error('The server has no backup for this passkey any more.');
  let missing = false;
  try {
    openBackup(prf, got, me.pub);
  } catch (e) {
    if (!(e instanceof PkError && e.why === 'chain')) throw e;
    missing = true;
  }
  if (!missing && row.meta?.box) return;
  const up: PkUp = { id: row.id, wrap: got.wrap, box: pkBox(prf) };
  await kvUpdate<unknown>(PASSKEY_KEY, (s) => (isState(s) ? { ...s, up: [...(s.up ?? []).filter((u) => u.id !== up.id), up], to: s.to?.map((r) => (r.id === up.id ? { id: r.id, box: up.box } : r)) } : s));
  const after = await runPasskeyRefresh(me, { force: true });
  if (!missing) return;
  if (after?.error) throw new Error(after.error);
  const again = await pkGet(row.id);
  if (!again) throw new Error('The server has no backup for this passkey any more.');
  openBackup(prf, again, me.pub);
}

/** Removes a saved passkey at the server and tells the password manager, where the browser can. The next upload leaves its copy of the chain out. */
export async function pkRemove(me: Identity, row: PkRow): Promise<void> {
  await pkDel(me, row.id);
  await kvUpdate<unknown>(PASSKEY_KEY, (s) => (isState(s) ? { ...s, stale: true, to: s.to?.filter((r) => r.id !== row.id) } : s)).catch(() => {});
  const cred = credOf(row)[0];
  if (cred && row.meta?.host) forgetPasskey(cred.id, row.meta.host);
}

// ---------- Restoring ----------

/**
 * "Restore with passkey" on a blank device: the browser shows this address's
 * passkeys, the picked one gives its key, and the account comes back from
 * what the server holds for it. MUST be called straight from a tap. Throws
 * with a line for the screen.
 */
export async function pkRestore(): Promise<Restored> {
  let prf: Uint8Array;
  let bound = false;
  try {
    ({ prf, bound } = await askFull([]));
  } catch (e) {
    const line = pkLine(e);
    // The browser doesn't say whether the list was empty or the person closed it.
    if (line.startsWith('Cancelled')) throw new Error('Cancelled, or no cha7 backup for this address. Use the address where you saved it, or a backup file.');
    throw e;
  }
  const got = await pkGet(pkId(prf));
  if (!got) {
    // A passkey that stays on this device was refused as a backup when it was made, but the device kept it.
    if (bound) throw new Error(deviceOnlyRestore());
    throw new Error('No cha7 backup for this passkey. Pick the one named "cha7 backup" (not "cha7 app lock"), or use a backup file.');
  }
  try {
    const r = openBackup(prf, got);
    // Its label gets the box keys at the first refresh, if it has none yet.
    restoredWith = { id: pkId(prf), wrap: got.wrap, box: pkBox(prf) };
    return r;
  } catch (e) {
    throw new Error(pkLine(e));
  }
}

// ---------- Keeping the data fresh ----------

const DAY_MS = 24 * 3600_000;
/** After a failed upload the next try waits this long. */
const RETRY_MS = 3600_000;
/** Failures that pass by themselves (offline, a busy server) are only told after this long without a fresh copy. */
const TELL_AFTER_MS = 7 * DAY_MS;

let running = false;

/**
 * Uploads the data blob again if a passkey backup is on and it is due: at
 * most once a day, and only when something in it changed (a contact, a
 * group, the chain of rotating keys, which moves on daily). `force`: now.
 * Cheap when not due (one read). Never throws. Returns what this device
 * remembers afterwards (null: no passkey backup).
 */
export async function runPasskeyRefresh(me: Identity, o: { force?: boolean } = {}): Promise<PasskeyState | null> {
  if (running) return loadPasskeyState().catch(() => null);
  running = true;
  try {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks) return await refreshOnce(me, !!o.force);
    return await locks.request('cha7-passkey-refresh', { ifAvailable: true }, (held) => (held ? refreshOnce(me, !!o.force) : loadPasskeyState()));
  } catch {
    return null;
  } finally {
    running = false;
  }
}

async function refreshOnce(me: Identity, force: boolean): Promise<PasskeyState | null> {
  const s = await loadPasskeyState();
  if (!s) return null;
  const now = Date.now();
  if (!force) {
    if (s.tried && s.tried <= now && now - s.tried < RETRY_MS) return s;
    const last = Math.max(s.at, s.seen);
    // (A clock that was set back counts as due.)
    if (!s.stale && last <= now + RETRY_MS && now - last < DAY_MS) return s;
  }
  try {
    let cur = s;
    // The passkeys to seal for: listed when this device has no list yet, or has box keys to hand in.
    const relist = async () => {
      const l = await listed(me, cur);
      if (!l.to.length) throw new PkApiError(410, 'No passkey is saved for this account.');
      cur = await saveState(withList(cur, l.to, l.up));
      return l.to;
    };
    let to = cur.to && !cur.up?.length ? cur.to : await relist();
    let built = await buildData(me, to, !cur.sealed);
    if (built.hash === cur.hash && !force) {
      const { stale: _st, tried: _t, ...rest } = cur;
      return await saveState({ ...rest, seen: now });
    }
    let n: number;
    try {
      n = await pkData(me, built.blob, false, built.ids);
    } catch (e) {
      // A passkey was saved on another device since this one last listed them.
      if (!(e instanceof PkApiError && e.status === PK_DATA_UNNAMED)) throw e;
      to = await relist();
      built = await buildData(me, to, !cur.sealed);
      n = await pkData(me, built.blob, false, built.ids);
    }
    return await saveState({ v: 1, n: Math.max(1, n), hash: built.hash, at: now, seen: now, to, ...(cur.up?.length ? { up: cur.up } : {}), ...(built.sealed || cur.sealed ? { sealed: true as const } : {}) });
  } catch (e) {
    const status = e instanceof PkApiError ? e.status : -1;
    // Every passkey was removed on another device: nothing to keep fresh any more.
    if (status === 410) {
      await kvDel(PASSKEY_KEY).catch(() => {});
      return null;
    }
    // Another device of mine uploaded a newer copy a moment ago.
    if (status === 409) {
      const { stale: _st, tried: _t, error: _e, ...rest } = (await loadPasskeyState().catch(() => null)) ?? s;
      return await saveState({ ...rest, at: now, seen: now }).catch(() => s);
    }
    // Offline, a busy server, a wrong clock, no keys on this device yet: these pass. The rest doesn't by itself.
    const passes = status === 0 || status === 401 || status === 429 || status >= 500 || (status === -1 && !(e instanceof PkError));
    const error = !passes || (s.at > 0 && now - s.at > TELL_AFTER_MS) ? pkLine(e) : s.error;
    const kept = (await loadPasskeyState().catch(() => null)) ?? s;
    return await saveState({ ...kept, tried: now, ...(error ? { error } : {}) }).catch(() => s);
  }
}
