// Tries the Android app on an emulator (GitHub › Actions › Android). Run from the
// repository root, with the app built (npm run build) and one emulator running:
//
//   node android/emulator/check.mjs <app.apk> <newer app.apk> <server key.pem> <server cert.pem> [no-google]
//
// no-google: an emulator without Google, where the app keeps its own line to Mozilla's push service.
//
// It serves web/dist over https to the emulator, opens it in the app, and talks to
// the page through the WebView's debugging port. Pushes are real ones: made with the
// server's own code (worker/src/push.ts), sent to Google or Mozilla, delivered to the emulator.
// Not covered: an account, a real call, a phone's own battery rules.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { extname, join, normalize } from 'node:path';
import WebSocket from 'ws';
import { sendPush } from '../../worker/src/push.ts';

const [apk, newerApk, keyFile, certFile, mode] = process.argv.slice(2);
const noGoogle = mode === 'no-google';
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
  const ui = sh('cat /sdcard/ui.xml');
  // A just started emulator is slow, and "Quickstep isn't responding" (its home screen) lies over the app: away with it.
  // The same about cha7 stays, and is a failure.
  const stuck = /text="([^"]*) isn(?:'|&apos;|&#39;)t responding"/.exec(ui)?.[1];
  if (stuck && stuck !== 'cha7' && want !== 'aerr_close') {
    console.log(`     (${stuck} hangs: closed)`);
    want = 'aerr_close';
  }
  for (const [node] of ui.matchAll(/<node [^>]*>/g)) {
    if (!node.includes(`:id/${want}"`) && !node.includes(`text="${want}"`)) continue;
    const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (!b) continue;
    const at = [(+b[1] + +b[3]) >> 1, (+b[2] + +b[4]) >> 1];
    if (want !== 'aerr_close') return at;
    sh(`input tap ${at[0]} ${at[1]}`);
    return null; // looked for again
  }
  return null;
}
async function tap(want) {
  let at = await until(() => find(want), 30);
  // The keyboard slides in and moves what is on the screen: tapped only once it stays where it is
  for (let i = 0; at && i < 5; i++) {
    const was = at;
    at = find(want) ?? was;
    if (String(at) === String(was)) break;
  }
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
/** The "releases on GitHub" the app looks at: none, until the last part. */
let releases = [];
const server = createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'https://localhost').pathname)).replaceAll('\\', '/');
  const file = join('web/dist', path === '/' ? 'index.html' : path);
  if (path === '/releases.json') return res.end(JSON.stringify(releases));
  if (path === '/newer.apk') return res.end(readFileSync(newerApk));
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

/** One part. What it throws, or taking more than 7 minutes, is a failure of that part only. */
async function part(name, fn) {
  console.log(`\n${name}`);
  try {
    await Promise.race([fn(), sleep(420_000).then(() => Promise.reject(new Error('took too long')))]);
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
/** `kind`: 'msg', 'call' or 'over'. */
const push = (kind = 'msg') => sendPush(env, sub.endpoint, 'https://example.com', sub, kind);
const lineRuns = () => /isForeground=true/.test(sh(`dumpsys activity services ${APP}/cha7.app.LineService`));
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
  check('the start screen has the link to GitHub', !!(await until(() => find('github'), 20)));
  picture('start');
  await tap('address');
  sh('input text localhost:1');
  await tap('connect');
  check('an address where nothing answers is refused', !!(await until(() => find('localhost could not be reached. Check the address and your connection, then try again. (ConnectException)'), 40)));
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
  const got = await until(() => port({ t: 'push', vapid: env.VAPID_PUBLIC }, 'sub').then((s) => (s?.endpoint ? s : null)), 180);
  const host = got ? new URL(got.endpoint).hostname : '';
  if (check(`${noGoogle ? 'Mozilla' : 'Google'} gives a subscription`, host === (noGoogle ? 'updates.push.services.mozilla.com' : 'fcm.googleapis.com'), JSON.stringify(got))) sub = got;
  if (!noGoogle) return;
  // Android's own box: may the app go on in the background?
  await until(() => find('button1'), 20);
  picture('battery');
  await tap('button1');
  check('Android lets the app stay awake', !!(await until(() => sh('dumpsys deviceidle whitelist').includes(APP), 10)));
  check('the line is open', lineRuns());
  const again = await port({ t: 'push', vapid: env.VAPID_PUBLIC }, 'sub');
  check('asked again, it is the same address', again?.endpoint === got?.endpoint && again?.auth === got?.auth, JSON.stringify(again));
});

