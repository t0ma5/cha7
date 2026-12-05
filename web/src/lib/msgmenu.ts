// A message's menu (components/MsgMenu.svelte), while it is open: it closes on
// a tap or click anywhere outside it, on Esc, and when focus moves into the
// message box. The click that closes it does nothing else (it doesn't open the
// photo under it or start a swipe), except in the message box, where it also
// puts the cursor. Shared by the normal chat and the P2P chat.

/** Swallows the click that belongs to the press that just closed the menu. */
export function eatClick(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const eat = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    done();
  };
  // The click comes right after the release; no click at all after a scroll or a drag.
  const released = () => (timer = setTimeout(done, 120));
  const done = () => {
    clearTimeout(timer);
    removeEventListener('click', eat, true);
    removeEventListener('pointerup', released, true);
    removeEventListener('pointercancel', done, true);
  };
  addEventListener('click', eat, true);
  addEventListener('pointerup', released, true);
  addEventListener('pointercancel', done, true);
}

/**
 * Watches for what closes the open menu and calls `close` then. `why`:
 * 'away' a press outside it, 'esc' the Esc key, 'focus' the message box got
 * the focus. `box`: the message box now (asked each time; it may come and go).
 * Returns what stops the watching (the menu closed).
 */
export function watchMenu(close: (why: 'away' | 'esc' | 'focus') => void, box: () => Element | undefined): () => void {
  const away = (e: PointerEvent) => {
    const t = e.target as Element | null;
    if (t?.closest('.menu')) return;
    close('away');
    // The message box: the press goes through, so the cursor lands in it.
    if (t === box()) return;
    // A right-click may open another message's menu (its contextmenu event follows).
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation(); // no swipe, long-press or double-tap starts from this press
    eatClick();
  };
  const esc = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation(); // only the menu closes, nothing under it
    close('esc');
  };
  // Focus moved into the message box (Tab, or a tap on it).
  const focused = (e: FocusEvent) => {
    if (e.target === box()) close('focus');
  };
  addEventListener('pointerdown', away, true);
  addEventListener('keydown', esc, true);
  addEventListener('focusin', focused, true);
  return () => {
    removeEventListener('pointerdown', away, true);
    removeEventListener('keydown', esc, true);
    removeEventListener('focusin', focused, true);
  };
}
