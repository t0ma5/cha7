// This device's rotating keys (forward secrecy, see e2e.ts and
// shared/src/rkey.ts): the chain all my devices share, what the server holds
// of it, and the rotating keys of the people I write to.
//
// The chain lives in kv "fs" as { e, ck, ok }: the chain key `ck` of the
// oldest epoch `e` still needed. Later epochs are worked out from it; moving
// it on (prune) is what deletes old keys. Nothing here talks to the network:
// `sync` says what to send (inbox.ts sends it).
//
// Where a chain comes from:
//  - a device link or a backup carries it (the usual way to a second device);
//  - the first device of an account makes one and publishes it with `first`,
//    which the inbox takes only while it holds none. If two devices try at
//    once, one is refused and asks the other;
//  - a device that has the account key but no chain (it was in use before
//    rotating keys existed, and another device of the account made the chain
//    first) asks my other devices: `keys` payloads `ask` / `give`, the answer
//    sealed to one-time keys of the asking device;
//  - if no other device is left (or nothing usable is published any more),
//    the device starts a new chain and publishes it with `reset`.

import {
  HANDOFF_EPOCH,
  RKEY_AHEAD,
  RKEY_TOPUP,
  epochOf,
  fromB64url,
  oldestNeeded,
  parseRkey,
  parseRkeyState,
  randomBytes,
  rkeyUsable,
  rkeyWithoutPq,
  toB64url,
  type ClientFrame,
  type KeysPayload,
  type Rkey,
  type RkeyState,
} from '@cha7/shared';
import { KEM_SEED_BYTES, chainAt, keyPair, newChain, oneTimeKey, rotatingKeys, rotatingPub, signRkey, verifyRkey, type Chain, type KeyPair, type PubKeys } from './e2e.ts';
import { diag } from './diag.ts';
import { kvDel, kvGet, kvSet } from './db.ts';

/** Where the keys are kept (IndexedDB kv; a Map in tests). */
export interface KeyStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
}

/** The app's own store: IndexedDB kv. */
export const kvKeys: KeyStore = { get: kvGet, set: kvSet, del: kvDel };

const CHAIN = 'fs';
const ASK = 'fsAsk';
/** When (device clock) the chain last moved on. */
const PRUNED = 'fsPruned';
/** One prune deletes the keys of at most this many days... */
export const PRUNE_STEP_EPOCHS = 3;
/** ...and the chain moves on at most this often. */
export const PRUNE_EVERY_MS = 3600_000;
const peerSlot = (pub: string) => `rk:${pub}`;
/** An unanswered ask is repeated after this long (the first one waits on the server for my other devices anyway). */
const ASK_AGAIN_MS = 24 * 3600_000;

/**
 * `ok`: the server confirmed this chain is the account's (false: made here, publish not confirmed yet).
 * `rs`: a chain made to replace one no device has any more (`reset`), not the account's first.
 */
interface StoredChain extends Chain {
  ok: boolean;
  rs?: true;
}
interface StoredAsk {
  /** One-time X25519 secret the answer is sealed to. */
  hx: Uint8Array;
  /** Seed of the one-time ML-KEM key pair the answer is sealed to as well (random, not made from `hx`). */
  hm: Uint8Array;
  /** When the ask last went out. */
  at: number;
}
/** The rotating keys of someone else: epoch, both public keys, and the time of the envelope (or lookup) they came with. */
interface PeerKey extends PubKeys {
  e: number;
  at: number;
}
/** Public rotating keys and their epoch: what an envelope is sealed to, or announces. */
export type EpochKeys = PubKeys & { e: number };

const validAsk = (a: StoredAsk | undefined): a is StoredAsk =>
  !!a && a.hx instanceof Uint8Array && a.hx.length === 32 && a.hm instanceof Uint8Array && a.hm.length === KEM_SEED_BYTES;

const validChain = (c: unknown): c is StoredChain => {
  const x = c as StoredChain | undefined;
  return typeof x === 'object' && x !== null && Number.isSafeInteger(x.e) && x.e > 0 && x.ck instanceof Uint8Array && x.ck.length === 32;
};

