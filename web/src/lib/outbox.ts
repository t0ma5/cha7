// Outbox entries are plain strings in kv "outbox", flushed oldest first:
//   "<peer> <id>"              a queued message (text or media)
//   "ctrl <peer> <id>"         an edit/delete, payload in kv "ctrl:<id>"
//   "rcpt <peer> <kind> <ids>" a receipt (delivered, read, or opened for a view-once
//                              message), ids comma-separated (base64url has no commas)
//   "rcpt <peer> <kind> <ids> <group>"  a receipt for messages of a group chat
//   "g <group> <id> <member>"  one member's copy of a group message: a group
//                              message is one job per member, each retried by itself
//
// Kept pure so the encoding can be unit-tested without IndexedDB.

import { MAX_STARS, type Payload, type ReceiptKind } from '@cha7/shared';

export type OutboxEntry =
  | { type: 'message'; peer: string; id: string }
  | { type: 'ctrl'; peer: string; id: string }
  | { type: 'receipt'; peer: string; kind: ReceiptKind; ids: string[]; g?: string }
  /** `peer`: the member this copy goes to (the inbox it is sent to). */
  | { type: 'gmessage'; peer: string; gid: string; id: string };

export const messageKey = (peer: string, id: string): string => `${peer} ${id}`;
export const ctrlKey = (peer: string, id: string): string => `ctrl ${peer} ${id}`;
export const receiptKey = (peer: string, kind: ReceiptKind, ids: string[], g?: string): string =>
  `rcpt ${peer} ${kind} ${ids.join(',')}${g ? ` ${g}` : ''}`;
export const groupKey = (gid: string, id: string, member: string): string => `g ${gid} ${id} ${member}`;
/** Start of every member's key for one group message. */
export const groupKeyPrefix = (gid: string, id: string): string => `g ${gid} ${id} `;

export function parseOutboxKey(key: string): OutboxEntry | null {
  const parts = key.split(' ');
  if (parts[0] === 'ctrl') {
    return parts[1] && parts[2] ? { type: 'ctrl', peer: parts[1], id: parts[2] } : null;
  }
  if (parts[0] === 'rcpt') {
    const kind = parts[2] === 'read' || parts[2] === 'delivered' || parts[2] === 'opened' ? parts[2] : null;
    const ids = (parts[3] ?? '').split(',').filter(Boolean);
    return parts[1] && kind && ids.length ? { type: 'receipt', peer: parts[1], kind, ids, ...(parts[4] ? { g: parts[4] } : {}) } : null;
  }
  if (parts[0] === 'g') {
    return parts[1] && parts[2] && parts[3] ? { type: 'gmessage', peer: parts[3], gid: parts[1], id: parts[2] } : null;
  }
  return parts[0] && parts[1] ? { type: 'message', peer: parts[0], id: parts[1] } : null;
}

/**
 * Entries that are messages waiting to send (receipts and controls don't
 * count). A group message counts once, however many members still wait.
 */
export function countQueued(keys: string[]): number {
  const seen = new Set<string>();
  for (const k of keys) {
    const e = parseOutboxKey(k);
    if (e?.type === 'message') seen.add(`${e.peer} ${e.id}`);
    else if (e?.type === 'gmessage') seen.add(`${e.gid} ${e.id}`);
  }
  return seen.size;
}

/**
 * The same count per chat: a contact's key (a 1:1 chat) or a group's id,
 * with how many of its messages wait. Chats with nothing waiting are left out.
 */
export function countQueuedBy(keys: string[]): Record<string, number> {
  const seen = new Set<string>();
  const out: Record<string, number> = {};
  for (const k of keys) {
    const e = parseOutboxKey(k);
    const chat = e?.type === 'message' ? e.peer : e?.type === 'gmessage' ? e.gid : null;
    if (!e || !chat || !('id' in e) || seen.has(`${chat} ${e.id}`)) continue;
    seen.add(`${chat} ${e.id}`);
    out[chat] = (out[chat] ?? 0) + 1;
  }
  return out;
}

/**
 * Does a newly queued control make an older one, still waiting for the same
 * inbox, pointless? Reactions: my newest reaction to a message replaces an
 * unsent earlier one (`react` to the other side, or the `sync` copy of it
 * for the same chat; in a group, the one to the same member for the same
 * group: the caller matches the inbox). And my profile photo: only the
 * newest one goes to an inbox. Everything else is sent as queued.
 */
