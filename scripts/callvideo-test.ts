// Unit test for web/src/lib/callvideo.ts: the frames on a call's data channel,
// the SDP that changes a running call, the video caps and reading the path
// (direct or relayed) from the browser's statistics. The statistics are made
// up from the documented shape of RTCStatsReport. Also web/src/lib/ringlight.ts:
// the call light's colour and settings, and the "too dark?" measure.
// Run: node scripts/callvideo-test.ts

import {
  CALL_MAX_SDP_CHARS,
  CAP_DIRECT,
  CAP_RELAYED,
  SCREEN_CAP_DIRECT,
  SCREEN_CAP_RELAYED,
  SCREEN_WANTED,
  changeSdp,
  encodeCallFrame,
  parseCallFrame,
  pathRelayed,
  scaleDown,
  videoAllowed,
  videoCap,
  videoEncoding,
} from '../web/src/lib/callvideo.ts';
import {
  DARK_BELOW,
  DARK_H,
  DARK_LOOKS,
  DARK_W,
  LIGHT_DEFAULT_K,
  LIGHT_DEFAULT_PX,
  LIGHT_MAX_K,
  LIGHT_MAX_PX,
  LIGHT_MIN_K,
  LIGHT_MIN_PX,
  clampLightK,
  clampLightPx,
  darkStreak,
  kelvinToCss,
  kelvinToRgb,
  meanLuma,
  parseLightPrefs,
  tooDark,
} from '../web/src/lib/ringlight.ts';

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
check('frame: a shared screen says so', same(parseCallFrame(encodeCallFrame({ t: 'cam', on: true, screen: true })), { t: 'cam', on: true, screen: true }));
check('frame: a camera frame has no screen mark', encodeCallFrame({ t: 'cam', on: true }) === '{"t":"cam","on":true}' && !('screen' in (parseCallFrame('{"t":"cam","on":true}') ?? {})));
check('frame: a screen that is off is just off', same(parseCallFrame('{"t":"cam","on":false,"screen":true}'), { t: 'cam', on: false }));
check('frame: a screen mark that is not "true" -> ignored', parseCallFrame('{"t":"cam","on":true,"screen":false}') === null && parseCallFrame('{"t":"cam","on":true,"screen":1}') === null);
check('frame: muted / unmuted', same(parseCallFrame(encodeCallFrame({ t: 'mute', on: true })), { t: 'mute', on: true }) && same(parseCallFrame('{"t":"mute","on":false}'), { t: 'mute', on: false }));
check('frame: mute without yes or no -> ignored', parseCallFrame('{"t":"mute"}') === null && parseCallFrame('{"t":"mute","on":"yes"}') === null);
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
// A shared screen: more pixels, fewer pictures a second, never more bits a second than a camera.
check('screen cap: direct is 1080p at 15 a second, in the camera\'s 1.5 Mbps', same(videoCap(false, true), SCREEN_CAP_DIRECT) && SCREEN_CAP_DIRECT.short === 1080 && SCREEN_CAP_DIRECT.long === 1920 && SCREEN_CAP_DIRECT.maxFramerate === 15 && SCREEN_CAP_DIRECT.maxBitrate === CAP_DIRECT.maxBitrate);
check('screen cap: relayed is 720p at 5 a second, in the camera\'s 400 kbps', same(videoCap(true, true), SCREEN_CAP_RELAYED) && SCREEN_CAP_RELAYED.short === 720 && SCREEN_CAP_RELAYED.long === 1280 && SCREEN_CAP_RELAYED.maxFramerate === 5 && SCREEN_CAP_RELAYED.maxBitrate === CAP_RELAYED.maxBitrate);
check('screen cap: a path not known gets the lower cap', same(videoCap(null, true), SCREEN_CAP_RELAYED));
check('screen cap: a camera is not touched by it', same(videoCap(false, false), CAP_DIRECT) && same(videoCap(true), CAP_RELAYED));
check('screen encoding: a 1920x1080 screen goes whole on a direct path', same(videoEncoding(1920, 1080, false, true), { maxBitrate: 1_500_000, maxFramerate: 15, scaleResolutionDownBy: 1 }));
check('screen encoding: a 2560x1440 screen direct -> 1920x1080', Math.abs(videoEncoding(2560, 1440, false, true).scaleResolutionDownBy - 4 / 3) < 1e-9);
check('screen encoding: a 1920x1080 screen through the relay -> 1280x720', same(videoEncoding(1920, 1080, true, true), { maxBitrate: 400_000, maxFramerate: 5, scaleResolutionDownBy: 1.5 }));
check('screen encoding: an upright window (1080x1920) is scaled by its long side', videoEncoding(1080, 1920, true, true).scaleResolutionDownBy === 1.5);
check('screen: the browser is asked for video only, at no more than is sent', SCREEN_WANTED.audio === false && SCREEN_WANTED.video.frameRate.max === SCREEN_CAP_DIRECT.maxFramerate && SCREEN_WANTED.video.width.max === SCREEN_CAP_DIRECT.long);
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

