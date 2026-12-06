// Group voice calls: voice only, for groups of at most GROUP_CALL_MAX people.
// There is no media server. Everyone in the call has one WebRTC connection to
// every other person in it (a mesh: 6 connections for 4 people), each set up
// like a 1:1 call (call.svelte.ts): one offer and one answer, sealed and
// signed envelopes through the inboxes, the whole SDP, no trickle ICE. The
// DTLS fingerprint is in those envelopes, so every connection is encrypted
// and authenticated end to end. STUN, TURN and "relay only" as for 1:1 calls.
//
// Signaling (payload `gcall`, one envelope per member like a group message):
//   ring    I start a call: every member's devices ring (push as for 1:1)
//   join    I am in the call (I answered, or came later)
//   offer   whoever is in the call answers a ring or join with an offer
//   answer  ... and the one who came in answers each offer
//   leave   I am out, to someone the connection's own channel can't reach
//   end     I was the last one: the call is over (ringing stops)
// So the one who comes in never offers, and two people only offer to each
// other when they came in at the same moment: then the lower key's offer
// stands (takeTheirOffer). Hanging up goes over each connection's small data
// channel ("end"), as does "my microphone is muted"; neither needs the server.
//
// Starting and joining are one button. A device that knows of a call in the
// group joins it; one that doesn't starts one, and if a call was on after all,
// the people in it take the ring as a join. A call ends for me when nobody
// is connected to me any more; whoever is left last tells the group.
//
// One call at a time on a device, 1:1 or group. Nothing is stored: how a call
// ended is a line in the group's chat (the notes of call.svelte.ts).

import { CALL_ANSWER_GRACE_MS, CALL_RING_MS, MAX_SDP_CHARS, randomBytes, toB64url, type GroupCallPayload } from '@cha7/shared';
import { callSupported, openMic, preferOpus, stopMic, type CallNote, type CallNoteKind } from './call.svelte.ts';
import { encodeCallFrame, parseCallFrame, type CallFrame } from './callvideo.ts';
import { isSpeaking, loudAt, ringLeft, statsLevel, stillLive, takeTheirOffer, type LinkStep } from './groupcall.ts';
import { CONNECT_MS, gathered, newPeer, outgoingSdp, waitRelays } from './rtc.ts';
import { startRing } from './ring.ts';
import { parkVoiceRec } from './voicerec.svelte.ts';

/**
 * ringing: a call in the group rings here. calling: I started one, nobody is
 * connected yet. joining: I answered (or came later), nobody is connected
 * yet. connected: at least one person was reached.
 */
export type GroupCallState = 'ringing' | 'calling' | 'joining' | 'connected';

/** One other person in the call, for the call screen. */
export interface GroupPeer {
  pub: string;
  state: 'connecting' | 'connected' | 'reconnecting';
  muted: boolean;
  speaking: boolean;
}

/** I wait this long for someone to answer my ring (as a 1:1 caller does). */
const ANSWER_MS = CALL_RING_MS + CALL_ANSWER_GRACE_MS;
/** Joining a call this device heard of: someone in it must send an offer within this long, or it is over. */
const JOIN_MS = 20_000;
/** From my offer to their answer (they gather addresses first). */
const LINK_ANSWER_MS = 30_000;
/** A dropped connection gets this long to come back before that person is taken to be gone. */
const RECONNECT_MS = 20_000;
/** How often the voices are measured (who is speaking). */
const METER_MS = 250;
/** The demo's pretend call (see `pretend`): the first member "answers" after this, each next one this much later, and who speaks changes this often. */
const PRETEND_FIRST_MS = 2_500;
const PRETEND_NEXT_MS = 1_500;
const PRETEND_TALK_MS = 1_800;

const ALREADY = "You're already in a call. End it first.";
const MIC_PAUSED = "Your microphone is paused by this device: they can't hear you right now.";
const MIC_GONE = "Your microphone was turned off by this device: they can't hear you. Leave the call and join again.";

