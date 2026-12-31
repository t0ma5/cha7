// The Android app (android/) shows this web app in a WebView, which has no
// web push, no notifications and no way to keep a call going in the
// background. For those it puts `cha7Shell` into the page: a small port that
// takes and gives JSON texts. It exists only on the server's own address, and
// only in the page itself (android/, Bridge.kt). In a browser there is none,
// and nothing here does anything.

import type { PushSub } from './push.ts';

type ToShell =
  /** Ask for Android's notification permission. Answer: `perm`. */
  | { t: 'perm' }
  /** Register with the push service for this server key. Answer: `sub`. */
  | { t: 'push'; vapid: string }
  | { t: 'unpush' }
  /** A call rings while the app is in the background: ring there (false: it ended, or was answered elsewhere). */
  | { t: 'ring'; on: boolean }
  /** I am in a call: the app must go on in the background, microphone included. */
  | { t: 'call'; on: boolean };

type FromShell = { t: 'perm'; on: boolean } | ({ t: 'sub' } & Partial<PushSub>);

interface Port {
  postMessage(text: string): void;
  onmessage: ((ev: MessageEvent) => void) | null;
}

const port = typeof window === 'undefined' ? undefined : (window as { cha7Shell?: Port }).cha7Shell;

/** Is this the Android app, and not a browser? */
export const inShell = port !== undefined;

const waiting = new Map<string, Set<(m: FromShell) => void>>();
if (port) {
  port.onmessage = (ev) => {
    let m: FromShell;
    try {
      m = JSON.parse(String(ev.data)) as FromShell;
    } catch {
      return;
    }
    const all = waiting.get(m.t);
    waiting.delete(m.t);
    all?.forEach((done) => done(m));
  };
}

export function tellShell(m: ToShell): void {
  port?.postMessage(JSON.stringify(m));
}

/** Sends `m` and waits for the next answer of the kind `t` (null: none came in time). */
function ask<T extends FromShell['t']>(m: ToShell, t: T, ms: number): Promise<Extract<FromShell, { t: T }> | null> {
  return new Promise((resolve) => {
    const done = (a: FromShell | null) => {
      clearTimeout(timer);
      waiting.get(t)?.delete(done);
      resolve(a as Extract<FromShell, { t: T }> | null);
    };
    const timer = setTimeout(() => done(null), ms);
    const set = waiting.get(t) ?? new Set();
    set.add(done);
    waiting.set(t, set);
    tellShell(m);
  });
}

/** Asks for the notification permission. The person may take their time with the box. */
export const askShellPermission = async (): Promise<boolean> => (await ask({ t: 'perm' }, 'perm', 120_000))?.on === true;

/** This phone's push subscription, or null if there is none to be had (no Google services, no connection). */
export async function shellPush(vapid: string): Promise<PushSub | null> {
  const a = await ask({ t: 'push', vapid }, 'sub', 25_000);
  return a?.endpoint && a.p256dh && a.auth ? { endpoint: a.endpoint, p256dh: a.p256dh, auth: a.auth } : null;
}
