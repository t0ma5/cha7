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
// Video: a call always starts as a voice call. Once it is connected, each
// side can turn its camera on and off. The first camera adds a video line to
// the running connection: that offer and answer go over the call's own data
// channel (no server), and when both sides change the call at once the lower
// key gives way (see onSdp). How much is sent is capped, lower through the
// relay (lib/callvideo.ts); with the server's relay allowance for the month
// used up, video only goes over a direct path.
//
// Screen sharing (computers only) uses the same video line: the screen is
// sent in place of the camera, which is off meanwhile and comes back after.
// The other side is told it is a screen, and shows it whole.
//
// One call at a time (a group call counts, see groupcall.svelte.ts). A P2P chat can be open next to it (its own connection).

import { CALL_ANSWER_GRACE_MS, CALL_MIN_RING_MS, CALL_RING_MS, MAX_SDP_CHARS, randomBytes, toB64url, type P2pPayload } from '@cha7/shared';
import { CAMERA_WANTED, SCREEN_WANTED, changeSdp, encodeCallFrame, parseCallFrame, pathRelayed, videoAllowed, videoEncoding, type CallFrame } from './callvideo.ts';
import { CONNECT_MS, gathered, newPeer, outgoingSdp, rtcSupported, waitRelays } from './rtc.ts';
import { startRing } from './ring.ts';
import { parkVoiceRec } from './voicerec.svelte.ts';

/**
 * calling: my call is out, nobody answered yet. ringing: they are calling me.
 * connecting: answered, finding a path. reconnecting: the path dropped; the
 * browser is trying to get it back.
 */
export type CallState = 'calling' | 'ringing' | 'connecting' | 'connected' | 'reconnecting';
/** Why the last call with someone ended (shown once in the normal chat, never stored). */
export type CallNoteKind = 'missed' | 'declined' | 'noanswer' | 'ended' | 'failed' | 'lost' | 'nosend' | 'norelay' | 'nomic' | /** group calls only: I came to a call that had ended */ 'over';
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
/** With my camera on, the path is looked at this often (direct or relayed: the cap follows it). */
const PATH_CHECK_MS = 5_000;
/** The demo's pretend call (see `pretend`): its session id (never a real one: those are random base64url), and how long it "rings". */
const PRETEND_SID = 'demo';
const PRETEND_ANSWER_MS = 3_000;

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
  /** My camera, or my screen while it is shared (null: no video from me). */
  cam: MediaStream | null;
  /** `cam` is my screen. */
  screen: boolean;
  /** The camera that was on when the screen was shared: it comes back when sharing stops (null: none). */
  camBack: MediaTrackConstraints | null;
  /** The line my camera goes out on, once there has been one (kept while the camera is off). */
  camSender: RTCRtpSender | null;
  /** They said their camera is on. */
  peerCam: boolean;
  /** They said it is their screen. */
  peerScreen: boolean;
  /** Changing the running connection: my offer is being made / their answer is being set (see onSdp). */
  makingOffer: boolean;
  answerPending: boolean;
  /** The path goes through a relay (null: not known). */
  relayed: boolean | null;
  pathTimer: ReturnType<typeof setInterval> | null;
}

export const callSupported = (): boolean => rtcSupported() && typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

/**
 * Can this device share its screen? Only where the browser has
 * getDisplayMedia, and never on a phone or tablet: some of their browsers
 * have the function but can't do it. (An iPad says it is a Mac: the touch
 * points tell.)
 */
export function screenSupported(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.getDisplayMedia !== 'function') return false;
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) return false;
  return !(/Mac/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

/** The microphone, cleaned up by the browser (echo, noise, level); the browser asks the first time. Throws with a reason the user can read. */
export async function openMic(): Promise<MediaStream> {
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

export const stopMic = (m: MediaStream | null) =>
  m?.getTracks().forEach((t) => {
    t.onmute = t.onunmute = t.onended = null;
    t.stop();
  });
/** The same for a camera: its light goes out. */
const stopCam = stopMic;

/** The camera, at the size the call sends. Throws with a reason the user can read. */
async function openCam(which: MediaTrackConstraints): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ video: { ...CAMERA_WANTED, ...which } });
  } catch (e) {
    const name = (e as DOMException)?.name;
    throw new Error(
      name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Camera blocked. Allow it for this site in the browser settings.'
        : name === 'NotReadableError'
          ? 'The camera is in use by another app.'
          : 'No camera found.',
    );
  }
}

