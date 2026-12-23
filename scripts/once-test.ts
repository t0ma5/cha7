// Unit test for view once: the `once` flag of payloads and the `opened`
// receipt (shared/src/payload.ts), the states of a view-once row
// (web/src/lib/once.ts), what received payloads write (web/src/lib/batch.ts),
// and that its content is never found, exported, backed up or linked.
// Run: node scripts/once-test.ts

import { decodePayload, type Payload } from '../shared/src/index.ts';
import { batchNeeds, emptyState, planBatch, preview, rowKey, type BatchCtx, type BatchNeeds, type BatchPlan, type BatchState, type BatchWrites, type Effect } from '../web/src/lib/batch.ts';
import { searchHit, type Contact, type Message } from '../web/src/lib/db.ts';
import type { Incoming } from '../web/src/lib/inbox.ts';
import {
  ONCE_PREVIEW, ONCE_TTL_MS, canOpenOnce, carryOnce, cleanOnce, hasOnceContent, onceExpired, onceKindOf, onceLabel, onceOpened, onceQuote, onceScrub, onceState, onceTake, quoteText,
} from '../web/src/lib/once.ts';
import { memberReceipt } from '../web/src/lib/groups.ts';
import { parseOutboxKey, receiptKey } from '../web/src/lib/outbox.ts';
import { cleanMessages } from '../web/src/lib/backup.ts';
import { chatToJson, chatToText } from '../web/src/lib/export.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const key = (c: string) => c.repeat(43);
const ME = key('M');
const ANN = key('A');
const CY = key('C');
const GID = 'G'.repeat(22);
const ID = 'i'.repeat(22);
const NOW = 1_800_000_000_000;
const round = (p: unknown) => decodePayload(new TextEncoder().encode(JSON.stringify(p)));
const blob = { id: 'B'.repeat(22), key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 1000 };
const text = (more: object) => round({ t: 'text', text: 'secret', name: 'Ann', ...more });
const media = (more: object, kind = 'image', mime = 'image/webp') => round({ t: 'media', kind, name: 'Ann', blob, mime, ...more });

// ---------- payloads: the `once` flag ----------
check('a view-once text round-trips', (text({ once: true }) as { once?: true } | null)?.once === true);
check('a text without the flag has none', text({}) !== null && !('once' in (text({}) as object)));
check('`once` must be exactly true', text({ once: false }) === null && text({ once: 1 }) === null && text({ once: 'true' }) === null && text({ once: null }) === null);
check('a view-once message is never a forward', text({ once: true, fwd: true }) === null && media({ once: true, fwd: true }) === null);
check('a view-once text in a group round-trips', (text({ once: true, g: GID, mentions: [CY] }) as { once?: true; g?: string } | null)?.g === GID);
check('a view-once photo round-trips', (media({ once: true, w: 800, h: 600, caption: 'look' }) as { once?: true; caption?: string } | null)?.once === true);
check('a view-once photo carries no preview picture', media({ once: true, thumb: 'AAAA' }) === null && media({ thumb: 'AAAA' }) !== null);
check('a view-once voice note and file round-trip', media({ once: true, dur: 4 }, 'audio', 'audio/webm') !== null && media({ once: true, fname: 'plan.pdf' }, 'file', 'application/octet-stream') !== null);
check('`once` on media must be exactly true', media({ once: 'yes' }) === null && media({ once: 0 }) === null);

// The copy of a sent message for my own devices: no content.
const sync = (msg: object, peer = ANN) => round({ t: 'sync', op: 'msg', peer, msg: { id: ID, ts: 1, ...msg } });
check('sync: a sent view-once text is only its kind', JSON.stringify((sync({ kind: 'text', text: '', once: 'text' }) as { msg: object }).msg) === JSON.stringify({ id: ID, ts: 1, kind: 'text', text: '', once: 'text' }));
check('sync: it must not carry the text', sync({ kind: 'text', text: 'secret', once: 'text' }) === null);
check('sync: it must not carry the file', sync({ kind: 'image', text: '', once: 'image', media: { blob, mime: 'image/webp' } }) === null);
check('sync: a view-once photo, voice note, audio and file, without media', sync({ kind: 'image', text: '', once: 'image' }) !== null && sync({ kind: 'audio', text: '', once: 'voice' }) !== null && sync({ kind: 'audio', text: '', once: 'audio' }) !== null && sync({ kind: 'file', text: '', once: 'file' }) !== null);
check('sync: the kind must fit', sync({ kind: 'text', text: '', once: 'image' }) === null && sync({ kind: 'image', text: '', once: 'voice' }) === null && sync({ kind: 'image', text: '', once: true }) === null && sync({ kind: 'image', text: '', once: 'video' }) === null);
check('sync: never a forward', sync({ kind: 'text', text: '', once: 'text', fwd: true }) === null);
check('sync: the id of a group file to count as done', (sync({ kind: 'image', text: '', once: 'image', blob: blob.id }, GID) as { msg: { blob?: string } } | null)?.msg.blob === blob.id);
check('sync: that id only with a file, well-formed, and only on a view-once copy', sync({ kind: 'text', text: '', once: 'text', blob: blob.id }) === null && sync({ kind: 'image', text: '', once: 'image', blob: 'x' }) === null && sync({ kind: 'text', text: 'hi', blob: blob.id }) === null);
check('sync: a normal copy can\'t smuggle the flag in its media', sync({ kind: 'image', text: '', media: { blob, mime: 'image/webp', once: true } }) === null);
check('sync: "opened on another device" round-trips', (round({ t: 'sync', op: 'opened', peer: ANN, id: ID }) as { op?: string } | null)?.op === 'opened' && round({ t: 'sync', op: 'opened', peer: ANN, id: 'x' }) === null);

