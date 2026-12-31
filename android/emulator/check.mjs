// Tries the Android app on an emulator (GitHub › Actions › Android). Run from the
// repository root, with the app built (npm run build) and one emulator running:
//
//   node android/emulator/check.mjs <app.apk> <server key.pem> <server cert.pem> [sunup.apk]
//
// With sunup.apk: an emulator without Google, where Sunup delivers the pushes.
//
// It serves web/dist over https to the emulator, opens it in the app, and talks to
// the page through the WebView's debugging port. Pushes are real ones: made with the
// server's own code (worker/src/push.ts), sent to Google or Mozilla, delivered to the emulator.
// Not covered: an account, a real call, a phone's own battery rules.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { extname, join, normalize } from 'node:path';
import WebSocket from 'ws';
import { sendPush } from '../../worker/src/push.ts';

const [apk, keyFile, certFile, sunup] = process.argv.slice(2);
const APP = 'cha7.app.debug';
const PORT = 8443;
const DEBUG_PORT = 9333;
const OUT = 'emulator-results';
mkdirSync(OUT, { recursive: true });

let failed = 0;
const check = (what, ok, more = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || !more ? '' : `: ${more}`}`);
  return ok;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: args[0] === 'install' ? 180_000 : 60_000 });
const sh = (cmd) => {
  try {
    return adb('shell', cmd);
  } catch (e) {
    return String(e.stdout ?? '');
  }
};
/** Waits until `fn` gives something, or gives null. */
async function until(fn, seconds = 30) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(1000)) {
    const v = await fn();
    if (v) return v;
  }
  return null;
}
let shots = 0;
const picture = (name) => writeFileSync(join(OUT, `${String(++shots).padStart(2, '0')}-${name}.png`), execFileSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 64 << 20, timeout: 30_000 }));

// ---------- The screen ----------

/** The middle of the view with this id or text, or null. */
function find(want) {
  sh('uiautomator dump /sdcard/ui.xml');
  for (const [node] of sh('cat /sdcard/ui.xml').matchAll(/<node [^>]*>/g)) {
    if (!node.includes(`:id/${want}"`) && !node.includes(`text="${want}"`)) continue;
    const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (b) return [(+b[1] + +b[3]) >> 1, (+b[2] + +b[4]) >> 1];
  }
  return null;
}
async function tap(want) {
  const at = await until(() => find(want), 30);
  if (!at) return check(`"${want}" is on the screen`, false);
  sh(`input tap ${at[0]} ${at[1]}`);
  return true;
}
const notifications = () => sh('dumpsys notification --noredact');
const shows = (text) => notifications().includes(`String (${text})`);
const inFront = (activity) => (sh('dumpsys activity activities').match(/ResumedActivity.*/g) ?? []).some((l) => l.includes(activity));
const home = async () => {
  sh('input keyevent KEYCODE_HOME');
  await sleep(3000);
};

/** Opens the app on a lit, unlocked screen. */
async function openApp() {
  sh('input keyevent KEYCODE_WAKEUP');
  sh('wm dismiss-keyguard');
  sh(`am start -W -n ${APP}/cha7.app.MainActivity`);
  if (!(await until(() => inFront('MainActivity'), 20))) throw new Error('the app did not come to the front');
}

// ---------- The server: only the app's files ----------

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const server = createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'https://localhost').pathname)).replaceAll('\\', '/');
  const file = join('web/dist', path === '/' ? 'index.html' : path);
  if (path.includes('..') || !existsSync(file) || !extname(file)) {
    res.statusCode = 404;
    return res.end();
  }
  res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

// ---------- The page ----------

