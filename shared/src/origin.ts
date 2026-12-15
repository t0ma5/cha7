// Which page addresses (origins) an instance takes, and which one it names
// to a push service.
//
// ALLOWED_ORIGINS is optional. Set (comma-separated): only those addresses.
// Not set or empty: only the address the request itself came to, so a new
// instance needs no setting and a custom domain added later just works.

/** The addresses in ALLOWED_ORIGINS: trimmed, empty entries dropped. */
export function allowedOrigins(raw: string | null | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * May a page at `origin` (the request's Origin header) connect?
 * `own`: the origin of the request's own URL. A request with no Origin is
 * never allowed, whatever the list says.
 */
export function originAllowed(origin: string, raw: string | null | undefined, own: string): boolean {
  if (!origin) return false;
  const list = allowedOrigins(raw);
  return list.length > 0 ? list.includes(origin) : origin === own;
}

const CONTACT_RE = /^https:\/\/[a-z0-9.-]+$/i;
const DEV_CONTACT_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

/**
 * The contact a push service sees (RFC 8292 `sub`): this instance's own app
 * address. `stored`: the address the device subscribed from (kept with its
 * subscription). Without one (a subscription from before that was kept): the
 * first usable entry of ALLOWED_ORIGINS. '' when there is neither: the push
 * then names no contact, never another instance's address.
 * `dev`: local addresses count too (local development and its tests).
 */
export function pushContact(stored: string | null | undefined, raw: string | null | undefined, dev = false): string {
  const ok = (s: string) => CONTACT_RE.test(s) || (dev && DEV_CONTACT_RE.test(s));
  if (stored && ok(stored)) return stored;
  return allowedOrigins(raw).find(ok) ?? '';
}
