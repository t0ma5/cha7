import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

/** One id per build: baked into the app and written to /version.json. */
const BUILD_ID = Date.now().toString(36);

/** Emits /version.json so a running app can tell a newer deploy exists. */
function versionFile(): Plugin {
  return {
    name: 'cha7-version',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build: BUILD_ID }) });
    },
  };
}

export default defineConfig({
  plugins: [svelte(), versionFile()],
  define: {
    __BUILD_ID__: JSON.stringify(BUILD_ID),
  },
  server: {
    port: 5173,
    strictPort: true,
    // `npm run pages` (wrangler pages dev on 8788) serves /inbox locally.
    proxy: {
      '/inbox': { target: 'http://localhost:8788', ws: true },
      '/api': { target: 'http://localhost:8788' },
    },
  },
  build: {
    target: 'es2022',
    // Keep everything in external files so the strict CSP needs no 'unsafe-inline'.
    assetsInlineLimit: 0,
  },
});
