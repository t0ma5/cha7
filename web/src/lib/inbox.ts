// Connection to the user's own inbox (WebSocket) plus sending to others (POST).
// Reconnects with exponential backoff and jitter; keepalive pings are answered
// by the DO without waking it.

import {
  MAX_TEXT_BYTES,
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  PUBKEY_RE,
  authSigningBytes,
  envelopeSigningBytes,
  fromB64url,
  fromUtf8,
  parseEnvelope,
  randomBytes,
  toB64url,
  utf8,
  type ClientFrame,
  type Envelope,
} from '@cha7/shared';
import { verify, type Identity } from './identity.ts';

export type Status = 'connecting' | 'online' | 'offline';

export interface Incoming {
  id: string;
  from: string;
  ts: number;
  text: string;
}

export interface InboxOptions {
  onStatus(s: Status): void;
  onMessage(m: Incoming): void;
}

const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

export class Inbox {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  /** Client-side dedupe: delivery is at-least-once and the server is untrusted. */
  private seen = new Set<string>();

  constructor(
    private me: Identity,
    private opts: InboxOptions,
  ) {}

  start(): void {
    this.closed = false;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.ping) clearInterval(this.ping);
    this.ws?.close(1000);
    this.ws = null;
  }

  private connect(): void {
    this.opts.onStatus('connecting');
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    const sig = this.me.sign(authSigningBytes(this.me.pub, location.origin, ts, nonce));
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/inbox/${this.me.pub}/ws?ts=${ts}&n=${nonce}&s=${sig}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.opts.onStatus('online');
      this.ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), PING_MS);
    };
    ws.onmessage = (ev) => this.onFrame(ws, ev.data);
    ws.onclose = () => {
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      if (this.ws === ws) this.ws = null;
      this.opts.onStatus('offline');
      if (!this.closed) this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.attempt);
    this.attempt++;
    const delay = base / 2 + Math.random() * (base / 2);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  private onFrame(ws: WebSocket, data: unknown): void {
    if (typeof data !== 'string' || data === 'pong') return;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    const f = frame as { t?: unknown; envs?: unknown };
    if (f.t !== 'msgs' || !Array.isArray(f.envs)) return;

    const acks: ClientFrame['keys'] = [];
    for (const raw of f.envs) {
      const env = parseEnvelope(raw);
      if (!env) continue;
      // Ack even invalid ones so they don't sit in the inbox forever.
      acks.push({ from: env.from, id: env.id });
      if (env.to !== this.me.pub) continue;
      if (!verify(env.from, env.sig, envelopeSigningBytes(env))) continue;
      const key = `${env.from}:${env.id}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      const text = decodePhase0(env);
      if (text !== null) this.opts.onMessage({ id: env.id, from: env.from, ts: env.ts, text });
    }
    if (acks.length && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: 'ack', keys: acks } satisfies ClientFrame));
    }
  }

  /** Returns the message id, or throws with a user-facing reason. */
  async send(to: string, text: string): Promise<string> {
    if (!PUBKEY_RE.test(to)) throw new Error('That is not a valid contact key.');
    const bytes = utf8(text);
    if (bytes.length === 0) throw new Error('Message is empty.');
    if (bytes.length > MAX_TEXT_BYTES) throw new Error('Message is over 10 KB.');
    const unsigned = {
      v: PROTOCOL_VERSION,
      id: toB64url(randomBytes(16)),
      from: this.me.pub,
      to,
      ts: Date.now(),
      nonce: toB64url(randomBytes(24)),
      // PHASE 0: plaintext. Phase 3 replaces this with XChaCha20-Poly1305.
      ct: toB64url(bytes),
    };
    const env: Envelope = { ...unsigned, sig: this.me.sign(envelopeSigningBytes(unsigned)) };
    const res = await fetch(`/inbox/${to}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: this.me.cert },
      body: JSON.stringify(env),
    });
    if (res.status === 403) throw new Error('Your membership was not accepted. Restore your backup or ask for a new invite.');
    if (res.status !== 202) throw new Error(`Send failed (${res.status}).`);
    return env.id;
  }
}

function decodePhase0(env: Envelope): string | null {
  const b = fromB64url(env.ct);
  if (!b) return null;
  try {
    return fromUtf8(b);
  } catch {
    return null;
  }
}
