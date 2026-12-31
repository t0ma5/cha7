// Unit test for the page's side of the Android app (web/src/lib/shell.ts):
// saving a file in pieces, taking what another app shared, notifications with
// names and "Check alerts", against a made-up port. The real one is tried on an emulator (android/emulator/check.mjs).
// Run: node scripts/shell-test.ts

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

// ---------- A made-up app and page ----------

const got: (Record<string, unknown> | ArrayBuffer)[] = [];
/** What the app says to the next piece or file. */
let room = true;
const port = {
  onmessage: null as ((ev: { data: string }) => void) | null,
  postMessage(m: string | ArrayBuffer) {
    const v = typeof m === 'string' ? (JSON.parse(m) as Record<string, unknown>) : m;
    got.push(v);
    if (v instanceof ArrayBuffer || v.t === 'save') setTimeout(() => tell({ t: 'save', ok: room }), 1);
  },
};
const tell = (m: unknown) => port.onmessage?.({ data: JSON.stringify(m) });

class FakeElement {
  attrs: Record<string, string>;
  constructor(attrs: Record<string, string>) {
    this.attrs = attrs;
  }
  closest = () => (this.attrs.href ? this : null);
  hasAttribute = (n: string) => n in this.attrs;
  get href() {
    return this.attrs.href;
  }
  get download() {
    return this.attrs.download ?? '';
  }
}
const clicks: ((e: unknown) => void)[] = [];
const alerts: string[] = [];
Object.assign(globalThis, {
  window: { cha7Shell: port, addEventListener() {} },
  Element: FakeElement,
  addEventListener: (type: string, fn: (e: unknown) => void) => type === 'click' && clicks.push(fn),
  alert: (s: string) => alerts.push(s),
});
/** Clicks a link. Was the browser's own download stopped? */
const click = (attrs: Record<string, string>) => {
  let stopped = false;
  for (const fn of clicks) fn({ target: new FakeElement(attrs), preventDefault: () => (stopped = true) });
  return stopped;
};
const settle = () => new Promise((r) => setTimeout(r, 100));

const { saveThroughShell } = await import('../web/src/lib/shell.ts');
const { watchShellShares } = await import('../web/src/lib/sharein.ts');
check('a page that starts says so: the app can ask it things from then on', JSON.stringify(got) === '[{"t":"here"}]', JSON.stringify(got));
got.length = 0;

// ---------- Saving ----------

saveThroughShell();
const MB = 1024 * 1024;
const bytes = new Uint8Array(2.5 * MB).map((_, i) => (i * 7) >> 3);
const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
check('a Save link goes to the app', click({ href: url, download: 'a.png' }));
await settle();
const [head, ...pieces] = got as [Record<string, unknown>, ...ArrayBuffer[]];
check('the app hears name, type and size', JSON.stringify(head) === JSON.stringify({ t: 'save', name: 'a.png', type: 'image/png', size: bytes.length }), JSON.stringify(head));
check('then the pieces, 1 MB each', pieces.map((p) => p.byteLength).join() === [MB, MB, MB / 2].join(), pieces.map((p) => p.byteLength).join());
check('together they are the file', Buffer.concat(pieces.map((p) => Buffer.from(p))).equals(Buffer.from(bytes)));

got.length = 0;
click({ href: URL.createObjectURL(new Blob(['one'])), download: 'one.txt' });
click({ href: URL.createObjectURL(new Blob(['two'])), download: 'two.txt' });
await settle();
check('two files go one after the other', got.map((m) => (m instanceof ArrayBuffer ? Buffer.from(m).toString() : m.name)).join() === 'one.txt,one,two.txt,two');

check('a link without download is left alone', !click({ href: url }));
check('a download from an address is left alone', !click({ href: 'https://example.com/x', download: 'x' }));
URL.revokeObjectURL(url);
check('a file whose address was dropped is forgotten', !click({ href: url, download: 'a.png' }));

got.length = 0;
room = false;
click({ href: URL.createObjectURL(new Blob([bytes])), download: 'big' });
await settle();
check('no room: nothing more is sent, and the person is told', got.length === 1 && alerts.length === 1, `${got.length} ${alerts.length}`);
room = true;
got.length = 0;
click({ href: URL.createObjectURL(new Blob(['x'])), download: 'x' });
await settle();
check('the next file is saved again', got.length === 2 && alerts.length === 1);

