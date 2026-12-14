// For the test scripts that open an inbox socket themselves (smoke, cli-smoke,
// load, hibernation): the connect as an app does it. The URL is signed (inbox,
// Origin, time, device); the inbox then sends a challenge, and only when that
// comes back signed is the socket the device's (it says hello).

import { authSigningBytes, challengeSigningBytes } from '../shared/src/index.ts';

/** What is used of a `ws` socket here (the CLI's own typing of `ws` is a small one). */
interface Sock {
  send(data: string): void;
  on(event: 'message', fn: (data: { toString(): string }) => void): unknown;
  off(event: 'message', fn: (data: { toString(): string }) => void): unknown;
  once(event: 'close', fn: () => void): unknown;
}

export interface Signer {
  pub: string;
  sign: (d: Uint8Array) => string;
}

/** The signed URL of `u`'s inbox socket. `base`: the server (http...), which is also the Origin. */
export function inboxWsUrl(base: string, u: Signer, device: string, origin = base, ts = Date.now()): string {
  return `${base.replace(/^http/, 'ws')}/inbox/${u.pub}/ws?ts=${ts}&s=${u.sign(authSigningBytes(u.pub, origin, ts, device))}&d=${device}`;
}

/** The `auth` frame that answers a `challenge` frame (its text), or null if `raw` is not one. */
export function authAnswer(raw: string, u: Signer, origin: string, device: string): string | null {
  if (!raw.startsWith('{"t":"challenge"')) return null;
  const c = (JSON.parse(raw) as { c?: unknown }).c;
  if (typeof c !== 'string') return null;
  return JSON.stringify({ t: 'auth', s: u.sign(challengeSigningBytes(u.pub, origin, device, c)) });
}

/**
 * Answers the challenge on `ws` when it comes. Resolves with the inbox's
 * hello (the socket is usable from then on), or null if the socket closed
 * first. Never rejects.
 */
export function answerChallenge(ws: Sock, u: Signer, origin: string, device: string): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const on = (d: { toString(): string }) => {
      const s = d.toString();
      const a = authAnswer(s, u, origin, device);
      if (a) return ws.send(a);
      if (!s.startsWith('{"t":"hello"')) return;
      ws.off('message', on);
      resolve(JSON.parse(s) as Record<string, unknown>);
    };
    ws.on('message', on);
    ws.once('close', () => resolve(null));
  });
}
