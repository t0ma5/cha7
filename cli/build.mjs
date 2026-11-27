// Builds the command-line program into ONE file: cli/dist/cha7.mjs
// (node cli/dist/cha7.mjs ..., Node 22+, nothing to install next to it).
// Run: npm run build:cli

import { build } from 'esbuild';
import { chmodSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The CLI shares the app's own protocol code (web/src/lib: e2e.ts, keys.ts,
 * identity.ts, groups.ts, ...). Two of the modules those import are browser
 * storage (IndexedDB, localStorage); here they are swapped for small stand-ins.
 */
const webStubs = {
  name: 'cha7-web-stubs',
  setup(b) {
    b.onResolve({ filter: /^\.\/(db|diag)\.ts$/ }, (args) => {
      if (!args.importer.split(sep).join('/').includes('/web/src/lib/')) return undefined;
      return { path: join(here, 'src', 'stubs', args.path.slice(2)) };
    });
  },
};

await build({
  entryPoints: [join(here, 'src', 'cha7.ts')],
  outfile: join(here, 'dist', 'cha7.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'none',
  // Optional native speed-ups of `ws`; it works without them.
  external: ['bufferutil', 'utf-8-validate'],
  plugins: [webStubs],
  banner: {
    // `ws` is CommonJS: its require() calls for Node's own modules need this in an ES module.
    js: "#!/usr/bin/env node\nimport { createRequire as __cha7CreateRequire } from 'node:module';\nconst require = __cha7CreateRequire(import.meta.url);",
  },
  logLevel: 'warning',
});
// Runnable as ./cha7.mjs where the system reads the first line.
chmodSync(join(here, 'dist', 'cha7.mjs'), 0o755);
