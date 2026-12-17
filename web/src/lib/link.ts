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
  cleanDeviceNames,
  concat,
  fromB64url,
  fromUtf8,
  linkAD,
  linkPutSigningBytes,
  normalizeLinkCode,
  randomBytes,
  toB64url,
  utf8,
  type DeviceNames,
} from '@cha7/shared';
import type { Identity, StoredIdentity } from './identity.ts';
import { kvDel, kvGet, kvSet, type Contact, type Message } from './db.ts';
import type { Chain } from './e2e.ts';
import { packChain, unpackChain } from './keys.ts';
import { cleanHeld, type HeldPack } from './held.ts';
import { carryOnce } from './once.ts';
import { HeldError, heldFetch, signedFetch } from './clock.ts';

/** v2: carries the chain of rotating keys (e2e.ts), so the new device reads and rotates like the old one. v1 is refused. */
const BUNDLE_VERSION = 2;

interface Bundle {
  v: typeof BUNDLE_VERSION;
  identity: Omit<StoredIdentity, 'seed'> & { seed: string };
  /** The chain of rotating keys: oldest kept epoch and its chain key. */
  fs: { e: number; ck: string };
  contacts: Contact[];
  /** Group chats (their rows, with the signed state). Optional: a bundle may have none. */
  groups?: Contact[];
  /** The names of my devices (theirs and the ones I typed), so the new device shows them at once. Optional: there may be none. */
  devices?: DeviceNames;
  /** My reminders and scheduled messages that still wait (lib/held.ts). Optional: there may be none. */
  held?: HeldPack;
  messages: Message[];
}

/**
 * Bundle key = scrypt(QR secret + typed code). A leaked QR alone opens nothing
 * at once: whoever has the QR AND the encrypted bundle (the server's copy)
 * must still guess the code, 2^40 tries of this scrypt at most (N = 2^17, as
 * for a backup: about 128 MiB and a second or so each). Costly, not
 * impossible. Run once per link on each of the two devices.
 */
async function bundleKey(id: string, qrSecret: string, code: string): Promise<Uint8Array> {
  return scryptAsync(utf8(`${qrSecret}:${normalizeLinkCode(code)}`), utf8(`cha7-link:${id}`), {
    N: 2 ** 17,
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
  chain: Chain;
  contacts: Contact[];
  groups: Contact[];
  messages: Message[];
  /** Checked and cleaned (devices.ts `cleanDeviceNames`). */
  devices: DeviceNames;
  /** Checked and cleaned (held.ts `cleanHeld`); none: undefined. */
  held?: HeldPack;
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

/** A contact's row without their profile photo. */
function withoutPhoto(c: Contact): Contact {
  const { av: _av, ...rest } = c;
  return rest;
}

/** Uploads the encrypted bundle. Returns the link to show as a QR code, its
 *  expiry, and how many old messages didn't fit (they stay on this device). */
export async function createLink(
  me: Identity,
  chain: Chain,
  contacts: Contact[],
  messages: Message[],
  devices: DeviceNames = {},
  held?: HeldPack,
): Promise<{ link: string; code: string; exp: number; left: number }> {
  const { pub: _p, sign: _s, xSecret: _x, seed, ...rest } = me;
  // Media files stay on this device; the new one shows them as unavailable.
  // A view-once message goes along without any content (only what it was).
  // (A disappearing message that is past its time doesn't go along.)
  const all = messages.filter((m) => m.exp === undefined || m.exp > Date.now()).map(carryOnce).map((m) =>
    m.media ? { ...m, media: { ...m.media, have: false, uploaded: true, error: 'Not on this device', removed: undefined } } : m,
  );
  // `contacts` is the whole chat list: people and group chats go in apart.
  const base: Omit<Bundle, 'messages'> = {
    v: BUNDLE_VERSION, identity: { ...rest, seed: toB64url(seed) }, fs: packChain(chain),
    contacts: contacts.filter((c) => !c.group), groups: contacts.filter((c) => !!c.group),
    ...(Object.keys(devices).length ? { devices: cleanDeviceNames(devices) } : {}),
    ...(held ? { held } : {}),
  };
  // Profile photos don't shrink: with very many contacts they alone could fill the link. Past half
  // of it they stay behind (a backup carries them; a contact's comes again when they change it).
  // (My own, on the row of the chat with myself, always goes along.)
  if (utf8(JSON.stringify(base.contacts)).length > LINK_BUDGET / 2) base.contacts = base.contacts.map((c) => (c.pub === me.pub ? c : withoutPhoto(c)));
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
    const res = await signedFetch((ts) => ({
      url: `/api/linkput?id=${id}&part=${i}&n=${n}`,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          [H_FROM]: me.pub,
          [H_TS]: String(ts),
          [H_SIG]: me.sign(linkPutSigningBytes(id, i, n, ts, hash)),
        },
        body,
      },
    })).catch((e: unknown) => {
      if (e instanceof HeldError) throw e; // not sent: the server asked to wait (the message says until when)
      return null;
    });
    if (!res || !res.ok) throw new Error(res ? `Upload failed (${res.status}).` : 'No connection.');
  }
  return { link: `${location.origin}/#link=${id}.${qrSecret}`, code, exp: Date.now() + LINK_TTL_MS, left: all.length - kept };
}

