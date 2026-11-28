// The photo editor's steps (crop, rotate, hide a rectangle) and how each is
// applied to a canvas. The geometry and the pixelation are pure (the unit
// test runs them in Node); only `applyStep` / `renderSteps` touch a canvas.
//
// A photo is edited at its working size (at most 1600 px, see media.ts),
// after decoding and before the one encode that makes the file that is sent.
// Steps are kept as a list: Undo drops the last one and draws the rest again
// from the decoded photo, so nothing is ever "un-hidden" from a result.

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type HideMode = 'black' | 'pixel';
export type EditStep = { t: 'crop'; r: Rect } | { t: 'rot' } | { t: 'hide'; r: Rect; mode: HideMode };

/** A crop keeps at least this many pixels on each side. */
export const MIN_CROP = 16;
/** A hidden rectangle smaller than this (a slip of the finger) is not added. */
export const MIN_HIDE = 4;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * The rectangle between two points of a drag, in whole pixels inside a
 * W x H picture. `square`: the same width and height, growing from the first
 * point towards the second, as large as the picture allows.
 */
export function dragRect(x0: number, y0: number, x1: number, y1: number, W: number, H: number, square = false): Rect {
  const ax = clamp(Math.round(x0), 0, W);
  const ay = clamp(Math.round(y0), 0, H);
  let bx = clamp(Math.round(x1), 0, W);
  let by = clamp(Math.round(y1), 0, H);
  if (square) {
    const side = Math.min(Math.abs(bx - ax), Math.abs(by - ay));
    bx = ax + (bx < ax ? -side : side);
    by = ay + (by < ay ? -side : side);
  }
  return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
}

/** A rectangle cut down to what lies inside a W x H picture (whole pixels; may come out empty). */
export function clipRect(r: Rect, W: number, H: number): Rect {
  const x = clamp(Math.round(r.x), 0, W);
  const y = clamp(Math.round(r.y), 0, H);
  const x2 = clamp(Math.round(r.x + r.w), 0, W);
  const y2 = clamp(Math.round(r.y + r.h), 0, H);
  return { x, y, w: Math.max(0, x2 - x), h: Math.max(0, y2 - y) };
}

/** The rectangle moved by (dx, dy), kept whole inside the picture. */
export function moveRect(r: Rect, dx: number, dy: number, W: number, H: number): Rect {
  return { x: clamp(Math.round(r.x + dx), 0, Math.max(0, W - r.w)), y: clamp(Math.round(r.y + dy), 0, Math.max(0, H - r.h)), w: r.w, h: r.h };
}

export const inRect = (r: Rect, x: number, y: number): boolean => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;

/** Where a crop starts: the whole picture, or (square) the largest square in its middle. */
export function startCrop(W: number, H: number, square: boolean): Rect {
  if (!square) return { x: 0, y: 0, w: W, h: H };
  const s = Math.min(W, H);
  return { x: Math.floor((W - s) / 2), y: Math.floor((H - s) / 2), w: s, h: s };
}

/** Can this selection be cropped to? (Big enough, and not simply the whole picture.) */
export function cropOk(r: Rect | null, W: number, H: number): r is Rect {
  return !!r && r.w >= MIN_CROP && r.h >= MIN_CROP && !(r.x === 0 && r.y === 0 && r.w === W && r.h === H);
}

/** The picture's size after these steps. */
export function sizeAfter(w: number, h: number, steps: readonly EditStep[]): { w: number; h: number } {
  for (const s of steps) {
    if (s.t === 'crop') [w, h] = [s.r.w, s.r.h];
    else if (s.t === 'rot') [w, h] = [h, w];
  }
  return { w, h };
}

/**
 * Side of the blocks a pixelated rectangle is made of: big, so that at most
 * about 6 blocks fit along its longer side whatever its size, and never
 * under 24 px. What is left of a face or a line of text is a handful of flat
 * colours.
 */
export function pixelBlock(r: Rect): number {
  return Math.max(24, Math.ceil(Math.max(r.w, r.h) / 6));
}

/** Colours of a pixelated block are rounded to steps of this (out of 255): fine detail of the average goes too. */
const PIXEL_LEVELS = 32;

/**
 * Pixelates RGBA pixels in place: each `block` x `block` square becomes one
 * flat colour (its average, coarsely rounded, fully opaque). Not a blur: what
 * was inside a block can't be worked back out of one colour. A black box
 * still hides more (it keeps nothing), which is why it is the default.
 */
export function pixelate(data: Uint8ClampedArray, w: number, h: number, block: number): void {
  const b = Math.max(1, Math.floor(block));
  for (let by = 0; by < h; by += b) {
    for (let bx = 0; bx < w; bx += b) {
      const x2 = Math.min(w, bx + b);
      const y2 = Math.min(h, by + b);
      let r = 0;
      let g = 0;
      let bl = 0;
      let n = 0;
      for (let y = by; y < y2; y++) {
        for (let x = bx; x < x2; x++) {
          const i = (y * w + x) * 4;
          r += data[i];
          g += data[i + 1];
          bl += data[i + 2];
          n++;
        }
      }
      if (!n) continue;
      const q = (v: number) => Math.min(255, Math.round(v / n / PIXEL_LEVELS) * PIXEL_LEVELS);
      const cr = q(r);
      const cg = q(g);
      const cb = q(bl);
      for (let y = by; y < y2; y++) {
        for (let x = bx; x < x2; x++) {
          const i = (y * w + x) * 4;
          data[i] = cr;
          data[i + 1] = cg;
          data[i + 2] = cb;
          data[i + 3] = 255;
        }
      }
    }
  }
}

// ---------- On a canvas ----------

function free(c: HTMLCanvasElement): void {
  c.width = 0;
  c.height = 0;
}

/** Applies one step to the canvas, in place (a crop or a turn changes its size). */
export function applyStep(c: HTMLCanvasElement, s: EditStep): void {
  const ctx = c.getContext('2d')!;
  if (s.t === 'hide') {
    const r = clipRect(s.r, c.width, c.height);
    if (!r.w || !r.h) return;
    if (s.mode === 'pixel') {
      const img = ctx.getImageData(r.x, r.y, r.w, r.h);
      pixelate(img.data, r.w, r.h, pixelBlock(r));
      ctx.putImageData(img, r.x, r.y);
    } else {
      ctx.fillStyle = '#000';
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    return;
  }
  // A crop or a turn: through a copy, which is given back right away.
  const tmp = document.createElement('canvas');
  try {
    tmp.width = c.width;
    tmp.height = c.height;
    tmp.getContext('2d')!.drawImage(c, 0, 0);
    if (s.t === 'crop') {
      const r = clipRect(s.r, tmp.width, tmp.height);
      if (!r.w || !r.h) return;
      c.width = r.w;
      c.height = r.h;
      c.getContext('2d')!.drawImage(tmp, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    } else {
      // 90 degrees clockwise.
      c.width = tmp.height;
      c.height = tmp.width;
      const t = c.getContext('2d')!;
      t.setTransform(0, 1, -1, 0, tmp.height, 0);
      t.drawImage(tmp, 0, 0);
      t.setTransform(1, 0, 0, 1, 0, 0);
    }
  } finally {
    free(tmp);
  }
}

/** Draws the decoded photo into `c` and applies the steps in order (what Undo and Reset do). */
export function renderSteps(base: HTMLCanvasElement, c: HTMLCanvasElement, steps: readonly EditStep[]): void {
  c.width = base.width;
  c.height = base.height;
  c.getContext('2d')!.drawImage(base, 0, 0);
  for (const s of steps) applyStep(c, s);
}
