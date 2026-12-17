// The demo at /demo: the real app's components on made-up data, in memory.
// A build of its own (after the app's, into the same dist/), so the app's
// bundle is untouched. A few modules that talk to the server are swapped for
// stand-ins in demo/stubs/ (as the CLI does with its stubs); the browser's
// storage and network are swapped for in-memory ones in demo/lockdown.ts.
//
//   npm run build        app, then demo, then the demo check (demo/check.mjs)
//   npx vite -c vite.demo.config.ts   the demo alone, at /demo.html

import { defineConfig, normalizePath, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'node:url';
import { dirname, join, sep } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const STUBBED = ['inbox', 'api', 'media', 'lock.svelte', 'passkey'];
const RE = new RegExp(`^(?:\\./|\\.\\./lib/)(${STUBBED.map((s) => s.replace('.', '\\.')).join('|')})\\.ts$`);

/** `./inbox.ts` (and the others) imported from the app's code -> demo/stubs/inbox.ts. */
function demoStubs(): Plugin {
  return {
    name: 'cha7-demo-stubs',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer) return null;
      const from = importer.split(sep).join('/');
      if (!from.includes('/web/src/')) return null; // the stubs themselves import the real modules
      const m = RE.exec(source);
      // Forward slashes, as Vite writes the id when the demo's own files import a stub (demo/fixtures.ts,
      // DemoApp.svelte): on Windows join() gives backslashes, and the same file would load twice.
      return m ? normalizePath(join(here, 'demo', 'stubs', `${m[1]}.ts`)) : null;
    },
  };
}

/** The demo dev server opens on the demo (its / would be the app, with the stand-ins). */
function demoHome(): Plugin {
  return {
    name: 'cha7-demo-home',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/' || req.url === '/index.html') {
          res.statusCode = 302;
          res.setHeader('Location', '/demo.html');
          res.end();
        } else next();
      });
    },
  };
}

export default defineConfig({
  plugins: [demoStubs(), demoHome(), svelte()],
  server: { port: 5174, strictPort: true },
  build: {
    target: 'es2022',
    assetsInlineLimit: 0,
    emptyOutDir: false,
    assetsDir: 'demo-assets',
    rollupOptions: { input: { demo: join(here, 'demo.html') } },
  },
});
