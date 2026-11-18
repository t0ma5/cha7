// Keyboard focus helpers (Svelte actions).

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), audio[controls], [tabindex]:not([tabindex="-1"])';

/**
 * For overlays (gallery, photo viewer, date picker): focus moves inside on
 * open, Tab and Shift+Tab stay inside, and focus goes back to where it was
 * (the button that opened it) on close.
 */
export function trapFocus(node: HTMLElement) {
  const before = document.activeElement as HTMLElement | null;
  const items = () => [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((e) => e.offsetParent !== null || e === document.activeElement);
  queueMicrotask(() => {
    if (!node.contains(document.activeElement)) (items()[0] ?? node).focus();
  });
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const list = items();
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  node.addEventListener('keydown', onKey);
  return {
    destroy() {
      node.removeEventListener('keydown', onKey);
      if (before && document.contains(before)) before.focus();
    },
  };
}

/** For role="menu": the first item gets focus; arrows, Home and End move between items. */
export function menuKeys(node: HTMLElement) {
  const items = () => [...node.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])')];
  queueMicrotask(() => items()[0]?.focus());
  const onKey = (e: KeyboardEvent) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (i + 1) % list.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + list.length) % list.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    if (next < 0 || !list.length) return;
    e.preventDefault();
    list[next].focus();
  };
  node.addEventListener('keydown', onKey);
  return { destroy: () => node.removeEventListener('keydown', onKey) };
}