// ---------- payloads: the `opened` receipt ----------
check('an "opened" receipt round-trips', (round({ t: 'receipt', kind: 'opened', ids: [ID] }) as { kind?: string } | null)?.kind === 'opened');
check('...also for a group message', (round({ t: 'receipt', kind: 'opened', ids: [ID], g: GID }) as { g?: string } | null)?.g === GID);
check('other receipt kinds are refused', round({ t: 'receipt', kind: 'viewed', ids: [ID] }) === null && round({ t: 'receipt', kind: 'opened', ids: [] }) === null && round({ t: 'receipt', kind: 'opened', ids: ['x'] }) === null);
{
  const k = receiptKey(ANN, 'opened', [ID], GID);
  const e = parseOutboxKey(k);
  check('an "opened" receipt waits in the outbox like the others', e?.type === 'receipt' && e.kind === 'opened' && e.ids.join() === ID && e.g === GID);
  check('an unknown receipt kind in the outbox is dropped', parseOutboxKey(`rcpt ${ANN} viewed ${ID}`) === null);
}

// ---------- states (lib/once.ts) ----------
const row = (over: Partial<Message>): Message => ({ peer: ANN, id: ID, out: false, kind: 'text', text: 'secret', ts: NOW, status: 'received', once: { st: 'closed', k: 'text' }, ...over });
const photo = (over: Partial<Message> = {}): Message => row({ kind: 'image', text: 'caption', once: { st: 'closed', k: 'image' }, media: { ...blob, kind: 'image', mime: 'image/webp', have: true, w: 8, h: 6 }, ...over });
check('what kind it is', onceKindOf('text') === 'text' && onceKindOf(undefined) === 'text' && onceKindOf('image') === 'image' && onceKindOf('audio') === 'voice' && onceKindOf('audio', 'Audio') === 'audio' && onceKindOf('file', 'a.pdf') === 'file');
check('closed bubbles say what it is, never what it says', onceLabel(row({}), NOW) === 'Message · view once' && onceLabel(photo(), NOW) === 'Photo · view once' && onceLabel(row({ once: { st: 'closed', k: 'voice' } }), NOW) === 'Voice message · view once' && onceLabel(row({ once: { st: 'closed', k: 'file' } }), NOW) === 'File · view once');
check('a closed one can be opened', canOpenOnce(row({}), NOW) && onceState(row({}), NOW) === 'closed' && hasOnceContent(row({})) && hasOnceContent(photo()));
{
  const opened = onceScrub(photo({ edited: 5, mentions: [CY] }), 'opened', NOW + 5);
  check('opened: the text, the file, "edited" and the mentions are gone from the row', opened.text === '' && opened.media === undefined && opened.edited === undefined && opened.mentions === undefined && !hasOnceContent(opened));
  check('opened: what stays is that it was a photo, opened, and when', opened.once?.st === 'opened' && opened.once.k === 'image' && opened.once.at === NOW + 5 && opened.kind === 'image' && opened.id === ID);
  check('opened: the bubble says so and can\'t be opened again', onceLabel(opened, NOW + 10) === 'Opened' && !canOpenOnce(opened, NOW + 10));
  check('nothing of it is in the row any more', !JSON.stringify(opened).includes('caption') && !JSON.stringify(opened).includes(blob.key));
}
{
  const old = row({ ts: NOW - ONCE_TTL_MS - 1 });
  check('14 days unopened: expired, and it can\'t be opened', onceExpired(old, NOW) && onceState(old, NOW) === 'expired' && !canOpenOnce(old, NOW) && onceLabel(old, NOW) === 'Expired');
  check('one second before that it still can', !onceExpired(row({ ts: NOW - ONCE_TTL_MS + 1000 }), NOW) && canOpenOnce(row({ ts: NOW - ONCE_TTL_MS + 1000 }), NOW));
  const gone = onceScrub(old, 'expired', NOW);
  check('expired: the content is deleted, the row says "Expired"', gone.text === '' && gone.once?.st === 'expired' && onceLabel(gone, NOW) === 'Expired');
  check('an opened one never "expires"', !onceExpired(onceScrub(old, 'opened', NOW), NOW + ONCE_TTL_MS * 2));
  check('mine never expires either', !onceExpired(row({ out: true, ts: 1, once: { st: 'out', k: 'text' } }), NOW));
}
{
  const mine = row({ out: true, status: 'sending', once: { st: 'out', k: 'image' }, kind: 'image', media: { ...blob, kind: 'image', mime: 'image/webp', have: true } });
  check('mine: closed for me too', onceLabel(mine, NOW) === 'Photo · view once' && !canOpenOnce(mine, NOW));
  const left = onceScrub({ ...mine, status: 'sent' });
  check('mine, once it has left: the content goes here too', left.text === '' && left.media === undefined && left.once?.st === 'out' && onceLabel(left, NOW) === 'Photo · view once');
  check('mine, 1:1: "Opened" once they opened it', onceLabel({ ...left, once: { ...left.once!, at: NOW } }, NOW) === 'Opened');
  check('scrubbing keeps when they opened it', onceScrub({ ...mine, once: { st: 'out', k: 'image', at: 7 } }).once?.at === 7);
  const mem = { [ANN]: { st: 'sent' as const, o: 5 }, [CY]: { st: 'sent' as const }, [key('D')]: { st: 'sent' as const, o: 6 }, [key('E')]: { st: 'failed' as const } };
  check('mine, in a group: "Opened 2/4"', onceOpened(mem).n === 2 && onceOpened(mem).of === 4 && onceLabel({ ...left, mem }, NOW) === 'Photo · view once · Opened 2/4');
  check('...and nothing about it before anyone did', onceLabel({ ...left, mem: { [ANN]: { st: 'sent' } } }, NOW) === 'Photo · view once');
  const r1 = memberReceipt({ [ANN]: { st: 'sent' } }, ANN, 'opened', 9);
  check('a member\'s "opened" is noted with its time (and means it arrived, not that it shows as read)', r1?.[ANN].o === 9 && r1[ANN].d === 9 && r1[ANN].r === undefined);
  check('...once, and only from someone it went to', memberReceipt(r1, ANN, 'opened', 10) === r1 && memberReceipt(r1, CY, 'opened', 10) === r1);
}
check('the one-line preview never has the content', preview(row({})) === ONCE_PREVIEW && preview(photo()) === ONCE_PREVIEW && preview(row({ kind: 'file', once: { st: 'closed', k: 'file' }, media: { ...blob, kind: 'file', mime: 'application/octet-stream', have: true, fname: 'plan.pdf' } })) === ONCE_PREVIEW && preview(onceScrub(row({}), 'opened', 1)) === ONCE_PREVIEW);