/** Runs code in the page and gives its answer. */
async function inPage(code) {
  const pid = sh(`pidof ${APP}`).trim();
  if (!pid) throw new Error('the app is not running');
  adb('forward', `tcp:${DEBUG_PORT}`, `localabstract:webview_devtools_remote_${pid}`);
  const pages = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`, { signal: AbortSignal.timeout(15_000) })).json();
  const page = pages.find((p) => p.type === 'page');
  if (!page) throw new Error('no page');
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  try {
    await Promise.race([
      new Promise((ok, no) => ws.once('open', ok).once('error', no)),
      sleep(15_000).then(() => Promise.reject(new Error('the page can not be reached'))),
    ]);
    const answer = new Promise((ok) => ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.id === 1) ok(m);
    }));
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: code, awaitPromise: true, returnByValue: true } }));
    const m = await Promise.race([answer, sleep(60_000).then(() => null)]);
    if (!m || m.result?.exceptionDetails) throw new Error(JSON.stringify(m?.result?.exceptionDetails ?? 'no answer').slice(0, 300));
    return m.result.result.value;
  } finally {
    ws.close();
  }
}
/** Sends one message through the app's port and waits for the answer of this kind. */
const port = (message, kind) =>
  inPage(`new Promise((done) => {
    const before = cha7Shell.onmessage;
    const end = (v) => { cha7Shell.onmessage = before; done(v); };
    cha7Shell.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === ${JSON.stringify(kind)}) end(m); };
    setTimeout(() => end(null), 40000);
    cha7Shell.postMessage(${JSON.stringify(JSON.stringify(message))});
  })`);
const tell = (message) => inPage(`(cha7Shell.postMessage(${JSON.stringify(JSON.stringify(message))}), true)`);

// ---------- The checks ----------

/** One part. What it throws, or taking more than 5 minutes, is a failure of that part only. */
async function part(name, fn) {
  console.log(`\n${name}`);
  try {
    await Promise.race([fn(), sleep(300_000).then(() => Promise.reject(new Error('took too long')))]);
  } catch (e) {
    check(name, false, e instanceof Error ? e.message : String(e));
  }
  try {
    picture(name.toLowerCase().replace(/[^a-z]+/g, '-'));
  } catch {
    // no picture then
  }
}

const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const env = {
  VAPID_PUBLIC: Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64url'),
  VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', keys.privateKey)),
};
let sub = null;
const push = (ring) => sendPush(env, sub.endpoint, 'https://example.com', sub, ring);
const needSub = () => {
  if (!sub) throw new Error('no subscription to push to');
};

sh('settings put global hide_error_dialogs 1');
sh('settings put system screen_off_timeout 1800000');
adb('reverse', `tcp:${PORT}`, `tcp:${PORT}`);
adb('install', '-r', apk);
for (const p of ['POST_NOTIFICATIONS', 'RECORD_AUDIO']) sh(`pm grant ${APP} android.permission.${p}`);

await part('Set up', async () => {
  await openApp();
  await tap('address');
  sh('input text localhost:1');
  await tap('connect');
  check('an address without a cha7 server is refused', !!(await until(() => find('No cha7 server answers at localhost.'), 30)));
  sh(`am force-stop ${APP}`);
  await openApp();
  await tap('address');
  sh(`input text localhost:${PORT}`);
  await tap('connect');
  const page = await until(() => inPage('document.readyState === "complete" && document.body.innerText.length > 50 && location.href').catch(() => null), 60);
  check('cha7 opens in the app', page === `https://localhost:${PORT}/`, String(page));
  check('the page has the port', await inPage('typeof cha7Shell?.postMessage === "function"'));
  check('the service worker runs', await inPage('navigator.serviceWorker.ready.then(() => true)'));
  check('the app answers the page', (await port({ t: 'perm' }, 'perm')) !== null);
  check('and not a frame in it', await inPage(`new Promise((done) => {
    const f = document.createElement('iframe');
    f.src = '/404.html';
    f.onload = () => {
      const p = f.contentWindow.cha7Shell;
      if (!p) return done(true);
      p.onmessage = () => done(false);
      p.postMessage('{"t":"perm"}');
      setTimeout(() => done(true), 4000);
    };
    document.body.append(f);
  })`));
});

