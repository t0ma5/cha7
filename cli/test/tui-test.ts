// The terminal client (cha7 tui) without a server: what is in a profile's
// files, what survives a killed process, the lock, a wrong passphrase, a
// link that was cut short, a profile from a newer cha7, a record moved to
// another place, and that the bot's commands know nothing of all this.
//
// Uses its own temp folder as CHA7_HOME and CHA7_PASSPHRASE: never ~/.cha7,
// never the system's keyring. Port 8806 is used as "nobody listens there"
// (CHA7_TEST_PORT: another such port).
// Run: npm run test:tui   (after npm run build:cli)

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { randomBytes, toB64url } from '../../shared/src/index.ts';
import { CliError } from '../src/errors.ts';
import { NewerStoreError, STORE_FORMAT, SqliteIdb, WrongKeyError } from '../src/tui/idb.ts';
import { lockProfile, openAccount, pathsIn, profilePaths } from '../src/tui/profile.ts';
import { tuiDeviceName } from '../src/tui/stubs/devicename.ts';
import { ANN, BATCH_ROWS, ME, NEEDLES, PASS, SEED, SERVER, T0, openDb } from './tui-fixture.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, '..', 'dist', 'cha7.mjs');
const TUI = path.join(here, '..', 'dist', 'cha7-tui.mjs');
const FIXTURE = path.join(here, 'tui-fixture.ts');

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

if (!fs.existsSync(DIST) || !fs.existsSync(TUI)) {
  console.log('cli/dist is not built. Run: npm run build:cli');
  process.exit(1);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cha7-tui-test-'));
const env = { ...process.env, CHA7_HOME: home, CHA7_PASSPHRASE: PASS, CHA7_KEYFILE: undefined, CHA7_DEBUG: undefined } as NodeJS.ProcessEnv;

/** `tail`: how long the process lived after its answer (its first output), in ms. */
function cha7(args: string[], stdin = '', more: NodeJS.ProcessEnv = {}, file = DIST): Promise<{ code: number; out: string; err: string; ms: number; tail: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const c = spawn(process.execPath, [file, ...args], { env: { ...env, ...more }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let answered = 0;
    c.stdout.on('data', (d) => ((answered ||= Date.now()), (out += d)));
    c.stderr.on('data', (d) => (err += d));
    c.on('close', (code) => resolve({ code: code ?? -1, out, err, ms: Date.now() - t0, tail: answered ? Date.now() - answered : 0 }));
    c.stdin.end(stdin);
  });
}

/** Starts the fixture; resolves with its "ready" line once it said so. The child then waits to be killed. */
function fixture(mode: string, dir: string): Promise<{ child: ChildProcess; ready: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FIXTURE, mode, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.stdout.on('data', (d) => {
      out += d;
      const nl = out.indexOf('\n');
      if (nl >= 0) resolve({ child, ready: JSON.parse(out.slice(0, nl)) });
    });
    child.on('close', (code) => reject(new Error(`the fixture ended (${code}): ${err.slice(-800)}`)));
  });
}
/** Ends a process the hard way (no handler runs, nothing is flushed), and waits until it is gone. */
function kill(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('close', () => resolve());
    child.kill('SIGKILL');
  });
}

const filesOf = (dir: string): string[] => fs.readdirSync(dir).sort().map((n) => path.join(dir, n));
/** A fingerprint of every file in a folder: the same before and after means nothing was changed. */
const fingerprint = (dir: string): string => filesOf(dir).map((f) => `${path.basename(f)}:${createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`).join(' ');

/** Where `needle` is readable in the profile's files, as it is or in the other ways a program might have written it. */
function found(dir: string, needle: string | Uint8Array): string[] {
  const forms: Buffer[] =
    typeof needle === 'string'
      ? [Buffer.from(needle, 'utf8'), Buffer.from(needle, 'utf16le'), Buffer.from(Buffer.from(needle, 'utf8').toString('base64').replace(/=+$/, ''), 'utf8')]
      : [Buffer.from(needle), Buffer.from(toB64url(needle), 'utf8'), Buffer.from(Buffer.from(needle).toString('hex'), 'utf8'), Buffer.from(Buffer.from(needle).toString('base64').replace(/=+$/, ''), 'utf8')];
  const hits: string[] = [];
  for (const f of filesOf(dir)) {
    const data = fs.readFileSync(f);
    if (forms.some((b) => data.includes(b))) hits.push(path.basename(f));
  }
  return hits;
}

