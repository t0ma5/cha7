// A test user with REAL cha7 crypto (account key, chain of rotating keys,
// sealing, opening, signatures): stands for the bot's owner (the phone) in
// cli/test/flow-test.ts and scripts/cli-smoke.ts.

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  PROTOCOL_VERSION,
  RKEY_AHEAD,
  envelopeSigningBytes,
  epochOf,
  groupSigningBytes,
  randomBytes,
  toB64url,
  type Envelope,
  type GroupState,
  type Payload,
  type Rkey,
} from '../../shared/src/index.ts';
import { newChain, open, rotatingKeys, seal, signRkey, type Chain, type PubKeys } from '../../web/src/lib/e2e.ts';
import { verify } from '../../web/src/lib/identity.ts';

export class Peer {
  name: string;
  seed: Uint8Array;
  pub: string;
  chain: Chain;
  cert = '';

  constructor(name: string) {
    this.name = name;
    this.seed = ed25519.utils.randomSecretKey();
    this.pub = toB64url(ed25519.getPublicKey(this.seed));
    this.chain = newChain(Date.now());
  }

  sign(data: Uint8Array): string {
    return toB64url(ed25519.sign(data, this.seed));
  }

  /** The signed records an app publishes: today and the coming epochs. */
  rkeys(now = Date.now()): Rkey[] {
    const out: Rkey[] = [];
    for (let e = epochOf(now); e <= epochOf(now) + RKEY_AHEAD; e++) out.push(signRkey(this.seed, this.pub, this.chain, e)!);
    return out;
  }

  mine(now = Date.now()): PubKeys & { e: number } {
    const e = epochOf(now);
    return { e, ...rotatingKeys(this.chain, e)!.pub };
  }

  /** A sealed, signed envelope for `to`, whose rotating keys are `their`. It always carries my ML-KEM key (an app sends it once per contact and epoch). */
  envelope(to: string, their: PubKeys & { e: number }, payload: Payload, o: { id?: string; ts?: number } = {}): Envelope {
    const mine = this.mine();
    const head = { v: PROTOCOL_VERSION, id: o.id ?? toB64url(randomBytes(16)), from: this.pub, to, ts: o.ts ?? Date.now(), k: their.e, re: mine.e, rk: mine.x, rm: mine.m };
    const unsigned = seal(this.seed, head, their, payload);
    return { ...unsigned, sig: this.sign(envelopeSigningBytes(unsigned)) };
  }

  /** Checks the sender's signature and decrypts. null: not for me, a bad signature, or not readable. */
  open(env: Envelope): Payload | null {
    if (!verify(env.from, env.sig, envelopeSigningBytes(env))) return null;
    return open(this.seed, this.pub, env, (k) => rotatingKeys(this.chain, k));
  }

  /** A group state signed by this user as its owner. */
  group(name: string, ver: number, members: string[], id = toB64url(randomBytes(16))): GroupState {
    const s = { id, name, members, owner: this.pub, ver };
    return { ...s, sig: this.sign(groupSigningBytes(s)) };
  }
}