await part('Subscribe', async () => {
  const perm = await port({ t: 'perm' }, 'perm');
  check('notifications are allowed', perm?.on === true, JSON.stringify(perm));
  if (sunup) {
    const none = await port({ t: 'push', vapid: env.VAPID_PUBLIC }, 'sub');
    check('without Google and Sunup there is no subscription', none !== null && !none.endpoint, JSON.stringify(none));
    check('and the app says what is needed', !!(await until(() => find('button1'), 15)));
    picture('needs-sunup');
    sh('input keyevent KEYCODE_BACK');
    adb('install', '-r', sunup);
    sh('pm grant org.unifiedpush.distributor.sunup android.permission.POST_NOTIFICATIONS');
    sh('dumpsys deviceidle whitelist +org.unifiedpush.distributor.sunup');
    sh('monkey -p org.unifiedpush.distributor.sunup -c android.intent.category.LAUNCHER 1');
    await sleep(8000);
    picture('sunup');
    await openApp();
  }
  const got = await until(() => port({ t: 'push', vapid: env.VAPID_PUBLIC }, 'sub').then((s) => (s?.endpoint ? s : null)), 180);
  const host = got ? new URL(got.endpoint).hostname : '';
  if (check(`${sunup ? 'Mozilla' : 'Google'} gives a subscription`, host === (sunup ? 'updates.push.services.mozilla.com' : 'fcm.googleapis.com'), JSON.stringify(got))) sub = got;
});

await part('Message in the background', async () => {
  needSub();
  await push(false);
  await sleep(10_000);
  check('nothing shows while the app is in front', !shows('New message'));
  await home();
  const status = await push(false);
  check('the push service takes it', status === 201, String(status));
  check('"New message" shows', !!(await until(() => shows('New message'), 60)));
});

await part('Empty push', async () => {
  needSub();
  if (sunup) return;
  await openApp();
  await sleep(3000);
  check('opening the app takes "New message" away', !shows('New message'));
  await home();
  const status = await sendPush(env, sub.endpoint, 'https://example.com', { p256dh: null, auth: null });
  const shown = await until(() => shows('New message'), 30);
  console.log(`     (for the docs: an empty push was answered with ${status} and ${shown ? 'shown' : 'not shown'})`);
});

await part('Message when closed', async () => {
  needSub();
  await openApp();
  await home();
  sh(`am kill ${APP}`);
  await sleep(2000);
  check('the app is closed', sh(`pidof ${APP}`).trim() === '');
  await push(false);
  check('"New message" shows', !!(await until(() => shows('New message'), 60)));
});

await part('Call on the lock screen, app closed', async () => {
  needSub();
  sh('locksettings set-pin 1234');
  sh(`am kill ${APP}`);
  sh('input keyevent KEYCODE_SLEEP');
  await sleep(3000);
  const status = await push(true);
  check('the push service takes it', status === 201, String(status));
  check('"Incoming call" rings', !!(await until(() => shows('Incoming call'), 45)));
  check('the ringing screen is over the lock screen', !!(await until(() => inFront('RingActivity'), 15)));
  await until(() => find('silence'), 20);
  await sleep(2000);
  picture('ringing');
  await tap('silence');
  check('Silence ends it', !!(await until(() => !shows('Incoming call') && !inFront('RingActivity'), 10)));
  check('cha7 itself did not open over the lock screen', !inFront('MainActivity'));
  sh('locksettings clear --old 1234');
});

await part('Ringing from the page', async () => {
  await openApp();
  await until(() => inPage('typeof cha7Shell === "object"').catch(() => null), 30);
  await sleep(16_000); // the call before is over by then
  await home();
  await tell({ t: 'ring', on: true });
  check('"Incoming call" rings', !!(await until(() => shows('Incoming call'), 10)));
  await tell({ t: 'ring', on: false });
  check('it stops when the call is over', !!(await until(() => !shows('Incoming call'), 10)));
});

await part('In a call', async () => {
  const running = () => /isForeground=true/.test(sh(`dumpsys activity services ${APP}/cha7.app.CallService`));
  await openApp();
  await sleep(3000);
  await tell({ t: 'call', on: true });
  check('the call keeps the app going', !!(await until(running, 15)));
  await home();
  await sleep(5000);
  check('also with another app in front', running());
  check('and the page still answers', (await inPage('1 + 1')) === 2);
  await tell({ t: 'call', on: false });
  check('it ends with the call', !!(await until(() => !running(), 10)));
});

await part('No crash', async () => {
  const log = adb('logcat', '-d', '-b', 'crash');
  writeFileSync(join(OUT, 'crash.txt'), log);
  writeFileSync(join(OUT, 'log.txt'), adb('logcat', '-d'));
  check('nothing in the crash log', !log.includes(`Process: ${APP}`), 'see crash.txt');
});

server.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