// ---------- received payloads (lib/batch.ts) ----------
class Db {
  contacts = new Map<string, Contact>();
  messages = new Map<string, Message>();
  seen = new Set<string>();
  media = new Set<string>();
  ctx: BatchCtx = { me: ME, now: NOW, active: null, hidden: false, autoOk: () => true, fileId: (peer, id) => `file ${peer} ${id}`, invitesKey: 'inv', groupSigOk: () => true };
  of(peer: string): Message[] {
    return [...this.messages.values()].filter((m) => m.peer === peer).sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  }
  load(needs: BatchNeeds, all = false): BatchState {
    const s = emptyState();
    for (const c of this.contacts.values()) s.contacts.set(c.pub, structuredClone(c));
    const hold = (m: Message | undefined) => m && s.messages.set(rowKey(m.peer, m.id), structuredClone(m));
    for (const [peer, id] of needs.seen) if (this.seen.has(rowKey(peer, id))) s.seen.add(rowKey(peer, id));
    for (const [peer, id] of needs.rows) hold(this.messages.get(rowKey(peer, id)));
    for (const peer of needs.last) hold(this.of(peer).at(-1));
    for (const peer of needs.unread) for (const m of this.of(peer)) if (!m.out && m.status === 'received') hold(m);
    for (const peer of needs.files) s.files.set(peer, this.of(peer).filter((m) => m.media).map((m) => m.media!.id));
    if (all) for (const m of this.messages.values()) hold(m);
    return s;
  }
  write(w: BatchWrites, needs: BatchNeeds): void {
    if (w.files.length && !needs.stores.includes('media')) check('a batch that deletes a file opens the media store', false);
    for (const id of w.files) this.media.delete(id);
    for (const m of w.rows) this.messages.set(rowKey(m.peer, m.id), structuredClone(m));
    for (const s of w.seen) this.seen.add(rowKey(s.peer, s.id));
    for (const c of w.contacts) this.contacts.set(c.pub, structuredClone(c));
  }
  run(items: Incoming[]): BatchPlan {
    const needs = batchNeeds(items, this.ctx);
    const plan = planBatch(this.load(needs), items, this.ctx);
    const full = planBatch(this.load(needs, true), items, this.ctx);
    const canon = (p: BatchPlan) => JSON.stringify([p.writes.rows.map((r) => JSON.stringify(r)).sort(), p.writes.contacts.map((r) => JSON.stringify(r)).sort(), p.effects]);
    if (canon(plan) !== canon(full)) check('the needs cover every lookup of the plan', false, JSON.stringify(items.map((m) => m.payload?.t)));
    this.write(plan.writes, needs);
    return plan;
  }
}
let n = 0;
const mid = () => `e${String(++n).padStart(21, '0')}`;
const env = (from: string, payload: Payload, more: Partial<Incoming> = {}): Incoming => ({ id: mid(), from, ts: NOW - 60_000, at: NOW - 60_000, payload, ...more });
const person = (pub: string, name: string): Contact => ({ pub, name, alias: '', status: 'accepted', added: 1, lastTs: 0, lastText: '', lastOut: false, unread: 0 });
const eff = <T extends Effect['t']>(p: BatchPlan, t: T) => p.effects.filter((e) => e.t === t) as Extract<Effect, { t: T }>[];
const device = () => {
  const d = new Db();
  d.contacts.set(ANN, person(ANN, 'Ann'));
  d.contacts.set(GID, { ...person(GID, 'Trip'), group: { members: [ANN, ME, CY], owner: ANN, ver: 1, sig: 's' } });
  return d;
};

