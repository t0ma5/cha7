// Voice drafts: a voice message that was being recorded, or waited in the
// small player, when its chat was closed. It is kept here, in memory only, one
// per chat, and the chat shows it in the player again when it is opened (Send
// or Delete). Nothing is written to disk and nothing is sent: closing the app,
// a reload or the app lock lets go of it. While one is kept, an automatic
// update reload waits (lib/update.svelte.ts).

import { holdReload } from './update.svelte.ts';

export interface VoiceDraft {
  data: Blob;
  mime: string;
  dur: number;
  wave?: string;
}

/** Per chat. A promise: the recorder may still be stopping (and the waveform being read) when the chat is opened again. */
const drafts = new Map<string, Promise<VoiceDraft | null>>();
let release: (() => void) | null = null;

function sync(): void {
  if (drafts.size && !release) release = holdReload('voice draft');
  else if (!drafts.size && release) {
    release();
    release = null;
  }
}

/** Keeps `d` for the chat with `pub` (a newer one takes the place of an older one). */
export function keepVoiceDraft(pub: string, d: Promise<VoiceDraft | null>): void {
  const p = d.catch(() => null);
  drafts.set(pub, p);
  sync();
  // Nothing came of it (too short, nothing recorded): no draft, no hold.
  void p.then((v) => {
    if (!v && drafts.get(pub) === p) {
      drafts.delete(pub);
      sync();
    }
  });
}

/** The chat's voice draft, handed over once (it is no longer kept here). */
export function takeVoiceDraft(pub: string): Promise<VoiceDraft | null> | null {
  const p = drafts.get(pub);
  if (!p) return null;
  drafts.delete(pub);
  sync();
  return p;
}
