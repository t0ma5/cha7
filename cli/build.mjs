// Builds the command-line program: cli/dist/cha7.mjs (node cli/dist/cha7.mjs
// ..., Node 22+, nothing to install next to it), and beside it
// cli/dist/cha7-tui.mjs, which cha7.mjs loads for `cha7 tui` only.
// Run: npm run build:cli

import { build, transform } from 'esbuild';
import { chmodSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

// ---------- cha7 tui ----------

const require = createRequire(import.meta.url);
const slashed = (p) => p.split(sep).join('/');
const tuiStub = (name) => join(here, 'src', 'tui', 'stubs', name);

/**
 * The terminal client is the web app's own chat code (web/src/lib, the
 * controller chats.svelte.ts and everything it imports) on Node. What a
 * terminal must never do is swapped for stand-ins (cli/src/tui/stubs): push,
 * app updates, passkeys, the microphone, ringing, calls. Storage is not
 * swapped: the app's db.ts runs as it is, on cli/src/tui/idb.ts.
 * A stand-in that lacks something the app imports from it fails this build.
 */
const TUI_STUBS = {
  './push.ts': tuiStub('push.ts'),
  './update.svelte.ts': tuiStub('update.ts'),
  './passkey.ts': tuiStub('passkey.ts'),
  './voicerec.svelte.ts': tuiStub('voicerec.ts'),
  './ring.ts': tuiStub('ring.ts'),
  './rtc.ts': tuiStub('rtc.ts'),
  './diag.ts': join(here, 'src', 'stubs', 'diag.ts'),
};

const tuiPlugin = {
  name: 'cha7-tui',
  setup(b) {
    b.onResolve({ filter: /^\.\/[\w.-]+\.ts$/ }, (args) => {
      const from = slashed(args.importer);
      if (from.includes('/web/src/lib/') && TUI_STUBS[args.path]) return { path: TUI_STUBS[args.path] };
      // The name a device gives itself: "cha7 TUI on Linux", not a browser's.
      if (args.path === './devicename.ts' && from.endsWith('/shared/src/index.ts')) return { path: tuiStub('devicename.ts') };
      return undefined;
    });
    // `ws` for Node, although the bundle is otherwise resolved as for a browser (see `conditions`).
    b.onResolve({ filter: /^ws$/ }, () => ({ path: require.resolve('ws') }));
    // `*.svelte.ts`: TypeScript off first, then Svelte's runes ($state, $effect) made into plain code.
    b.onLoad({ filter: /\.svelte\.ts$/ }, async (args) => {
      const { compileModule } = await import('svelte/compiler');
      const js = await transform(readFileSync(args.path, 'utf8'), {
        loader: 'ts',
        target: 'esnext',
        sourcefile: args.path,
        tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true, useDefineForClassFields: true, target: 'ES2022' } },
      });
      const out = compileModule(js.code, { generate: 'client', dev: false, filename: args.path });
      return { contents: out.js.code, loader: 'js', resolveDir: dirname(args.path), warnings: out.warnings.map((w) => ({ text: `${w.code}: ${w.message}` })) };
    });
  },
};

await build({
  entryPoints: [join(here, 'src', 'tui', 'tui.ts')],
  outfile: join(here, 'dist', 'cha7-tui.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'none',
  // Svelte's client runtime (signals and effects), not its server one.
  conditions: ['browser'],
  define: { 'import.meta.env.DEV': 'false', 'import.meta.env': '{}' },
  external: ['bufferutil', 'utf-8-validate'],
  plugins: [tuiPlugin],
  banner: {
    js: "import { createRequire as __cha7CreateRequire } from 'node:module';\nconst require = __cha7CreateRequire(import.meta.url);",
  },
  logLevel: 'warning',
});
