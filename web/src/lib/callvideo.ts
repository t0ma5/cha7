// Video in a voice call (see call.svelte.ts): the frames on the call's data
// channel, how much video may be sent, and reading the path from the
// browser's statistics. Pure functions, so they are unit-tested without
// WebRTC (scripts/callvideo-test.ts).
//
// Frames on the call's data channel:
//   {t:'end'}                 the other side hung up
//   {t:'cam', on, screen?}    their camera went on or off (off: show the avatar again);
//                             `screen`: what they send is their screen, not a camera
//   {t:'mute', on}            their microphone was muted or unmuted (group calls show it)
//   {t:'sdp', type, sdp}      an offer or answer that changes the running
//                             connection (the first camera adds a video line)

export type CallFrame = { t: 'end' } | { t: 'cam'; on: boolean; screen?: true } | { t: 'mute'; on: boolean } | { t: 'sdp'; type: 'offer' | 'answer'; sdp: string };

/** An SDP with audio, video and the channel is a few KB; far under what one data-channel message carries. */
export const CALL_MAX_SDP_CHARS = 60_000;

/** The frame as sent, or null if it can't go. */
export function encodeCallFrame(f: CallFrame): string | null {
  if (f.t === 'sdp' && (f.sdp.length === 0 || f.sdp.length > CALL_MAX_SDP_CHARS)) return null;
  return JSON.stringify(f);
}

/** Strict check of a received frame. Anything else is null and ignored. */
export function parseCallFrame(data: unknown): CallFrame | null {
  if (typeof data !== 'string' || data.length > CALL_MAX_SDP_CHARS + 200) return null;
  let x: unknown;
  try {
    x = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (o.t === 'end') return { t: 'end' };
  if (o.t === 'cam') {
    if (typeof o.on !== 'boolean' || (o.screen !== undefined && o.screen !== true)) return null;
    // A screen that is off is just "off".
    return o.screen && o.on ? { t: 'cam', on: true, screen: true } : { t: 'cam', on: o.on };
  }
  if (o.t === 'mute') return typeof o.on === 'boolean' ? { t: 'mute', on: o.on } : null;
  if (o.t !== 'sdp') return null;
  if (o.type !== 'offer' && o.type !== 'answer') return null;
  if (typeof o.sdp !== 'string' || o.sdp.length === 0 || o.sdp.length > CALL_MAX_SDP_CHARS) return null;
  return { t: 'sdp', type: o.type, sdp: o.sdp };
}

/**
 * The SDP of an offer or answer inside a running call. The path is already
 * there, so no address is needed again: every candidate line is dropped and
 * the connection addresses are blanked. Nothing new about my network leaves
 * (it matters with "relay only").
 */
export function changeSdp(sdp: string): string {
  const out: string[] = [];
  for (const l of sdp.split(/\r?\n/)) {
    if (l === '' || /^a=candidate:/.test(l) || l === 'a=end-of-candidates') continue;
    if (/^c=IN IP[46] /.test(l)) out.push(l.startsWith('c=IN IP6') ? 'c=IN IP6 ::' : 'c=IN IP4 0.0.0.0');
    else if (/^a=rtcp:/.test(l)) out.push(l.replace(/ IN IP[46] \S+$/, ' IN IP4 0.0.0.0'));
    else out.push(l);
  }
  return out.join('\r\n') + '\r\n';
}

// ---------- How much video ----------

/** The most one side sends. `short` / `long`: the picture's sides in px. */
export interface VideoCap {
  short: number;
  long: number;
  /** Bits per second. */
  maxBitrate: number;
  maxFramerate: number;
}

/** A direct path costs nothing: up to 720p (1280x720) at 1.5 Mbps. Never more. */
export const CAP_DIRECT: VideoCap = { short: 720, long: 1280, maxBitrate: 1_500_000, maxFramerate: 30 };
/** Through the relay (it is billed by the GB): 360p. */
export const CAP_RELAYED: VideoCap = { short: 360, long: 640, maxBitrate: 400_000, maxFramerate: 24 };

/** What the camera is asked for: 1280x720 at up to 30 pictures a second (a phone held upright gives 720x1280); the relay's cap scales it down. */
export const CAMERA_WANTED = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } } as const;

