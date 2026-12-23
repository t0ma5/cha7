// Unit test for stripId3 (web/src/lib/media.ts). Run: node scripts/media-test.ts

import { isGifHead, readGif, stripId3 } from '../web/src/lib/media.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const audio = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8]); // pretend MPEG frames
// ID3v2.4 tag with a 20-byte body (syncsafe size), "Artist" somewhere in it
const body = new TextEncoder().encode('TPE1....Secret Artist'.padEnd(20, '.').slice(0, 20));
const v2 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 20, ...body]);
const v1 = new Uint8Array(128);
v1.set([0x54, 0x41, 0x47]); // "TAG"
v1.set(new TextEncoder().encode('Secret Title'), 3);
const file = new Blob([v2, audio, v1], { type: 'audio/mpeg' });

const out = new Uint8Array(await (await stripId3(file)).arrayBuffer());
check('ID3v2 and ID3v1 removed, audio kept', out.length === audio.length && out.every((x, i) => x === audio[i]));
check('no tag text left', !new TextDecoder().decode(out).includes('Secret'));
const plain = new Blob([audio], { type: 'audio/mpeg' });
check('untagged mp3 unchanged', (await stripId3(plain)) === plain);
const ogg = new Blob([v2, audio], { type: 'audio/ogg' });
check('other formats untouched', (await stripId3(ogg)) === ogg);

// ---------- GIF: animated or not, and what is stripped ----------
{
  const bytes = (...parts: (number[] | string)[]) =>
    new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...new TextEncoder().encode(p)] : p)));
  const head = ['GIF89a', [2, 0, 3, 0, 0x80, 0, 0], [0, 0, 0, 255, 255, 255]] as const; // 2x3, a 2-colour table
  const loop = [0x21, 0xff, 11, ...new TextEncoder().encode('NETSCAPE2.0'), 3, 1, 0, 0, 0];
  const gce = [0x21, 0xf9, 4, 0, 10, 0, 0, 0];
  const frame = [0x2c, 0, 0, 0, 0, 2, 0, 3, 0, 0, 2, 2, 0x4c, 0x01, 0];
  const comment = [0x21, 0xfe, 6, ...new TextEncoder().encode('SECRET'), 0];
  const xmp = [0x21, 0xff, 11, ...new TextEncoder().encode('XMP DataXMP'), 5, ...new TextEncoder().encode('where'), 0];
  const join = (parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));

  const anim = bytes(...head, loop, gce, frame, comment, xmp, gce, frame, [0x3b], 'TRAILING JUNK');
  const info = readGif(anim);
  check('GIF: size and frame count are read', !!info && info.w === 2 && info.h === 3 && info.frames === 2);
  const clean = info ? join(info.parts) : new Uint8Array();
  const txt = new TextDecoder('latin1').decode(clean);
  check('GIF: comments, XMP and trailing bytes are stripped', !txt.includes('SECRET') && !txt.includes('XMP') && !txt.includes('JUNK'));
  check('GIF: the loop count, timing and pictures are kept', txt.includes('NETSCAPE2.0') && clean.length === anim.length - comment.length - xmp.length - 'TRAILING JUNK'.length);
  const again = readGif(clean);
  check('GIF: the cleaned file reads the same', !!again && again.frames === 2 && join(again.parts).length === clean.length);
  const plainGif = bytes(...head, loop, gce, frame, gce, frame, [0x3b]);
  const same = readGif(plainGif);
  check('GIF: a file with nothing to strip comes out byte for byte, in one piece', !!same && same.parts.length === 1 && same.parts[0].length === plainGif.length);
  check('GIF: one picture is not animated', readGif(bytes(...head, gce, frame, [0x3b]))?.frames === 1);
  check('GIF: a cut-off file is refused', readGif(anim.subarray(0, anim.length - 30)) === null && readGif(bytes(...head, gce, frame)) === null);
  check('GIF: told by its first bytes', isGifHead(anim) && isGifHead(bytes('GIF87a')) && !isGifHead(bytes('GIF90a')) && readGif(bytes('PNG....', frame, frame, [0x3b])) === null);
}

