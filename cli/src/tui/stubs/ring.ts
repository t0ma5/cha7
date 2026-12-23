// Stands in for web/src/lib/ring.ts in the terminal client: nothing rings.

export function startRing(_kind: string): () => void {
  return () => {};
}
