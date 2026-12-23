// A child process for cli/test/tui-test.ts: it works on a terminal-client
// profile through the app's own database code, says "ready" (one JSON line)
// and then waits to be killed, with the database still open. Never run by hand.
//
//   node tui-fixture.ts fill <dir>    make a profile and fill it; delete some of it
//   node tui-fixture.ts hold <dir>    open the profile's database and keep it open
//   node tui-fixture.ts batch <dir>   write batches until killed
//   node tui-fixture.ts lock <dir>    hold the profile's lock

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { ed25519 } from '@noble/curves/ed25519.js';
import { toB64url } from '../../shared/src/index.ts';
import type { BatchNeeds, BatchWrites } from '../../web/src/lib/batch.ts';
import type { Contact, Message } from '../../web/src/lib/db.ts';
import { KeyRange, SqliteIdb } from '../src/tui/idb.ts';
import { createAccount, lockProfile, openAccount, pathsIn } from '../src/tui/profile.ts';

export const PASS = 'fixture passphrase 7Q';
/** Nobody listens here (the tests' own port range; CHA7_TEST_PORT: another port nobody listens on). */
export const SERVER = `http://127.0.0.1:${process.env.CHA7_TEST_PORT ?? '8806'}`;
/** The account's secret key: 32 bytes that must never be readable in the profile. */
export const SEED = Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 11) & 0xff);
export const ME = toB64url(ed25519.getPublicKey(SEED));
export const ANN = 'AnnPublicKeyNeedle'.padEnd(43, 'A');
/** Texts, names and ids written to the profile. None of them may be found in its files. */
export const NEEDLES = {
  kept: 'KEPT-MESSAGE-TEXT-zebra-4471',
  deleted: 'DELETED-MESSAGE-TEXT-walrus-9930',
  beforeEdit: 'TEXT-BEFORE-THE-EDIT-marten-8125',
  afterEdit: 'TEXT-AFTER-THE-EDIT-stoat-4410',
  expired: 'EXPIRED-MESSAGE-TEXT-heron-2218',
  cleared: 'CLEARED-CHAT-TEXT-otter-6652',
  name: 'Annabel Needle-Name',
  myName: 'My Own Needle-Name',
  preview: 'PREVIEW-TEXT-lynx-1049',
  cert: 'CERT-NEEDLE-' + 'c'.repeat(40),
  id: 'MsgIdNeedle0123456789x',
  kvKey: 'settingNameNeedle',
  kvValue: 'SETTING-VALUE-NEEDLE-5567',
  fileId: 'FileIdNeedle0123456789',
  file: 'FILE-CONTENT-NEEDLE-ibis-7781 '.repeat(8),
  deletedFile: 'DELETED-FILE-NEEDLE-crane-3306 '.repeat(8),
} as const;
export const T0 = 1_800_000_000_000;
/** Rows a batch of the `batch` mode writes. */
export const BATCH_ROWS = 40;

type Db = typeof import('../../web/src/lib/db.ts');

/** Opens a profile's database and the app's db.ts on it (a fresh copy of the module per call). */
export async function openDb(file: string, dk: Uint8Array, tag: string): Promise<{ store: SqliteIdb; db: Db }> {
  const store = new SqliteIdb(file, dk);
  const g = globalThis as Record<string, unknown>;
  g.indexedDB = store.factory;
  g.IDBKeyRange = KeyRange;
  g.caches = undefined;
  const db = (await import(new URL(`../../web/src/lib/db.ts?${tag}`, import.meta.url).href)) as Db;
  return { store, db };
}

const msg = (peer: string, id: string, ts: number, more: Partial<Message> = {}): Message => ({ peer, id, out: false, text: '', ts, status: 'received', ...more });
const contact = (pub: string, more: Partial<Contact> = {}): Contact => ({ pub, name: '', alias: '', status: 'accepted', added: 1, lastTs: 0, lastText: '', lastOut: false, unread: 0, ...more });
const needs = (): BatchNeeds => ({ stores: ['contacts', 'messages', 'seen', 'media', 'kv'], write: true, seen: [], rows: [], last: [], unread: [], files: [], kv: [] });
const noWrites = (): BatchWrites => ({ files: [], cleared: [], dropped: [], rows: [], seen: [], gone: [], contacts: [], kv: [] });

/**
 * Every sealed record in the file, as hex. Read over the store's own
 * connection: the file is that process's alone while it is open, so there is
 * no reading beside it.
 */
export function sealedRecords(store: SqliteIdb): Set<string> {
  const raw = (store as unknown as { db: DatabaseSync }).db;
  {
    const out = new Set<string>();
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 's\\_%' ESCAPE '\\'").all() as { name: string }[];
    for (const t of tables) for (const r of raw.prepare(`SELECT v FROM ${t.name}`).all() as { v: Uint8Array }[]) out.add(Buffer.from(r.v).toString('hex'));
    return out;
  }
}

