// Stands in for web/src/lib/update.svelte.ts in the terminal client: the
// program is not a page that can load a newer copy of itself, so nothing is
// looked for and nothing is held back.

export const update = { ready: false };
export function keepOpenChat(_f: () => string | null): void {}
export const takeReopen = (): string | null => null;
export function holdReload(_why: string): () => void {
  return () => {};
}
export function holding<T>(_why: string, work: () => Promise<T>): Promise<T> {
  return work();
}
