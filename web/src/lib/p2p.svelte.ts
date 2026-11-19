// P2P chat: an optional second chat with a contact that runs straight between
// the two browsers over a WebRTC data channel. Nothing here touches IndexedDB:
// the session and its messages live in memory and are dropped when it ends.
//
// Setting up takes two sealed, signed envelopes over the normal send path
// (offer, answer; the whole SDP at once, no trickle ICE). The DTLS fingerprint
// is inside those envelopes, so the channel is authenticated end to end and
// needs no encryption layer of its own. STUN finds a direct path; where there
// is none, Cloudflare TURN relays the (DTLS-encrypted) traffic. Nothing falls
// back to the cha7 server.

import { MAX_SDP_CHARS, MSG_ID_RE, P2P_SIGNAL_TTL_MS, randomBytes, toB64url, type P2pPayload } from '@cha7/shared';
import { encodeFrame, parseFrame } from './p2pwire.ts';

export interface P2pMessage {
  id: string;
  out: boolean;
  text: string;
  ts: number;
}

/** calling: my offer is out, nobody joined yet. connecting: both sides are finding a path. */
export type P2pState = 'calling' | 'connecting' | 'connected';
/** Why the last P2P chat with someone ended (shown once in the normal chat, never stored). */
export type P2pNote = 'ended' | 'declined' | 'noanswer' | 'failed' | 'nosend' | 'norelay';

/** Finds a direct path. TURN servers (a relay, when there is none) are added per chat; see `relays`. */
const STUN: RTCIceServer = { urls: 'stun:stun.cloudflare.com:3478' };
/** Wait this long for all ICE candidates, then send what there is (relay candidates take a moment). */
const GATHER_MS = 6_000;
/** Longest wait for TURN credentials before going on with STUN only. */
const RELAYS_WAIT_MS = 3_000;
/** Relay only needs the credentials: wait longer for them. */
const RELAYS_WAIT_ONLY_MS = 10_000;
/** From "both sides have the SDP" to an open channel. */
const CONNECT_MS = 20_000;
/** Hidden for longer than this ends the chat (phones freeze background pages anyway). */
const HIDDEN_MS = 60_000;
/** Messages kept in memory; older ones fall off. */
const MAX_MESSAGES = 2_000;

interface Live {
  peer: string;
  sid: string;
  offerer: boolean;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** Message ids already shown (a repeated frame is ignored). */
  ids: Set<string>;
}

export const p2pSupported = (): boolean => typeof RTCPeerConnection === 'function';

export class P2p {
  /** The one open (or opening) P2P chat, or null. */
  session = $state<{ peer: string; sid: string; state: P2pState } | null>(null);
  messages = $state<P2pMessage[]>([]);
  /**
   * Relay only: connect through TURN even when a direct path exists, so my
   * IP addresses never reach the contact (only relay addresses are in my SDP).
   * Their IP may still reach me unless they use it too. Needs TURN.
   */
  relayOnly = $state(false);
  /** Who is asking me for a P2P chat right now: peer -> session id. */
  invites = $state<Record<string, string>>({});
  notes = $state<Record<string, P2pNote>>({});

