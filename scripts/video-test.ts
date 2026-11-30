// Unit test for video messages: how a clip is planned to fit the size limit
// (web/src/lib/videoplan.ts), the `video` kind in the payload parser
// (shared/src/payload.ts), in a P2P chat's file header (lib/p2pwire.ts), and
// in previews, view once and exports. Run: npm run test:video

import { MAX_CHUNKS, MAX_MEDIA_BYTES, MAX_VIDEO_SIDE, VIDEO_MIMES, decodePayload, onceFits, type Payload } from '../shared/src/index.ts';
import {
  VIDEO_AUDIO_BITRATE, VIDEO_AUDIO_LOW, VIDEO_MAX_SECONDS, VIDEO_THUMB_BYTES, VIDEO_TIERS, VideoError,
  fitSize, looksLikeVideo, planVideo, secondsText, videoSecondsThatFit,
} from '../web/src/lib/videoplan.ts';
import { fileHead } from '../web/src/lib/p2pwire.ts';
import { preview } from '../web/src/lib/batch.ts';
import { onceIcon, onceKindOf, onceName, cleanOnce } from '../web/src/lib/once.ts';
import { chatToText } from '../web/src/lib/export.ts';
import type { Message } from '../web/src/lib/db.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const MB = 1024 * 1024;

// ---------- Size ----------
check('size: 1080p lands on 720p, sides even', same(fitSize(1920, 1080, VIDEO_TIERS[0]), { w: 1280, h: 720 }) && same(fitSize(1080, 1920, VIDEO_TIERS[0]), { w: 720, h: 1280 }));
check('size: never scaled up', same(fitSize(320, 240, VIDEO_TIERS[0]), { w: 320, h: 240 }));
check('size: odd sides become even', (() => { const s = fitSize(641, 481, VIDEO_TIERS[2]); return s.w % 2 === 0 && s.h % 2 === 0 && s.w <= 640 && s.h <= 362; })());
check('size: a square clip is held by the short side', same(fitSize(2000, 2000, VIDEO_TIERS[0]), { w: 720, h: 720 }));
check('size: an ultra-wide clip is held by the long side', (() => { const s = fitSize(3840, 1080, VIDEO_TIERS[0]); return s.w === 1280 && s.h === 360; })());

