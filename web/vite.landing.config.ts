// The landing page of cha7.pages.dev: the app's start page (PromoHero and
// PromoAbout) without the app. Its own build into web/dist-landing, so the
// app's bundle is untouched; web/pages-site/build.mjs puts it in the static
// site as index.html.
//
//   npm run build:landing -w web

import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [svelte()],
  build: {
    target: 'es2022',
    assetsInlineLimit: 0,
    outDir: 'dist-landing',
    emptyOutDir: true,
    assetsDir: 'landing-assets',
    rollupOptions: { input: { landing: join(here, 'landing.html') } },
  },
});
