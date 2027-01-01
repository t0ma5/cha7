// Theme (Settings › General): the cha7 look or "Minimal", for this device.
//
// The choice sets `data-theme` on the root element; minimal.css has all that
// differs. Kept in localStorage, like the text size (textsize.ts) and for the
// same reason: it has to be readable before the app lock is opened, so the
// page is drawn in the right look from the first frame.

export type Theme = 'cha7' | 'minimal';

export const THEMES: readonly { id: Theme; label: string }[] = [
  { id: 'cha7', label: 'cha7' },
  { id: 'minimal', label: 'Minimal' },
];

export const THEME_KEY = 'cha7-theme';

/** The page's background in each theme, for the browser's own bars (`theme-color`). The same as --bg in the CSS. */
export const THEME_BG: Record<Theme, string> = { cha7: '#0b0d12', minimal: '#111111' };

export function loadTheme(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === 'minimal' ? 'minimal' : 'cha7';
  } catch {
    return 'cha7'; // storage blocked: the default look
  }
}

const listeners: ((theme: Theme) => void)[] = [];
/** Called with each theme that is put on the page (look.svelte.ts). */
export function onTheme(fn: (theme: Theme) => void): void {
  listeners.push(fn);
}

/** Puts the theme on the page (`data-theme` on <html>, and the colour of the browser's bars). */
export function applyTheme(theme: Theme = loadTheme()): void {
  const root = document.documentElement;
  if (theme === 'cha7') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_BG[theme]);
  for (const fn of listeners) fn(theme);
}

export function setTheme(theme: Theme): void {
  try {
    if (theme === 'cha7') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {
    // storage blocked: it lasts until the page is closed
  }
  applyTheme(theme);
}
