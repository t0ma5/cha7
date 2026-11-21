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
//    sealed to a one-time key of the asking device;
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
  rkeyUsable,
  toB64url,
  type ClientFrame,
  type KeysPayload,
  type Rkey,
  type RkeyState,
} from '@cha7/shared';
import { chainAt, newChain, oneTimeKey, rotatingPub, rotatingSecret, signRkey, verifyRkey, xPub, type Chain } from './e2e.ts';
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
const peerSlot = (pub: string) => `rk:${pub}`;
/** An unanswered ask is repeated after this long (the first one waits on the server for my other devices anyway). */
const ASK_AGAIN_MS = 24 * 3600_000;

/** `ok`: the server confirmed this chain is the account's (false: made here, publish not confirmed yet). */
interface StoredChain extends Chain {
  ok: boolean;
}
interface StoredAsk {
  /** One-time X25519 secret the answer is sealed to. */
  hx: Uint8Array;
  /** When the ask last went out. */
  at: number;
}
/** A rotating key of someone else: epoch, public key, and the time of the envelope (or lookup) it came with. */
interface PeerKey {
  e: number;
  x: string;
  at: number;
}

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

/** What to do after looking at the server's state: publish keys, and/or ask my other devices with this one-time key. */
export interface Next {
  publish?: Extract<ClientFrame, { t: 'rkeys' }>;
  ask?: string;
}