/** The confirmed chain of this device, for a backup or a device link. null: this device has none (yet). */
export async function loadChain(store: KeyStore = kvKeys): Promise<Chain | null> {
  const c = await store.get<StoredChain>(CHAIN);
  return validChain(c) && c.ok ? { e: c.e, ck: c.ck } : null;
}

/** A chain that came with a backup or a device link: it is the account's. */
export async function saveChain(c: Chain, store: KeyStore = kvKeys): Promise<void> {
  await store.set(CHAIN, { e: c.e, ck: c.ck, ok: true } satisfies StoredChain);
  await store.del(ASK);
}

/** The chain as it travels in a backup or a device link. */
export const packChain = (c: Chain): { e: number; ck: string } => ({ e: c.e, ck: toB64url(c.ck) });
export function unpackChain(v: unknown): Chain | null {
  const o = v as { e?: unknown; ck?: unknown } | null;
  const ck = typeof o?.ck === 'string' ? fromB64url(o.ck) : null;
  const c = { e: o?.e, ck, ok: true };
  return validChain(c) ? { e: c.e, ck: c.ck } : null;
}

/** What to do after looking at the server's state: publish keys, and/or ask my other devices with these one-time keys. */
export interface Next {
  publish?: Extract<ClientFrame, { t: 'rkeys' }>;
  ask?: PubKeys;
}

export class KeyRing {
  private chain: Chain | null = null;
  /** A chain made here whose publish the server hasn't confirmed. Not used for anything until it has. */
  private trial: Chain | null = null;
  private asking: StoredAsk | null = null;
  /** The one-time keys of `asking`, worked out once. */
  private askKeys: KeyPair | null = null;
  /** What the inbox said it holds (signature checked), and whether this is the account's only device. */
  private srv: RkeyState | null = null;
  /** My keys per epoch, worked out once: making an ML-KEM key pair per message would be slow. */
  private days = new Map<number, KeyPair>();
  private peers = new Map<string, PeerKey>();
  /** Who got my ML-KEM key of which epoch in an envelope (this session): it rides along once, not every time. */
  private announced = new Map<string, number>();
  /** One-time keys already answered this session (a replayed ask gets nothing new). */
  private given = new Set<string>();
  /**
   * Called when this device got its chain by making it or by a handoff (not from a link or backup).
   * `reset`: it replaced a chain no device has any more, so nothing sealed to the old one can be opened.
   */
  onNew: ((reset: boolean) => void) | null = null;
  /** The chain on trial was made by a `reset`. */
  private resetting = false;
  /**
   * The clock epochs are counted by. The app sets its corrected one
   * (lib/clock.ts): epochs must be the server's, also on a device whose own
   * clock is wrong.
   */
  clock: () => number = Date.now;

  // Plain fields (no parameter properties): the unit tests load this file with Node's type stripping.
  private me: { seed: Uint8Array; pub: string };
  private store: KeyStore;

  constructor(me: { seed: Uint8Array; pub: string }, store: KeyStore) {
    this.me = me;
    this.store = store;
  }

  async load(): Promise<void> {
    const c = await this.store.get<StoredChain>(CHAIN);
    if (validChain(c)) {
      if (c.ok) this.chain = { e: c.e, ck: c.ck };
      else {
        this.trial = { e: c.e, ck: c.ck };
        this.resetting = c.rs === true;
      }
    }
    const a = await this.store.get<StoredAsk>(ASK);
    if (validAsk(a)) this.asking = { hx: a.hx, hm: a.hm, at: Number(a.at) || 0 };
  }

  /** My keys of epoch `e`, from the chain (kept: a backlog or a group send asks for the same epoch many times). */
  private day(e: number): KeyPair | null {
    if (!this.chain) return null;
    const hit = this.days.get(e);
    if (hit) return hit;
    const k = rotatingKeys(this.chain, e);
    if (k) {
      if (this.days.size > 200) this.forgetDays();
      this.days.set(e, k);
    }
    return k;
  }

  private forgetDays(from = Infinity): void {
    for (const [e, k] of this.days) {
      if (e >= from) continue;
      k.x.fill(0);
      k.m.fill(0);
      this.days.delete(e);
    }
  }

