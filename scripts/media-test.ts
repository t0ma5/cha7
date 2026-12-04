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

if (failures) {
  console.log(`${failures} media check(s) failed.`);
  process.exit(1);
}
console.log('All media checks passed.');
