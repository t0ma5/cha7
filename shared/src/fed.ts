// Federation, steps 1 and 2: a 1:1 chat between members of two cha7 servers
// whose admins trust each other (text, files, calls and P2P chats). Pure
// rules and types; the Worker's part is worker/src/fed.ts.
//
// - The app talks only to its own server. For a contact who lives on another
//   server (their "home"), the app adds the header Cha7-Home to the three
//   requests a chat needs (the key lookup, the send, the upload of a file
//   chunk); its server passes them on.
// - Server to server: the same three requests, with the sending server's
//   key, the time and its signature. The receiving server takes them only
//   from a server on its admin's list (the key pinned when it was added),
//   tells its member which server a message came through (`h` on the
//   envelope), and signs its answer, so the sending server knows who answered.
// - A file lies once, in the recipient's inbox on the recipient's server.
// - A call or P2P chat: only its signaling crosses (it rides in envelopes);
//   each side asks its own server for relay (TURN) credentials.
// - Not across servers: groups and group calls.

import { canonical, PROTOCOL_VERSION, PUBKEY_RE } from './protocol.ts';
import { parseFragment } from './membership.ts';

// ---------- addresses ----------

/**
 * A server's address as it is stored and shown: the host name, lower case,
 * with a port only if it has one ("chat.example.org", "127.0.0.1:8802").
 * No scheme, no path.
 */
export const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;

