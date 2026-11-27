// Stands in for web/src/lib/diag.ts (the app's connection log in
// localStorage) in the bundled command-line program: lines go to stderr with
// CHA7_DEBUG=1. They hold no message content and no keys.

import { debug } from '../errors.ts';

export function diag(event: string): void {
  debug(event);
}
export function diagFlush(): void {}
export function diagClear(): void {}
export const diagLines = (): string[] => [];