// ---------- a voice note's waveform never keeps the note from being sent (web/src/lib/recorder.ts) ----------
{
  const { waveOf } = await import('../web/src/lib/recorder.ts');
  const g = globalThis as Record<string, unknown>;
  const note = new Blob([new Uint8Array(64)]);
  // A decoder that never answers (seen on phones): the note goes without a waveform.
  g.OfflineAudioContext = class {
    decodeAudioData(): Promise<never> {
      return new Promise(() => {});
    }
  };
  const t0 = Date.now();
  const none = await waveOf(note, 60);
  const took = Date.now() - t0;
  check('a decoder that never answers: no waveform, after the wait', none === undefined && took >= 50 && took < 1000);
  // One that answers in time: 48 levels, the loudest part full height.
  g.OfflineAudioContext = class {
    async decodeAudioData(): Promise<{ getChannelData(): Float32Array }> {
      const s = new Float32Array(4800);
      for (let i = 0; i < s.length; i++) s[i] = i < 2400 ? 0.05 : 0.5;
      return { getChannelData: () => s };
    }
  };
  const wave = await waveOf(note, 60);
  check('a decoder that answers in time: the waveform', typeof wave === 'string' && wave.length === 48 && wave.endsWith('v') && wave[0] !== 'v');
  // One that fails: no waveform, at once.
  g.OfflineAudioContext = class {
    async decodeAudioData(): Promise<never> {
      throw new Error('cannot decode');
    }
  };
  check('a decoder that fails: no waveform', (await waveOf(note, 60)) === undefined);
  delete g.OfflineAudioContext;
}

