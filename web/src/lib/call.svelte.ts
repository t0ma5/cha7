// Voice calls. A call is a WebRTC audio
// connection straight between the two browsers, set up like a P2P chat (see
// p2p.svelte.ts): two sealed, signed envelopes carry the whole SDP (`call`,
// `callanswer`; no trickle ICE). The DTLS fingerprint is inside those
// envelopes, so the audio (DTLS-SRTP) is authenticated and encrypted end to
// end and needs no layer of its own. STUN finds a direct path; where there is
// none, Cloudflare TURN relays the encrypted audio. "Relay only" applies here
// too. Nothing is stored: how a call ended is a line on screen.
//
// Phase 2: the offer is sent marked as a call, so the other side's devices
// that aren't open get a push that says only "Incoming call". Tapped, the
// app opens, receives the waiting offer like any message, and rings for what
// is left of CALL_RING_MS (counted from when the server took the offer).
//
// One call at a time. A P2P chat can be open next to it (its own connection).

import { CALL_ANSWER_GRACE_MS, CALL_MIN_RING_MS, CALL_RING_MS, MAX_SDP_CHARS, randomBytes, toB64url, type P2pPayload } from '@cha7/shared';
import { encodeFrame, parseFrame } from './p2pwire.ts';
import { CONNECT_MS, gathered, newPeer, outgoingSdp, rtcSupported, waitRelays } from './rtc.ts';
import { startRing } from './ring.ts';

/**
 * calling: my call is out, nobody answered yet. ringing: they are calling me.
 * connecting: answered, finding a path. reconnecting: the path dropped; the
 * browser is trying to get it back.
 */
export type CallState = 'calling' | 'ringing' | 'connecting' | 'connected' | 'reconnecting';
/** Why the last call with someone ended (shown once in the normal chat, never stored). */
export type CallNoteKind = 'missed' | 'declined' | 'noanswer' | 'ended' | 'failed' | 'lost' | 'nosend' | 'norelay' | 'nomic';
export interface CallNote {
  kind: CallNoteKind;
  /** Seconds talked (0 if it never connected). */
  secs: number;
}

/**
 * The caller waits for an answer a little longer than the call can ring on
 * the other side (CALL_RING_MS from the moment the offer was sent): an answer
 * tapped at the last second still has to gather and arrive.
 */
const ANSWER_MS = CALL_RING_MS + CALL_ANSWER_GRACE_MS;
/** A dropped path gets this long to come back before the call ends. */
const RECONNECT_MS = 20_000;
/**
 * From Accept (microphone open) to the answer being sent: relay credentials
 * (up to 10 s with relay only), gathering addresses (GATHER_MS) and the send.
 */
const SETUP_MS = 30_000;

interface Live {
  peer: string;
  sid: string;
  /** I am the caller. */
  out: boolean;
  /** null while their call rings here (nothing is set up before Accept). */
  pc: RTCPeerConnection | null;
  /** A small channel next to the audio: "end" arrives at once, even with the server away. */
  dc: RTCDataChannel | null;
  mic: MediaStream | null;
  /** Their offer, kept until Accept. */
  offer: string;
  /** Accept was tapped (the mic prompt may still be open). */
  accepted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  stopRing: (() => void) | null;
  /** When the audio first connected (0: never). */
  connectedAt: number;
}

export const callSupported = (): boolean => rtcSupported() && typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

/** The microphone, cleaned up by the browser (echo, noise, level); the browser asks the first time. Throws with a reason the user can read. */
async function openMic(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    const name = (e as DOMException)?.name;
    throw new Error(
      name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Microphone blocked. Allow it for this site in the browser settings.'
        : name === 'NotReadableError'
          ? 'The microphone is in use by another app.'
          : 'No microphone found.',
    );
  }
}

const stopMic = (m: MediaStream | null) =>
  m?.getTracks().forEach((t) => {
    t.onmute = t.onunmute = t.onended = null;
    t.stop();
  });