export function replacesQueued(newer: Payload, older: Payload | undefined | null): boolean {
  if (!older) return false;
  if (newer.t === 'react') return older.t === 'react' && older.id === newer.id && older.g === newer.g;
  if (newer.t === 'sync' && newer.op === 'react')
    return older.t === 'sync' && older.op === 'react' && older.peer === newer.peer && older.id === newer.id;
  // (Asking for theirs and sending mine are two things.)
  if (newer.t === 'avatar') return older.t === 'avatar' && !newer.ask === !older.ask;
  // A device's name: only the newest of its kind (typed, or the device's own) goes to my other devices.
  if (newer.t === 'sync' && newer.op === 'devname')
    return older.t === 'sync' && older.op === 'devname' && older.dev === newer.dev && older.auto === newer.auto;
  return false;
}

/** Can a newly queued payload replace an older one at all (is `replacesQueued` or `mergeQueued` worth asking)? */
export const mayReplaceQueued = (p: Payload): boolean =>
  p.t === 'react' || p.t === 'avatar' || p.t === 'star' || (p.t === 'sync' && (p.op === 'react' || p.op === 'devname'));

/**
 * Stars: a newly queued list takes in one that still waits for my own inbox,
 * so starring many messages while offline (or one on and off again) leaves
 * one envelope, not one per tap. Returns the list that goes out in place of
 * both (per message the newer choice; `newer` wins a tie), or null when
 * these two don't merge: not two star lists, or more than one envelope holds.
 * The older one is then sent as queued.
 */
export function mergeQueued(newer: Payload, older: Payload | undefined | null): Payload | null {
  if (!older || newer.t !== 'star' || older.t !== 'star') return null;
  const by = new Map(newer.stars.map((x) => [`${x.p} ${x.id}`, x]));
  const kept = older.stars.filter((x) => {
    const n = by.get(`${x.p} ${x.id}`);
    if (!n) return true;
    // The older list has the newer choice (another clock, or a list put together again): it stays.
    if (x.at > n.at) by.set(`${x.p} ${x.id}`, x);
    return false;
  });
  const stars = [...kept, ...by.values()];
  return stars.length > MAX_STARS ? null : { ...newer, stars };
}

// ---------- Trying again ----------

/** Outbox retry after a send that failed for now (no network, 5xx, 429), doubling up to the max. */
export const RETRY_MIN_MS = 5_000;
export const RETRY_MAX_MS = 60_000;
/** Entries that only wait for someone's keys are looked at this often (the inbox itself asks their server far less, see lib/inbox.ts). */
export const WAIT_LOOK_MS = 60_000;

/**
 * Does this failed send only wait: for the other side's keys (they have none
 * published, or their app is from before hybrid sealing), or because the
 * server asked this device to leave that inbox alone until a time (`until`;
 * the request was not even sent)? Nothing is wrong with the network or the
 * server then: such an entry must not slow down the retries of everything
 * else, and is not a failure to count.
 */
export const waitsForKeys = (err: { retryable: boolean; status: number; until?: number }): boolean =>
  err.retryable && (err.status === 404 || !!err.until);

/**
 * When the outbox is tried again by itself after a flush. `left`: entries
 * still queued. `failed`: a send failed for now in that flush (no network, a
 * busy or full inbox, a server error), as opposed to entries that only wait
 * for someone's keys. `delay`: the wait a failure gets now.
 *
 * Returns `wait` (ms until the next try; null: none), the delay the failure
 * after this one gets, and the reason in words (for the diagnostics log).
 * Only failures back off: with nothing but waiting entries left, the delay
 * is short again, so the next real failure is retried soon.
 */
export function nextRetry(left: number, failed: boolean, delay: number): { wait: number | null; delay: number; why: string } {
  if (left <= 0) return { wait: null, delay: RETRY_MIN_MS, why: 'nothing queued' };
  if (failed) return { wait: delay, delay: Math.min(RETRY_MAX_MS, delay * 2), why: 'a send failed for now' };
  return { wait: WAIT_LOOK_MS, delay: RETRY_MIN_MS, why: 'only waiting entries left' };
}

/**
 * The order a flush goes through the outbox: entries for inboxes that wait
 * for keys come last, so the question to their server (or a slow answer)
 * never holds up a send to anyone else. The order per inbox stays as queued.
 */
export function waitingLast(keys: string[], waits: (peer: string) => boolean): string[] {
  const first: string[] = [];
  const last: string[] = [];
  for (const k of keys) {
    const peer = parseOutboxKey(k)?.peer;
    (peer && waits(peer) ? last : first).push(k);
  }
  return last.length ? [...first, ...last] : keys;
}

