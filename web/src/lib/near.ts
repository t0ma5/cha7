// Tells a view whether its element is near the visible part of the list it
// scrolls in (within about one screen above or below). Photos, audio and files
// use it to load their data only then, and to let it go when far away.
// One IntersectionObserver per scrolling list, shared by all its elements.

type Told = (near: boolean) => void;

interface Pool {
  io: IntersectionObserver;
  told: Map<Element, Told>;
}

const pools = new WeakMap<Element, Pool>();
/** For elements that scroll with the page itself. */
let pagePool: Pool | null = null;

/** The nearest ancestor that scrolls up and down, or null (the page). */
function scroller(node: Element): Element | null {
  for (let p = node.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === 'auto' || o === 'scroll') return p;
  }
  return null;
}

function poolFor(root: Element | null): Pool {
  const have = root ? pools.get(root) : pagePool;
  if (have) return have;
  const told = new Map<Element, Told>();
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) told.get(e.target)?.(e.isIntersecting);
    },
    // One height of the list above and below what is visible.
    { root, rootMargin: '100% 0px' },
  );
  const pool = { io, told };
  if (root) pools.set(root, pool);
  else pagePool = pool;
  return pool;
}

/** Svelte action: calls `tell(true)` when the element comes near the visible area, `tell(false)` when it leaves. */
export function near(node: HTMLElement, tell: Told): { destroy: () => void } {
  if (typeof IntersectionObserver === 'undefined') {
    tell(true);
    return { destroy: () => {} };
  }
  const root = scroller(node);
  const pool = poolFor(root);
  pool.told.set(node, tell);
  pool.io.observe(node);
  return {
    destroy: () => {
      pool.io.unobserve(node);
      pool.told.delete(node);
      if (pool.told.size) return;
      pool.io.disconnect();
      if (root) pools.delete(root);
      else if (pagePool === pool) pagePool = null;
    },
  };
}
