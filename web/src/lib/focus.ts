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
    // (The box itself may hold the focus: the call screen starts so on a computer.)
    if (e.shiftKey && (document.activeElement === first || document.activeElement === node)) {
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

/**
 * Where an arrow key, Home or End moves the focus in a menu. `groups[i]` is
 * the row item i sits in (items side by side, like the reactions), or null
 * for an ordinary item on its own line. Left / Right move inside a row and
 * wrap; Up / Down leave it as one line, and enter a row at its first item.
 * Returns the new index, or -1 when the key does nothing here. Pure.
 */
export function menuMove(key: string, i: number, groups: readonly unknown[]): number {
  const n = groups.length;
  if (!n) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return n - 1;
  const g = i >= 0 ? groups[i] : null;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    if (g == null) return -1;
    const row: number[] = [];
    groups.forEach((x, k) => {
      if (x === g) row.push(k);
    });
    const at = row.indexOf(i);
    return row[(at + (key === 'ArrowRight' ? 1 : -1) + row.length) % row.length];
  }
  if (key !== 'ArrowDown' && key !== 'ArrowUp') return -1;
  const step = key === 'ArrowDown' ? 1 : -1;
  let next = i < 0 ? (step > 0 ? 0 : n - 1) : (i + step + n) % n;
  // Step over the rest of my own row: a row counts as one line.
  for (let guard = 0; g != null && groups[next] === g && next !== i && guard < n; guard++) next = (next + step + n) % n;
  // Enter a row at its first item.
  const into = groups[next];
  if (into != null && into !== g) next = groups.indexOf(into);
  return next;
}

/** For role="menu": the first item gets focus; arrows, Home and End move between items (Left / Right inside a role="group" row). */
export function menuKeys(node: HTMLElement) {
  const items = () => [...node.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])')];
  queueMicrotask(() => items()[0]?.focus());
  const onKey = (e: KeyboardEvent) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    const next = menuMove(e.key, i, list.map((el) => el.closest('[role="group"]')));
    if (next < 0) return;
    e.preventDefault();
    list[next].focus();
  };
  node.addEventListener('keydown', onKey);
  return { destroy: () => node.removeEventListener('keydown', onKey) };
}
