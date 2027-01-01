import '@fontsource-variable/inter';
import { mount } from 'svelte';
import './app.css';
import './minimal.css';
import App from './App.svelte';
import { initPwa } from './lib/pwa.ts';
import { trackViewport } from './lib/viewport.ts';
import { watchForUpdates } from './lib/update.svelte.ts';
import { applyTextSize } from './lib/textsize.ts';
import { applyTheme } from './lib/theme.ts';
import { soloPlayback } from './lib/solo.ts';
import { saveThroughShell } from './lib/shell.ts';

// Before anything is drawn: the chosen look and text size (no jump after the first frame).
applyTheme();
applyTextSize();

initPwa();
trackViewport();
watchForUpdates();
soloPlayback();
saveThroughShell();

// Opening an invite/contact link while the app is already loaded only changes
// the hash; reload so App reads it like a fresh visit.
window.addEventListener('hashchange', () => {
  if (location.hash.length > 1) location.reload();
});

mount(App, { target: document.getElementById('app')! });