try {
  // ---------- 1. What is in the files ----------
  const paths = profilePaths('rest', env);
  check('a profile is a folder tui-<name> beside the bot\'s state files', paths.dir === path.join(home, 'tui-rest') && paths.account === path.join(paths.dir, 'account.json') && paths.db === path.join(paths.dir, 'db.sqlite'));
  check('the folder does not depend on CHA7_KEYFILE (one bot\'s file)', profilePaths('rest', { ...env, CHA7_KEYFILE: 'C:/elsewhere/x.json' }).dir === paths.dir);
  let badName = false;
  try {
    profilePaths('../up', env);
  } catch (e) {
    badName = e instanceof CliError && e.code === 2;
  }
  check('a profile name with a path in it is refused', badName);

  const filled = await fixture('fill', paths.dir);
  check('the fixture wrote the profile through the app\'s own database code', filled.ready.ready === true && filled.ready.expired === 1 && filled.ready.gone.length >= 35, JSON.stringify(filled.ready).slice(0, 300));
  // Killed with the database open: no checkpoint, no clean close.
  await kill(filled.child);
  const names = filesOf(paths.dir).map((f) => path.basename(f));
  check('killed with the database open: the write-ahead log is still there', names.includes('db.sqlite-wal') && names.includes('db.sqlite') && names.includes('account.json'), names.join(' '));

  const secrets: [string, string | Uint8Array][] = [
    ['the text of a message', NEEDLES.kept], ['the text of a deleted message', NEEDLES.deleted], ['the text of a message before its edit', NEEDLES.beforeEdit], ['its text after the edit', NEEDLES.afterEdit], ['the text of an expired message', NEEDLES.expired],
    ['the texts of a cleared chat', NEEDLES.cleared], ["a contact's name", NEEDLES.name], ['my own name', NEEDLES.myName], ['a chat preview', NEEDLES.preview],
    ['the membership certificate', NEEDLES.cert], ['a message id', NEEDLES.id], ["a setting's name", NEEDLES.kvKey], ["a setting's value", NEEDLES.kvValue],
    ['a file id', NEEDLES.fileId], ["a stored file's content", NEEDLES.file.slice(0, 40)], ["a deleted file's content", NEEDLES.deletedFile.slice(0, 40)],
    ['the account seed', SEED], ['the key chain', SEED.map((b) => b ^ 0x5a)], ["a contact's key", ANN], ['my account key', ME], ['the device id', 'DeviceIdNeedle01234567'],
    ['the passphrase', PASS], ["the server's address", SERVER],
  ];
  const afterKill = secrets.filter(([, n]) => found(paths.dir, n).length);
  check(`after a kill: none of ${secrets.length} known secrets is readable in any file of the profile`, afterKill.length === 0, afterKill.map(([what, n]) => `${what} in ${found(paths.dir, n).join('+')}`).join('; '));

  // Opened and closed properly (the next start does this): the log is emptied, and what was deleted is gone even as ciphertext.
  const account = await openAccount(paths.account, PASS);
  check('the account file opens with the passphrase: a 32-byte database key and the server', account.dk.length === 32 && account.server === SERVER);
  const gone: Buffer[] = filled.ready.gone.map((h: string) => Buffer.from(h, 'hex'));
  const stillSealed = (dir: string) => gone.filter((g) => filesOf(dir).some((f) => fs.readFileSync(f).includes(g))).length;
  const lingering = stillSealed(paths.dir);
  {
    const { store, db } = await openDb(paths.db, account.dk, 'reopen');
    const all = await db.listAllMessages();
    check('the edited message has its new text', all.find((m) => m.id === 'to-edit')?.text === NEEDLES.afterEdit);
    check('after the kill everything written is there, and nothing that was deleted', all.length === 3 && all.some((m) => m.id === NEEDLES.id && m.text === NEEDLES.kept) && all.some((m) => m.id === 'with-file') && (await db.kvGet(NEEDLES.kvKey)) === NEEDLES.kvValue, all.map((m) => m.id).join(','));
    const file = await db.getMedia(NEEDLES.fileId);
    check('a stored file comes back whole', !!file && (await file.text()) === NEEDLES.file && file.type === 'text/plain');
    const { loadIdentity } = await import('../../web/src/lib/identity.ts?reopen' as string);
    const me = await loadIdentity();
    check('the account is found by the app\'s own loadIdentity', me?.pub === ME && me.name === NEEDLES.myName);
    await store.close();
  }
  const cleanNames = filesOf(paths.dir).map((f) => path.basename(f));
  check('a clean close leaves no log beside the database (or an empty one)', cleanNames.filter((n) => n.endsWith('-wal')).every((n) => fs.statSync(path.join(paths.dir, n)).size === 0), cleanNames.join(' '));
  check(`deleted, expired and overwritten records are gone from the files, also as ciphertext (${gone.length} of them; ${lingering} were still in the log right after the kill)`, gone.length > 0 && stillSealed(paths.dir) === 0, `${stillSealed(paths.dir)} still there`);
  const afterClose = secrets.filter(([, n]) => found(paths.dir, n).length);
  check('after a clean close: still none of the secrets is readable', afterClose.length === 0, afterClose.map(([what]) => what).join('; '));
  {
    const raw = new DatabaseSync(paths.db, { readOnly: true });
    const pragma = (name: string) => Object.values(raw.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    check('the file says its format, and keeps a write-ahead log', pragma('user_version') === STORE_FORMAT && pragma('journal_mode') === 'wal', `${pragma('user_version')} ${pragma('journal_mode')}`);
    const textCols = tables.filter((t) => /^[si]_/.test(t) && !t.includes('_pk')).flatMap((t) => (raw.prepare(`SELECT * FROM ${t} LIMIT 50`).all() as Record<string, unknown>[]).flatMap((r) => Object.values(r))).filter((v) => typeof v === 'string');
    check('no record or index column holds text (keys are hashes and numbers, values are sealed)', textCols.length === 0, String(textCols[0]));
    const times = (raw.prepare('SELECT ik FROM i_messages_byTs').all() as { ik: Uint8Array }[]).map((r) => Buffer.from(r.ik).toString('hex'));
    check('what stays readable: when a message was written (a number in an index)', times.length === 3 && new Set(times).size === 3, times.join(' '));
    raw.close();
  }

  // ---------- 2. Killed in the middle of writing ----------
  for (const wait of [150, 400, 90]) {
    const b = await fixture('batch', paths.dir);
    await sleep(wait);
    await kill(b.child);
    const { store, db } = await openDb(paths.db, account.dk, `batch${wait}`);
    const n = ((await db.kvGet<number>('batches')) ?? 0) as number;
    const rows = (await db.listAllMessages()).filter((m) => m.id.startsWith('batch-'));
    const c = (await db.getContact(ANN))!;
    const whole = rows.length === n * BATCH_ROWS && c.unread === 2 + n * BATCH_ROWS && new Set(rows.map((m) => m.id)).size === rows.length;
    check(`killed while batches were written (after ${wait} ms): ${n} batches are there whole, none in part, none twice`, n > b.ready.start && whole, `batches ${n}, rows ${rows.length}, unread ${c.unread}`);
    await store.close();
  }

  // ---------- 3. A record moved, or changed ----------
  {
    // The file is changed while no program has it open (while one runs, nobody else can open it at all).
    const tamper = <T>(change: (raw: DatabaseSync) => T): T => {
      const raw = new DatabaseSync(paths.db);
      try {
        const out = change(raw);
        raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        return out;
      } finally {
        raw.close();
      }
    };
    const put = (v: Uint8Array, pk: Uint8Array) => tamper((raw) => void raw.prepare('UPDATE s_messages SET v = ? WHERE pk = ?').run(v, pk));
    const two = tamper((raw) => raw.prepare('SELECT pk, v FROM s_messages LIMIT 2').all() as { pk: Uint8Array; v: Uint8Array }[]);
    const kv = tamper((raw) => raw.prepare('SELECT pk, v FROM s_kv LIMIT 1').get() as { pk: Uint8Array; v: Uint8Array });
    const reads = async (tag: string): Promise<string> => {
      const { store, db } = await openDb(paths.db, account.dk, tag);
      try {
        return `read ${(await db.listAllMessages()).length} rows`;
      } catch (e) {
        return `refused: ${(e as Error).message}`;
      } finally {
        await store.close();
      }
    };
    put(two[1].v, two[0].pk);
    put(two[0].v, two[1].pk);
    const swapped = await reads('swapped');
    check('two sealed records swapped in the file: reading is refused', swapped.startsWith('refused'), swapped);
    put(two[0].v, two[0].pk);
    put(kv.v, two[1].pk);
    const moved = await reads('moved');
    check('a sealed record from another table put in its place: refused', moved.startsWith('refused'), moved);
    const bent = Uint8Array.from(two[1].v);
    bent[bent.length - 1] ^= 1;
    put(bent, two[1].pk);
    const changed = await reads('bent');
    check('one bit of a sealed record changed: refused', changed.startsWith('refused'), changed);
    put(two[1].v, two[1].pk);
    const restored = await reads('restored');
    check('put back as it was: readable again', restored.startsWith('read '), restored);
  }

  // ---------- 4. The wrong key, a newer format ----------
  {
    const before = fingerprint(paths.dir);
    let wrong: unknown;
    try {
      new SqliteIdb(paths.db, randomBytes(32));
    } catch (e) {
      wrong = e;
    }
    check('another database key: refused', wrong instanceof WrongKeyError);
    const wrongPass = await openAccount(paths.account, 'not the passphrase').catch((e: unknown) => e);
    check('a wrong passphrase: a clear error (exit code 2)', wrongPass instanceof CliError && wrongPass.code === 2 && /Wrong passphrase/.test(wrongPass.message));
    const r = await cha7(['tui', 'status', '--profile', 'rest'], '', { CHA7_PASSPHRASE: 'not the passphrase' });
    check('cha7 tui status with a wrong passphrase: exit 2, says so', r.code === 2 && /Wrong passphrase/.test(r.err) && r.out === '', `${r.code} ${r.err}`);
    check('... and nothing in the profile was changed', fingerprint(paths.dir) === before);

    const raw = new DatabaseSync(paths.db);
    raw.exec(`PRAGMA user_version = ${STORE_FORMAT + 1}`);
    raw.close();
    const newer = fingerprint(paths.dir);
    let refused: unknown;
    try {
      new SqliteIdb(paths.db, account.dk);
    } catch (e) {
      refused = e;
    }
    check('a database of a newer format: refused', refused instanceof NewerStoreError);
    const r2 = await cha7(['tui', 'status', '--profile', 'rest']);
    check('cha7 tui status on it: exit 1, says to update', r2.code === 1 && /newer cha7/.test(r2.err), `${r2.code} ${r2.err}`);
    check('... and nothing was changed', fingerprint(paths.dir) === newer);
    const raw2 = new DatabaseSync(paths.db);
    raw2.exec(`PRAGMA user_version = ${STORE_FORMAT}`);
    raw2.close();

    const file = JSON.parse(fs.readFileSync(paths.account, 'utf8'));
    fs.writeFileSync(paths.account, JSON.stringify({ ...file, v: file.v + 1 }));
    const r3 = await cha7(['tui', 'status', '--profile', 'rest']);
    check('an account file of a newer format: exit 1, says to update', r3.code === 1 && /newer cha7/.test(r3.err), `${r3.code} ${r3.err}`);
    fs.writeFileSync(paths.account, JSON.stringify({ ...file, kdf: { ...file.kdf, N: 2 ** 30 } }));
    const r4 = await cha7(['tui', 'status', '--profile', 'rest']);
    check('an account file that asks for absurd work to open: refused as damaged', r4.code === 1 && /damaged/.test(r4.err), `${r4.code} ${r4.err}`);
    fs.writeFileSync(paths.account, JSON.stringify(file) + '\n');
  }

  // ---------- 5. One program per profile ----------
  {
    const mine = await lockProfile(paths.dir);
    const second = await lockProfile(paths.dir).catch((e: unknown) => e as Error);
    check('the lock: a second taker in the same process is refused', second instanceof CliError && /in use/.test(second.message));
    mine.release();
    await sleep(100);
    const again = await lockProfile(paths.dir).catch((e: unknown) => e as Error);
    check('released: it can be taken again', !(again instanceof Error));
    if (!(again instanceof Error)) again.release();
    await sleep(100);

    const holder = await fixture('lock', paths.dir);
    const refused = await lockProfile(paths.dir).catch((e: unknown) => e as Error);
    check('held by another process: refused', refused instanceof CliError && /in use/.test(refused.message));
    const r = await cha7(['tui', 'status', '--profile', 'rest']);
    check('cha7 tui status while another has the profile: exit 1, says so', r.code === 1 && /in use by another cha7 tui/.test(r.err), `${r.code} ${r.err}`);
    const u = await cha7(['tui', 'unlink', '--profile', 'rest'], 'yes\n');
    check('cha7 tui unlink while another has the profile: refused, nothing deleted', u.code === 1 && fs.existsSync(paths.db), `${u.code} ${u.err}`);
    const other = await lockProfile(pathsIn(path.join(home, 'tui-other'), 'other').dir);
    check('another profile is not locked by it', true);
    other.release();
    // The holder dies without letting go (no handler runs).
    await kill(holder.child);
    const taken = await lockProfile(paths.dir).catch((e: unknown) => e as Error);
    check('its holder was killed: the lock is free at once (no stale lock to clear)', !(taken instanceof Error), taken instanceof Error ? taken.message : '');
    if (!(taken instanceof Error)) taken.release();
    await sleep(100);
  }

  // ---------- 6. The commands, as far as they go without a server ----------
  {
    const plain = await cha7(['tui']);
    check('plain cha7 tui without a terminal: one plain sentence, exit 2, nothing drawn', plain.code === 2 && /needs a terminal/.test(plain.err) && !plain.out.includes('\x1b') && !plain.err.includes('\x1b'), `${plain.code} ${plain.err}`);
    const bogus = await cha7(['tui', 'dance']);
    check('an unknown word after tui: exit 2, usage', bogus.code === 2 && /Usage: cha7 tui link/.test(bogus.err), bogus.err);
    const opt = await cha7(['tui', 'status', '--to', 'me']);
    check('an option of another command: refused', opt.code === 2 && /has no --to/.test(opt.err), opt.err);
    const none = await cha7(['tui', 'status', '--profile', 'nobody']);
    check('status of a profile that is not linked: exit 2', none.code === 2 && /Not linked/.test(none.err) && !fs.existsSync(path.join(home, 'tui-nobody')), none.err);
    const noUn = await cha7(['tui', 'unlink', '--profile', 'nobody']);
    check('unlink of one: nothing to do (exit 0)', noUn.code === 0 && /Nothing to unlink/.test(noUn.out), noUn.out + noUn.err);

    const before = fingerprint(paths.dir);
    const off = await cha7(['tui', 'status', '--profile', 'rest', '--json']);
    const j = JSON.parse(off.out || '{}');
    check('status when the server does not answer: "online": false, exit 1, the process ends by itself', off.code === 1 && j.ok === true && j.online === false && j.profile === 'rest' && j.server === SERVER && j.device === tuiDeviceName(process.platform) && off.ms < 40_000, `${off.code} ${off.out} ${off.err} ${off.ms} ms`);
    check(`... at once after its answer (${off.tail} ms), with the app's timers and sockets still pending`, off.tail < 3000, `${off.tail} ms`);
    check('... counts the chats (two: the contact and my notes)', j.chats === 2, String(j.chats));
    check('the device names itself "cha7 TUI on <system>"', /^cha7 TUI on (Windows|Mac|Linux|Android)$/.test(String(j.device)), String(j.device));
    check('no warning on stderr (the built-in SQLite is not announced as experimental)', !/warning/i.test(off.err), off.err);
    {
      const { store, db } = await openDb(paths.db, account.dk, 'afterstatus');
      const c = await db.getContact(ANN);
      const m = await db.getMessage(ANN, NEEDLES.id);
      check('status marked nothing read (unread count and row as before)', c?.unread !== undefined && c.unread >= 2 && m?.status === 'received', `${c?.unread} ${m?.status}`);
      await store.close();
    }
    void before;

    // A link that is cut short. (Nobody listens on the link's server: the download fails, which may be tried again.)
    const link = `${SERVER}/#link=${toB64url(randomBytes(16))}.${toB64url(randomBytes(32))}`;
    const half = profilePaths('half', env);
    const l1 = await cha7(['tui', 'link', link, '--profile', 'half'], 'ABCD2345\n');
    check('link with no connection: exit 1, says how to try again', l1.code === 1 && /No connection/.test(l1.err) && /same link and passphrase/.test(l1.err), `${l1.code} ${l1.err}`);
    check('... what is left is not a profile: no account.json', fs.existsSync(path.join(half.dir, 'account.linking.json')) && !fs.existsSync(half.account), fs.existsSync(half.dir) ? fs.readdirSync(half.dir).join(' ') : 'no folder');
    const s1 = await cha7(['tui', 'status', '--profile', 'half']);
    check('... and it does not start: status says "Not linked"', s1.code === 2 && /Not linked/.test(s1.err), s1.err);
    const mark = path.join(half.dir, 'left-over');
    fs.writeFileSync(mark, 'x');
    await cha7(['tui', 'link', link, '--profile', 'half'], 'ABCD2345\n');
    check('the same link and passphrase again: carried on in the same folder', fs.existsSync(mark));
    await cha7(['tui', 'link', link, '--profile', 'half'], 'ABCD2345\n', { CHA7_PASSPHRASE: 'another passphrase' });
    check('another passphrase: the unfinished try is thrown away, a new one starts', !fs.existsSync(mark) && fs.existsSync(path.join(half.dir, 'account.linking.json')));
    // Stopped while the account was being written (the marker is there): never carried on.
    fs.writeFileSync(mark, 'x');
    fs.writeFileSync(path.join(half.dir, 'applying'), '');
    const s2 = await cha7(['tui', 'status', '--profile', 'half']);
    check('stopped while the account was being stored: it does not start', s2.code === 2 && /Not linked/.test(s2.err), s2.err);
    await cha7(['tui', 'link', link, '--profile', 'half'], 'ABCD2345\n', { CHA7_PASSPHRASE: 'another passphrase' });
    check('... and the next link throws the half account away', !fs.existsSync(mark) && !fs.existsSync(path.join(half.dir, 'applying')) && !fs.existsSync(half.account));

    const bad = await cha7(['tui', 'link', `${SERVER}/#invite=${toB64url(randomBytes(16))}`, '--profile', 'bad']);
    check('an invite link given to tui link: exit 2, nothing made', bad.code === 2 && /not a cha7 device link/.test(bad.err) && !fs.existsSync(path.join(home, 'tui-bad')), bad.err);
    const insecure = await cha7(['tui', 'link', `http://example.com/#link=${toB64url(randomBytes(16))}.${toB64url(randomBytes(32))}`, '--profile', 'bad']);
    check('a link to a server without https: refused before anything is asked', insecure.code === 2 && /https/.test(insecure.err) && !fs.existsSync(path.join(home, 'tui-bad')), insecure.err);
    const short = await cha7(['tui', 'link', link, '--profile', 'bad'], '', { CHA7_PASSPHRASE: 'short' });
    check('a new passphrase under 8 characters: refused, nothing made', short.code === 2 && /at least 8/.test(short.err) && !fs.existsSync(path.join(home, 'tui-bad')), short.err);
    const dup = await cha7(['tui', 'link', link, '--profile', 'rest'], 'ABCD2345\n');
    check('link into a profile that is linked: refused, untouched', dup.code === 2 && /Already linked/.test(dup.err) && fs.existsSync(paths.db), dup.err);

    const no = await cha7(['tui', 'unlink', '--profile', 'rest'], 'no\n');
    check('unlink asks first: anything but "yes" deletes nothing (exit 2)', no.code === 2 && fs.existsSync(paths.db) && fs.existsSync(paths.account), `${no.code} ${no.err}`);
    const silent = await cha7(['tui', 'unlink', '--profile', 'rest'], '');
    check('... also no answer at all', silent.code === 2 && fs.existsSync(paths.db), `${silent.code} ${silent.err}`);
    const yes = await cha7(['tui', 'unlink', '--profile', 'rest'], 'yes\n');
    check('unlink with "yes": the folder is gone, and it says the account still lists the device', yes.code === 0 && !fs.existsSync(paths.dir) && /forget it/.test(yes.out), `${yes.code} ${yes.out} ${yes.err}`);
  }

  // ---------- 7. The bot's commands know nothing of it ----------
  {
    const alone = path.join(home, 'alone');
    fs.mkdirSync(alone);
    const solo = path.join(alone, 'cha7.mjs');
    fs.copyFileSync(DIST, solo);
    const src = fs.readFileSync(DIST, 'utf8');
    check('cha7.mjs holds no SQLite and none of the app\'s screen code', !src.includes('node:sqlite') && !src.includes('svelte') && !src.includes('IDBKeyRange'));
    const help = await cha7(['--help'], '', {}, solo);
    check('without cha7-tui.mjs beside it: --help works, and lists cha7 tui', help.code === 0 && /cha7 tui link/.test(help.out) && help.err === '', help.err);
    const who = await cha7(['whoami'], '', {}, solo);
    check('... a bot command runs as before', who.code === 2 && /Not set up/.test(who.err) && !/warning/i.test(who.err), `${who.code} ${who.err}`);
    const t = await cha7(['tui', 'status'], '', {}, solo);
    check('... and cha7 tui says its file is missing (exit 1)', t.code === 1 && /cha7-tui\.mjs/.test(t.err), `${t.code} ${t.err}`);
    void T0;
  }
} catch (e) {
  check('the test ran through', false, e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
