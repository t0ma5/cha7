// Runs the terminal client's tests side by side (each is a process of its
// own, with its own temp folder) and prints each one's output when it is
// done. Exit code 1 if any of them failed.
// Run: npm run test:tui   (builds first)

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const TESTS = ['tui-text-test.ts', 'tui-keys-test.ts', 'tui-paint-test.ts', 'tui-screen-test.ts', 'tui-files-test.ts', 'tui-files-screen-test.ts', 'tui-pages-test.ts', 'tui-db-test.ts', 'tui-test.ts', 'tui-fault-test.ts'];

const started = Date.now();
const results = await Promise.all(
  TESTS.map(
    (name) =>
      new Promise((resolve) => {
        const t0 = Date.now();
        const child = spawn(process.execPath, [join(here, name)], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (out += d));
        child.on('close', (code) => resolve({ name, code: code ?? -1, out, s: ((Date.now() - t0) / 1000).toFixed(1) }));
      }),
  ),
);
for (const r of results) {
  console.log(`\n=== ${r.name} (${r.s} s)${r.code ? `  exit ${r.code}` : ''}`);
  console.log(r.out.trimEnd());
}
const failed = results.filter((r) => r.code !== 0);
console.log(`\n${failed.length ? `FAILED: ${failed.map((r) => r.name).join(', ')}` : `all ${results.length} test files passed`} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
process.exit(failed.length ? 1 : 0);