await part('Message in the background', async () => {
  needSub();
  await push();
  await sleep(10_000);
  check('nothing shows while the app is in front', !shows('New message'));
  await home();
  const status = await push();
  check('the push service takes it', status === 201, String(status));
  check('"New message" shows', !!(await until(() => shows('New message'), 60)));
});

await part('Empty push', async () => {
  needSub();
  await openApp();
  await sleep(3000);
  check('opening the app takes "New message" away', !shows('New message'));
  await home();
  const status = await sendPush(env, sub.endpoint, 'https://example.com', { p256dh: null, auth: null });
  const shown = await until(() => shows('New message'), 30);
  console.log(`     (for the docs: an empty push was answered with ${status} and ${shown ? 'shown' : 'not shown'})`);
});

/** Ends the app, as Android does when it needs the memory. With a line of its own it comes back by itself, without a page. */
async function end() {
  const was = sh(`pidof ${APP}`).trim();
  if (!noGoogle) {
    sh(`am kill ${APP}`);
    await sleep(2000);
    return check('the app is closed', sh(`pidof ${APP}`).trim() === '');
  }
  sh(`run-as ${APP} kill -9 ${was}`);
  const back = await until(() => {
    const now = sh(`pidof ${APP}`).trim();
    return now && now !== was && lineRuns();
    // Android waits longer each time an app ends again soon: 1 s, 4 s, 16 s, 64 s, 256 s
  }, 290);
  return check('the app was ended, and its line comes back', !!back);
}

await part('Message when closed', async () => {
  needSub();
  await openApp();
  await home();
  await end();
  await push();
  check('"New message" shows', !!(await until(() => shows('New message'), 60)));
});