{
  const d = device();
  d.ctx.hidden = true;
  const m = env(ANN, { t: 'text', text: 'the code is 4711', name: 'Ann', once: true });
  const p = d.run([m]);
  d.ctx.hidden = false;
  const r = d.messages.get(rowKey(ANN, m.id))!;
  check('a view-once text arrives closed, with its content held for the one view', r.once?.st === 'closed' && r.once.k === 'text' && r.text === 'the code is 4711');
  check('the chat list shows no preview text', d.contacts.get(ANN)!.lastText === ONCE_PREVIEW);
  check('nor does the pop-up', eff(p, 'notify')[0]?.body === ONCE_PREVIEW);
  check('it is receipted as delivered like any message', eff(p, 'receipt')[0]?.kind === 'delivered');
  check('search does not find it', !searchHit(r, '4711') && !searchHit(r, 'code'));

  // An edit can't change it; a delete for everyone removes it.
  d.run([env(ANN, { t: 'edit', id: m.id, text: 'changed' })]);
  check('a view-once message can\'t be edited', d.messages.get(rowKey(ANN, m.id))?.text === 'the code is 4711' && !d.messages.get(rowKey(ANN, m.id))?.edited);

  // Opened on another device of mine.
  const p2 = d.run([env(ME, { t: 'sync', op: 'opened', peer: ANN, id: m.id })]);
  const o = d.messages.get(rowKey(ANN, m.id))!;
  check('opened on my other device: the copy here is deleted and says "Opened"', o.text === '' && o.once?.st === 'opened' && onceLabel(o, NOW) === 'Opened' && p2.writes.rows.length === 1);
  const again = d.run([env(ME, { t: 'sync', op: 'opened', peer: ANN, id: m.id })]);
  check('...once', again.writes.rows.length === 0);
  d.run([env(ANN, { t: 'delete', id: m.id })]);
  const del = d.messages.get(rowKey(ANN, m.id))!;
  check('deleted for everyone: a normal "deleted" placeholder', del.deleted === true && del.once === undefined);
}
{
  // A view-once photo: the file too.
  const d = device();
  const m = env(ANN, { t: 'media', kind: 'image', name: 'Ann', blob, mime: 'image/webp', w: 800, h: 600, caption: 'our secret', once: true });
  const p = d.run([m]);
  const r = d.messages.get(rowKey(ANN, m.id))!;
  check('a view-once photo arrives closed, with no thumbnail', r.once?.k === 'image' && r.media?.src === blob.id && r.media.id === d.ctx.fileId(ANN, m.id) && r.media.thumb === undefined);
  check('it loads like any photo (the auto-download setting applies)', eff(p, 'fetch').length === 1);
  check('search does not find its caption', !searchHit(r, 'secret'));
  // This device loaded it; then it was opened elsewhere.
  d.messages.set(rowKey(ANN, m.id), { ...r, media: { ...r.media!, have: true } });
  d.media.add(r.media!.id);
  const p2 = d.run([env(ME, { t: 'sync', op: 'opened', peer: ANN, id: m.id })]);
  const o = d.messages.get(rowKey(ANN, m.id))!;
  check('opened elsewhere: the file is deleted from this device, and its URL let go', !d.media.has(r.media!.id) && o.media === undefined && o.text === '' && eff(p2, 'dropUrl')[0]?.id === r.media!.id);
  check('...and no "file done" is needed: this device had it', eff(p2, 'frame').length === 0);

  // A device that never loaded it tells the server it won't.
  const e = device();
  e.ctx.autoOk = () => false;
  const m2 = env(ANN, { t: 'media', kind: 'audio', name: 'Ann', blob, mime: 'audio/webm', dur: 3, once: true });
  const pe = e.run([m2]);
  check('a view-once voice note that waits for a tap is not fetched', eff(pe, 'fetch').length === 0 && e.messages.get(rowKey(ANN, m2.id))?.once?.k === 'voice');
  const p3 = e.run([env(ME, { t: 'sync', op: 'opened', peer: ANN, id: m2.id })]);
  check('opened elsewhere before it was loaded here: the server copy is let go for this device', eff(p3, 'frame').some((f) => f.frame.t === 'blobdone' && f.frame.id === blob.id));
  // Someone else can't say it.
  const f = device();
  const m3 = env(ANN, { t: 'text', text: 'x', name: 'Ann', once: true });
  f.run([m3, env(ANN, { t: 'sync', op: 'opened', peer: ANN, id: m3.id })]);
  check('only my own devices can mark it opened', f.messages.get(rowKey(ANN, m3.id))?.once?.st === 'closed');
}
{
  // In a group.
  const d = device();
  const m = env(CY, { t: 'text', text: 'group secret', name: 'Cy', g: GID, once: true });
  d.run([m]);
  const r = d.messages.get(rowKey(GID, m.id))!;
  check('a view-once message in a group arrives closed, and the list names only its sender', r.once?.st === 'closed' && r.from === CY && d.contacts.get(GID)!.lastText === `Cy: ${ONCE_PREVIEW}`);
}
{
  // My own view-once message, and the "opened" receipt.
  const d = device();
  const sent: Message = { peer: ANN, id: 's'.repeat(22), out: true, kind: 'image', text: '', ts: NOW - 5000, status: 'sent', once: { st: 'out', k: 'image' } };
  const plain: Message = { peer: ANN, id: 'p'.repeat(22), out: true, kind: 'text', text: 'hi', ts: NOW - 5000, status: 'sent' };
  d.messages.set(rowKey(ANN, sent.id), sent);
  d.messages.set(rowKey(ANN, plain.id), plain);
  d.run([env(ANN, { t: 'receipt', kind: 'opened', ids: [sent.id, plain.id] }, { at: NOW - 1000 })]);
  const s = d.messages.get(rowKey(ANN, sent.id))!;
  check('"opened" from the recipient: noted with its time; the ticks say delivered, not read', s.once?.at === NOW - 1000 && s.status === 'delivered' && onceLabel(s, NOW) === 'Opened');
  check('"opened" means nothing for a normal message', JSON.stringify(d.messages.get(rowKey(ANN, plain.id))) === JSON.stringify(plain));
  d.run([env(ANN, { t: 'receipt', kind: 'read', ids: [sent.id] })]);
  d.run([env(ANN, { t: 'receipt', kind: 'opened', ids: [sent.id] }, { at: NOW })]);
  check('a read receipt still moves the ticks; a second "opened" changes nothing', d.messages.get(rowKey(ANN, sent.id))?.status === 'read' && d.messages.get(rowKey(ANN, sent.id))?.once?.at === NOW - 1000);
  d.run([env(CY, { t: 'receipt', kind: 'opened', ids: [sent.id] })]);
  check('"opened" from someone else changes nothing', d.messages.get(rowKey(ANN, sent.id))?.once?.at === NOW - 1000);

  const g: Message = { peer: GID, id: 'g'.repeat(22), out: true, kind: 'text', text: '', ts: NOW - 5000, status: 'sent', once: { st: 'out', k: 'text' }, mem: { [ANN]: { st: 'sent' }, [CY]: { st: 'sent' } } };
  d.messages.set(rowKey(GID, g.id), g);
  d.run([env(ANN, { t: 'receipt', kind: 'opened', ids: [g.id], g: GID }, { at: NOW - 500 })]);
  const gr = d.messages.get(rowKey(GID, g.id))!;
  check('in a group: per member, "Opened 1/2"', gr.mem?.[ANN].o === NOW - 500 && gr.mem[CY].o === undefined && onceLabel(gr, NOW) === 'Message · view once · Opened 1/2');

  // Sent from another device of mine: this one never gets the content.
  const p = d.run([env(ME, { t: 'sync', op: 'msg', peer: GID, msg: { id: 'x'.repeat(22), ts: NOW - 100, kind: 'image', text: '', once: 'image', blob: blob.id } })]);
  const x = d.messages.get(rowKey(GID, 'x'.repeat(22)))!;
  check('my view-once message from another device: a closed row with no content', x.out && x.once?.st === 'out' && x.once.k === 'image' && x.text === '' && x.media === undefined && Object.keys(x.mem ?? {}).length === 2);
  check('...its group file is counted as done here without fetching it', eff(p, 'fetch').length === 0 && eff(p, 'frame').some((f) => f.frame.t === 'blobdone' && f.frame.id === blob.id));
  check('...and the chat list says only that', d.contacts.get(GID)!.lastText === ONCE_PREVIEW);
  d.run([env(ME, { t: 'sync', op: 'edit', at: Date.now(), peer: ANN, id: sent.id, text: 'edited' })]);
  check('a view-once message of mine can\'t be edited from another device', d.messages.get(rowKey(ANN, sent.id))?.text === '');
}