// ---------- Shared from another app ----------

const shared: { files: File[]; text: string; more: number }[] = [];
globalThis.fetch = (async (u: string) => (u.endsWith('/1') ? new Response(null, { status: 404 }) : new Response(`file ${u}`))) as typeof fetch;
got.length = 0;
const off = watchShellShares((s) => shared.push(s));
check('the app hears that the page takes shares', JSON.stringify(got) === '[{"t":"share","on":true}]', JSON.stringify(got));
tell({
  t: 'shared',
  files: [{ name: 'a.jpg', type: 'image/jpeg', url: '/shell-shared/k/0' }, { name: 'gone', type: '', url: '/shell-shared/k/1' }],
  title: 'Title',
  text: 'https://example.com',
  more: 2,
});
await settle();
const s = shared[0];
check('the file arrives with name, type and content', s?.files.length === 1 && s.files[0].name === 'a.jpg' && s.files[0].type === 'image/jpeg' && (await s.files[0].text()) === 'file /shell-shared/k/0');
check('title and text become the message', s?.text === 'Title\nhttps://example.com', s?.text);
check('one that can not be read counts as left out', s?.more === 3, String(s?.more));
tell({ t: 'shared', files: [], title: '', text: '', more: 0 });
await settle();
check('an empty share asks nothing', shared.length === 1);
got.length = 0;
off();
check('the app hears when the page takes no more', JSON.stringify(got) === '[{"t":"share","on":false}]');
tell({ t: 'shared', files: [], title: '', text: 'late', more: 0 });
await settle();
check('and nothing is taken then', shared.length === 1);

// ---------- Notifications ----------

// (lib/db.ts, which notify.ts uses, notes how the page was loaded)
Object.assign(globalThis, { document: { hidden: false, addEventListener() {} }, matchMedia: () => ({ matches: false }) });
const { CALL_TAG, clearAllNotifications, onNotificationClick, showNotification } = await import('../web/src/lib/notify.ts');
const { onShellIdle, openShellSetting, shellChecks } = await import('../web/src/lib/shell.ts');
const ANN = 'A'.repeat(43);
const GROUP = 'g'.repeat(22);
got.length = 0;
await showNotification('Ann', 'New message', ANN, () => {});
await showNotification('Ann', 'Incoming call', ANN, () => {}, CALL_TAG);
await clearAllNotifications();
openShellSetting('full');
check(
  'the app shows them: a message, a call by name, and all away at logout',
  JSON.stringify(got) ===
    JSON.stringify([{ t: 'notify', pub: ANN, title: 'Ann', body: 'New message' }, { t: 'ring', on: true, name: 'Ann' }, { t: 'unnotify' }, { t: 'setting', what: 'full' }]),
  JSON.stringify(got),
);
const opened: string[] = [];
const noClicks = onNotificationClick((pub) => opened.push(pub));
tell({ t: 'open', pub: ANN });
tell({ t: 'open', pub: GROUP });
tell({ t: 'open', pub: 'javascript:x' });
noClicks();
tell({ t: 'open', pub: ANN });
check('a tapped one opens its chat or group, nothing else', opened.join() === `${ANN},${GROUP}`, opened.join());
const asked = shellChecks();
tell({ t: 'checks', version: '0.1.10', notify: true, full: false, battery: true, via: 'google', up: false, problem: '' });
check('"Check alerts" gets the answer', (await asked)?.version === '0.1.10');
check('an app from before it does not answer: null', (await shellChecks()) === null);

// ---------- Resting in the background ----------

const idles = () => got.filter((m) => (m as { t?: string }).t === 'idle').length;
got.length = 0;
tell({ t: 'idle' });
check('the app asks whether the page may rest: yes, if nothing says otherwise', idles() === 1);
let calm = false;
const offIdle = onShellIdle(() => calm);
tell({ t: 'idle' });
check('something is under way: no answer, the page goes on', idles() === 1);
calm = true;
tell({ t: 'idle' });
check('asked again when it is over: yes', idles() === 2);
calm = false;
offIdle();
tell({ t: 'idle' });
check('the chats are closed (locked, logged out): yes', idles() === 3);

console.log(failures ? `\n${failures} failed` : '\nAll passed');
process.exit(failures ? 1 : 0);
