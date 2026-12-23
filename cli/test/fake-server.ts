// A stand-in for the cha7 server, on 127.0.0.1, for cli/test/flow-test.ts.
// It speaks the parts of the protocol the command line uses and checks what
// the real server checks there (signatures, Origin, envelope shape, key
// epochs), with the same shared code. It is NOT the Worker: quotas, stranger
// limits, hold-and-forward, membership via the registry and the rest are
// only covered by scripts/cli-smoke.ts against real dev servers.

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import {
  H_FROM,
  H_READERS,
  H_SIG,
  H_TS,
  MEMBER_HEADER,
  PUSH_HEADER,
  RETRY_HEADER,
  authSigningBytes,
  challengeSigningBytes,
  certGetSigningBytes,
  certShape,
  serverKeyFrom,
  signCert,
  signInstance,
  PROTOCOL_VERSION,
  verifyCert,
  randomBytes,
  blobPutSigningBytes,
  blobSharePutSigningBytes,
  currentRkey,
  envKeyOk,
  envelopeSigningBytes,
  joinSigningBytes,
  parseClientFrame,
  parseEnvelope,
  parseInboxPath,
  parseReaders,
  rkeyGetSigningBytes,
  rkeySigningBytes,
  toB64url,
  utf8,
  type ClientFrame,
  type Envelope,
  type Rkey,
} from '../../shared/src/index.ts';
import { verify } from '../../web/src/lib/identity.ts';

interface Inbox {
  rkeys: Rkey[];
  /** Waiting envelopes, with their seq. */
  queue: { seq: number; env: Envelope }[];
  sockets: Set<WebSocket>;
  blobs: Map<string, { chunks: Uint8Array[]; readers: string[] | null; from: string }>;
  frames: ClientFrame[];
  /** Was the last send marked to wake the recipient? */
  pushes: number;
  /** Sends marked as a retry (RETRY_HEADER). */
  retries: number;
}

const sha256 = async (b: Uint8Array<ArrayBuffer>) => toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', b)));

export class FakeServer {
  base = '';
  inboxes = new Map<string, Inbox>();
  /** SHA-256 of inviteRedeem(token), as the registry stores it. */
  invites = new Set<string>();
  /** The next send to this inbox is answered 410 once (their key "changed"). */
  stale = new Set<string>();
  /** Everything refused, for the test to look at. */
  refused: string[] = [];
  /** Key lookups answered, per inbox. */
  keyGets = new Map<string, number>();
  /** Sends to this inbox are answered 429 with `Retry-After: <seconds>` (a limit that ends then). */
  wait = new Map<string, number>();
  /** Connects to this inbox are taken and closed at once with 1013 `wait <seconds>` (the inbox is over its daily limit). */
  closeWait = new Map<string, number>();
  /** What got here, per inbox: POSTs to /send, and connects that were signed right. */
  sends = new Map<string, number>();
  connects = new Map<string, number>();
  /** Other devices the hello lists for every account (ids), besides the one that connects. */
  extraDevices: string[] = [];
  /** Every envelope taken, in order. */
  accepted: Envelope[] = [];
  private server: http.Server;
  private seq = Date.now() * 1000;

