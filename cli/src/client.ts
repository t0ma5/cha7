// The bot as a cha7 client: the same protocol as the web app, from Node.
//
//  - WebSocket to its own inbox (signed URL, the app's Origin), hello, the
//    rotating keys kept valid (web/src/lib/keys.ts KeyRing: prune, publish
//    ahead, catch up after being offline), the contact list, receiving and
//    acking;
//  - sending: sealed to the recipient's rotating key (learned from their
//    envelopes, else GET /inbox/<pub>/key), signed, POST /inbox/<pub>/send
//    with the membership certificate; 410 -> the key is looked up again;
//  - files: encrypted in chunks (web/src/lib/blobcrypt.ts) and uploaded like
//    the app does (1:1: to the recipient's inbox; group: once, to my own,
//    with the readers);
//  - waiting: where the server says how long to leave an inbox alone
//    (shared/src/wait.ts), nothing is sent there until then. Waits of more
//    than 2 minutes are kept in the state file, so the next `cha7 send`
//    doesn't ask again either.
//
// The account seed is only ever in memory and in the encrypted state file.

import WebSocket from 'ws';
import {
  DEVICE_RE,
  FILE_MIME,
  Holds,
  H_FROM,
  H_READERS,
  H_SIG,
  H_TS,
  MAX_BLOB_READERS,
  MAX_CAPTION_BYTES,
  MAX_CONTACTS,
  MAX_MEDIA_BYTES,
  MAX_RECEIPT_IDS,
  MAX_TEXT_BYTES,
  MEMBER_HEADER,
  MSG_ID_RE,
  PROTOCOL_VERSION,
  PUBKEY_RE,
  verifyInstance,
  PUSH_HEADER,
  RETENTION_MS,
  RETRY_HEADER,
  authSigningBytes,
  challengeSigningBytes,
  CHALLENGE_RE,
  CERT_MARGIN_MS,
  certExp,
  certGetSigningBytes,
  certUsable,
  certWorthStoring,
  blobPutSigningBytes,
  blobSharePutSigningBytes,
  cleanFileName,
  cliDeviceName,
  closeWait,
  envelopeSigningBytes,
  fromB64url,
  isTtl,
  mustTellDeviceName,
  parseEnvelope,
  randomBytes,
  rkeyGetSigningBytes,
  retryAfter,
  rkeyWithoutPq,
  scopeOf,
  toB64url,
  utf8,
  type ClientFrame,
  type Envelope,
  type MediaPayload,
  type Payload,
} from '@cha7/shared';
import { openDetailed, seal } from '../../web/src/lib/e2e.ts';
import { KeyRing, type EpochKeys, type KeyStore } from '../../web/src/lib/keys.ts';
import { pubFromSeed, signWith, verify } from '../../web/src/lib/identity.ts';
import { encryptChunks, newBlobRef } from '../../web/src/lib/blobcrypt.ts';
import { otherMembers } from '../../web/src/lib/groups.ts';
import { cleanLinks } from '../../web/src/lib/text.ts';
import { CliError, debug, warn } from './errors.ts';
import { applyIncoming, noEffects, tidy, type Effects, type Item } from './intake.ts';
import { sniffImage } from './image.ts';
import type { OutboxItem, Store } from './state.ts';

type RKey = EpochKeys;
/** Not a server answer: their published keys have no ML-KEM key (an app from before hybrid sealing). */
const NEEDS_UPDATE = 426;
/** Not a server answer either: nothing was sent, the server asked earlier to leave that inbox alone for a while. */
const HELD = 1013;
type AckKey = { from: string; id: string; k?: number };

const CONNECT_TIMEOUT_MS = 15_000;
const HTTP_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
/** After connecting: the inbox is taken as empty once nothing has come for this long. */
const QUIET_MS = 700;
const DRAIN_MAX_MS = 20_000;
const OUTBOX_MAX_TRIES = 20;
const OUTBOX_KEEP_MS = 7 * 86_400_000;

/** Who a message goes to: one person, or a group (its id and the members it is sealed for). */
export type Target = { kind: 'person'; pub: string; label: string } | { kind: 'group'; id: string; label: string; members: string[] };

/** Server answer -> a short reason. */
export function sendFailure(status: number): string {
  if (status === 0) return 'No connection.';
  if (status === 400) return "The server refused the message (is this computer's clock right?).";
  if (status === 403) return 'Membership not accepted (was the bot removed?).';
  if (status === 404) return 'They have no key published yet (they must open cha7 once).';
  if (status === 410) return 'Their key changed; try again.';
  if (status === NEEDS_UPDATE) return 'They need to update cha7.';
  if (status === HELD) return 'The server asked to wait. Nothing was sent; try again later.';
  if (status === 413) return 'Too big for the server.';
  if (status === 429) return 'Sending too fast, or their file space is full. Try again later.';
  if (status === 507) return 'Their inbox is full.';
  if (status === 503) return 'The server is busy or reached its daily limit. Try again later.';
  return `Send failed (${status}).`;
}

const retryable = (status: number): boolean => status === 0 || status === HELD || status === 429 || status === 410 || status === 404 || status === NEEDS_UPDATE || status >= 500;

// ---------- Told to wait ----------

/** Where the waits are kept in the state file (`kv`): target -> until. */
const HOLDS_KEY = 'holds';

