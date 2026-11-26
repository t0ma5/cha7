// Text size (Settings › General): Small / Normal / Large, for this device.
//
// One number does it: `--text-scale` on the root element scales the root font
// size (app.css), and everything sized in rem follows. The choice is kept in
// localStorage, not in the database: it holds nothing private, and it has to
// be readable before the app (and with the app lock on, before the unlock),
// so the page is drawn in the right size from the first frame.

export type TextSize = 'small' | 'normal' | 'large';

export const TEXT_SIZES: readonly { id: TextSize; label: string }[] = [
  { id: 'small', label: 'Small' },
  { id: 'normal', label: 'Normal' },
  { id: 'large', label: 'Large' },
];

export const TEXT_SIZE_KEY = 'cha7-text-size';

export function loadTextSize(): TextSize {
  try {
    const v = localStorage.getItem(TEXT_SIZE_KEY);
    return v === 'small' || v === 'large' ? v : 'normal';
  } catch {
    return 'normal'; // storage blocked: the default size
  }
}

/** Puts the size on the page (`data-text` on <html>; app.css has the numbers). */
export function applyTextSize(size: TextSize = loadTextSize()): void {
  const root = document.documentElement;
  if (size === 'normal') root.removeAttribute('data-text');
  else root.setAttribute('data-text', size);
}

export function setTextSize(size: TextSize): void {
  try {
    if (size === 'normal') localStorage.removeItem(TEXT_SIZE_KEY);
    else localStorage.setItem(TEXT_SIZE_KEY, size);
  } catch {
    // storage blocked: it lasts until the page is closed
  }
  applyTextSize(size);
}
