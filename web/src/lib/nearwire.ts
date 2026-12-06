// Nearby: a P2P chat set up with no server at all. The two WebRTC session
// descriptions travel as QR codes from screen to camera, so it works on a
// wifi or hotspot that has no internet.
//
// A whole SDP is far too big for a QR code that scans well, so only what the
// other side can't know goes into the code: the ICE user name and password,
// the DTLS fingerprint, the DTLS role and the host candidates. The rest of a
// data-channel SDP is the same every time and is rebuilt here.
//
//   byte 0        version (high 4 bits), DTLS role (bits 3-2), answer (bit 0)
//   ice-ufrag     length, then 6 bits per character
//   ice-pwd       the same
//   fingerprint   32 bytes (SHA-256 of the DTLS certificate)
//   candidates    count, then per candidate: kind, address, port (2 bytes)
//   tag           16 bytes: HMAC-SHA256 under a key only the two accounts can make
//
// The tag is what makes it safe: the key comes from the two account keys
// (X25519 of mine and theirs), so only this contact can have made a code I
// accept, and only for me. It covers the fingerprint, so the encrypted
// channel that opens ends at that contact's device and nobody else's. An
// answer's tag also covers the offer it answers. A copied code is useless to
// anyone else: they don't hold the certificate behind the fingerprint.
//
// As text the bytes are base45 behind a prefix, all in the QR "alphanumeric"
// set (5.5 bits a character, where base64 in byte mode would take 8).
// Pure (no DOM, no WebRTC): the unit test runs it in Node.

import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromB64url, utf8 } from '@cha7/shared';

/** Only this purpose uses it, so no other QR code (an invite, a safety number) can pass as one. */
export const NEAR_QR_PREFIX = 'CHA7N:';
const VERSION = 1;
const TAG_BYTES = 16;
/** More would only make the code denser: one that works is enough. */
export const NEAR_MAX_CANDS = 4;
/** IPv6 addresses take 16 bytes each and a LAN nearly always has IPv4. */
const NEAR_MAX_V6 = 2;
const KEY_INFO = utf8('cha7 nearby v1 key');
const TAG_INFO = utf8('cha7 nearby v1 tag');

export type NearSetup = 'actpass' | 'active' | 'passive';
const SETUPS: readonly NearSetup[] = ['actpass', 'active', 'passive'];

export interface NearCand {
  /** An IPv4 address, an IPv6 address, or an mDNS name ("<uuid>.local"). */
  addr: string;
  port: number;
}

/** What one side tells the other. */
export interface NearDesc {
  answer: boolean;
  setup: NearSetup;
  ufrag: string;
  pwd: string;
  /** SHA-256 fingerprint of the DTLS certificate, 32 bytes. */
  fp: Uint8Array;
  cands: NearCand[];
}

// ---------- SDP -> essentials ----------

const UUID_LOCAL_RE = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/;
const NAME_LOCAL_RE = /^[a-z0-9][a-z0-9.-]{0,56}\.local$/;
const ICE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function v4Bytes(addr: string): Uint8Array | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((n) => n <= 255) ? Uint8Array.from(b) : null;
}

/** An IPv6 address as 16 bytes (with or without "::"). Not one with a zone ("%wlan0"), which means nothing on another device. */
function v6Bytes(addr: string): Uint8Array | null {
  if (!/^[0-9a-f:]+$/i.test(addr) || !addr.includes(':')) return null;
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const groups = (s: string) => (s === '' ? [] : s.split(':'));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  const gap = 8 - head.length - tail.length;
  if (halves.length === 2 ? gap < 1 : gap !== 0) return null;
  const all = [...head, ...Array<string>(gap).fill('0'), ...tail];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = all[i]!;
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    out[2 * i] = n >> 8;
    out[2 * i + 1] = n & 255;
  }
  return out;
}

const v6Text = (b: Uint8Array): string => Array.from({ length: 8 }, (_, i) => ((b[2 * i]! << 8) | b[2 * i + 1]!).toString(16)).join(':');
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Which candidates go first when there are more than fit: the ones most likely to work on a LAN. */
function rank(addr: string): number {
  const v4 = v4Bytes(addr);
  if (v4) {
    const [a, b] = [v4[0]!, v4[1]!];
    const lan = a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254);
    return lan ? 0 : 1;
  }
  return addr.endsWith('.local') ? 2 : 3;
}

/**
 * The essentials of my own SDP, once ICE gathering is done. Throws if the
 * SDP isn't the plain one-data-channel kind this module rebuilds on the
 * other side (then the code would describe a connection that can't open).
 */
