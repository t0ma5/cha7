// Ringing for voice calls, made with WebAudio (no sound files). 'in': a
// two-note ring every 3 s, with vibration where the device has it. 'out': the
// quiet "it's ringing there" tone the caller hears. Browsers stay silent until
// the page has been tapped or clicked once; then the ring is only on screen.

type Kind = 'in' | 'out';

/** [frequency Hz, start s, length s] of one round, and how often it repeats. */
const PATTERNS: Record<Kind, { notes: [number, number, number][]; everyMs: number; vol: number; buzz: number[] }> = {
  in: { notes: [[784, 0, 0.35], [988, 0.4, 0.35], [784, 0.8, 0.35], [988, 1.2, 0.35]], everyMs: 3000, vol: 0.2, buzz: [350, 150, 350, 150, 350] },
  out: { notes: [[440, 0, 1]], everyMs: 4000, vol: 0.05, buzz: [] },
};

/** Starts ringing; the function returned stops it. Never throws. */
export function startRing(kind: Kind): () => void {
  const p = PATTERNS[kind];
  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioContext();
    void ctx.resume().catch(() => {});
  } catch {
    // no WebAudio: vibration and the screen only
  }

  const round = () => {
    if (ctx && ctx.state === 'running') {
      const t0 = ctx.currentTime + 0.05;
      for (const [freq, at, len] of p.notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = freq;
        // Soft start and end: a bare on/off clicks.
        gain.gain.setValueAtTime(0, t0 + at);
        gain.gain.linearRampToValueAtTime(p.vol, t0 + at + 0.03);
        gain.gain.setValueAtTime(p.vol, t0 + at + len - 0.05);
        gain.gain.linearRampToValueAtTime(0, t0 + at + len);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t0 + at);
        osc.stop(t0 + at + len + 0.02);
      }
    }
    if (p.buzz.length) {
      try {
        navigator.vibrate?.(p.buzz);
      } catch {
        // not allowed here
      }
    }
  };

  // The context may need a moment to start: the first round waits for it.
  const first = setTimeout(round, 150);
  const timer = setInterval(round, p.everyMs);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
    try {
      if (p.buzz.length) navigator.vibrate?.(0);
    } catch {
      // not allowed here
    }
    void ctx?.close().catch(() => {});
  };
}
