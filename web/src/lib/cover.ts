// "Hide cha7 in the app switcher": while the app is in the background, a
// plain cover (the logo on the background colour) lies over everything, so
// the picture the phone or computer keeps of the app shows no chats. It goes
// when the app is back in front.
//
// Only what is drawn changes: the page under the cover keeps running (a call,
// a P2P chat, an upload). The cover goes up when the page is hidden or about
// to be (`visibilitychange`, `pagehide`), and on phones and tablets also when
// the window loses focus, which is the earliest sign of the app switcher
// there. Not on computers: there a window loses focus whenever another one is
// clicked, while it stays in full view. And not when losing focus is the
// app's own doing or would be in the way: a file picker or passkey sheet just
// opened, a call or a P2P chat is on (the same signals the app lock's
// auto-lock uses).

import { lockBusy, lockHeld } from './lock.svelte.ts';

const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/**
 * Starts covering the app in the background while `enabled()` says so.
 * Returns the function that stops it (and takes the cover away).
 */
export function watchCover(enabled: () => boolean): () => void {
  let el: HTMLElement | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;

  const hide = () => {
    if (poll) clearInterval(poll);
    poll = null;
    el?.remove();
    el = null;
  };
  const show = () => {
    if (el || !enabled()) return;
    el = document.createElement('div');
    el.className = 'app-cover';
    el.setAttribute('aria-hidden', 'true');
    const logo = document.createElement('span');
    logo.className = 'logo big';
    el.append(logo);
    // Still there although the app is in front (a focus event that never came): a tap takes it away.
    el.addEventListener('pointerdown', hide);
    document.body.append(el);
  };
  const front = () => !document.hidden && document.hasFocus();

  const onVisibility = () => (document.hidden ? show() : hide());
  const onBlur = (e: FocusEvent) => {
    if (e.target !== window || !touch || lockBusy() || lockHeld()) return;
    show();
    // Some browsers bring the window back without a focus event (after a permission prompt).
    if (el && !poll) {
      poll = setInterval(() => {
        if (front()) hide();
      }, 400);
    }
  };
  const onFocus = (e: FocusEvent) => {
    if (e.target === window && !document.hidden) hide();
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', show);
  window.addEventListener('pageshow', hide);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', show);
    window.removeEventListener('pageshow', hide);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    hide();
  };
}
