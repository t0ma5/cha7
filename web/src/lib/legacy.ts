// REMOVE AFTER 2026-12-17: delete this file and the two places that call
// `openOld` (web/src/lib/inbox.ts and cli/src/client.ts, both marked with
// the same words), and scripts/legacy-test.ts.
//
// Envelopes of protocol v3 (sealed with X25519 only, before hybrid sealing)
// that were already waiting in an inbox when the update went out. They can
// still be opened, for LEGACY_WINDOW_MS after LEGACY_CUTOFF; then they are
// junk like any other envelope of an old version. Nothing is ever SENT in v3,
// and the server takes no new v3 envelope.

import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { CTX_MSG, HANDOFF_EPOCH, MAX_CT_CHARS, MSG_ID_RE, PUBKEY_RE, SIG_RE, XKEY_RE, canonical, concat, fromB64url } from '@cha7/shared';
import { accountSecret, dh, readPlain, type Opened, type SecretFor } from './e2e.ts';
import { verify } from './identity.ts';

/** The day the update goes out (UTC). */
export const LEGACY_CUTOFF = Date.UTC(2026, 11, 10);
/** How long after it a v3 envelope is still opened. */
export const LEGACY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const V3 = 3;
const CTX_AEAD_V3 = 'cha7-aead-v3';
const CTX_KDF_V3 = 'cha7-msgkey-v3';

interface OldEnvelope {
  v: number;
  id: string;
  from: string;
  to: string;
  ts: number;
  k: number;
  ek: string;
  re: number;
  rk: string;
  ct: string;
  sig: string;
}

function parseOld(x: unknown): OldEnvelope | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (Object.keys(o).length !== 11) return null;
  const { v, id, from, to, ts, k, ek, re, rk, ct, sig } = o;
  if (v !== V3) return null;
  if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
  if (typeof from !== 'string' || !PUBKEY_RE.test(from)) return null;
  if (typeof to !== 'string' || !PUBKEY_RE.test(to)) return null;
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0) return null;
  // No key handoff (epoch 0) in the old format: a device asks again in the new one.
  if (typeof k !== 'number' || !Number.isSafeInteger(k) || k <= HANDOFF_EPOCH) return null;
  if (typeof ek !== 'string' || !XKEY_RE.test(ek)) return null;
  if (typeof re !== 'number' || !Number.isSafeInteger(re) || re <= HANDOFF_EPOCH) return null;
  if (typeof rk !== 'string' || !XKEY_RE.test(rk)) return null;
  if (typeof ct !== 'string' || ct.length === 0 || ct.length > MAX_CT_CHARS || !/^[A-Za-z0-9_-]+$/.test(ct)) return null;
  if (typeof sig !== 'string' || !SIG_RE.test(sig)) return null;
  return { v, id, from, to, ts, k, ek, re, rk, ct, sig };
}

/** An opened v3 envelope: who sent it, its id and time, and what was inside. */
export interface OldOpened extends Opened {
  from: string;
  id: string;
  ts: number;
}

/**
 * Opens a v3 envelope addressed to `me`, while the window is open. null: not
 * a v3 envelope, the window is over, not signed by its sender, or it does not
 * decrypt. `now` is a parameter so a test can set the clock.
 */
export function openOld(me: { seed: Uint8Array; pub: string }, raw: unknown, secretFor: SecretFor, now: number): OldOpened | null {
  if (now >= LEGACY_CUTOFF + LEGACY_WINDOW_MS) return null;
  const e = parseOld(raw);
  if (!e || e.to !== me.pub) return null;
  const head = [String(e.v), e.id, e.from, e.to, String(e.ts), String(e.k), e.ek, String(e.re), e.rk];
  if (!verify(e.from, e.sig, canonical(CTX_MSG, [...head, e.ct]))) return null;
  const ct = fromB64url(e.ct);
  const mine = secretFor(e.k);
  if (!mine || !ct || ct.length < 17) return null;
  try {
    const ikm = concat([dh(mine.x, e.ek), accountSecret(me.seed, e.from)]);
    const out = hkdf(sha256, ikm, undefined, canonical(CTX_KDF_V3, [e.from, e.to, String(e.k), e.ek, mine.pub.x]), 56);
    const plain = xchacha20poly1305(out.subarray(0, 32), out.subarray(32), canonical(CTX_AEAD_V3, head)).decrypt(ct);
    return { from: e.from, id: e.id, ts: e.ts, ...readPlain(plain) };
  } catch {
    return null;
  }
}
