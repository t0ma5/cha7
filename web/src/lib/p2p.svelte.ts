// P2P chat: an optional second chat with a contact that runs straight between
// the two browsers over a WebRTC data channel. Nothing here touches IndexedDB:
// the session, its messages and its files live in memory and are dropped when
// it ends.
//
// Setting up takes two sealed, signed envelopes over the normal send path
// (offer, answer; the whole SDP at once, no trickle ICE). The DTLS fingerprint
// is inside those envelopes, so the channel is authenticated end to end and
// needs no encryption layer of its own. STUN finds a direct path; where there
// is none, Cloudflare TURN relays the (DTLS-encrypted) traffic. Nothing falls
// back to the cha7 server.
//
// Nearby (the near* methods): the same chat with no server at all, for a wifi
// or hotspot without internet. Offer and answer go as QR codes from screen to
// camera (lib/nearwire.ts), with no STUN and no TURN, and nothing is sent to
// the cha7 server at any point.

import { MAX_SDP_CHARS, MAX_SNIPPET_CHARS, MSG_ID_RE, P2P_SIGNAL_TTL_MS, randomBytes, reactionOf, toB64url, type P2pPayload, type Reaction } from '@cha7/shared';
import {
  FileAssembler,
  P2P_CHUNK_BYTES,
  P2P_FILE_MIME,
  P2P_MAX_FILE_BYTES,
  cleanFileName,
  encodeFrame,
  parseFrame,
  type P2pFileHead,
  type P2pFileKind,
} from './p2pwire.ts';
import { CONNECT_MS, gathered, newPeer, outgoingSdp, rtcSupported, waitRelays } from './rtc.ts';
import { nearKind, nearToSdp, openNear, sdpToNear, sealNear, type NearDesc } from './nearwire.ts';
import { warmCamera } from './qrscan.ts';
import { PhotoError, audioDuration, isImageFile, normalizeAudioMime, prepareGif, prepareImage } from './media.ts';
import { imageSize, tooManyPixels } from './imagesize.ts';
import { convertVideo } from './transcode.ts';
import { looksLikeVideo } from './videoplan.ts';

/** A photo, audio or other file in a P2P chat. Held in memory as an object URL, never stored. */
export interface P2pFile {
  kind: P2pFileKind;
  mime: string;
  size: number;
  name: string;
  w?: number;
  h?: number;
  dur?: number;
  /** A recorded voice note's waveform (see waveOf in lib/recorder.ts). */
  wave?: string;
  /** Bytes sent or received so far. */
  done: number;
  /** The whole file (mine: at once; theirs: when the last byte is in). */
  url: string | null;
  /** The transfer broke off. */
  failed?: true;
  /** Dropped to free memory (many big files in one chat). */
  gone?: true;
}

/**
 * The message a reply quotes. Only its id travels: each side makes the quote
 * from its own copy of that message, and keeps it, so it still shows when the
 * message itself has fallen off the list.
 */
export interface P2pQuote {
  id: string;
  /** I wrote the quoted message. */
  out: boolean;
  kind: 'text' | P2pFileKind;
  /** First characters of the text; a file: its name. */
  snippet: string;
}

export interface P2pMessage {
  id: string;
  out: boolean;
  /** '' for a file. */
  text: string;
  ts: number;
  file?: P2pFile;
  reply?: P2pQuote;
  /** Mine: the other side said it arrived (a file: all of it). */
  acked?: true;
  /** One reaction each, as in the normal chat. */
  reactMe?: Reaction;
  reactThem?: Reaction;
}

/** The quote of a message, as a reply to it shows it. */
export function p2pQuote(m: P2pMessage): P2pQuote {
  const f = m.file;
  const snippet = f ? (f.kind === 'image' ? 'Photo' : f.kind === 'video' ? 'Video' : f.name) : m.text;
  return { id: m.id, out: m.out, kind: f?.kind ?? 'text', snippet: snippet.slice(0, MAX_SNIPPET_CHARS) };
}

/** calling: my offer is out, nobody joined yet. connecting: both sides are finding a path. */
export type P2pState = 'calling' | 'connecting' | 'connected';
/** Why the last P2P chat with someone ended (shown once in the normal chat, never stored). */
export type P2pNote = 'ended' | 'declined' | 'noanswer' | 'failed' | 'nosend' | 'norelay' | 'nearfailed';
/** What a scanned code is, for the chat with one contact (see `P2p.nearCheck`). */
export type NearScan = 'offer' | 'answer' | 'other' | 'forged' | 'stale';

