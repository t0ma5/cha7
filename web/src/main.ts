import '@fontsource-variable/inter';
import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { initPwa } from './lib/pwa.ts';
import { trackViewport } from './lib/viewport.ts';
import { watchForUpdates } from './lib/update.svelte.ts';

initPwa();
trackViewport();
watchForUpdates();

// Opening an invite/contact link while the app is already loaded only changes
// the hash; reload so App reads it like a fresh visit.
window.addEventListener('hashchange', () => {
  if (location.hash.length > 1) location.reload();
});

mount(App, { target: document.getElementById('app')! });