export function sdpToNear(sdp: string, answer: boolean): NearDesc {
  const lines = sdp.split(/\r?\n/);
  const one = (re: RegExp): string => {
    const hits = lines.map((l) => re.exec(l)).filter((m) => m !== null);
    if (hits.length !== 1) throw new Error('sdp: ' + re.source);
    return hits[0]![1]!;
  };
  if (lines.filter((l) => l.startsWith('m=')).length !== 1) throw new Error('sdp: media');
  one(/^(m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel)$/);
  if (one(/^a=mid:(.+)$/) !== '0') throw new Error('sdp: mid');
  if (one(/^a=sctp-port:(\d+)$/) !== '5000') throw new Error('sdp: sctp-port');
  const setup = one(/^a=setup:(\w+)$/) as NearSetup;
  if (!SETUPS.includes(setup) || (setup === 'actpass') === answer) throw new Error('sdp: setup');
  const ufrag = one(/^a=ice-ufrag:(.+)$/);
  const pwd = one(/^a=ice-pwd:(.+)$/);
  const fpHex = one(/^a=fingerprint:sha-256 ([0-9A-Fa-f:]+)$/i).replace(/:/g, '');
  if (!/^[0-9A-Fa-f]{64}$/.test(fpHex)) throw new Error('sdp: fingerprint');
  const fp = Uint8Array.from(fpHex.match(/../g)!, (h) => parseInt(h, 16));

  const cands: NearCand[] = [];
  for (const l of lines) {
    // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...
    const m = /^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host( |$)/i.exec(l);
    if (!m) continue;
    const addr = m[1]!.toLowerCase();
    const port = Number(m[2]);
    if (port < 1 || port > 65535 || candBytes({ addr, port }) === null) continue;
    if (!cands.some((c) => c.addr === addr && c.port === port)) cands.push({ addr, port });
  }
  cands.sort((a, b) => rank(a.addr) - rank(b.addr));
  let v6 = 0;
  const kept = cands.filter((c) => rank(c.addr) !== 3 || ++v6 <= NEAR_MAX_V6).slice(0, NEAR_MAX_CANDS);
  const d: NearDesc = { answer, setup, ufrag, pwd, fp, cands: kept };
  packNear(d); // throws if the ICE strings can't be packed
  return d;
}

// ---------- essentials -> SDP ----------

/**
 * A full SDP from the essentials, for setRemoteDescription. `withCands`
 * false leaves the candidates out. Everything but the essentials is what
 * every browser writes for one data channel.
 */
