// App lock: the record on this device, unlocking (PIN with the inbox's help,
// or a passkey), turning it on and off, the panic PIN, and locking again.
// The crypto is in lockcrypto.ts, the sealing of rows in db.ts, the server's
// part in worker/src/inbox.ts (handleLock). See DOCS "App lock".
//
// Locked means: the database key is nowhere. Locking is a page reload into
// the lock screen, so nothing decrypted survives in memory, and no part of
// the app (socket, timers, decryption) runs until the key is back.

import {
  LOCK_ID_RE,
  LOCK_PROOF_RE,
  LOCK_TOKEN_RE,
  MAX_PIN_DIGITS,
  MIN_PIN_DIGITS,
  fromB64url,
  lockSigningBytes,
  randomBytes,
  toB64url,
  type LockOpenResponse,
  type LockRequest,
  type LockSetResponse,
  type SignedLockRequest,
} from '@cha7/shared';
import { LOCK_DROP_KEY, LOCK_KEY, kvDel, kvGet, kvSet, kvUpdate, recryptAll, setDbKey, wipeLocal } from './db.ts';
import type { Identity } from './identity.ts';
import { HeldError, heldFetch, signedFetch } from './clock.ts';
import { bioError, bytesOf, forgetPasskey, prfInput, prfMissing, prfOf } from './webauthn.ts';
import { bioWrapKey, droppable, newDbKey, panicLocalHash, pinProof, pinStretch, pinWrapKey, sameBytes, unwrapDbKey, wrapDbKey } from './lockcrypto.ts';

/** The lock's record in kv "lock". Never sealed: it is what the lock screen reads. Nothing in it opens the data by itself. */
export interface LockRecord {
  v: 1;
  /** The lock's id at my inbox (random, per device; a new one with every PIN change). */
  id: string;
  /** The account key: where the inbox is (the stored identity is sealed while locked). */
  pub: string;
  /** scrypt salt of the PIN (and of the panic PIN's proof for the server). */
  salt: Uint8Array;
  /** The database key, wrapped for the PIN. */
  pinWrap: Uint8Array;
  /**
   * The unlock token: shown to the inbox with the next PIN, and replaced by
   * the one a right PIN is answered with. An older copy of this record holds
   * an older token, which the inbox no longer takes. Missing: a record from
   * before tokens (the next right PIN brings the first one).
   */
  tok?: string;
  /** Biometric unlock: the passkey's id, the PRF input, and the database key wrapped for its PRF output. */
  bio?: { cred: Uint8Array; salt: Uint8Array; wrap: Uint8Array; transports?: string[] };
  /** The panic PIN, to recognise it without the network: its own salt, and a hash of its slow hash. */
  panic?: { salt: Uint8Array; hash: Uint8Array };
  /** Lock after this long in the background, ms (0: right away). */
  after: number;
  /** Stored data is still being sealed (`on`) or opened (`off`): finished after the next unlock. */
  mig?: 'on' | 'off';
}

export const LOCK_AFTER: { ms: number; label: string }[] = [
  { ms: 0, label: 'Right away' },
  { ms: 60_000, label: 'After 1 minute' },
  { ms: 5 * 60_000, label: 'After 5 minutes' },
  { ms: 3600_000, label: 'After 1 hour' },
];
const DEFAULT_AFTER = 60_000;

/** What the settings and the header show (no key material in here). */
export const lock = $state({ on: false, after: DEFAULT_AFTER, bio: false, panic: false });

/** The record in use; null while the lock is off. A plain object: it goes into IndexedDB as it is. */
let cur: LockRecord | null = null;
/** The database key while unlocked (db.ts has its own reference for the rows). */
let key: Uint8Array | null = null;

function setCur(rec: LockRecord | null): void {
  cur = rec;
  lock.on = rec !== null;
  lock.after = rec?.after ?? DEFAULT_AFTER;
  lock.bio = !!rec?.bio;
  lock.panic = !!rec?.panic;
}

/** A copy of the record without one of its optional parts. */
function without(rec: LockRecord, part: 'bio' | 'panic' | 'mig'): LockRecord {
  const next = { ...rec };
  delete next[part];
  return next;
}

const isBytes = (x: unknown, n?: number): x is Uint8Array => x instanceof Uint8Array && (n === undefined || x.length === n);

