// The membership certificate this device shows other inboxes (the header
// Cha7-Member; its format and rules: shared/src/cert.ts).
//
// It lasts 7 days. The device's own inbox hands out a new one with every
// hello, so an app that is used has a fresh one all the time:
// - the newest one is kept in memory and used;
// - it is written to the device's storage only when it lasts 2 days longer
//   than the stored one (not on every connect);
// - with less than 2 days left and no hello in sight (a socket open for
//   days), the app asks its inbox over HTTP (GET /inbox/<key>/cert);
// - a certificate that is not usable is never sent: the request waits for a
//   new one instead (a refusal would make the server ask for 15 minutes of
//   quiet).

import { CERT_MARGIN_MS, H_SIG, H_TS, certExp, certGetSigningBytes, certNeedsRenewal, certUsable, certWorthStoring, type CertResponse } from '@cha7/shared';
import { clockNow, signedFetch } from './clock.ts';
import { serverKey } from './serverkey.ts';
import type { Identity, StoredIdentity } from './identity.ts';

/** No usable certificate, and none could be fetched right now. Try later. */
export class CertError extends Error {
  constructor() {
    super('No membership certificate right now.');
  }
}

/** Where a newer certificate is written (the stored identity). Set by the app; tests leave it out. */
type Persist = (cert: string) => void;

let owner = '';
let current = '';
let stored = '';
let persist: Persist | null = null;
let renewing: Promise<string> | null = null;
/** When this device last got a new one by asking (ms): at most one forced try a minute. */
let asked = 0;

/** A refusal makes the next request fetch a new certificate first, once. */
let doubted = false;

const FORCED_GAP_MS = 60_000;

/** Called once the account is loaded: what the device has stored, and where a newer one goes. */
export function certInit(me: Pick<Identity, 'pub' | 'cert'>, save: Persist | null = null): void {
  if (owner !== me.pub) {
    owner = me.pub;
    current = '';
    renewing = null;
    asked = 0;
    doubted = false;
  }
  stored = me.cert;
  if (certExp(me.cert) > certExp(current)) current = me.cert;
  persist = save;
}

/** A certificate from the inbox (its hello, or an answer to certFetch). Kept if it is newer. */
export function certTake(cert: unknown): void {
  if (typeof cert !== 'string' || certExp(cert) <= certExp(current)) return;
  current = cert;
  doubted = false;
  if (certWorthStoring(stored, cert)) {
    stored = cert;
    persist?.(cert);
  }
}

/** Asks this account's inbox for a new certificate. Resolves with it, or '' (no connection, refused, removed). */
function certFetch(me: Identity): Promise<string> {
  renewing ??= (async () => {
    try {
      // Signed for this server's key (lib/serverkey.ts): no other server takes the request.
      const srv = await serverKey();
      const res = await signedFetch((ts) => ({
        url: `/inbox/${me.pub}/cert`,
        init: { headers: { [H_TS]: String(ts), [H_SIG]: me.sign(certGetSigningBytes(srv, me.pub, ts)) } },
      }));
      if (!res.ok) return '';
      const body = (await res.json().catch(() => null)) as CertResponse | null;
      const cert = typeof body?.cert === 'string' && certExp(body.cert) > 0 ? body.cert : '';
      if (cert) asked = Date.now();
      certTake(cert);
      return cert;
    } catch {
      return '';
    } finally {
      renewing = null;
    }
  })();
  return renewing;
}

/**
 * The certificate to send with a request, good for at least the next few
 * minutes. Fetches a new one first when there is none that is usable (or the
 * server just refused the one there is); throws CertError if that fails.
 */
export async function memberCert(me: Identity): Promise<string> {
  if (owner !== me.pub) certInit(me);
  const now = clockNow();
  if (!doubted && certUsable(current, now, CERT_MARGIN_MS)) {
    // Running low (a socket that has been open for days): get the next one, without waiting for it.
    if (certNeedsRenewal(current, now)) void certFetch(me);
    return current;
  }
  const got = await certFetch(me);
  doubted = false;
  if (got) return got;
  if (certUsable(current, now, CERT_MARGIN_MS)) return current;
  throw new CertError();
}

/**
 * The server refused a request that carried the certificate (401: ended by
 * its clock; 403: not taken). True: worth one more try, the next request
 * fetches a new certificate first. False: this was tried a moment ago, the
 * refusal stands.
 */
export function certRefused(): boolean {
  if (Date.now() - asked < FORCED_GAP_MS) return false;
  asked = Date.now();
  doubted = true;
  return true;
}

/** The newest certificate known, for a backup or a device link ('' before certInit). */
export const certNow = (): string => current;

/** Writes a newer certificate into the stored identity (the record's other fields stay). */
export const certIntoIdentity = (cert: string) => (s: StoredIdentity | undefined): StoredIdentity | undefined => (s && certExp(cert) > certExp(s.cert) ? { ...s, cert } : s);
