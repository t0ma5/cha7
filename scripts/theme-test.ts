// Themes (web/src/lib/theme.ts, web/src/minimal.css): the choice is kept and
// applied, the Minimal theme touches nothing while it is off, and its text
// can be read.
//
//   npm run test:theme

import { readdirSync, readFileSync } from 'node:fs';
import { FILLED, ICONS } from '../web/src/lib/icons.ts';
import { THEMES, THEME_BG, THEME_KEY, applyTheme, loadTheme, setTheme } from '../web/src/lib/theme.ts';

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

// ---------- The icons ----------
const odd = Object.entries(ICONS).filter(([, d]) => !/^M[MmLlHhVvCcSsAaZz0-9 .,-]+$/.test(d));
ok('each icon is a path that can be drawn', odd.length === 0, odd.map(([n]) => n).join(', '));
ok('what is filled is an icon of the app', [...FILLED].every((n) => n in ICONS));
const code = readdirSync(new URL('../web/src/', import.meta.url), { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.svelte'))
  .map((f) => readFileSync(new URL(`../web/src/${f.replaceAll('\\', '/')}`, import.meta.url), 'utf8'))
  .join('\n');
const missing = [...new Set([...code.matchAll(/<Icon name="([^"]+)"/g)].map((m) => m[1]))].filter((n) => !(n in ICONS));
// A "danger" button without "ghost" is green with red words, except in rows, menus and round buttons, which have no fill.
const ROWS = /role="menuitem"|[Cc]lear history|[Dd]elete chat|chats\.remove\(c\.pub\)|eave group|>Block<|Yes, remove them|>End</;
const filled = [...code.matchAll(/^.*<button\b[^>]*class="([^"]*\bdanger\b[^"]*)".*$/gm)]
  .filter((m) => !/\b(ghost|icon-btn)\b/.test(m[1]!) && !ROWS.test(m[0]))
  .map((m) => m[0].trim());
ok('no button that deletes is filled', filled.length === 0, filled.join(' | '));
ok('every icon the pages ask for is there', missing.length === 0, missing.join(', '));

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
ok('the colours of the logo are not changed (the cha7 look and Accept use them)', !/--logo-/.test(css));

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
// Round pictures have the cha7 colours in every theme. 3 to 1: one bold letter, and the name stands next to it.
const avatar = read('../web/src/components/Avatar.svelte');
const appCss = read('../web/src/app.css');
const pale = Array.from({ length: 8 }, (_, i) => `t${i}`).filter((t) => {
  const [, back = '', ink = ''] = new RegExp(`\\.${t} \\{\\s*background: ([^;]+);\\s*color: ([^;]+);`).exec(avatar) ?? [];
  const logo = /^var\(--(logo-[a-z]+)\)$/.exec(back)?.[1];
  return !(contrast(logo ? value(appCss, logo) : back, ink === '#fff' ? '#ffffff' : ink) >= 3);
});
ok('the letter on every picture colour can be read (3 to 1)', pale.length === 0, pale.join(', '));
ok('the picture colours are the same in both themes', !/--logo-[a-z]+:|\.avatar\.?t\d/.test(css));

console.log(failed ? `${failed} failed` : 'All theme tests passed.');
process.exit(failed ? 1 : 0);