  private cur: Live | null = null;
  /** Offers waiting for Join / Decline (not reactive: the SDP is no UI state). */
  private offers = new Map<string, { sid: string; sdp: string; timer: ReturnType<typeof setTimeout> }>();
  /** Session ids I closed lately: a late answer to one gets an `end`, so the joiner stops waiting. */
  private closed = new Set<string>();
  /** Session ids already handled: a replayed offer doesn't bring a banner back. */
  private seen = new Set<string>();
  private hiddenAt = 0;
  /** Bumped by every start, join and end: a start/join that awaited the relay servers checks it's still wanted. */
  private gen = 0;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private myPub: string,
    /** Sends one signaling payload now, as a normal sealed envelope. No outbox: a late offer is useless. */
    private signal: (peer: string, p: P2pPayload) => Promise<void>,
    /** TURN servers for this chat (short-lived credentials from the server), or [] for STUN only. `fresh`: don't trust a cached empty answer. */
    private relays: (fresh: boolean) => Promise<RTCIceServer[]> = async () => [],
  ) {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('pagehide', this.onPageHide);
  }

  dispose(): void {
    this.end();
    for (const peer of [...this.offers.keys()]) this.dropOffer(peer);
    if (typeof document === 'undefined') return;
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('pagehide', this.onPageHide);
  }

  private onPageHide = () => this.end();

  private onVisibility = () => {
    if (document.hidden) {
      this.hiddenAt = Date.now();
      this.hideTimer ??= setTimeout(() => this.end(), HIDDEN_MS);
      return;
    }
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    // A frozen page's timer may not have run: check the clock on the way back.
    if (this.hiddenAt && Date.now() - this.hiddenAt > HIDDEN_MS) this.end();
    this.hiddenAt = 0;
  };

  // ---------- Starting and joining ----------

  /** Opens a P2P chat with `peer`: sends the offer and waits for them to join. */
  async start(peer: string): Promise<void> {
    if (this.offers.has(peer)) return this.join(peer); // they asked first: just join
    this.end();
    const g = ++this.gen;
    const ice = await this.iceServers();
    // Ended, blocked, logged out or another start meanwhile: don't send my addresses.
    if (g !== this.gen || this.busy()) return;
    if (this.offers.has(peer)) return this.join(peer); // they asked while I waited
    if (this.relayOnly && !ice.length) return void (this.notes[peer] = 'norelay');
    const s = this.open(peer, toB64url(randomBytes(16)), true, ice);
    this.wire(s, s.pc.createDataChannel('cha7'));
    try {
      await s.pc.setLocalDescription(await s.pc.createOffer());
      const sdp = this.outgoing(await this.gathered(s.pc));
      if (this.cur !== s) return;
      if (sdp === null) return this.finish(s, 'norelay'); // relay only, but no relay address came
      if (sdp.length > MAX_SDP_CHARS) throw new Error('sdp too big'); // the other side would drop it
      // Unanswered after a minute, the offer is dead on the other side too.
      s.timer = setTimeout(() => this.finish(s, 'noanswer'), P2P_SIGNAL_TTL_MS);
      await this.signal(peer, { t: 'p2p', kind: 'offer', sid: s.sid, sdp });
    } catch {
      this.finish(s, 'nosend');
    }
  }

  /** Answers the waiting offer from `peer`. */
  async join(peer: string): Promise<void> {
    const offer = this.offers.get(peer);
    if (!offer) return;
    // Relay servers first: if relay only can't be had, the request stays (Join can be tried again)
    // and no other open chat is ended for nothing.
    const g = ++this.gen;
    const ice = await this.iceServers();
    if (g !== this.gen) return; // ended or blocked meanwhile
    if (this.offers.get(peer)?.sid !== offer.sid) return; // the request is gone or replaced
    if (this.relayOnly && !ice.length) return void (this.notes[peer] = 'norelay');
    this.dropOffer(peer);
    this.end();
    delete this.notes[peer];
    const s = this.open(peer, offer.sid, false, ice);
    s.pc.ondatachannel = (ev) => this.wire(s, ev.channel);
    s.timer = setTimeout(() => this.finish(s, 'failed'), CONNECT_MS);
    try {
      await s.pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      await s.pc.setLocalDescription(await s.pc.createAnswer());
      const sdp = this.outgoing(await this.gathered(s.pc));
      if (this.cur !== s) return;
      if (sdp === null) return this.finish(s, 'norelay');
      if (sdp.length > MAX_SDP_CHARS) throw new Error('sdp too big');
      await this.signal(peer, { t: 'p2p', kind: 'answer', sid: s.sid, sdp });
    } catch {
      this.finish(s, 'failed');
    }
  }

  /**
   * The relay servers, or none after RELAYS_WAIT_MS: a slow credential fetch
   * must not leave Start or Join hanging with nothing on screen.
   */
  private iceServers(): Promise<RTCIceServer[]> {
    // Relay only can't go on without them: wait longer, and ask again even if
    // the last answer was empty (a hiccup shouldn't block it for minutes).
    const only = this.relayOnly;
    return Promise.race([
      this.relays(only).catch(() => []),
      new Promise<RTCIceServer[]>((r) => setTimeout(() => r([]), only ? RELAYS_WAIT_ONLY_MS : RELAYS_WAIT_MS)),
    ]);
  }

  /**
   * The SDP to send. Relay only: the browser should offer relay candidates
   * only, but this doesn't depend on it: every other candidate line is
   * dropped, the related address of relay candidates (raddr, which can be my
   * public IP) is blanked, and so is the connection address. null if no relay
   * candidate is left: then nothing goes out.
   */
  private outgoing(sdp: string): string | null {
    if (!this.relayOnly) return sdp;
    let relays = 0;
    const lines = sdp.split(/\r?\n/).filter((l) => l !== '');
    const out: string[] = [];
    for (const l of lines) {
      if (/^a=candidate:/.test(l)) {
        if (!/ typ relay( |$)/.test(l)) continue;
        relays++;
        out.push(l.replace(/ raddr \S+ rport \d+/, ' raddr 0.0.0.0 rport 0'));
      } else if (/^c=IN IP[46] /.test(l)) {
        out.push(l.startsWith('c=IN IP6') ? 'c=IN IP6 ::' : 'c=IN IP4 0.0.0.0');
      } else if (/^a=rtcp:/.test(l)) {
        out.push(l.replace(/ IN IP[46] \S+$/, ' IN IP4 0.0.0.0'));
      } else {
        out.push(l);
      }
    }
    return relays ? out.join('\r\n') + '\r\n' : null;
  }

  /** A chat is open or opening (a method, so a check after an await isn't narrowed away). */
  private busy(): boolean {
    return this.cur !== null;
  }

  decline(peer: string): void {
    const offer = this.offers.get(peer);
    if (!offer) return;
    this.dropOffer(peer);
    void this.signal(peer, { t: 'p2p', kind: 'decline', sid: offer.sid }).catch(() => {});
  }

  private open(peer: string, sid: string, offerer: boolean, relays: RTCIceServer[]): Live {
    // Relay only: no STUN, and the browser offers relay candidates only.
    const pc = new RTCPeerConnection(
      this.relayOnly ? { iceServers: relays, iceTransportPolicy: 'relay' } : { iceServers: [STUN, ...relays] },
    );
    const s: Live = { peer, sid, offerer, pc, dc: null, timer: null, ids: new Set() };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') this.finish(s, this.session?.state === 'connected' ? 'ended' : 'failed');
    };
    this.cur = s;
    this.seen.add(sid);
    this.messages = [];
    delete this.notes[peer];
    this.session = { peer, sid, state: offerer ? 'calling' : 'connecting' };
    return s;
  }

  /** The local SDP once ICE gathering is done (or after a few seconds, with the candidates found so far). */
  private gathered(pc: RTCPeerConnection): Promise<string> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', check);
        const sdp = pc.localDescription?.sdp;
        if (sdp) resolve(sdp);
        else reject(new Error('no sdp'));
      };
      const check = () => {
        if (pc.iceGatheringState === 'complete') done();
      };
      const timer = setTimeout(done, GATHER_MS);
      pc.addEventListener('icegatheringstatechange', check);
      check();
    });
  }

  private wire(s: Live, dc: RTCDataChannel): void {
    s.dc = dc;
    const opened = () => {
      if (this.cur !== s || !this.session) return;
      if (s.timer) clearTimeout(s.timer);
      s.timer = null;
      this.session.state = 'connected';
    };
    dc.onopen = opened;
    dc.onclose = () => this.finish(s, this.session?.state === 'connected' ? 'ended' : 'failed');
    dc.onmessage = (ev) => this.onFrame(s, ev.data);
    if (dc.readyState === 'open') opened();
  }

  // ---------- Signaling from the other side ----------

  /** A fresh P2P payload from an accepted contact (the caller checked both). */
  onSignal(from: string, p: P2pPayload): void {
    const s = this.cur;
    if (p.kind === 'offer') {
      if (this.seen.has(p.sid) || !p2pSupported()) return;
      this.seen.add(p.sid);
      if (s && s.peer === from && s.offerer && this.session?.state === 'calling') {
        // Both pressed Start at once. The lower key's offer stands; the other side joins it.
        if (this.myPub < from) return;
        this.finish(s, null);
        this.keepOffer(from, p.sid, p.sdp);
        void this.join(from);
        return;
      }
      this.keepOffer(from, p.sid, p.sdp);
      return;
    }
    if (p.kind === 'answer') {
      if (s && s.peer === from && s.sid === p.sid && s.offerer && this.session?.state === 'calling') {
        // The first answer wins; another device of theirs answering later is ignored.
        if (s.timer) clearTimeout(s.timer);
        s.timer = setTimeout(() => this.finish(s, 'failed'), CONNECT_MS);
        this.session.state = 'connecting';
        s.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp }).catch(() => this.finish(s, 'failed'));
      } else if (this.closed.delete(p.sid)) {
        // They joined a chat I already closed: tell them, so they don't wait 20 s.
        void this.signal(from, { t: 'p2p', kind: 'end', sid: p.sid }).catch(() => {});
      }
      return;
    }
    // decline / end
    if (this.offers.get(from)?.sid === p.sid) this.dropOffer(from);
    if (!s || s.peer !== from || s.sid !== p.sid) return;
    if (p.kind === 'end') this.finish(s, 'ended');
    else if (s.offerer && this.session?.state === 'calling') this.finish(s, 'declined');
  }

  private keepOffer(peer: string, sid: string, sdp: string): void {
    this.dropOffer(peer);
    const timer = setTimeout(() => {
      if (this.offers.get(peer)?.sid === sid) this.dropOffer(peer);
    }, P2P_SIGNAL_TTL_MS);
    this.offers.set(peer, { sid, sdp, timer });
    this.invites[peer] = sid;
    delete this.notes[peer]; // the note about the last one is old news now
  }

  /** Forgets a waiting offer (answered, declined, expired, or the contact was blocked). */
  dropOffer(peer: string): void {
    const o = this.offers.get(peer);
    if (!o) return;
    clearTimeout(o.timer);
    this.offers.delete(peer);
    delete this.invites[peer];
  }

  // ---------- Messages ----------

  private onFrame(s: Live, data: unknown): void {
    if (this.cur !== s) return;
    const f = parseFrame(data);
    if (!f) return;
    if (f.t === 'end') return this.finish(s, 'ended');
    if (s.ids.has(f.id)) return;
    s.ids.add(f.id);
    // My clock for the time shown: theirs is only a claim.
    this.push({ id: f.id, out: false, text: f.text, ts: Date.now() });
  }

  /** Sends one text message. Throws with a reason the user can read. */
  send(text: string): void {
    const s = this.cur;
    if (!s || s.dc?.readyState !== 'open') throw new Error('Not connected.');
    const m: P2pMessage = { id: toB64url(randomBytes(16)), out: true, text, ts: Date.now() };
    const frame = encodeFrame({ t: 'msg', id: m.id, text, ts: m.ts });
    if (!frame) throw new Error('Message is over 10 KB.');
    s.dc.send(frame);
    this.push(m);
  }

  private push(m: P2pMessage): void {
    if (!MSG_ID_RE.test(m.id)) return;
    this.messages.push(m);
    if (this.messages.length > MAX_MESSAGES) this.messages.splice(0, this.messages.length - MAX_MESSAGES);
  }

  // ---------- Ending ----------

  /** Closes the chat for both sides: over the channel if it is up, else over signaling. */
  end(): void {
    this.gen++; // a start or join still waiting for relay servers stops there
    const s = this.cur;
    if (!s) return;
    let told = false;
    if (s.dc?.readyState === 'open') {
      try {
        s.dc.send(encodeFrame({ t: 'end' })!);
        told = true;
      } catch {
        // channel just went: signaling below
      }
    }
    if (!told) void this.signal(s.peer, { t: 'p2p', kind: 'end', sid: s.sid }).catch(() => {});
    this.finish(s, 'ended');
  }

  /** Tears the session down and drops its messages. `note`: what the normal chat says about it. */
  private finish(s: Live, note: P2pNote | null): void {
    if (this.cur !== s) return;
    this.cur = null;
    if (s.timer) clearTimeout(s.timer);
    this.closed.add(s.sid);
    if (this.closed.size > 20) this.closed.delete(this.closed.values().next().value!);
    if (this.seen.size > 200) this.seen.clear();
    const { pc, dc } = s;
    pc.onconnectionstatechange = null;
    pc.ondatachannel = null;
    if (dc) {
      dc.onopen = dc.onclose = dc.onmessage = null;
      try {
        dc.close(); // lets a just-sent "end" frame leave before the connection goes
      } catch {
        // already closed
      }
    }
    setTimeout(() => pc.close(), 300);
    this.messages = [];
    this.session = null;
    if (note) this.notes[s.peer] = note;
  }
}
