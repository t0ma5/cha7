// Unit test for group voice calls: the `gcall` payload (shared/src/payload.ts)
// and the pure part of web/src/lib/groupcall.ts (who can call, which of two
// offers stands, who is speaking, the line in the chat). The connections
// themselves need browsers: see the hand test in the report of this feature.
// Run: node scripts/groupcall-test.ts

import { CALL_MIN_RING_MS, CALL_RING_MS, GROUP_CALL_MAX, MAX_SDP_CHARS, PAYLOAD_TYPES, decodePayload, encodePayload, utf8, type Payload } from '../shared/src/index.ts';
import {
  LIVE_MAX_MS, SPEAK_HOLD_MS, SPEAK_LEVEL, callLength, groupCallBlock, groupCallLine, isSpeaking, loudAt, ringLeft, statsLevel, stillLive, takeTheirOffer,
} from '../web/src/lib/groupcall.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const dec = (o: unknown) => decodePayload(utf8(JSON.stringify(o)));

// ---------- the payload ----------
const G = 'g'.repeat(22);
const SID = 's'.repeat(22);
const AUDIO = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
check('gcall is a payload type this app knows', PAYLOAD_TYPES.includes('gcall'));
check('the call is for groups of up to 4', GROUP_CALL_MAX === 4);
for (const kind of ['ring', 'join', 'leave', 'end'] as const) {
  const p: Payload = { t: 'gcall', g: G, kind, sid: SID };
  check(`${kind} round-trips`, same(decodePayload(encodePayload(p)), p));
}
for (const kind of ['offer', 'answer'] as const) {
  const p: Payload = { t: 'gcall', g: G, kind, sid: SID, sdp: AUDIO };
  check(`${kind} round-trips, SDP untouched`, same(decodePayload(encodePayload(p)), p));
  check(`${kind} without an SDP is refused`, dec({ t: 'gcall', g: G, kind, sid: SID }) === null);
  check(`${kind} with video is refused (voice only)`, dec({ t: 'gcall', g: G, kind, sid: SID, sdp: AUDIO + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' }) === null);
  check(`${kind} without audio is refused`, dec({ t: 'gcall', g: G, kind, sid: SID, sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' }) === null);
  check(`${kind} with an SDP that is too long is refused`, dec({ t: 'gcall', g: G, kind, sid: SID, sdp: AUDIO + 'a=x:' + 'y'.repeat(MAX_SDP_CHARS) + '\r\n' }) === null);
  check(`${kind} with an SDP that is not text from a browser is refused`, dec({ t: 'gcall', g: G, kind, sid: SID, sdp: 'hello' }) === null && dec({ t: 'gcall', g: G, kind, sid: SID, sdp: AUDIO + '\u0000' }) === null);
}
check('a ring carries nothing but the group and an id', same(dec({ t: 'gcall', g: G, kind: 'ring', sid: SID, sdp: AUDIO, x: 1 }), { t: 'gcall', g: G, kind: 'ring', sid: SID }));
check('without a group it is refused', dec({ t: 'gcall', kind: 'ring', sid: SID }) === null);
check("a contact's key is not a group id", dec({ t: 'gcall', g: 'k'.repeat(43), kind: 'ring', sid: SID }) === null);
check('without an id it is refused', dec({ t: 'gcall', g: G, kind: 'ring' }) === null && dec({ t: 'gcall', g: G, kind: 'ring', sid: 'short' }) === null);
check('a kind this app does not know is refused', dec({ t: 'gcall', g: G, kind: 'video', sid: SID }) === null && dec({ t: 'gcall', g: G, sid: SID }) === null);
check("a 1:1 call's kinds are not a group call's", dec({ t: 'gcall', g: G, kind: 'call', sid: SID, sdp: AUDIO }) === null && dec({ t: 'gcall', g: G, kind: 'taken', sid: SID }) === null);

// ---------- who can call ----------
check('a group of 3 with two others in it can be called', groupCallBlock(3, 2) === '');
check('a group of 4 can be called', groupCallBlock(4, 3) === '');
check('with one other member it can be called too', groupCallBlock(3, 1) === '');
check('a group of 5 can not, and the reason names both numbers', /up to 4 people/.test(groupCallBlock(5, 4)) && /has 5/.test(groupCallBlock(5, 4)));
check('the size counts everyone on the list, also who has not said yes', groupCallBlock(5, 2) !== '');
check('nobody else in the group yet: no call', groupCallBlock(3, 0) !== '' && !/up to/.test(groupCallBlock(3, 0)));

// ---------- two offers at once ----------
const LOW = 'A'.repeat(43);
const HIGH = 'B'.repeat(43);
check('no connection to them yet: their offer is answered', takeTheirOffer(LOW, HIGH, undefined) && takeTheirOffer(HIGH, LOW, undefined));
check('both offered: the lower key keeps its own offer', !takeTheirOffer(LOW, HIGH, { out: true, step: 'offering' }));
check('both offered: the higher key gives way and answers', takeTheirOffer(HIGH, LOW, { out: true, step: 'offering' }));
check('exactly one side gives way, whoever looks', takeTheirOffer(LOW, HIGH, { out: true, step: 'offering' }) !== takeTheirOffer(HIGH, LOW, { out: true, step: 'offering' }));
for (const step of ['answering', 'connecting', 'connected', 'reconnecting'] as const) {
  check(`a new offer over a connection that is ${step}: they came in again, it is answered`, takeTheirOffer(LOW, HIGH, { out: true, step }) && takeTheirOffer(LOW, HIGH, { out: false, step }));
}
check('an offer over one I am answering (theirs, sent twice) is answered', takeTheirOffer(LOW, HIGH, { out: false, step: 'offering' }));

// ---------- who is speaking ----------
const T = 1_000_000;
check('a loud moment is remembered', loudAt(0, SPEAK_LEVEL, T) === T && loudAt(0, 0.5, T) === T);
check('a quiet one changes nothing', loudAt(T - 100, SPEAK_LEVEL / 2, T) === T - 100 && loudAt(0, 0, T) === 0);
check('no level from the browser changes nothing', loudAt(T - 100, undefined, T) === T - 100);
check('speaking: right after a loud moment', isSpeaking(T, T) && isSpeaking(T, T + SPEAK_HOLD_MS - 1));
check('speaking: over once the hold is over', !isSpeaking(T, T + SPEAK_HOLD_MS));
check('speaking: never loud is never speaking', !isSpeaking(0, T) && !isSpeaking(0, 100));
const stats = [
  { type: 'inbound-rtp', kind: 'video', audioLevel: 0.9 },
  { type: 'inbound-rtp', kind: 'audio', audioLevel: 0.2 },
  { type: 'inbound-rtp', kind: 'audio', audioLevel: 0.4 },
  { type: 'media-source', kind: 'audio', audioLevel: 0.05 },
  { type: 'media-source', kind: 'video' },
  { type: 'candidate-pair', audioLevel: 1 },
];
check('level: the loudest incoming audio', statsLevel(stats, 'inbound-rtp') === 0.4);
check('level: my own microphone', statsLevel(stats, 'media-source') === 0.05);
check('level: a browser that does not say -> undefined', statsLevel([{ type: 'inbound-rtp', kind: 'audio' }], 'inbound-rtp') === undefined && statsLevel([], 'media-source') === undefined);
check('level: junk is not a level', statsLevel([{ type: 'inbound-rtp', kind: 'audio', audioLevel: 'loud' }, { type: 'inbound-rtp', kind: 'audio', audioLevel: NaN }], 'inbound-rtp') === undefined);

// ---------- ringing ----------
check('a fresh ring rings for the whole minute', ringLeft(0) === CALL_RING_MS);
check('one that waited rings for what is left', ringLeft(40_000) === CALL_RING_MS - 40_000);
check('never under a few seconds', ringLeft(CALL_RING_MS) === CALL_MIN_RING_MS && ringLeft(CALL_RING_MS * 5) === CALL_MIN_RING_MS);

// ---------- is a call on? ----------
check('never heard of one: no', !stillLive(undefined, T));
check('heard of one just now: yes', stillLive(T, T) && stillLive(T - 60_000, T));
check('heard of one long ago: taken to be over', !stillLive(T - LIVE_MAX_MS, T) && stillLive(T - LIVE_MAX_MS + 1, T));

// ---------- the line in the chat ----------
check('length: seconds under a minute', callLength(0) === '0 s' && callLength(40) === '40 s' && callLength(59.4) === '59 s');
check('length: minutes from there', callLength(60) === '1 min' && callLength(240) === '4 min' && callLength(3600) === '60 min');
check('length: rounded to the nearest minute', callLength(89) === '1 min' && callLength(90) === '2 min');
check('length: never negative', callLength(-5) === '0 s');
check('the line of a call that ended', groupCallLine('ended', 240) === 'Group call, 4 min');
check('a short one', groupCallLine('ended', 12) === 'Group call, 12 s');
check('a call that was lost says so, with its length', groupCallLine('lost', 125) === 'Group call lost, 2 min');
check('missed, nobody joined, over', groupCallLine('missed', 0) === 'Missed group call' && /Nobody joined/.test(groupCallLine('noanswer', 0)) && /over/.test(groupCallLine('over', 0)));
const kinds = ['missed', 'noanswer', 'ended', 'failed', 'lost', 'nosend', 'norelay', 'nomic', 'over'];
check('every way a call can end has its own line', new Set(kinds.map((k) => groupCallLine(k, 60))).size === kinds.length);

console.log(failures === 0 ? '\nAll group call checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