/** One connection of the mesh: me and one other person. */
interface Link {
  peer: string;
  /** Names this connection: an answer must carry it. */
  sid: string;
  /** I made the offer. */
  out: boolean;
  pc: RTCPeerConnection;
  /** "end" and "muted" travel here, with the server away too. */
  dc: RTCDataChannel | null;
  step: LinkStep;
  timer: ReturnType<typeof setTimeout> | null;
  connectedAt: number;
  stream: MediaStream | null;
  muted: boolean;
  /** When their voice was last loud (0: never). */
  loud: number;
  speaking: boolean;
}

interface Live {
  g: string;
  /** My ring's id, or (ringing here) theirs. */
  sid: string;
  /** I started it: the members' devices ring, and I wait a minute for the first one. */
  ring: boolean;
  /** Who rang (ringing here). */
  by: string;
  /** Accept was tapped (the mic prompt may still be open). */
  accepted: boolean;
  mic: MediaStream | null;
  /** Microphone open, relay servers known, the group told: connections can be made. */
  ready: boolean;
  ice: RTCIceServer[];
  relayOnly: boolean;
  links: Map<string, Link>;
  /** A connection was tried at least once. */
  tried: boolean;
  /** Waiting: for my Accept (ringing), or for the first person (calling, joining). */
  timer: ReturnType<typeof setTimeout> | null;
  stopRing: (() => void) | null;
  /** When the first person was reached (0: never). */
  connectedAt: number;
  meter: ReturnType<typeof setInterval> | null;
  /** When my own voice was last loud. */
  loud: number;
  ticks: number;
}

export class GroupCalls {
  /** The one group call (ringing, being set up or running), or null. `by`: who rang (ringing only). */
  call = $state<{ g: string; state: GroupCallState; since: number; muted: boolean; by: string } | null>(null);
  /** The others in the call, in the order they came. */
  peers = $state<GroupPeer[]>([]);
  /** Their voices, one <audio> element each on the call screen. */
  streams = $state.raw<{ pub: string; stream: MediaStream }[]>([]);
  /** I am speaking (not while muted). */
  speaking = $state(false);
  /** A problem to show on the call screen (microphone blocked, already in a call). */
  error = $state('');
  /** The call screen is folded to a bar. */
  small = $state(false);
  /** Groups with a call on, as far as this device heard: group id -> when it heard. Not stored. */
  live = $state<Record<string, number>>({});
  /** Set by the app: a group call started ringing (for a pop-up while the tab is hidden). */
  onRing: ((g: string, by: string) => void) | null = null;

  private cur: Live | null = null;
  /** Rings already handled: a repeated one doesn't ring again. */
  private seen = new Set<string>();