// ---------- Download (new device) ----------

/**
 * A linking error. `retry` = the same link may still work: try again without
 * making a new one (no connection, a server hiccup, a mistyped code).
 */
export class LinkError extends Error {
  retry: boolean;
  constructor(message: string, retry = false) {
    super(message);
    this.retry = retry;
  }
}

/**
 * The download (still encrypted) is kept on the device until linking worked or
 * was given up: kv "linkdl" says which link and how many parts are here, kv
 * "linkdl:<i>" holds part i. The server hands out part 0 once, so
 *  - a mistyped code is tried again against this copy, not the server;
 *  - a download that broke off goes on from the part it stopped at;
 *  - a tab the phone threw away (or a reload) loses nothing: open the same
 *    link again and it carries on.
 * Nothing stays in memory between tries. Without the QR secret and the typed
 * code the copy is useless; it is deleted on success, on "Use a different
 * link", when the link turns out damaged or expired, and after an hour.
 */
const DL_META = 'linkdl';
const dlPart = (i: number) => `linkdl:${i}`;
const DL_KEEP_MS = 60 * 60 * 1000;

interface DlMeta {
  id: string;
  total: number;
  /** Parts 0..got-1 are stored. */
  got: number;
  at: number;
}

/** Where the download is kept (IndexedDB kv; memory if the browser refuses, and in tests). */
export interface LinkStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
}

const mem = new Map<string, unknown>();
const kvStore: LinkStore = {
  async get<T>(key: string): Promise<T | undefined> {
    try {
      const v = await kvGet<T>(key);
      if (v !== undefined) return v;
    } catch {
      // storage refused: the memory copy below
    }
    return mem.get(key) as T | undefined;
  },
  async set(key, value) {
    try {
      await kvSet(key, value);
      mem.delete(key);
    } catch {
      mem.set(key, value);
    }
  },
  async del(key) {
    mem.delete(key);
    try {
      await kvDel(key);
    } catch {
      // nothing stored there
    }
  },
};

const validMeta = (m: unknown): m is DlMeta => {
  const x = m as DlMeta | undefined;
  return (
    typeof x === 'object' && x !== null && typeof x.id === 'string' && typeof x.at === 'number' &&
    Number.isInteger(x.total) && x.total >= 1 && x.total <= MAX_LINK_PARTS &&
    Number.isInteger(x.got) && x.got >= 0 && x.got <= x.total
  );
};

/** Deletes the kept download (all parts). Cheap when there is none: one read. */
export async function forgetLink(store: LinkStore = kvStore): Promise<void> {
  if ((await store.get(DL_META)) === undefined) return;
  for (let i = 0; i < MAX_LINK_PARTS; i++) await store.del(dlPart(i));
  await store.del(DL_META);
}

/** Deletes a kept download nobody came back to within the hour. */
export async function forgetStaleLink(store: LinkStore = kvStore): Promise<void> {
  const m = await store.get<DlMeta>(DL_META);
  if (m !== undefined && (!validMeta(m) || Date.now() - m.at > DL_KEEP_MS)) await forgetLink(store);
}

const USED = 'This link was already used or has expired. Make a new one on your other device. (Didn’t use it? Check your devices there.)';

/**
 * Fetches the parts that aren't on this device yet. Only part 0 is one-shot
 * on the server; parts i > 0 can be asked for again until the drop expires
 * (2 min + 1 min per part after part 0 was read).
 */
