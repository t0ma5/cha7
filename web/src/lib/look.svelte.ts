// Which theme is on, for components that draw something else in it (Icon.svelte).
// What only looks different is done in minimal.css, without this.
import { onTheme } from './theme.ts';

export const look = $state({ minimal: document.documentElement.getAttribute('data-theme') === 'minimal' });

onTheme((t) => (look.minimal = t === 'minimal'));
