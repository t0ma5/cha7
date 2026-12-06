// WebRTC plumbing shared by P2P chat (p2p.svelte.ts) and voice calls
// (call.svelte.ts): which servers to use, waiting for ICE candidates, and
// what leaves in the SDP when "relay only" is on.

/** Finds a direct path. TURN servers (a relay, when there is none) are added per session. */
export const STUN: RTCIceServer = { urls: 'stun:stun.cloudflare.com:3478' };
/** Wait this long for all ICE candidates, then send what there is (relay candidates take a moment). */
export const GATHER_MS = 6_000;
/** Longest wait for TURN credentials before going on with STUN only. */
const RELAYS_WAIT_MS = 3_000;
/** Relay only needs the credentials: wait longer for them. */
const RELAYS_WAIT_ONLY_MS = 10_000;
/** From "both sides have the SDP" to a working connection. */
export const CONNECT_MS = 20_000;

export const rtcSupported = (): boolean => typeof RTCPeerConnection === 'function';

/**
 * The relay servers, or none after RELAYS_WAIT_MS: a slow credential fetch
 * must not leave Start or Join hanging with nothing on screen.
 */
export function waitRelays(relays: (fresh: boolean) => Promise<RTCIceServer[]>, relayOnly: boolean): Promise<RTCIceServer[]> {
  // Relay only can't go on without them: wait longer, and ask again even if
  // the last answer was empty (a hiccup shouldn't block it for minutes).
  return Promise.race([
    relays(relayOnly).catch(() => []),
    new Promise<RTCIceServer[]>((r) => setTimeout(() => r([]), relayOnly ? RELAYS_WAIT_ONLY_MS : RELAYS_WAIT_MS)),
  ]);
}

/** Relay only: no STUN, and the browser offers relay candidates only. */
export function newPeer(relayOnly: boolean, relays: RTCIceServer[]): RTCPeerConnection {
  return new RTCPeerConnection(relayOnly ? { iceServers: relays, iceTransportPolicy: 'relay' } : { iceServers: [STUN, ...relays] });
}

/** The local SDP once ICE gathering is done (or after a few seconds, with the candidates found so far). `ms`: how long to wait at most. */
export function gathered(pc: RTCPeerConnection, ms = GATHER_MS): Promise<string> {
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
    const timer = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', check);
    check();
  });
}

/**
 * The SDP to send. Relay only: the browser should offer relay candidates
 * only, but this doesn't depend on it: every other candidate line is
 * dropped, the related address of relay candidates (raddr, which can be my
 * public IP) is blanked, and so is the connection address. null if no relay
 * candidate is left: then nothing goes out. Pure (unit-tested).
 */
export function outgoingSdp(sdp: string, relayOnly: boolean): string | null {
  if (!relayOnly) return sdp;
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
