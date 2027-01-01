// Themes (web/src/lib/theme.ts, web/src/minimal.css): the choice is kept and
// applied, the Minimal theme touches nothing while it is off, and its text
// can be read.
//
//   npm run test:theme

import { readFileSync } from 'node:fs';
import { FA } from '../web/src/lib/fa.ts';
import { LINES } from '../web/src/lib/lines.ts';
import { THEMES, THEME_BG, THEME_KEY, applyTheme, loadTheme, onTheme, setTheme } from '../web/src/lib/theme.ts';

let failed = 0;
const ok = (name: string, pass: boolean, more = ''): void => {
  if (!pass) failed++;
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass || !more ? '' : ` (${more})`}`);
};

// ---------- The choice ----------
const store = new Map<string, string>();
const attrs = new Map<string, string>();
const meta = new Map<string, string>();
const el = (m: Map<string, string>) => ({ setAttribute: (k: string, v: string) => void m.set(k, v), removeAttribute: (k: string) => void m.delete(k) });
const g = globalThis as unknown as Record<string, unknown>;
const memory = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
const putStorage = (v: unknown): void => void Object.defineProperty(g, 'localStorage', { value: v, configurable: true });
putStorage(memory);
g.document = { documentElement: el(attrs), querySelector: () => el(meta) };

ok('nothing chosen: the cha7 look', loadTheme() === 'cha7');
setTheme('minimal');
ok('Minimal is kept and put on the page', store.get(THEME_KEY) === 'minimal' && attrs.get('data-theme') === 'minimal' && loadTheme() === 'minimal');
ok("the browser's bars follow", meta.get('content') === THEME_BG.minimal);
setTheme('cha7');
ok('back to cha7: nothing left behind', !store.has(THEME_KEY) && !attrs.has('data-theme') && meta.get('content') === THEME_BG.cha7);
store.set(THEME_KEY, 'something else');
ok('an unknown value: the cha7 look', loadTheme() === 'cha7');
putStorage({
  getItem() {
    throw new Error('blocked');
  },
  setItem() {
    throw new Error('blocked');
  },
});
setTheme('minimal');
ok('storage blocked: it still applies until the page is closed', attrs.get('data-theme') === 'minimal' && loadTheme() === 'cha7');
applyTheme();
ok('two themes, cha7 first', THEMES.map((t) => t.id).join() === 'cha7,minimal');

const heard: string[] = [];
onTheme((t) => heard.push(t));
setTheme('minimal');
setTheme('cha7');
ok('components hear of a change (the icons)', heard.join() === 'minimal,cha7');

// ---------- The line icons ----------
const strange = Object.keys(LINES).filter((n) => !(n in FA));
ok('each line icon stands for an icon of the app', strange.length === 0, strange.join(', '));
const bars = ['back', 'close', 'more', 'search', 'image', 'p2p', 'phone', 'calendar', 'lock', 'add-user', 'gear', 'chats', 'attach', 'send', 'mic', 'photos', 'play', 'pause'];
ok('the bars and the message field have all of theirs', bars.every((n) => n in LINES), bars.filter((n) => !(n in LINES)).join(', '));

// ---------- The CSS ----------
const read = (p: string): string => readFileSync(new URL(p, import.meta.url), 'utf8');
const css = read('../web/src/minimal.css').replace(/\/\*[\s\S]*?\*\//g, '');
const app = read('../web/src/app.css');
const rules = css.replace(/@font-face\s*\{[^}]*\}/g, '');
const loose = [...rules.matchAll(/([^{}]+)\{/g)]
  .flatMap((m) => m[1].replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, '').split(','))
  .map((s) => s.trim())
  .filter((s) => s && !s.startsWith(":root[data-theme='minimal']"));
ok('every rule is only for this theme', loose.length === 0, loose.join(' | '));
ok('the logo is left alone', !/--logo-/.test(css));

const value = (text: string, name: string): string => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(text)?.[1] ?? '';
ok('the bars have the page colour in both themes', value(css, 'bg') === THEME_BG.minimal && value(app, 'bg') === THEME_BG.cha7);

const lum = (hex: string): number => {
  const [r, gr, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * gr + 0.0722 * b;
};
const contrast = (a: string, b: string): number => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const names = Array.from({ length: 8 }, (_, i) => `name${i}`);
for (const back of ['bg', 'panel-2']) {
  const low = ['text', 'muted', 'attn', 'danger', ...names].filter((n) => !(contrast(value(css, n), value(css, back)) >= 4.5));
  ok(`all text can be read on --${back} (4.5 to 1)`, low.length === 0, low.join(', '));
}
const pale = Array.from({ length: 8 }, (_, i) => `av${i}`).filter((n) => !(contrast(value(css, n), value(css, 'av-ink')) >= 4.5));
ok('the letter on every picture colour can be read', pale.length === 0, pale.join(', '));

console.log(failed ? `${failed} failed` : 'All theme tests passed.');
process.exit(failed ? 1 : 0);