// ---------- The plan ----------
// The default setting (10 MB) first; the built-in maximum (25 MB) below.
const TEN = 10 * MB;
const plan = (o: Partial<Parameters<typeof planVideo>[0]>) => planVideo({ dur: 20, w: 1920, h: 1080, hasAudio: true, maxBytes: TEN, ...o });
const bytesOf = (r: ReturnType<typeof planVideo>, dur: number) => (r.ok ? ((r.plan.video + r.plan.audio) * dur) / 8 : Infinity);
{
  const r = plan({});
  check('a short clip: 720p at the good rate, stereo sound, 30 fps at most', r.ok && r.plan.w === 1280 && r.plan.h === 720 && r.plan.video === VIDEO_TIERS[0].target && r.plan.audio === VIDEO_AUDIO_BITRATE && !r.plan.mono && r.plan.fps === 30);
}
{
  const r = plan({ dur: 60 });
  check('a minute: still 720p, the rate follows from the length', r.ok && r.plan.w === 1280 && r.plan.video < VIDEO_TIERS[0].target && r.plan.video >= VIDEO_TIERS[0].min);
  check('and it fits the limit with room to spare', bytesOf(r, 60) <= TEN * 0.93);
}
{
  const r = plan({ dur: 120 });
  check('two minutes: 480p', r.ok && Math.max(r.plan.w, r.plan.h) === 854 && bytesOf(r, 120) <= TEN * 0.93, JSON.stringify(r));
}
{
  const r = plan({ dur: 200 });
  check('over three minutes: 360p', r.ok && Math.max(r.plan.w, r.plan.h) === 640 && bytesOf(r, 200) <= TEN * 0.93, JSON.stringify(r));
}
{
  const fits = videoSecondsThatFit(TEN, true);
  const edge = plan({ dur: fits - 1 });
  check('just under what fits: the smallest picture, mono sound', edge.ok && edge.plan.mono && edge.plan.audio === VIDEO_AUDIO_LOW && edge.plan.video >= VIDEO_TIERS[2].min, JSON.stringify(edge));
  const r = plan({ dur: fits + 30 });
  check('too long: refused, with the seconds that would fit', !r.ok && r.why === 'too-long' && r.fits === fits && fits > 200 && fits < 300, JSON.stringify(r));
  check('without sound a little more fits', videoSecondsThatFit(TEN, false) > fits);
}
check('a lower server limit means shorter clips', (() => { const r = plan({ dur: 60, maxBytes: 1 * MB }); return !r.ok && r.why === 'too-long' && r.fits < 60 && r.fits > 15; })());
check('every plan under the limit, whatever the length', [1, 5, 15, 45, 90, 150, 220, 260].every((d) => { const r = plan({ dur: d }); return !r.ok || bytesOf(r, d) <= TEN; }));
{
  // 25 MB, the most an admin can allow: the same steps, each reached later.
  const big = (dur: number) => plan({ dur, maxBytes: MAX_MEDIA_BYTES });
  const side = (r: ReturnType<typeof planVideo>) => (r.ok ? Math.max(r.plan.w, r.plan.h) : 0);
  check('25 MB: a short clip is no bigger than at 10 MB (the good rate is the top)', (() => { const r = big(20); return r.ok && r.plan.video === VIDEO_TIERS[0].target; })());
  check('25 MB: three minutes still 720p, five 480p, eight 360p', side(big(180)) === 1280 && side(big(300)) === 854 && side(big(480)) === 640);
  check('25 MB: every plan under the limit', [1, 30, 100, 200, 340, 500, 600].every((d) => { const r = big(d); return r.ok && bytesOf(r, d) <= MAX_MEDIA_BYTES * 0.93; }));
  check('25 MB: ten minutes fit; longer is refused whatever the limit', big(VIDEO_MAX_SECONDS).ok && videoSecondsThatFit(MAX_MEDIA_BYTES, true) > VIDEO_MAX_SECONDS && (() => { const r = big(VIDEO_MAX_SECONDS + 1); return !r.ok && r.why === 'too-long' && r.fits === VIDEO_MAX_SECONDS; })());
}
check('never a higher rate than the clip came with', (() => { const r = plan({ dur: 60, srcBytes: 3 * MB }); return r.ok && r.plan.video + r.plan.audio <= (3 * MB * 8) / 60 + 1 && r.plan.w === 1280; })());
check('but never under a floor', (() => { const r = plan({ dur: 60, srcBytes: 100_000 }); return r.ok && r.plan.video === 150_000; })());
check('no sound track: nothing planned for sound', (() => { const r = plan({ hasAudio: false }); return r.ok && r.plan.audio === 0 && !r.plan.mono; })());
check('frame rate: kept when lower, capped at 30', (() => { const a = plan({ fps: 24 }); const b = plan({ fps: 60 }); return a.ok && a.plan.fps === 24 && b.ok && b.plan.fps === 30; })());
check('a second try asks for less', (() => { const a = plan({ dur: 60 }); const b = plan({ dur: 60, scale: 0.7 }); return a.ok && b.ok && b.plan.video + b.plan.audio < (a.plan.video + a.plan.audio) * 0.75; })());
check('a small clip is not scaled up', (() => { const r = plan({ w: 480, h: 270 }); return r.ok && r.plan.w === 480 && r.plan.h === 270; })());
check('nonsense is refused', [plan({ dur: 0 }), plan({ dur: NaN }), plan({ w: 0 }), plan({ maxBytes: 0 }), plan({ dur: Infinity })].every((r) => !r.ok && r.why === 'bad'));
check('longer than ten minutes is not looked at', (() => { const r = plan({ dur: VIDEO_MAX_SECONDS + 1, maxBytes: 1e12 }); return !r.ok && r.why === 'too-long' && r.fits <= VIDEO_MAX_SECONDS; })());
check('"about N fit"', secondsText(266) === 'about 4 minutes' && secondsText(75) === 'about a minute' && secondsText(47) === 'about 45 seconds' && secondsText(3) === 'about 3 seconds');
check('a video by type, or by name when the browser gives no type', looksLikeVideo('video/quicktime', 'x') && looksLikeVideo('', 'clip.MOV') && looksLikeVideo('', 'a.mp4') && !looksLikeVideo('', 'a.txt') && !looksLikeVideo('application/pdf', 'a.mp4') && !looksLikeVideo('audio/mp4', 'a.m4a'));
check('the preview fits the payload', Math.ceil((VIDEO_THUMB_BYTES * 4) / 3) <= 8 * 1024);
check('a VideoError says why', new VideoError('too-long', 'x').code === 'too-long' && new VideoError('too-long', 'x') instanceof Error);