const MIC_PAUSED = "Your microphone is paused by this device: they can't hear you right now.";
const MIC_GONE = "Your microphone was turned off by this device: they can't hear you. End the call and call again.";

/** Opus only: every browser has it, and the SDP stays small enough for one envelope. */
function preferOpus(pc: RTCPeerConnection): void {
  try {
    const opus = RTCRtpReceiver.getCapabilities('audio')?.codecs.filter((c) => c.mimeType.toLowerCase() === 'audio/opus') ?? [];
    if (!opus.length) return;
    for (const t of pc.getTransceivers()) t.setCodecPreferences?.(opus);
  } catch {
    // an older browser: its full codec list goes out
  }
}

export class Calls {
  /** The one call (ringing, being set up or running), or null. */
  call = $state<{ peer: string; sid: string; out: boolean; state: CallState; since: number; muted: boolean } | null>(null);
  /** The other side's audio, for the page's <audio> element. */
  remote = $state.raw<MediaStream | null>(null);
  notes = $state<Record<string, CallNote>>({});
  /** A problem to show on the call screen (microphone blocked, already in a call). */
  error = $state('');
  /** The call screen is folded to a bar, so the chats can be used during a call. */
  small = $state(false);
  /** Set by the app: a call started ringing (for a pop-up while the tab is hidden). */
  onRing: ((peer: string) => void) | null = null;

  private cur: Live | null = null;
  /** Session ids I closed lately: a late answer to one gets an `end`, so the other side stops waiting. */
  private closed = new Set<string>();
  /** Session ids already handled: a replayed call doesn't ring again. */
  private seen = new Set<string>();
  /** Calls noted as missed because their offer came late, by session id: the caller's key. */
  private lateMissed = new Map<string, string>();

