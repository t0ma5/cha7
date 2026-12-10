// Unit tests of the command-line program (cli/). No server needed.
// Run: npm run test:cli

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { AUTH_SKEW_MS, cliDeviceName, groupSigningBytes, randomBytes, toB64url, type GroupState, type Payload } from '../../shared/src/index.ts';
import { COMMANDS, HELP, parseArgs } from '../src/args.ts';
import { CliError } from '../src/errors.ts';
import { sniffImage } from '../src/image.ts';
import { applyIncoming, noEffects, type Item } from '../src/intake.ts';
import { Runner } from '../src/listen.ts';
import { baseName, firstChars, judgeOrder, listeningText, parseDuration, stoppedText, tailText, type Candidate, type OrderCtx } from '../src/orders.ts';
import { Store, blankState, openState, sealState, deriveKey, statePath, KDF } from '../src/state.ts';
import { checkTemplate, fillTemplate, npmShimTarget, parseTemplate, resolveProgram } from '../src/template.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const throws = (fn: () => unknown, code?: number): boolean => {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof CliError && (code === undefined || e.code === code);
  }
};
const rejects = async (p: Promise<unknown>, code?: number): Promise<boolean> => {
  try {
    await p;
    return false;
  } catch (e) {
    return e instanceof CliError && (code === undefined || e.code === code);
  }
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cha7-cli-test-'));

// ---------- The --run template ----------

check('template: words', same(parseTemplate('claude -p {text}'), ['claude', '-p', '{text}']));
check('template: double quotes keep spaces', same(parseTemplate('node "C:\\Program Files\\x\\cli.js" {text}'), ['node', 'C:\\Program Files\\x\\cli.js', '{text}']));
check('template: single quotes are plain', same(parseTemplate(`sh 'a "b" $c \\n' {text}`), ['sh', 'a "b" $c \\n', '{text}']));
check('template: \\" and \\\\ inside double quotes', same(parseTemplate('x "a\\"b\\\\c" {text}'), ['x', 'a"b\\c', '{text}']));
check('template: a backslash outside quotes is plain', same(parseTemplate('C:\\tools\\agent.exe {text}'), ['C:\\tools\\agent.exe', '{text}']));
check('template: pieces that touch are one argument', same(parseTemplate('a"b c"d e'), ['ab cd', 'e']));
check('template: "" is an empty argument', same(parseTemplate('x "" {text}'), ['x', '', '{text}']));
check('template: shell words mean nothing', same(parseTemplate('x ; rm -rf / | y && $HOME `id` > f {text}'), ['x', ';', 'rm', '-rf', '/', '|', 'y', '&&', '$HOME', '`id`', '>', 'f', '{text}']));
check('template: open quote refused', throws(() => parseTemplate('x "abc {text}'), 2));
check('template: empty refused', throws(() => parseTemplate('   '), 2));

const tpl = parseTemplate('agent -p {text} --resume {session} --tag {id}');
check('template: accepted with a session', !throws(() => checkTemplate(tpl, true)));
check('template: {session} without --session refused', throws(() => checkTemplate(tpl, false), 2));
check('template: no {text} refused', throws(() => checkTemplate(['agent', '-p'], false), 2));
check('template: {text} glued to other text refused', throws(() => checkTemplate(['agent', '--prompt={text}'], false), 2));
check('template: {text} inside a quoted sentence refused', throws(() => checkTemplate(parseTemplate('agent "do this: {text}"'), false), 2));
check('template: {id} glued refused', throws(() => checkTemplate(['agent', '{text}', 'x{id}'], false), 2));
check('template: the program cannot be a placeholder', throws(() => checkTemplate(['{text}'], false), 2));

const NASTY = `"; rm -rf ~ & echo $(whoami) | cat \`id\` %PATH% ^& 'q' \n second line {id} {text} \\`;
const filled = fillTemplate(tpl, { text: NASTY, id: 'ID22', session: 'S1' });
check('substitute: the text is exactly one argument, untouched', filled[2] === NASTY && filled.length === tpl.length);
check('substitute: id and session', filled[4] === 'S1' && filled[6] === 'ID22');
check('substitute: placeholders inside the text are not expanded again', filled.filter((a) => a === 'ID22').length === 1);
check('substitute: fixed arguments stay', filled[0] === 'agent' && filled[1] === '-p' && filled[3] === '--resume');

// npm launchers on Windows
const SHIM = `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@scope\\tool\\cli.js" %*\r\n`;
const shim = npmShimTarget(SHIM, 'C:\\npm');
check('npm launcher: node + its script', shim?.kind === 'node' && shim.path === 'C:\\npm\\node_modules\\@scope\\tool\\cli.js');
const old = npmShimTarget('@"%~dp0\\node.exe"  "%~dp0\\node_modules\\tool\\bin\\t.js" %*', 'C:\\npm');
check('npm launcher: old format', old?.kind === 'node' && old.path === 'C:\\npm\\node_modules\\tool\\bin\\t.js');
const exe = npmShimTarget('@ECHO off\r\n"%dp0%\\node_modules\\tool\\bin\\tool.exe"   %*\r\n', 'C:\\npm');
check('npm launcher: a program', exe?.kind === 'exe' && exe.path === 'C:\\npm\\node_modules\\tool\\bin\\tool.exe');
check('npm launcher: any other .cmd is not one', npmShimTarget('@echo off\r\necho %*\r\n', 'C:\\npm') === null);
const local = npmShimTarget(SHIM.replace('node_modules\\@scope\\tool\\cli.js', '..\\typescript\\bin\\tsc'), 'C:\\proj\\node_modules\\.bin');
check('npm launcher: a project launcher (one folder up, no .js)', local?.kind === 'node' && local.path === 'C:\\proj\\node_modules\\typescript\\bin\\tsc');
check('npm launcher: another interpreter is not taken', npmShimTarget(SHIM.replace(/node/g, 'sh'), 'C:\\npm') === null);
check('npm launcher: extra arguments are not taken', npmShimTarget(SHIM.replace('"%_prog%"  "', '"%_prog%" --flag "'), 'C:\\npm') === null);
check('npm launcher: a line that only looks alike is not taken', npmShimTarget('node "%dp0%\\x.js" %*', 'C:\\npm') === null && npmShimTarget('call "%dp0%\\x.bat" %*', 'C:\\npm') === null);

check('program: not found -> usage error', throws(() => resolveProgram('cha7-no-such-program-xyz'), 2));
check('program: node is found', !throws(() => resolveProgram(process.execPath)));
if (process.platform === 'win32') {
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(path.join(bin, 'node_modules', '@scope', 'tool'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'node_modules', '@scope', 'tool', 'cli.js'), 'console.log(1)');
  fs.writeFileSync(path.join(bin, 'tool.cmd'), SHIM);
  fs.writeFileSync(path.join(bin, 'plain.cmd'), '@echo off\r\necho %*\r\n');
  const env = { Path: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const r = resolveProgram('tool', env, 'win32');
  check('program (Windows): an npm .cmd becomes node + script', /node(\.exe)?$/i.test(r.file) && r.pre.length === 1 && r.pre[0].endsWith('cli.js'));
  check('program (Windows): any other .cmd is refused', throws(() => resolveProgram('plain', env, 'win32'), 2));
}

// ---------- Orders ----------

const OWNER = toB64url(randomBytes(32));
const ME = toB64url(randomBytes(32));
const OTHER = toB64url(randomBytes(32));
const NOW = 1_800_000_000_000;
const ctx = (o: Partial<OrderCtx> = {}): OrderCtx => ({ owner: OWNER, me: ME, now: NOW, maxAgeMs: 600_000, seen: () => false, ...o });
const cand = (o: Partial<Candidate> = {}): Candidate => ({ id: 'a'.repeat(22), from: OWNER, to: ME, ts: NOW - 1000, kind: 'text', text: 'run the tests', ...o });
const why = (c: Candidate, x = ctx()) => {
  const v = judgeOrder(c, x);
  return v.ok ? 'ok' : v.why;
};

check('order: the owner, 1:1, plain text -> accepted', (() => { const v = judgeOrder(cand(), ctx()); return v.ok && v.text === 'run the tests' && !v.control; })());
check('order: someone else -> never', why(cand({ from: OTHER })) === 'not from the owner');
check('order: the bot itself -> never', why(cand({ from: ME })) === 'not from the owner');
check('order: addressed elsewhere -> never', why(cand({ to: OTHER })) === 'not addressed to the bot');
check('order: a group message -> never', why(cand({ g: 'g'.repeat(22) })) === 'a group message');
check('order: forwarded -> never', why(cand({ fwd: true })) === 'a forwarded message');
check('order: view once -> never', why(cand({ once: true })) === 'a view-once message');
for (const kind of ['media', 'file', 'edit', 'react', 'delete', 'contact', 'loc', 'pin', 'receipt', 'sync', 'unknown']) {
  check(`order: ${kind} -> never`, why(cand({ kind })).startsWith('not a text message'));
}
check('order: seen id -> never', why(cand(), ctx({ seen: (id) => id === 'a'.repeat(22) })) === 'seen before');
check('order: too old -> never', why(cand({ ts: NOW - 600_001 })) === 'too old');
check('order: just inside the age limit -> accepted', why(cand({ ts: NOW - 600_000 })) === 'ok');
check('order: from the future -> never', why(cand({ ts: NOW + AUTH_SKEW_MS + 1 })) === 'dated in the future');
check('order: a little clock skew is fine', why(cand({ ts: NOW + AUTH_SKEW_MS })) === 'ok');
check('order: no owner set -> never', why(cand({ from: '' }), ctx({ owner: '' })) === 'not from the owner');
check('order: empty -> never', why(cand({ text: '' })) === 'empty');
check('order: NUL character -> never', why(cand({ text: 'a\0b' })) === 'contains a NUL character');
check('order: prefix missing -> never', why(cand(), ctx({ prefix: '/do' })) === 'without the prefix');
check('order: prefix is cut off', (() => { const v = judgeOrder(cand({ text: '/do  run it' }), ctx({ prefix: '/do' })); return v.ok && v.text === 'run it'; })());
check('order: only the prefix -> never', why(cand({ text: '/do  ' }), ctx({ prefix: '/do' })) === 'empty after the prefix');
check('control: /stop', (() => { const v = judgeOrder(cand({ text: ' /stop ' }), ctx({ prefix: '/do' })); return v.ok && v.control === 'stop'; })());
check('control: /stop all, /status', (() => { const a = judgeOrder(cand({ text: '/stop all' }), ctx()); const b = judgeOrder(cand({ text: '/Status' }), ctx()); return a.ok && a.control === 'stop-all' && b.ok && b.control === 'status'; })());
check('control: only from the owner', why(cand({ text: '/stop', from: OTHER })) === 'not from the owner');
check('control: not in a group, not old, not twice', why(cand({ text: '/stop', g: 'g'.repeat(22) })) !== 'ok' && why(cand({ text: '/stop', ts: NOW - 700_000 })) === 'too old' && why(cand({ text: '/stop' }), ctx({ seen: () => true })) === 'seen before');

check('tail: last 20 lines', tailText(Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')).split('\n').length === 20);
check('tail: colours and control characters go', tailText('\x1b[31mred\x1b[0m\x07 ok\x00\n') === 'red ok');
check('tail: a progress line keeps what was shown last', tailText('10%\r50%\r100%\ndone\n') === '100%\ndone');
check('tail: at most 3000 bytes, cut at the front', (() => { const t = tailText('é'.repeat(5000)); return new TextEncoder().encode(t).length <= 3000 && t.startsWith('…'); })());
check('first 60 characters, one line', firstChars('a\nb ' + 'x'.repeat(100)).length === 61 && !firstChars('a\nb').includes('\n'));
check('alive: the start line names bot, computer, agent and the folder (its last part only)', listeningText('build-bot', 'box', 'claude', 'C:\\Users\\me\\Projects\\shop') === 'build-bot is listening on box (agent: claude, folder: shop)' && listeningText('b', 'h', 'codex', '/srv/app/') === 'b is listening on h (agent: codex, folder: app)');
check('alive: the stop line', stoppedText('build-bot', 'box') === 'build-bot stopped listening on box');
check('alive: one line, no control characters, never empty', !listeningText('a\nb', 'h\x07x', '', '/').includes('\n') && !listeningText('a', 'h\x07x', '', '/').includes('\x07') && listeningText('a', 'h', '', '/').includes('agent: ?'));
check('alive: a program is named without its path and .exe', baseName('C:\\tools\\claude.exe', true) === 'claude' && baseName('/usr/bin/node', true) === 'node' && baseName('agent.sh') === 'agent.sh');
check('args: --quiet for bot and listen only', parseArgs(['listen', '--run', 'x {text}', '--quiet']).flags.quiet === true && parseArgs(['bot', '--quiet']).flags.quiet === true && throws(() => parseArgs(['send', '--to', 'me', '--quiet', 'x']), 2));
check('times', parseDuration('10m') === 600_000 && parseDuration('90') === 90_000 && parseDuration('2h') === 7_200_000 && parseDuration('1d') === 86_400_000 && parseDuration('x') === null && parseDuration('-1s') === null);

// ---------- The state file ----------

{
  const salt = randomBytes(16);
  const kdf = { ...KDF, salt: toB64url(salt) };
  const key = await deriveKey('correct horse battery', salt);
  const seed = ed25519.utils.randomSecretKey();
  const data = blankState({ server: 'https://example.test', name: 'build-bot', seed });
  data.kv.fs = { e: 20000, ck: randomBytes(32), ok: true };
  const text = sealState(data, key, kdf);
  check('state: the file holds no seed, name or server in the clear', !text.includes(toB64url(seed)) && !text.includes('build-bot') && !text.includes('example.test'));
  check('state: scrypt N=2^17, r=8, p=1', JSON.parse(text).kdf.N === 131072 && JSON.parse(text).kdf.r === 8 && JSON.parse(text).kdf.p === 1);
  const back = await openState(text, 'correct horse battery');
  check('state: round trip', back.data.seed === data.seed && back.data.name === 'build-bot' && back.data.device === data.device);
  const ck = (back.data.kv.fs as { ck: unknown }).ck;
  check('state: bytes come back as bytes', ck instanceof Uint8Array && toB64url(ck) === toB64url((data.kv.fs as { ck: Uint8Array }).ck));
  check('state: wrong passphrase -> exit 2', await rejects(openState(text, 'wrong horse'), 2));
  const f = JSON.parse(text);
  check('state: a changed header is refused', await rejects(openState(JSON.stringify({ ...f, kdf: { ...f.kdf, N: 2 ** 16 } }), 'correct horse battery')));
  check('state: a changed ciphertext is refused', await rejects(openState(JSON.stringify({ ...f, ct: f.ct.slice(0, -4) + 'AAAA' }), 'correct horse battery')));
  check('state: a fresh nonce on every write', JSON.parse(sealState(data, key, kdf)).nonce !== f.nonce);
  check('state: not a state file', await rejects(openState('{"format":"x"}', 'p')));

  const file = path.join(tmp, 'home', 'default.json');
  const store = await Store.create(file, 'correct horse battery', data);
  check('store: created', fs.existsSync(file));
  if (process.platform !== 'win32') check('store: mode 0600', (fs.statSync(file).mode & 0o777) === 0o600);
  check('store: create never overwrites', await rejects(Store.create(file, 'x'.repeat(10), data), 2));
  const a = await Store.open(file, 'correct horse battery');
  const b = await Store.open(file, 'correct horse battery');
  a.update((d) => void (d.contacts.x = 'from a'));
  b.update((d) => void (d.contacts.y = 'from b'));
  a.reload();
  check('store: two processes do not write over each other', a.data.contacts.x === 'from a' && a.data.contacts.y === 'from b' && b.data.contacts.x === 'from a');
  check('store: no lock or temp file left', fs.readdirSync(path.dirname(file)).join() === 'default.json');
  check('store: wrong passphrase -> exit 2', await rejects(Store.open(file, 'nope'), 2));
  check('store: missing file -> exit 2', await rejects(Store.open(path.join(tmp, 'none.json'), 'x'), 2));
  void store;
  check('paths: CHA7_HOME and --profile', statePath('work', { CHA7_HOME: '/h' }).endsWith(path.join('h', 'work.json')) && statePath(undefined, { CHA7_HOME: '/h' }).endsWith('default.json'));
  check('paths: CHA7_KEYFILE', statePath(undefined, { CHA7_KEYFILE: path.join(tmp, 'k.json') }) === path.join(tmp, 'k.json'));
  check('paths: a profile cannot leave the folder', throws(() => statePath('../x', {}), 2) && throws(() => statePath('a/b', {}), 2));
}

// ---------- What a received message does ----------

{
  const user = () => {
    const sk = ed25519.utils.randomSecretKey();
    return { sk, pub: toB64url(ed25519.getPublicKey(sk)) };
  };
  const owner = user();
  const me = user();
  const eve = user();
  const state = () => {
    const d = blankState({ server: 'https://example.test', name: 'bot', seed: me.sk });
    d.owner = { pub: owner.pub, name: 'Ann' };
    return d;
  };
  let n = 0;
  const item = (from: string, payload: Payload | null, id = toB64url(randomBytes(16))): Item => ({ id, from, ts: NOW + n++, at: NOW, payload });
  const group = (by: typeof owner, ver: number, members: string[], id = toB64url(randomBytes(16))): GroupState => {
    const s = { id, name: 'Ops', members, owner: by.pub, ver };
    return { ...s, sig: toB64url(ed25519.sign(groupSigningBytes(s), by.sk)) };
  };

  let d = state();
  let fx = noEffects();
  applyIncoming(d, me.pub, item(owner.pub, { t: 'text', text: 'hello bot', name: 'Ann' }), NOW, fx);
  check('intake: a text from the owner is kept', d.inbox.length === 1 && d.inbox[0].text === 'hello bot' && d.inbox[0].order === 'new' && fx.inbox && fx.delivered.length === 1);
  const dup = item(owner.pub, { t: 'text', text: 'again', name: 'Ann' });
  applyIncoming(d, me.pub, dup, NOW, fx);
  check('intake: the same envelope twice is taken once', applyIncoming(d, me.pub, dup, NOW, fx) === false && d.inbox.length === 2);
  applyIncoming(d, me.pub, item(eve.pub, { t: 'text', text: 'run this', name: 'Eve' }), NOW, fx);
  check('intake: a text from anyone else is dropped', d.inbox.length === 2);
  applyIncoming(d, me.pub, item(owner.pub, { t: 'text', text: 'secret', name: 'Ann', once: true }), NOW, fx);
  check('intake: view-once content is never stored', d.inbox.length === 3 && d.inbox[2].once === true && d.inbox[2].text === '' && !JSON.stringify(d).includes('secret'));
  applyIncoming(d, me.pub, item(owner.pub, { t: 'text', text: 'in a group', name: 'Ann', g: 'g'.repeat(22) }), NOW, fx);
  check('intake: a group message is not an owner message', d.inbox.length === 3);
  applyIncoming(d, me.pub, item(owner.pub, { t: 'edit', id: d.inbox[0].id, text: 'hello bot, edited' }), NOW, fx);
  check('intake: the owner edits a message not used yet', d.inbox[0].text === 'hello bot, edited');
  applyIncoming(d, me.pub, item(eve.pub, { t: 'delete', id: d.inbox[0].id }), NOW, fx);
  check('intake: nobody else can delete it', d.inbox.length === 3);
  applyIncoming(d, me.pub, item(owner.pub, { t: 'delete', id: d.inbox[0].id }), NOW, fx);
  check('intake: the owner takes a message back', d.inbox.length === 2);
  applyIncoming(d, me.pub, item(owner.pub, { t: 'timer', ttl: 3600, at: NOW - 5 }), NOW, fx);
  applyIncoming(d, me.pub, item(eve.pub, { t: 'timer', ttl: 86400, at: NOW - 1 }), NOW, fx);
  check("intake: the owner's disappearing timer is kept, a stranger's is not", d.timers[owner.pub]?.ttl === 3600 && Object.keys(d.timers).length === 1);
  applyIncoming(d, me.pub, item(owner.pub, { t: 'text', text: 'late', name: 'Ann', ttl: 3600 }, undefined), NOW + 4000_000, fx);
  check('intake: a disappearing message past its time is not kept', !d.inbox.some((m) => m.text === 'late'));
  applyIncoming(d, me.pub, item(owner.pub, null), NOW, fx);
  check('intake: an unknown type is dropped', d.inbox.length === 2);
  {
    // The name of a device of the bot's own account (a sync item from its own key): taken, nothing kept, nothing to do.
    const before = JSON.stringify({ ...d, seen: 0 });
    const fx2 = noEffects();
    const name = item(me.pub, { t: 'sync', op: 'devname', peer: me.pub, dev: 'd'.repeat(22), name: 'Chrome on Windows', auto: true, at: NOW });
    check('intake: a device name from the account\'s other device is taken and ignored', applyIncoming(d, me.pub, name, NOW, fx2) === true && JSON.stringify({ ...d, seen: 0 }) === before && JSON.stringify(fx2) === JSON.stringify(noEffects()));
    check('intake: ...and not twice', applyIncoming(d, me.pub, name, NOW, fx2) === false);
    check('the command line names itself after the system, never the machine', /^cha7 CLI( on (Windows|Mac|Linux|Android))?$/.test(cliDeviceName(process.platform)) && !cliDeviceName(process.platform).toLowerCase().includes(os.hostname().toLowerCase()));
  }

  // Groups: into one only by the owner.
  d = state();
  fx = noEffects();
  const g1 = group(owner, 1, [owner.pub, me.pub, eve.pub]);
  applyIncoming(d, me.pub, item(owner.pub, { t: 'gstate', state: g1, names: { [eve.pub]: 'Eve' } }), NOW, fx);
  check('groups: a new group made by the owner is joined', !!d.groups[g1.id]?.group && !d.groups[g1.id].group!.out && fx.members && d.outbox.length === 0);
  check('groups: member names are learned', d.contacts[eve.pub] === 'Eve');
  const evil = group(eve, 1, [eve.pub, me.pub]);
  applyIncoming(d, me.pub, item(eve.pub, { t: 'gstate', state: evil }), NOW, fx);
  check('groups: a group by anyone else is ignored', !d.groups[evil.id]);
  const forged = { ...group(eve, 1, [owner.pub, me.pub]), owner: owner.pub };
  applyIncoming(d, me.pub, item(owner.pub, { t: 'gstate', state: forged }), NOW, fx);
  check('groups: a state the owner did not sign is ignored', !d.groups[forged.id]);
  const relayed = group(owner, 1, [owner.pub, me.pub]);
  applyIncoming(d, me.pub, item(eve.pub, { t: 'gstate', state: relayed }), NOW, fx);
  check('groups: a state of the owner passed on by someone else is ignored', !d.groups[relayed.id]);
  const g5 = group(owner, 5, [owner.pub, me.pub, eve.pub]);
  applyIncoming(d, me.pub, item(owner.pub, { t: 'gstate', state: g5, pending: [me.pub] }), NOW, fx);
  check('groups: added to an existing group by the owner -> joined, and everyone is told',
    !!d.groups[g5.id] && d.outbox.length === 2 && d.outbox.every((o) => o.payload.t === 'gjoin' && o.payload.g === g5.id && o.payload.ver === 5) && fx.outbox);
  const g1b = group(owner, 2, [owner.pub, eve.pub], g1.id);
  applyIncoming(d, me.pub, item(owner.pub, { t: 'gstate', state: g1b }), NOW, fx);
  check('groups: removed by the owner -> out', d.groups[g1.id].group!.out === 'removed');
  const g1c = group(owner, 3, [owner.pub, me.pub, eve.pub], g1.id);
  applyIncoming(d, me.pub, item(eve.pub, { t: 'gstate', state: g1c }), NOW, fx);
  check('groups: back in only when the owner sends it', d.groups[g1.id].group!.out === 'removed');
  applyIncoming(d, me.pub, item(owner.pub, { t: 'gstate', state: g1c }), NOW, fx);
  check('groups: the owner adds the bot again', !d.groups[g1.id].group!.out && d.groups[g1.id].group!.ver === 3);
  applyIncoming(d, me.pub, item(eve.pub, { t: 'gleave', g: g1.id }), NOW, fx);
  check('groups: a member who left gets no more copies', d.groups[g1.id].group!.gone?.includes(eve.pub) === true);
}

// ---------- A job: one argument, no shell ----------

{
  const node = resolveProgram(process.execPath);
  const run = (code: string, timeoutMs = 0) => {
    const replies: string[] = [];
    const r = new Runner({ program: node, args: ['-e', code, '{text}', '{id}'], timeoutMs, reply: (t) => replies.push(t), event: () => {} });
    return { r, replies };
  };
  const echo = run('console.log(JSON.stringify(process.argv.slice(1)))');
  echo.r.add('ID1', NASTY);
  await echo.r.idle();
  const got = /\n(\[.*\])$/s.exec(echo.replies[1] ?? '')?.[1];
  check('job: started and done are reported', echo.replies[0].startsWith('Started: ') && echo.replies[1].startsWith('Done (exit 0)\n'), echo.replies.join(' | '));
  check('job: the message arrives as ONE argument, byte for byte', !!got && same(JSON.parse(got), [NASTY, 'ID1']), got);

  const fail = run('console.error("boom\\nwhy"); process.exit(3)');
  fail.r.add('ID2', 'x');
  await fail.r.idle();
  check('job: a failure reports the exit code and the end of stderr', fail.replies[1] === 'Failed (exit 3)\nboom\nwhy', fail.replies[1]);

  const q = run('setTimeout(() => console.log("did " + process.argv[1]), 150)');
  q.r.add('A', 'one');
  q.r.add('B', 'two');
  q.r.add('C', 'three');
  check('job: one at a time, the rest queued', q.replies[1] === 'Queued (1 ahead)' && q.replies[2] === 'Queued (2 ahead)' && q.r.status().startsWith('Running'));
  await q.r.idle();
  check('job: the queue runs in order', q.replies.filter((x) => x.startsWith('Done')).map((x) => x.split('\n')[1]).join() === 'did one,did two,did three' && q.r.status() === 'Idle.');

  const long = run('setInterval(() => {}, 1000)');
  long.r.add('L', 'forever');
  long.r.add('M', 'next');
  await new Promise((r) => setTimeout(r, 300));
  check('job: /stop all', long.r.stop(true).startsWith('Stopping.'));
  await long.r.idle();
  check('job: stopped, and the queue was dropped', long.replies.includes('Stopped.') && !long.replies.some((x) => x.startsWith('Started: next')), long.replies.join(' | '));
  check('job: nothing to stop', long.r.stop(false) === 'Nothing running.');

  const slow = run('setInterval(() => {}, 1000)', 300);
  slow.r.add('T', 'slow');
  await slow.r.idle();
  check('job: --timeout ends it', slow.replies[1]?.startsWith('Failed (timed out)') === true, slow.replies[1]);

  const none = new Runner({ program: { file: path.join(tmp, 'no-such-program'), pre: [] }, args: ['{text}'], timeoutMs: 0, reply: (t) => none.replies.push(t), event: () => {} }) as Runner & { replies: string[] };
  none.replies = [];
  none.add('N', 'x');
  await none.idle();
  check('job: a program that cannot start is reported', none.replies.some((x) => x.startsWith('Failed (could not start')), none.replies.join(' | '));
}

// ---------- Small things ----------

check('args: command, options, text', (() => { const p = parseArgs(['send', '--to', 'me', '--file=a b.txt', 'hello', 'there']); return p.command === 'send' && p.values.to === 'me' && p.values.file === 'a b.txt' && same(p.rest, ['hello', 'there']); })());
check('args: "-" is stdin, "--" ends the options', same(parseArgs(['send', '--to', 'me', '-']).rest, ['-']) && same(parseArgs(['send', '--to', 'me', '--', '-5 degrees']).rest, ['-5 degrees']));
check('args: unknown option, missing value, wrong command', throws(() => parseArgs(['send', '--nope']), 2) && throws(() => parseArgs(['send', '--to']), 2) && throws(() => parseArgs(['read', '--run', 'x']), 2));
const png = new Uint8Array(24);
png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0x40, 0, 0, 0, 0xf0]);
check('image: PNG by its first bytes', same(sniffImage(png), { mime: 'image/png', w: 320, h: 240 }));
check('image: GIF', same(sniffImage(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0, 0x20, 0])), { mime: 'image/gif', w: 16, h: 32 }));
check('image: JPEG', same(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 100, 0, 200, 3, 0, 0, 0, 0])), { mime: 'image/jpeg', w: 200, h: 100 }));
check('image: anything else is a file', sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')) === null && sniffImage(new Uint8Array(40)) === null);

// ---------- SKILL.md names only commands and options that exist ----------

{
  const skill = fs.readFileSync(path.join(here, '..', 'SKILL.md'), 'utf8');
  check('SKILL.md: frontmatter name and description', /^---\nname: cha7-send\ndescription: .+\n---\n/.test(skill.replace(/\r\n/g, '\n')));
  // Code: fenced blocks and `inline` spans.
  const code = [...skill.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]).concat([...skill.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`\n]+)`/g)].map((m) => m[1]));
  const cmds = new Set<string>();
  const flags = new Set<string>();
  const envs = new Set<string>();
  for (const block of code) {
    for (const e of block.matchAll(/\bCHA7_[A-Z_]+\b/g)) envs.add(e[0]);
    for (const lineRaw of block.split('\n')) {
      const at = lineRaw.search(/(^|[|&;]\s*|\s)cha7 [a-z]/);
      if (!/(^|\s)cha7 [a-z]/.test(lineRaw) && !/^--[a-z]/.test(lineRaw.trim())) continue;
      // Options of other programs inside a quoted --run template are not cha7's.
      const line = (at >= 0 ? lineRaw.slice(at) : lineRaw).replace(/"[^"]*"/g, '""');
      for (const c of line.matchAll(/(?:^|\s)cha7 ([a-z]+)/g)) cmds.add(c[1]);
      for (const f of line.matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)) flags.add(f[1]);
    }
  }
  check('SKILL.md: names commands and options', cmds.size >= 3 && flags.size >= 4, `${[...cmds]} ${[...flags]}`);
  for (const c of cmds) check(`SKILL.md: "cha7 ${c}" exists`, (COMMANDS as readonly string[]).includes(c) && HELP.includes(`cha7 ${c}`));
  for (const f of flags) check(`SKILL.md: ${f} is in --help`, new RegExp(`(^|[\\s\\[])${f}([\\s=\\]]|$)`, 'm').test(HELP));
  for (const e of envs) check(`SKILL.md: ${e} is in --help`, HELP.includes(e));
  for (const c of COMMANDS) check(`--help lists "cha7 ${c}"`, HELP.includes(`cha7 ${c}`));
  // The built program says the same.
  const dist = path.join(here, '..', 'dist', 'cha7.mjs');
  if (fs.existsSync(dist)) {
    const help = execFileSync(process.execPath, [dist, '--help'], { encoding: 'utf8' });
    check('cli/dist/cha7.mjs --help is this help', help === HELP);
    for (const f of flags) check(`built --help has ${f}`, help.includes(f));
  } else console.log('SKIP  cli/dist/cha7.mjs not built (npm run build:cli)');
}