// ---------- export, backups, device links ----------
{
  const closed = row({ id: 'a'.repeat(22), text: 'the code is 4711' });
  const pic = photo({ id: 'b'.repeat(22) });
  const sending = row({ id: 'c'.repeat(22), out: true, status: 'sending', text: 'not sent yet', once: { st: 'out', k: 'text' } });
  const opened = onceScrub(row({ id: 'd'.repeat(22) }), 'opened', 5);
  const txt = chatToText([closed, pic], 'Ann', 'Me', NOW);
  check('a text export has no view-once content', txt.includes('[view once]') && !txt.includes('4711') && !txt.includes('caption'));
  const json = chatToJson([closed, pic], 'Ann', 'Me', NOW);
  check('nor has a JSON export', json.includes('"viewOnce": true') && !json.includes('4711') && !json.includes('caption') && !json.includes('image/webp'));

  const carried = [closed, pic, sending, opened].map(carryOnce);
  check('a backup or device link carries no view-once content', !JSON.stringify(carried).includes('4711') && !JSON.stringify(carried).includes('caption') && !JSON.stringify(carried).includes('not sent yet') && !JSON.stringify(carried).includes(blob.key));
  check('an unopened one comes along as "not on this device"', carried[0].once?.st === 'none' && carried[1].once?.st === 'none' && carried[1].media === undefined && !canOpenOnce(carried[0], NOW) && onceLabel(carried[1], NOW).startsWith('Photo · view once'));
  check('mine and an opened one keep only what they were', carried[2].once?.st === 'out' && carried[2].text === '' && carried[3].once?.st === 'opened' && carried[3].once.at === 5);
  check('a normal message is carried as it is', carryOnce(row({ once: undefined })).text === 'secret');

  // Reading a file: whatever it says, a view-once row comes back without content.
  const forged = [
    { ...closed },
    { ...pic, once: { st: 'opened', k: 'image' } },
    { ...closed, id: 'e'.repeat(22), once: { st: 'weird', k: 'text' } },
    { ...closed, id: 'f'.repeat(22), once: { st: 'out', k: 'text' } },
    { ...closed, id: 'g'.repeat(22), once: 'yes' },
    { ...closed, id: 'h'.repeat(22), once: undefined },
  ] as unknown as Message[];
  const back = cleanMessages(forged);
  check('restore: a closed one is not openable and has no content', back[0].once?.st === 'none' && back[0].text === '');
  check('restore: an "opened" row that still has content loses it', back[1].once?.st === 'opened' && back[1].media === undefined && back[1].text === '');
  check('restore: rows with a malformed view-once part are dropped (a received row is never "out")', back.length === 3 && back[2].text === 'the code is 4711' && back[2].once === undefined);
  check('the view-once part of a stored row is checked', cleanOnce({ st: 'closed', k: 'text' }, false)?.st === 'closed' && cleanOnce({ st: 'out', k: 'text' }, true)?.st === 'out' && cleanOnce({ st: 'closed', k: 'text' }, true) === null && cleanOnce({ st: 'closed', k: 'movie' }, false) === null && cleanOnce(null, false) === null);
}

