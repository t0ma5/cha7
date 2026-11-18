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

/** Room for the (gzipped) bundle: every part, minus nonce, tag and some slack. */
const LINK_BUDGET = MAX_LINK_PARTS * LINK_PART_BYTES - 24 - 16 - 4096;
/** A bundle never unpacks to more than this (a damaged or hostile one can't fill memory). */
const MAX_UNPACKED = 256 * 1024 * 1024;

/** gzip, with the browser's own CompressionStream (iOS 16.4+): chat text shrinks about 4–6×. */
export async function gzip(b: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([b as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** Browsers without CompressionStream (iOS before 16.4) send the bundle as plain JSON. */
const canGzip = () => typeof CompressionStream !== 'undefined';

/** gzip where the browser can, else the bytes as they are (unpackBundle reads both). */
const squeeze = (b: Uint8Array): Promise<Uint8Array> => (canGzip() ? gzip(b) : Promise.resolve(b));

export async function gunzip(b: Uint8Array, max = MAX_UNPACKED): Promise<Uint8Array> {
  const reader = new Blob([b as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new Error('This link is damaged.');
    }
    parts.push(value);
  }
  return concat(parts);
}

/**
 * Packs the bundle into at most `budget` bytes (gzipped where the browser
 * can). If the whole history doesn't fit, keeps the newest messages that do:
 * it estimates from the compression ratio and tries again, each round with
 * fewer messages, and in the end with none. Only when the account and
 * contacts alone don't fit does it give up.
 */
export async function packBundle<T extends { ts: number }>(
  base: object,
  all: T[],
  budget: number,
  zip: (b: Uint8Array) => Promise<Uint8Array> = squeeze,
): Promise<{ packed: Uint8Array; kept: number }> {
  const baseLen = utf8(JSON.stringify(base)).length;
  let msgs = all;
  for (let round = 0; ; round++) {
    const json = utf8(JSON.stringify({ ...base, messages: msgs }));
    const packed = await zip(json);
    if (packed.length <= budget) return { packed, kept: msgs.length };
    if (!msgs.length) throw new Error('Your contact list is too big to copy with a link. Use a backup instead.');
    const ratio = json.length / packed.length;
    const room = round < 6 ? Math.floor(budget * ratio * (0.95 - round * 0.1)) - baseLen : 0;
    const next = room > 0 ? newestThatFit(all, room, (m) => m.ts) : [];
    // Every round must shrink; when the estimate can't, the link goes without history.
    msgs = next.length < msgs.length ? next : [];
  }
}

/**
 * Reads a decrypted bundle: gzipped (starts with the gzip magic bytes 1f 8b)
 * or plain JSON (starts with "{"), as written by a browser without
 * CompressionStream.
 */
export async function unpackBundle(plain: Uint8Array): Promise<unknown> {
  const zipped = plain[0] === 0x1f && plain[1] === 0x8b;
  if (zipped && typeof DecompressionStream === 'undefined')
    throw new Error("This browser is too old to open this link. Update it, or use a backup instead.");
  try {
    return JSON.parse(fromUtf8(zipped ? await gunzip(plain) : plain));
  } catch {
    throw new Error('This link is damaged.');
  }
}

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
  const base: Omit<Bundle, 'messages'> = { v: 1, identity: { ...rest, seed: toB64url(seed) }, contacts };
  const { packed, kept } = await packBundle(base, all, LINK_BUDGET);
  const id = toB64url(randomBytes(16));
  const qrSecret = toB64url(randomBytes(32));
  const code = newCode();
  const key = await bundleKey(id, qrSecret, code);
  const nonce = randomBytes(24);
  const data = concat([nonce, xchacha20poly1305(key, nonce, linkAD(id)).encrypt(packed)]);
  const n = Math.ceil(data.length / LINK_PART_BYTES);
  if (n > MAX_LINK_PARTS) throw new Error('Too big to copy with a link. Use a backup instead.');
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
  return { link: `${location.origin}/#link=${id}.${qrSecret}`, code, exp: Date.now() + LINK_TTL_MS, left: all.length - kept };
}

/** Downloads and decrypts a link bundle on the new device. */
/**
 * Downloaded bundles (still encrypted), by link id. The server allows one
 * download, so a mistyped code is retried against this copy, not the server.
 * Memory only: gone on reload, like the link page itself.
 */
const downloaded = new Map<string, Uint8Array>();

async function download(id: string): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 1;
  for (let i = 0; i < total; i++) {
    const res = await fetch(`/api/linkget?id=${id}&part=${i}`).catch(() => null);
    if (!res) throw new Error('No connection. Make a new link on your other device and try again.');
    if (res.status === 404)
      throw new Error('This link was already used or has expired. Make a new one on your other device. (Didn’t use it? Check your devices there.)');
    if (!res.ok) throw new Error(`Download failed (${res.status}). Make a new link and try again.`);
    if (i === 0) total = Math.min(MAX_LINK_PARTS, Math.max(1, Number(res.headers.get('Cha7-Total')) || 1));
    parts.push(new Uint8Array(await res.arrayBuffer()));
  }
  return concat(parts);
}

export async function fetchLink(id: string, qrSecret: string, code: string): Promise<LinkResult> {
  if (!fromB64url(qrSecret) || normalizeLinkCode(code).length !== 8) throw new Error('Type the 8-character code shown on your other device.');
  const key = await bundleKey(id, qrSecret, code);
  let data = downloaded.get(id);
  if (!data) {
    data = await download(id);
    downloaded.set(id, data);
  }
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(key, data.subarray(0, 24), linkAD(id)).decrypt(data.subarray(24));
  } catch {
    // The download stays here: typing the code again doesn't need the server.
    throw new Error('Wrong code (or the link was changed). Check the code on your other device and type it again.');
  }
  const b = (await unpackBundle(plain)) as Partial<Bundle> | null;
  const seed = typeof b?.identity?.seed === 'string' ? fromB64url(b.identity.seed) : null;
  if (!b || !b.identity || b.v !== 1 || !seed || seed.length !== 32) throw new Error('This link is damaged.');
  // Linked: remove what is left on the server right away (its one download
  // is used up anyway) and forget the copy here.
  downloaded.delete(id);
  await fetch(`/api/linkdone?id=${id}`, { method: 'POST' }).catch(() => {});
  return {
    identity: { ...b.identity, seed, v: 1 },
    contacts: Array.isArray(b.contacts) ? b.contacts : [],
    messages: Array.isArray(b.messages) ? b.messages : [],
  };
}
