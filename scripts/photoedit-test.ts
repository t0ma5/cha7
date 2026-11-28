// Unit test for the photo editor's geometry and pixelation
// (web/src/lib/photoedit.ts). Run: npm run test:photoedit

import { MIN_CROP, clipRect, cropOk, dragRect, inRect, moveRect, pixelBlock, pixelate, sizeAfter, startCrop, type EditStep } from '../web/src/lib/photoedit.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------- Rectangles ----------
check('drag: any direction gives the same rectangle', same(dragRect(10, 20, 110, 80, 400, 300), { x: 10, y: 20, w: 100, h: 60 }) && same(dragRect(110, 80, 10, 20, 400, 300), { x: 10, y: 20, w: 100, h: 60 }));
check('drag: kept inside the picture, whole pixels', same(dragRect(-50, -5, 999.6, 120.4, 400, 300), { x: 0, y: 0, w: 400, h: 120 }));
check('drag: square takes the shorter side, from the first point', same(dragRect(100, 100, 300, 150, 400, 300, true), { x: 100, y: 100, w: 50, h: 50 }) && same(dragRect(100, 100, 20, 0, 400, 300, true), { x: 20, y: 20, w: 80, h: 80 }));
check('drag: a square at the edge stays square', (() => { const r = dragRect(350, 250, 900, 900, 400, 300, true); return r.w === r.h && r.x + r.w <= 400 && r.y + r.h <= 300; })());
check('clip: cut to the picture; outside is empty', same(clipRect({ x: -10, y: 290, w: 50, h: 50 }, 400, 300), { x: 0, y: 290, w: 40, h: 10 }) && clipRect({ x: 500, y: 0, w: 10, h: 10 }, 400, 300).w === 0);
check('move: stays whole inside the picture', same(moveRect({ x: 10, y: 10, w: 100, h: 50 }, 500, -500, 400, 300), { x: 300, y: 0, w: 100, h: 50 }));
check('inside / outside', inRect({ x: 10, y: 10, w: 10, h: 10 }, 15, 15) && !inRect({ x: 10, y: 10, w: 10, h: 10 }, 25, 15));
check('crop starts as the whole picture, or the middle square', same(startCrop(400, 300, false), { x: 0, y: 0, w: 400, h: 300 }) && same(startCrop(400, 300, true), { x: 50, y: 0, w: 300, h: 300 }) && same(startCrop(300, 401, true), { x: 0, y: 50, w: 300, h: 300 }));
check('crop: not the whole picture, not a sliver, not nothing', !cropOk(startCrop(400, 300, false), 400, 300) && cropOk(startCrop(400, 300, true), 400, 300) && !cropOk({ x: 0, y: 0, w: MIN_CROP - 1, h: 200 }, 400, 300) && !cropOk(null, 400, 300));

// ---------- Size after steps ----------
const steps: EditStep[] = [{ t: 'rot' }, { t: 'crop', r: { x: 0, y: 0, w: 200, h: 100 } }, { t: 'hide', r: { x: 0, y: 0, w: 10, h: 10 }, mode: 'black' }, { t: 'rot' }];
check('size: a turn swaps the sides, a crop sets them, hiding changes nothing', same(sizeAfter(1600, 1200, []), { w: 1600, h: 1200 }) && same(sizeAfter(1600, 1200, [{ t: 'rot' }]), { w: 1200, h: 1600 }) && same(sizeAfter(1600, 1200, steps), { w: 100, h: 200 }));

// ---------- Pixelate ----------
check('blocks: never under 24 px, at most about 6 along the longer side', pixelBlock({ x: 0, y: 0, w: 30, h: 30 }) === 24 && pixelBlock({ x: 0, y: 0, w: 600, h: 90 }) === 100 && Math.ceil(1600 / pixelBlock({ x: 0, y: 0, w: 1600, h: 1200 })) <= 6);
{
  // A 48 x 24 picture of noise, pixelated with 24 px blocks: two flat colours.
  const w = 48;
  const h = 24;
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < px.length; i++) px[i] = (i * 2654435761) >>> 24;
  const before = px.slice();
  pixelate(px, w, h, 24);
  const colours = new Set<string>();
  for (let i = 0; i < px.length; i += 4) colours.add(`${px[i]},${px[i + 1]},${px[i + 2]},${px[i + 3]}`);
  check('pixelate: each block is one flat colour', colours.size <= 2, String(colours.size));
  check('pixelate: opaque, and colours rounded to coarse steps', [...colours].every((c) => { const [r, g, b, a] = c.split(',').map(Number); return a === 255 && [r, g, b].every((v) => v % 32 === 0 || v === 255); }));
  check('pixelate: the pixels really changed', px.some((v, i) => v !== before[i]));

  // Two different pictures with the same block averages end up identical: what was inside a block is gone.
  const a = new Uint8ClampedArray(24 * 24 * 4);
  const b = new Uint8ClampedArray(24 * 24 * 4);
  for (let i = 0; i < a.length; i += 4) {
    const on = (i / 4) % 2 === 0;
    a[i] = a[i + 1] = a[i + 2] = on ? 255 : 1;
    b[i] = b[i + 1] = b[i + 2] = on ? 1 : 255;
    a[i + 3] = b[i + 3] = 255;
  }
  pixelate(a, 24, 24, 24);
  pixelate(b, 24, 24, 24);
  check('pixelate: different content with the same average gives the same result', a.every((v, i) => v === b[i]));
}
{
  // A block that runs over the edge is averaged over what is there.
  const px = new Uint8ClampedArray(5 * 5 * 4).fill(200);
  pixelate(px, 5, 5, 4);
  check('pixelate: edge blocks are handled', px.every((v, i) => (i % 4 === 3 ? v === 255 : v === 192)));
}

console.log(failures === 0 ? '\nAll photo editor tests passed.' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