// ---------- a reply that quotes a view-once message: no content in the quote ----------
{
  type Q = { id: string; author: string; kind: string; snippet: string; once?: true };
  const replyOf = (p: Payload | null) => (p as { reply?: Q } | null)?.reply;
  const q = onceQuote(ID, ANN, 'image');
  check('the quote of a view-once message has no snippet, only its kind', q.snippet === '' && q.once === true && q.kind === 'image' && q.id === ID && q.author === ANN);
  const back = replyOf(text({ reply: q }));
  check('it round-trips in a text', back?.once === true && back.snippet === '' && back.kind === 'image');
  const viaViewer = text({ once: true, reply: q }) as { once?: true; reply?: Q } | null;
  check('and in a view-once reply (sent from the viewer)', viaViewer?.once === true && viaViewer.reply?.once === true);
  check('and in a photo', replyOf(media({ reply: onceQuote(ID, ANN, 'text') }))?.once === true);
  check('a view-once quote with a snippet is refused', text({ reply: { ...q, snippet: 'the code is 4711' } }) === null && media({ reply: { ...q, snippet: 'x' } }) === null);
  check('the mark must be exactly true', [false, 1, 'true', null].every((once) => text({ reply: { ...q, once } }) === null));
  check('a view-once quote still needs a snippet field', text({ reply: { id: ID, author: ANN, kind: 'text', once: true } }) === null);
  const plain = replyOf(text({ reply: { id: ID, author: ANN, kind: 'text', snippet: 'hi' } }));
  check('a normal quote has no mark', plain?.snippet === 'hi' && !('once' in (plain as object)));
  check('the sync copy of a reply keeps the mark', (round({ t: 'sync', op: 'msg', peer: ANN, msg: { id: ID, ts: 1, kind: 'text', text: 'x', reply: q } }) as { msg?: { reply?: Q } } | null)?.msg?.reply?.once === true);
  check('and refuses a snippet there too', round({ t: 'sync', op: 'msg', peer: ANN, msg: { id: ID, ts: 1, kind: 'text', text: 'x', reply: { ...q, snippet: 'x' } } }) === null);

  check('a marked quote shows "View once message"', quoteText(q) === ONCE_PREVIEW);
  check('so does any quote of a message known here as view once, whatever its snippet', quoteText({ snippet: 'the code is 4711' }, true) === ONCE_PREVIEW);
  check('a normal quote shows its snippet', quoteText({ snippet: 'hi' }) === 'hi' && quoteText({ snippet: 'hi' }, false) === 'hi');

  // Export: a reply to a view-once message never shows a snippet of it.
  const base = { peer: ANN, out: false, kind: 'text' as const, status: 'seen' as const };
  const target: Message = { ...base, id: ID, text: '', ts: NOW, once: { st: 'opened', k: 'text' } };
  const forgedReply: Message = { ...base, id: 'r'.repeat(22), out: true, text: 'ok', ts: NOW + 1, status: 'sent', reply: { id: ID, author: ANN, kind: 'text', snippet: 'the code is 4711' } };
  const marked: Message = { ...forgedReply, id: 's'.repeat(22), reply: onceQuote('z'.repeat(22), ANN, 'text') };
  const out = chatToText([target, forgedReply, marked], 'Ann', 'Me', NOW) + chatToJson([target, forgedReply, marked], 'Ann', 'Me', NOW);
  check('an export shows such a quote as "View once message"', !out.includes('4711') && out.split(ONCE_PREVIEW).length - 1 === 4);
}