// ---------- the light (lib/ringlight.ts): colour, saved settings, "too dark?" ----------
check('light: 6500 K is pure white', same(kelvinToRgb(6500), [255, 255, 255]) && kelvinToCss(6500) === 'rgb(255 255 255)');
check('light: 2700 K is amber-white', same(kelvinToRgb(2700), [255, 167, 87]));
const mid = kelvinToRgb(LIGHT_DEFAULT_K);
check('light: 4000 K is in between, red full, green over blue', mid[0] === 255 && mid[1] > 167 && mid[1] < 255 && mid[2] > 87 && mid[2] < mid[1], String(mid));
let warmer = true;
for (let k = LIGHT_MIN_K; k < LIGHT_MAX_K; k += 100) {
  const [a, b] = [kelvinToRgb(k), kelvinToRgb(k + 100)];
  if (a[0] !== 255 || b[1] < a[1] || b[2] <= a[2]) warmer = false;
}
check('light: every step up in kelvin is whiter, never the other way', warmer);
check('light: kelvin outside the range is held at its ends', same(kelvinToRgb(1000), kelvinToRgb(2700)) && same(kelvinToRgb(9000), [255, 255, 255]) && same(kelvinToRgb(NaN), mid));
check('light: width is held to 8..40 px', clampLightPx(0) === LIGHT_MIN_PX && clampLightPx(500) === LIGHT_MAX_PX && clampLightPx(22.4) === 22 && clampLightPx('30') === LIGHT_DEFAULT_PX && LIGHT_MIN_PX === 8 && LIGHT_MAX_PX === 40);
check('light: warmth is held to 2700..6500 K', clampLightK(100) === 2700 && clampLightK(1e9) === 6500 && clampLightK(undefined) === LIGHT_DEFAULT_K);
check('light: saved settings are read back', same(parseLightPrefs('{"px":30,"k":5000}'), { px: 30, k: 5000 }));
check('light: nothing saved, junk or half -> defaults', same(parseLightPrefs(null), { px: LIGHT_DEFAULT_PX, k: LIGHT_DEFAULT_K }) && same(parseLightPrefs('{{'), parseLightPrefs(null)) && same(parseLightPrefs('[1]'), parseLightPrefs(null)) && same(parseLightPrefs('{"px":12,"on":true}'), { px: 12, k: LIGHT_DEFAULT_K }));
const px = (r: number, g: number, b: number, n = 1) => new Uint8ClampedArray(Array.from({ length: n }, () => [r, g, b, 255]).flat());
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
check('luma: black 0, white 1', meanLuma(px(0, 0, 0, 4)) === 0 && near(meanLuma(px(255, 255, 255, 4)), 1));
check('luma: green counts most, blue least', near(meanLuma(px(255, 0, 0)), 0.2126) && near(meanLuma(px(0, 255, 0)), 0.7152) && near(meanLuma(px(0, 0, 255)), 0.0722));
check('luma: the mean of all pixels', near(meanLuma(new Uint8ClampedArray([...px(0, 0, 0), ...px(255, 255, 255)])), 0.5));
check('luma: alpha is not counted', near(meanLuma([255, 255, 255, 0]), 1));
check('luma: a 32x18 picture', near(meanLuma(px(51, 51, 51, DARK_W * DARK_H)), 0.2) && DARK_W === 32 && DARK_H === 18);
check('luma: no pixels is not dark', meanLuma([]) === 1 && meanLuma([1, 2, 3]) === 1);
check('dark: under 0.18 counts, 0.18 does not', darkStreak(0, 0.17) === 1 && darkStreak(0, DARK_BELOW) === 0 && DARK_BELOW === 0.18);
check('dark: one dark look is no hint, two in a row are', !tooDark(darkStreak(0, 0.05)) && tooDark(darkStreak(darkStreak(0, 0.05), 0.1)) && DARK_LOOKS === 2);
check('dark: a bright look starts the count again', darkStreak(5, 0.5) === 0 && !tooDark(darkStreak(darkStreak(darkStreak(0, 0.05), 0.5), 0.05)));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll call video checks passed');
