import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  plugins: [svelte()],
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