  constructor(
    private myPub: string,
    /** Sends one signaling payload now, as a normal sealed envelope. No outbox: a late call is useless. */
    private signal: (peer: string, p: P2pPayload) => Promise<void>,
    /** TURN servers (short-lived credentials from the server), or [] for STUN only. */
    private relays: (fresh: boolean) => Promise<RTCIceServer[]>,
    /** The P2P "relay only" setting: my IP addresses never reach the contact. */
    private relayOnly: () => boolean,
  ) {
    // Closing or reloading the app ends the call. Being hidden does not: a
    // call goes on in the background for as long as the browser lets it.
    if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide);
  }

  dispose(): void {
    this.end();
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide);
  }

  private onPageHide = () => this.end();

  private tell(peer: string, kind: 'decline' | 'end' | 'taken', sid: string): void {
    void this.signal(peer, { t: 'p2p', kind, sid }).catch(() => {});
  }

  // ---------- Calling and answering ----------

  /** Calls `peer`. Asks for the microphone first; nothing is sent without it. */
  async start(peer: string): Promise<void> {
    this.error = '';
    if (this.cur) {
      this.small = false; // show the call there is
      if (this.cur.peer !== peer) this.error = "You're already in a call. End it first.";
      else if (!this.cur.out && !this.cur.accepted) return this.accept(); // they are ringing me: answer
      return;
    }
    if (!callSupported()) return void (this.notes[peer] = { kind: 'nomic', secs: 0 });
    const s = this.begin(peer, toB64url(randomBytes(16)), true, 'calling');
    try {
      const mic = await openMic();
      if (this.gone(s)) return stopMic(mic); // ended (or their call won) while the prompt was open
      s.mic = mic;
    } catch {
      return this.finish(s, 'nomic');
    }
    this.watchMic(s);
    const relayOnly = this.relayOnly();
    const ice = await waitRelays(this.relays, relayOnly);
    // Ended, blocked or logged out meanwhile: don't send my addresses.
    if (this.gone(s)) return;
    if (relayOnly && !ice.length) return this.finish(s, 'norelay');
    const pc = this.connect(s, ice, relayOnly);
    for (const t of s.mic.getAudioTracks()) pc.addTrack(t, s.mic);
    preferOpus(pc);
    this.wire(s, pc.createDataChannel('call'));
    try {
      await pc.setLocalDescription(await pc.createOffer());
      const sdp = outgoingSdp(await gathered(pc), relayOnly);
      if (this.gone(s)) return;
      if (sdp === null) return this.finish(s, 'norelay'); // relay only, but no relay address came
      if (sdp.length > MAX_SDP_CHARS) throw new Error('sdp too big'); // the other side would drop it
      s.timer = setTimeout(() => this.giveUp(s), ANSWER_MS);
      await this.signal(peer, { t: 'p2p', kind: 'call', sid: s.sid, sdp });
      if (!this.gone(s) && this.call?.state === 'calling') s.stopRing = startRing('out');
    } catch {
      this.finish(s, 'nosend');
    }
  }

  /**
   * The device can take the microphone away in the middle of a call (iPhone:
   * a phone call, Siri, sometimes the app put aside). The call goes on, but
   * they hear nothing: the call screen says so, until the microphone is back.
   */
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

  /** Nobody answered: their devices stop ringing (and show a missed call). */
  private giveUp(s: Live): void {
    if (this.gone(s)) return;
    this.tell(s.peer, 'end', s.sid);
    this.finish(s, 'noanswer');
  }

  /** Answers the call that is ringing. Asks for the microphone; if it is refused the call keeps ringing. */
  async accept(): Promise<void> {
    const s = this.cur;
    if (!s || s.out || s.accepted) return;
    this.error = '';
    s.accepted = true;
    s.stopRing?.();
    s.stopRing = null;
    if (this.call) this.call.state = 'connecting';
    try {
      const mic = await openMic();
      if (this.gone(s)) return stopMic(mic); // they hung up while the prompt was open
      s.mic = mic;
    } catch (e) {
      // Back to the ringing screen (silent now) with the reason: Accept can be tried again.
      if (this.gone(s) || !this.call) return;
      s.accepted = false;
      this.call.state = 'ringing';
      this.error = e instanceof Error ? e.message : '';
      return;
    }
    this.watchMic(s);
    this.quiet(s);
    // Getting the answer ready (relay credentials, addresses) has its own limit:
    // the time to connect only counts once the answer is on its way.
    s.timer = setTimeout(() => this.finish(s, 'failed'), SETUP_MS);
    const relayOnly = this.relayOnly();
    const ice = await waitRelays(this.relays, relayOnly);
    if (this.gone(s)) return;
    if (relayOnly && !ice.length) {
      this.tell(s.peer, 'decline', s.sid);
      return this.finish(s, 'norelay');
    }
    const pc = this.connect(s, ice, relayOnly);
    pc.ondatachannel = (ev) => this.wire(s, ev.channel);
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: s.offer });
      // After their offer: my track goes into the audio line they opened.
      for (const t of s.mic.getAudioTracks()) pc.addTrack(t, s.mic);
      await pc.setLocalDescription(await pc.createAnswer());
      const sdp = outgoingSdp(await gathered(pc), relayOnly);
      if (this.gone(s)) return;
      if (sdp === null) {
        this.tell(s.peer, 'decline', s.sid);
        return this.finish(s, 'norelay');
      }
      if (sdp.length > MAX_SDP_CHARS) throw new Error('sdp too big');
      await this.signal(s.peer, { t: 'p2p', kind: 'callanswer', sid: s.sid, sdp });
      // Both sides have the SDP now (unless the audio is already through: a fast caller).
      if (this.gone(s) || s.connectedAt) return;
      if (s.timer) clearTimeout(s.timer);
      s.timer = setTimeout(() => this.finish(s, 'failed'), CONNECT_MS);
    } catch {
      this.finish(s, 'failed');
    }
  }

  /** Declines the call that is ringing. */
  decline(): void {
    const s = this.cur;
    if (!s || s.out || s.pc) return;
    this.tell(s.peer, 'decline', s.sid);
    this.finish(s, null);
  }

  toggleMute(): void {
    const s = this.cur;
    if (!s?.mic || !this.call) return;
    this.call.muted = !this.call.muted;
    for (const t of s.mic.getAudioTracks()) t.enabled = !this.call.muted;
  }

  /** This call is no longer the current one (a method, so a check after an await isn't narrowed away). */
  private gone(s: Live): boolean {
    return this.cur !== s;
  }

  private begin(peer: string, sid: string, out: boolean, state: CallState): Live {
    const s: Live = { peer, sid, out, pc: null, dc: null, mic: null, offer: '', accepted: false, timer: null, stopRing: null, connectedAt: 0 };
    this.cur = s;
    this.seen.add(sid);
    delete this.notes[peer];
    this.small = false;
    this.call = { peer, sid, out, state, since: 0, muted: false };
    return s;
  }

  /** Stops the ring tone and the timer that goes with it. */
  private quiet(s: Live): void {
    s.stopRing?.();
    s.stopRing = null;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
  }

  private connect(s: Live, relays: RTCIceServer[], relayOnly: boolean): RTCPeerConnection {
    const pc = newPeer(relayOnly, relays);
    s.pc = pc;
    pc.ontrack = (ev) => {
      if (!this.gone(s)) this.remote = ev.streams[0] ?? new MediaStream([ev.track]);
    };
    pc.onconnectionstatechange = () => this.onConnection(s, pc.connectionState);
    return pc;
  }

  private onConnection(s: Live, state: RTCPeerConnectionState): void {
    if (this.gone(s) || !this.call) return;
    if (state === 'connected') {
      this.quiet(s);
      s.connectedAt ||= Date.now();
      this.call.since = s.connectedAt;
      this.call.state = 'connected';
    } else if (state === 'disconnected' && s.connectedAt) {
      // Wi-Fi to mobile data, a tunnel: the browser keeps trying for a while.
      this.call.state = 'reconnecting';
      s.timer ??= setTimeout(() => this.finish(s, 'lost'), RECONNECT_MS);
    } else if (state === 'failed') {
      this.finish(s, s.connectedAt ? 'lost' : 'failed');
    }
  }

  private wire(s: Live, dc: RTCDataChannel): void {
    s.dc = dc;
    dc.onmessage = (ev) => {
      if (!this.gone(s) && parseFrame(ev.data)?.t === 'end') this.finish(s, 'ended');
    };
    // The channel only closes with the connection: the other side is gone.
    dc.onclose = () => this.finish(s, s.connectedAt ? 'ended' : 'failed');
  }

  // ---------- Signaling from the other side ----------

  /**
   * A call payload from an accepted contact (the caller checked that). `decline` / `end` of a P2P chat come here too: the session id tells.
   * `age`: how long ago the server took it. `late`: too old to act on (only `call` and `taken` are passed on late).
   */
  onSignal(from: string, p: P2pPayload, age = 0, late = false): void {
    const s = this.cur;
    const mine = !!s && s.peer === from && s.sid === p.sid;
    if (late) {
      // This device was away while it rang (or opened too late from the push): a missed call,
      // unless another device of mine took it (`taken` comes after the offer).
      if (p.kind === 'call' && !this.seen.has(p.sid) && callSupported()) {
        this.seen.add(p.sid);
        if (s?.peer === from) return;
        this.notes[from] = { kind: 'missed', secs: 0 };
        this.lateMissed.set(p.sid, from);
      } else if (p.kind === 'taken' && this.lateMissed.get(p.sid) === from) {
        this.lateMissed.delete(p.sid);
        if (this.notes[from]?.kind === 'missed') delete this.notes[from];
      }
      if (this.lateMissed.size > 50) this.lateMissed.clear();
      return;
    }
    if (p.kind === 'call') {
      if (this.seen.has(p.sid) || !callSupported()) return;
      this.seen.add(p.sid);
      /** What is left of the ringing time (the offer may have waited for this app to open). */
      const left = Math.max(CALL_MIN_RING_MS, CALL_RING_MS - age);
      if (s && s.peer === from && s.out && this.call?.state === 'calling') {
        // Both called at once. The lower key's call stands; the other side answers it.
        if (this.myPub < from) return;
        this.tell(from, 'end', s.sid); // my call is off: their other devices stop ringing
        this.finish(s, null);
        this.ring(from, p.sid, p.sdp, false, left);
        void this.accept();
        return;
      }
      if (s) {
        // Already in a call (or one is ringing): this one is missed.
        this.tell(from, 'decline', p.sid);
        if (s.peer !== from) this.notes[from] = { kind: 'missed', secs: 0 };
        return;
      }
      this.ring(from, p.sid, p.sdp, true, left);
      return;
    }
    if (p.kind === 'callanswer') {
      if (s && mine && s.out && s.pc && this.call?.state === 'calling') {
        // The first answer wins; another device of theirs answering later is ignored.
        this.quiet(s);
        s.timer = setTimeout(() => this.finish(s, 'failed'), CONNECT_MS);
        this.call.state = 'connecting';
        s.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp }).catch(() => this.finish(s, 'failed'));
        this.tell(from, 'taken', s.sid); // their other devices stop ringing
      } else if (this.closed.delete(p.sid)) {
        // They answered a call I already ended: tell them, so they don't wait 20 s.
        this.tell(from, 'end', p.sid);
      }
      return;
    }
    if (!s || !mine) return;
    if (p.kind === 'taken') {
      // Answered on another device of mine: stop ringing here. (Not if I tapped Accept too: then the 20 s decide.)
      if (!s.out && !s.accepted) this.finish(s, null);
    } else if (p.kind === 'decline') {
      if (!s.out || this.call?.state !== 'calling') return;
      this.tell(from, 'end', s.sid); // their other devices stop ringing
      this.finish(s, 'declined');
    } else if (p.kind === 'end') {
      // They hung up. While it was still ringing here, that is a missed call.
      this.finish(s, !s.out && !s.pc ? 'missed' : s.connectedAt ? 'ended' : null);
    }
  }

  /** Their call rings here for `ms` (until the offer is CALL_RING_MS old). Nothing is set up, and the microphone is not asked for, before Accept. */
  private ring(from: string, sid: string, sdp: string, loud: boolean, ms: number): void {
    const s = this.begin(from, sid, false, 'ringing');
    s.offer = sdp;
    s.timer = setTimeout(() => this.finish(s, 'missed'), ms);
    if (!loud) return;
    s.stopRing = startRing('in');
    this.onRing?.(from);
  }

  // ---------- Ending ----------

  /** Ends the call for both sides (or declines one that is ringing). */
  end(): void {
    const s = this.cur;
    if (!s) return;
    if (!s.out && !s.pc && !s.accepted) return this.decline();
    let told = false;
    if (s.dc?.readyState === 'open') {
      try {
        s.dc.send(encodeFrame({ t: 'end' })!);
        told = true;
      } catch {
        // channel just went: signaling below
      }
    }
    if (!told) this.tell(s.peer, 'end', s.sid);
    this.finish(s, s.connectedAt ? 'ended' : null);
  }

  /** Tears the call down: microphone off, connection closed. `note`: what the normal chat says about it. */
  private finish(s: Live, note: CallNoteKind | null): void {
    if (this.gone(s)) return;
    this.cur = null;
    this.quiet(s);
    this.closed.add(s.sid);
    if (this.closed.size > 20) this.closed.delete(this.closed.values().next().value!);
    if (this.seen.size > 200) this.seen.clear();
    stopMic(s.mic);
    const { pc, dc } = s;
    if (dc) {
      dc.onclose = dc.onmessage = null;
      try {
        dc.close(); // lets a just-sent "end" frame leave before the connection goes
      } catch {
        // already closed
      }
    }
    if (pc) {
      pc.onconnectionstatechange = pc.ontrack = pc.ondatachannel = null;
      setTimeout(() => pc.close(), 300);
    }
    this.remote = null;
    this.call = null;
    this.small = false;
    this.error = '';
    if (note) this.notes[s.peer] = { kind: note, secs: s.connectedAt ? Math.round((Date.now() - s.connectedAt) / 1000) : 0 };
  }
}
