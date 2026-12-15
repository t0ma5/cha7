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
// - Step 3, groups: a group may have members on several trusted servers. The
//   signed group state names each member's server by its KEY (`homes`,
//   shared/src/groups.ts); every member's app sends its copies through its
//   own server straight to each member's server (one hop). The app names a
//   server to its own server by address (Cha7-Home) and, when it knows it,
//   by key (Cha7-Home-Key): the key wins.
// - Step 4, moves: a server is known by its key, its address only finds it.
//   A server that moved tells its friends (POST /api/peer, signed with its
//   key, see `moveBody`); a friend asks the new address to prove that key
//   and then changes the address on its row (`fedMove`). The old address
//   stays on the row (`was`), so what members' devices still hold goes on
//   working: the Worker finds the row by it, and tells the app the new one.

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
 * - `was`: addresses it had before it moved (newest first, at most
 *   FED_WAS_KEPT). Members' devices may still name it by one of them.
 * - `gone`: the admin removed it. The row is kept (a few of them, see
 *   `fedRemove`) only so that a member who writes there is told "removed"
 *   and not "never added". Nothing goes out to it or is taken from it.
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
  was?: string[];
  gone?: boolean;
}

/** Earlier addresses kept per server. */
export const FED_WAS_KEPT = 3;
/** Removed servers remembered (so their members' contacts get the right reason). */
export const FED_GONE_KEPT = 10;

/** The servers on the list (without the removed ones that are only remembered). */
export const fedLive = (list: readonly FedPeer[]): FedPeer[] => list.filter((p) => !p.gone);

/** May requests go out to this server, and come in from it? */
export function fedUsable(p: FedPeer | undefined | null): p is FedPeer {
  return !!p && !p.gone && !p.paused && p.state !== 'key' && p.state !== 'version';
}

/**
 * The row a member's app means: by the server's key if the app knows it
 * (`key`), else by its address, else by an address it had before it moved.
 * A server on the list wins over a removed one. Null: none.
 */
export function fedResolve(list: readonly FedPeer[], host: string, key = ''): FedPeer | null {
  const live = fedLive(list);
  return (
    (key ? live.find((p) => p.key === key) : undefined) ??
    (host ? live.find((p) => p.host === host) : undefined) ??
    (host ? live.find((p) => p.was?.includes(host)) : undefined) ??
    (key ? list.find((p) => p.gone && p.key === key) : undefined) ??
    (host ? list.find((p) => p.gone && (p.host === host || p.was?.includes(host))) : undefined) ??
    null
  );
}

/**
 * The server with `key` now lives at `at` (it proved that key there). Returns
 * the new list, or null if nothing changes or it can't be done: no such
 * server on the list, it is there already, or another server on the list has
 * that address. The address it had goes to `was`. Removed servers that were
 * remembered under the new address are forgotten.
 */
export function fedMove(list: readonly FedPeer[], key: string, at: string): FedPeer[] | null {
  if (!HOST_RE.test(at)) return null;
  const row = list.find((p) => !p.gone && p.key === key);
  if (!row || row.host === at) return null;
  if (list.some((p) => !p.gone && p !== row && p.host === at)) return null;
  const was = [row.host, ...(row.was ?? [])].filter((h, i, a) => h !== at && a.indexOf(h) === i).slice(0, FED_WAS_KEPT);
  return list
    .filter((p) => p === row || !(p.gone && p.host === at))
    // No other row may claim the new address as one it had.
    .map((p) => (p === row ? { ...p, host: at, was } : p.was?.includes(at) ? { ...p, was: p.was.filter((h) => h !== at) } : p));
}

/**
 * The admin removes `host`: its row stays as `gone` (the newest
 * FED_GONE_KEPT of them), so members are told why their messages fail.
 */
export function fedRemove(list: readonly FedPeer[], host: string, now: number): FedPeer[] {
  const out = list.map((p) => (!p.gone && p.host === host ? { ...p, gone: true, paused: false, at: now } : p));
  const gone = out.filter((p) => p.gone).sort((a, b) => b.at - a.at).slice(0, FED_GONE_KEPT);
  return out.filter((p) => !p.gone || gone.includes(p));
}