/** The waits the server asked for, as an earlier run left them. */
export function loadHolds(store: Store): Holds {
  const holds = new Holds();
  holds.restore(store.data.kv[HOLDS_KEY], Date.now());
  return holds;
}

/** Keeps the waits of more than 2 minutes for the next run (written only when they changed). */
export function saveHolds(store: Store, holds: Holds): void {
  const now = holds.dump(Date.now());
  if (JSON.stringify(now) === JSON.stringify(store.data.kv[HOLDS_KEY] ?? {})) return;
  try {
    store.update((d) => void (Object.keys(now).length ? (d.kv[HOLDS_KEY] = now) : delete d.kv[HOLDS_KEY]));
  } catch {
    // the state file can't be written now: the wait still holds for this run
  }
}

/** What the person (or the log) is told about a request that was not sent. */
export function heldLine(until: number): string {
  const d = new Date(until);
  const p = (n: number) => String(n).padStart(2, '0');
  const mins = Math.max(1, Math.round((until - Date.now()) / 60_000));
  return `The server asked to wait until ${p(d.getHours())}:${p(d.getMinutes())} (about ${mins} min). Nothing was sent.`;
}

/** Thrown for a request that was not sent because the server asked to wait. */
export class HeldError extends CliError {
  until: number;
  constructor(until: number) {
    super(heldLine(until), 1);
    this.until = until;
  }
}

/**
 * The public key of the server at `server` (its origin), proved: the answer of
 * GET /api/instance counts only if the key it names signed it, over that
 * address and a fresh random value (shared/src/cert.ts `verifyInstance`). The
 * join and the request for a certificate are signed for this key, so no other
 * server takes them.
 */