/** The same camera again (after a shared screen). */
const sameCam = (was: MediaTrackSettings): MediaTrackConstraints =>
  was.deviceId ? { deviceId: { exact: was.deviceId } } : { facingMode: was.facingMode === 'environment' ? 'environment' : 'user' };

const CAM_GONE = 'Your camera was turned off by this device.';
const CAM_NOT_BACK = "Screen sharing stopped. The camera didn't come back on.";
const NO_SCREEN = "Couldn't share the screen.";
const CAM_NO_SWITCH = "Couldn't switch the camera.";
const RELAY_FULL = "Video is off: this server's relay allowance for the month is used up.";

const MIC_PAUSED = "Your microphone is paused by this device: they can't hear you right now.";
const MIC_GONE = "Your microphone was turned off by this device: they can't hear you. End the call and call again.";

/** Opus only: every browser has it, and the SDP stays small enough for one envelope. */
export function preferOpus(pc: RTCPeerConnection): void {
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
  /** Their camera, for the call screen's <video> (null: off, show the avatar). */
  video = $state.raw<MediaStream | null>(null);
  /** What they send is their screen, not a camera. */
  videoScreen = $state(false);
  /** My camera or my shared screen, for the small preview (null: off). */
  preview = $state.raw<MediaStream | null>(null);
  /** I am sharing my screen (`preview` shows it). */
  sharing = $state(false);
  /** The preview is shown mirrored (not the back camera). */
  mirror = $state(true);
  /** Cameras on this device (known once the camera was allowed): two or more show the switch button. */
  cams = $state(0);
  /** The camera is being opened or switched. */
  camBusy = $state(false);
  /** The camera can be turned on: the call is connected and its data channel is open. */
  canVideo = $state(false);
  /** A line about the video (camera blocked, relay allowance used up). */
  camNote = $state('');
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
    /** The server's relay allowance for the month is used up (it says so with the TURN credentials). */
    private relayFull: () => boolean = () => false,
    /** A group call is on (or ringing) on this device: one call at a time. */
    private busy: () => boolean = () => false,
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
    if (this.busy()) return;
    if (!callSupported()) return void (this.notes[peer] = { kind: 'nomic', secs: 0 });
    const s = this.begin(peer, toB64url(randomBytes(16)), true, 'calling');
    try {
      // A voice message being recorded stops and is kept in its chat: the call takes the microphone.
      await parkVoiceRec();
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
      // As when calling: a voice message being recorded stops and is kept in its chat.
      await parkVoiceRec();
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

  // ---------- The demo's pretend call ----------

  /** The pretend call's "answer" (null: none waiting). */
  private fake: ReturnType<typeof setTimeout> | null = null;

  /**
   * The demo (/demo) has no WebRTC: a call there only looks like one.
   * "Calling NAME…" for a moment, then a running timer, as if they had
   * answered. No microphone, no sound, nothing sent. Mute and End work on
   * the screen; ending leaves the usual line in the chat.
   */
  pretend(peer: string): void {
    this.error = '';
    if (this.call) {
      this.small = false;
      if (this.call.peer !== peer) this.error = "You're already in a call. End it first.";
      return;
    }
    delete this.notes[peer];
    this.small = false;
    this.call = { peer, sid: PRETEND_SID, out: true, state: 'calling', since: 0, muted: false };
    this.fake = setTimeout(() => {
      this.fake = null;
      if (this.call?.sid !== PRETEND_SID) return;
      this.call.state = 'connected';
      this.call.since = Date.now();
      // Camera (and on a computer screen sharing) show as in a real call; with no connection they do nothing.
      this.canVideo = true;
    }, PRETEND_ANSWER_MS);
  }

  /** Ends the pretend call (the demo's End). */
  private endPretend(): void {
    const c = this.call;
    if (this.fake) clearTimeout(this.fake);
    this.fake = null;
    this.call = null;
    this.canVideo = false;
    this.small = false;
    this.error = '';
    if (c?.since) this.notes[c.peer] = { kind: 'ended', secs: Math.round((Date.now() - c.since) / 1000) };
  }

  toggleMute(): void {
    if (this.call?.sid === PRETEND_SID) return void (this.call.muted = !this.call.muted);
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
    const s: Live = {
      peer, sid, out, pc: null, dc: null, mic: null, offer: '', accepted: false, timer: null, stopRing: null, connectedAt: 0,
      cam: null, screen: false, camBack: null, camSender: null, peerCam: false, peerScreen: false, makingOffer: false, answerPending: false, relayed: null, pathTimer: null,
    };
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
      if (this.gone(s)) return;
      if (ev.track.kind === 'audio') this.remote = ev.streams[0] ?? new MediaStream([ev.track]);
      else this.showVideo(s);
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
      if (this.gone(s)) return;
      const f = parseCallFrame(ev.data);
      if (f?.t === 'end') this.finish(s, 'ended');
      else if (f?.t === 'cam') {
        s.peerCam = f.on;
        s.peerScreen = f.on && !!f.screen;
        this.showVideo(s);
      } else if (f?.t === 'sdp') void this.onSdp(s, f.type, f.sdp);
    };
    // Open: from here the connection can be changed over it (a camera turned on).
    const open = () => {
      const pc = s.pc;
      if (this.gone(s) || !pc) return;
      pc.onnegotiationneeded = () => void this.negotiate(s);
      // A change is through: the cap goes on the (new) video line.
      pc.onsignalingstatechange = () => {
        if (pc.signalingState === 'stable') void this.applyCap(s);
      };
      this.canVideo = true;
    };
    if (dc.readyState === 'open') open();
    else dc.onopen = open;
    // The channel only closes with the connection: the other side is gone.
    dc.onclose = () => this.finish(s, s.connectedAt ? 'ended' : 'failed');
  }

  /** One frame over the call's data channel; false if it couldn't go. */
  private say(s: Live, f: CallFrame): boolean {
    if (s.dc?.readyState !== 'open') return false;
    try {
      const text = encodeCallFrame(f);
      if (text === null) return false;
      s.dc.send(text);
      return true;
    } catch {
      return false; // the channel just went
    }
  }

  // ---------- Video ----------

  /** Turns my camera on or off. The browser asks the first time; refused, the call goes on as it is. */
  async toggleCam(): Promise<void> {
    const s = this.cur;
    if (!s?.pc || !this.canVideo || this.camBusy) return;
    this.camNote = '';
    // While my screen is shared, the button turns the camera on in its place.
    if (s.cam && !s.screen) return this.camOff(s, '');
    this.camBusy = true;
    try {
      // The path first: no camera prompt for video that may not be sent.
      await this.checkPath(s);
      if (this.gone(s)) return;
      if (!videoAllowed(s.relayed, this.relayFull())) return void (this.camNote = RELAY_FULL);
      const cam = await openCam({ facingMode: 'user' });
      if (this.gone(s)) return stopCam(cam); // the call ended while the prompt was open
      await this.useCam(s, cam);
    } catch (e) {
      if (!this.gone(s)) this.camNote = e instanceof Error ? e.message : '';
    } finally {
      this.camBusy = false;
    }
  }

  /**
   * Shares my screen, or stops sharing. The browser asks what to share (a
   * screen, a window, a tab); closing that prompt changes nothing. A camera
   * that is on goes off while the screen is shared and comes back after.
   */
  async toggleScreen(): Promise<void> {
    const s = this.cur;
    if (!s?.pc || !this.canVideo || this.camBusy || !screenSupported()) return;
    this.camNote = '';
    if (s.cam && s.screen) return this.stopScreen(s);
    this.camBusy = true;
    try {
      await this.checkPath(s);
      if (this.gone(s)) return;
      if (!videoAllowed(s.relayed, this.relayFull())) return void (this.camNote = RELAY_FULL);
      let scr: MediaStream;
      try {
        scr = await navigator.mediaDevices.getDisplayMedia(SCREEN_WANTED);
      } catch (e) {
        // The prompt was closed (browsers say NotAllowedError for that too): not an error to show.
        const name = (e as DOMException)?.name;
        if (!this.gone(s) && name !== 'NotAllowedError' && name !== 'AbortError') this.camNote = NO_SCREEN;
        return;
      }
      if (this.gone(s)) return stopCam(scr);
      const track = scr.getVideoTracks()[0];
      // Sharp text over smooth movement: the browser keeps the size and drops pictures first.
      if (track && 'contentHint' in track) track.contentHint = 'detail';
      const was = s.cam && !s.screen ? s.cam.getVideoTracks()[0]?.getSettings() : undefined;
      await this.useCam(s, scr, true);
      if (!this.gone(s) && s.cam === scr && was) s.camBack = sameCam(was);
    } finally {
      this.camBusy = false;
    }
  }

  /** Sharing stops (my button, or the browser's own "Stop sharing"): back to the camera if it was on, else no video. */
  private async stopScreen(s: Live): Promise<void> {
    const scr = s.cam;
    const back = s.camBack;
    if (this.gone(s) || !scr || !s.screen) return;
    if (!back) return this.camOff(s, '');
    // The screen stops being captured at once; the camera takes a moment to open.
    for (const t of scr.getTracks()) {
      t.onended = null;
      t.stop();
    }
    this.camBusy = true;
    try {
      const cam = await openCam(back).catch(() => null);
      if (this.gone(s) || s.cam !== scr) return stopCam(cam); // the call ended, or the camera button was faster
      if (!cam) return this.camOff(s, CAM_NOT_BACK);
      await this.useCam(s, cam);
    } finally {
      this.camBusy = false;
    }
  }

  /**
   * Sends this camera (or, with `screen`, this shared screen): on the video
   * line there is, or (the first time) on a new one, which changes the
   * connection. What was sent before (the other of the two) is stopped.
   */
  private async useCam(s: Live, cam: MediaStream, screen = false): Promise<void> {
    const track = cam.getVideoTracks()[0];
    const pc = s.pc;
    if (!track || !pc) return stopCam(cam);
    const old = s.cam;
    s.cam = cam;
    s.screen = screen;
    s.camBack = null;
    if (old && old !== cam) stopCam(old);
    track.onended = () => {
      if (s.cam !== cam) return;
      if (screen) void this.stopScreen(s);
      else this.camOff(s, CAM_GONE);
    };
    try {
      if (s.camSender) await s.camSender.replaceTrack(track);
      // Their camera came first: this goes into the video line they opened (the browser picks it).
      else s.camSender = pc.addTrack(track, cam);
    } catch {
      if (s.cam === cam) this.camOff(s, screen ? NO_SCREEN : 'The camera could not be added to the call.');
      return;
    }
    if (this.gone(s) || s.cam !== cam) return;
    await this.applyCap(s);
    if (this.gone(s) || s.cam !== cam) return;
    this.mirror = !screen && track.getSettings().facingMode !== 'environment';
    this.preview = cam;
    this.sharing = screen;
    this.say(s, screen ? { t: 'cam', on: true, screen: true } : { t: 'cam', on: true });
    s.pathTimer ??= setInterval(() => void this.watchPath(s), PATH_CHECK_MS);
    void this.countCams(s);
  }

  /** Camera (or shared screen) off: its light goes out, and the other side shows the avatar again. The video line stays for the next time. */
  private camOff(s: Live, note: string): void {
    if (this.gone(s)) return;
    const cam = s.cam;
    s.cam = null;
    s.screen = false;
    s.camBack = null;
    this.sharing = false;
    if (s.pathTimer) clearInterval(s.pathTimer);
    s.pathTimer = null;
    stopCam(cam);
    this.preview = null;
    if (note) this.camNote = note;
    if (!cam) return;
    void s.camSender?.replaceTrack(null).catch(() => {});
    this.say(s, { t: 'cam', on: false });
  }

  /** The other camera: front or back on a phone, the next one on a computer. No change to the connection. */
  async flipCam(): Promise<void> {
    const s = this.cur;
    const old = s?.cam?.getVideoTracks()[0];
    if (!s || !old || s.screen || this.camBusy) return;
    this.camBusy = true;
    this.camNote = '';
    try {
      const now = old.getSettings();
      let want: MediaTrackConstraints;
      if (now.facingMode === 'user' || now.facingMode === 'environment') want = { facingMode: now.facingMode === 'user' ? 'environment' : 'user' };
      else {
        const ids = await this.camIds();
        if (ids.length < 2) return;
        want = { deviceId: { exact: ids[(ids.indexOf(now.deviceId ?? '') + 1) % ids.length] } };
      }
      if (this.gone(s) || !s.cam) return;
      // Phones open one camera at a time: this one closes first.
      old.onended = null;
      old.stop();
      let cam: MediaStream | null = null;
      try {
        cam = await openCam(want);
      } catch {
        // Back to the one it was, if it still opens.
        cam = await openCam(now.deviceId ? { deviceId: { exact: now.deviceId } } : { facingMode: 'user' }).catch(() => null);
        if (!this.gone(s)) this.camNote = CAM_NO_SWITCH;
      }
      if (this.gone(s) || !s.cam) return stopCam(cam); // the call ended, or the camera was turned off meanwhile
      if (!cam) return this.camOff(s, CAM_NO_SWITCH);
      await this.useCam(s, cam);
    } finally {
      this.camBusy = false;
    }
  }

  private async camIds(): Promise<string[]> {
    try {
      return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId).map((d) => d.deviceId);
    } catch {
      return [];
    }
  }

  private async countCams(s: Live): Promise<void> {
    const n = (await this.camIds()).length;
    if (!this.gone(s)) this.cams = n;
  }

  /** Direct or through a relay, from the browser's statistics. */
  private async checkPath(s: Live): Promise<void> {
    const pc = s.pc;
    if (!pc) return;
    try {
      const all: Record<string, unknown>[] = [];
      (await pc.getStats()).forEach((r: Record<string, unknown>) => all.push(r));
      if (!this.gone(s)) s.relayed = pathRelayed(all);
    } catch {
      s.relayed = null;
    }
  }

  /** While my camera is on: the path can change (Wi-Fi to mobile data), and the cap with it. */
  private async watchPath(s: Live): Promise<void> {
    if (this.gone(s) || !s.cam || this.call?.state !== 'connected') return;
    await this.checkPath(s);
    if (this.gone(s) || !s.cam) return;
    if (!videoAllowed(s.relayed, this.relayFull())) return this.camOff(s, RELAY_FULL);
    await this.applyCap(s);
  }

  /** Caps what my camera sends: size, pictures a second and bits a second, lower through a relay. */
  private async applyCap(s: Live): Promise<void> {
    const track = s.cam?.getVideoTracks()[0];
    const sender = s.camSender;
    if (!track || !sender) return;
    const { width, height } = track.getSettings();
    const want = videoEncoding(width, height, s.relayed, s.screen);
    try {
      const p = sender.getParameters();
      if (!p.encodings?.length) p.encodings = [{}];
      const e = p.encodings[0];
      if (e.maxBitrate === want.maxBitrate && e.maxFramerate === want.maxFramerate && e.scaleResolutionDownBy === want.scaleResolutionDownBy) return;
      Object.assign(e, want);
      await sender.setParameters(p);
    } catch {
      // not yet (the video line is still being agreed): set again when it is, and at the next look at the path
    }
  }

  /** Their camera on the call screen: the video they send, while they say the camera is on. */
  private showVideo(s: Live): void {
    const lines = s.peerCam ? (s.pc?.getTransceivers().filter((t) => t.receiver.track.kind === 'video' && t.currentDirection !== 'stopped') ?? []) : [];
    const track = (lines.find((t) => t.currentDirection?.includes('recv')) ?? lines[0])?.receiver.track;
    if (!track) this.video = null;
    else if (this.video?.getVideoTracks()[0] !== track) this.video = new MediaStream([track]);
    this.videoScreen = !!track && s.peerScreen;
  }

  // ---------- Changing the running connection ----------

  /** The browser says the connection needs a new offer (my first camera): it goes over the data channel. */
  private async negotiate(s: Live): Promise<void> {
    const pc = s.pc;
    if (this.gone(s) || !pc || pc.signalingState !== 'stable') return;
    try {
      s.makingOffer = true;
      await pc.setLocalDescription();
      const d = pc.localDescription;
      if (this.gone(s) || d?.type !== 'offer') return;
      this.say(s, { t: 'sdp', type: 'offer', sdp: changeSdp(d.sdp) });
    } catch {
      // nothing was changed: the camera button can be tapped again
    } finally {
      s.makingOffer = false;
    }
  }

  /**
   * Their offer or answer for the running connection. Both can offer at the
   * same moment (both tapped the camera): then the higher key's offer stands.
   * The higher key drops the offer it got; the lower key takes its own offer
   * back (the browser does that when it sets theirs) and answers. Its camera
   * goes into that answer, so one exchange turns both cameras on.
   */
  private async onSdp(s: Live, type: 'offer' | 'answer', sdp: string): Promise<void> {
    const pc = s.pc;
    if (!pc) return;
    try {
      const ready = !s.makingOffer && (pc.signalingState === 'stable' || s.answerPending);
      if (type === 'offer' && !ready && this.myPub > s.peer) return;
      if (type === 'answer' && pc.signalingState !== 'have-local-offer') return; // an answer to nothing
      s.answerPending = type === 'answer';
      await pc.setRemoteDescription({ type, sdp });
      s.answerPending = false;
      if (this.gone(s)) return;
      this.showVideo(s);
      if (type !== 'offer') return;
      await pc.setLocalDescription();
      const d = pc.localDescription;
      if (this.gone(s) || d?.type !== 'answer') return;
      this.say(s, { t: 'sdp', type: 'answer', sdp: changeSdp(d.sdp) });
    } catch {
      s.answerPending = false; // their offer didn't fit: the call goes on as it was
    }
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
      if (s || this.busy()) {
        // Already in a call (or one is ringing): this one is missed.
        this.tell(from, 'decline', p.sid);
        if (s?.peer !== from) this.notes[from] = { kind: 'missed', secs: 0 };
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
    if (this.call?.sid === PRETEND_SID) return this.endPretend();
    const s = this.cur;
    if (!s) return;
    if (!s.out && !s.pc && !s.accepted) return this.decline();
    // Over the channel if it is there, else by signaling.
    if (!this.say(s, { t: 'end' })) this.tell(s.peer, 'end', s.sid);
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
    stopCam(s.cam);
    s.cam = null;
    if (s.pathTimer) clearInterval(s.pathTimer);
    s.pathTimer = null;
    const { pc, dc } = s;
    if (dc) {
      dc.onclose = dc.onmessage = dc.onopen = null;
      try {
        dc.close(); // lets a just-sent "end" frame leave before the connection goes
      } catch {
        // already closed
      }
    }
    if (pc) {
      pc.onconnectionstatechange = pc.ontrack = pc.ondatachannel = pc.onnegotiationneeded = pc.onsignalingstatechange = null;
      setTimeout(() => pc.close(), 300);
    }
    this.remote = null;
    this.video = null;
    this.videoScreen = false;
    this.preview = null;
    this.sharing = false;
    this.canVideo = false;
    this.camNote = '';
    this.call = null;
    this.small = false;
    this.error = '';
    if (note) this.notes[s.peer] = { kind: note, secs: s.connectedAt ? Math.round((Date.now() - s.connectedAt) / 1000) : 0 };
  }
}
