// Membership: admin bootstrap, invites, joining, membership certificates,
// contact links. Pure functions and types only.

import { canonical } from './protocol.ts';
import { canonB64url, fromB64url, fromUtf8, toB64url, utf8 } from './bytes.ts';

export const CTX_JOIN = 'cha7-join-v1';
export const CTX_ADMIN = 'cha7-admin-v1';
export const CTX_CERT = 'cha7-cert-v1';

/** Request header carrying the sender's membership certificate on /send. */
export const MEMBER_HEADER = 'Cha7-Member';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Invite tokens: 16 random bytes, base64url. Only their SHA-256 is stored. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
/** What a joining app sends for an invite: inviteRedeem(token), never the token. */
export const REDEEM_RE = /^[A-Za-z0-9_-]{43}$/;
/** Bootstrap secret: at least 16 bytes, base64url. */
export const BOOTSTRAP_RE = /^[A-Za-z0-9_-]{22,128}$/;
/** HMAC-SHA256 certificate, 32 bytes base64url. */
export const CERT_RE = /^[A-Za-z0-9_-]{43}$/;
/** SHA-256, base64url. */
export const HASH_RE = /^[A-Za-z0-9_-]{43}$/;

export const MAX_NAME_CHARS = 32;

/** What the server signs (HMAC) to say "this key is a member". */
export function certBytes(pub: string): Uint8Array {
  return canonical(CTX_CERT, [pub]);
}

/**
 * The joining key proves possession by signing the invite token (or the
 * bootstrap secret). Binding redemption to the key means a token seen in
 * transit after use is worthless, and a pending one cannot be redeemed
 * for someone else's key.
 */
export function joinSigningBytes(kind: 'invite' | 'bootstrap', secret: string, pub: string, ts: number): Uint8Array {
  return canonical(CTX_JOIN, [kind, secret, pub, String(ts)]);
}

export type SignedAction = 'invite' | 'members' | 'remove' | 'delete' | 'config' | 'turn' | 'invites' | 'uninvite' | 'usage' | 'pkput' | 'pkdel' | 'pklist';

/**
 * Admin actions (invite, members, remove), a member deleting their own
 * account (delete) and a member's passkey backup (pkput, pkdel, pklist:
 * shared/src/passkey.ts) are signed by the caller's identity key, never a shared
 * secret. The action name is inside the signature, so one can't be replayed
 * as another.
 */
export function adminSigningBytes(action: SignedAction, fields: string[], ts: number, nonce: string): Uint8Array {
  return canonical(CTX_ADMIN, [action, ...fields, String(ts), nonce]);
}

/** Body of every signed registry action except join. */
export interface SignedRequest {
  /** Caller's public key (the admin, or the member deleting themselves). */
  by: string;
  ts: number;
  nonce: string;
  sig: string;
}

/** Admin: invites not used yet and not expired. `id`: the invite's server-side hash (to delete it). */
export interface InvitesResponse {
  invites: { id: string; created: number; exp: number; by: string | null }[];
}

export interface MembersResponse {
  /** `invitedBy`: the member whose invite this key used (absent for the admin). */
  members: { pub: string; joined: number; admin: boolean; invitedBy?: string }[];
}

export interface JoinRequest {
  kind: 'invite' | 'bootstrap';
  secret: string;
  pub: string;
  ts: number;
  sig: string;
}

export interface JoinResponse {
  cert: string;
  admin: boolean;
}

export interface InviteRequest {
  /** Creator's public key (any member). */
  by: string;
  /** SHA-256 of the token, base64url. The server never sees the token itself until redemption. */
  hash: string;
  ts: number;
  nonce: string;
  sig: string;
}

export interface InviteResponse {
  exp: number;
}

// ---------- Display names ----------

/** Display names are untrusted: strip control/format characters, collapse whitespace, cap length. */
export function cleanName(raw: string): string {
  const s = raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...s].slice(0, MAX_NAME_CHARS).join('');
}

// ---------- Fragment links ----------

/** https://host/#c=<pub>.<b64url(name)> */
export function contactFragment(pub: string, name: string): string {
  return `c=${pub}.${toB64url(utf8(cleanName(name)))}`;
}

/** https://host/#invite=<token>&c=<pub>.<b64url(name)> — the inviter's contact rides along. */
export function inviteFragment(token: string, pub: string, name: string): string {
  return `invite=${token}&${contactFragment(pub, name)}`;
}

/**
 * The value the server gets when an invite is redeemed (it stores SHA-256 of
 * it at creation). Derived from the token with its own label, so the server
 * never sees the token itself and can't compute inviteProof from it.
 */
export async function inviteRedeem(token: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', utf8(`cha7-invite-redeem-v1:${token}`));
  return toB64url(new Uint8Array(d));
}

/**
 * Proof that a "hello" comes from whoever redeemed this invite. Derived from
 * the token, which only the inviter and the invitee hold. The server only
 * ever sees inviteRedeem(token) (a different label), so it can't forge it.
 */
export async function inviteProof(token: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', utf8(`cha7-invite-proof-v1:${token}`));
  return toB64url(new Uint8Array(d));
}

export type FragmentAction =
  | { kind: 'link'; id: string; key: string }
  | { kind: 'contact'; pub: string; name: string }
  | { kind: 'invite'; token: string; inviter: { pub: string; name: string } }
  | { kind: 'bootstrap'; secret: string };

/** Parses location.hash (with or without '#'). Returns null for anything unexpected. */
export function parseFragment(hash: string): FragmentAction | null {
  const h = hash.startsWith('#') ? hash.slice(1) : hash;
  const eq = h.indexOf('=');
  if (eq < 0) return null;
  const key = h.slice(0, eq);
  const val = h.slice(eq + 1);
  if (key === 'invite') {
    const amp = val.indexOf('&');
    const token = amp < 0 ? val : val.slice(0, amp);
    if (!TOKEN_RE.test(token)) return null;
    // The inviter's contact is part of every invite link.
    const c = amp < 0 ? null : parseFragment(val.slice(amp + 1));
    return c?.kind === 'contact' ? { kind: 'invite', token, inviter: { pub: c.pub, name: c.name } } : null;
  }
  if (key === 'admin' && BOOTSTRAP_RE.test(val)) return { kind: 'bootstrap', secret: val };
  if (key === 'link') {
    const m = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(val);
    return m ? { kind: 'link', id: m[1], key: m[2] } : null;
  }
  if (key === 'c') {
    const dot = val.indexOf('.');
    const raw = dot < 0 ? val : val.slice(0, dot);
    if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
    const pub = canonB64url(raw, 32); // a hand-edited link still names the real inbox
    if (!pub) return null;
    let name = '';
    if (dot >= 0) {
      const b = fromB64url(val.slice(dot + 1));
      if (!b || b.length > 4 * MAX_NAME_CHARS) return null;
      try {
        name = cleanName(fromUtf8(b));
      } catch {
        return null;
      }
    }
    return { kind: 'contact', pub, name };
  }
  return null;
}