export async function serverKeyOf(server: string): Promise<string> {
  const n = toB64url(randomBytes(16));
  let answer: unknown;
  try {
    const res = await fetch(`${server}/api/instance?n=${n}`, { headers: { Origin: server }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) {
      await res.arrayBuffer().catch(() => {});
      throw new CliError(`The server did not say who it is (${res.status}).`, 1);
    }
    answer = await res.json();
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError(`No connection to ${server}.`, 1);
  }
  const key = (answer as { key?: unknown } | null)?.key;
  if (typeof key !== 'string' || !PUBKEY_RE.test(key) || !(await verifyInstance(server, n, answer))) throw new CliError('The server could not prove who it is.', 1);
  return key;
}

export class Bot {
  readonly store: Store;
  readonly pub: string;
  private seed: Uint8Array;
  private keys: KeyRing;
  /** Until when the server asked to leave an inbox alone (also from earlier runs). */
  private holds: Holds;
  private ws: WebSocket | null = null;
  /** Frames are handled one at a time, in order. */
  private chain: Promise<void> = Promise.resolve();
  private busy = 0;
  private lastFrameAt = 0;
  private alone = true;
  /** The account's other devices, by the inbox's last hello. */
  private others: string[] = [];
  /** `msgs` frames that came before the rotating keys were confirmed. */
  private early: string[] = [];
  private readyDone: ((e: Error | null) => void) | null = null;
  private pongAt = 0;
  /** When this run began: a queued payload from before may have been sent by an earlier run. */
  private readonly startedAt = Date.now();
  /** A new message from the owner was stored. */
  onInbox: (() => void) | null = null;
  /** The connection ended (after it had been ready). 4001: the account was removed. */
  onClose: ((code: number) => void) | null = null;

  private constructor(store: Store, keys: KeyRing, seed: Uint8Array) {
    this.store = store;
    this.keys = keys;
    this.seed = seed;
    this.pub = pubFromSeed(seed);
    this.holds = loadHolds(store);
  }

  static async load(store: Store): Promise<Bot> {
    const seed = fromB64url(store.data.seed);
    if (!seed || seed.length !== 32) throw new CliError('The state file is damaged.', 1);
    const kv: KeyStore = {
      get: async <T>(k: string) => store.data.kv[k] as T | undefined,
      set: async (k, v) => store.update((d) => void (d.kv[k] = v)),
      del: async (k) => store.update((d) => void delete d.kv[k]),
    };
    const keys = new KeyRing({ seed, pub: pubFromSeed(seed) }, kv);
    await keys.load();
    return new Bot(store, keys, seed);
  }

  private get d() {
    return this.store.data;
  }

  private sign(data: Uint8Array): string {
    return signWith(this.seed, data);
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  // ---------- HTTP ----------

  /** Not sent (HeldError) while the server asked to leave that inbox alone. Its answer starts a wait, or ends one. */
  private async http(path: string, init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> }, timeout = HTTP_TIMEOUT_MS): Promise<Response> {
    const scope = scopeOf(path);
    if (scope && !this.holds.pass(scope, Date.now())) throw new HeldError(this.holds.until(scope, Date.now()));
    let res: Response;
    try {
      res = await fetch(this.d.server + path, {
        method: init.method ?? 'GET',
        headers: { Origin: this.d.server, ...init.headers },
        body: init.body,
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
    } catch {
      throw new CliError(`No connection to ${this.d.server}.`, 1);
    }
    if (scope) {
      const until = this.holds.note(scope, res.headers, Date.now());
      if (until) debug(`told to wait ${Math.round((until - Date.now()) / 1000)} s (${res.status})`);
      saveHolds(this.store, this.holds);
    }
    return res;
  }

  // ---------- The membership certificate (shared/src/cert.ts) ----------

  /** The newest certificate known: the stored one, or a newer one from this run's hello. */
  private certNow = '';

  /** A certificate from the inbox. Kept if newer; written to the state file only when it adds 2 days. */
  private takeCert(cert: unknown): void {
    if (typeof cert !== 'string' || certExp(cert) <= certExp(this.certNow || this.d.cert)) return;
    this.certNow = cert;
    if (certWorthStoring(this.d.cert, cert)) this.store.update((d) => void (d.cert = cert));
  }

  /** Asks the server for its key (with proof) and keeps it in the state file. */
  private async learnServerKey(): Promise<string> {
    const sk = await serverKeyOf(this.d.server);
    if (sk !== this.d.sk) this.store.update((d) => void (d.sk = sk));
    return sk;
  }

  /**
   * The certificate to send with a request. Every connect brings a new one
   * (the inbox's hello); without a usable one (a state file not used for
   * over a week, or one from before 15.12.26) it is fetched from the bot's
   * own inbox first. `force`: the server just refused the one there is.
   */
  private async cert(force = false): Promise<string> {
    const cur = certExp(this.certNow) > certExp(this.d.cert) ? this.certNow : this.d.cert;
    if (!force && certUsable(cur, Date.now(), CERT_MARGIN_MS)) return cur;
    // Signed for the server's key. A state file from before that key was kept, or a server
    // that refuses the signature (its key may be another one now): the key is asked for, once.
    const ask = (sk: string) => {
      const ts = Date.now();
      return this.http(`/inbox/${this.pub}/cert`, { headers: { [H_TS]: String(ts), [H_SIG]: this.sign(certGetSigningBytes(sk, this.pub, ts)) } });
    };
    const had = this.d.sk ?? '';
    let sk = had || (await this.learnServerKey());
    let res = await ask(sk);
    if (res.status === 401 && had) {
      const now = await this.learnServerKey();
      if (now !== sk) {
        await res.arrayBuffer().catch(() => {});
        sk = now;
        res = await ask(sk);
      }
    }
    const body = res.ok ? ((await res.json().catch(() => null)) as { cert?: unknown } | null) : null;
    if (!res.ok) await res.arrayBuffer().catch(() => {});
    if (typeof body?.cert !== 'string' || !certUsable(body.cert, Date.now())) {
      if (res.status === 404) throw new CliError('The server does not know this bot any more (was it removed?).', 1);
      if (res.status === 401) throw new CliError("The server refused the bot's signature. Is this computer's clock right?", 1);
      throw new CliError(`Could not get a membership certificate from the server (${res.status}).`, 1);
    }
    this.takeCert(body.cert);
    return body.cert;
  }

  /**
   * A request that carries the certificate. If the server answers 401 (the
   * certificate ended by its clock, or a signature it does not take), a new
   * certificate is fetched and the request made once more. `make`: the
   * request for a given certificate.
   */
  private async withCert(path: string, make: (cert: string) => { method?: string; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> }, timeout = HTTP_TIMEOUT_MS): Promise<Response> {
    const res = await this.http(path, make(await this.cert()), timeout);
    if (res.status !== 401) return res;
    await res.arrayBuffer().catch(() => {});
    let fresh: string;
    try {
      fresh = await this.cert(true);
    } catch {
      return res; // no new one to be had: the first answer stands
    }
    return this.http(path, make(fresh), timeout);
  }

  /** My own inbox, as the waits are kept. */
  private get own(): string {
    return `/inbox/${this.pub}`;
  }

  /** How long the server asked to leave the bot's own inbox alone (ms; 0: it didn't). No connect before that. */
  get heldMs(): number {
    return this.holds.wait(this.own, Date.now());
  }

  /** The server said to wait, for the bot's own inbox (a refused or closed connection). */
  private holdOwn(seconds: number): number {
    const until = this.holds.hold(this.own, seconds, Date.now());
    debug(`told to wait ${Math.round(seconds)} s before the next connect`);
    saveHolds(this.store, this.holds);
    return until;
  }

  // ---------- The socket ----------

  /** Connects and waits until the inbox said hello and this device's rotating keys are in order. */
  connect(): Promise<void> {
    if (!this.d.cert) return Promise.reject(new CliError('Not set up. Run: cha7 join <invite link>', 2));
    // Told to wait (by this run or an earlier one): no connect, it would only be turned away again.
    if (this.heldMs > 0) return Promise.reject(new HeldError(this.holds.until(this.own, Date.now())));
    this.close();
    const ts = Date.now();
    const sig = this.sign(authSigningBytes(this.pub, this.d.server, ts, this.d.device));
    const url = `${this.d.server.replace(/^http/, 'ws')}/inbox/${this.pub}/ws?ts=${ts}&s=${sig}&d=${this.d.device}`;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (e: Error | null) => {
        if (settled) return;
        settled = true;
        this.readyDone = null;
        clearTimeout(timer);
        if (e) {
          this.close();
          reject(e);
        } else resolve();
      };
      const timer = setTimeout(() => done(new CliError(`No answer from ${this.d.server}.`, 1)), CONNECT_TIMEOUT_MS);
      let ws: WebSocket;
      try {
        ws = new WebSocket(url, { headers: { Origin: this.d.server }, handshakeTimeout: CONNECT_TIMEOUT_MS });
      } catch {
        return done(new CliError(`Bad server address: ${this.d.server}`, 2));
      }
      this.ws = ws;
      this.readyDone = done;
      this.early = [];
      this.chain = Promise.resolve();
      this.busy = 0;
      ws.on('unexpected-response', (_req, res) => {
        const s = res.statusCode ?? 0;
        res.resume();
        // The answer may say for how long (15 minutes for a signature the server does not take).
        const h = res.headers['retry-after'];
        const wait = retryAfter({ get: () => (typeof h === 'string' ? h : null) });
        if (wait !== null) this.holdOwn(wait);
        done(
          new CliError(
            s === 401
              ? "The server refused the bot (401). Most likely the admin removed it, which wipes its account on the server: start over with `cha7 bot --reset`, then a new invite. (Or this computer's clock is wrong.)"
              : s === 403
                ? `The server does not accept connections for ${this.d.server} (403). Is --server the app's own address?`
                : s === 429
                  ? 'Too many connects. Try again in a minute.'
                  : `The server answered ${s}.`,
            1,
          ),
        );
      });
      ws.on('error', () => done(new CliError(`No connection to ${this.d.server}.`, 1)));
      ws.on('close', (code, reason) => {
        // A socket this side closed itself (or replaced) says nothing.
        const current = this.ws === ws;
        if (current) this.ws = null;
        // 1013 `wait N`: the inbox is over its daily limit, or this was one connect too many this minute.
        const wait = current ? closeWait(code, reason.toString()) : null;
        const until = wait === null ? 0 : this.holdOwn(wait);
        if (until && !settled) return done(new HeldError(until));
        if (settled) {
          if (current) this.onClose?.(code);
          return;
        }
        if (code === 4001) return done(new CliError('The bot was removed from this cha7 server.', 1, true));
        if (code === 4003) return done(new CliError('The server says this device was forgotten by its account.', 1, true));
        done(new CliError(`The connection closed (${code}).`, 1));
      });
      let answered = false;
      ws.on('message', (data, isBinary) => {
        if (isBinary || this.ws !== ws) return;
        const s = data.toString();
        this.lastFrameAt = Date.now();
        if (s === 'pong') {
          this.pongAt = Date.now();
          return;
        }
        if (s.startsWith('{"t":"challenge"')) {
          // The inbox's first frame: signed and sent back, once. It says hello only after that,
          // and until then it closes the socket for any other frame (none is sent before the hello).
          if (!answered) answered = this.answer(ws, s);
          return;
        }
        this.busy++;
        this.chain = this.chain
          .then(() => this.onFrame(ws, s))
          .catch((e: unknown) => {
            // A frame that could not be stored is not acked: it comes again.
            if (e instanceof CliError) done(e);
            debug(`frame failed: ${e instanceof Error ? e.message : 'error'}`);
          })
          .finally(() => void this.busy--);
      });
    });
  }

  /** Answers the inbox's challenge on a new socket (challengeSigningBytes). false: not a challenge. */
  private answer(ws: WebSocket, raw: string): boolean {
    let c: unknown;
    try {
      c = (JSON.parse(raw) as { c?: unknown }).c;
    } catch {
      return false;
    }
    if (typeof c !== 'string' || !CHALLENGE_RE.test(c) || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ t: 'auth', s: this.sign(challengeSigningBytes(this.pub, this.d.server, this.d.device, c)) } satisfies ClientFrame));
    return true;
  }

  close(): void {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try {
      ws.close(1000);
    } catch {
      // already gone
    }
    // A socket that never finishes closing must not keep the process alive.
    setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // gone
      }
    }, 2000).unref();
  }

  private frame(f: ClientFrame): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(f));
  }

  /** Sends a ping; resolves true if the pong came in time (the inbox answers even while it sleeps). */
  async alive(waitMs = 10_000): Promise<boolean> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const sent = Date.now();
    try {
      ws.send('ping');
    } catch {
      return false;
    }
    while (Date.now() - sent < waitMs) {
      await sleep(100);
      if (this.pongAt >= sent) return true;
      if (this.ws !== ws) return false;
    }
    return false;
  }

  /** Waits until everything that waited on the server was received, stored and acked. */
  async drain(maxMs = DRAIN_MAX_MS): Promise<void> {
    const began = Date.now();
    while (Date.now() - began < maxMs) {
      if (!this.connected) return;
      if (this.busy === 0 && Date.now() - this.lastFrameAt >= QUIET_MS) return;
      await sleep(50);
    }
  }

  private async onFrame(ws: WebSocket, raw: string): Promise<void> {
    let f: { t?: unknown; envs?: unknown; ks?: unknown; got?: unknown; rk?: unknown; s?: unknown; devices?: unknown; keep?: unknown; maxFile?: unknown };
    try {
      f = JSON.parse(raw) as typeof f;
    } catch {
      return;
    }
    if (typeof f !== 'object' || f === null) return;
    if (f.t === 'hello') {
      const now = Date.now();
      // A membership certificate for the next 7 days comes with every hello.
      this.takeCert((f as { cert?: unknown }).cert);
      this.alone = !Array.isArray(f.devices) || f.devices.length <= 1;
      this.others = (Array.isArray(f.devices) ? f.devices : [])
        .map((x) => (x as { id?: unknown } | null)?.id)
        .filter((id): id is string => typeof id === 'string' && DEVICE_RE.test(id) && id !== this.d.device);
      const keep = typeof f.keep === 'number' && f.keep > 0 ? Math.min(RETENTION_MS, f.keep) : RETENTION_MS;
      const maxFile = typeof f.maxFile === 'number' && f.maxFile > 0 ? Math.min(MAX_MEDIA_BYTES, f.maxFile) : MAX_MEDIA_BYTES;
      if (this.d.keep !== keep || this.d.maxFile !== maxFile) this.store.update((d) => void ((d.keep = keep), (d.maxFile = maxFile)));
      // The inbox just accepted a connect signed with this clock, so the clock
      // is right: only now may old keys be deleted (as the app does).
      await this.keys.prune(now, keep);
      const next = await this.keys.sync(f.rk, this.alone, now);
      this.frame(this.contactsFrame());
      if (next.ask) throw new CliError("The bot's account has another device that holds its keys. The command line cannot ask for them.", 1);
      if (next.publish) return this.frame(next.publish); // the answer (`rkeys`) confirms a new chain
      return this.keysReady(ws);
    }
    if (f.t === 'rkeys') {
      const next = await this.keys.sync(f.rk, this.alone, Date.now(), true);
      if (next.ask) throw new CliError("The bot's account has another device that holds its keys. The command line cannot ask for them.", 1);
      if (!this.keys.ready) throw new CliError(`The server did not take the bot's keys (${typeof f.s === 'number' ? f.s : '?'}). Try again.`, 1);
      return this.keysReady(ws);
    }
    if (f.t !== 'msgs' || !Array.isArray(f.envs)) return;
    if (!this.keys.ready) {
      this.early.push(raw); // nothing can be opened yet: taken once the keys are confirmed
      return;
    }
    await this.onMsgs(ws, f.envs, Array.isArray(f.ks) ? f.ks : [], Array.isArray(f.got) ? f.got : []);
  }

  private async keysReady(ws: WebSocket): Promise<void> {
    if (!this.keys.ready) throw new CliError("The bot's keys are not set up. Try again.", 1);
    const early = this.early;
    this.early = [];
    for (const raw of early) await this.onFrame(ws, raw);
    this.tellName();
    this.readyDone?.(null);
  }

  /**
   * Tells the account's other devices what this one is: "cha7 CLI on Linux"
   * (the system only: never the host name, the user or a path). One sync item
   * to the bot's own inbox, queued once, and again only when a device is
   * listed that wasn't told. Nothing when the bot is the account's only device.
   */
  private tellName(): void {
    const name = cliDeviceName(process.platform);
    const others = this.others;
    if (!mustTellDeviceName(this.d.toldName, name, others)) return;
    const at = Date.now();
    const payload: Payload = { t: 'sync', op: 'devname', peer: this.pub, dev: this.d.device, name, auto: true, at };
    this.store.update((d) => {
      d.outbox.push({ id: toB64url(randomBytes(16)), ts: at, to: this.pub, payload, push: false, tries: 0 });
      d.toldName = { name, ids: others };
    });
  }

  private contactsFrame(): ClientFrame {
    const owner = this.d.owner?.pub;
    const group = new Set<string>();
    for (const row of Object.values(this.d.groups)) {
      if (!row.group || row.group.out) continue;
      for (const p of row.group.members) if (p !== this.pub && p !== owner) group.add(p);
    }
    return { t: 'contacts', accepted: owner ? [owner] : [], blocked: [], ...(group.size ? { group: [...group].slice(0, MAX_CONTACTS - 1) } : {}) };
  }

  /** One frame of received envelopes: verify, decrypt, store (one write), ack, then what follows from them. */
  private async onMsgs(ws: WebSocket, envs: unknown[], ks: unknown[], got: unknown[] = []): Promise<void> {
    const now = Date.now();
    const acks: AckKey[] = [];
    const items: Item[] = [];
    /** Ids another device of the account has already (it told the sender "delivered"): no second receipt from here. */
    const had = new Set<string>();
    for (let n = 0; n < envs.length; n++) {
      const k = typeof ks[n] === 'number' && (ks[n] as number) > 0 ? (ks[n] as number) : undefined;
      const env = parseEnvelope(envs[n]);
      if (!env) {
        // Not an envelope of this protocol version: nothing can read it, so it goes.
        const o = envs[n] as { from?: unknown; id?: unknown } | null;
        if (o && typeof o.from === 'string' && typeof o.id === 'string' && PUBKEY_RE.test(o.from) && MSG_ID_RE.test(o.id)) {
          acks.push(k ? { from: o.from, id: o.id, k } : { from: o.from, id: o.id });
        }
        continue;
      }
      acks.push(k ? { from: env.from, id: env.id, k } : { from: env.from, id: env.id });
      if (env.to !== this.pub || !verify(env.from, env.sig, envelopeSigningBytes(env))) continue;
      // Signed by them: the rotating keys it announces are theirs. Replies need no lookup.
      this.keys.learn(env.from, env.re, env.rk, env.rm, env.ts, now);
      const { payload, unknown } = openDetailed(this.seed, this.pub, env, (e) => this.keys.secretFor(e));
      if (payload || unknown) items.push({ id: env.id, from: env.from, ts: env.ts, at: k ? Math.floor(k / 1000) : now, payload });
      if (got.includes(n)) had.add(env.id);
    }
    const fx = noEffects();
    if (items.length) {
      // Stored before the ack: a crash in between loses nothing.
      this.store.update((d) => {
        for (const m of items) applyIncoming(d, this.pub, m, now, fx);
        tidy(d, now);
      });
    }
    if (acks.length && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'ack', keys: acks } satisfies ClientFrame));
    if (had.size) fx.delivered = fx.delivered.filter((id) => !had.has(id));
    await this.after(fx);
  }

  private async after(fx: Effects): Promise<void> {
    for (const n of fx.notes) warn(n);
    for (const f of fx.blobdone) this.frame({ t: 'blobdone', ...f });
    if (fx.members) this.frame(this.contactsFrame());
    if (fx.delivered.length) await this.receipt('delivered', fx.delivered);
    if (fx.outbox) await this.flushOutbox().catch(() => {});
    if (fx.inbox) this.onInbox?.();
  }

  /** Ticks for the owner. Best effort: a receipt that fails is not sent again. */
  async receipt(kind: 'delivered' | 'read', ids: string[]): Promise<void> {
    const owner = this.d.owner?.pub;
    if (!owner) return;
    for (let i = 0; i < ids.length; i += MAX_RECEIPT_IDS) {
      const payload: Payload = { t: 'receipt', kind, ids: ids.slice(i, i + MAX_RECEIPT_IDS) };
      await this.sendOne(owner, toB64url(randomBytes(16)), Date.now(), payload, false).catch(() => 0);
    }
  }

  // ---------- Sending ----------

  /** Their current rotating key, from their own inbox. Throws CliError; `status` 404: none published. */
  private async lookup(to: string): Promise<RKey> {
    const ts = Date.now();
    const res = await this.withCert(`/inbox/${to}/key`, (cert) => ({
      headers: { [H_FROM]: this.pub, [H_TS]: String(ts), [H_SIG]: this.sign(rkeyGetSigningBytes(to, this.pub, ts)), [MEMBER_HEADER]: cert },
    }));
    const now = Date.now();
    if (res.status === 200) {
      const record: unknown = await res.json().catch(() => null);
      // The record must carry their signature and still be usable: the server can only hand it on or hold it back.
      if (this.keys.learnRecord(to, record, now)) {
        const k = await this.keys.peer(to, now);
        if (k) return k;
      }
      // Keys without an ML-KEM key: nothing is sealed to X25519 alone.
      throw new SendFailed(rkeyWithoutPq(record) ? NEEDS_UPDATE : 404);
    }
    await res.arrayBuffer().catch(() => {});
    throw new SendFailed(res.status);
  }

  /**
   * Seals, signs and posts one envelope. Returns the server's status (202: taken). Never throws for a refusal.
   * `retry`: this id may have reached their inbox before (RETRY_HEADER: the inbox then looks for the copy it may hold).
   */
  private async sendOne(to: string, id: string, ts: number, payload: Payload, push: boolean, retry = false): Promise<number> {
    // To the bot's own inbox only what is for its account's other devices (a sync item).
    if (!PUBKEY_RE.test(to) || (to === this.pub && payload.t !== 'sync')) return 400;
    for (let attempt = 0; ; attempt++) {
      const now = Date.now();
      const mine = this.keys.ready ? this.keys.mine(now) : null;
      if (!mine) throw new CliError("The bot's keys are not set up. Try again.", 1);
      let their: RKey;
      try {
        // To the bot's own inbox: sealed to its own key of today (as the app does), no lookup.
        their = to === this.pub ? mine : ((await this.keys.peer(to, now)) ?? (await this.lookup(to)));
      } catch (e) {
        if (e instanceof SendFailed) return e.status;
        if (e instanceof HeldError) return HELD;
        throw e;
      }
      // My ML-KEM key of this epoch rides along until their inbox took one envelope with it.
      const tell = this.keys.untold(to, mine.e);
      const head = { v: PROTOCOL_VERSION, id, from: this.pub, to, ts, k: their.e, re: mine.e, rk: mine.x, ...(tell ? { rm: mine.m } : {}) };
      const unsigned = seal(this.seed, head, their, payload);
      const env: Envelope = { ...unsigned, sig: this.sign(envelopeSigningBytes(unsigned)) };
      const res = await this.withCert(`/inbox/${to}/send`, (cert) => ({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MEMBER_HEADER]: cert,
          [PUSH_HEADER]: push ? '1' : '0',
          ...(retry ? { [RETRY_HEADER]: '1' } : {}),
        },
        body: JSON.stringify(env),
      }));
      await res.arrayBuffer().catch(() => {});
      // 410: their inbox says that key is too old to seal to. Ask for the current one, once.
      if (res.status === 410 && attempt === 0) {
        this.keys.forgetPeer(to);
        continue;
      }
      if (tell && res.status === 202) this.keys.told(to, mine.e);
      return res.status;
    }
  }

  /** The chat's disappearing-messages timer, as a new message carries it. */
  private ttlOf(chat: string): { ttl?: number } {
    const t = this.d.timers[chat]?.ttl;
    return t && isTtl(t) ? { ttl: t } : {};
  }

  /** Who `--to` means: `me` (the owner), a name, a key, a group's name or id. */
  resolve(to: string): Target {
    const d = this.d;
    const groups = Object.values(d.groups).filter((g) => g.group && !g.group.out);
    const asGroup = (row: (typeof groups)[number]): Target => ({ kind: 'group', id: row.pub, label: row.name, members: otherMembers(row.group!, this.pub) });
    if (to === 'me' || to === 'owner') {
      if (!d.owner) throw new CliError('The bot has no owner yet.', 2);
      return { kind: 'person', pub: d.owner.pub, label: d.owner.name || 'owner' };
    }
    if (PUBKEY_RE.test(to)) {
      if (to === this.pub) throw new CliError('That is the bot itself.', 2);
      return { kind: 'person', pub: to, label: d.contacts[to] ?? to.slice(0, 8) };
    }
    const byId = groups.find((g) => g.pub === to);
    if (byId) return asGroup(byId);
    const want = to.trim().toLowerCase();
    const hits: Target[] = [];
    if (d.owner && d.owner.name.toLowerCase() === want) hits.push({ kind: 'person', pub: d.owner.pub, label: d.owner.name });
    for (const g of groups) if (g.name.toLowerCase() === want) hits.push(asGroup(g));
    for (const [pub, name] of Object.entries(d.contacts)) {
      if (name.toLowerCase() === want && pub !== d.owner?.pub && pub !== this.pub) hits.push({ kind: 'person', pub, label: name });
    }
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new CliError(`"${to}" is more than one chat. Use the key or the group id (cha7 contacts, cha7 groups).`, 2);
    throw new CliError(`Nobody called "${to}". See: cha7 contacts, cha7 groups.`, 2);
  }

  /** One payload to a person or to every member of a group (the same id for all, like the app). Returns how many copies went. */
  private async deliver(t: Target, payload: Payload, id = toB64url(randomBytes(16)), ts = Date.now()): Promise<{ sent: number; of: number }> {
    const to = t.kind === 'person' ? [t.pub] : t.members;
    if (to.length === 0) throw new CliError('Nobody else is in that group (yet).', 1);
    let sent = 0;
    let last = 0;
    for (const pub of to) {
      const s = await this.sendOne(pub, id, ts, payload, true);
      if (s === 202) sent++;
      else {
        last = s;
        if (to.length > 1) warn(`not sent to ${this.d.contacts[pub] ?? pub.slice(0, 8)}: ${sendFailure(s)}`);
      }
    }
    if (sent === 0) throw new CliError(sendFailure(last), 1);
    return { sent, of: to.length };
  }

  async sendText(t: Target, raw: string): Promise<{ sent: number; of: number }> {
    const text = cleanLinks(raw.replace(/\r\n/g, '\n').trim());
    const n = utf8(text).length;
    if (n === 0) throw new CliError('Message is empty.', 2);
    if (n > MAX_TEXT_BYTES) throw new CliError('Message is over 10 KB.', 2);
    const chat = t.kind === 'group' ? t.id : t.pub;
    return this.deliver(t, { t: 'text', text, name: this.d.name, ...(t.kind === 'group' ? { g: t.id } : {}), ...this.ttlOf(chat) });
  }

  /**
   * A file, with an optional caption. Sent as a `file` (saved, never shown)
   * unless it is a PNG, JPEG, GIF or WebP picture by its first bytes, which
   * the app shows. The bytes go as they are (nothing is stripped or re-encoded).
   */
  async sendFile(t: Target, name: string, bytes: Uint8Array, rawCaption: string, asFile: boolean): Promise<{ sent: number; of: number; kind: 'image' | 'file' }> {
    const max = Math.min(MAX_MEDIA_BYTES, this.d.maxFile ?? MAX_MEDIA_BYTES);
    if (bytes.length === 0) throw new CliError('The file is empty.', 2);
    if (bytes.length > max) throw new CliError(`The file is over ${Math.round(max / 1048576)} MB.`, 2);
    const caption = cleanLinks(rawCaption.replace(/\r\n/g, '\n').trim());
    if (utf8(caption).length > MAX_CAPTION_BYTES) throw new CliError('Caption is over 2 KB.', 2);
    const to = t.kind === 'person' ? [t.pub] : t.members;
    if (to.length === 0) throw new CliError('Nobody else is in that group (yet).', 1);
    if (to.length > MAX_BLOB_READERS) throw new CliError('Too many people for one file.', 1);
    const ref = newBlobRef(bytes.length);
    const chunks = encryptChunks(ref, bytes);
    // A group's file is uploaded once, to my own inbox, and every member reads it there.
    const shared = t.kind === 'group';
    await this.upload(shared ? this.pub : to[0], ref.id, chunks, shared ? to : undefined);
    if (shared) this.frame({ t: 'blobdone', id: ref.id, by: this.pub }); // this device needs no copy from the server
    const img = asFile ? null : sniffImage(bytes);
    const chat = t.kind === 'group' ? t.id : t.pub;
    const common = {
      t: 'media' as const, name: this.d.name, blob: { ...ref, ...(shared ? { at: this.pub } : {}) },
      ...(caption ? { caption } : {}), ...(t.kind === 'group' ? { g: t.id } : {}), ...this.ttlOf(chat),
    };
    const payload: MediaPayload = img
      ? { ...common, kind: 'image', mime: img.mime, w: img.w, h: img.h }
      : { ...common, kind: 'file', mime: FILE_MIME, fname: cleanFileName(name) };
    const r = await this.deliver(t, payload);
    return { ...r, kind: img ? 'image' : 'file' };
  }

  private async upload(to: string, id: string, chunks: Uint8Array[], readers?: string[]): Promise<void> {
    for (let i = 0; i < chunks.length; i++) {
      const body = chunks[i] as Uint8Array<ArrayBuffer>;
      const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
      const ts = Date.now();
      const signed = readers ? blobSharePutSigningBytes(to, id, i, chunks.length, ts, hash, readers) : blobPutSigningBytes(to, id, i, chunks.length, ts, hash);
      const res = await this.withCert(
        `/inbox/${to}/blob/${id}/${i}?n=${chunks.length}`,
        (cert) => ({
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream', [H_FROM]: this.pub, [H_TS]: String(ts), [H_SIG]: this.sign(signed), [MEMBER_HEADER]: cert,
            ...(readers ? { [H_READERS]: readers.join(',') } : {}),
          },
          body,
        }),
        UPLOAD_TIMEOUT_MS,
      );
      await res.arrayBuffer().catch(() => {});
      if (res.status !== 202) throw new CliError(res.status === 429 ? 'Their file space on the server is full for now.' : `Upload failed (${res.status}).`, 1);
    }
  }

  // ---------- Things that must arrive (hello, a group "yes", a job's result) ----------

  /** Queues a payload in the state file; `flushOutbox` sends it, now or on a later run. */
  queue(to: string, payload: Payload, push: boolean): string {
    const item: OutboxItem = { id: toB64url(randomBytes(16)), ts: Date.now(), to, payload, push, tries: 0 };
    this.store.update((d) => void d.outbox.push(item));
    return item.id;
  }

  /** Takes a queued payload back, if it is still waiting (a message that would be wrong when late). */
  unqueue(id: string): void {
    if (!this.d.outbox.some((x) => x.id === id)) return;
    this.store.update((d) => {
      const i = d.outbox.findIndex((x) => x.id === id);
      if (i >= 0) d.outbox.splice(i, 1);
    });
  }

  /** A text for the owner that is kept until the server took it (results of `cha7 listen`). */
  queueText(raw: string): string | undefined {
    const owner = this.d.owner?.pub;
    if (!owner) return undefined;
    let text = raw.trim();
    while (utf8(text).length > MAX_TEXT_BYTES) text = text.slice(0, Math.floor(text.length * 0.9));
    return text ? this.queue(owner, { t: 'text', text, name: this.d.name, ...this.ttlOf(owner) }, true) : undefined;
  }

  private flushing: Promise<void> | null = null;

  /** Sends what is queued, oldest first. What the server can't take yet stays for the next run. */
  flushOutbox(): Promise<void> {
    this.flushing ??= this.flushNow().finally(() => (this.flushing = null));
    return this.flushing;
  }

  private async flushNow(): Promise<void> {
    for (;;) {
      this.store.reload();
      const now = Date.now();
      const item = this.d.outbox.find((x) => !this.tried.has(x.id));
      if (!item) return;
      this.tried.add(item.id);
      // Their inbox is to be left alone for now: not sent, and not counted as a try.
      if (this.holds.wait(`/inbox/${item.to}`, now) > 0) {
        debug(`queued ${item.payload.t} waits (the server asked to wait)`);
        continue;
      }
      let status = 0;
      try {
        // Tried before, in this run or (queued before it began) maybe in an earlier one that never got to note it.
        status = await this.sendOne(item.to, item.id, item.ts, item.payload, item.push, item.tries > 0 || item.ts < this.startedAt);
      } catch (e) {
        status = e instanceof HeldError ? HELD : 0;
      }
      const drop = status === 202 || !retryable(status) || item.tries + 1 >= OUTBOX_MAX_TRIES || now - item.ts > OUTBOX_KEEP_MS;
      if (status !== 202) debug(`queued ${item.payload.t} not sent (${status})${drop ? ', given up' : ''}`);
      this.store.update((d) => {
        const i = d.outbox.findIndex((x) => x.id === item.id);
        if (i < 0) return;
        if (drop) d.outbox.splice(i, 1);
        else d.outbox[i] = { ...d.outbox[i], tries: d.outbox[i].tries + 1 };
      });
      if (status === 0) return; // no connection: the rest waits too
    }
  }

  /** Items already tried in this flush round (a later round tries them again). */
  private tried = new Set<string>();
  /** Starts a new round: everything queued is tried again. */
  retryOutbox(): Promise<void> {
    this.tried.clear();
    return this.flushOutbox();
  }

  get outboxSize(): number {
    return this.d.outbox.length;
  }
}

class SendFailed extends Error {
  status: number;
  constructor(status: number) {
    super(`status ${status}`);
    this.status = status;
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
