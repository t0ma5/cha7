// Connection to the user's own inbox (WebSocket) plus sending to others (POST).
// Reconnects with exponential backoff and jitter; keepalive pings are answered
// by the DO without waking it. Messages are acked only after the app has
// stored them, so a crash between receive and save loses nothing.

import {
  MAX_TEXT_BYTES,
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  PUSH_HEADER,
  PUBKEY_RE,
  authSigningBytes,
  envelopeSigningBytes,
  parseEnvelope,
  randomBytes,
  toB64url,
  utf8,
  type ClientFrame,
  type Envelope,
  type Payload,
  type ServerFrame,
} from '@cha7/shared';
import { verify, type Identity } from './identity.ts';
import { openDetailed, seal } from './e2e.ts';

export type Status = 'connecting' | 'online' | 'offline' | 'removed';

/** `retryable`: no network or server trouble, try again later. Otherwise give up. */
export class SendError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status = 0,
  ) {
    super(message);
  }
}

export interface Incoming {
  id: string;
  from: string;
  ts: number;
  payload: Payload;
}

export interface InboxOptions {
  onStatus(s: Status): void;
  /** Must resolve once the message is safely stored (reject = keep it on the server, retry later). */
  onMessage(m: Incoming): Promise<void>;
  /** A message decrypted fine but its type is unknown: this app is out of date. */
  onUnknown?(): void;
  /** Called on every (re)connect; the frame that syncs the contact list, or null to skip. */
  contactsFrame(): Promise<ClientFrame | null>;
  /** This device's id (sent with every connect so the inbox tracks acks per device). */
  deviceId(): string;
  /** First frame after connecting: my devices and the push key. */
  onHello(f: Extract<ServerFrame, { t: 'hello' }>): void;
}

const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

export class Inbox {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  /** Frames are processed one at a time, in order. */
  private queue: Promise<void> = Promise.resolve();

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

  /** Sends a frame if connected; the next connect re-syncs contacts anyway. */
  sendFrame(frame: ClientFrame): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  /** Reconnect immediately (e.g. the tab became visible or the network came back). */
  poke(): void {
    if (this.closed || this.ws) return;
    if (this.timer) clearTimeout(this.timer);
    this.attempt = 0;
    this.connect();
  }

  private connect(): void {
    this.opts.onStatus('connecting');
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    const sig = this.me.sign(authSigningBytes(this.me.pub, location.origin, ts, nonce));
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/inbox/${this.me.pub}/ws?ts=${ts}&n=${nonce}&s=${sig}&d=${this.opts.deviceId()}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.opts.onStatus('online');
      this.ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), PING_MS);
      this.opts
        .contactsFrame()
        .then((f) => f && ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(f)))
        .catch(() => {});
    };
    ws.onmessage = (ev) => {
      this.queue = this.queue.then(() => this.onFrame(ws, ev.data)).catch(() => {});
    };
    ws.onclose = (ev) => {
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      if (this.ws === ws) this.ws = null;
      if (ev.code === 4001) {
        // The server ended this account; reconnecting would only fail.
        this.closed = true;
        this.opts.onStatus('removed');
        return;
      }
      this.opts.onStatus('offline');
      if (!this.closed) this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.attempt);
    this.attempt++;
    const delay = base / 2 + Math.random() * (base / 2);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  private async onFrame(ws: WebSocket, data: unknown): Promise<void> {
    if (typeof data !== 'string' || data === 'pong') return;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    const f = frame as { t?: unknown; envs?: unknown };
    if (f.t === 'hello') {
      const h = frame as Extract<ServerFrame, { t: 'hello' }>;
      if (typeof h.device === 'string' && Array.isArray(h.devices) && typeof h.vapid === 'string') this.opts.onHello(h);
      return;
    }
    if (f.t !== 'msgs' || !Array.isArray(f.envs)) return;

    const acks: { from: string; id: string }[] = [];
    for (const raw of f.envs) {
      const env = parseEnvelope(raw);
      if (!env) continue;
      if (env.to === this.me.pub && verify(env.from, env.sig, envelopeSigningBytes(env))) {
        const { payload, unknown } = openDetailed(this.me.seed, this.me.pub, env);
        if (unknown) {
          // From a newer app: don't ack, so it waits on the server until this app updates.
          this.opts.onUnknown?.();
          continue;
        }
        if (payload) {
          try {
            await this.opts.onMessage({ id: env.id, from: env.from, ts: env.ts, payload });
          } catch {
            continue; // couldn't store it (e.g. storage full): no ack, it comes again later
          }
        }
      }
      // Ack garbage too (bad signature, can't decrypt), so it doesn't sit in the inbox forever.
      acks.push({ from: env.from, id: env.id });
    }
    if (acks.length && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: 'ack', keys: acks } satisfies ClientFrame));
    }
  }

  /** Throws with a user-facing reason on failure. */
  /** `push`: wake the recipient's closed apps (real messages only). */
  async send(to: string, id: string, ts: number, payload: Payload, push = false): Promise<void> {
    if (!PUBKEY_RE.test(to)) throw new SendError('That is not a valid contact key.', false);
    if (payload.t === 'text') {
      const n = utf8(payload.text).length;
      if (n === 0) throw new SendError('Message is empty.', false);
      if (n > MAX_TEXT_BYTES) throw new SendError('Message is over 10 KB.', false);
    }
    const header = { v: PROTOCOL_VERSION, id, from: this.me.pub, to, ts, nonce: toB64url(randomBytes(24)) };
    let ct: string;
    try {
      ct = seal(this.me.seed, header, payload);
    } catch (e) {
      throw new SendError(e instanceof Error ? e.message : 'Could not encrypt.', false);
    }
    const unsigned = { ...header, ct };
    const env: Envelope = { ...unsigned, sig: this.me.sign(envelopeSigningBytes(unsigned)) };
    let res: Response;
    try {
      res = await fetch(`/inbox/${to}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: this.me.cert, [PUSH_HEADER]: push ? '1' : '0' },
        body: JSON.stringify(env),
      });
    } catch {
      throw new SendError('No connection.', true);
    }
    if (res.status === 202) return;
    if (res.status === 403)
      throw new SendError('Your membership was not accepted. Restore your backup or ask for a new invite.', false);
    // 5xx and rate limits: try again later. Other 4xx: this message will never go.
    throw new SendError(`Send failed (${res.status}).`, res.status >= 500 || res.status === 429, res.status);
  }
}
