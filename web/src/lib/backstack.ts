// The phone's back gesture inside a chat. A chat is one step in the browser
// history (Home.svelte), so back returns to the chat list. A page opened over
// the chat (a note, a photo, the gallery, the chat's info) is one more step
// here: back closes it first, and only the next back leaves the chat.

interface Layer {
  close: () => void;
}

const stack: Layer[] = [];
/** Pops caused by our own history moves (a page the app closed itself): nothing to do for them. */
let skip = 0;

/**
 * A page opens over the chat: one more history step. Returns its release,
 * to call whenever that page closes; if back didn't close it, its step is
 * taken back here.
 */
export function openLayer(close: () => void): () => void {
  const l: Layer = { close };
  stack.push(l);
  history.pushState({ cha7: 'layer' }, '');
  return () => {
    const i = stack.indexOf(l);
    if (i < 0) return; // closed by back, or taken along by the chat closing: its step is gone already
    stack.splice(i, 1);
    skip++;
    history.back();
  };
}

/** For Home's popstate: true when this back was ours, or closed a page over the chat (Home then leaves the chat open). */
export function popLayer(): boolean {
  if (skip > 0) {
    skip--;
    return true;
  }
  const l = stack.pop();
  if (!l) return false;
  l.close();
  return true;
}

/**
 * The chat itself is closing (Home): its pages go with it. Returns how many
 * steps they had, for Home to go back past them in the same move (two
 * history moves at once are not safe in every browser).
 */
export function dropLayers(): number {
  const n = stack.length;
  stack.length = 0;
  return n;
}

/** Goes back past `n` steps of pages that were dropped, when nothing else moves the history (another screen opens over a chat). */
export function leaveLayers(n: number): void {
  if (n <= 0) return;
  skip++;
  history.go(-n);
}
