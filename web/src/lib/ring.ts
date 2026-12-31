// Ringing for voice calls, made with WebAudio (no sound files). 'in': a
// two-note ring every 3 s, with vibration where the device has it. 'out': the
// quiet "it's ringing there" tone the caller hears. Browsers stay silent until
// the page has been tapped or clicked once; then the ring is only on screen.
//
// One AudioContext for the whole app. Safari only lets a context start from
// inside a tap or a key press, and a call rings when nobody is tapping: so the
// context is made and started on the first tap or key of the session, then
// put to rest, and woken up for each ring (that needs no tap any more).

import { inShell, tellShell } from './shell.ts';

type Kind = 'in' | 'out';

/** [frequency Hz, start s, length s] of one round, and how often it repeats. */
const PATTERNS: Record<Kind, { notes: [number, number, number][]; everyMs: number; vol: number; buzz: number[] }> = {
  in: { notes: [[784, 0, 0.35], [988, 0.4, 0.35], [784, 0.8, 0.35], [988, 1.2, 0.35]], everyMs: 3000, vol: 0.2, buzz: [350, 150, 350, 150, 350] },
  out: { notes: [[440, 0, 1]], everyMs: 4000, vol: 0.05, buzz: [] },
};

let ctx: AudioContext | null = null;
/** Rings going on right now: the context runs only while there is one. */
let rings = 0;

/** The shared context (made on first use), or null where there is no WebAudio. */
function context(): AudioContext | null {
  if (ctx) return ctx;
  try {
    ctx = new AudioContext();
    // iPhone: a phone call or Siri interrupts the context; when that is over, a ring still going is heard again.
    ctx.onstatechange = wake;
  } catch {
    // no WebAudio: vibration and the screen only
  }
  return ctx;
}

/** A ring is going but the context isn't (interrupted, or the app was put aside): start it again. */
function wake(): void {
  if (rings && ctx && ctx.state !== 'running') void ctx.resume().catch(() => {});
}

/** The first tap or key press: the context starts inside it (Safari takes nothing else), and rests until a call rings. */
function unlock(): void {
  const c = context();
  if (!c) return stopUnlocking();
  void c
    .resume()
    .then(() => {
      if (c.state !== 'running') return; // not this time: the next tap tries again
      stopUnlocking();
      if (!rings) void c.suspend().catch(() => {});
    })
    .catch(() => {});
}

function stopUnlocking(): void {
  removeEventListener('pointerdown', unlock, true);
  removeEventListener('keydown', unlock, true);
}

if (typeof window !== 'undefined' && typeof AudioContext !== 'undefined') {
  addEventListener('pointerdown', unlock, true);
  addEventListener('keydown', unlock, true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) wake();
  });
}

/** Starts ringing; the function returned stops it. Never throws. */
export function startRing(kind: Kind): () => void {
  const p = PATTERNS[kind];
  const c = context();
  /** This ring's own output: taking it away silences what is still scheduled. */
  let out: GainNode | null = null;
  rings++;
  // The Android app in the background rings by itself, louder and over the lock screen: this ring waits until it is opened.
  const outside = inShell && kind === 'in' && document.hidden;
  if (outside) tellShell({ t: 'ring', on: true });
  if (c) {
    try {
      out = c.createGain();
      out.connect(c.destination);
      void c.resume().catch(() => {});
    } catch {
      out = null;
    }
  }

  const round = () => {
    if (outside && document.hidden) return;
    if (c && out && c.state === 'running') {
      const t0 = c.currentTime + 0.05;
      for (const [freq, at, len] of p.notes) {
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.frequency.value = freq;
        // Soft start and end: a bare on/off clicks.
        gain.gain.setValueAtTime(0, t0 + at);
        gain.gain.linearRampToValueAtTime(p.vol, t0 + at + 0.03);
        gain.gain.setValueAtTime(p.vol, t0 + at + len - 0.05);
        gain.gain.linearRampToValueAtTime(0, t0 + at + len);
        osc.connect(gain).connect(out);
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
    if (outside) tellShell({ t: 'ring', on: false });
    clearTimeout(first);
    clearInterval(timer);
    try {
      if (p.buzz.length) navigator.vibrate?.(0);
    } catch {
      // not allowed here
    }
    rings--;
    try {
      out?.disconnect();
    } catch {
      // already gone
    }
    // No ring left: the context rests (a running one keeps the device's audio awake).
    if (!rings && c) void c.suspend().catch(() => {});
  };
}