  /** The one-time keys a handoff to this device is sealed to. */
  private handoff(): KeyPair | null {
    if (!this.asking) return null;
    return (this.askKeys ??= keyPair(this.asking.hx, this.asking.hm));
  }

  /** This device can seal and open messages. */
  get ready(): boolean {
    return this.chain !== null;
  }

  /** No chain here, and another device has to hand it over. */
  get waiting(): boolean {
    return this.chain === null && this.asking !== null;
  }

  /**
   * My own rotating keys of the current epoch: what an envelope to myself is
   * sealed to, and what an envelope announces as mine. Without a chain they
   * are the ones the server holds (only good for asking my other devices).
   */
  mine(now: number): EpochKeys | null {
    if (!this.chain) return this.srv && rkeyUsable(this.srv.e, now) ? { e: this.srv.e, x: this.srv.x, m: this.srv.m } : null;
    const e = Math.max(epochOf(now), this.chain.e);
    const k = this.day(e);
    return k ? { e, x: k.pub.x, m: k.pub.m } : null;
  }

  /**
   * My own rotating keys of epoch `e`, a day to come: what an envelope my
   * inbox holds for me until that day is sealed to (a reminder). Every device
   * of mine works the same keys out from the chain. null: no chain here, or
   * the day is before what the chain still holds.
   */
  mineAt(e: number): EpochKeys | null {
    if (!this.chain || !Number.isSafeInteger(e) || e < this.chain.e) return null;
    const k = this.day(e);
    return k ? { e, x: k.pub.x, m: k.pub.m } : null;
  }

  /** My secrets for epoch `k` (0: the one-time keys of a handoff I asked for). null: gone, or never mine. */
  secretFor(k: number): KeyPair | null {
    if (k === HANDOFF_EPOCH) return this.handoff();
    // Nothing is ever sealed to an epoch further ahead than what gets published.
    if (!this.chain || k > epochOf(this.clock()) + RKEY_AHEAD + 2) return null;
    return this.day(k);
  }

  /**
   * Does the next envelope to `to` have to carry my ML-KEM key of epoch `e`
   * (`rm`)? Once per contact and epoch is enough; `told` is called when such
   * an envelope was taken by their inbox.
   */
  untold(to: string, e: number): boolean {
    return to !== this.me.pub && this.announced.get(to) !== e;
  }

  told(to: string, e: number): void {
    if (this.announced.size > 5000) this.announced.clear();
    this.announced.set(to, e);
  }

  // ---------- The server's state and mine ----------

  /** Does the server's record belong to chain `c`? null: can't tell (it is older than what `c` still holds). */
  private fits(c: Chain, srv: Rkey): boolean | null {
    if (srv.e < c.e) return null;
    return rotatingPub(c, srv.e) === srv.x;
  }

  private records(c: Chain, from: number, to: number): Rkey[] {
    const out: Rkey[] = [];
    let at = chainAt(c, from);
    for (let e = from; e <= to && at; e++) {
      const r = signRkey(this.me.seed, this.me.pub, at, e);
      if (r) out.push(r);
      at = chainAt(at, e + 1);
    }
    return out;
  }

  /** More epochs for the server, once it runs low (about once a week). */
  private topUp(now: number): Extract<ClientFrame, { t: 'rkeys' }> | undefined {
    if (!this.chain) return undefined;
    const cur = Math.max(epochOf(now), this.chain.e);
    const have = this.srv?.to ?? 0;
    if (have >= cur + RKEY_AHEAD - RKEY_TOPUP) return undefined;
    return { t: 'rkeys', mode: 'add', keys: this.records(this.chain, Math.max(cur, have + 1), cur + RKEY_AHEAD) };
  }

  private async confirm(c: Chain): Promise<void> {
    this.chain = c;
    this.trial = null;
    this.asking = null;
    this.askKeys = null;
    this.forgetDays();
    this.announced.clear();
    await this.store.set(CHAIN, { ...c, ok: true } satisfies StoredChain);
    await this.store.del(ASK);
    const reset = this.resetting;
    this.resetting = false;
    this.onNew?.(reset);
  }