export class KeyRing {
  private chain: Chain | null = null;
  /** A chain made here whose publish the server hasn't confirmed. Not used for anything until it has. */
  private trial: Chain | null = null;
  private asking: StoredAsk | null = null;
  /** What the inbox said it holds (signature checked), and whether this is the account's only device. */
  private srv: RkeyState | null = null;
  private secrets = new Map<number, Uint8Array>();
  private pubs = new Map<number, string>();
  private peers = new Map<string, PeerKey>();
  /** One-time keys already answered this session (a replayed ask gets nothing new). */
  private given = new Set<string>();
  /** Called when this device got its chain by making it or by a handoff (not from a link or backup). */
  onNew: (() => void) | null = null;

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
      else this.trial = { e: c.e, ck: c.ck };
    }
    const a = await this.store.get<StoredAsk>(ASK);
    if (a && a.hx instanceof Uint8Array && a.hx.length === 32) this.asking = { hx: a.hx, at: Number(a.at) || 0 };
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
   * My own rotating key of the current epoch: what an envelope to myself is
   * sealed to, and what every envelope announces as mine. Without a chain it
   * is the one the server holds (only good for asking my other devices).
   */
  mine(now: number): { e: number; x: string } | null {
    if (!this.chain) return this.srv && rkeyUsable(this.srv.e, now) ? { e: this.srv.e, x: this.srv.x } : null;
    const e = Math.max(epochOf(now), this.chain.e);
    let x = this.pubs.get(e);
    if (!x) {
      x = rotatingPub(this.chain, e) ?? undefined;
      if (!x) return null;
      if (this.pubs.size > 100) this.pubs.clear();
      this.pubs.set(e, x);
    }
    return { e, x };
  }

  /** My X25519 secret for epoch `k` (0: the one-time key of a handoff I asked for). null: gone, or never mine. */
  secretFor(k: number): Uint8Array | null {
    if (k === HANDOFF_EPOCH) return this.asking?.hx ?? null;
    // Nothing is ever sealed to an epoch further ahead than what gets published.
    if (!this.chain || k > epochOf(Date.now()) + RKEY_AHEAD + 2) return null;
    const hit = this.secrets.get(k);
    if (hit) return hit;
    const s = rotatingSecret(this.chain, k);
    if (s) {
      if (this.secrets.size > 200) this.secrets.clear();
      this.secrets.set(k, s);
    }
    return s;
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
    this.secrets.clear();
    this.pubs.clear();
    await this.store.set(CHAIN, { ...c, ok: true } satisfies StoredChain);
    await this.store.del(ASK);
    this.onNew?.();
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
      this.secrets.clear();
      this.pubs.clear();
      await this.store.del(CHAIN);
    }
    if (this.trial && srv && this.fits(this.trial, srv) === true) {
      diag('keys: chain started on this device');
      await this.confirm(this.trial);
      return reply ? {} : { publish: this.topUp(now) };
    }
    if (reply && !srv) return {}; // the publish wasn't taken and nothing is there: the next connect tries again
    if (!srv) return this.begin('first', now);
    // Nobody else can have the chain (or nothing usable is published any more): start over.
    if (!reply && (alone || !rkeyUsable(srv.e, now))) return this.begin('reset', now);
    return this.askOthers(now);
  }

  private async begin(mode: 'first' | 'reset', now: number): Promise<Next> {
    // `first` reuses a chain made earlier: if that publish did arrive, the next hello confirms it.
    const c = mode === 'first' && this.trial ? this.trial : newChain(now);
    this.trial = c;
    await this.store.set(CHAIN, { ...c, ok: false } satisfies StoredChain);
    const cur = Math.max(epochOf(now), c.e);
    return { publish: { t: 'rkeys', mode, keys: this.records(c, cur, cur + RKEY_AHEAD) } };
  }

  private async askOthers(now: number): Promise<Next> {
    if (this.trial) {
      this.trial = null;
      await this.store.del(CHAIN);
    }
    this.asking ??= { hx: oneTimeKey().secret, at: 0 };
    if (now - this.asking.at < ASK_AGAIN_MS) return {};
    this.asking.at = now;
    await this.store.set(ASK, this.asking);
    diag('keys: asking my other devices for the chain');
    return { ask: xPub(this.asking.hx) };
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
   * moves on to the oldest epoch still needed and the old chain key is
   * overwritten. `keepMs`: how long the server holds undelivered messages.
   * Call only when the clock is known to be right (just after the inbox
   * accepted a signed connect): a clock far in the future would delete keys
   * that are still needed.
   */
  async prune(now: number, keepMs: number): Promise<void> {
    if (!this.chain) return;
    const oldest = oldestNeeded(now, keepMs);
    if (oldest <= this.chain.e) return;
    const next = chainAt(this.chain, oldest);
    if (!next) return;
    this.chain.ck.fill(0);
    this.chain = next;
    for (const k of [...this.secrets.keys()]) {
      if (k < oldest) {
        this.secrets.get(k)?.fill(0);
        this.secrets.delete(k);
      }
    }
    await this.store.set(CHAIN, { ...next, ok: true } satisfies StoredChain);
  }

  // ---------- Other people's rotating keys ----------

  /**
   * A contact's rotating key, as announced in an envelope they signed (or as
   * looked up). Kept if it is usable now and newer than what is known.
   */
  learn(pub: string, e: number, x: string, at: number, now: number): void {
    if (pub === this.me.pub || !rkeyUsable(e, now)) return;
    const cur = this.peers.get(pub);
    if (cur && (e < cur.e || (e === cur.e && (x === cur.x || at <= cur.at)))) return;
    const next = { e, x, at };
    if (this.peers.size > 5000) this.peers.clear();
    this.peers.set(pub, next);
    void this.store.set(peerSlot(pub), next).catch(() => {});
  }

  /** A looked-up record: taken only if `pub` signed it and it is usable now. */
  learnRecord(pub: string, raw: unknown, now: number): boolean {
    const r = parseRkey(raw);
    if (!r || !verifyRkey(pub, r) || !rkeyUsable(r.e, now)) return false;
    this.learn(pub, r.e, r.x, now, now);
    return true;
  }

  /** The key to seal to for `pub`, if one that may still be used is known. */
  async peer(pub: string, now: number): Promise<{ e: number; x: string } | null> {
    let k = this.peers.get(pub);
    if (!k) {
      const saved = await this.store.get<PeerKey>(peerSlot(pub)).catch(() => undefined);
      if (saved && typeof saved.e === 'number' && typeof saved.x === 'string') {
        k = { e: saved.e, x: saved.x, at: Number(saved.at) || 0 };
        this.peers.set(pub, k);
      }
    }
    return k && rkeyUsable(k.e, now) ? { e: k.e, x: k.x } : null;
  }

  /** The server said this key is too old (or the contact started over): look it up again next time. */
  forgetPeer(pub: string): void {
    this.peers.delete(pub);
    void this.store.del(peerSlot(pub)).catch(() => {});
  }
}