// ---------- a reply arrives: its quote is made content-free from the stored row (lib/batch.ts) ----------
{
  const secret = 'the code is 4711';
  const quoteOfReply = (d: Db, peer: string, id: string) => d.messages.get(rowKey(peer, id))?.reply;
  const bare = (q: { snippet: string; once?: true } | undefined) => !!q && q.once === true && q.snippet === '' && !('thumb' in q);
  // The quoted message in every state a view-once row can have here.
  const states: [string, Message][] = [
    ['unopened', { peer: ANN, id: 'u'.repeat(22), out: false, kind: 'text', text: secret, ts: NOW - 9000, status: 'received', once: { st: 'closed', k: 'text' } }],
    ['opened', { peer: ANN, id: 'p'.repeat(22), out: false, kind: 'text', text: '', ts: NOW - 8000, status: 'seen', once: { st: 'opened', k: 'text', at: NOW - 7000 } }],
    ['expired', { peer: ANN, id: 'q'.repeat(22), out: false, kind: 'text', text: '', ts: NOW - 8000, status: 'seen', once: { st: 'expired', k: 'text' } }],
    ['sent by me', { peer: ANN, id: 'm'.repeat(22), out: true, kind: 'image', text: '', ts: NOW - 6000, status: 'sent', once: { st: 'out', k: 'image' } }],
  ];
  for (const [name, target] of states) {
    const d = device();
    d.messages.set(rowKey(ANN, target.id), target);
    // A reply whose quote carries a snippet and no mark (an app that doesn't follow the rule, or one that didn't know).
    const r = env(ANN, { t: 'text', text: 'ok', name: 'Ann', reply: { id: target.id, author: target.out ? ME : ANN, kind: target.kind ?? 'text', snippet: secret } });
    d.run([r]);
    const q = quoteOfReply(d, ANN, r.id);
    check(`a reply that quotes a view-once message (${name}) is stored with a content-free quote`, bare(q) && q?.id === target.id && !JSON.stringify(d.messages.get(rowKey(ANN, r.id))).includes('4711'));
  }
  {
    const d = device();
    const target = states[0][1];
    d.messages.set(rowKey(ANN, target.id), target);
    // The same from another device of mine (the copy of my own reply).
    const sid = 'y'.repeat(22);
    d.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: sid, ts: NOW - 100, kind: 'text', text: 'ok', reply: { id: target.id, author: ANN, kind: 'text', snippet: secret } } })]);
    check('...also in the copy of my own reply from another device', bare(quoteOfReply(d, ANN, sid)));
    // A normal message is quoted from its stored row; a message this device doesn't hold is quoted by nothing.
    const plain: Message = { peer: ANN, id: 'n'.repeat(22), out: false, kind: 'text', text: 'hello', ts: NOW - 5000, status: 'seen' };
    d.messages.set(rowKey(ANN, plain.id), plain);
    const r1 = env(ANN, { t: 'text', text: 'ok', name: 'Ann', reply: { id: plain.id, author: ANN, kind: 'text', snippet: 'hello' } });
    const r2 = env(ANN, { t: 'text', text: 'ok', name: 'Ann', reply: { id: 'k'.repeat(22), author: ANN, kind: 'text', snippet: 'gone' } });
    d.run([r1, r2]);
    check('a quote of a normal message says what the stored message says; one not on this device says only that', quoteOfReply(d, ANN, r1.id)?.snippet === 'hello' && !quoteOfReply(d, ANN, r1.id)?.once && quoteOfReply(d, ANN, r2.id)?.miss === true && quoteOfReply(d, ANN, r2.id)?.snippet === '');
    // The view-once message and the reply to it in the same batch.
    const once = env(ANN, { t: 'text', text: secret, name: 'Ann', once: true });
    const r3 = env(ANN, { t: 'text', text: 'see above', name: 'Ann', reply: { id: once.id, author: ANN, kind: 'text', snippet: secret } });
    d.run([once, r3]);
    check('...also when both arrive in one batch', bare(quoteOfReply(d, ANN, r3.id)));
    // One row read per reply (besides the message's own id: is it free?), none for a message without a quote.
    const ctx = d.ctx;
    const rowsFor = (payload: Payload) => batchNeeds([env(ANN, payload)], ctx).rows.length;
    check('one extra row is read for a reply, none otherwise', rowsFor({ t: 'text', text: 'x', name: 'Ann' }) === 1 && rowsFor({ t: 'text', text: 'x', name: 'Ann', reply: { id: plain.id, author: ANN, kind: 'text', snippet: 'hello' } }) === 2 && rowsFor({ t: 'text', text: 'x', name: 'Ann', reply: onceQuote(plain.id, ANN, 'text') }) === 2);
  }
  {
    // In a group: the quoted row is the group's, whoever wrote it.
    const d = device();
    const target: Message = { peer: GID, id: 't'.repeat(22), out: false, from: CY, kind: 'image', text: '', ts: NOW - 9000, status: 'seen', once: { st: 'opened', k: 'image', at: NOW - 8000 } };
    d.messages.set(rowKey(GID, target.id), target);
    const r = env(ANN, { t: 'text', text: 'nice', name: 'Ann', g: GID, reply: { id: target.id, author: CY, kind: 'image', snippet: 'beach.jpg' } });
    d.run([r]);
    check('in a group chat too', bare(quoteOfReply(d, GID, r.id)) && quoteOfReply(d, GID, r.id)?.kind === 'image');
  }
}