async function download(id: string, store: LinkStore): Promise<Uint8Array> {
  let meta = await store.get<DlMeta>(DL_META);
  if (meta !== undefined && (!validMeta(meta) || meta.id !== id || Date.now() - meta.at > DL_KEEP_MS)) {
    await forgetLink(store); // another link, or one given up long ago
    meta = undefined;
  }
  const parts: Uint8Array[] = [];
  let total = meta?.total ?? 1;
  const at = meta?.at ?? Date.now();
  for (let i = 0; i < (meta?.got ?? 0); i++) {
    const p = await store.get<Uint8Array>(dlPart(i));
    if (!(p instanceof Uint8Array)) break; // a part went missing: fetch from here again
    parts.push(p);
  }
  for (let i = parts.length; i < total; i++) {
    const again =
      i === 0
        ? 'Check it and try again. (If it then says the link was used, make a new one.)'
        : 'Check it and try again: the download goes on where it stopped.';
    const res = await heldFetch(`/api/linkget?id=${id}&part=${i}`, undefined, true).catch((e: unknown) => {
      if (e instanceof HeldError) throw new LinkError(e.message, true);
      return null;
    });
    if (!res) throw new LinkError(`No connection. ${again}`, true);
    if (res.status === 404) {
      await forgetLink(store);
      throw new LinkError(i === 0 ? USED : 'This link expired before the download finished. Make a new one on your other device.');
    }
    if (!res.ok) throw new LinkError(`Download failed (${res.status}). Try again in a moment; if it keeps failing, make a new link.`, true);
    const n = i === 0 ? Math.min(MAX_LINK_PARTS, Math.max(1, Number(res.headers.get('Cha7-Total')) || 1)) : total;
    let body: Uint8Array;
    try {
      body = new Uint8Array(await res.arrayBuffer());
    } catch {
      // Part 0 was handed out and can't be asked for again; later parts can.
      if (i === 0) throw new LinkError('The connection dropped while the link was being read. Make a new link on your other device.');
      throw new LinkError(`No connection. ${again}`, true);
    }
    total = n;
    // The count first, then the part, then the new count: a part is never
    // counted before it is stored, and "linkdl" exists whenever a part does.
    if (i === 0) await store.set(DL_META, { id, total, got: 0, at } satisfies DlMeta);
    await store.set(dlPart(i), body);
    await store.set(DL_META, { id, total, got: i + 1, at } satisfies DlMeta);
    parts.push(body);
  }
  return concat(parts);
}

/** Downloads (or picks up the kept download) and decrypts a link bundle on the new device. */
export async function fetchLink(id: string, qrSecret: string, code: string, store: LinkStore = kvStore): Promise<LinkResult> {
  if (!fromB64url(qrSecret) || normalizeLinkCode(code).length !== 8)
    throw new LinkError('Type the 8-character code shown on your other device.', true);
  const key = await bundleKey(id, qrSecret, code);
  const data = await download(id, store);
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(key, data.subarray(0, 24), linkAD(id)).decrypt(data.subarray(24));
  } catch {
    // The download stays on the device: typing the code again doesn't need the server.
    throw new LinkError('Wrong code (or the link was changed). Check the code on your other device and type it again.', true);
  }
  let b: Partial<Bundle> | null;
  try {
    b = (await unpackBundle(plain)) as Partial<Bundle> | null;
  } catch (e) {
    await forgetLink(store);
    throw e;
  }
  const seed = typeof b?.identity?.seed === 'string' ? fromB64url(b.identity.seed) : null;
  const chain = unpackChain(b?.fs);
  if (!b || !b.identity || b.v !== BUNDLE_VERSION || !seed || seed.length !== 32 || !chain) {
    await forgetLink(store);
    // A link from a device still running an older cha7 has no rotating keys in it.
    throw new LinkError((b as { v?: unknown } | null)?.v === 1 ? 'Your other device runs an older cha7. Reload cha7 there, then make a new link.' : 'This link is damaged.');
  }
  // Linked: forget the copy here and remove what is left on the server right
  // away (its one download is used up anyway).
  await forgetLink(store);
  await heldFetch(`/api/linkdone?id=${id}`, { method: 'POST' }, true).catch(() => {});
  return {
    identity: { ...b.identity, seed, v: 1 },
    chain,
    contacts: Array.isArray(b.contacts) ? b.contacts : [],
    groups: Array.isArray(b.groups) ? b.groups : [],
    messages: Array.isArray(b.messages) ? b.messages : [],
    devices: cleanDeviceNames(b.devices),
    held: cleanHeld(b.held),
  };
}
