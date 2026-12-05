// The Light in a video call (CallScreen.svelte): a frame of plain colour
// around the call screen that lights my face, and the "Too dark?" hint that
// offers it. Nothing here leaves the device. The numbers and the maths are
// pure functions, unit-tested in scripts/callvideo-test.ts.

/** Brightness = how wide the frame is, in px. */
export const LIGHT_MIN_PX = 8;
export const LIGHT_MAX_PX = 40;
export const LIGHT_DEFAULT_PX = 22;

/** Warmth = the colour temperature, in kelvin. */
export const LIGHT_MIN_K = 2700;
export const LIGHT_MAX_K = 6500;
export const LIGHT_DEFAULT_K = 4000;

export interface LightPrefs {
  px: number;
  k: number;
}

const clamp = (v: unknown, min: number, max: number, def: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : def);

export const clampLightPx = (v: unknown): number => clamp(v, LIGHT_MIN_PX, LIGHT_MAX_PX, LIGHT_DEFAULT_PX);
export const clampLightK = (v: unknown): number => clamp(v, LIGHT_MIN_K, LIGHT_MAX_K, LIGHT_DEFAULT_K);

/** The warmest colour (2700 K, a light bulb): amber-white. The coolest (6500 K) is pure white. */
const WARM = [255, 167, 87] as const;

/**
 * The colour of the light. Between 2700 K (amber-white) and 6500 K (pure
 * white), in even steps of 1/K (mired): that is how warmth looks even to the eye.
 */
export function kelvinToRgb(kelvin: number): [number, number, number] {
  const k = clampLightK(kelvin);
  const t = (1 / k - 1 / LIGHT_MAX_K) / (1 / LIGHT_MIN_K - 1 / LIGHT_MAX_K); // 1 warm … 0 white
  return [0, 1, 2].map((i) => Math.round(255 + (WARM[i] - 255) * t)) as [number, number, number];
}

export function kelvinToCss(kelvin: number): string {
  const [r, g, b] = kelvinToRgb(kelvin);
  return `rgb(${r} ${g} ${b})`;
}

// ---------- Saved on this device ----------

// localStorage, like the text size (lib/textsize.ts): it holds nothing private.
// Only brightness and warmth: the light itself starts off in every call.
export const LIGHT_KEY = 'cha7-ring-light';

/** What was saved, or the defaults for anything missing or broken. */
export function parseLightPrefs(raw: string | null | undefined): LightPrefs {
  let o: Record<string, unknown> = {};
  try {
    const x: unknown = raw ? JSON.parse(raw) : null;
    if (typeof x === 'object' && x !== null) o = x as Record<string, unknown>;
  } catch {
    // not JSON: the defaults
  }
  return { px: clampLightPx(o.px), k: clampLightK(o.k) };
}

export function loadLightPrefs(): LightPrefs {
  try {
    return parseLightPrefs(localStorage.getItem(LIGHT_KEY));
  } catch {
    return parseLightPrefs(null); // storage blocked: the defaults
  }
}

export function saveLightPrefs(p: LightPrefs): void {
  try {
    localStorage.setItem(LIGHT_KEY, JSON.stringify({ px: clampLightPx(p.px), k: clampLightK(p.k) }));
  } catch {
    // storage blocked: it lasts until the page is closed
  }
}

// ---------- "Too dark?" ----------

/** My camera's picture is drawn this small to be measured. */
export const DARK_W = 32;
export const DARK_H = 18;
/** One look every so often. */
export const DARK_EVERY_MS = 2000;
/** Mean luma (0..1) under this is a dark picture. */
export const DARK_BELOW = 0.18;
/** This many dark looks in a row before the hint shows. */
export const DARK_LOOKS = 2;

/**
 * Mean luma of RGBA pixels (as canvas getImageData gives them), 0 (black) to
 * 1 (white), Rec. 709 weights. No pixels: 1 (nothing to call dark).
 */
export function meanLuma(rgba: ArrayLike<number>): number {
  const n = Math.floor(rgba.length / 4);
  if (n === 0) return 1;
  let sum = 0;
  for (let i = 0; i < n * 4; i += 4) sum += 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
  return sum / (n * 255);
}

/** Dark looks in a row, after one more look: a bright one starts the count again. */
export function darkStreak(streak: number, luma: number): number {
  return luma < DARK_BELOW ? streak + 1 : 0;
}

export const tooDark = (streak: number): boolean => streak >= DARK_LOOKS;