/** The lock record, or null when the lock is off (or the record is not one this app wrote). */
export async function readLock(): Promise<LockRecord | null> {
  const r = await kvGet<LockRecord>(LOCK_KEY);
  if (!r || r.v !== 1 || typeof r.id !== 'string' || !LOCK_ID_RE.test(r.id) || typeof r.pub !== 'string') return null;
  if (!isBytes(r.salt) || !isBytes(r.pinWrap)) return null;
  // A token that isn't one is left out (the record itself still says the lock is on).
  if (r.tok !== undefined && (typeof r.tok !== 'string' || !LOCK_TOKEN_RE.test(r.tok))) {
    const { tok: _bad, ...rest } = r;
    return rest;
  }
  return r;
}

/**
 * Saves the record. The unlock token is never taken from this tab's memory:
 * another tab may have unlocked since (each PIN unlock replaces the token),
 * and writing an older one back would lock the PIN out for good. So the
 * token already stored for the same lock id stays, unless `tok` names a new
 * one (a new record at the inbox). One transaction, safe across tabs.
 */
const saveLock = async (rec: LockRecord, tok?: string): Promise<void> => {
  const saved = await kvUpdate<LockRecord>(
    LOCK_KEY,
    (old) => {
      const keep = tok ?? (old && old.id === rec.id ? old.tok : rec.tok);
      const next = { ...rec };
      if (keep) next.tok = keep;
      else delete next.tok;
      return next;
    },
    true,
  );
  setCur(saved);
};

/** The token an unlock was answered with replaces the stored one (same lock id only). Resolves once it is on the disk. */
const saveToken = (id: string, tok: string): Promise<LockRecord> =>
  kvUpdate<LockRecord>(
    LOCK_KEY,
    (old) => {
      if (!old || old.id !== id) throw new Error('lock record changed');
      return { ...old, tok };
    },
    true,
  );

/**
 * One unlock try at a time across this browser's tabs: the token is read,
 * shown and replaced as one step, so two tabs can't both show the same token
 * and then each save a different new one.
 */
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return locks ? (locks.request('cha7-lock-open', fn) as Promise<T>) : fn();
}

/** Digits only, 6 or more. Returns what is wrong with it, or ''. */
export function pinProblem(pin: string): string {
  if (!/^\d*$/.test(pin)) return 'Digits only.';
  if (pin.length < MIN_PIN_DIGITS) return `At least ${MIN_PIN_DIGITS} digits.`;
  if (pin.length > MAX_PIN_DIGITS) return `At most ${MAX_PIN_DIGITS} digits.`;
  return '';
}

// ---------- The inbox's part ----------

class Offline extends Error {
  constructor() {
    super('No connection. The PIN is checked with the server: connect to the internet and try again.');
  }
}

async function post(pub: string, body: LockRequest | ((ts: number) => LockRequest), timeoutMs = 15_000): Promise<Response> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  const req = (b: LockRequest) => ({
    url: `/inbox/${pub}/lock`,
    init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), cache: 'no-store' as const, signal: stop.signal },
  });
  try {
    // A signed change is built for the time it is signed with (lib/clock.ts); an unlock try carries no time.
    if (typeof body === 'function') return await signedFetch((ts) => req(body(ts)));
    const r = req(body);
    // (A person typed the PIN: one try a minute also while the server said to wait.)
    return await heldFetch(r.url, r.init, true);
  } catch (e) {
    if (e instanceof HeldError) throw e; // not sent: the message says until when
    throw new Offline();
  } finally {
    clearTimeout(timer);
  }
}

type Unsigned<T> = T extends unknown ? Omit<T, 'ts' | 'nonce' | 'sig'> : never;
type SignedRequest = SignedLockRequest;

/** A lock change, signed by the account key (only possible while unlocked). */
async function signedPost(me: Identity, r: Unsigned<SignedRequest>): Promise<Response> {
  const res = await post(me.pub, (ts) => {
    const full = { ...r, ts, nonce: toB64url(randomBytes(16)), sig: '' } as SignedRequest;
    full.sig = me.sign(lockSigningBytes(me.pub, full));
    return full;
  });
  if (res.status === 401) throw new Error("The server refused this device's signature. Check its date and time and try again.");
  if (res.status === 429) throw new Error((await res.text()) || 'Too many changes. Wait a minute and try again.');
  if (res.status === 409) throw new Error((await res.text()) || 'Not possible. Try again.');
  if (!res.ok) throw new Error(`Server error (${res.status}). Try again.`);
  return res;
}