await part('Call on the lock screen, app closed', async () => {
  needSub();
  sh('locksettings set-pin 1234');
  await end();
  sh('input keyevent KEYCODE_SLEEP');
  await sleep(3000);
  const status = await push('call');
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

await part('Call with a dark screen, no full screen allowed', async () => {
  needSub();
  const awake = () => /mWakefulness=Awake/.test(sh('dumpsys power'));
  await openApp();
  await sleep(16_000); // the call before is over by then
  sh(`appops set ${APP} USE_FULL_SCREEN_INTENT deny`);
  await home();
  sh('input keyevent KEYCODE_SLEEP');
  await sleep(3000);
  check('the screen is dark', !awake());
  await push('call');
  check('"Incoming call" rings', !!(await until(() => shows('Incoming call'), 45)));
  check('the screen goes on', !!(await until(awake, 10)));
  check('without the ringing screen', !inFront('RingActivity'));
  picture('ringing-no-full-screen');
  sh(`appops set ${APP} USE_FULL_SCREEN_INTENT allow`);
});

await part('The caller gives up, app closed', async () => {
  needSub();
  await openApp();
  await sleep(16_000);
  await home();
  await end();
  await push('call');
  check('"Incoming call" rings', !!(await until(() => shows('Incoming call'), 45)));
  await push('over');
  check('it stops when the call is over', !!(await until(() => !shows('Incoming call'), 30)));
  await push('call');
  check('the next call rings at once', !!(await until(() => shows('Incoming call'), 30)));
  await push('over');
  await until(() => !shows('Incoming call'), 30);
});

await part('The caller gives up, ringing screen', async () => {
  needSub();
  await openApp();
  await sleep(16_000);
  sh('locksettings set-pin 1234');
  await home();
  await end();
  sh('input keyevent KEYCODE_SLEEP');
  await sleep(3000);
  await push('call');
  check('the ringing screen shows', !!(await until(() => inFront('RingActivity'), 45)));
  await push('over');
  check('it closes when the call is over', !!(await until(() => !inFront('RingActivity') && !shows('Incoming call'), 30)));
  await push('call');
  check('the next call gets one too', !!(await until(() => inFront('RingActivity'), 30)));
  // By now Android has cleared away the first one: the second must still listen
  await sleep(12_000);
  await push('over');
  check('and that one closes as well', !!(await until(() => !inFront('RingActivity') && !shows('Incoming call'), 30)));
  sh('locksettings clear --old 1234');
});

await part('Names from the page', async () => {
  const chat = 'A'.repeat(43);
  await openApp();
  await sleep(16_000); // the call before is over by then
  await until(() => inPage('typeof cha7Shell === "object"').catch(() => null), 30);
  await tell({ t: 'notify', pub: chat, title: 'Ann in front', body: 'New message' });
  await sleep(2000);
  check('nothing shows while the app is in front', !shows('Ann in front'));
  await home();
  await tell({ t: 'notify', pub: chat, title: 'Ann Example', body: 'New message' });
  check('the name shows', !!(await until(() => shows('Ann Example'), 15)));
  await inPage(`(() => {
    const before = cha7Shell.onmessage;
    window.opened = [];
    cha7Shell.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === 'open') window.opened.push(m.pub); else before?.(e); };
    return true;
  })()`);
  await tell({ t: 'share', on: true });
  sh('cmd statusbar expand-notifications');
  await tap('Ann Example');
  sh('cmd statusbar collapse');
  check('a tap opens the app', !!(await until(() => inFront('MainActivity'), 15)));
  check('and the notification is gone', !!(await until(() => !shows('Ann Example'), 10)));
  check('the page hears which chat was tapped', (await until(() => inPage('window.opened.join()'), 10)) === chat);
  // The page went to the front with its chat to open. Asked before anyone listens, it comes when the page is ready.
  await tell({ t: 'share', on: false });
  sh(`am start -W -n ${APP}/cha7.app.MainActivity -a cha7.app.CHAT --es chat ${chat}`);
  const open = await port({ t: 'share', on: true }, 'open');
  check('also when it was not ready yet', open?.pub === chat, JSON.stringify(open));
  await tell({ t: 'share', on: false });
  await home();
  await tell({ t: 'ring', on: true });
  check('a call rings without a name', !!(await until(() => shows('Incoming call'), 10)) && !shows('Ann Caller'));
  await tell({ t: 'ring', on: true, name: 'Ann Caller' });
  check('then with one', !!(await until(() => shows('Ann Caller'), 10)));
  // Android starts the sound a moment after the notification, and the name came right behind it
  await sleep(3000);
  const sounds = () => /mSoundNotificationKey=(.*)/.exec(notifications())?.[1] ?? '?';
  check('the ring tone goes on with the name', sounds().includes(APP), sounds());
  await tell({ t: 'ring', on: false });
  await until(() => !shows('Ann Caller'), 10);
  // As the page does it: the name right behind the ring. (A minute later: Android turns the sound down, then off, for an
  // app that alerts again and again within one, calls included.)
  await sleep(61_000);
  // (With Google, Android has frozen the app by now. Freshly in the background it runs for a while.)
  await openApp();
  await home();
  await inPage(`(cha7Shell.postMessage('{"t":"ring","on":true}'), cha7Shell.postMessage('{"t":"ring","on":true,"name":"Ann Caller"}'), true)`);
  check('ring and name at once: it shows the name', !!(await until(() => shows('Ann Caller'), 10)));
  await sleep(3000);
  check('and rings', sounds().includes(APP), sounds());
  await tell({ t: 'ring', on: false });
  check('it stops', !!(await until(() => !shows('Ann Caller'), 10)));
  await openApp();
  await home();
  sh('input keyevent KEYCODE_SLEEP');
  await sleep(2000);
  await tell({ t: 'ring', on: true, name: 'Ann Caller' });
  check('the ringing screen says who', !!(await until(() => inFront('RingActivity') && find('Ann Caller is calling'), 25)));
  picture('ringing-name');
  await tell({ t: 'ring', on: false });
  check('and closes', !!(await until(() => !inFront('RingActivity'), 10)));
  await openApp();
  const c = await port({ t: 'checks' }, 'checks');
  check('"Check alerts" gets its answers', c?.notify === true && c.full === true && c.via === (noGoogle ? 'mozilla' : 'google') && /^0\.2\./.test(c.version) && (!noGoogle || (c.battery && c.up)), JSON.stringify(c));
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

/**
 * Does the page's clock tick? Android lets a hidden page tick only once a minute after a while, so a stop is only
 * certain after more than that.
 */
const ticks = () => inPage('window.ticks');
const runs = async (within = 70) => {
  const was = await ticks();
  return !!(await until(async () => (await ticks()) > was, within));
};
const startTicks = async () => {
  await openApp();
  await until(() => inPage('typeof cha7Shell === "object"').catch(() => null), 30);
  await inPage('(clearInterval(window.ticker), window.ticks = 0, window.ticker = setInterval(() => window.ticks++, 200), true)');
};

// (With Google there is no line that keeps the app going: Android freezes all of it by itself.)
if (noGoogle) {
  await part('The page rests in the background', async () => {
    await startTicks();
    check('in front its timers run', await runs(5));
    await home();
    check('and at first in the background', await runs(5));
    // Asked after 30 s in this test version (5 minutes in a release). No account here, so nothing speaks against it.
    await sleep(32_000);
    check('then they stand still', !(await runs()));
    await tell({ t: 'ring', on: true });
    check('a call wakes the page', await runs());
    await tell({ t: 'ring', on: false });
    await openApp();
    check('opened, its timers run', await runs(5));
  });

  await part('No rest during a call', async () => {
    await startTicks();
    await home();
    await sleep(35_000);
    await tell({ t: 'call', on: true });
    check('being in a call wakes the page', await runs());
    await sleep(35_000);
    check('and it stays awake for as long as the call', await runs());
    await tell({ t: 'call', on: false });
    await sleep(35_000);
    check('it rests when the call is over', !(await runs()));
    await openApp();
    check('opened, its timers run again', await runs(5));
  });
}

// 2.5 MB: more than two pieces
const SIZE = 2_500_000;
const hash = createHash('sha256').update(new Uint8Array(SIZE).map((_, i) => (i * 7) >> 3)).digest('hex');

await part('Save a file', async () => {
  await openApp();
  await sleep(3000);
  await inPage(`(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([new Uint8Array(${SIZE}).map((_, i) => (i * 7) >> 3)], { type: 'image/png' }));
    a.download = 'emulator test.png';
    document.body.append(a);
    a.click();
    a.remove();
    return true;
  })()`);
  const saved = () => sh('sha256sum "/sdcard/Download/cha7/emulator test.png"').split(' ')[0];
  check('it is in Download/cha7, whole', !!(await until(() => saved() === hash, 30)), saved());
});

await part('Share into cha7', async () => {
  const share = (rest) => sh(`am start -W -n ${APP}/cha7.app.MainActivity -a android.intent.action.SEND ${rest}`);
  share(`-t text/plain --es android.intent.extra.TEXT hello`);
  const text = await port({ t: 'share', on: true }, 'shared');
  check('a text reaches the page', text?.text === 'hello' && text.files.length === 0, JSON.stringify(text));
  // The file saved above: the one file here this app may read without another app's help
  const row = sh('content query --uri content://media/external/downloads --projection _id:_display_name').split('\n').find((l) => l.includes('emulator test.png'));
  const id = /_id=(\d+)/.exec(row ?? '')?.[1];
  await tell({ t: 'share', on: false });
  share(`-t image/png --eu android.intent.extra.STREAM content://media/external/downloads/${id}`);
  const file = await port({ t: 'share', on: true }, 'shared');
  check('a file is offered with its name', file?.files?.[0]?.name === 'emulator test.png', JSON.stringify(file));
  const read = (url) => inPage(`fetch(${JSON.stringify(url)}).then(async (r) => r.status + ' ' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join(''))`);
  const url = file?.files?.[0]?.url ?? '/shell-shared/none/0';
  const answer = await read(url);
  check('the page reads it, whole', answer === `200 ${hash}`, answer);
  check('not from another address', (await read(url.replace(/shared\/./, 'shared/_'))).startsWith('404'));
});

await part('A new version', async () => {
  const version = () => /versionCode=(\d+)/.exec(sh(`dumpsys package ${APP}`))?.[1];
  check('version 1 is installed', version() === '1', version());
  releases = [
    { tag_name: 'v9', draft: false, prerelease: false, assets: [{ browser_download_url: `https://localhost:${PORT}/other.apk` }] },
    { tag_name: 'android-0.3.2', draft: false, prerelease: false, assets: [{ browser_download_url: `https://localhost:${PORT}/newer.apk` }] },
  ];
  sh(`appops set ${APP} REQUEST_INSTALL_PACKAGES allow`);
  await home();
  await openApp();
  await until(() => find('cha7 for Android 0.3.2 is out.'), 30);
  picture('update');
  await tap('button1');
  // Android's own question. (Its button has another name in each version.)
  const yes = await until(() => version() === '2' || find('Update') || find('Install') || find('button1'), 60);
  picture('update-android');
  if (Array.isArray(yes)) sh(`input tap ${yes[0]} ${yes[1]}`);
  check('version 2 is installed', !!(await until(() => version() === '2', 60)), version());
  if (noGoogle) check('and its line comes back by itself', !!(await until(lineRuns, 60)));
});

await part('Google switched off', async () => {
  if (noGoogle) return;
  sh('pm disable-user --user 0 com.google.android.gms');
  await openApp();
  await until(() => inPage('typeof cha7Shell === "object"').catch(() => null), 30);
  await tell({ t: 'unpush' });
  const got = await until(() => port({ t: 'push', vapid: env.VAPID_PUBLIC }, 'sub').then((s) => (s?.endpoint ? s : null)), 90);
  if (!check('the app takes its own line instead', !!got && new URL(got.endpoint).hostname === 'updates.push.services.mozilla.com', JSON.stringify(got))) return;
  sub = got;
  await home();
  await push();
  check('"New message" shows', !!(await until(() => shows('New message'), 60)));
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
