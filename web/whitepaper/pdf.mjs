// Makes web/public/whitepaper.pdf from the built white paper page (its print
// style: light paper, no top bar). Run it again when WHITEPAPER.md changes:
//
//   npm run build
//   npx wrangler pages dev web/dist --port 8794        (from a folder without wrangler.jsonc)
//   node web/whitepaper/pdf.mjs "C:\path\to\chrome-or-brave.exe" http://localhost:8794
//   npm run build                                      (so dist/ has the PDF and the page its link)
//
// Headless Chrome or Brave with a throwaway profile; A4, page numbers in the footer.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const [exe, base = 'http://localhost:8794'] = process.argv.slice(2);
if (!exe) {
  console.error('Usage: node web/whitepaper/pdf.mjs <chrome-or-brave.exe> [http://localhost:8794]');
  process.exit(1);
}
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'whitepaper.pdf');
const profile = mkdtempSync(join(tmpdir(), 'cha7-pdf-'));
const port = 9300 + Math.floor(Math.random() * 500);
const browser = spawn(exe, ['--headless=new', '--no-first-run', '--disable-extensions', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank'], {
  stdio: 'ignore',
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(250);
    try {
      target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
    } catch {
      /* not up yet */
    }
  }
  if (!target) throw new Error('The browser did not start.');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
  let n = 0;
  const pending = new Map();
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.id && pending.has(m.id)) pending.get(m.id)(m), pending.delete(m.id);
  });
  const send = (method, params = {}) =>
    new Promise((r) => {
      const id = ++n;
      pending.set(id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send('Page.enable');
  await send('Page.navigate', { url: `${base}/whitepaper` });
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    await sleep(250);
    const r = await send('Runtime.evaluate', { expression: "document.readyState === 'complete' && !!document.querySelector('main h1')", returnByValue: true });
    ready = r.result?.result?.value === true;
  }
  if (!ready) throw new Error('The white paper page did not load.');
  const res = await send('Page.printToPDF', {
    paperWidth: 8.27,
    paperHeight: 11.69,
    marginTop: 0.7,
    marginBottom: 0.7,
    marginLeft: 0.7,
    marginRight: 0.7,
    printBackground: true,
    displayHeaderFooter: true,
    headerTemplate: '<span></span>',
    footerTemplate:
      '<div style="font-size:8px;width:100%;text-align:center;color:#777">cha7 white paper · <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
  });
  if (!res.result?.data) throw new Error(`printToPDF failed: ${JSON.stringify(res.error ?? res)}`);
  writeFileSync(out, Buffer.from(res.result.data, 'base64'));
  console.log(`Saved ${out}`);
  ws.close();
} finally {
  browser.kill();
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* the browser may still hold it a moment */
  }
}