/** Registers a new lock record at my inbox; the answer is the inbox's half of the key and the record's first unlock token. */
async function registerLock(me: Identity, device: string, id: string, proof: string, from: string | null): Promise<{ s: Uint8Array; tok: string }> {
  const res = await signedPost(me, { op: 'set', id, proof, panic: null, from, device });
  const ans = (await res.json()) as Partial<LockSetResponse>;
  const s = fromB64url(ans.s ?? '');
  if (!s || s.length !== 32 || typeof ans.tok !== 'string' || !LOCK_TOKEN_RE.test(ans.tok)) throw new Error('The server answered with something unexpected. Try again.');
  return { s, tok: ans.tok };
}

/**
 * Lock records this device no longer uses (a changed PIN, a removed lock) are
 * deleted at the inbox. Asked again on every start until the inbox said yes:
 * the first try may have been made offline.
 *
 * The record this device uses now is never deleted, whatever the list says:
 * without it the PIN opens nothing. It is read from storage (another tab may
 * have changed the PIN since this one loaded), and such an id leaves the list.
 */
export async function dropOldLocks(me: Identity): Promise<void> {
  const queued = (await kvGet<string[]>(LOCK_DROP_KEY)) ?? [];
  if (!queued.length) return;
  let stored: LockRecord | null;
  try {
    stored = await readLock();
  } catch {
    return; // not known which record is in use: nothing is deleted now
  }
  const ids = droppable(queued, [stored?.id, cur?.id]);
  if (ids.length < queued.length) await kvUpdate<string[]>(LOCK_DROP_KEY, (l) => (l ?? []).filter((x) => ids.includes(x) || !queued.includes(x)));
  for (const id of ids) {
    try {
      await signedPost(me, { op: 'del', id });
    } catch {
      return; // later
    }
    await kvUpdate<string[]>(LOCK_DROP_KEY, (l) => (l ?? []).filter((x) => x !== id));
  }
  if (ids.length) await kvDel(LOCK_DROP_KEY).catch(() => {});
}
const queueDrop = (id: string) => kvUpdate<string[]>(LOCK_DROP_KEY, (l) => [...new Set([...(l ?? []), id])]);

// ---------- Tabs ----------

const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('cha7-lock');
/** Every other tab of the app reloads: into the lock screen, or out of it. */
export const reloadOthers = () => channel?.postMessage('reload');
/** Called once at start: this tab follows when another one locks, wipes or changes the lock. */
export function followOtherTabs(): void {
  if (channel) channel.onmessage = () => location.reload();
}

// What must be on the disk before this tab locks: text that is being typed
// and kept as a draft (a note's page). Locking is a reload, and a reload does
// not wait for a write that has only just been asked for.
const beforeLockFns = new Set<() => unknown>();
/** `fn` (it may return a promise) runs right before this tab locks; the lock waits a moment for it, never long. Returns how to take it back. */
export function beforeLock(fn: () => unknown): () => void {
  beforeLockFns.add(fn);
  return () => void beforeLockFns.delete(fn);
}
const LOCK_WAIT_MS = 400;
let leaving = false;
/** Reloads into the lock screen (`all`: every tab). Nothing to save first: at once, as always. */
function lockTab(all: boolean): void {
  const go = () => {
    if (all) reloadOthers();
    location.reload();
  };
  if (!beforeLockFns.size) return go();
  if (leaving) return;
  leaving = true;
  const saved = Promise.allSettled([...beforeLockFns].map((fn) => Promise.resolve().then(fn)));
  void Promise.race([saved, new Promise((r) => setTimeout(r, LOCK_WAIT_MS))]).then(go);
}

/** Locks every tab now. */
export function lockNow(): void {
  if (!cur) return;
  lockTab(true);
}

// ---------- Unlocking ----------

function opened(rec: LockRecord, dk: Uint8Array): void {
  key = dk;
  // While the lock is being removed new rows are written plain; sealed ones still open.
  setDbKey(dk, rec.mig !== 'off');
  setCur(rec);
}

/** `stale`: the inbox no longer takes this copy's unlock token, so the PIN wasn't looked at (the try was counted). */
export type PinResult = { r: 'ok' } | { r: 'wrong'; left: number } | { r: 'stale'; left: number } | { r: 'gone' };

