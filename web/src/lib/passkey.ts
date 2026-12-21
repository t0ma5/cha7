// Passkey backup: the account key saved to a passkey (iCloud Keychain, Google
// Password Manager, 1Password, a security key), and contacts, groups and keys
// kept at the server as one sealed blob that any unlocked device refreshes.
// On a new device "Restore with passkey" brings the account back. Messages
// and photos are not part of it. The crypto is in passkeycrypto.ts, the
// server's part in worker/src/registry.ts (pk*). See DOCS "Passkey backup".
//
// The passkey belongs to this address (RP ID = location.hostname, like the
// app lock's): one saved on another address of the same server does not show
// up here.

import { DEVICE_NAMES_KEY, cleanDeviceNames, randomBytes, toB64url, fromB64url } from '@cha7/shared';
import { MEMBER_LABELS_KEY, parsePasskeyPayload, passkeyPayload, type Restored } from './backup.ts';
import { MY_INVITES_KEY, PkApiError, pkData, pkDel, pkGet, pkList, pkPut, type MyInvites } from './api.ts';
import { kvDel, kvGet, kvSet, kvUpdate, listContacts } from './db.ts';
import type { Identity } from './identity.ts';
import { loadChain } from './keys.ts';
import { heldForBackup } from './heldstore.ts';
import { holdAutoLock } from './lock.svelte.ts';
import { PK_PRF_INPUT, PkError, dataHash, makeWrap, openData, openMeta, openWrap, pkId, sealData, sealMeta, type PkMeta } from './passkeycrypto.ts';
import { bioError, bytesOf, deviceBound, forgetPasskey, passkeysHere, prfInput, prfMissing, prfOf } from './webauthn.ts';

// ---------- What this device remembers ----------

/** kv row. Sealed like every other row while the app lock is on. */
export const PASSKEY_KEY = 'passkeyBackup';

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

/** This device was just restored from a passkey: it knows there is one, and refreshes the data soon. */
export async function passkeyRestored(): Promise<void> {
  await kvSet(PASSKEY_KEY, { v: 1, n: 1, hash: '', at: 0, seen: 0 } satisfies PasskeyState);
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

/** Any failure as one short line. */
export function pkLine(e: unknown): string {
  if (e instanceof PkError) return e.why === 'version' ? NEWER : e.why === 'big' ? TOO_BIG : e.why === 'prf' ? NO_KEY : NO_OPEN;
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

async function buildData(me: Identity): Promise<{ json: string; hash: string }> {
  const chain = await loadChain();
  if (!chain) throw new Error('This device has no keys yet. Open cha7 on your other device once, then try again.');
  const json = passkeyPayload(me, {
    chain,
    contacts: await listContacts(),
    invites: (await kvGet<MyInvites>(MY_INVITES_KEY)) ?? undefined,
    labels: (await kvGet<Record<string, string>>(MEMBER_LABELS_KEY)) ?? undefined,
    devices: cleanDeviceNames(await kvGet<unknown>(DEVICE_NAMES_KEY)),
    held: await heldForBackup(),
  });
  return { json, hash: dataHash(json) };
}

/** What the server holds under `id`, opened with the passkey's key `prf`. Throws unless it is this very account's and all of it opens. */
function openBackup(prf: Uint8Array, got: { wrap: string; data: Uint8Array }, pub?: string): Restored {
  const w = openWrap(prf, got.wrap);
  if (pub !== undefined && w.pub !== pub) throw new PkError('account');
  return parsePasskeyPayload(openData(w.seed, w.pub, got.data), w.seed);
}

// ---------- Saving ----------

/**
 * Step 3: with the passkey's key in hand, the data blob and the wrap go to
 * the server, and then the whole restore is tried once (fetch, open the wrap,
 * open the data). Only if that works does the backup count. If anything
 * fails after the passkey was made, the wrap is removed again and the
 * password manager is told to forget the passkey.
 */
export async function pkSave(me: Identity, c: PkCreated, prf: Uint8Array): Promise<PasskeyState> {
  const { id, wrap } = makeWrap(prf, me.seed);
  try {
    const meta = sealMeta(me.seed, id, { label: c.label, host: location.hostname, cred: toB64url(c.cred), created: Date.now() });
    const { json, hash } = await buildData(me);
    let known = 0;
    let mine = hash;
    try {
      known = await pkData(me, sealData(me.seed, json), true);
    } catch (e) {
      // Another device of mine uploaded a moment ago: its copy is there and does as well.
      if (!(e instanceof PkApiError && e.status === 409)) throw e;
      mine = '';
    }
    await pkPut(me, id, wrap, meta);
    const got = await pkGet(id);
    if (!got) throw new Error('The server did not keep the backup.');
    openBackup(prf, got, me.pub);
    const now = Date.now();
    return await saveState({ v: 1, n: known + 1, hash: mine, at: now, seen: now });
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
  const list = await pkList(me);
  const rows = list.keys.map((k) => ({ id: k.id, at: k.at, meta: openMeta(me.seed, k.id, k.meta) }));
  if (!rows.length) {
    await kvDel(PASSKEY_KEY);
    return { rows, state: null };
  }
  const old = await loadPasskeyState();
  const state = await saveState(old ? { ...old, n: rows.length } : { v: 1, n: rows.length, hash: '', at: 0, seen: 0 });
  return { rows, state };
}

const credOf = (row: PkRow): { id: Uint8Array }[] => {
  const id = row.meta?.cred ? fromB64url(row.meta.cred) : null;
  return id && id.length ? [{ id }] : [];
};

/**
 * "Check passkey": the whole restore, tried with this passkey, and nothing
 * written anywhere. Catches a passkey that was deleted in the password
 * manager. MUST be called straight from a tap.
 */
export async function pkCheck(me: Identity, row: PkRow): Promise<void> {
  const prf = await ask(credOf(row));
  if (pkId(prf) !== row.id) throw new Error('That is a different passkey. Pick the one this line is for.');
  const got = await pkGet(row.id);
  if (!got) throw new Error('The server has no backup for this passkey any more.');
  openBackup(prf, got, me.pub);
}

/** Removes a saved passkey at the server and tells the password manager, where the browser can. */
export async function pkRemove(me: Identity, row: PkRow): Promise<void> {
  await pkDel(me, row.id);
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
    return openBackup(prf, got);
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
    const { json, hash } = await buildData(me);
    if (hash === s.hash && !force) {
      const { stale: _st, tried: _t, ...rest } = s;
      return await saveState({ ...rest, seen: now });
    }
    const n = await pkData(me, sealData(me.seed, json), false);
    return await saveState({ v: 1, n: Math.max(1, n), hash, at: now, seen: now });
  } catch (e) {
    const status = e instanceof PkApiError ? e.status : -1;
    // Every passkey was removed on another device: nothing to keep fresh any more.
    if (status === 410) {
      await kvDel(PASSKEY_KEY).catch(() => {});
      return null;
    }
    // Another device of mine uploaded a newer copy a moment ago.
    if (status === 409) {
      const { stale: _st, tried: _t, error: _e, ...rest } = s;
      return await saveState({ ...rest, at: now, seen: now }).catch(() => s);
    }
    // Offline, a busy server, a wrong clock, no keys on this device yet: these pass. The rest doesn't by itself.
    const passes = status === 0 || status === 401 || status === 429 || status >= 500 || (status === -1 && !(e instanceof PkError));
    const error = !passes || (s.at > 0 && now - s.at > TELL_AFTER_MS) ? pkLine(e) : s.error;
    return await saveState({ ...s, tried: now, ...(error ? { error } : {}) }).catch(() => s);
  }
}