// ---------- a picture's size from its first bytes (web/src/lib/imagesize.ts) ----------
{
  const { HUGE_IMAGE, MAX_IMAGE_PIXELS, MAX_THUMB_SIDE, SIZE_HEAD_BYTES, imageSize, imageSizeOf, isHugeImage, thumbOk, tooManyPixels } = await import('../web/src/lib/imagesize.ts');
  const { PhotoError, decodeToCanvas, thumbUrl } = await import('../web/src/lib/media.ts');
  const { toB64url } = await import('../shared/src/index.ts');
  const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const be16 = (n: number) => [(n >> 8) & 255, n & 255];
  const le16 = (n: number) => [n & 255, (n >> 8) & 255];
  const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
  const le32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
  const str = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const u8 = (...parts: number[][]) => new Uint8Array(parts.flat());
  const is = (b: Uint8Array, w: number, h: number) => {
    const s = imageSize(b);
    return !!s && s.w === w && s.h === h;
  };

  const png = (w: number, h: number) => u8([0x89], str('PNG'), [13, 10, 26, 10], be32(13), str('IHDR'), be32(w), be32(h), [8, 6, 0, 0, 0]);
  check('size: PNG', is(png(1600, 1200), 1600, 1200) && is(png(50_000, 50_000), 50_000, 50_000));
  const gif = (w: number, h: number) => u8(str('GIF89a'), le16(w), le16(h), [0, 0, 0]);
  check('size: GIF', is(gif(320, 200), 320, 200));
  const bmp = (w: number, h: number) => u8(str('BM'), le32(0), le32(0), le32(54), le32(40), le32(w), le32(h), [1, 0, 24, 0]);
  check('size: BMP (a negative height is a height)', is(bmp(800, 600), 800, 600) && is(bmp(800, -600), 800, 600));
  /** A JPEG: `before` bytes of application segments, then the frame header. */
  const jpeg = (w: number, h: number, before = 0, sof = 0xc0) => {
    const segs: number[][] = [];
    for (let left = before; left > 0; ) {
      const n = Math.min(left, 60_000);
      segs.push([0xff, 0xe1], be16(n + 2), new Array(n).fill(0x41));
      left -= n;
    }
    return u8([0xff, 0xd8], ...segs, [0xff, 0xdb], be16(4), [0, 0], [0xff, sof], be16(17), [8], be16(h), be16(w), [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], [0xff, 0xda], be16(2));
  };
  check('size: JPEG, baseline and progressive', is(jpeg(4032, 3024), 4032, 3024) && is(jpeg(4032, 3024, 0, 0xc2), 4032, 3024));
  check('size: JPEG behind its EXIF data (which may hold a smaller picture of its own)', is(jpeg(16_320, 12_240, 50_000), 16_320, 12_240));
  check('size: a JPEG cut off before its frame header has no size yet', imageSize(jpeg(100, 100, 5000).subarray(0, 3000)) === null);
  check('size: picture data before any frame header is no JPEG read here', imageSize(u8([0xff, 0xd8, 0xff, 0xda], be16(2), [0, 0, 0, 0, 0, 0])) === null);
  const riff = (kind: string, body: number[]) => u8(str('RIFF'), le32(body.length + 12), str('WEBP'), str(kind), le32(body.length), body);
  check('size: WebP, lossy', is(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(1600), ...le16(1067), 0, 0, 0, 0]), 1600, 1067));
  const vp8l = (w: number, h: number) => le32(((w - 1) | ((h - 1) << 14)) >>> 0);
  check('size: WebP, lossless', is(riff('VP8L', [0x2f, ...vp8l(640, 480), 0, 0, 0, 0, 0]), 640, 480));
  check('size: WebP, extended (an animation: its canvas)', is(riff('VP8X', [0x02, 0, 0, 0, ...le24(16_383), ...le24(16_383)]), 16_384, 16_384));
  const box = (type: string, body: number[]) => [...be32(body.length + 8), ...str(type), ...body];
  const ispe = (w: number, h: number) => box('ispe', [0, 0, 0, 0, ...be32(w), ...be32(h)]);
  const heic = u8(box('ftyp', str('heic')), box('meta', [0, 0, 0, 0, ...box('iprp', box('ipco', [...ispe(512, 512), ...ispe(8064, 6048), ...ispe(512, 512)]))]));
  check('size: HEIC / AVIF: the whole picture, not one of its tiles', is(heic, 8064, 6048));
  check('size: nothing read from other files, a name or a type', imageSize(str('%PDF-1.7 ....................') as unknown as Uint8Array) === null && imageSize(new Uint8Array(0)) === null && imageSize(new Uint8Array(64)) === null && imageSize(u8(str('ID3'), new Array(40).fill(0))) === null);

  check('limit: 250 megapixels', MAX_IMAGE_PIXELS === 250_000_000 && HUGE_IMAGE.includes('250 megapixels'));
  check('limit: a 200-megapixel phone photo is under it', !tooManyPixels({ w: 16_320, h: 12_240 }) && !tooManyPixels({ w: 15_811, h: 15_811 }));
  check('limit: 20,000 x 20,000 and up is over it', tooManyPixels({ w: 20_000, h: 20_000 }) && tooManyPixels({ w: 65_535, h: 65_535 }) && tooManyPixels({ w: 250_000_001, h: 1 }));

  // A whole file: the first part, and the rest only where it can tell more.
  const file = (b: Uint8Array, type = 'image/jpeg') => new Blob([b as Uint8Array<ArrayBuffer>], { type });
  check('file: a small PNG that states 50,000 x 50,000 is huge', (await isHugeImage(file(png(50_000, 50_000), 'image/png'))) === true);
  check('file: an ordinary photo is not', (await isHugeImage(file(jpeg(4032, 3024, 30_000)))) === false);
  const deep = jpeg(30_000, 30_000, SIZE_HEAD_BYTES + 100_000);
  check('file: a JPEG whose frame header lies past the first part is still measured', deep.length > SIZE_HEAD_BYTES && (await imageSizeOf(file(deep)))?.w === 30_000 && (await isHugeImage(file(deep))) === true);
  check('file: what is not a picture read here is not "huge" (it is handled as before)', (await isHugeImage(new Blob([new Uint8Array(1000)]))) === false && (await imageSizeOf(new Blob(['hello']))) === null);

  // Before decoding: a picture over the limit is refused without the decoder being asked.
  const g = globalThis as Record<string, unknown>;
  let decodes = 0;
  g.createImageBitmap = async () => {
    decodes++;
    throw new Error('no decoder in this test');
  };
  const huge = await decodeToCanvas(file(png(40_000, 40_000), 'image/png')).then(() => null, (e: unknown) => e);
  check('decode: a picture over the limit is refused before it is decoded, with a clear line', huge instanceof PhotoError && huge.code === 'huge' && huge.message === HUGE_IMAGE && decodes === 0);
  const raw = await decodeToCanvas(file(new Uint8Array(500), 'image/heic')).then(() => null, (e: unknown) => e);
  check('decode: a picture this browser can not read says so (and is never taken for another kind of failure)', raw instanceof PhotoError && raw.code === 'unreadable' && decodes === 1);
  delete g.createImageBitmap;

  // The small preview inside a message.
  const small = toB64url(jpeg(40, 30));
  const bomb = toB64url(jpeg(60_000, 60_000));
  const late = toB64url(jpeg(60_000, 60_000, 4000));
  check('preview: an ordinary one is shown', thumbOk(small) && thumbUrl(small).startsWith('data:image/jpeg;base64,') && MAX_THUMB_SIDE === 512);
  check('preview: one that states a huge picture is not shown', !thumbOk(bomb) && thumbUrl(bomb) === '' && !thumbOk(late));
  check('preview: one whose size can not be read is shown as before; none is none', thumbOk(toB64url(new Uint8Array(30))) && thumbUrl(undefined) === '' && thumbUrl('') === '');
  check('preview: asked twice, the same answer', thumbUrl(bomb) === '' && thumbUrl(small) === thumbUrl(small));
}

if (failures) {
  console.log(`${failures} media check(s) failed.`);
  process.exit(1);
}
console.log('All media checks passed.');