  constructor() {
    const wss = new WebSocketServer({ noServer: true });
    this.server = http.createServer((req, res) => void this.onRequest(req, res).catch(() => res.writeHead(500).end()));
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', this.base);
      const route = parseInboxPath(url.pathname.split('/').slice(2));
      const inbox = route?.action === 'ws' ? this.inboxes.get(route.inbox) : undefined;
      const q = url.searchParams;
      const origin = req.headers.origin ?? '';
      const ok =
        route && inbox && origin === this.base && /^[A-Za-z0-9_-]{22}$/.test(q.get('d') ?? '') &&
        verify(route.inbox, q.get('s') ?? '', authSigningBytes(route.inbox, origin, Number(q.get('ts')), q.get('d') ?? ''));
      if (!ok || !route || !inbox) {
        this.refused.push(`ws ${origin === this.base ? 401 : 403}`);
        socket.end(`HTTP/1.1 ${origin === this.base ? 401 : 403} Refused\r\n\r\n`);
        return;
      }
      this.connects.set(route.inbox, (this.connects.get(route.inbox) ?? 0) + 1);
      const wait = this.closeWait.get(route.inbox);
      if (wait !== undefined) {
        this.refused.push('ws 1013');
        wss.handleUpgrade(req, socket, head, (ws) => ws.close(1013, `wait ${wait}`));
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.onSocket(route.inbox, inbox, ws, q.get('d')!));
    });
  }

  listen(): Promise<void> {
    return new Promise((resolve) =>
      this.server.listen(0, '127.0.0.1', () => {
        this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
        resolve();
      }),
    );
  }

  close(): void {
    for (const i of this.inboxes.values()) for (const s of i.sockets) s.terminate();
    this.server.close();
  }

  /** A member with an inbox (the registry's "activate"). */
  addMember(pub: string, rkeys: Rkey[] = []): Inbox {
    const inbox: Inbox = { rkeys, queue: [], sockets: new Set(), blobs: new Map(), frames: [], pushes: 0, retries: 0 };
    this.inboxes.set(pub, inbox);
    return inbox;
  }

  /** Puts an envelope into its recipient's inbox, as a POST /send would. */
  accept(env: Envelope): void {
    const inbox = this.inboxes.get(env.to);
    if (!inbox) return;
    const item = { seq: ++this.seq, env };
    this.accepted.push(env);
    inbox.queue.push(item);
    for (const ws of inbox.sockets) ws.send(JSON.stringify({ t: 'msgs', envs: [env], ks: [item.seq] }));
  }

  private rkState(inbox: Inbox) {
    const last = inbox.rkeys[inbox.rkeys.length - 1];
    return last ? { ...(currentRkey(inbox.rkeys, Date.now()) ?? last), to: last.e } : null;
  }

  /** Sockets that answered their challenge wrongly, or sent something else first. */
  authRefused = 0;
  /** The next challenge is answered as if the signature were wrong (once). */
  failAuth = false;

  private onSocket(pub: string, inbox: Inbox, ws: WebSocket, device: string): void {
    // As the inbox: a challenge first; the socket is the device's only once it comes back signed.
    const challenge = toB64url(randomBytes(32));
    let authed = false;
    let helloCert = '';
    ws.on('close', () => void inbox.sockets.delete(ws));
    ws.on('message', (data) => {
      const s = data.toString();
      if (s === 'ping') return ws.send('pong');
      const f = parseClientFrame(s);
      if (!authed) {
        const ok = f?.t === 'auth' && !this.failAuth && verify(pub, f.s, challengeSigningBytes(pub, this.base, device, challenge));
        this.failAuth = false;
        if (!ok) {
          this.authRefused++;
          this.refused.push('ws auth');
          return ws.close(4005, 'auth');
        }
        authed = true;
        inbox.sockets.add(ws);
        const devices = [{ id: device, added: 1, seen: 1, push: false, on: true }, ...this.extraDevices.map((id) => ({ id, added: 1, seen: 1, push: false, on: false }))];
        ws.send(JSON.stringify({ t: 'hello', device, devices, vapid: '', maxFile: 10 * 1024 * 1024, keep: 30 * 86_400_000, maxGroup: 10, rk: this.rkState(inbox), ...(helloCert && this.helloCert ? { cert: helloCert } : {}) }));
        if (inbox.queue.length)
          ws.send(JSON.stringify({ t: 'msgs', envs: inbox.queue.map((q) => q.env), ks: inbox.queue.map((q) => q.seq), ...(this.gotAll ? { got: inbox.queue.map((_, i) => i) } : {}) }));
        return;
      }
      if (!f || f.t === 'auth') {
        this.refused.push(`frame ${s.slice(0, 40)}`);
        return ws.close(1008);
      }
      inbox.frames.push(f);
      if (f.t === 'ack') {
        inbox.queue = inbox.queue.filter((q) => !f.keys.some((k) => k.k === q.seq && k.id === q.env.id && k.from === q.env.from));
      } else if (f.t === 'rkeys') {
        let status = 200;
        if (f.mode === 'first' && inbox.rkeys.length) status = 409;
        else {
          const held = new Map((f.mode === 'reset' ? [] : inbox.rkeys).map((r) => [r.e, r]));
          for (const r of f.keys) {
            const have = held.get(r.e);
            if (have && (have.x !== r.x || have.m !== r.m)) status = 409;
            else if (!verify(pub, r.sig, rkeySigningBytes(pub, r.e, r.x, r.m))) status = 400;
            else held.set(r.e, r);
          }
          if (status === 200) inbox.rkeys = [...held.values()].sort((a, b) => a.e - b.e);
        }
        ws.send(JSON.stringify({ t: 'rkeys', s: status, rk: this.rkState(inbox) }));
      }
    });
    // The certificate for the hello is signed first (it is async), then the challenge goes out.
    void this.issue(pub).then((c) => {
      helloCert = c;
      ws.send(JSON.stringify({ t: 'challenge', c: challenge }));
    });
  }

  // ---------- Membership certificates (shared/src/cert.ts), as the real server makes and checks them ----------

  private key = serverKeyFrom(utf8('stand-in server CERT_KEY, 32 bytes or more'));
  /** The server's public key. */
  async pub(): Promise<string> {
    return (await this.key).pub;
  }
  /** GET /api/instance answered. */
  instanceGets = 0;
  /** Every hello carries a certificate. False: it does not (the bot must ask over HTTP when it needs one). */
  helloCert = true;
  /** Certificates are made as if it were this much later (negative: they are ended already when handed out). */
  certShift = 0;
  /** GET /inbox/<key>/cert answered, per inbox. */
  certGets = new Map<string, number>();
  /** The next request with a certificate is answered 401 once, whatever the certificate (the server's clock "disagrees"). */
  refuseCertOnce = false;

  /** GET /inbox/<key>/cert answers 404 (the account was removed). */
  certGone = false;

  /** A certificate for `pub`, as the server would hand out now. */
  async issue(pub: string): Promise<string> {
    return signCert(await this.key, pub, Date.now() + this.certShift);
  }

  /** A real certificate for `pub`, made as if it were `shift` ms from now (negative: older; -8 days: ended). */
  async issueAt(pub: string, shift: number): Promise<string> {
    return signCert(await this.key, pub, Date.now() + shift);
  }

  /** The status for a request from `pub` with this certificate header: 0 = good. */
  private async certStatus(pub: string, header: string): Promise<number> {
    if (this.refuseCertOnce) {
      this.refuseCertOnce = false;
      return 401;
    }
    const shape = certShape(header, Date.now());
    if (shape === 'expired') return 401;
    if (shape === 'bad') return 403;
    return (await verifyCert((await this.key).pub, pub, header, Date.now())) ? 0 : 403;
  }

  /** What waits in an inbox is sent marked as "another device of the account has it" (`got`). */
  gotAll = false;

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    const body = new Uint8Array(Buffer.concat(parts));
    const url = new URL(req.url ?? '/', this.base);
    const seg = url.pathname.split('/').filter(Boolean);
    const h = (name: string) => String(req.headers[name.toLowerCase()] ?? '');
    const end = (status: number, text = '', more: Record<string, string> = {}) => {
      if (status >= 400) this.refused.push(`${req.method} ${seg.slice(0, 1).join('/')}/${seg[seg.length - 1]} ${status}`);
      res.writeHead(status, { 'Content-Type': text.startsWith('{') ? 'application/json' : 'text/plain', ...more }).end(text);
    };

    if (seg[0] === 'api' && seg[1] === 'instance' && req.method === 'GET') {
      this.instanceGets++;
      return end(200, JSON.stringify(await signInstance(await this.key, this.base, PROTOCOL_VERSION, url.searchParams.get('n') ?? '')));
    }

    if (seg[0] === 'api' && seg[1] === 'join' && req.method === 'POST') {
      const b = JSON.parse(Buffer.from(body).toString('utf8')) as { kind: string; secret: string; pub: string; ts: number; sig: string };
      if (b.kind !== 'invite' || !verify(b.pub, b.sig, joinSigningBytes((await this.key).pub, 'invite', b.secret, b.pub, b.ts))) return end(401);
      if (!this.inboxes.has(b.pub)) {
        const hash = await sha256(utf8(b.secret));
        if (!this.invites.delete(hash)) return end(403, 'Invite is invalid, expired or already used.');
        this.addMember(b.pub);
      }
      return end(200, JSON.stringify({ cert: await this.issue(b.pub), admin: false }));
    }

    const route = seg[0] === 'inbox' ? parseInboxPath(seg.slice(1)) : null;
    if (!route) return end(404);
    const inbox = this.inboxes.get(route.inbox);

    if (route.action === 'cert' && req.method === 'GET') {
      if (!verify(route.inbox, h(H_SIG), certGetSigningBytes((await this.key).pub, route.inbox, Number(h(H_TS))))) return end(401);
      if (!inbox || this.certGone) return end(404);
      this.certGets.set(route.inbox, (this.certGets.get(route.inbox) ?? 0) + 1);
      return end(200, JSON.stringify({ cert: await signCert(await this.key, route.inbox, Date.now()) }));
    }

    if (route.action === 'key' && req.method === 'GET') {
      const from = h(H_FROM);
      if (!verify(from, h(H_SIG), rkeyGetSigningBytes(route.inbox, from, Number(h(H_TS))))) return end(401);
      const no = await this.certStatus(from, h(MEMBER_HEADER));
      if (no) return end(no);
      this.keyGets.set(route.inbox, (this.keyGets.get(route.inbox) ?? 0) + 1);
      const r = inbox ? currentRkey(inbox.rkeys, Date.now()) : null;
      return r ? end(200, JSON.stringify(r)) : end(404);
    }

    if (route.action === 'send' && req.method === 'POST') {
      this.sends.set(route.inbox, (this.sends.get(route.inbox) ?? 0) + 1);
      const wait = this.wait.get(route.inbox);
      if (wait !== undefined) return end(429, '', { 'Retry-After': String(wait) });
      const env = parseEnvelope(JSON.parse(Buffer.from(body).toString('utf8')));
      if (!env || env.to !== route.inbox) return end(400);
      const no = await this.certStatus(env.from, h(MEMBER_HEADER));
      if (no) return end(no);
      if (!verify(env.from, env.sig, envelopeSigningBytes(env))) return end(400);
      if (!envKeyOk(env, Date.now())) return end(410);
      if (this.stale.delete(route.inbox)) return end(410);
      if (inbox && h(PUSH_HEADER) === '1') inbox.pushes++;
      if (inbox && h(RETRY_HEADER) === '1') inbox.retries++;
      this.accept(env);
      return end(202);
    }

    if (route.action === 'blob' && req.method === 'PUT') {
      const from = h(H_FROM);
      const total = Number(url.searchParams.get('n'));
      const ts = Number(h(H_TS));
      const hash = await sha256(body);
      const readers = parseReaders(req.headers[H_READERS.toLowerCase()] === undefined ? undefined : h(H_READERS), route.inbox);
      if (readers === null || (readers && from !== route.inbox)) return end(400);
      const signed = readers ? blobSharePutSigningBytes(route.inbox, route.blobId, route.idx, total, ts, hash, readers) : blobPutSigningBytes(route.inbox, route.blobId, route.idx, total, ts, hash);
      if (!verify(from, h(H_SIG), signed)) return end(401);
      const no = await this.certStatus(from, h(MEMBER_HEADER));
      if (no) return end(no);
      if (inbox) {
        const blob = inbox.blobs.get(route.blobId) ?? { chunks: [], readers: readers ?? null, from };
        blob.chunks[route.idx] = body;
        inbox.blobs.set(route.blobId, blob);
      }
      return end(202);
    }
    end(405);
  }
}