/**
 * A server is added at `host` with `key`: rows remembered as removed under
 * that address or key go, and no other row keeps the address as an old one.
 */
export function fedAdd(list: readonly FedPeer[], peer: FedPeer): FedPeer[] {
  return [
    ...list
      .filter((p) => !(p.gone && (p.host === peer.host || p.key === peer.key)))
      .map((p) => (p.was?.includes(peer.host) ? { ...p, was: p.was.filter((h) => h !== peer.host) } : p)),
    peer,
  ];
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
  /** Not possible between servers (a file read from another server, Nearby). */
  | 'unsupported'
  /** The admin removed that server from the list. */
  | 'removed'
  /** The other server is the right one and signs its answers, but its answer arrived without the signature (something in between removes it). */
  | 'unsigned';

export function fedBlocked(p: FedPeer | undefined | null): FedReason | null {
  if (!p) return 'untrusted';
  if (p.gone) return 'removed';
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

/** How a server is named to a member when its address is not known (a group member's server the app only has the key of). */
export const FED_NO_HOST = 'their server';

/** The sentence a member reads when a message can't go to another server. `host`: its address ('' or FED_NO_HOST: not known). */
export function fedReasonText(reason: FedReason | string, hostIn: string): string {
  const host = hostIn || FED_NO_HOST;
  const known = host !== FED_NO_HOST;
  switch (reason) {
    case 'untrusted':
      return known
        ? `${host} isn't trusted by your admin. Ask them to add that server, then try again.`
        : `They are on a server your admin hasn't added. Ask your admin to add that server, then try again.`;
    case 'removed':
      return known
        ? `Your admin removed ${host} from the trusted servers. Nothing can be sent to people there until your admin adds it again.`
        : `Your admin removed their server from the trusted servers. Nothing can be sent there until your admin adds it again.`;
    case 'unsigned':
      return `The answer from ${host} came back without its signature: something between the two servers removes it (a proxy?). It may have arrived, but your server can't tell. Tell your admin.`;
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
      return `That can't go to someone on another server (${host}).`;
    default:
      return `Could not reach ${host}.`;
  }
}

/** The app's and the Worker's HTTP status for a reason. */
export function fedStatus(reason: FedReason): number {
  if (reason === 'down' || reason === 'unsigned') return 502;
  if (reason === 'busy') return 429;
  return reason === 'paused' || reason === 'behind' || reason === 'ahead' ? 503 : 403;
}

/** Will it work later by itself (the message stays in the outbox), or not until someone acts? */
export const fedRetryable = (reason: FedReason | string): boolean => ['paused', 'behind', 'ahead', 'down', 'busy'].includes(reason);

// ---------- limits per friend server (on top of the per-sender ones) ----------

// A group with members on two servers multiplies requests: a message is one request per member
// there, and every member answers with a receipt. So (since step 3):
// - the limits that only guard the door (the Worker's, per friend server and per own member) are
//   wide: a request they refuse has cost its Worker request already, they only keep a flood from
//   waking inboxes;
// - the limit that guards one inbox has two parts. Senders the inbox's owner does NOT know (strangers,
//   junk: a server can make up as many as it likes) keep the tight one. Senders the owner knows (an
//   accepted contact, a member of one of the owner's groups; their own signature checked) get a wide
//   one: the owner chose them, and each of them has their own limits anyway.
/** Requests one friend server may make a minute, all its members together (counted in the Worker's memory, per Worker instance). */
export const FED_REQUESTS_PER_MINUTE = 600;
/** Requests one friend server may make to one inbox a minute, from senders its owner does not know. */
export const FED_SENDS_PER_MINUTE_PER_INBOX = 30;
/** The same a UTC day (counted in the inbox's memory: a flood keeps it awake; once reached, it holds for the day). */
export const FED_REQUESTS_PER_DAY_PER_INBOX = 500;
/** Requests one friend server may make to one inbox a minute, from senders its owner knows (9 members of a group there, each with a message and a receipt, many times a minute). */
export const FED_KNOWN_SENDS_PER_MINUTE_PER_INBOX = 300;
/** The same a UTC day. */
export const FED_KNOWN_REQUESTS_PER_DAY_PER_INBOX = 10_000;
/** Requests this server passes on to friend servers for one of its own members a minute (a group message is one per member there). */
export const FED_OUT_PER_MINUTE_PER_MEMBER = 300;
// File chunks (step 2) are counted apart from messages, so a photo does not use up the minute's messages.
/** File chunks one friend server may send a minute, all its members together (Worker memory, per Worker instance). 1 chunk = up to 1.5 MB. */
export const FED_CHUNKS_PER_MINUTE = 300;
/** File chunks one friend server may send to one inbox a minute (four files of the largest size: several members of a group there may send at once). */
export const FED_CHUNKS_PER_MINUTE_PER_INBOX = 80;
/** File bytes one friend server may send to one inbox a UTC day (counted in the inbox's memory). Only senders the owner knows can send files at all; what waits is bounded per sender and per inbox as for local files. */
export const FED_BLOB_BYTES_PER_DAY_PER_INBOX = 300 * 1024 * 1024;
/** File chunks this server passes on to friend servers for one of its own members a minute (the largest file, 17 chunks, for 9 members of a group there). */
export const FED_OUT_CHUNKS_PER_MINUTE_PER_MEMBER = 200;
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

/**
 * The app to its own server: this contact lives on that server (its
 * address). In the answer: the address that server has now, if the app named
 * it by an older one or only by its key (the app keeps it from then on).
 */
export const HOME_HEADER = 'Cha7-Home';
/**
 * The app to its own server: that server's key, when the app knows it (it
 * wins over the address, so a server that moved is still found). In the
 * answer: the key of the server the request went to.
 */
export const HOME_KEY_HEADER = 'Cha7-Home-Key';
/** `Cha7-Home` when the app knows the server only by its key (a member of a group who is no contact). */
export const HOME_BY_KEY = '-';

/** How the app names another server: its address ('' if it only has the key) and its key ('' if not known yet). */
export interface FedRoute {
  home: string;
  key: string;
  /**
   * Only for showing: an address someone else said that server has (the
   * owner of a group, for a member who is no contact). Never sent to my
   * server as an address: such a server is found by its key alone.
   */
  hint?: string;
}

/** The address to show for a server the app names ('' if it knows none). */
export const routeHost = (r: FedRoute | null | undefined): string => r?.home || r?.hint || '';

/** The request headers that name `r` to my own server ({} for someone on my own server). */
export function routeHeaders(r: FedRoute | null | undefined): Record<string, string> {
  if (!r || (!r.home && !r.key)) return {};
  return { [HOME_HEADER]: r.home || HOME_BY_KEY, ...(r.key ? { [HOME_KEY_HEADER]: r.key } : {}) };
}

/**
 * What my server's answer says about the server a request went to: its
 * address now and its key (null: the answer names none). The app keeps what
 * differs from what it had (`FedRoute`), so it follows a server that moved.
 */
export function routeLearned(res: { headers: { get(name: string): string | null } }, had: FedRoute | null | undefined): FedRoute | null {
  const home = res.headers.get(HOME_HEADER) ?? '';
  const key = res.headers.get(HOME_KEY_HEADER) ?? '';
  if (!HOST_RE.test(home) || !PUBKEY_RE.test(key)) return null;
  return had && had.home === home && had.key === key ? null : { home, key };
}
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
 * The body of a move (POST /api/peer): "my address is now `at`". It rides in
 * an ordinary signed server request, so the server's key signs it (the
 * signature covers the body's hash, the receiving host and the time). Only
 * the key on the admin's list can say it, and the receiving server asks the
 * new address to prove that key before it changes anything.
 */
export const moveBody = (at: string): string => JSON.stringify({ at });

/** The address a move names, or '' if the body is none. */
export function parseMove(body: string): string {
  try {
    const o = JSON.parse(body) as { at?: unknown } | null;
    if (typeof o !== 'object' || o === null || Object.keys(o).length !== 1 || typeof o.at !== 'string') return '';
    return cleanHost(o.at) === o.at ? o.at : '';
  } catch {
    return '';
  }
}

/**
 * What may go to someone on another server: everything of a chat. Text and
 * what belongs to it, files (`media`: the chunks go through both servers
 * into the other person's inbox), profile photos (`avatar`), calls and P2P
 * chats (`p2p`: only the signaling crosses, the call itself is device to
 * device), and since step 3 groups: their state (`gstate`), "yes" and
 * "I left" (`gjoin`, `gleave`) and the signaling of a group call (`gcall`).
 * Not: what is only ever for my own devices (`sync`, `keys`). The app
 * refuses the rest before sealing.
 */
export const FED_PAYLOADS: readonly string[] = ['text', 'media', 'edit', 'delete', 'react', 'receipt', 'timer', 'hello', 'loc', 'pin', 'contact', 'avatar', 'p2p', 'gstate', 'gjoin', 'gleave', 'gcall'];

// ---------- which server a message came through ----------

/** What my server says about where a received message came through. */
export interface HomeMark {
  /** That server's address now ('' for a message from my own server). */
  home: string;
  /** Addresses that server had before it moved (so a contact kept under one of them is still theirs). */
  was: string[];
}

/**
 * A received envelope as the inbox hands it out: for one that came from
 * another server, the inbox adds `h` (that server's address, from its own
 * list: the sender can't set it) and, if that server moved, `hw` (the
 * addresses it had before). Returns the envelope without them, the host
 * ('' for a message from this server) and the earlier addresses.
 */
export function takeHome(raw: unknown): { env: unknown } & HomeMark {
  if (typeof raw !== 'object' || raw === null || !('h' in raw)) return { env: raw, home: '', was: [] };
  const { h, hw, ...env } = raw as Record<string, unknown>;
  const home = typeof h === 'string' && HOST_RE.test(h) ? h : '';
  const wasOk = hw === undefined || (Array.isArray(hw) && hw.length <= FED_WAS_KEPT && hw.every((x) => typeof x === 'string' && HOST_RE.test(x)));
  // An `h` that is no host (or an `hw` that is no list of hosts): not an envelope this app reads (it stays whole, and fails the strict check).
  return home && wasOk ? { env, home, was: (hw as string[] | undefined) ?? [] } : { env: raw, home: '', was: [] };
}

/**
 * May a message from `from` that came through `home` be taken?
 * `known`: where this app has that contact (undefined: nobody I know yet;
 * '': on my own server; a host: on that server).
 * A contact's server is fixed when they are added: a message that claims to
 * be from them but came through another server is not theirs to send from
 * there (a trusted server could otherwise answer in someone's name).
 * `was`: addresses the server it came through had before it moved (my own
 * server says so, from its admin's list): a contact kept under one of them
 * lives on that server, and the app follows to the new address.
 */
export function homeMatches(known: string | undefined, home: string, was: readonly string[] = []): boolean {
  return known === undefined || known === home || (known !== '' && home !== '' && was.includes(known));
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
  /**
   * After `probe`: the server that was asked, not stored yet. `moved`: a
   * server on the list has this key under another address (that address):
   * `add` then changes the address instead of adding a second row.
   */
  probe?: { host: string; key: string; v: number; moved?: string };
  /** After `announce`: what each server on the list said to "this server is now at <my address>". */
  told?: { host: string; ok: boolean; why: string }[];
  /** After a change that did not happen: why. */
  error?: string;
}

/**
 * The operations of the `fed` admin action (the first signed field).
 * `announce`: tell every server on the list that this server is now reached
 * at the address the admin is using (after a move to another domain).
 */
export const FED_OPS = ['list', 'probe', 'add', 'pause', 'resume', 'remove', 'check', 'announce'] as const;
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