const ready = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify({ ready: true, ...o }) + '\n');
const forever = () => void setInterval(() => {}, 1000);

async function fill(dir: string): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  const p = pathsIn(dir, 'fixture');
  const account = await createAccount(p.account, PASS, SERVER);
  const { store, db } = await openDb(p.db, account.dk, 'fill');
  const { saveIdentity } = await import('../../web/src/lib/identity.ts');
  const { saveChain } = await import('../../web/src/lib/keys.ts');
  await saveIdentity({ v: 1, seed: SEED, name: NEEDLES.myName, cert: NEEDLES.cert, admin: false, created: T0, backedUpAt: null });
  await saveChain({ e: 5, ck: SEED.map((b) => b ^ 0x5a) });
  await db.kvSet(NEEDLES.kvKey, NEEDLES.kvValue);
  await db.kvSet('deviceId', 'DeviceIdNeedle01234567');
  await db.putContact(contact(ME, { name: NEEDLES.myName }));
  await db.putContact(contact(ANN, { name: NEEDLES.name, lastText: NEEDLES.preview, lastTs: T0, unread: 2 }));
  await db.putMessage(msg(ANN, NEEDLES.id, T0, { text: NEEDLES.kept }));
  await db.putMessage(msg(ANN, 'to-delete', T0 + 1, { text: NEEDLES.deleted }));
  await db.putMessage(msg(ANN, 'to-edit', T0 + 4, { text: NEEDLES.beforeEdit }));
  await db.putMessage(msg(ANN, 'to-expire', T0 + 2, { text: NEEDLES.expired, exp: T0 + 10 }));
  await db.putMessage(msg(ANN, 'with-file', T0 + 3, { kind: 'file', media: { id: NEEDLES.fileId, key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: NEEDLES.file.length, kind: 'file', mime: 'text/plain', have: true } }));
  for (let i = 0; i < 30; i++) await db.putMessage(msg(ME, `note-${i}`, T0 + 100 + i, { text: `${NEEDLES.cleared} ${i}`, out: true, status: 'sent' }));
  await db.putMedia(NEEDLES.fileId, new Blob([NEEDLES.file], { type: 'text/plain' }));
  await db.putMedia('file-to-delete', new Blob([NEEDLES.deletedFile.repeat(40)], { type: 'text/plain' }));
  await store.idle();

  // What is deleted now must be gone from the file for good, not only unlisted.
  const before = sealedRecords(store);
  await db.deleteMessage(ANN, 'to-delete');
  // Written over, as an edit or a delete for everyone does: the old text must go the same way.
  await db.updateMessage(ANN, 'to-edit', (m) => (m ? { ...m, text: NEEDLES.afterEdit } : undefined));
  const expired = await db.takeExpired(T0 + 1000);
  await db.deleteMessages(ME);
  await db.deleteMedia('file-to-delete');
  await db.kvSet(NEEDLES.kvKey, 'changed');
  await db.kvSet(NEEDLES.kvKey, NEEDLES.kvValue);
  await store.idle();
  const after = sealedRecords(store);
  const gone = [...before].filter((v) => !after.has(v));
  // (40 bytes from inside each deleted record: enough to find it again, short enough to print.)
  ready({ expired: expired.rows.length, gone: gone.map((v) => v.slice(60, 140)), records: after.size });
  forever();
}

async function batch(dir: string): Promise<void> {
  const p = pathsIn(dir, 'fixture');
  const account = await openAccount(p.account, PASS);
  const { db } = await openDb(p.db, account.dk, 'batch');
  const start = ((await db.kvGet<number>('batches')) ?? 0) as number;
  ready({ start });
  for (let i = start; ; i++) {
    const rows = Array.from({ length: BATCH_ROWS }, (_, j) => msg(ANN, `batch-${i}-${j}`, T0 + 10_000 + i, { text: `batch ${i} row ${j}` }));
    await db.batchTx(needs(), (s) => {
      const c = s.contacts.get(ANN)!;
      return { writes: { ...noWrites(), rows, contacts: [{ ...c, unread: c.unread + BATCH_ROWS }], kv: [['batches', i + 1]], seen: rows.map((r) => ({ peer: ANN, id: r.id, at: 1 })) } };
    });
  }
}

async function hold(dir: string): Promise<void> {
  const p = pathsIn(dir, 'fixture');
  const account = await openAccount(p.account, PASS);
  const { db } = await openDb(p.db, account.dk, 'hold');
  ready({ messages: (await db.listAllMessages()).length });
  forever();
}

async function lock(dir: string): Promise<void> {
  await lockProfile(dir);
  ready({});
  forever();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [mode, dir] = process.argv.slice(2);
  const run = mode === 'fill' ? fill : mode === 'batch' ? batch : mode === 'lock' ? lock : mode === 'hold' ? hold : null;
  if (!run || !dir) throw new Error('usage: tui-fixture.ts fill|batch|lock|hold <dir>');
  await run(dir);
}
