// Demo stand-in for lib/media.ts: the real one, except that files are never
// uploaded or downloaded (the demo's files are all on this page already).

import type { BlobRef } from '@cha7/shared';
import type { Identity } from '../../src/lib/identity.ts';

export * from '../../src/lib/media.ts';

export async function uploadChunks(_me: Identity, _to: string, _ref: BlobRef, _chunks: Uint8Array[], _readers?: string[]): Promise<void> {}

export async function downloadFile(_me: Identity, _ref: BlobRef, _at?: string): Promise<Uint8Array> {
  throw new Error('Demo: no server to download from.');
}
