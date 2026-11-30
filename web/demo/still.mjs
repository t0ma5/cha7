// Makes web/public/demo-still.webp: the start page's phone picture (phones and
// "reduce motion" see it instead of the live demo). Run it again whenever the
// app's look changes, with the built site served locally:
//
//   npm run build
//   npx wrangler pages dev web/dist --port 8794        (from a folder without wrangler.jsonc)
//   node web/demo/still.mjs "C:\path\to\chrome-or-brave.exe" http://localhost:8794
//
// Starts the browser headless with a throwaway profile, opens /demo?hero at
// phone size (320 x 640, 2x), waits for the chat to be drawn, saves the picture (WebP).

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const [exe, base = 'http://localhost:8794'] = process.argv.slice(2);
if (!exe) {
  console.error('Usage: node web/demo/still.mjs <chrome-or-brave.exe> [http://localhost:8794]');
  process.exit(1);
}
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'demo-still.webp');
const profile = mkdtempSync(join(tmpdir(), 'cha7-still-'));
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
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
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
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await send('Page.enable');
  await send('Page.navigate', { url: `${base}/demo?hero` });
  // The chat with Taika, scrolled to its newest message.
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    await sleep(250);
    const r = await send('Runtime.evaluate', { expression: "!!document.querySelector('textarea') && document.body.innerText.includes('Taika')", returnByValue: true });
    ready = r.result?.result?.value === true;
  }
  if (!ready) throw new Error('The demo did not open the chat.');
  await sleep(3500); // the hero hides rows cut by the top up to 3 s after opening (DemoApp cleanTop)
  const shot = await send('Page.captureScreenshot', { format: 'webp', quality: 86 });
  writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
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