export function nearToSdp(d: NearDesc, withCands = true): string {
  // Any number will do as the session id; this one is stable for a description.
  const id = d.fp.slice(0, 6).reduce((n, b) => n * 256 + b, 0);
  const lines = [
    'v=0',
    `o=- ${id} 2 IN IP4 127.0.0.1`,
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    ...(withCands ? d.cands.map((c, i) => `a=candidate:${i + 1} 1 udp ${126 * 16777216 + (65535 - i) * 256 + 255} ${c.addr} ${c.port} typ host`) : []),
    `a=ice-ufrag:${d.ufrag}`,
    `a=ice-pwd:${d.pwd}`,
    // More candidates could still come, as far as the browser knows: it then keeps trying for longer.
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${Array.from(d.fp, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':')}`,
    `a=setup:${d.setup}`,
    'a=mid:0',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
  ];
  return lines.join('\r\n') + '\r\n';
}

// ---------- essentials <-> bytes ----------

/** An ICE user name or password (letters, digits, + and /): its length, then 6 bits a character. */
function packIce(s: string): Uint8Array {
  if (s.length < 1 || s.length > 255) throw new Error('ice: length');
  const out = new Uint8Array(1 + Math.ceil((s.length * 6) / 8));
  out[0] = s.length;
  let acc = 0;
  let bits = 0;
  let at = 1;
  for (const ch of s) {
    const v = ICE_CHARS.indexOf(ch);
    if (v < 0) throw new Error('ice: character');
    acc = (acc << 6) | v;
    bits += 6;
    while (bits >= 8) {
      bits -= 8;
      out[at++] = (acc >> bits) & 255;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits) out[at] = (acc << (8 - bits)) & 255;
  return out;
}

function candBytes(c: NearCand): Uint8Array | null {
  const port = [c.port >> 8, c.port & 255];
  const v4 = v4Bytes(c.addr);
  if (v4) return Uint8Array.from([0, ...v4, ...port]);
  const v6 = v6Bytes(c.addr);
  if (v6) return Uint8Array.from([1, ...v6, ...port]);
  // What browsers give in place of the address: a random UUID that only devices on this network can look up.
  const u = UUID_LOCAL_RE.exec(c.addr);
  if (u) return Uint8Array.from([2, ...u.slice(1).join('').match(/../g)!.map((h) => parseInt(h, 16)), ...port]);
  if (NAME_LOCAL_RE.test(c.addr)) return Uint8Array.from([3, c.addr.length, ...utf8(c.addr), ...port]);
  return null;
}

/** The bytes of a description, without the tag. */
export function packNear(d: NearDesc): Uint8Array<ArrayBuffer> {
  if (d.fp.length !== 32 || d.cands.length > NEAR_MAX_CANDS) throw new Error('near: shape');
  const cands = d.cands.map((c) => {
    const b = candBytes(c);
    if (!b) throw new Error('near: candidate');
    return b;
  });
  const head = (VERSION << 4) | (SETUPS.indexOf(d.setup) << 2) | (d.answer ? 1 : 0);
  return concat([Uint8Array.of(head), packIce(d.ufrag), packIce(d.pwd), d.fp, Uint8Array.of(cands.length), ...cands]);
}

/** Strict: null unless these are exactly the bytes `packNear` makes. */
export function unpackNear(b: Uint8Array): NearDesc | null {
  let at = 0;
  const take = (n: number): Uint8Array | null => (at + n <= b.length ? b.subarray(at, (at += n)) : null);
  const head = take(1)?.[0];
  if (head === undefined || head >> 4 !== VERSION || (head & 2) !== 0) return null;
  const setup = SETUPS[(head >> 2) & 3];
  const answer = (head & 1) === 1;
  if (!setup || (setup === 'actpass') === answer) return null;
  const ice = (): string | null => {
    const n = take(1)?.[0];
    const raw = n ? take(Math.ceil((n * 6) / 8)) : null;
    if (!n || !raw) return null;
    let s = '';
    for (let i = 0; i < n; i++) {
      const bit = i * 6;
      const two = (raw[bit >> 3]! << 8) | (raw[(bit >> 3) + 1] ?? 0);
      s += ICE_CHARS[(two >> (10 - (bit & 7))) & 63];
    }
    return s;
  };
  const ufrag = ice();
  const pwd = ice();
  const fp = take(32);
  const count = take(1)?.[0];
  if (ufrag === null || pwd === null || !fp || count === undefined || count > NEAR_MAX_CANDS) return null;
  const cands: NearCand[] = [];
  for (let i = 0; i < count; i++) {
    const kind = take(1)?.[0];
    let addr: string;
    if (kind === 0) {
      const a = take(4);
      if (!a) return null;
      addr = a.join('.');
    } else if (kind === 1) {
      const a = take(16);
      if (!a) return null;
      addr = v6Text(a);
    } else if (kind === 2) {
      const a = take(16);
      if (!a) return null;
      const h = hex(a);
      addr = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}.local`;
    } else if (kind === 3) {
      const n = take(1)?.[0];
      const a = n ? take(n) : null;
      if (!a) return null;
      addr = String.fromCharCode(...a);
      if (!NAME_LOCAL_RE.test(addr) || UUID_LOCAL_RE.test(addr)) return null;
    } else {
      return null;
    }
    const p = take(2);
    if (!p) return null;
    const port = (p[0]! << 8) | p[1]!;
    if (port === 0) return null;
    cands.push({ addr, port });
  }
  if (at !== b.length) return null;
  const d: NearDesc = { answer, setup, ufrag, pwd, fp: fp.slice(), cands };
  // One way to write each description: bytes that unpack but would pack differently are not ours.
  try {
    const again = packNear(d);
    if (again.length !== b.length || again.some((x, i) => x !== b[i])) return null;
  } catch {
    return null;
  }
  return d;
}

// ---------- base45 (RFC 9285) ----------

const B45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

export function toBase45(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 2) {
    if (i + 1 < b.length) {
      const v = (b[i]! << 8) | b[i + 1]!;
      s += B45[v % 45]! + B45[Math.floor(v / 45) % 45]! + B45[Math.floor(v / 2025)]!;
    } else {
      s += B45[b[i]! % 45]! + B45[Math.floor(b[i]! / 45)]!;
    }
  }
  return s;
}

export function fromBase45(s: string): Uint8Array<ArrayBuffer> | null {
  if (s.length % 3 === 1) return null;
  const out = new Uint8Array(Math.floor(s.length / 3) * 2 + (s.length % 3 === 2 ? 1 : 0));
  let at = 0;
  for (let i = 0; i < s.length; i += 3) {
    const d = [s[i], s[i + 1], s[i + 2]].map((c) => (c === undefined ? -2 : B45.indexOf(c)));
    if (d[0]! < 0 || d[1]! < 0 || d[2] === -1) return null;
    if (d[2] === -2) {
      const v = d[0]! + d[1]! * 45;
      if (v > 255) return null;
      out[at++] = v;
    } else {
      const v = d[0]! + d[1]! * 45 + d[2]! * 2025;
      if (v > 65535) return null;
      out[at++] = v >> 8;
      out[at++] = v & 255;
    }
  }
  return out;
}

