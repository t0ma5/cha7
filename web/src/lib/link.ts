// Linking a new device: the old device encrypts its account, contacts and
// text history with a fresh key, uploads it to a 10-minute "link drop" and
// shows https://…/#link=<id>.<key> as a QR code. The key never reaches the
// server (it lives in the URL fragment). Whoever has the link gets the
// account, so it is shown only on the old device's screen.

import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import {
  H_FROM,
  H_SIG,
  H_TS,
  LINK_CODE_ALPHABET,
  LINK_PART_BYTES,
  LINK_TTL_MS,
  MAX_LINK_PARTS,
  concat,
  fromB64url,
  fromUtf8,
  linkAD,
  linkPutSigningBytes,
  normalizeLinkCode,
  randomBytes,
  toB64url,
  utf8,
} from '@cha7/shared';
import type { Identity, StoredIdentity } from './identity.ts';
import type { Contact, Message } from './db.ts';

interface Bundle {
  v: 1;
  identity: Omit<StoredIdentity, 'seed'> & { seed: string };
  contacts: Contact[];
  messages: Message[];
}

/** Bundle key = scrypt(QR secret + typed code). A leaked QR alone opens nothing. */
async function bundleKey(id: string, qrSecret: string, code: string): Promise<Uint8Array> {
  return scryptAsync(utf8(`${qrSecret}:${normalizeLinkCode(code)}`), utf8(`cha7-link:${id}`), {
    N: 2 ** 15,
    r: 8,
    p: 1,
    dkLen: 32,
  });
}

function newCode(): string {
  const b = randomBytes(8);
  return [...b].map((x) => LINK_CODE_ALPHABET[x & 31]).join('');
}

export const formatCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

export interface LinkResult {
  identity: StoredIdentity;
  contacts: Contact[];
  messages: Message[];
}

/** Room for the bundle's JSON: every part, minus nonce, tag and some slack. */
const LINK_BUDGET = MAX_LINK_PARTS * LINK_PART_BYTES - 24 - 16 - 4096;

/**
 * The newest messages whose JSON fits in `budget` bytes (UTF-8), oldest
 * first. A history too big for a link no longer blocks linking: the oldest
 * messages stay on the old device (a backup carries everything).
 */
export function newestThatFit<T>(messages: T[], budget: number, ts: (m: T) => number): T[] {
  const byAge = [...messages].sort((a, b) => ts(b) - ts(a));
  const out: T[] = [];
  let used = 0;
  for (const m of byAge) {
    used += utf8(JSON.stringify(m)).length + 1; // + comma
    if (used > budget) break;
    out.push(m);
  }
  return out.reverse();
}

/** Uploads the encrypted bundle. Returns the link to show as a QR code, its
 *  expiry, and how many old messages didn't fit (they stay on this device). */
export async function createLink(
  me: Identity,
  contacts: Contact[],
  messages: Message[],
): Promise<{ link: string; code: string; exp: number; left: number }> {
  const { pub: _p, sign: _s, xSecret: _x, seed, ...rest } = me;
  // Media files stay on this device; the new one shows them as unavailable.
  const all = messages.map((m) =>
    m.media ? { ...m, media: { ...m.media, have: false, uploaded: true, error: 'Not on this device' } } : m,
  );
  const base: Bundle = { v: 1, identity: { ...rest, seed: toB64url(seed) }, contacts, messages: [] };
  const room = LINK_BUDGET - utf8(JSON.stringify(base)).length;
  if (room < 0) throw new Error('Your contact list is too big to copy with a link. Use a backup instead.');
  const msgs = newestThatFit(all, room, (m) => m.ts);
  const bundle: Bundle = { ...base, messages: msgs };
  const id = toB64url(randomBytes(16));
  const qrSecret = toB64url(randomBytes(32));
  const code = newCode();
  const key = await bundleKey(id, qrSecret, code);
  const nonce = randomBytes(24);
  const data = concat([nonce, xchacha20poly1305(key, nonce, linkAD(id)).encrypt(utf8(JSON.stringify(bundle)))]);
  const n = Math.ceil(data.length / LINK_PART_BYTES);
  if (n > MAX_LINK_PARTS) throw new Error('Your chat history is too big to copy. Use a backup instead.');
  for (let i = 0; i < n; i++) {
    const body = data.subarray(i * LINK_PART_BYTES, (i + 1) * LINK_PART_BYTES);
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
    const ts = Date.now();
    const res = await fetch(`/api/linkput?id=${id}&part=${i}&n=${n}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        [H_FROM]: me.pub,
        [H_TS]: String(ts),
        [H_SIG]: me.sign(linkPutSigningBytes(id, i, n, ts, hash)),
      },
      body,
    }).catch(() => null);
    if (!res || !res.ok) throw new Error(res ? `Upload failed (${res.status}).` : 'No connection.');
  }
  return { link: `${location.origin}/#link=${id}.${qrSecret}`, code, exp: Date.now() + LINK_TTL_MS, left: all.length - msgs.length };
}

/** Downloads and decrypts a link bundle on the new device. */
export async function fetchLink(id: string, qrSecret: string, code: string): Promise<LinkResult> {
  if (!fromB64url(qrSecret) || normalizeLinkCode(code).length !== 8) throw new Error('Type the 8-character code shown on your other device.');
  const key = await bundleKey(id, qrSecret, code);
  const parts: Uint8Array[] = [];
  let total = 1;
  for (let i = 0; i < total; i++) {
    const res = await fetch(`/api/linkget?id=${id}&part=${i}`).catch(() => null);
    if (!res) throw new Error('No connection.');
    if (res.status === 404) throw new Error('This link expired or was already cleaned up. Make a new one.');
    if (!res.ok) throw new Error(`Download failed (${res.status}).`);
    if (i === 0) total = Math.min(MAX_LINK_PARTS, Math.max(1, Number(res.headers.get('Cha7-Total')) || 1));
    parts.push(new Uint8Array(await res.arrayBuffer()));
  }
  const data = concat(parts);
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(key, data.subarray(0, 24), linkAD(id)).decrypt(data.subarray(24));
  } catch {
    throw new Error('Wrong code (or the link was changed). Check the code on your other device.');
  }
  // Linked: remove the bundle from the server right away.
  await fetch(`/api/linkdone?id=${id}`, { method: 'POST' }).catch(() => {});
  const b = JSON.parse(fromUtf8(plain)) as Bundle;
  const seed = fromB64url(b.identity.seed);
  if (b.v !== 1 || !seed || seed.length !== 32) throw new Error('This link is damaged.');
  return {
    identity: { ...b.identity, seed, v: 1 },
    contacts: Array.isArray(b.contacts) ? b.contacts : [],
    messages: Array.isArray(b.messages) ? b.messages : [],
  };
}
