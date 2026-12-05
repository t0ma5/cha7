// Unit test for web/src/lib/callvideo.ts: the frames on a call's data channel,
// the SDP that changes a running call, the video caps and reading the path
// (direct or relayed) from the browser's statistics. The statistics are made
// up from the documented shape of RTCStatsReport. Run: node scripts/callvideo-test.ts

import {
  CALL_MAX_SDP_CHARS,
  CAP_DIRECT,
  CAP_RELAYED,
  changeSdp,
  encodeCallFrame,
  parseCallFrame,
  pathRelayed,
  scaleDown,
  videoAllowed,
  videoCap,
  videoEncoding,
} from '../web/src/lib/callvideo.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------- frames ----------
check('frame: end', same(parseCallFrame(encodeCallFrame({ t: 'end' })), { t: 'end' }));
check('frame: end is what a P2P chat sends too', encodeCallFrame({ t: 'end' }) === '{"t":"end"}');
check('frame: camera on / off', same(parseCallFrame(encodeCallFrame({ t: 'cam', on: true })), { t: 'cam', on: true }) && same(parseCallFrame('{"t":"cam","on":false}'), { t: 'cam', on: false }));
check('frame: camera without yes or no -> ignored', parseCallFrame('{"t":"cam"}') === null && parseCallFrame('{"t":"cam","on":1}') === null);
const offer = { t: 'sdp', type: 'offer', sdp: 'v=0\r\n' } as const;
check('frame: offer and answer', same(parseCallFrame(encodeCallFrame(offer)), offer) && parseCallFrame('{"t":"sdp","type":"answer","sdp":"v=0"}')?.t === 'sdp');
check('frame: other SDP types -> ignored', parseCallFrame('{"t":"sdp","type":"rollback","sdp":"v=0"}') === null && parseCallFrame('{"t":"sdp","type":"pranswer","sdp":"v=0"}') === null);
check('frame: empty or missing SDP -> ignored', parseCallFrame('{"t":"sdp","type":"offer","sdp":""}') === null && parseCallFrame('{"t":"sdp","type":"offer"}') === null);
check('frame: extra fields are dropped', same(parseCallFrame('{"t":"sdp","type":"offer","sdp":"v=0","x":1}'), { t: 'sdp', type: 'offer', sdp: 'v=0' }));
const big = 'a'.repeat(CALL_MAX_SDP_CHARS);
check('frame: the largest SDP goes', parseCallFrame(encodeCallFrame({ t: 'sdp', type: 'offer', sdp: big }))?.t === 'sdp');
check('frame: one over is not sent', encodeCallFrame({ t: 'sdp', type: 'offer', sdp: big + 'a' }) === null && encodeCallFrame({ t: 'sdp', type: 'offer', sdp: '' }) === null);
check('frame: one over is not taken', parseCallFrame(JSON.stringify({ t: 'sdp', type: 'offer', sdp: big + 'a' })) === null);
for (const junk of [null, undefined, 7, '', 'x', '[]', 'null', '{}', '{"t":"msg"}', '{"t":"file"}', new ArrayBuffer(4)]) check(`frame: junk ${typeof junk === 'string' ? JSON.stringify(junk) : String(junk)} -> ignored`, parseCallFrame(junk) === null);

// ---------- the SDP that changes a running call ----------
const sdp = [
  'v=0', 'o=- 1 3 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0 1 2',
  'm=audio 50000 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 203.0.113.7', 'a=rtcp:9 IN IP4 203.0.113.7',
  'a=candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host generation 0',
  'a=candidate:2 1 udp 1686052607 203.0.113.7 50000 typ srflx raddr 192.168.1.20 rport 50000',
  'a=candidate:3 1 udp 41885695 198.51.100.9 61000 typ relay raddr 203.0.113.7 rport 50000',
  'a=end-of-candidates', 'a=ice-ufrag:abcd', 'a=fingerprint:sha-256 AB:CD', 'a=mid:0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP6 2001:db8::7', 'a=mid:1',
  'm=video 9 UDP/TLS/RTP/SAVPF 96', 'c=IN IP4 0.0.0.0', 'a=mid:2', 'a=sendrecv',
].join('\r\n') + '\r\n';
const changed = changeSdp(sdp);
check('change: no candidate line is left', !/a=candidate:|a=end-of-candidates/.test(changed), changed);
check('change: none of my addresses is left', !/203\.0\.113\.7|192\.168\.1\.20|198\.51\.100\.9|2001:db8/.test(changed), changed);
check('change: connection lines are blank', changed.includes('c=IN IP4 0.0.0.0\r\n') && changed.includes('c=IN IP6 ::\r\n') && changed.includes('a=rtcp:9 IN IP4 0.0.0.0\r\n'));
check('change: everything else is kept, in order', changed.split('\r\n').filter((l) => /^(m=|a=mid|a=ice-ufrag|a=fingerprint|a=group|a=sendrecv)/.test(l)).join('|') === 'a=group:BUNDLE 0 1 2|m=audio 50000 UDP/TLS/RTP/SAVPF 111|a=ice-ufrag:abcd|a=fingerprint:sha-256 AB:CD|a=mid:0|m=application 9 UDP/DTLS/SCTP webrtc-datachannel|a=mid:1|m=video 9 UDP/TLS/RTP/SAVPF 96|a=mid:2|a=sendrecv');
check('change: CRLF lines, one at the end', changed.endsWith('a=sendrecv\r\n') && !changed.includes('\r\n\r\n'));
check('change: lines ending in LF only are read too', changeSdp('v=0\na=candidate:1 1 udp 1 10.0.0.1 9 typ host\na=mid:0\n') === 'v=0\r\na=mid:0\r\n');
check('change: doing it twice changes nothing more', changeSdp(changed) === changed);

