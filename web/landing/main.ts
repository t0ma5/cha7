// The landing page of cha7.pages.dev (vite.landing.config.ts). No app code:
// only the start page's look, its fonts and the shared components.
import '@fontsource-variable/inter';
import { mount } from 'svelte';
import '../src/app.css';
import Landing from './Landing.svelte';

mount(Landing, { target: document.getElementById('app')! });
