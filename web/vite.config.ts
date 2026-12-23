import { createHash } from 'node:crypto';
import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { versionFile as versionJson } from '../shared/src/version.ts';

/** The start page: loaded only without an account, and not part of the app's version. */
const START_PAGE = '/src/components/Welcome.svelte';
/** A content hash in a built file name (`name-AbCd1234.js`): taken out, so a file whose own content is the same counts as the same. */
const HASHED_NAME = /-[A-Za-z0-9_-]{8}(\.(?:js|css|woff2?|ttf|png|svg|webp|jpe?g|gif|wasm|json))/g;

/**
 * The app's version, so a running app can tell a newer deploy exists
 * (lib/update.svelte.ts): a hash of the code and styles of every file the
 * app loads, now or later, with the start page left out, and with the hashes
 * inside file names taken out. Written to /version.json and into index.html
 * (`<meta name="cha7-build">`), where the running page reads its own. A
 * deploy that changes nothing of the app (the start page's text, the demo,
 * a picture, a document) is no update.
 */
function versionFile(): Plugin {
  return {
    name: 'cha7-version',
    apply: 'build',
    // After Vite has written index.html into the bundle.
    enforce: 'post',
    generateBundle(_opts, bundle) {
      const entry = Object.values(bundle).find((c) => c.type === 'chunk' && c.isEntry);
      if (!entry || entry.type !== 'chunk') throw new Error('version: no app entry chunk');
      const parts = new Map<string, string>();
      const add = (file: string) => {
        if (parts.has(file)) return;
        const out = bundle[file];
        if (!out) return;
        if (out.type === 'asset') {
          parts.set(file, typeof out.source === 'string' ? out.source : Buffer.from(out.source).toString('base64'));
          return;
        }
        if (out.facadeModuleId?.replaceAll('\\', '/').endsWith(START_PAGE)) return;
        parts.set(file, out.code);
        for (const css of out.viteMetadata?.importedCss ?? []) add(css);
        for (const f of [...out.imports, ...out.dynamicImports]) add(f);
      };
      add(entry.fileName);
      const h = createHash('sha256');
      for (const file of [...parts.keys()].sort()) {
        h.update(file.replace(HASHED_NAME, '$1'));
        h.update('\0');
        h.update(parts.get(file)!.replace(HASHED_NAME, '$1'));
        h.update('\0');
      }
      const build = h.digest('hex').slice(0, 20);
      // Next to `build`: the protocol version the server speaks and the UTC day of this build
      // (shared/src/version.ts). The app's update check looks at `build` only.
      this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify(versionJson(build, Date.now())) });
      const html = bundle['index.html'];
      if (!html || html.type !== 'asset' || typeof html.source !== 'string' || !html.source.includes('</head>')) throw new Error('version: no index.html to mark');
      html.source = html.source.replace('</head>', `  <meta name="cha7-build" content="${build}" />\n  </head>`);
    },
  };
}

/**
 * Code that loads on first use, but has to be there with no network too: the
 * QR decoder a Nearby chat scans with (lib/qrscan.ts), and the reaction
 * picker's list of emoji (a reaction can be made offline, it waits in the outbox).
 */
const OFFLINE_PARTS = ['/node_modules/jsqr/', '/src/lib/emojilist.ts'];

/**
 * Names the files of those parts in index.html (`<meta name="cha7-offline">`).
 * The service worker keeps every /assets/ file the page names (public/sw.js),
 * so they are cached with the app itself, and again after each update,
 * without the page loading them before they are needed.
 */
function offlineParts(): Plugin {
  return {
    name: 'cha7-offline-parts',
    apply: 'build',
    enforce: 'post',
    generateBundle(_opts, bundle) {
      const files = new Set<string>();
      const add = (file: string) => {
        const out = bundle[file];
        if (!out || files.has(file)) return;
        files.add(file);
        if (out.type === 'chunk') for (const f of out.imports) add(f);
      };
      let found = 0;
      for (const out of Object.values(bundle)) {
        if (out.type !== 'chunk' || !out.moduleIds.some((id) => OFFLINE_PARTS.some((p) => id.replaceAll('\\', '/').includes(p)))) continue;
        found++;
        add(out.fileName);
      }
      // A part that is gone from the build would silently be missing offline.
      if (found < OFFLINE_PARTS.length) throw new Error('offline parts: not in the build');
      const html = bundle['index.html'];
      if (!html || html.type !== 'asset' || typeof html.source !== 'string' || !html.source.includes('</head>')) throw new Error('offline parts: no index.html to mark');
      html.source = html.source.replace('</head>', `  <meta name="cha7-offline" content="${[...files].map((f) => `/${f}`).join(' ')}" />\n  </head>`);
    },
  };
}

export default defineConfig({
  plugins: [svelte(), versionFile(), offlineParts()],
  server: {
    port: 5173,
    strictPort: true,
    // `npm run dev:worker` (the Worker on 8787) serves /inbox and /api locally.
    proxy: {
      '/inbox': { target: 'http://localhost:8787', ws: true },
      '/api': { target: 'http://localhost:8787' },
    },
  },
  build: {
    target: 'es2022',
    // Keep everything in external files so the strict CSP needs no 'unsafe-inline'.
    assetsInlineLimit: 0,
  },
});