// ---------- caps ----------
check('cap: direct is 720p, 1.5 Mbps, 30 a second', same(videoCap(false), CAP_DIRECT) && CAP_DIRECT.short === 720 && CAP_DIRECT.long === 1280 && CAP_DIRECT.maxBitrate === 1_500_000 && CAP_DIRECT.maxFramerate === 30);
check('cap: relayed is 360p, 400 kbps', same(videoCap(true), CAP_RELAYED) && CAP_RELAYED.short === 360 && CAP_RELAYED.maxBitrate === 400_000 && CAP_RELAYED.maxFramerate === 24);
check('cap: a path not known gets the lower cap', same(videoCap(null), CAP_RELAYED));
check('scale: 640x480 direct is sent as it is', scaleDown(640, 480, CAP_DIRECT) === 1);
check('scale: 480x640 (a phone upright) too', scaleDown(480, 640, CAP_DIRECT) === 1);
check('scale: 640x360 direct too', scaleDown(640, 360, CAP_DIRECT) === 1);
check('scale: a smaller camera is never blown up', scaleDown(320, 240, CAP_DIRECT) === 1 && scaleDown(320, 240, CAP_RELAYED) === 1);
check('scale: 1280x720 direct stays', scaleDown(1280, 720, CAP_DIRECT) === 1);
check('scale: 1920x1080 direct -> 1280x720', scaleDown(1920, 1080, CAP_DIRECT) === 1.5);
check('scale: 960x720 (4:3) direct stays', scaleDown(960, 720, CAP_DIRECT) === 1);
check('scale: 720x1280 (phone upright) direct stays', scaleDown(720, 1280, CAP_DIRECT) === 1);
const r = scaleDown(640, 480, CAP_RELAYED);
check('scale: 640x480 relayed -> 480x360', Math.round(640 / r) === 480 && Math.round(480 / r) === 360, String(r));
check('scale: 480x640 relayed -> 360x480', Math.round(480 / scaleDown(480, 640, CAP_RELAYED)) === 360);
check('scale: 640x360 relayed is sent as it is', scaleDown(640, 360, CAP_RELAYED) === 1);
check('scale: 1280x720 relayed -> 640x360', scaleDown(1280, 720, CAP_RELAYED) === 2);
for (const [w, h] of [[640, 480], [480, 640], [1280, 720], [720, 1280], [1920, 1080], [4000, 3000], [641, 481], [100, 2000]]) {
  for (const cap of [CAP_DIRECT, CAP_RELAYED]) {
    const k = scaleDown(w, h, cap);
    check(`scale: ${w}x${h} never leaves over ${cap.long}x${cap.short}`, k >= 1 && Math.min(w, h) / k <= cap.short + 1e-9 && Math.max(w, h) / k <= cap.long + 1e-9, String(k));
  }
}
check('scale: a camera that says no size -> 1', scaleDown(undefined, undefined, CAP_DIRECT) === 1 && scaleDown(0, 480, CAP_DIRECT) === 1 && scaleDown(640, NaN, CAP_DIRECT) === 1);
check('encoding: direct', same(videoEncoding(640, 480, false), { maxBitrate: 1_500_000, maxFramerate: 30, scaleResolutionDownBy: 1 }));
check('encoding: relayed', same(videoEncoding(1280, 720, true), { maxBitrate: 400_000, maxFramerate: 24, scaleResolutionDownBy: 2 }));
check('encoding: path not known is the relayed one', same(videoEncoding(640, 480, null), videoEncoding(640, 480, true)));