/**
 * Tries a PIN. The inbox decides: it gives its half of the key for the right
 * one and counts the wrong ones. The panic PIN wipes this device (and never
 * returns): it is recognised HERE, by the hash this device keeps, so it works
 * without a network, and only so: the inbox saying "wiped" deletes nothing
 * (a server must not be able to wipe a device by its answer alone).
 *
 * With the PIN goes the unlock token, read from storage right now (another
 * tab may have replaced it since this one loaded). A right PIN is answered
 * with a new one. It is saved first (and waited for until it is on the
 * disk), and only then is the inbox told that the old one can go (`ack`): if
 * the page dies in between, the old token still works. A lost `ack` does no
 * harm either: showing the new token next time says the same.
 */
export async function unlockWithPin(rec: LockRecord, pin: string): Promise<PinResult> {
  const p = await pinStretch(pin, rec.salt);
  const panic = !!rec.panic && sameBytes(panicLocalHash(await pinStretch(pin, rec.panic.salt)), rec.panic.hash);
  const { ans, failure } = await oneAtATime(async (): Promise<{ ans: LockOpenResponse | null; failure: unknown }> => {
    let ans: LockOpenResponse | null = null;
    let failure: unknown = null;
    try {
      const now = await readLock().catch(() => null);
      const tok = (now && now.id === rec.id ? now.tok : rec.tok) ?? null;
      // The panic PIN is sent too: the inbox then forgets this device. It doesn't wait long for it.
      const res = await post(rec.pub, { op: 'open', id: rec.id, proof: pinProof(p), tok }, panic ? 6_000 : 15_000);
      if (res.status === 429) failure = new Error('Too many tries. Wait a minute.');
      else if (!res.ok) failure = new Error(`Server error (${res.status}). Try again.`);
      else ans = (await res.json()) as LockOpenResponse;
    } catch (e) {
      failure = e;
    }
    if (panic || ans?.r !== 'ok' || typeof ans.next !== 'string' || !LOCK_TOKEN_RE.test(ans.next)) return { ans, failure };
    const next = ans.next;
    try {
      await saveToken(rec.id, next);
    } catch {
      return { ans, failure }; // not saved: the old token stays good, nothing to tell the inbox
    }
    void post(rec.pub, { op: 'ack', id: rec.id, tok: next }).catch(() => {});
    return { ans, failure };
  });
  if (panic) {
    await wipeDevice();
    return new Promise<PinResult>(() => {}); // the page is leaving
  }
  if (!ans) throw failure ?? new Offline();
  // "Wiped" for a PIN this device doesn't know as its panic PIN: not believed.
  // If true, the inbox has dropped the record, which is what "gone" says.
  if (ans.r === 'wiped') return { r: 'gone' };
  if (ans.r === 'ok') {
    const s = fromB64url(ans.s);
    const dk = s && s.length === 32 ? unwrapDbKey(pinWrapKey(p, s), 'pin', rec.id, rec.pinWrap) : null;
    if (!dk) throw new Error("This device's lock record doesn't match the server's. Unlock with biometrics, or delete the data on this device.");
    opened(rec, dk);
    return { r: 'ok' };
  }
  if (ans.r === 'wrong' || ans.r === 'stale') return { r: ans.r, left: Math.max(0, Number(ans.left) || 0) };
  return { r: 'gone' };
}

/**
 * Everything on this device goes, keys included, and the app starts as on a
 * fresh install. Nothing is kept that says so.
 */
export async function wipeDevice(): Promise<void> {
  await wipeLocal().catch(() => {});
  reloadOthers();
  location.replace('/');
}

// ---------- Biometric (a passkey with the PRF extension) ----------

// (The parts shared with the passkey backup are in webauthn.ts.)

/** Why biometric unlock can't be offered here, or '' when it can be tried. Asked when the settings open, never in a tap. */
export async function bioProblem(): Promise<string> {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials?.create) return "This browser has no passkeys, so it can't unlock with Face ID or a fingerprint.";
  if (await prfMissing()) return "This browser's passkeys can't hold a key for the lock (no PRF extension), so only the PIN unlocks here.";
  return '';
}

