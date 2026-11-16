// Linking a new device: the old device encrypts its account, contacts and
// text history with a fresh key, uploads it to a 10-minute "link drop" and
// shows https://…/#link=<id>.<key> as a QR code. The key never reaches the
// server (it lives in the URL fragment). Whoever has the link gets the
// account, so it is shown only on the old device's screen.

import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  H_FROM,
  H_SIG,
  H_TS,
  LINK_PART_BYTES,
  LINK_TTL_MS,
  MAX_LINK_PARTS,
  concat,
  fromB64url,
  fromUtf8,
  linkAD,
  linkPutSigningBytes,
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

export interface LinkResult {
  identity: StoredIdentity;
  contacts: Contact[];
  messages: Message[];
}

/** Uploads the encrypted bundle. Returns the link to show as a QR code and its expiry. */
export async function createLink(me: Identity, contacts: Contact[], messages: Message[]): Promise<{ link: string; exp: number }> {
  const { pub: _p, sign: _s, xSecret: _x, seed, ...rest } = me;
  // Media files stay on this device; the new one shows them as unavailable.
  const msgs = messages.map((m) =>
    m.media ? { ...m, media: { ...m.media, have: false, uploaded: true, error: 'Not on this device' } } : m,
  );
  const bundle: Bundle = { v: 1, identity: { ...rest, seed: toB64url(seed) }, contacts, messages: msgs };
  const id = toB64url(randomBytes(16));
  const key = randomBytes(32);
  const nonce = randomBytes(24);
  const data = concat([nonce, xchacha20poly1305(key, nonce, linkAD(id)).encrypt(utf8(JSON.stringify(bundle)))]);
  const n = Math.ceil(data.length / LINK_PART_BYTES);
  if (n > MAX_LINK_PARTS) throw new Error('Your chat history is too big to copy (over 8 MB of text).');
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
  return { link: `${location.origin}/#link=${id}.${toB64url(key)}`, exp: Date.now() + LINK_TTL_MS };
}

/** Downloads and decrypts a link bundle on the new device. */
export async function fetchLink(id: string, keyB64: string): Promise<LinkResult> {
  const key = fromB64url(keyB64);
  if (!key || key.length !== 32) throw new Error('This link is damaged.');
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
    throw new Error('This link is damaged or was changed.');
  }
  const b = JSON.parse(fromUtf8(plain)) as Bundle;
  const seed = fromB64url(b.identity.seed);
  if (b.v !== 1 || !seed || seed.length !== 32) throw new Error('This link is damaged.');
  return {
    identity: { ...b.identity, seed, v: 1 },
    contacts: Array.isArray(b.contacts) ? b.contacts : [],
    messages: Array.isArray(b.messages) ? b.messages : [],
  };
}
