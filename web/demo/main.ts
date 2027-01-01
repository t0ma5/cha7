// The demo's entry. lockdown.ts MUST stay the first import: it swaps the
// browser's storage and network before any app code runs (demo/check.mjs
// checks that it does).
import { LOCKDOWN, lockedDown } from './lockdown.ts';
import '@fontsource-variable/inter';
import { mount } from 'svelte';
import '../src/app.css';
import '../src/minimal.css';
import './demo.css';
import { trackViewport } from '../src/lib/viewport.ts';
import { applyTextSize } from '../src/lib/textsize.ts';
import { applyTheme } from '../src/lib/theme.ts';
import { soloPlayback } from '../src/lib/solo.ts';
import DemoApp from './DemoApp.svelte';

const target = document.getElementById('app')!;
if (!lockedDown()) {
  // Never run the app on the real storage of this origin.
  target.textContent = 'This browser could not start the demo safely. Try another browser.';
} else {
  document.documentElement.dataset.demo = LOCKDOWN;
  applyTheme();
  applyTextSize();
  trackViewport();
  soloPlayback();
  mount(DemoApp, { target });
}