  /**
   * Compares what the inbox holds (`raw`: `rk` of its hello, or of its answer
   * to my `rkeys` frame) with what this device has, and says what to send.
   * `alone`: the account has no other device. `reply`: this is the answer to
   * a publish, so nothing is published again on it.
   */
  async sync(raw: unknown, alone: boolean, now: number, reply = false): Promise<Next> {
    const parsed = parseRkeyState(raw);
    const srv = parsed && verifyRkey(this.me.pub, parsed) ? parsed : null;
    this.srv = srv;
    if (this.chain) {
      if (!srv || this.fits(this.chain, srv) !== false) return reply ? {} : { publish: this.topUp(now) };
      // Two chains for one account (should not happen): the published one is the account's.
      diag('keys: the server holds another chain than this device; asking my other devices');
      this.chain = null;
      this.forgetDays();
      this.announced.clear();
      await this.store.del(CHAIN);
    }
    if (this.trial && srv && this.fits(this.trial, srv) === true) {
      diag('keys: chain started on this device');
      await this.confirm(this.trial);
      return reply ? {} : { publish: this.topUp(now) };
    }
    if (reply && !srv) return {}; // the publish wasn't taken and nothing is there: the next connect tries again
    if (!srv) {
      // Keys published before hybrid sealing (no ML-KEM key) are no use to anyone. While another
      // device may still have their chain, it stays the account's: `first` is refused until that
      // device has published anew, then this one asks it. Otherwise start over, as below.
      const old = rkeyWithoutPq(raw) ? Number((raw as { e?: unknown }).e) : null;
      return this.begin(!reply && old !== null && (alone || !rkeyUsable(old, now)) ? 'reset' : 'first', now);
    }
    // Nobody else can have the chain (or nothing usable is published any more): start over.
    if (!reply && (alone || !rkeyUsable(srv.e, now))) return this.begin('reset', now);
    return this.askOthers(now);
  }

  private async begin(mode: 'first' | 'reset', now: number): Promise<Next> {
    // `first` reuses a chain made earlier: if that publish did arrive, the next hello confirms it.
    const reused = mode === 'first' && !!this.trial;
    const c = reused && this.trial ? this.trial : newChain(now);
    this.trial = c;
    // (A trial reused by `first` keeps what it was made as.)
    if (!reused) this.resetting = mode === 'reset';
    await this.store.set(CHAIN, { ...c, ok: false, ...(this.resetting ? { rs: true as const } : {}) } satisfies StoredChain);
    const cur = Math.max(epochOf(now), c.e);
    return { publish: { t: 'rkeys', mode, keys: this.records(c, cur, cur + RKEY_AHEAD) } };
  }

  private async askOthers(now: number): Promise<Next> {
    if (this.trial) {
      this.trial = null;
      await this.store.del(CHAIN);
    }
    this.asking ??= { hx: oneTimeKey().secret, hm: randomBytes(KEM_SEED_BYTES), at: 0 };
    if (now - this.asking.at < ASK_AGAIN_MS) return {};
    this.asking.at = now;
    await this.store.set(ASK, this.asking);
    diag('keys: asking my other devices for the chain');
    return { ask: this.handoff()!.pub };
  }

  /** The ask could not be sent: try again on the next connect. */
  async askFailed(): Promise<void> {
    if (!this.asking) return;
    this.asking.at = 0;
    await this.store.set(ASK, this.asking);
  }

  /** Another device of mine asks for the chain: the answer, or null (no chain here, or already answered). */
  give(hx: string): KeysPayload | null {
    if (!this.chain || this.given.has(hx)) return null;
    if (this.given.size > 100) this.given.clear();
    this.given.add(hx);
    return { t: 'keys', op: 'give', e: this.chain.e, ck: toB64url(this.chain.ck) };
  }

  /** The chain another device of mine handed over. false: not wanted, or not the published one. */
  async install(p: Extract<KeysPayload, { op: 'give' }>): Promise<boolean> {
    const ck = fromB64url(p.ck);
    if (this.chain || !this.asking || !ck || ck.length !== 32) return false;
    const c: Chain = { e: p.e, ck };
    if (this.srv && this.fits(c, this.srv) === false) return false;
    diag('keys: chain received from another device');
    await this.confirm(c);
    return true;
  }

