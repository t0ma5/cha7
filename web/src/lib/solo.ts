// One sound at a time: a voice note, audio file or video in the chats that
// starts playing pauses any other one that is playing. Only elements marked
// `data-solo` take part, so a call's sound (and the QR scanner's camera) is
// never paused by this.

let on = false;

/** Once, at start (main.ts). */
export function soloPlayback(): void {
  if (on) return;
  on = true;
  // "play" doesn't bubble: listened to on the way down.
  document.addEventListener(
    'play',
    (e) => {
      const t = e.target;
      if (!(t instanceof HTMLMediaElement) || !t.hasAttribute('data-solo')) return;
      for (const m of document.querySelectorAll<HTMLMediaElement>('audio[data-solo], video[data-solo]')) {
        if (m !== t && !m.paused) m.pause();
      }
    },
    true,
  );
}
