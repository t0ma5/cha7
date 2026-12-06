// Group voice calls, the pure part (see groupcall.svelte.ts): who can call,
// which of two offers stands, when someone counts as speaking, and the line
// the chat shows afterwards. No WebRTC here, so it is unit-tested in node
// (scripts/groupcall-test.ts).

import { CALL_MIN_RING_MS, CALL_RING_MS, GROUP_CALL_MAX } from '@cha7/shared';

/** Where one connection of the mesh stands. offering: my offer is out. answering: theirs came, my answer is being made. */
export type LinkStep = 'offering' | 'answering' | 'connecting' | 'connected' | 'reconnecting';

/**
 * Why a group can't be called, in words for the user ('' : it can).
 * `listed`: everyone on the group's list, me included. `others`: the members
 * a call would go to (in the group, said yes, not blocked by me).
 */
export function groupCallBlock(listed: number, others: number): string {
  if (listed > GROUP_CALL_MAX) return `Group calls work with up to ${GROUP_CALL_MAX} people. This group has ${listed}.`;
  if (others < 1) return 'Nobody else has joined this group yet.';
  return '';
}

/**
 * Both sides made an offer to each other at the same moment (both came into
 * the call at once). One has to give way: the lower key's offer stands. True
 * if THEIR offer is the one to answer; false: mine stands, theirs is dropped
 * (they will answer mine). With no offer of mine waiting, theirs always wins:
 * they came into the call again.
 */
export function takeTheirOffer(me: string, peer: string, mine: { out: boolean; step: LinkStep } | undefined): boolean {
  if (!mine || !mine.out || mine.step !== 'offering') return true;
  return peer < me;
}

/** A voice louder than this (0..1, as the browser measures it) counts as speaking. */
export const SPEAK_LEVEL = 0.02;
/** ... and for this long after the last loud moment, so the mark doesn't flicker between words. */
export const SPEAK_HOLD_MS = 700;

/** When this voice was last loud, after one more measurement. */
export function loudAt(was: number, level: number | undefined, now: number): number {
  return typeof level === 'number' && level >= SPEAK_LEVEL ? now : was;
}

export const isSpeaking = (lastLoud: number, now: number): boolean => lastLoud > 0 && now - lastLoud < SPEAK_HOLD_MS;

/**
 * The loudest audio level in what RTCPeerConnection.getStats() (or a
 * receiver's or sender's) gives: `inbound-rtp` for a voice that comes in,
 * `media-source` for my own microphone. undefined: the browser doesn't say.
 */
export function statsLevel(stats: Iterable<Record<string, unknown>>, type: 'inbound-rtp' | 'media-source'): number | undefined {
  let best: number | undefined;
  for (const r of stats) {
    if (r.type !== type || (r.kind !== undefined && r.kind !== 'audio')) continue;
    if (typeof r.audioLevel === 'number' && Number.isFinite(r.audioLevel)) best = Math.max(best ?? 0, r.audioLevel);
  }
  return best;
}

/** How long a group call rings here: what is left of the minute since the server took the ring, never under a few seconds. */
export const ringLeft = (age: number): number => Math.max(CALL_MIN_RING_MS, CALL_RING_MS - age);

/** "4 min", "1 min", "40 s": how long a call was, for the line in the chat. */
export function callLength(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
}

/** The line a group chat shows about its last call (never stored). `kind`: a CallNoteKind of call.svelte.ts. */
export function groupCallLine(kind: string, secs: number): string {
  if (kind === 'ended') return `Group call, ${callLength(secs)}`;
  if (kind === 'lost') return `Group call lost, ${callLength(secs)}`;
  if (kind === 'missed') return 'Missed group call';
  if (kind === 'noanswer') return 'Nobody joined the group call.';
  if (kind === 'over') return 'The group call is over.';
  if (kind === 'failed') return "Couldn't connect to the group call. Try again.";
  if (kind === 'nosend') return "Couldn't start the group call. Check your connection.";
  if (kind === 'norelay') return "Relay only is on, but the relay isn't available right now, so the group call didn't start.";
  return 'No microphone, or it is blocked. Allow it for this site in the browser settings.';
}

/** A call this device heard of is taken to be over after this long without news (it can still be started anew). */
export const LIVE_MAX_MS = 6 * 3600_000;

/** Is a call in this group on, as far as this device heard? `since`: when it heard of it (undefined: never). */
export const stillLive = (since: number | undefined, now: number): boolean => since !== undefined && now - since < LIVE_MAX_MS;