  /**
   * Deletes the keys of epochs no message can still arrive for: the chain
   * moves on towards the oldest epoch still needed and the old chain key is
   * overwritten. `keepMs`: how long the server holds undelivered messages.
   * `now`: the time for deleting (clock.ts `sweepNow`: the earlier of the
   * device clock and the server's), and only just after the inbox accepted a
   * connect signed with the app's clock.
   *
   * One call moves the chain on by at most PRUNE_STEP_EPOCHS days, and it
   * moves at most once in PRUNE_EVERY_MS (`device`: the device clock, only
   * for that wait). Day by day that is all there is to delete. After a long
   * time away the chain catches up over some hours of use; until then old
   * keys are simply kept longer. So one wrong reading of the time can never
   * delete more than those few days of the oldest keys.
   */
  async prune(now: number, keepMs: number, device: number = now): Promise<void> {
    if (!this.chain) return;
    const want = oldestNeeded(now, keepMs);
    if (want <= this.chain.e) return;
    let last: number | undefined;
    try {
      last = await this.store.get<number>(PRUNED);
    } catch {
      // not readable: as if the chain never moved
    }
    if (typeof last === 'number' && device >= last && device - last < PRUNE_EVERY_MS) return;
    const oldest = Math.min(want, this.chain.e + PRUNE_STEP_EPOCHS);
    const next = chainAt(this.chain, oldest);
    if (!next) return;
    this.chain.ck.fill(0);
    this.chain = next;
    this.forgetDays(oldest);
    await this.store.set(CHAIN, { ...next, ok: true } satisfies StoredChain);
    try {
      await this.store.set(PRUNED, device);
    } catch {
      // the chain moved; only the wait until the next step is not remembered
    }
  }

  // ---------- Other people's rotating keys ----------

  /**
   * A contact's rotating keys, as announced in an envelope they signed (or as
   * looked up). Kept if they are usable now and newer than what is known.
   * `m` undefined: the envelope carried the X25519 key only (the ML-KEM key
   * comes once per epoch). A pair is only ever kept whole, so then the keys
   * held stay in use; but a different X25519 key for the epoch held means
   * they started a new chain, and what is held is dropped (looked up again).
   */
  learn(pub: string, e: number, x: string, m: string | undefined, at: number, now: number): void {
    if (pub === this.me.pub || !rkeyUsable(e, now)) return;
    const cur = this.peers.get(pub);
    if (cur && (e < cur.e || (e === cur.e && (x === cur.x || at <= cur.at)))) return;
    if (!m) {
      if (cur && e === cur.e) this.forgetPeer(pub);
      return;
    }
    const next = { e, x, m, at };
    if (this.peers.size > 5000) this.peers.clear();
    this.peers.set(pub, next);
    void this.store.set(peerSlot(pub), next).catch(() => {});
  }

  /** A looked-up record: taken only if `pub` signed it (both keys are under the signature) and it is usable now. */
  learnRecord(pub: string, raw: unknown, now: number): boolean {
    const r = parseRkey(raw);
    if (!r || !verifyRkey(pub, r) || !rkeyUsable(r.e, now)) return false;
    this.learn(pub, r.e, r.x, r.m, now, now);
    return true;
  }

  /** The keys to seal to for `pub`, if a pair that may still be used is known. */
  async peer(pub: string, now: number): Promise<EpochKeys | null> {
    let k = this.peers.get(pub);
    if (!k) {
      const saved = await this.store.get<PeerKey>(peerSlot(pub)).catch(() => undefined);
      // One saved without an ML-KEM key (by the app before hybrid sealing) is no use: looked up again.
      if (saved && typeof saved.e === 'number' && typeof saved.x === 'string' && typeof saved.m === 'string') {
        k = { e: saved.e, x: saved.x, m: saved.m, at: Number(saved.at) || 0 };
        this.peers.set(pub, k);
      }
    }
    return k && rkeyUsable(k.e, now) ? { e: k.e, x: k.x, m: k.m } : null;
  }

  /** The server said this key is too old (or the contact started over): look it up again next time. */
  forgetPeer(pub: string): void {
    this.peers.delete(pub);
    void this.store.del(peerSlot(pub)).catch(() => {});
  }
}
