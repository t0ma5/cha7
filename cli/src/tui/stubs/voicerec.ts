// Stands in for web/src/lib/voicerec.svelte.ts in the terminal client: no
// microphone is ever opened.

export const voiceRec: { pub: string | null; live: boolean; seconds: number } = { pub: null, live: false, seconds: 0 };
export function cancelVoiceRec(): void {}
export function parkVoiceRec(): Promise<void> {
  return Promise.resolve();
}