// ---------- Lanes ----------
// The outbox is flushed in two lanes that run side by side:
//   'own'    everything for my own inbox (the sync copies for my other
//            devices). The server answers such a copy only once my other
//            connected devices have it, or after a wait of up to 1.5 s.
//   'peers'  everything for anyone else's inbox.
// So a copy the server holds for my devices never keeps a message, an edit
// or a reaction for someone else waiting behind it. Within a lane nothing
// changes: one flush at a time, entries in the order queued (per inbox).

export type Lane = 'own' | 'peers';
export const LANES: readonly Lane[] = ['peers', 'own'];

/**
 * The lane of an outbox key: by the inbox it is sent to, whatever it is (a
 * message, a control, a receipt, a member's copy of a group message). `me`:
 * my own key. A key that cannot be read goes with 'peers' (one lane drops it).
 *
 * A group message's copy counts by its member, also when its file is uploaded
 * to my own inbox first: that upload is a plain request my inbox answers at
 * once, not a copy it holds for my other devices.
 */
export const laneOf = (key: string, me: string): Lane => (parseOutboxKey(key)?.peer === me ? 'own' : 'peers');

/** One lane's entries, in the order queued. */
export const laneKeys = (keys: string[], lane: Lane, me: string): string[] => keys.filter((k) => laneOf(k, me) === lane);

/** What the flush needs to know of a failed send (see SendError in lib/inbox.ts). */
export interface SendFailure {
  retryable: boolean;
  status: number;
  until?: number;
}

// ---------- A message that is deleted or edited while it is on its way ----------
// Making a message ready can take minutes (a video is uploaded first), and
// several wait in one request's batch. So its row is looked at three times:
// when the entry is taken up, again when its file is uploaded, and once more
// right before the request (`leaving`), where the row is also marked `tried`
// in the same transaction. A message deleted before that mark is never sent.
// One deleted (for everyone) or edited after it may be at the other side, so
// they get the `delete` or the `edit` behind it. The mark is taken back when
// an answer says for good that nothing arrived.

/** May this 1:1 message of mine be at the other side: sent, or a request with it was started? */
export const mayHaveLeft = (m: { status: string; tried?: true }): boolean => (m.status !== 'sending' && m.status !== 'failed') || !!m.tried;

/** The members a group message of mine is with, or may be with (the same, per member). */
export const mayHaveCopy = (mem: Record<string, { st: string; tried?: true }> | undefined): string[] =>
  Object.entries(mem ?? {})
    .filter(([, s]) => s.st === 'sent' || !!s.tried)
    .map(([p]) => p);

/** One outbox entry made ready: what goes to which inbox, and what to do after. */
export interface OutboxJob<O, E> {
  peer: string;
  out: O;
  /**
   * Asked right before the request: what goes now (the row may have changed
   * since `out` was made: an edited caption), or null: it must not go any
   * more (deleted meanwhile; the entry has left the outbox). Without this,
   * `out` goes as it is.
   */
  leaving?: () => Promise<O | null>;
  /** The request never carried it (no keys to seal to, or the server asked to wait): whatever `leaving` noted is taken back. It stays queued. */
  unsent?: () => Promise<void>;
  done: () => Promise<void>;
  failed: (err: E) => Promise<void>;
  /** Their inbox has no keys to seal to. Without this the entry simply stays queued until it has. */
  waiting?: () => Promise<void>;
}

export interface FlushDeps<O, E extends SendFailure> {
  /** The lane's entries as they are queued now, in the order to go through them. */
  keys: () => Promise<string[]>;
  /** null = nothing to send now (dropped, or waiting for something). May throw (an upload that failed). */
  prepare: (key: string) => Promise<OutboxJob<O, E> | null>;
  /** Several items to one inbox, in order: one result per item (null = sent). */
  sendMany: (peer: string, outs: O[]) => Promise<(E | null)[]>;
  /** Anything thrown, as a send error (something unknown: a failure for now, as with no network). */
  toError: (e: unknown) => E;
  /** `prepare` failed for good: the entry leaves the outbox and the person is told. */
  refused: (key: string, err: E) => Promise<void>;
  /** Most items in one request. */
  maxBatch: number;
  /** After each request that sent something (another lane may have waited for it). */
  sent?: () => void;
}

export interface PassResult {
  /** Entries the pass began with. */
  had: number;
  /** A send failed for now (no network, a busy inbox): not one that only waits for keys. */
  failed: boolean;
  /** No network (or the like): the flush ends here, the retry timer takes over. */
  stopped: boolean;
}

/**
 * Goes through one lane's entries once, oldest first. Neighbouring items for
 * the same inbox go in one request. An inbox that said "later" (429, 5xx), has
 * no keys or is held is skipped for the rest of the pass, the others still
 * get theirs; only "no network" (status 0) stops the pass.
 */