// ---------- the tag ----------

/**
 * The key two accounts share for Nearby: X25519 between my account key and
 * theirs (the same Ed25519 keys contacts already know, turned into X25519
 * as for message encryption). Nobody else can make it. null: not a key.
 */
export function nearKey(myXSecret: Uint8Array, theirPub: string): Uint8Array | null {
  const ed = fromB64url(theirPub);
  if (!ed || ed.length !== 32) return null;
  try {
    // getSharedSecret throws on a low-order point (an all-zero secret anyone could make).
    return hkdf(sha256, x25519.getSharedSecret(myXSecret, ed25519.utils.toMontgomery(ed)), undefined, KEY_INFO, 32);
  } catch {
    return null;
  }
}

/** Who made it, who it is for, the description, and (an answer) the offer it answers: all under the tag. */
function tagOf(key: Uint8Array, from: string, to: string, body: Uint8Array, offer: Uint8Array | null): Uint8Array {
  const f = fromB64url(from);
  const t = fromB64url(to);
  if (!f || !t || f.length !== 32 || t.length !== 32) throw new Error('near: key');
  const len = (n: number) => Uint8Array.of(n >> 8, n & 255);
  return hmac(sha256, key, concat([TAG_INFO, f, t, len(body.length), body, ...(offer ? [len(offer.length), offer] : [])])).subarray(0, TAG_BYTES);
}

export interface NearCode {
  /** What the QR code holds. */
  text: string;
  /** The same as bytes (description and tag): what an answer's tag covers. */
  bytes: Uint8Array;
}

/**
 * My description as a code for `to`. An answer names the offer it answers
 * (`offer`: that code's bytes), so it can't be used with any other.
 */
export function sealNear(d: NearDesc, key: Uint8Array, from: string, to: string, offer: Uint8Array | null = null): NearCode {
  if (d.answer !== (offer !== null)) throw new Error('near: offer');
  const body = packNear(d);
  const bytes = concat([body, tagOf(key, from, to, body, offer)]);
  return { text: NEAR_QR_PREFIX + toBase45(bytes), bytes };
}

export type NearRead =
  | { ok: true; desc: NearDesc; bytes: Uint8Array }
  /** `other`: not a Nearby code at all. `forged`: one, but not made by this contact for me (or not for this offer). */
  | { ok: false; why: 'other' | 'forged'; answer?: boolean };

/**
 * Reads a scanned code that `from` should have made for `to` (me). `key`:
 * the key I share with `from`. `offer`: the bytes of my own offer, when the
 * code should be the answer to it. Nothing of a code is trusted before its
 * tag is checked.
 */
export function openNear(text: string, key: Uint8Array, from: string, to: string, offer: Uint8Array | null = null): NearRead {
  if (!text.startsWith(NEAR_QR_PREFIX)) return { ok: false, why: 'other' };
  const bytes = fromBase45(text.slice(NEAR_QR_PREFIX.length));
  if (!bytes || bytes.length <= TAG_BYTES) return { ok: false, why: 'other' };
  const body = bytes.subarray(0, bytes.length - TAG_BYTES);
  const desc = unpackNear(body);
  if (!desc) return { ok: false, why: 'other' };
  if (desc.answer !== (offer !== null)) return { ok: false, why: 'forged', answer: desc.answer };
  let want: Uint8Array;
  try {
    want = tagOf(key, from, to, body, offer);
  } catch {
    return { ok: false, why: 'forged', answer: desc.answer };
  }
  let diff = 0;
  for (let i = 0; i < TAG_BYTES; i++) diff |= want[i]! ^ bytes[body.length + i]!;
  return diff === 0 ? { ok: true, desc, bytes } : { ok: false, why: 'forged', answer: desc.answer };
}

/** Is this a Nearby code, and which kind? Read without any key: only to choose what to say about it. */
export function nearKind(text: string): 'offer' | 'answer' | null {
  if (!text.startsWith(NEAR_QR_PREFIX)) return null;
  const bytes = fromBase45(text.slice(NEAR_QR_PREFIX.length));
  const desc = bytes && bytes.length > TAG_BYTES ? unpackNear(bytes.subarray(0, bytes.length - TAG_BYTES)) : null;
  return desc ? (desc.answer ? 'answer' : 'offer') : null;
}