// ---------- opening: the one step that uses a message up ----------
{
  const closedText: Message = { peer: ANN, id: 'q'.repeat(22), out: false, kind: 'text', text: 'the secret', ts: NOW - 1000, status: 'seen', once: { st: 'closed', k: 'text' } };
  const media = { id: 'm'.repeat(22), key: 'k', size: 10, chunks: 1, kind: 'image', mime: 'image/webp', have: true } as unknown as NonNullable<Message['media']>;
  const closedPhoto: Message = { ...closedText, id: 'r'.repeat(22), kind: 'image', text: '', media };
  const t = onceTake(closedText, undefined, NOW);
  check('take: a closed text becomes "Opened", with no text left', t?.once?.st === 'opened' && t.once.at === NOW && t.text === '' && t.once.k === 'text');
  const p = onceTake(closedPhoto, media.id, NOW);
  check('take: a closed photo becomes "Opened", with no file left', p?.once?.st === 'opened' && p.media === undefined);
  check('take: only once: the row it wrote is not taken again', onceTake(t!, undefined, NOW + 1) === null && onceTake(p!, media.id, NOW + 1) === null);
  check('take: not a row that is not there', onceTake(undefined, undefined, NOW) === null);
  check('take: not a deleted one, not mine, not an expired or opened one', onceTake({ ...closedText, deleted: true }, undefined, NOW) === null && onceTake({ ...closedText, out: true, once: { st: 'out', k: 'text' } }, undefined, NOW) === null && onceTake({ ...closedText, once: { st: 'expired', k: 'text' } }, undefined, NOW) === null && onceTake({ ...closedText, once: { st: 'none', k: 'text' } }, undefined, NOW) === null);
  check('take: nothing to show (a text without text, a photo without its file): it stays closed', onceTake({ ...closedText, text: '' }, undefined, NOW) === null && onceTake({ ...closedPhoto, media: undefined }, undefined, NOW) === null);
  check('take: another file than the one read for the screen: it stays closed', onceTake(closedPhoto, 'x'.repeat(22), NOW) === null && onceTake(closedPhoto, undefined, NOW) === null);
}

console.log(failures === 0 ? '\nAll view once checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
