// Stands in for web/src/lib/passkey.ts in the terminal client: a passkey
// backup is made and refreshed by a browser, never from here.

export async function passkeyStale(): Promise<void> {}
