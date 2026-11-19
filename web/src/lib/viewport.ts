// The on-screen keyboard. Android (with `interactive-widget=resizes-content`
// in index.html) shrinks the page itself; iPhone and iPad lay the keyboard
// over the page instead, so the message box and the last messages end up
// under it. Here the app is sized to what is really visible (the visual
// viewport) through the CSS variable --app-h. Inside the app (not the start
// page, which scrolls as a document), Safari's own "shift the page up to show
// the field" is undone and the field is scrolled into view in its own list,
// so the header stays on screen and the field sits right above the keyboard.

export function trackViewport(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  const update = () => {
    // Pinch zoom also makes the visible area smaller: leave the layout alone then.
    if (Math.abs(vv.scale - 1) > 0.01) return;
    // Rounded down: never a fraction of a pixel taller than the window (no stray scrollbar).
    root.style.setProperty('--app-h', `${Math.floor(vv.height)}px`);
    if (document.querySelector('main.welcome')) return;
    if (window.scrollY !== 0 || vv.offsetTop !== 0) {
      window.scrollTo(0, 0);
      const el = document.activeElement;
      if (el instanceof HTMLElement && el.matches('input, textarea, [contenteditable]')) el.scrollIntoView({ block: 'nearest' });
    }
  };
  // After rotating, or coming back to a Home Screen app, iOS can report a stale
  // height at first: read it again a moment later too.
  const soon = () => {
    update();
    setTimeout(update, 300);
  };
  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  window.addEventListener('resize', soon);
  window.addEventListener('orientationchange', soon);
  window.addEventListener('pageshow', soon);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) soon();
  });
  update();
}