/** Hidden for longer than this ends the chat (phones freeze background pages anyway). */
const HIDDEN_MS = 60_000;
/** Messages kept in memory; older ones fall off. */
const MAX_MESSAGES = 2_000;
/** Files kept in memory, both ways together; past this the oldest are let go ("no longer here"). */
const MAX_HELD_BYTES = 250 * 1024 * 1024;
/** Sending a file: stop handing bytes to the channel above this much waiting, go on below the low mark. */
const SEND_HIGH_BYTES = 1024 * 1024;
const SEND_LOW_BYTES = 256 * 1024;
/** Nearby: a code on screen waits this long to be scanned. */
const NEAR_WAIT_MS = 5 * 60_000;
/** Nearby: there are only local addresses to find, which takes no time. */
const NEAR_GATHER_MS = 2_000;
const NEAR_NO_NETWORK = 'No local network found. Join the same wifi or hotspot as the other device, then try again.';

interface Live {
  peer: string;
  sid: string;
  offerer: boolean;
  /**
   * Nearby: set up by QR codes, and nothing ever goes to the server. `mine`:
   * my offer's code as bytes (the answer must be the answer to it). `offer`
   * and `from`: their offer, which I answer, and its code as bytes.
   */
  near?: { mine?: Uint8Array; offer?: NearDesc; from?: Uint8Array };
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** Message ids already shown (a repeated frame is ignored). */
  ids: Set<string>;
  /** The file arriving now, and its message on screen. Binary frames go here. */
  incoming: { asm: FileAssembler; msg: P2pMessage } | null;
  /** My files go out one after another. */
  sending: Promise<void>;
}

export const p2pSupported = rtcSupported;

/** Resolves when the channel has sent most of what was waiting (or closed, or a second passed: then the caller looks again). */
function drained(dc: RTCDataChannel): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      dc.removeEventListener('bufferedamountlow', done);
      dc.removeEventListener('close', done);
      resolve();
    };
    const timer = setTimeout(done, 1000);
    dc.addEventListener('bufferedamountlow', done);
    dc.addEventListener('close', done);
  });
}

/**
 * What goes over the channel for a picked file. Photos are shrunk and
 * re-encoded (which drops metadata like GPS); a video is re-encoded to fit
 * (lib/transcode.ts) and goes as a video the other side can play; audio of a
 * known type goes as it is; anything else goes as a plain file that is only
 * ever saved, never shown: also a video this browser can't re-encode (as
 * videos always did here before). A picture the browser can't read is not
 * sent: this throws with a line for the screen.
 */
async function prepareFile(file: Blob, name: string, dur?: number): Promise<{ head: Omit<P2pFileHead, 't' | 'id' | 're'>; data: Blob }> {
  if (file.size === 0) throw new Error('That file is empty.');
  // An animated GIF goes as it is (it would lose its movement re-encoded); see lib/media.ts.
  const gif = await prepareGif(file, P2P_MAX_FILE_BYTES);
  if (gif) return { head: { kind: 'image', mime: gif.mime, size: gif.data.size, name: 'photo.gif', w: gif.w, h: gif.h }, data: gif.data };
  if (file instanceof File ? isImageFile(file) : file.type.startsWith('image/')) {
    try {
      const img = await prepareImage(file);
      const ext = img.mime === 'image/jpeg' ? 'jpg' : img.mime.slice(6);
      return { head: { kind: 'image', mime: img.mime, size: img.data.size, name: `photo.${ext}`, w: img.w, h: img.h }, data: img.data };
    } catch (e) {
      if (e instanceof PhotoError && e.code === 'huge') throw e;
      // The file as it is may say where and when it was taken: never sent unasked. The normal chat asks.
      throw new Error("This browser can't read that picture, so it was not sent. In the normal chat you can send it as a file.");
    }
  }
  if (looksLikeVideo(file.type, name)) {
    try {
      const v = await convertVideo(file, P2P_MAX_FILE_BYTES);
      return { head: { kind: 'video', mime: v.mime, size: v.data.size, name: v.mime === 'video/mp4' ? 'video.mp4' : 'video.webm', w: v.w, h: v.h, dur: v.dur }, data: v.data };
    } catch {
      // Never as a video without re-encoding: as a plain file below, if it fits.
    }
  }
  if (file.size > P2P_MAX_FILE_BYTES) throw new Error('File is over 25 MB.');
  const audio = normalizeAudioMime(file.type);
  if (audio) {
    const secs = dur ?? (await audioDuration(file));
    return { head: { kind: 'audio', mime: audio, size: file.size, name: cleanFileName(name || 'audio'), dur: secs }, data: file };
  }
  return { head: { kind: 'file', mime: P2P_FILE_MIME, size: file.size, name: cleanFileName(name) }, data: file };
}