/** Does this device have its own screen lock for passkeys (Face ID, fingerprint, Windows Hello)? */
export async function hasPlatformAuth(): Promise<boolean> {
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/** A passkey that was made but still has to be asked for its key once (some platforms only answer on use). */
export interface BioPending {
  cred: Uint8Array;
  salt: Uint8Array;
  transports?: string[];
}

/**
 * Step 1 of turning biometric unlock on: makes the passkey. MUST be called
 * straight from a tap: nothing is awaited before the browser's passkey call
 * (Safari refuses it otherwise). Returns 'done', or what step 2 needs (a
 * second tap), or throws when this device's passkeys can't do it.
 */
export async function bioCreate(platform: boolean): Promise<'done' | BioPending> {
  const salt = randomBytes(32);
  holdAutoLock();
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.create({
      publicKey: {
        rp: { id: location.hostname, name: 'cha7' },
        user: { id: randomBytes(16), name: 'cha7 app lock', displayName: 'cha7 app lock' },
        challenge: randomBytes(32),
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required', ...(platform ? { authenticatorAttachment: 'platform' as const } : {}) },
        attestation: 'none',
        timeout: 120_000,
        extensions: prfInput(salt),
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw bioError(e);
  }
  if (!c) throw new Error('No passkey was made.');
  const prf = prfOf(c);
  const cred = new Uint8Array(c.rawId);
  const transports = (c.response as AuthenticatorAttestationResponse).getTransports?.();
  if (prf.results?.first) {
    await saveBio({ cred, salt, transports }, bytesOf(prf.results.first));
    return 'done';
  }
  if (!prf.enabled) {
    forgetPasskey(cred, location.hostname);
    throw new Error("This device's passkeys can't hold a key for the lock (no PRF support). The PIN still unlocks.");
  }
  return { cred, salt, transports };
}

const getOptions = (b: BioPending): CredentialRequestOptions => ({
  publicKey: {
    challenge: randomBytes(32),
    rpId: location.hostname,
    allowCredentials: [{ type: 'public-key', id: b.cred as Uint8Array<ArrayBuffer>, ...(b.transports?.length ? { transports: b.transports as AuthenticatorTransport[] } : {}) }],
    userVerification: 'required',
    timeout: 120_000,
    extensions: prfInput(b.salt),
  },
});

/** Asks the passkey for its key. The browser call is the first thing that happens (see bioCreate). */
async function bioAsk(b: BioPending): Promise<Uint8Array> {
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.get(getOptions(b))) as PublicKeyCredential | null;
  } catch (e) {
    throw bioError(e);
  }
  const first = c ? prfOf(c).results?.first : undefined;
  if (!first) throw new Error("The passkey didn't give its key. Use the PIN.");
  return bytesOf(first);
}

/** Step 2 (a second tap), where the new passkey gave no key when it was made. */
export async function bioConfirm(b: BioPending): Promise<void> {
  holdAutoLock();
  const out = await bioAsk(b);
  await saveBio(b, out);
}

async function saveBio(b: BioPending, prf: Uint8Array): Promise<void> {
  const rec = cur;
  if (!rec || !key) throw new Error('The lock is not on.');
  const tag = toB64url(b.cred);
  await saveLock({ ...rec, bio: { cred: b.cred, salt: b.salt, wrap: wrapDbKey(bioWrapKey(prf), 'bio', tag, key), ...(b.transports?.length ? { transports: b.transports } : {}) } });
}

export async function bioRemove(): Promise<void> {
  const rec = cur;
  if (!rec?.bio) return;
  await saveLock(without(rec, 'bio'));
  forgetPasskey(rec.bio.cred, location.hostname);
}

/** Unlocks with the passkey. MUST be called straight from a tap. Works without a network. */
export async function unlockWithBio(rec: LockRecord): Promise<void> {
  if (!rec.bio) throw new Error('Biometric unlock is not set up.');
  const out = await bioAsk(rec.bio);
  const dk = unwrapDbKey(bioWrapKey(out), 'bio', toB64url(rec.bio.cred), rec.bio.wrap);
  if (!dk) throw new Error("That passkey doesn't open this device's data. Use the PIN.");
  opened(rec, dk);
}

// ---------- Turning the lock on, changing it, removing it ----------

/** After an unlock: finishes sealing or opening the stored data, if that was interrupted. Returns the record now (null: the lock is gone). */
export async function finishMigration(onProgress?: (part: number) => void): Promise<LockRecord | null> {
  const rec = cur;
  if (!rec || !key) return rec;
  if (rec.mig === 'on') {
    await recryptAll('sealed', onProgress);
    const done = without(rec, 'mig');
    await saveLock(done);
    return done;
  }
  if (rec.mig === 'off') {
    await openEverything(rec, onProgress);
    return null;
  }
  return rec;
}

/**
 * Turns the lock on: a lock record at my inbox, a new database key wrapped
 * for the PIN, then everything stored is sealed. The record is saved (with a
 * "still sealing" flag) before the first row changes, so a crash or a closed
 * tab at any point leaves a device that unlocks and finishes.
 */
export async function lockTurnOn(me: Identity, device: string, pin: string, onProgress?: (part: number) => void): Promise<void> {
  if (cur) throw new Error('The lock is already on.');
  if (!device) throw new Error('Not ready yet. Try again in a moment.');
  const salt = randomBytes(16);
  const p = await pinStretch(pin, salt);
  const id = toB64url(randomBytes(16));
  const { s, tok } = await registerLock(me, device, id, pinProof(p), null);
  const dk = newDbKey();
  const rec: LockRecord = { v: 1, id, pub: me.pub, salt, pinWrap: wrapDbKey(pinWrapKey(p, s), 'pin', id, dk), tok, after: DEFAULT_AFTER, mig: 'on' };
  try {
    await saveLock(rec, tok);
  } catch (e) {
    setCur(null);
    void signedPost(me, { op: 'del', id }).catch(() => {});
    throw e;
  }
  reloadOthers(); // other tabs have no key: they go to the lock screen before rows change under them
  opened(rec, dk);
  await finishMigration(onProgress);
}

/** A new PIN: a new lock record at the inbox (the panic PIN is kept there), then the old one is removed. */
export async function lockChangePin(me: Identity, device: string, pin: string): Promise<void> {
  const rec = cur;
  if (!rec || !key) throw new Error('The lock is not on.');
  if (rec.panic && sameBytes(panicLocalHash(await pinStretch(pin, rec.panic.salt)), rec.panic.hash)) throw new Error('The PIN must differ from the panic PIN.');
  // The same salt: the panic PIN's proof at the inbox depends on it and stays valid.
  const p = await pinStretch(pin, rec.salt);
  const id = toB64url(randomBytes(16));
  const { s, tok } = await registerLock(me, device, id, pinProof(p), rec.id);
  try {
    // The new record's id, wrap and token in one write: no moment in which they don't belong together.
    await saveLock({ ...rec, id, pinWrap: wrapDbKey(pinWrapKey(p, s), 'pin', id, key), tok }, tok);
  } catch (e) {
    // Not saved: the old record stays the one in use. The new one leaves the inbox,
    // but only once storage itself says that it is not the one stored.
    const now = await readLock().catch(() => undefined);
    if (now !== undefined && now?.id !== id) void signedPost(me, { op: 'del', id }).catch(() => {});
    throw e;
  }
  // Only now, with the new record on the disk, is the old one listed to be deleted:
  // listed first, a failed save would leave this device's only record waiting for its deletion.
  await queueDrop(rec.id).catch(() => {});
  reloadOthers(); // their copy of the record is old
  void dropOldLocks(me);
}

/** Sets or changes the panic PIN. The inbox refuses one that equals the PIN. */
export async function lockSetPanic(me: Identity, pin: string): Promise<void> {
  const rec = cur;
  if (!rec || !key) throw new Error('The lock is not on.');
  const proof = pinProof(await pinStretch(pin, rec.salt));
  if (!LOCK_PROOF_RE.test(proof)) throw new Error('Could not use that PIN.');
  await signedPost(me, { op: 'panic', id: rec.id, panic: proof });
  const salt = randomBytes(16);
  await saveLock({ ...rec, panic: { salt, hash: panicLocalHash(await pinStretch(pin, salt)) } });
}

export async function lockRemovePanic(me: Identity): Promise<void> {
  const rec = cur;
  if (!rec?.panic) return;
  await signedPost(me, { op: 'panic', id: rec.id, panic: null });
  await saveLock(without(rec, 'panic'));
}

export async function lockSetAfter(ms: number): Promise<void> {
  const rec = cur;
  if (!rec) return;
  await saveLock({ ...rec, after: ms });
}

/** Opens every stored row again, then drops the lock record and the key. */
async function openEverything(rec: LockRecord, onProgress?: (part: number) => void): Promise<void> {
  if (!key) throw new Error('The lock is not open.');
  setDbKey(key, false);
  await recryptAll('plain', onProgress);
  // The record goes here first and is listed for the inbox after: while it is stored, it is needed.
  await kvDel(LOCK_KEY);
  await queueDrop(rec.id).catch(() => {});
  setCur(null);
  key = null;
  setDbKey(null);
  if (rec.bio) forgetPasskey(rec.bio.cred, location.hostname);
  reloadOthers();
}

/**
 * Removes the lock: the stored data is opened again (the record stays, with a
 * "being removed" flag, until every row is through), then the record goes
 * here and at the inbox.
 */
export async function lockRemove(me: Identity, onProgress?: (part: number) => void): Promise<void> {
  const rec = cur;
  if (!rec || !key) throw new Error('The lock is not on.');
  const off: LockRecord = { ...rec, mig: 'off' };
  await saveLock(off);
  reloadOthers(); // other tabs stop writing sealed rows: they wait at the lock screen
  await openEverything(off, onProgress);
  void dropOldLocks(me);
}

// ---------- Locking again by itself ----------

/** While a file is being picked, or a call is on, the app is in the background on purpose. */
const HOLD_MS = 5 * 60_000;
let watching = false;
let hiddenAt = 0;
let held = false;
let heldAt = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
/** Set by the app: something runs that must not be cut off (a call, a P2P chat). */
let busy: () => boolean = () => false;
export function setLockBusy(fn: () => boolean): void {
  busy = fn;
}
/** The next trip to the background is the app's own doing (a file picker, the passkey sheet): it gets a few minutes. */
export function holdAutoLock(): void {
  held = true;
  heldAt = Date.now();
}

/** This page is open behind the app lock, and will lock by itself: its timer must go on until then. */
export const willLock = (): boolean => !!cur;

/** A call or a P2P chat is on (for the app-switcher cover, lib/cover.ts). */
export const lockBusy = (): boolean => busy();
/** A file picker or the passkey sheet was opened a moment ago: the window losing focus now is the app's own doing. */
export const lockHeld = (): boolean => held && Date.now() - heldAt < 5_000;

function due(): boolean {
  if (!cur || !hiddenAt) return false;
  if (busy()) return false;
  const limit = held ? Math.max(cur.after, HOLD_MS) : cur.after;
  return Date.now() - hiddenAt >= limit;
}
/**
 * This tab was in the background long enough: it locks. Only this tab (a
 * forgotten background tab must not lock the one in use); the others do the
 * same on their own time. "Lock now" is what locks them all at once.
 */
const lockThisTab = () => lockTab(false);
function tick(): void {
  timer = null;
  if (!hiddenAt) return;
  if (due()) return lockThisTab();
  timer = setTimeout(tick, 15_000);
}
function onHidden(): void {
  if (!cur || hiddenAt) return;
  hiddenAt = Date.now();
  // A picker that was opened long ago (and closed without the page ever hiding) excuses nothing now.
  if (held && hiddenAt - heldAt > 60_000) held = false;
  if (due()) return lockThisTab();
  if (timer) clearTimeout(timer);
  // Phones freeze a hidden page: the time is checked again when it comes back.
  timer = setTimeout(tick, Math.min(Math.max(cur.after, 1_000), 15_000));
}
function onShown(): void {
  if (!hiddenAt) return;
  if (due()) return lockThisTab();
  hiddenAt = 0;
  held = false;
  if (timer) clearTimeout(timer);
  timer = null;
}

/** Called once the app is open: locks again after the chosen time in the background. Harmless while the lock is off. */
export function watchAutoLock(): void {
  if (watching) return;
  watching = true;
  document.addEventListener('visibilitychange', () => (document.hidden ? onHidden() : onShown()));
  window.addEventListener('pagehide', onHidden);
  window.addEventListener('pageshow', onShown);
  // A file picker or the camera sends the page to the background on phones.
  document.addEventListener(
    'click',
    (e) => {
      if (e.target instanceof HTMLInputElement && e.target.type === 'file') holdAutoLock();
    },
    true,
  );
}