/**
 * A shared screen: text has to stay readable, so more pixels and fewer
 * pictures a second than a camera, within the same bits a second (a screen
 * that stands still needs few). Direct: up to 1080p at 15 a second.
 */
export const SCREEN_CAP_DIRECT: VideoCap = { short: 1080, long: 1920, maxBitrate: CAP_DIRECT.maxBitrate, maxFramerate: 15 };
/** Through the relay: 720p at 5 a second, in the camera's relay budget. */
export const SCREEN_CAP_RELAYED: VideoCap = { short: 720, long: 1280, maxBitrate: CAP_RELAYED.maxBitrate, maxFramerate: 5 };

/** What the browser is asked for when a screen is shared: no more than the direct cap sends. No sound. */
export const SCREEN_WANTED = {
  video: { width: { max: SCREEN_CAP_DIRECT.long }, height: { max: SCREEN_CAP_DIRECT.long }, frameRate: { ideal: SCREEN_CAP_DIRECT.maxFramerate, max: SCREEN_CAP_DIRECT.maxFramerate } },
  audio: false,
} as const;

/** `relayed` null (the browser doesn't say which path is used): the lower cap. `screen`: a shared screen, not a camera. */
export function videoCap(relayed: boolean | null, screen = false): VideoCap {
  if (screen) return relayed === false ? SCREEN_CAP_DIRECT : SCREEN_CAP_RELAYED;
  return relayed === false ? CAP_DIRECT : CAP_RELAYED;
}

/**
 * How much the camera's picture is shrunk before it is sent (the browser's
 * scaleResolutionDownBy): 1 if it fits the cap, else just enough that both
 * sides fit. A camera that didn't say its size: 1.
 */
export function scaleDown(width: number | undefined, height: number | undefined, cap: VideoCap): number {
  if (!width || !height || !(width > 0) || !(height > 0)) return 1;
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  return Math.max(1, short / cap.short, long / cap.long);
}

/** The sender settings for a camera (or a shared screen) of this size on this path. */
export function videoEncoding(
  width: number | undefined, height: number | undefined, relayed: boolean | null, screen = false,
): { maxBitrate: number; maxFramerate: number; scaleResolutionDownBy: number } {
  const cap = videoCap(relayed, screen);
  return { maxBitrate: cap.maxBitrate, maxFramerate: cap.maxFramerate, scaleResolutionDownBy: scaleDown(width, height, cap) };
}

// ---------- The path ----------

type Stat = Record<string, unknown>;

/**
 * Is the call going through a TURN relay? From the entries of
 * RTCPeerConnection.getStats(): the candidate pair in use, and whether my
 * side or theirs is a relay address. null: no pair in use, or the browser
 * doesn't tell.
 */
export function pathRelayed(stats: Iterable<Stat>): boolean | null {
  const byId = new Map<string, Stat>();
  const all: Stat[] = [];
  for (const r of stats) {
    all.push(r);
    if (typeof r.id === 'string') byId.set(r.id, r);
  }
  const transport = all.find((r) => r.type === 'transport' && typeof r.selectedCandidatePairId === 'string');
  const pairs = all.filter((r) => r.type === 'candidate-pair');
  const pair =
    (transport && byId.get(transport.selectedCandidatePairId as string)) ??
    // Firefox has no transport entry: it marks the pair itself.
    pairs.find((r) => r.selected === true) ??
    pairs.find((r) => r.nominated === true && r.state === 'succeeded');
  if (!pair) return null;
  const local = typeof pair.localCandidateId === 'string' ? byId.get(pair.localCandidateId) : undefined;
  const remote = typeof pair.remoteCandidateId === 'string' ? byId.get(pair.remoteCandidateId) : undefined;
  if (typeof local?.candidateType !== 'string' || typeof remote?.candidateType !== 'string') return null;
  return local.candidateType === 'relay' || remote.candidateType === 'relay';
}

/**
 * May video be sent? Not through the relay once the server's free allowance
 * for the month is used up (`relayFull`); a path that isn't known counts as
 * relayed then. Direct calls always may.
 */
export function videoAllowed(relayed: boolean | null, relayFull: boolean): boolean {
  return !relayFull || relayed === false;
}