// ---------- the path ----------
const cand = (id: string, kind: 'local' | 'remote', candidateType: string) => ({ id, type: `${kind}-candidate`, candidateType });
const pair = (id: string, local: string, remote: string, more: Record<string, unknown> = {}) => ({ id, type: 'candidate-pair', localCandidateId: local, remoteCandidateId: remote, state: 'succeeded', ...more });
const transport = (selected?: string) => ({ id: 'T1', type: 'transport', ...(selected ? { selectedCandidatePairId: selected } : {}) });
const noise = [{ id: 'A1', type: 'inbound-rtp', kind: 'audio' }, { id: 'C1', type: 'codec' }, { type: 'no-id' }];
check('path: host to srflx is direct', pathRelayed([...noise, transport('P1'), pair('P1', 'L1', 'R1'), cand('L1', 'local', 'host'), cand('R1', 'remote', 'srflx')]) === false);
check('path: prflx is direct', pathRelayed([transport('P1'), pair('P1', 'L1', 'R1'), cand('L1', 'local', 'prflx'), cand('R1', 'remote', 'prflx')]) === false);
check('path: my side on the relay', pathRelayed([transport('P1'), pair('P1', 'L1', 'R1'), cand('L1', 'local', 'relay'), cand('R1', 'remote', 'srflx')]) === true);
check('path: their side on the relay', pathRelayed([transport('P1'), pair('P1', 'L1', 'R1'), cand('L1', 'local', 'host'), cand('R1', 'remote', 'relay')]) === true);
check(
  'path: the pair in use counts, not another that worked',
  pathRelayed([transport('P2'), pair('P1', 'L1', 'R1', { nominated: true }), pair('P2', 'L2', 'R1', { nominated: true }), cand('L1', 'local', 'relay'), cand('L2', 'local', 'host'), cand('R1', 'remote', 'srflx')]) === false,
);
check('path: the path changed to the relay', pathRelayed([transport('P1'), pair('P1', 'L1', 'R1'), pair('P2', 'L2', 'R1'), cand('L1', 'local', 'relay'), cand('L2', 'local', 'host'), cand('R1', 'remote', 'srflx')]) === true);
check('path: Firefox (no transport entry, the pair is marked)', pathRelayed([pair('P1', 'L1', 'R1'), pair('P2', 'L2', 'R1', { selected: true }), cand('L1', 'local', 'host'), cand('L2', 'local', 'relay'), cand('R1', 'remote', 'srflx')]) === true);
check('path: neither: the pair that was nominated and worked', pathRelayed([transport(), pair('P1', 'L1', 'R1', { state: 'failed', nominated: true }), pair('P2', 'L2', 'R1', { nominated: true }), cand('L1', 'local', 'relay'), cand('L2', 'local', 'host'), cand('R1', 'remote', 'host')]) === false);
check('path: no pair in use -> not known', pathRelayed([transport(), pair('P1', 'L1', 'R1'), cand('L1', 'local', 'host'), cand('R1', 'remote', 'host')]) === null);
check('path: the pair named is not there -> the marked one', pathRelayed([transport('P9'), pair('P1', 'L1', 'R1', { selected: true }), cand('L1', 'local', 'relay'), cand('R1', 'remote', 'host')]) === true);
check('path: a candidate missing -> not known', pathRelayed([transport('P1'), pair('P1', 'L1', 'R1'), cand('L1', 'local', 'host')]) === null);
check('path: a candidate without its type -> not known', pathRelayed([transport('P1'), pair('P1', 'L1', 'R1'), cand('L1', 'local', 'host'), { id: 'R1', type: 'remote-candidate' }]) === null);
check('path: nothing at all -> not known', pathRelayed([]) === null && pathRelayed(noise) === null);
// A Map's values, as RTCStatsReport gives them.
check('path: any iterable', pathRelayed(new Map(Object.entries({ a: transport('P1'), b: pair('P1', 'L1', 'R1'), c: cand('L1', 'local', 'relay'), d: cand('R1', 'remote', 'host') })).values()) === true);

// ---------- may video be sent? ----------
check('allowed: allowance left: always', videoAllowed(false, false) && videoAllowed(true, false) && videoAllowed(null, false));
check('allowed: allowance used up, direct: yes', videoAllowed(false, true));
check('allowed: allowance used up, relayed: no', !videoAllowed(true, true));
check('allowed: allowance used up, path not known: no', !videoAllowed(null, true));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll call video checks passed');
