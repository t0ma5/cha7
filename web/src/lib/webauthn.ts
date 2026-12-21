// Passkeys with the PRF extension: the small parts the app lock
// (lock.svelte.ts) and the passkey backup (passkey.ts) share. A passkey made
// with PRF gives back the same 32 secret bytes for the same input, every time
// it is used with user verification: a key that the password manager keeps.

import { toB64url } from '@cha7/shared';

export type PrfOut = { enabled?: boolean; results?: { first?: BufferSource } };

/** What the PRF extension answered (empty: the passkey or the browser has none). */
export const prfOf = (c: PublicKeyCredential): PrfOut => (c.getClientExtensionResults() as { prf?: PrfOut }).prf ?? {};

/** A copy of the bytes, whatever kind of buffer the browser handed over. */
export const bytesOf = (b: BufferSource): Uint8Array<ArrayBuffer> =>
  new Uint8Array(b instanceof ArrayBuffer ? b.slice(0) : (b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer));

/** The extension input that asks for the secret that belongs to `salt`. */
export const prfInput = (salt: Uint8Array) => ({ prf: { eval: { first: salt } } }) as AuthenticationExtensionsClientInputs;

/** Can this browser make and use passkeys at all? (Whether they can hold a key only shows when one is made.) */
export const passkeysHere = (): boolean => typeof PublicKeyCredential !== 'undefined' && typeof navigator !== 'undefined' && !!navigator.credentials?.create && !!navigator.credentials?.get;

/** Does the browser say its passkeys have no PRF extension? (false: they do, or it can't tell: trying will show.) */
export async function prfMissing(): Promise<boolean> {
  try {
    const caps = await (PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities?.();
    return !!caps && caps['extension:prf'] === false;
  } catch {
    return false;
  }
}

/** A passkey call that failed, as one short line for the screen. */
export const bioError = (e: unknown): Error => {
  const name = (e as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'AbortError') return new Error('Cancelled, or it took too long.');
  if (name === 'SecurityError') return new Error("Passkeys don't work on this address.");
  return e instanceof Error ? e : new Error('The passkey could not be used.');
};

/** Tells the password manager, where the browser can, that a passkey is no longer used. */
export function forgetPasskey(cred: Uint8Array, rpId: string): void {
  try {
    const signal = (PublicKeyCredential as unknown as { signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void> }).signalUnknownCredential;
    void signal?.call(PublicKeyCredential, { rpId, credentialId: toB64url(cred) })?.catch(() => {});
  } catch {
    // not supported: the passkey stays listed until the person deletes it
  }
}

// Flags in the authenticator data (WebAuthn level 3, 6.1): byte 32, after the 32-byte RP id hash.
const FLAG_BACKUP_ELIGIBLE = 0x08;

/**
 * Can this new passkey leave the device it was made on (synced by a password
 * manager)? From the "backup eligible" flag of the authenticator data.
 * null: this browser doesn't hand the data out, so it can't be told.
 */
export function backupEligible(c: PublicKeyCredential): boolean | null {
  try {
    // A new passkey hands it out by getAuthenticatorData(), one being used as authenticatorData.
    const r = c.response as AuthenticatorAttestationResponse & { authenticatorData?: ArrayBuffer };
    const data = r.getAuthenticatorData?.() ?? r.authenticatorData;
    if (!data || data.byteLength < 37) return null;
    return (new Uint8Array(data)[32] & FLAG_BACKUP_ELIGIBLE) !== 0;
  } catch {
    return null;
  }
}

/**
 * A passkey that never leaves this device (Windows Hello, a phone's passkey
 * with sync off): made by the device itself and not eligible for backup. A
 * security key or a phone reached by QR code is not "platform", so it passes.
 */
export const deviceBound = (c: PublicKeyCredential): boolean => backupEligible(c) === false && c.authenticatorAttachment === 'platform';