/** An address someone typed or a link carried ("https://Chat.Example.org/", "chat.example.org") as a host, or '' if it is none. */
export function cleanHost(input: unknown): string {
  if (typeof input !== 'string') return '';
  let s = input.trim().toLowerCase();
  if (!s || s.length > 300) return '';
  s = s.replace(/^https?:\/\//, '');
  const cut = s.search(/[/?#]/);
  if (cut >= 0) s = s.slice(0, cut);
  // Default ports say nothing.
  s = s.replace(/:(443|80)$/, '');
  return HOST_RE.test(s) ? s : '';
}

/**
 * A contact link as someone pasted it: the whole link, only the part from
 * `#` on, or a bare key. `home`: the server the person lives on, if it is
 * another one than `ownHost` ('' for my own server). It is what the link
 * says (`&h=<host>`), else the address the link itself points at.
 * Null: no contact link.
 */
export function parseContactLink(input: string, ownHost: string): { pub: string; name: string; home: string } | null {
  const s = input.trim();
  if (PUBKEY_RE.test(s)) return { pub: s, name: '', home: '' };
  const at = s.indexOf('#');
  const a = parseFragment(at >= 0 ? s.slice(at) : s);
  if (a?.kind !== 'contact') return null;
  const linkHost = at > 0 ? cleanHost(s.slice(0, at)) : '';
  // A link that names one server and points at another: not one to guess about.
  if (a.h && linkHost && a.h !== linkHost) return null;
  const home = a.h || linkHost;
  return { pub: a.pub, name: a.name, home: home === ownHost ? '' : home };
}

/** A host on this very machine (local development and its tests). */
export const isLoopbackHost = (host: string): boolean => /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host);

/**
 * Where a server is reached: https always, except a loopback host when the
 * server runs in local development (`dev`). Null: not an address this server
 * may call.
 */
export function fedOrigin(host: string, dev = false): string | null {
  if (!HOST_RE.test(host)) return null;
  if (isLoopbackHost(host)) return dev ? `http://${host}` : null;
  // A bare IP address or a single label is no server of ours.
  if (!host.includes('.') || /^[\d.]+(:\d+)?$/.test(host)) return null;
  return `https://${host}`;
}

// ---------- the trusted list ----------

/** At most this many servers on an admin's list. */
export const MAX_FED_PEERS = 10;

/**
 * One server on the list.
 * - `key`: its public key (32 bytes, base64url), pinned when the admin added
 *   it. A request signed with another key is not from this server.
 * - `paused`: nothing goes out to it and nothing is taken from it.
 * - `state`: what the last check found. 'added': not asked yet. 'ok': it
 *   takes our requests (it has us on its list). 'refused': it does not.
 *   'key': it answers with another key than the pinned one. 'version': it
 *   speaks another protocol version (`v`). 'down': no answer.
 * - `at`: when `state` was last written (ms). It is written only when it changes.
 */
export interface FedPeer {
  host: string;
  key: string;
  added: number;
  paused: boolean;
  state: 'added' | 'ok' | 'refused' | 'key' | 'version' | 'down';
  /** The protocol version it said at the last check (0: not known). */
  v: number;
  at: number;
}

/** May requests go out to this server, and come in from it? */
export function fedUsable(p: FedPeer | undefined | null): p is FedPeer {
  return !!p && !p.paused && p.state !== 'key' && p.state !== 'version';
}

/** Why not, as the app is told (`FED_REASON_HEADER`). */
export type FedReason =
  /** Not on the admin's list (or removed). */
  | 'untrusted'
  | 'paused'
  /** The server answers with another key than the one the admin compared. */
  | 'key'
  /** The other server speaks an older protocol version. */
  | 'behind'
  /** This server speaks an older protocol version than the other. */
  | 'ahead'
  /** The other server does not take our requests (we are not on its list, or paused there). */
  | 'refused'
  /** No answer from the other server. */
  | 'down'
  /** Too many requests to or from that server right now. */
  | 'busy'
  /** Not possible between servers yet (groups, group calls, a file read from another server). */
  | 'unsupported';

export function fedBlocked(p: FedPeer | undefined | null): FedReason | null {
  if (!p) return 'untrusted';
  if (p.paused) return 'paused';
  if (p.state === 'key') return 'key';
  if (p.state === 'version') return p.v > PROTOCOL_VERSION ? 'ahead' : 'behind';
  return null;
}

/** Which side has to update, in the admin's and the member's words. */
export function versionGap(mine: number, theirs: number): string {
  if (!Number.isInteger(theirs) || theirs <= 0) return 'unknown version';
  if (theirs === mine) return 'same as yours';
  const n = Math.abs(theirs - mine);
  return theirs < mine ? `protocol ${theirs}, yours is ${mine}: they are ${n} behind` : `protocol ${theirs}, yours is ${mine}: you are ${n} behind`;
}

/** The sentence a member reads when a message can't go to another server. */
export function fedReasonText(reason: FedReason | string, host: string): string {
  switch (reason) {
    case 'untrusted':
      return `${host} isn't trusted by your admin. Ask them to add that server, then try again.`;
    case 'paused':
      return `Your admin paused the connection to ${host}. It goes out by itself when it is on again.`;
    case 'key':
      return `${host} answers with another key than the one your admin checked. Nothing is sent there until your admin looks at it.`;
    case 'behind':
      return `${host} runs an older version of cha7. Its admin has to update it; then this goes out by itself.`;
    case 'ahead':
      return `Your server runs an older version of cha7 than ${host}. Your admin has to update it; then this goes out by itself.`;
    case 'refused':
      return `${host} doesn't accept messages from your server. Its admin has to add your server too.`;
    case 'down':
      return `${host} doesn't answer right now. It goes out by itself when it does.`;
    case 'busy':
      return `Too much is going to ${host} right now. It goes out by itself in a moment.`;
    case 'unsupported':
      return `That can't go to someone on another server (${host}) yet: no groups or group calls.`;
    default:
      return `Could not reach ${host}.`;
  }
}

/** Will it work later by itself (the message stays in the outbox), or not until someone acts? */
export const fedRetryable = (reason: FedReason | string): boolean => ['paused', 'behind', 'ahead', 'down', 'busy'].includes(reason);

// ---------- limits per friend server (on top of the per-sender ones) ----------

/** Requests one friend server may make a minute, all its members together (counted in the Worker's memory, per Worker instance). */
export const FED_REQUESTS_PER_MINUTE = 120;
/** Sends one friend server may make to one inbox a minute. */
export const FED_SENDS_PER_MINUTE_PER_INBOX = 30;
/** Requests one friend server may make to one inbox a UTC day (counted in the inbox's memory: a flood keeps it awake). */
export const FED_REQUESTS_PER_DAY_PER_INBOX = 500;
/** Requests this server passes on to friend servers for one of its own members a minute. */
export const FED_OUT_PER_MINUTE_PER_MEMBER = 60;
// File chunks (step 2) are counted apart from messages, so a photo does not use up the minute's messages.
/** File chunks one friend server may send a minute, all its members together (Worker memory, per Worker instance). 1 chunk = up to 1.5 MB. */
export const FED_CHUNKS_PER_MINUTE = 120;
/** File chunks one friend server may send to one inbox a minute (two files of the largest size). */
export const FED_CHUNKS_PER_MINUTE_PER_INBOX = 40;
/** File bytes one friend server may send to one inbox a UTC day (counted in the inbox's memory). */
export const FED_BLOB_BYTES_PER_DAY_PER_INBOX = 100 * 1024 * 1024;
/** File chunks this server passes on to friend servers for one of its own members a minute. */
export const FED_OUT_CHUNKS_PER_MINUTE_PER_MEMBER = 60;
/** How long passing on one file chunk (up to 1.5 MB) may take. */
export const FED_CHUNK_TIMEOUT_MS = 20_000;
/**
 * One more request for `key` in the current window (`windowMs`: a minute, or
 * a UTC day)? Counted in `counts`, which the caller keeps in memory. False:
 * over `limit`, not counted. The map is emptied when it holds more than `cap`
 * keys, so it can't grow without end.
 */
export function fedCount(counts: Map<string, { win: number; n: number }>, key: string, limit: number, now: number, windowMs = 60_000, cap = 2000, add = 1): boolean {
  const win = Math.floor(now / windowMs);
  let r = counts.get(key);
  if (!r || r.win !== win) {
    if (counts.size > cap) counts.clear();
    r = { win, n: 0 };
    counts.set(key, r);
  }
  // `add`: how much this request counts (1, or a file chunk's bytes). One that would go over is not counted.
  if (r.n + add > limit) return false;
  r.n += add;
  return true;
}

// ---------- what the Worker remembers, so a message between servers wakes no registry ----------

/**
 * How long the Worker keeps the admin's list (and "is this one of my
 * members?") in its memory before it asks the registry again. Five minutes:
 * on a small server messages come minutes apart, so one minute would still
 * ask the registry for nearly every message; and a pause or removal applies
 * at once where the admin made it (the Worker forgets its copy), within five
 * minutes everywhere else.
 */
export const FED_KEEP_MS = 5 * 60_000;
/**
 * A server that is not on the remembered list (just added? or junk): the
 * list is read again only if the copy is older than this. So a new server
 * works within a minute everywhere, and junk can make the Worker ask the
 * registry at most once a minute.
 */
export const FED_MISS_MS = 60_000;
/** Members remembered at most (yes or no each). */
export const FED_MEMBERS_KEPT = 2000;

/**
 * One value kept for `keepMs`, loaded by `load` when there is none or it is
 * too old. While one load runs, other calls get the copy there is (a little
 * old) and start no second load; with no copy at all each loads for itself
 * (a Worker must not wait on a call another request made). A load that
 * fails keeps nothing: the caller gets the error, the next call tries again.
 */
export class FedKept<T> {
  private value: T | undefined;
  private at = 0;
  private loading = false;
  /** Counts forgets: an answer asked for before the admin changed something is not kept. */
  private round = 0;
  private readonly load: () => Promise<T>;
  private readonly keepMs: number;
  private readonly missMs: number;
  constructor(load: () => Promise<T>, keepMs = FED_KEEP_MS, missMs = FED_MISS_MS) {
    this.load = load;
    this.keepMs = keepMs;
    this.missMs = missMs;
  }
  /** `missed`: the caller did not find what it looked for in the copy it got: a copy older than `missMs` is loaded again. */
  async get(now: number, missed = false): Promise<T> {
    const age = now - this.at;
    if (this.value !== undefined && age >= 0 && age < this.keepMs && !(missed && age >= this.missMs)) return this.value;
    if (this.loading && this.value !== undefined) return this.value;
    const round = this.round;
    this.loading = true;
    try {
      const v = await this.load();
      this.put(v, now, round);
      return v;
    } finally {
      this.loading = false;
    }
  }
  /** For `put`: taken before asking, so an answer that an admin's change overtook is not kept. */
  mark(): number {
    return this.round;
  }
  /** A fresh value (it also comes with other answers). */
  put(value: T, now: number, mark = this.round): void {
    if (mark !== this.round) return;
    this.value = value;
    this.at = now;
  }
  /** The admin changed something through this Worker: the next call loads. */
  forget(): void {
    this.value = undefined;
    this.at = 0;
    this.round++;
  }
}

/** "Is this key one of my members?", remembered for `keepMs` each (yes and no alike, so a removed member can't make the Worker ask every time). */
export class FedMembers {
  private readonly seen = new Map<string, { ok: boolean; at: number }>();
  private readonly keepMs: number;
  private readonly cap: number;
  constructor(keepMs = FED_KEEP_MS, cap = FED_MEMBERS_KEPT) {
    this.keepMs = keepMs;
    this.cap = cap;
  }
  /** true / false, or undefined: not known (any more). */
  get(pub: string, now: number): boolean | undefined {
    const r = this.seen.get(pub);
    if (!r) return undefined;
    if (now - r.at >= this.keepMs || now < r.at) {
      this.seen.delete(pub);
      return undefined;
    }
    return r.ok;
  }
  set(pub: string, ok: boolean, now: number): void {
    if (!this.seen.has(pub) && this.seen.size >= this.cap) this.seen.clear();
    this.seen.set(pub, { ok, at: now });
  }
  forget(pub?: string): void {
    if (pub === undefined) this.seen.clear();
    else this.seen.delete(pub);
  }
  get size(): number {
    return this.seen.size;
  }
}

/** How long a call to another server may take. */
export const FED_TIMEOUT_MS = 8000;

// ---------- is the server that answers still the one the admin compared? ----------

/**
 * A friend server whose answer was not signed with its pinned key (or that
 * gave no answer) is asked who it is before anything more is passed on to
 * it: at most once in this time. Until then nothing goes there.
 */
export const FED_PROBE_EVERY_MS = 60_000;

/**
 * Servers whose last answer could not be checked, per Worker instance, in
 * memory. `state`: 'clear' = pass requests on; 'probe' = ask the server who
 * it is first; 'wait' = it was asked less than FED_PROBE_EVERY_MS ago and
 * did not prove itself: pass nothing on.
 */
export class FedSuspects {
  private readonly seen = new Map<string, number>();
  private readonly everyMs: number;
  constructor(everyMs = FED_PROBE_EVERY_MS) {
    this.everyMs = everyMs;
  }
  state(host: string, now: number): 'clear' | 'probe' | 'wait' {
    const probed = this.seen.get(host);
    if (probed === undefined) return 'clear';
    return now >= probed && now - probed < this.everyMs ? 'wait' : 'probe';
  }
  /** The server was just asked who it is (and is a suspect until `clear`). */
  probed(host: string, now: number): void {
    if (!this.seen.has(host) && this.seen.size >= 50) this.seen.clear();
    this.seen.set(host, now);
  }
  clear(host: string): void {
    this.seen.delete(host);
  }
  get size(): number {
    return this.seen.size;
  }
}

// ---------- the request between servers ----------

/** The app to its own server: this contact lives on that server. */
export const HOME_HEADER = 'Cha7-Home';
/** Server to server: the sending server's public key, the time, its protocol version, the signature. */
export const FED_KEY_HEADER = 'Cha7-Server';
export const FED_TS_HEADER = 'Cha7-Server-Ts';
export const FED_V_HEADER = 'Cha7-Server-V';
export const FED_SIG_HEADER = 'Cha7-Server-Sig';
/** On a refusal, to the app or to the other server: why (a FedReason). */
export const FED_REASON_HEADER = 'Cha7-Fed';

export const CTX_FED = 'cha7-fed-v1';
/** The receiving server's signature on its answer (response header `Cha7-Server-Sig`). */
export const CTX_FED_ANSWER = 'cha7-fed-answer-v1';

/**
 * What the sending server signs with its server key (shared/src/cert.ts):
 * its own key, the host it is talking to (so the request is worth nothing at
 * another server), the method and path, the time, the SHA-256 of the body
 * (base64url; of nothing for a GET), the member it speaks for, and that
 * member's certificate.
 */
export function fedSigningBytes(o: { key: string; to: string; method: string; path: string; ts: number; body: string; from: string; cert: string }): Uint8Array {
  return canonical(CTX_FED, [o.key, o.to, o.method, o.path, String(o.ts), o.body, o.from, o.cert]);
}

/**
 * What the receiving server signs on its answer: its own key, the signature
 * of the request it answers (so the answer belongs to that request and no
 * other) and the status. The sending server checks it with the key its admin
 * pinned: an answer without it did not come from that server (its key
 * changed, or something else answers at its address).
 */
export function fedAnswerBytes(key: string, requestSig: string, status: number): Uint8Array {
  return canonical(CTX_FED_ANSWER, [key, requestSig, String(status)]);
}

/**
 * What may go to someone on another server (steps 1 and 2): everything of a
 * 1:1 chat. Text and what belongs to it, files (`media`: the chunks go
 * through both servers into the other person's inbox), profile photos
 * (`avatar`), calls and P2P chats (`p2p`: only the signaling crosses, the
 * call itself is device to device). Not: groups (`gstate`, `gleave`,
 * `gjoin`), group calls (`gcall`), and what is only ever for my own devices
 * (`sync`, `keys`). The app refuses the rest before sealing.
 */
export const FED_PAYLOADS: readonly string[] = ['text', 'media', 'edit', 'delete', 'react', 'receipt', 'timer', 'hello', 'loc', 'pin', 'contact', 'avatar', 'p2p'];

// ---------- which server a message came through ----------

/**
 * A received envelope as the inbox hands it out: for one that came from
 * another server, the inbox adds `h` (that server's address, from its own
 * list: the sender can't set it). Returns the envelope without it, and the
 * host ('' for a message from this server).
 */
export function takeHome(raw: unknown): { env: unknown; home: string } {
  if (typeof raw !== 'object' || raw === null || !('h' in raw)) return { env: raw, home: '' };
  const { h, ...env } = raw as Record<string, unknown>;
  const home = typeof h === 'string' && HOST_RE.test(h) ? h : '';
  // An `h` that is no host: not an envelope this app reads (it stays whole, and fails the strict check).
  return home ? { env, home } : { env: raw, home: '' };
}

/**
 * May a message from `from` that came through `home` be taken?
 * `known`: where this app has that contact (undefined: nobody I know yet;
 * '': on my own server; a host: on that server).
 * A contact's server is fixed when they are added: a message that claims to
 * be from them but came through another server is not theirs to send from
 * there (a trusted server could otherwise answer in someone's name).
 */
export function homeMatches(known: string | undefined, home: string): boolean {
  return known === undefined || known === home;
}

// ---------- the admin's card ----------

/** What the card shows for one server on the list. */
export interface FedRow extends FedPeer {
  /** Its /version.json answered just now. */
  online: boolean;
  /** From its /version.json: the protocol version and build day (null: not said). */
  fileV: number | null;
  built: string | null;
}

/** What the `fed` admin action answers. */
export interface FedResponse {
  /** This server: its key, protocol version, and how many more servers fit on the list. */
  key: string;
  v: number;
  max: number;
  peers: FedRow[];
  /** After `probe`: the server that was asked, not stored yet. */
  probe?: { host: string; key: string; v: number };
  /** After a change that did not happen: why. */
  error?: string;
}

/** The operations of the `fed` admin action (the first signed field). */
export const FED_OPS = ['list', 'probe', 'add', 'pause', 'resume', 'remove', 'check'] as const;
export type FedOp = (typeof FED_OPS)[number];

/** The connection line of a row, in plain words. */
export function fedStateText(p: Pick<FedPeer, 'paused' | 'state' | 'v'>, mine = PROTOCOL_VERSION): string {
  if (p.paused) return 'paused';
  switch (p.state) {
    case 'ok':
      return 'connected';
    case 'refused':
      return 'they have not added you (or paused you)';
    case 'key':
      return 'its key changed: nothing is sent or taken';
    case 'version':
      return `protocol differs (${versionGap(mine, p.v)}): sends are held`;
    case 'down':
      return 'no answer at the last check';
    default:
      return 'added, not confirmed';
  }
}