export class P2p {
  /** The one open (or opening) P2P chat, or null. */
  session = $state<{
    peer: string;
    sid: string;
    state: P2pState;
    /** Nearby. `code`: what my QR code holds now; '' while there is none to show (being made, or already scanned). */
    near?: { code: string };
  } | null>(null);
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
    /** Nearby: the key my account shares with this contact's (lib/nearwire.ts), or null. */
    private nearKey: (peer: string) => Uint8Array | null = () => null,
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
      const sdp = this.outgoing(await gathered(s.pc));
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
      const sdp = this.outgoing(await gathered(s.pc));
      if (this.cur !== s) return;
      if (sdp === null) return this.finish(s, 'norelay');
      if (sdp.length > MAX_SDP_CHARS) throw new Error('sdp too big');
      await this.signal(peer, { t: 'p2p', kind: 'answer', sid: s.sid, sdp });
    } catch {
      this.finish(s, 'failed');
    }
  }

  private iceServers(): Promise<RTCIceServer[]> {
    return waitRelays(this.relays, this.relayOnly);
  }

  private outgoing(sdp: string): string | null {
    return outgoingSdp(sdp, this.relayOnly);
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

  /** `near`: a Nearby chat, which uses no server of any kind (so only addresses on this network are found). */
  private open(peer: string, sid: string, offerer: boolean, relays: RTCIceServer[], near = false): Live {
    const pc = near ? new RTCPeerConnection({ iceServers: [] }) : newPeer(this.relayOnly, relays);
    const s: Live = { peer, sid, offerer, pc, dc: null, timer: null, ids: new Set(), incoming: null, sending: Promise.resolve(), ...(near ? { near: {} } : {}) };
    this.watch(s);
    this.cur = s;
    this.seen.add(sid);
    this.clearMessages();
    delete this.notes[peer];
    this.session = { peer, sid, state: offerer ? 'calling' : 'connecting', ...(near ? { near: { code: '' } } : {}) };
    return s;
  }

  private watch(s: Live): void {
    const pc = s.pc;
    pc.onconnectionstatechange = () => {
      if (pc.connectionState !== 'failed' || s.pc !== pc) return;
      if (this.session?.state === 'connected') return this.finish(s, 'ended');
      // Nearby, my answer is still waiting to be scanned: see nearAnswer.
      if (s.near?.offer) return void this.nearAnswer(s, true);
      this.finish(s, s.near ? 'nearfailed' : 'failed');
    };
  }

  private wire(s: Live, dc: RTCDataChannel): void {
    s.dc = dc;
    dc.binaryType = 'arraybuffer'; // file bytes (Firefox would hand over Blobs)
    dc.bufferedAmountLowThreshold = SEND_LOW_BYTES;
    const opened = () => {
      if (this.cur !== s || !this.session) return;
      if (s.timer) clearTimeout(s.timer);
      s.timer = null;
      this.session.state = 'connected';
    };
    dc.onopen = opened;
    dc.onclose = () => this.finish(s, this.session?.state === 'connected' ? 'ended' : s.near ? 'nearfailed' : 'failed');
    dc.onmessage = (ev) => this.onFrame(s, ev.data);
    if (dc.readyState === 'open') opened();
  }

  // ---------- Nearby: set up by QR codes, no server ----------
  //
  // One device shows its offer as a code, the other scans it and shows its
  // answer, the first scans that: then both browsers have what they need and
  // connect over the network they share. Each code carries a tag only this
  // contact's account could have made (lib/nearwire.ts), so a code from
  // anyone else is refused before anything is done with it.

  /**
   * What a scanned code is, for the chat with `peer`: their `offer` (join
   * it), their `answer` to the code I am showing (accept it), a Nearby code
   * that isn't theirs for me (`forged`), an answer to some other code than
   * the one I am showing (`stale`), or no Nearby code at all (`other`).
   */
  nearCheck(peer: string, text: string): NearScan {
    const kind = nearKind(text);
    if (!kind) return 'other';
    const key = this.nearKey(peer);
    if (!key) return 'forged';
    if (kind === 'offer') return openNear(text, key, peer, this.myPub).ok ? 'offer' : 'forged';
    const s = this.cur;
    const mine = s && s.peer === peer && s.offerer && this.session?.state === 'calling' ? s.near?.mine : undefined;
    return mine && openNear(text, key, peer, this.myPub, mine).ok ? 'answer' : 'stale';
  }

  /** My local SDP for a Nearby chat, with the camera held open while the addresses are found (see `warmCamera`). */
  private async nearGather(s: Live, pc: RTCPeerConnection, answer: boolean): Promise<NearDesc> {
    const cool = await warmCamera();
    try {
      await pc.setLocalDescription(answer ? await pc.createAnswer() : await pc.createOffer());
      const desc = sdpToNear(await gathered(pc, NEAR_GATHER_MS), answer);
      // No address at all: the other side would have nothing to connect to, and I nothing to connect from.
      if (!desc.cands.length && this.cur === s) throw new Error(NEAR_NO_NETWORK);
      return desc;
    } finally {
      cool();
    }
  }

  /**
   * Nearby, the device that shows first: makes my offer. Its code is then in
   * `session.near.code`. Throws with a reason the user can read.
   */
  async nearOffer(peer: string): Promise<void> {
    const key = this.nearKey(peer);
    if (!key) throw new Error("Nearby isn't possible with this contact.");
    this.end();
    this.dropOffer(peer); // a request over the server is beside the point now
    const s = this.open(peer, toB64url(randomBytes(16)), true, [], true);
    try {
      this.wire(s, s.pc.createDataChannel('cha7'));
      const desc = await this.nearGather(s, s.pc, false);
      if (this.cur !== s || !this.session?.near) return;
      const code = sealNear(desc, key, this.myPub, peer);
      s.near = { mine: code.bytes };
      this.session.near.code = code.text;
      s.timer = setTimeout(() => this.finish(s, null), NEAR_WAIT_MS);
    } catch (e) {
      this.finish(s, null);
      throw e instanceof Error && e.message === NEAR_NO_NETWORK ? e : new Error("This browser couldn't make a code for a nearby chat.");
    }
  }

  /**
   * Nearby, the device that scans first: answers their scanned offer. My
   * answer's code is then in `session.near.code`. Throws with a reason the
   * user can read.
   */
  async nearJoin(peer: string, text: string): Promise<void> {
    const key = this.nearKey(peer);
    const r = key ? openNear(text, key, peer, this.myPub) : null;
    if (!r?.ok) throw new Error("That code isn't from this contact.");
    this.end();
    this.dropOffer(peer);
    const s = this.open(peer, toB64url(randomBytes(16)), false, [], true);
    s.near = { offer: r.desc, from: r.bytes };
    s.timer = setTimeout(() => this.finish(s, null), NEAR_WAIT_MS);
    await this.nearAnswer(s, false);
    if (this.cur === s && !this.session?.near?.code && this.session?.state !== 'connected') {
      this.finish(s, null);
      throw new Error(this.nearProblem || "This browser couldn't make a code for a nearby chat.");
    }
  }

  /** Why the last answer couldn't be made, when there is a better line than the general one. */
  private nearProblem = '';

  /**
   * Makes my answer to their offer and shows its code. `again`: the
   * connection made for the last answer has given up before the other side
   * scanned it (browsers stop trying after 15 to 30 seconds of silence, and
   * some never start again). Their offer is still good, so a new connection
   * answers it and a new code replaces the old one on screen.
   */
  private async nearAnswer(s: Live, again: boolean): Promise<void> {
    const key = this.nearKey(s.peer);
    const { offer, from } = s.near ?? {};
    if (this.cur !== s || !key || !offer || !from) return;
    this.nearProblem = '';
    if (again) {
      const old = s.pc;
      old.onconnectionstatechange = null;
      old.ondatachannel = null;
      old.close();
      if (s.dc) s.dc.onopen = s.dc.onclose = s.dc.onmessage = null;
      s.dc = null;
      if (this.session?.near) this.session.near.code = '';
      s.pc = new RTCPeerConnection({ iceServers: [] });
      this.watch(s);
    }
    const pc = s.pc;
    pc.ondatachannel = (ev) => this.wire(s, ev.channel);
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: nearToSdp(offer) });
      const desc = await this.nearGather(s, pc, true);
      if (this.cur !== s || s.pc !== pc || !this.session?.near || this.session.state === 'connected') return;
      this.session.near.code = sealNear(desc, key, this.myPub, s.peer, from).text;
    } catch (e) {
      if (this.cur !== s || s.pc !== pc) return;
      if (e instanceof Error && e.message === NEAR_NO_NETWORK) this.nearProblem = e.message;
      // The first answer: nearJoin says why. A later one: the chat just ends, with a line in the normal chat.
      if (again) this.finish(s, 'nearfailed');
    }
  }

  /**
   * Nearby, the device that showed first: their scanned answer to my offer.
   * From here the two browsers connect by themselves. Throws with a reason
   * the user can read.
   */
  nearAccept(text: string): void {
    const s = this.cur;
    const key = s ? this.nearKey(s.peer) : null;
    const mine = s?.offerer && this.session?.state === 'calling' ? s.near?.mine : undefined;
    const r = s && key && mine ? openNear(text, key, s.peer, this.myPub, mine) : null;
    if (!s || !r?.ok || !this.session?.near) throw new Error("That code isn't the answer to the one on this device.");
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => this.finish(s, 'nearfailed'), CONNECT_MS);
    this.session.state = 'connecting';
    this.session.near.code = '';
    s.pc.setRemoteDescription({ type: 'answer', sdp: nearToSdp(r.desc) }).catch(() => this.finish(s, 'nearfailed'));
  }

  /** Nearby: gives up before the chat is open (Start over, or the page was left). Nothing to tell anyone. */
  nearCancel(): void {
    if (this.cur?.near && this.session?.state !== 'connected') this.finish(this.cur, null);
  }

  // ---------- Signaling from the other side ----------

  /** A fresh P2P payload from an accepted contact (the caller checked both). */
  onSignal(from: string, p: P2pPayload): void {
    // Voice calls have their own kinds (see call.svelte.ts); decline / end come to both.
    if (p.kind === 'call' || p.kind === 'callanswer' || p.kind === 'taken') return;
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
    if (typeof data !== 'string') return this.onBytes(s, data);
    const f = parseFrame(data);
    if (!f) return;
    if (f.t === 'end') return this.finish(s, 'ended');
    if (f.t === 'ack') {
      // Only a message of mine can be acked.
      const m = this.byId(f.id);
      if (m?.out) m.acked = true;
      return;
    }
    if (f.t === 'react') {
      // Their one reaction to a message that is still here (mine or theirs); '' takes it back.
      const m = this.byId(f.id);
      if (!m) return;
      if (f.e) m.reactThem = f.e;
      else delete m.reactThem;
      return;
    }
    if (s.ids.has(f.id)) return;
    s.ids.add(f.id);
    if (f.t === 'file') return this.onFileHead(s, f);
    const reply = this.quoteOf(f.re);
    // My clock for the time shown: theirs is only a claim.
    if (this.push({ id: f.id, out: false, text: f.text, ts: Date.now(), ...(reply ? { reply } : {}) })) this.ack(s, f.id);
  }

  private byId(id: string): P2pMessage | undefined {
    return this.messages.find((m) => m.id === id);
  }

  /** The quote of the message with this id, from my own copy of it. undefined: no such message here (then there is no quote). */
  private quoteOf(id: string | undefined): P2pQuote | undefined {
    const m = id === undefined ? undefined : this.byId(id);
    return m && p2pQuote(m);
  }

  /** Tells the other side that a message arrived (it shows one tick there). */
  private ack(s: Live, id: string): void {
    const frame = encodeFrame({ t: 'ack', id });
    if (!frame || this.cur !== s || s.dc?.readyState !== 'open') return;
    try {
      s.dc.send(frame);
    } catch {
      // the channel just went: no tick there
    }
  }

  /** Sends one text message. `re`: the id of the message it replies to. Throws with a reason the user can read. */
  send(text: string, re?: string): void {
    const s = this.cur;
    if (!s || s.dc?.readyState !== 'open') throw new Error('Not connected.');
    const reply = this.quoteOf(re);
    const m: P2pMessage = { id: toB64url(randomBytes(16)), out: true, text, ts: Date.now(), ...(reply ? { reply } : {}) };
    const frame = encodeFrame({ t: 'msg', id: m.id, text, ts: m.ts, ...(reply ? { re: reply.id } : {}) });
    if (!frame) throw new Error('Message is over 10 KB.');
    s.dc.send(frame);
    this.push(m);
  }

  /** My reaction to a message, mine or theirs: one emoji per message (sent in its one spelling); the same one again takes it back. */
  react(id: string, emoji: Reaction): void {
    const s = this.cur;
    const m = this.byId(id);
    if (!m) return;
    if (!s || s.dc?.readyState !== 'open') throw new Error('Not connected.');
    const e = reactionOf(emoji);
    if (!e) throw new Error('A reaction is one emoji.');
    const next: Reaction | '' = m.reactMe === e ? '' : e;
    const frame = encodeFrame({ t: 'react', id, e: next });
    if (!frame) return;
    s.dc.send(frame);
    if (next) m.reactMe = next;
    else delete m.reactMe;
  }

  /** Adds a message and hands back the one in the list (reactive: later changes to it show). */
  private push(m: P2pMessage): P2pMessage | null {
    if (!MSG_ID_RE.test(m.id)) return null;
    this.messages.push(m);
    if (this.messages.length > MAX_MESSAGES) {
      for (const old of this.messages.splice(0, this.messages.length - MAX_MESSAGES)) this.letGo(old);
    }
    return this.messages[this.messages.length - 1] ?? null;
  }

  // ---------- Files ----------

  /**
   * Sends a photo, an audio file or any other file (see `prepareFile`). It
   * shows at once and goes out after the files already on their way. Throws
   * with a reason the user can read. `dur`: seconds, for a voice note.
   * `wave`: a recorded voice note's waveform. `re`: the id of the message it
   * replies to.
   */
  async sendFile(file: Blob, name = '', dur?: number, extra: { wave?: string; re?: string } = {}): Promise<void> {
    const s = this.cur;
    if (!s || s.dc?.readyState !== 'open') throw new Error('Not connected.');
    const { head, data } = await prepareFile(file, name || (file instanceof File ? file.name : ''), dur);
    this.sendPrepared(s, { ...head, ...(extra.wave && head.kind === 'audio' ? { wave: extra.wave } : {}) }, data, extra.re);
  }

  /** Sends a photo that is already shrunk and encoded (it was shown, and maybe edited, before sending). */
  sendPhoto(img: { data: Blob; mime: string; w: number; h: number }, re?: string): void {
    const s = this.cur;
    if (!s) throw new Error('Not connected.');
    const ext = img.mime === 'image/jpeg' ? 'jpg' : img.mime.slice(6);
    this.sendPrepared(s, { kind: 'image', mime: img.mime, size: img.data.size, name: `photo.${ext}`, w: img.w, h: img.h }, img.data, re);
  }

  /** Shows a ready file as my message and queues its bytes. */
  private sendPrepared(s: Live, head: Omit<P2pFileHead, 't' | 'id' | 're'>, data: Blob, re?: string): void {
    if (this.cur !== s || s.dc?.readyState !== 'open') throw new Error('Not connected.');
    const reply = this.quoteOf(re);
    const id = toB64url(randomBytes(16));
    const frame = encodeFrame({ t: 'file', id, ...head, ...(reply ? { re: reply.id } : {}) });
    if (!frame) throw new Error("That file can't be sent.");
    this.makeRoom(head.size);
    // Mine shows from my own copy; the type is one of the fixed ones, never the file's own claim.
    const url = URL.createObjectURL(new Blob([data], { type: head.mime }));
    const m = this.push({ id, out: true, text: '', ts: Date.now(), file: { ...head, done: 0, url }, ...(reply ? { reply } : {}) });
    if (!m?.file) return URL.revokeObjectURL(url);
    const f = m.file;
    s.sending = s.sending
      .then(() => this.pump(s, frame, data, f))
      .catch(() => false)
      .then((whole) => {
        if (!whole) f.failed = true;
      });
  }

  /** Header, then the bytes in 16 KB frames, never more than about 1 MB waiting in the channel. true: all handed over. */
  private async pump(s: Live, head: string, data: Blob, f: P2pFile): Promise<boolean> {
    const dc = s.dc;
    const open = () => this.cur === s && dc?.readyState === 'open';
    const bytes = new Uint8Array(await data.arrayBuffer());
    if (!dc || !open()) return false;
    dc.send(head);
    for (let at = 0; at < bytes.length; at += P2P_CHUNK_BYTES) {
      while (open() && dc.bufferedAmount > SEND_HIGH_BYTES) await drained(dc);
      if (!open()) return false;
      dc.send(bytes.subarray(at, at + P2P_CHUNK_BYTES));
      f.done = Math.min(bytes.length, at + P2P_CHUNK_BYTES);
    }
    return true;
  }

  /** A file starts coming in. One that was still coming is broken off: its bytes can't be told apart any more. */
  private onFileHead(s: Live, head: P2pFileHead): void {
    this.failIncoming(s);
    this.makeRoom(head.size);
    let asm: FileAssembler;
    try {
      asm = new FileAssembler(head);
    } catch {
      return; // no memory for it: its bytes are ignored
    }
    const { t: _t, id, re, ...meta } = head;
    const reply = this.quoteOf(re);
    const msg = this.push({ id, out: false, text: '', ts: Date.now(), file: { ...meta, done: 0, url: null }, ...(reply ? { reply } : {}) });
    if (msg) s.incoming = { asm, msg };
  }

  private onBytes(s: Live, data: unknown): void {
    const inc = s.incoming;
    const f = inc?.msg.file;
    if (!inc || !f || !(data instanceof ArrayBuffer)) return;
    const r = inc.asm.add(data);
    if (r === 'bad') return this.failIncoming(s);
    f.done = inc.asm.got;
    if (r !== 'done') return;
    s.incoming = null;
    // A picture over the pixel limit is not shown (decoding it could freeze or close the tab): it counts as failed.
    const size = f.kind === 'image' ? imageSize(inc.asm.bytes) : null;
    if (size && tooManyPixels(size)) f.failed = true;
    // The checked type from the header (a fixed list), never one sniffed from the bytes.
    else if (!f.gone) f.url = URL.createObjectURL(new Blob([inc.asm.bytes], { type: f.mime }));
    this.ack(s, inc.msg.id);
  }

  private failIncoming(s: Live): void {
    const f = s.incoming?.msg.file;
    if (f) f.failed = true;
    s.incoming = null;
  }

  /** Frees the memory of a message's file (the row stays, marked as gone). */
  private letGo(m: P2pMessage): void {
    const f = m.file;
    if (!f || f.gone) return;
    if (f.url) URL.revokeObjectURL(f.url);
    f.url = null;
    f.gone = true;
  }

  /** Before another `size` bytes are held: lets the oldest files go until all fit under MAX_HELD_BYTES. */
  private makeRoom(size: number): void {
    const held = (m: P2pMessage) => (m.file && !m.file.gone && !m.file.failed ? m.file.size : 0);
    let total = size + this.messages.reduce((n, m) => n + held(m), 0);
    for (const m of this.messages) {
      if (total <= MAX_HELD_BYTES) return;
      if (m.file && m.file.done < m.file.size) continue; // still on its way
      total -= held(m);
      this.letGo(m);
    }
  }

  /** Drops every message and gives back the memory of every file. */
  private clearMessages(): void {
    for (const m of this.messages) this.letGo(m);
    this.messages = [];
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
    // Nearby: nothing goes to the server, and before the channel is up there is nobody to tell.
    if (!told && !s.near) void this.signal(s.peer, { t: 'p2p', kind: 'end', sid: s.sid }).catch(() => {});
    this.finish(s, s.near && this.session?.state !== 'connected' ? null : 'ended');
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
    s.incoming = null;
    this.clearMessages();
    this.session = null;
    if (note) this.notes[s.peer] = note;
  }
}