export async function flushPass<O, E extends SendFailure>(d: FlushDeps<O, E>): Promise<PassResult> {
  let failed = false;
  const busy = new Set<string>();
  // Group messages whose file couldn't be uploaded right now: their other members' copies wait too.
  const stuck = new Set<string>();
  let run: OutboxJob<O, E>[] = [];
  /** false = no network: stop, try again when back online. */
  const send = async (): Promise<boolean> => {
    const ready = run;
    run = [];
    if (!ready.length) return true;
    const peer = ready[0].peer;
    // Each entry once more, now: made ready a while ago (uploads of the ones behind it), it may be deleted or edited since.
    const items: OutboxJob<O, E>[] = [];
    const outs: O[] = [];
    for (const it of ready) {
      let out: O | null = it.out;
      if (it.leaving) {
        try {
          out = await it.leaving();
        } catch (e) {
          const err = d.toError(e);
          if (err.retryable) failed = true;
          else await it.failed(err);
          continue;
        }
      }
      if (out === null) continue;
      items.push(it);
      outs.push(out);
    }
    if (!items.length) return true;
    let res: (E | null)[];
    try {
      res = await d.sendMany(peer, outs);
    } catch (e) {
      const err = d.toError(e);
      res = items.map(() => err);
    }
    let went = false;
    try {
      for (let k = 0; k < items.length; k++) {
        const err = res[k];
        if (!err) {
          await items[k].done();
          went = true;
          continue;
        }
        if (waitsForKeys(err)) {
          // Nothing failed: they have no keys yet. It waits (or, a profile photo, leaves the outbox).
          // Or the server asked to leave their inbox alone until a time: it waits too, and nothing was sent.
          busy.add(peer);
          await items[k].unsent?.();
          if (!err.until) await items[k].waiting?.();
          continue;
        }
        if (err.retryable) {
          failed = true;
          if (err.status > 0) {
            busy.add(peer);
            continue;
          }
          return false;
        }
        await items[k].failed(err);
      }
    } finally {
      if (went) d.sent?.();
    }
    return true;
  };
  const keys = await d.keys();
  const result = (stopped: boolean): PassResult => ({ had: keys.length, failed, stopped });
  for (const key of keys) {
    const parsed = parseOutboxKey(key);
    const peer = parsed?.peer;
    if (peer && busy.has(peer)) continue;
    if (parsed?.type === 'gmessage' && stuck.has(`${parsed.gid} ${parsed.id}`)) continue;
    // A different inbox, or a full batch: send what we have first (keeps order per inbox).
    if (run.length && (peer !== run[0].peer || run.length >= d.maxBatch)) {
      if (!(await send())) return result(true);
    }
    if (peer && busy.has(peer)) continue;
    let p: OutboxJob<O, E> | null;
    try {
      p = await d.prepare(key);
    } catch (e) {
      // e.g. a media upload that failed: same rules as a failed send
      const err = d.toError(e);
      if (!err.retryable) {
        await d.refused(key, err);
        continue;
      }
      // (Held back because the server asked to wait: not a failure, the retries of the rest stay short.)
      if (!err.until) failed = true;
      if (err.status > 0 && peer) {
        // A group message's upload goes to my own inbox: it is that, not the member's inbox, that said "later".
        if (parsed?.type === 'gmessage') stuck.add(`${parsed.gid} ${parsed.id}`);
        else busy.add(peer);
        continue;
      }
      return result(true);
    }
    if (p) run.push(p);
  }
  return result(!(await send()));
}

/** One lane's flush: is one running, and was it asked to go round again meanwhile? */
export interface LaneState {
  flushing: boolean;
  again: boolean;
}

/**
 * Flushes one lane, one flush at a time: asked again while it runs, it goes
 * round once more when done (what was queued meanwhile leaves then) and this
 * call returns at once. `end`: what the flush began with and whether a send
 * failed for now, also when it broke off.
 */
export async function flushLane<O, E extends SendFailure>(
  st: LaneState, d: FlushDeps<O, E>, end?: (r: { had: number; failed: boolean }) => void,
): Promise<void> {
  if (st.flushing) {
    st.again = true;
    return;
  }
  st.flushing = true;
  let had = -1;
  let failed = false;
  try {
    do {
      st.again = false;
      const r = await flushPass(d);
      if (had < 0) had = r.had;
      failed ||= r.failed;
      if (r.stopped) break;
    } while (st.again);
  } finally {
    st.flushing = false;
    end?.({ had, failed });
  }
}