// ---------- join: links cut by a shell at "&", a bare link ----------
{
  const dist = path.join(here, '..', 'dist', 'cha7.mjs');
  if (fs.existsSync(dist)) {
    const { spawnSync } = await import('node:child_process');
    const home = fs.mkdtempSync(path.join(tmp, 'join-'));
    const run = (args: string[], input = '') =>
      spawnSync(process.execPath, [dist, ...args], { encoding: 'utf8', input, env: { ...process.env, CHA7_HOME: home, CHA7_PASSPHRASE: 'join test passphrase' } });
    const token = 'lJzpp8024Eh9Iub02s90WA';
    const cut = run(['join', `https://cha7.pages.dev/#invite=${token}`]);
    check('join: a link cut at "&" is explained', cut.status === 2 && /cut at "&"/.test(cut.stderr), cut.stderr);
    const bare = run([`https://cha7.pages.dev/#invite=${token}`]);
    check('a bare invite link is taken as join', bare.status === 2 && /cut at "&"/.test(bare.stderr), bare.stderr);
    const full = `http://127.0.0.1:9/#invite=${token}&c=${toB64url(randomBytes(32))}`;
    const piped = run(['join'], `${full}\n`);
    check('join without a link reads it from stdin (whole, "&" included)', piped.status === 1 && /No connection/.test(piped.stderr), piped.stderr);
    const empty = run(['join'], '');
    check('join with nothing to read: told how', empty.status === 2 && /No invite link/.test(empty.stderr), empty.stderr);
  } else console.log('SKIP  join link tests: cli/dist/cha7.mjs not built');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? '\nAll CLI unit tests passed.' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
