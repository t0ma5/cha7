// worker/wrangler.jsonc is the LIVE instance's config (the Worker
// "cha7-inbox" with the app's files and the address cha7.boxtaiwan.com).
// scripts/setup-instance.mjs turns it into the config of someone else's
// instance set up by hand as a Pages project plus a Worker: their address
// and push key in, and what belongs only to the live instance out.
// Tested by scripts/config-test.ts.

/**
 * `text`: worker/wrangler.jsonc. `origins`: the new instance's addresses,
 * comma-separated. `vapidPublic`: its push public key.
 * Returns { text } or { error }.
 */
export function pagesWorkerConfig(text, origins, vapidPublic) {
  const pairs = [
    [/"ALLOWED_ORIGINS": "[^"]*"/, `"ALLOWED_ORIGINS": "${origins}"`],
    [/"VAPID_PUBLIC": "[^"]*"/, `"VAPID_PUBLIC": "${vapidPublic}"`],
    // The live instance's own Pages script name means nothing on another account.
    [/"CF_PAGES_SCRIPT": "[^"]*"/, '"CF_PAGES_SCRIPT": ""'],
  ];
  let out = text;
  for (const [re, to] of pairs) {
    if (!re.test(out)) return { error: `worker/wrangler.jsonc: could not find ${re} (was the file changed by hand?)` };
    out = out.replace(re, to);
  }
  // This way of hosting has the app on Pages: the Worker has no address of
  // its own and serves no files.
  out = out.replace(/^[ \t]*"routes": \[[^\n]*\],?[ \t]*\r?\n/m, '');
  out = out.replace(/^[ \t]*"assets": \{[\s\S]*?^[ \t]*\},?[ \t]*\r?\n/m, '');
  return { text: out };
}