  constructor(
    private myPub: string,
    /** One signaling envelope, now, no outbox (a late one is useless). `ring`: their closed apps show "Incoming call". */
    private signal: (to: string, p: GroupCallPayload, ring: boolean) => Promise<void>,
    /** TURN servers, or [] for STUN only. */
    private relays: (fresh: boolean) => Promise<RTCIceServer[]>,
    private relayOnly: () => boolean,
    /**
     * The members a call in this group goes to (and may come from): in the
     * group, said yes, not blocked, without me. null: not a group of mine, or
     * too big for a call.
     */
    private members: (g: string) => string[] | null,
    /** How a call ended, for the line in the group's chat (null: take the line away). */
    private note: (g: string, n: CallNote | null) => void,
    /** A 1:1 call is on (or ringing) on this device. */
    private busy: () => boolean = () => false,
  ) {
    // As for 1:1 calls: closing or reloading the app leaves the call; being hidden does not.
    if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide);
  }

  dispose(): void {
    this.end();
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide);
  }

  private onPageHide = () => this.end();

  /** Is a call on in this group, as far as this device heard? (The call button then says "Join".) */
  isLive(g: string): boolean {
    return stillLive(this.live[g], Date.now());
  }

  private tell(to: string, s: Live, kind: 'join' | 'leave' | 'end'): void {
    void this.signal(to, { t: 'gcall', g: s.g, kind, sid: toB64url(randomBytes(16)) }, false).catch(() => {});
  }

  /** `end` to every member (but `except`, who just hung up and knows): the call is over, devices that still ring stop. */
  private tellEnd(s: Live, except?: string): void {
    for (const p of this.members(s.g) ?? []) if (p !== except) this.tell(p, s, 'end');
    delete this.live[s.g];
  }

  // ---------- Starting, joining, answering ----------

  /** The call button of a group: joins the call that is on there, else starts one (everyone's devices ring). */
  async start(g: string): Promise<void> {
    this.error = '';
    const cur = this.cur;
    if (cur) {
      this.small = false; // show the call there is
      if (cur.g !== g) this.error = ALREADY;
      else if (this.call?.state === 'ringing' && !cur.accepted) return this.accept();
      return;
    }
    if (this.busy() || !this.members(g)?.length) return;
    if (!callSupported()) return this.note(g, { kind: 'nomic', secs: 0 });
    const ring = !this.isLive(g);
    const s = this.begin(g, toB64url(randomBytes(16)), ring ? 'calling' : 'joining', this.myPub);
    s.ring = ring;
    await this.enter(s);
  }

  /** Answers the group call that is ringing here. If the microphone is refused, it keeps ringing. */
  async accept(): Promise<void> {
    const s = this.cur;
    if (!s || !this.call || this.call.state !== 'ringing' || s.accepted) return;
    this.error = '';
    s.accepted = true;
    s.stopRing?.();
    s.stopRing = null;
    this.call.state = 'joining';
    await this.enter(s);
  }

  /** Stops the ringing here. The call goes on for the others, and can still be joined from the group's chat. */
  decline(): void {
    const s = this.cur;
    if (!s || this.call?.state !== 'ringing' || s.accepted) return;
    this.tell(this.myPub, s, 'leave'); // my other devices stop ringing too
    this.finish(s, null);
  }

  /** Microphone, relay servers, then the group is told: from there the people in the call send their offers. */
  private async enter(s: Live): Promise<void> {
    try {
      // A voice message being recorded stops and is kept in its chat: the call takes the microphone.
      await parkVoiceRec();
      const mic = await openMic();
      if (this.gone(s)) return stopMic(mic); // ended while the prompt was open
      s.mic = mic;
    } catch (e) {
      if (this.gone(s) || !this.call) return;
      if (!s.accepted) return this.finish(s, 'nomic');
      // Back to the ringing screen (silent now) with the reason: Accept can be tried again.
      s.accepted = false;
      this.call.state = 'ringing';
      this.error = e instanceof Error ? e.message : '';
      return;
    }
    this.watchMic(s);
    this.quiet(s);
    const relayOnly = this.relayOnly();
    const ice = await waitRelays(this.relays, relayOnly);
    if (this.gone(s)) return;
    if (relayOnly && !ice.length) return this.finish(s, 'norelay');
    const to = this.members(s.g);
    if (!to?.length) return this.finish(s, null); // the group changed meanwhile
    s.ice = ice;
    s.relayOnly = relayOnly;
    s.ready = true;
    s.timer = setTimeout(() => this.waited(s), s.ring ? ANSWER_MS : JOIN_MS);
    const p: GroupCallPayload = s.ring ? { t: 'gcall', g: s.g, kind: 'ring', sid: s.sid } : { t: 'gcall', g: s.g, kind: 'join', sid: toB64url(randomBytes(16)) };
    const sent = await Promise.all(to.map((m) => this.signal(m, p, s.ring).then(() => true, () => false)));
    if (this.gone(s)) return;
    if (!sent.some(Boolean)) return this.finish(s, 'nosend');
    this.live[s.g] ??= Date.now();
    if (s.ring) {
      if (this.call?.state === 'calling') s.stopRing = startRing('out');
    } else this.tell(this.myPub, s, 'join'); // answered here: my other devices stop ringing
  }

  /** As in a 1:1 call: the device can take the microphone away; the call screen says so. */
  private watchMic(s: Live): void {
    const show = (text: string) => {
      if (!this.gone(s)) this.error = text;
    };
    for (const t of s.mic?.getAudioTracks() ?? []) {
      t.onmute = () => show(MIC_PAUSED);
      t.onunmute = () => {
        if (!this.gone(s) && this.error === MIC_PAUSED) this.error = '';
      };
      t.onended = () => show(MIC_GONE);
    }
  }

  /** The wait for the first person is over. */
  private waited(s: Live): void {
    if (this.gone(s)) return;
    s.timer = null;
    if (!s.links.size) this.alone(s);
  }

  /** Nobody is connected and nobody is on the way. */
  private alone(s: Live): void {
    if (s.ring) {
      // Nobody answered my ring: their devices stop ringing (and show a missed call).
      this.tellEnd(s);
      return this.finish(s, 'noanswer');
    }
    // Someone sent an offer but it didn't connect: the call may well be on. Nobody did: it is over.
    if (!s.tried) delete this.live[s.g];
    this.finish(s, s.tried ? 'failed' : 'over');
  }

  // ---------- The demo's pretend call ----------

  /** The pretend call's timers (empty: none). */
  private fakes: ReturnType<typeof setTimeout>[] = [];
  private fakeTalk: ReturnType<typeof setInterval> | null = null;
  /** The group of the pretend call ('': none). */
  private fakeG = '';

  /**
   * The demo (/demo) has no WebRTC: a group call there only looks like one.
   * It rings for a moment, then the members come in one by one and take
   * turns "speaking" (a green edge, no sound). No microphone, nothing sent.
   * Mute and Leave work on the screen; leaving leaves the usual line.
   */
  pretend(g: string): void {
    this.error = '';
    if (this.call) {
      this.small = false;
      if (this.call.g !== g) this.error = ALREADY;
      return;
    }
    const who = this.members(g);
    if (!who?.length) return;
    this.note(g, null);
    this.small = false;
    this.fakeG = g;
    this.peers = [];
    this.call = { g, state: 'calling', since: 0, muted: false, by: this.myPub };
    who.forEach((pub, i) => {
      this.fakes.push(
        setTimeout(() => {
          if (this.fakeG !== g || !this.call) return;
          this.peers = [...this.peers, { pub, state: 'connected', muted: false, speaking: false }];
          if (this.call.state !== 'connected') {
            this.call.state = 'connected';
            this.call.since = Date.now();
          }
        }, PRETEND_FIRST_MS + i * PRETEND_NEXT_MS),
      );
    });
    // One of them speaks at a time, now and then a pause.
    this.fakeTalk = setInterval(() => {
      if (this.fakeG !== g || !this.peers.length) return;
      const n = Math.floor(Math.random() * (this.peers.length + 1));
      this.peers = this.peers.map((p, i) => ({ ...p, speaking: i === n }));
    }, PRETEND_TALK_MS);
  }

  /** Ends the pretend call (the demo's Leave). */
  private endPretend(): void {
    const g = this.fakeG;
    const since = this.call?.since ?? 0;
    for (const t of this.fakes) clearTimeout(t);
    this.fakes = [];
    if (this.fakeTalk) clearInterval(this.fakeTalk);
    this.fakeTalk = null;
    this.fakeG = '';
    this.call = null;
    this.peers = [];
    this.speaking = false;
    this.small = false;
    this.error = '';
    this.note(g, since ? { kind: 'ended', secs: Math.round((Date.now() - since) / 1000) } : null);
  }

  toggleMute(): void {
    if (this.fakeG && this.call) return void (this.call.muted = !this.call.muted);
    const s = this.cur;
    if (!s?.mic || !this.call) return;
    const on = (this.call.muted = !this.call.muted);
    for (const t of s.mic.getAudioTracks()) t.enabled = !on;
    for (const l of s.links.values()) this.say(l, { t: 'mute', on });
    if (on) this.speaking = false;
  }

  /** This call is no longer the current one (a method, so a check after an await isn't narrowed away). */
  private gone(s: Live): boolean {
    return this.cur !== s;
  }

  /** This connection was replaced or dropped (or the whole call is over). */
  private dead(s: Live, l: Link): boolean {
    return this.cur !== s || s.links.get(l.peer) !== l;
  }

  private begin(g: string, sid: string, state: GroupCallState, by: string): Live {
    const s: Live = {
      g, sid, ring: false, by, accepted: false, mic: null, ready: false, ice: [], relayOnly: false, links: new Map(), tried: false,
      timer: null, stopRing: null, connectedAt: 0, meter: null, loud: 0, ticks: 0,
    };
    this.cur = s;
    this.seen.add(sid);
    this.note(g, null);
    this.small = false;
    this.call = { g, state, since: 0, muted: false, by };
    return s;
  }

  /** Stops the ring tone and the wait that goes with it. */
  private quiet(s: Live): void {
    s.stopRing?.();
    s.stopRing = null;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
  }

  // ---------- The connections ----------

  private link(s: Live, peer: string, sid: string, out: boolean): Link {
    const old = s.links.get(peer);
    if (old) this.close(s, old); // they came in again: the old connection is of no use
    const pc = newPeer(s.relayOnly, s.ice);
    const l: Link = { peer, sid, out, pc, dc: null, step: out ? 'offering' : 'answering', timer: null, connectedAt: 0, stream: null, muted: false, loud: 0, speaking: false };
    pc.ontrack = (ev) => {
      if (this.dead(s, l) || ev.track.kind !== 'audio') return;
      l.stream = ev.streams[0] ?? new MediaStream([ev.track]);
      this.publish(s);
    };
    pc.onconnectionstatechange = () => this.onConnection(s, l, pc.connectionState);
    s.links.set(peer, l);
    s.tried = true;
    this.publish(s);
    return l;
  }

  /** Someone said ring or join while I am in the call: my offer goes to them. */
  private async offerTo(s: Live, peer: string): Promise<void> {
    const l = this.link(s, peer, toB64url(randomBytes(16)), true);
    try {
      for (const t of s.mic?.getAudioTracks() ?? []) l.pc.addTrack(t, s.mic!);
      preferOpus(l.pc);
      this.wire(s, l, l.pc.createDataChannel('call'));
      await l.pc.setLocalDescription(await l.pc.createOffer());
      const sdp = outgoingSdp(await gathered(l.pc), s.relayOnly);
      if (this.dead(s, l)) return;
      if (sdp === null || sdp.length > MAX_SDP_CHARS) throw new Error('no sdp to send');
      l.timer = setTimeout(() => this.drop(s, l, 'lost'), LINK_ANSWER_MS);
      await this.signal(peer, { t: 'gcall', g: s.g, kind: 'offer', sid: l.sid, sdp }, false);
    } catch {
      this.drop(s, l, 'lost');
    }
  }

  /** An offer from someone in the call I just came into (or who came in when I did). */
  private async answerTo(s: Live, peer: string, sid: string, offer: string): Promise<void> {
    const old = s.links.get(peer);
    if (this.seen.has(sid)) return; // the same offer again
    this.seen.add(sid);
    // We both offered: one gives way (the lower key's offer stands).
    if (!takeTheirOffer(this.myPub, peer, old)) return;
    const l = this.link(s, peer, sid, false);
    l.pc.ondatachannel = (ev) => this.wire(s, l, ev.channel);
    try {
      await l.pc.setRemoteDescription({ type: 'offer', sdp: offer });
      // After their offer: my track goes into the audio line they opened.
      for (const t of s.mic?.getAudioTracks() ?? []) l.pc.addTrack(t, s.mic!);
      await l.pc.setLocalDescription(await l.pc.createAnswer());
      const sdp = outgoingSdp(await gathered(l.pc), s.relayOnly);
      if (this.dead(s, l)) return;
      if (sdp === null || sdp.length > MAX_SDP_CHARS) throw new Error('no sdp to send');
      await this.signal(peer, { t: 'gcall', g: s.g, kind: 'answer', sid, sdp }, false);
      if (this.dead(s, l) || l.connectedAt) return;
      l.step = 'connecting';
      l.timer = setTimeout(() => this.drop(s, l, 'lost'), CONNECT_MS);
    } catch {
      this.drop(s, l, 'lost');
    }
  }

  private onConnection(s: Live, l: Link, state: RTCPeerConnectionState): void {
    if (this.dead(s, l) || !this.call) return;
    if (state === 'connected') {
      if (l.timer) clearTimeout(l.timer);
      l.timer = null;
      l.connectedAt ||= Date.now();
      l.step = 'connected';
      if (!s.connectedAt) {
        // The first person is there: the call is on.
        this.quiet(s);
        s.connectedAt = l.connectedAt;
        this.call.since = s.connectedAt;
        this.call.state = 'connected';
        s.meter = setInterval(() => void this.measure(s), METER_MS);
      }
      this.publish(s);
    } else if (state === 'disconnected' && l.connectedAt) {
      // Wi-Fi to mobile data, a tunnel: the browser keeps trying for a while.
      l.step = 'reconnecting';
      l.timer ??= setTimeout(() => this.drop(s, l, 'lost'), RECONNECT_MS);
      this.publish(s);
    } else if (state === 'failed') {
      this.drop(s, l, 'lost');
    }
  }

  private wire(s: Live, l: Link, dc: RTCDataChannel): void {
    l.dc = dc;
    dc.onmessage = (ev) => {
      if (this.dead(s, l)) return;
      const f = parseCallFrame(ev.data);
      if (f?.t === 'end') this.drop(s, l, 'left');
      else if (f?.t === 'mute') {
        l.muted = f.on;
        if (f.on) l.speaking = false;
        this.publish(s);
      }
    };
    // Open: they learn that I am muted, if I am (someone who comes in later can't have heard).
    const open = () => {
      if (!this.dead(s, l) && this.call?.muted) this.say(l, { t: 'mute', on: true });
    };
    if (dc.readyState === 'open') open();
    else dc.onopen = open;
    // The channel only closes with the connection: they are gone.
    dc.onclose = () => this.drop(s, l, l.connectedAt ? 'left' : 'lost');
  }

  /** One frame over a connection's data channel; false if it couldn't go. */
  private say(l: Link, f: CallFrame): boolean {
    if (l.dc?.readyState !== 'open') return false;
    try {
      const text = encodeCallFrame(f);
      if (text === null) return false;
      l.dc.send(text);
      return true;
    } catch {
      return false; // the channel just went
    }
  }

  /** Closes one connection. Nothing is decided here about the call. */
  private close(s: Live, l: Link): void {
    if (l.timer) clearTimeout(l.timer);
    l.timer = null;
    const { pc, dc } = l;
    if (dc) {
      dc.onclose = dc.onmessage = dc.onopen = null;
      try {
        dc.close(); // lets a just-sent "end" frame leave before the connection goes
      } catch {
        // already closed
      }
    }
    pc.onconnectionstatechange = pc.ontrack = pc.ondatachannel = null;
    setTimeout(() => pc.close(), 300);
    if (s.links.get(l.peer) === l) s.links.delete(l.peer);
  }

  /**
   * One person is out of my call. `left`: they hung up. `lost`: the
   * connection to them didn't come up, or broke. With nobody left the call is
   * over for me; if the last one hung up, I am the last and tell the group.
   */
  private drop(s: Live, l: Link, why: 'left' | 'lost'): void {
    if (this.dead(s, l)) return;
    this.close(s, l);
    this.publish(s);
    if (s.links.size) return;
    if (s.connectedAt) {
      if (why === 'left') this.tellEnd(s, l.peer);
      return this.finish(s, why === 'left' ? 'ended' : 'lost');
    }
    // Nobody was reached yet. While the wait for the first one runs, someone else may still come.
    if (!s.timer) this.alone(s);
  }

  /** The list and the voices for the call screen, from the connections as they are. */
  private publish(s: Live): void {
    if (this.gone(s)) return;
    const all = [...s.links.values()];
    this.peers = all.map((l) => ({
      pub: l.peer,
      state: l.step === 'connected' ? 'connected' : l.step === 'reconnecting' ? 'reconnecting' : 'connecting',
      muted: l.muted,
      speaking: l.speaking,
    }));
    const voices = all.filter((l) => l.stream).map((l) => ({ pub: l.peer, stream: l.stream! }));
    // Only when a voice came or went: the <audio> elements are left alone otherwise.
    if (voices.length !== this.streams.length || voices.some((v, i) => this.streams[i].pub !== v.pub || this.streams[i].stream !== v.stream)) this.streams = voices;
  }

  // ---------- Who is speaking ----------

  /** The level of the voice that comes in on this connection (0..1), or undefined if the browser doesn't say. */
  private async levelOf(l: Link): Promise<number | undefined> {
    const rx = l.pc.getReceivers().find((r) => r.track.kind === 'audio');
    if (!rx) return undefined;
    // Cheap where the browser has it (nothing heard lately: silence); the statistics else.
    if (typeof rx.getSynchronizationSources === 'function') {
      const src = rx.getSynchronizationSources();
      if (!src.length) return 0;
      if (typeof src[0].audioLevel === 'number') return src[0].audioLevel;
    }
    const all: Record<string, unknown>[] = [];
    (await rx.getStats()).forEach((r: Record<string, unknown>) => all.push(r));
    return statsLevel(all, 'inbound-rtp');
  }

  private async measure(s: Live): Promise<void> {
    if (this.gone(s) || (typeof document !== 'undefined' && document.hidden)) return; // nobody is looking
    const tick = ++s.ticks;
    let changed = false;
    for (const l of [...s.links.values()]) {
      if (l.step !== 'connected') continue;
      try {
        l.loud = loudAt(l.loud, await this.levelOf(l), Date.now());
      } catch {
        // no level this time
      }
      const on = !l.muted && isSpeaking(l.loud, Date.now());
      if (on !== l.speaking) {
        l.speaking = on;
        changed = true;
      }
    }
    if (this.gone(s)) return;
    if (changed) this.publish(s);
    // My own voice, half as often: from any connection that sends it.
    if (tick % 2) return;
    const tx = [...s.links.values()].find((l) => l.step === 'connected')?.pc.getSenders().find((x) => x.track?.kind === 'audio');
    try {
      const all: Record<string, unknown>[] = [];
      (await tx?.getStats())?.forEach((r: Record<string, unknown>) => all.push(r));
      s.loud = loudAt(s.loud, statsLevel(all, 'media-source'), Date.now());
    } catch {
      // no level this time
    }
    if (!this.gone(s)) this.speaking = !this.call?.muted && isSpeaking(s.loud, Date.now());
  }

  // ---------- Signaling from the others ----------

  /**
   * A group call payload from a member of the group, or from another device
   * of mine (batch.ts checked that). `age`: how long ago the server took it.
   * `late`: too old to act on (only `ring` and `end` are passed on late).
   */
  onSignal(from: string, p: GroupCallPayload, age = 0, late = false): void {
    const g = p.g;
    const s = this.cur?.g === g ? this.cur : null;
    const state = s ? this.call?.state : undefined;
    if (from === this.myPub) {
      // Another device of mine answered or declined: this one stops ringing.
      if (!late && s && state === 'ringing' && !s.accepted && (p.kind === 'join' || p.kind === 'leave')) this.finish(s, null);
      return;
    }
    if (!this.members(g)?.includes(from)) return;
    if (p.kind === 'ring') {
      if (this.seen.has(p.sid) || !callSupported()) return;
      this.seen.add(p.sid);
      if (this.seen.size > 200) this.seen.clear();
      this.live[g] ??= Date.now() - age;
      // I am in this group's call (we both started one, or they didn't know of it): they come into mine.
      if (s) return void (!late && s.ready && this.offerTo(s, from));
      // It rang while this device was away, or while another call was on here: a missed call (it can still be joined).
      if (late || this.cur || this.busy()) return this.note(g, { kind: 'missed', secs: 0 });
      this.ring(g, p.sid, from, ringLeft(age));
      return;
    }
    if (p.kind === 'end') {
      if (!s) return void delete this.live[g];
      if (late) return;
      if (state === 'ringing' && !s.accepted) {
        // The call ended while it was still ringing here.
        delete this.live[g];
        return this.finish(s, 'missed');
      }
      const l = s.links.get(from);
      if (l) this.drop(s, l, 'left');
      // I came to a call that was just ending. (Not if I rang: that is a new call, theirs was an old one.)
      else if (!s.ring && !s.links.size) {
        delete this.live[g];
        this.finish(s, 'over');
      }
      return;
    }
    if (late) return;
    if (p.kind === 'join') {
      this.live[g] ??= Date.now();
      if (s?.ready) void this.offerTo(s, from);
    } else if (p.kind === 'offer') {
      if (s?.ready) void this.answerTo(s, from, p.sid, p.sdp);
    } else if (p.kind === 'answer') {
      const l = s?.links.get(from);
      if (!s || !l || !l.out || l.sid !== p.sid || l.step !== 'offering') return;
      if (l.timer) clearTimeout(l.timer);
      l.timer = setTimeout(() => this.drop(s, l, 'lost'), CONNECT_MS);
      l.step = 'connecting';
      l.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp }).catch(() => this.drop(s, l, 'lost'));
    } else if (p.kind === 'leave') {
      const l = s?.links.get(from);
      if (s && l) this.drop(s, l, 'left');
    }
  }

  /** A group call rings here for `ms`. Nothing is set up, and the microphone is not asked for, before Accept. */
  private ring(g: string, sid: string, by: string, ms: number): void {
    const s = this.begin(g, sid, 'ringing', by);
    s.timer = setTimeout(() => this.finish(s, 'missed'), ms);
    s.stopRing = startRing('in');
    this.onRing?.(g, by);
  }

  // ---------- Leaving ----------

  /** Leaves the call (or stops one that rings here). It goes on for the others while two of them are left. */
  end(): void {
    if (this.fakeG) return this.endPretend();
    const s = this.cur;
    if (!s) return;
    if (this.call?.state === 'ringing' && !s.accepted) return this.decline();
    // Over each connection's channel if it is there, else by signaling.
    for (const l of s.links.values()) if (!this.say(l, { t: 'end' })) this.tell(l.peer, s, 'leave');
    // I rang and nobody came: their devices stop ringing.
    if (s.ring && s.ready && !s.links.size && !s.connectedAt) this.tellEnd(s);
    // With one other person in it, the call ends with me (they say so to the rest).
    else if (s.links.size <= 1 && s.ready) delete this.live[s.g];
    this.finish(s, s.connectedAt ? 'ended' : null);
  }

  /** I am out of this group, or it is gone: its call ends here and is forgotten. */
  forget(g: string): void {
    if (this.cur?.g === g) this.end();
    delete this.live[g];
  }

  /** Tears the call down on this device: microphone off, every connection closed. `note`: what the group's chat says about it. */
  private finish(s: Live, note: CallNoteKind | null): void {
    if (this.gone(s)) return;
    this.cur = null;
    this.quiet(s);
    if (s.meter) clearInterval(s.meter);
    s.meter = null;
    stopMic(s.mic);
    for (const l of [...s.links.values()]) this.close(s, l);
    this.peers = [];
    this.streams = [];
    this.speaking = false;
    this.call = null;
    this.small = false;
    this.error = '';
    if (note) this.note(s.g, { kind: note, secs: s.connectedAt ? Math.round((Date.now() - s.connectedAt) / 1000) : 0 });
  }
}
