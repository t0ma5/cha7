import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

/**
 * Emits /version.json so a running app can tell a newer deploy exists. The
 * version is the app's own entry script and stylesheet (content-hashed), the
 * same string lib/update.svelte.ts reads from the page: a deploy that changes
 * nothing of the app (the demo, a picture, a document) is no update.
 */
function versionFile(): Plugin {
  return {
    name: 'cha7-version',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const entry = Object.values(bundle).find((c) => c.type === 'chunk' && c.isEntry);
      if (!entry || entry.type !== 'chunk') throw new Error('version.json: no app entry chunk');
      const css = [...(entry.viteMetadata?.importedCss ?? [])].map((f) => `/${f}`).sort();
      const build = [`/${entry.fileName}`, ...css].join('|');
      this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build }) });
    },
  };
}

export default defineConfig({
  plugins: [svelte(), versionFile()],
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