// ---------- The payload ----------
const raw = (p: unknown) => decodePayload(new TextEncoder().encode(JSON.stringify(p)));
const blob = { id: 'b'.padEnd(22, 'b'), key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 2, size: 2 * MB };
const video = { t: 'media', kind: 'video', name: 'Me', blob, mime: 'video/mp4', w: 1280, h: 720, dur: 12, thumb: 'abc_-' };
{
  const p = raw(video);
  check('a video message is taken, with its size, length and preview', p?.t === 'media' && p.kind === 'video' && p.mime === 'video/mp4' && p.w === 1280 && p.h === 720 && p.dur === 12 && p.thumb === 'abc_-');
  check('WebM too', raw({ ...video, mime: 'video/webm' })?.t === 'media');
  check('only the two types the app encodes', VIDEO_MIMES.length === 2 && ['video/quicktime', 'video/x-matroska', 'video/ogg', 'text/html', 'image/svg+xml', 'application/octet-stream', 'audio/mp4', 'image/jpeg', ''].every((mime) => raw({ ...video, mime }) === null));
  check('a video type on another kind is refused', raw({ ...video, kind: 'image' }) === null && raw({ ...video, kind: 'audio', w: undefined, h: undefined }) === null && raw({ t: 'media', kind: 'file', name: 'Me', blob, mime: 'video/mp4', fname: 'a.mp4' }) === null);
  check('a video without a size, or with a broken one, is refused', [{ w: undefined }, { h: undefined }, { w: 0 }, { w: 1.5 }, { h: MAX_VIDEO_SIDE + 1 }, { w: '1280' }, { w: -2 }].every((o) => raw({ ...video, ...o }) === null));
  check('a video has no file name', raw({ ...video, fname: 'holiday.mp4' }) === null);
  check('a video is never part of an album', raw({ ...video, al: 'a'.padEnd(22, 'l') }) === null);
  check('view once: taken without a preview, refused with one', raw({ ...video, thumb: undefined, once: true })?.t === 'media' && raw({ ...video, once: true }) === null);
  check('a caption, a quote of a video, a disappearing video', (() => { const p = raw({ ...video, caption: 'look', ttl: 3600, reply: { id: 'm'.padEnd(22, 'x'), author: 'A'.repeat(43), kind: 'video', snippet: 'Video' } }); return p?.t === 'media' && p.caption === 'look' && p.ttl === 3600 && p.reply?.kind === 'video'; })());
  check('in a group', raw({ ...video, g: 'g'.padEnd(22, 'G') })?.t === 'media');
  check('too big a file is refused', raw({ ...video, blob: { ...blob, size: MAX_MEDIA_BYTES + 1, n: MAX_CHUNKS } }) === null);
  const sync: Payload | null = raw({ t: 'sync', op: 'msg', peer: 'A'.repeat(43), msg: { id: 'm'.padEnd(22, 'x'), ts: 5, kind: 'video', text: 'cap', media: { blob, mime: 'video/mp4', w: 640, h: 360, dur: 3 } } });
  check('my other devices get the copy', sync?.t === 'sync' && sync.op === 'msg' && sync.msg.kind === 'video' && sync.msg.media?.mime === 'video/mp4' && sync.msg.media.w === 640);
  check('view once copy: the kind and nothing else', (() => { const p = raw({ t: 'sync', op: 'msg', peer: 'A'.repeat(43), msg: { id: 'm'.padEnd(22, 'x'), ts: 5, kind: 'video', text: '', once: 'video' } }); return p?.t === 'sync' && p.op === 'msg' && p.msg.once === 'video'; })());
  check('view once label goes with the kind', onceFits('video', 'video') && !onceFits('video', 'image') && !onceFits('image', 'video') && !onceFits('voice', 'video'));
}

// ---------- P2P chat ----------
{
  const head = { id: 'm'.padEnd(22, 'x'), kind: 'video', mime: 'video/webm', size: 5 * MB, name: 'video.webm', w: 720, h: 1280, dur: 9 };
  const h = fileHead(head);
  check('P2P: a video header is taken', h?.kind === 'video' && h.w === 720 && h.h === 1280 && h.dur === 9);
  check('P2P: only the two types, and never without a size', fileHead({ ...head, mime: 'video/quicktime' }) === null && fileHead({ ...head, mime: 'application/octet-stream' }) === null && fileHead({ ...head, w: undefined }) === null && fileHead({ ...head, h: 5000 }) === null);
  check('P2P: a file is still never given a size or a length', fileHead({ ...head, kind: 'file', mime: 'application/octet-stream' }) === null && fileHead({ id: head.id, kind: 'file', mime: 'application/octet-stream', size: 5, name: 'a.mp4' })?.kind === 'file');
}

// ---------- Previews, view once, export ----------
{
  const row = (over: Partial<Message>): Message => ({ peer: 'A'.repeat(43), id: 'm'.padEnd(22, 'x'), out: false, kind: 'video', text: '', ts: 1_700_000_000_000, status: 'seen', ...over });
  check('chat list: "Video", with its caption', preview(row({})) === 'Video' && preview(row({ text: 'the *dog*' })) === 'Video: the dog');
  check('view once: named, with its own icon; a damaged kind is refused', onceKindOf('video') === 'video' && onceName('video') === 'Video' && onceIcon('video') === 'video' && cleanOnce({ st: 'closed', k: 'video' }, false)?.k === 'video' && cleanOnce({ st: 'closed', k: 'movie' }, false) === null);
  const text = chatToText([row({}), row({ id: 'n'.padEnd(22, 'x'), text: 'at the lake' })], 'Bea', 'Me');
  check('export: a "[video]" line, with the caption', /\[video\]\s*$/m.test(text) && text.includes('[video] at the lake'), text);
}

console.log(failures === 0 ? '\nAll video tests passed.' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
