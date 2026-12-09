// `cha7 listen`: the owner's messages as orders.
//
// Stays connected to the bot's inbox. A message that passes every rule of
// orders.ts (signed by the owner's key, 1:1, plain text, fresh, never seen)
// starts the configured command with the message as ONE argument, without a
// shell. One job at a time; more are queued. The owner is told over cha7:
// "Started: ...", "Queued (n ahead)", "Done (exit 0)" + the end of the output,
// "Failed (exit n)" + the end of stderr. /status and /stop are answered here.

import { spawn, type ChildProcess } from 'node:child_process';
import { CliError, debug, warn } from './errors.ts';
import { sleep, type Bot } from './client.ts';
import * as os from 'node:os';
import { firstChars, judgeOrder, listeningText, stoppedText, tailText } from './orders.ts';
import { fillTemplate, type Program } from './template.ts';

const MAX_QUEUE = 20;
/** Of each stream, only the end is kept. */
const KEEP_OUTPUT_CHARS = 64 * 1024;
const KILL_WAIT_MS = 5000;

interface Job {
  id: string;
  text: string;
  started: number;
  child: ChildProcess | null;
  stopped: boolean;
  timedOut: boolean;
}

export interface RunnerOpts {
  program: Program;
  /** The template's arguments after the program. */
  args: string[];
  session?: string;
  /** 0: no limit. */
  timeoutMs: number;
  /** A line for the owner. */
  reply(text: string): void;
  /** Something happened (for the log): never message text. */
  event(name: string, fields: Record<string, string | number>): void;
}

/** One job at a time, the rest in a queue. */
export class Runner {
  private o: RunnerOpts;
  private running: Job | null = null;
  private queue: Job[] = [];
  /** Resolves when nothing runs and nothing waits. */
  private idleWaiters: (() => void)[] = [];

  constructor(o: RunnerOpts) {
    this.o = o;
  }

  add(id: string, text: string): void {
    const job: Job = { id, text, started: 0, child: null, stopped: false, timedOut: false };
    if (!this.running) return this.start(job);
    if (this.queue.length >= MAX_QUEUE) return this.o.reply(`Queue is full (${MAX_QUEUE}). Not queued.`);
    this.queue.push(job);
    this.o.reply(`Queued (${this.queue.length} ahead)`);
  }

  status(): string {
    const r = this.running;
    if (!r) return 'Idle.';
    const mins = Math.floor((Date.now() - r.started) / 60_000);
    return `Running (${mins} min): ${firstChars(r.text)}${this.queue.length ? `\nQueued: ${this.queue.length}` : ''}`;
  }

  /** Kills the running job (and everything it started). `all`: the queue is emptied too. */
  stop(all: boolean): string {
    const dropped = all ? this.queue.splice(0).length : 0;
    const r = this.running;
    if (!r) return dropped ? `Nothing running. ${dropped} queued dropped.` : 'Nothing running.';
    r.stopped = true;
    this.kill(r);
    return `Stopping.${dropped ? ` ${dropped} queued dropped.` : ''}`;
  }

  /** On exit: nothing may outlive the listener. */
  killAll(): void {
    this.queue = [];
    if (this.running) {
      this.running.stopped = true;
      this.kill(this.running);
    }
  }

  idle(): Promise<void> {
    if (!this.running && !this.queue.length) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private start(job: Job): void {
    this.running = job;
    job.started = Date.now();
    const args = [...this.o.program.pre, ...fillTemplate(this.o.args, { text: job.text, id: job.id, session: this.o.session })];
    let out = '';
    let err = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;
    const finish = (line: string, tail: string) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      this.o.event('finished', { id: job.id, result: line });
      this.o.reply(tail ? `${line}\n${tail}` : line);
      this.running = null;
      const next = this.queue.shift();
      if (next) this.start(next);
      else for (const w of this.idleWaiters.splice(0)) w();
    };
    let child: ChildProcess;
    try {
      // No shell, ever: the message is one argument, whatever is in it.
      // The job never gets the bot's passphrase: whatever it runs can't open the bot's key.
      const env = { ...process.env };
      delete env.CHA7_PASSPHRASE;
      child = spawn(this.o.program.file, args, {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so /stop can end everything it started.
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      this.o.reply(`Started: ${firstChars(job.text)}`);
      return finish(`Failed (could not start: ${(e as NodeJS.ErrnoException).code ?? 'error'})`, '');
    }
    job.child = child;
    this.o.event('started', { id: job.id });
    this.o.reply(`Started: ${firstChars(job.text)}`);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (s: string) => void (out = (out + s).slice(-KEEP_OUTPUT_CHARS)));
    child.stderr?.on('data', (s: string) => void (err = (err + s).slice(-KEEP_OUTPUT_CHARS)));
    child.on('error', (e) => finish(`Failed (could not start: ${(e as NodeJS.ErrnoException).code ?? 'error'})`, ''));
    child.on('close', (code, signal) => {
      if (job.stopped) return finish('Stopped.', '');
      if (job.timedOut) return finish('Failed (timed out)', tailText(err || out));
      if (code === 0) return finish('Done (exit 0)', tailText(out));
      finish(`Failed (exit ${code ?? signal ?? '?'})`, tailText(err || out));
    });
    if (this.o.timeoutMs > 0) {
      timer = setTimeout(() => {
        job.timedOut = true;
        this.kill(job);
      }, this.o.timeoutMs);
    }
  }

  private kill(job: Job): void {
    const child = job.child;
    const pid = child?.pid;
    if (!child || !pid || child.exitCode !== null) return;
    if (process.platform === 'win32') {
      // The whole tree: /T. Started without a shell, with fixed arguments.
      const exe = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\taskkill.exe`;
      const k = spawn(exe, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      k.on('error', () => void child.kill());
      return;
    }
    const signal = (s: NodeJS.Signals) => {
      try {
        process.kill(-pid, s); // the process group
      } catch {
        try {
          child.kill(s);
        } catch {
          // gone
        }
      }
    };
    signal('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) signal('SIGKILL');
    }, KILL_WAIT_MS).unref();
  }
}

// ---------- The listener ----------

export interface ListenOpts {
  program: Program;
  args: string[];
  maxAgeMs: number;
  prefix?: string;
  session?: string;
  timeoutMs: number;
  json: boolean;
  /** No "is listening" / "stopped listening" message to the owner. */
  quiet?: boolean;
  /** What the "is listening" message names: the agent (or program) and the folder it works in. */
  agent: string;
  dir: string;
}

const PING_MS = 50_000;
/** A connection is replaced this often, so the rotating keys are pruned and published ahead (as the app does on every connect). */
const REFRESH_MS = 12 * 3600_000;
const POLL_MS = 2000;
const OUTBOX_RETRY_MS = 60_000;
/** On a clean stop, the "stopped listening" message gets this long to leave. */
const GOODBYE_MS = 4000;

function backoff(attempt: number): number {
  const cap = attempt >= 8 ? 10 * 60_000 : 30_000;
  const base = Math.min(cap, 1000 * 2 ** Math.min(attempt, 20));
  return base / 2 + Math.random() * (base / 2);
}

export async function listen(bot: Bot, o: ListenOpts): Promise<number> {
  const owner = bot.store.data.owner;
  if (!owner) throw new CliError('The bot has no owner.', 2);
  const event = (name: string, fields: Record<string, string | number>) => {
    if (o.json) process.stdout.write(JSON.stringify({ event: name, at: Date.now(), ...fields }) + '\n');
    else warn(`${name}${Object.entries(fields).map(([k, v]) => ` ${k}=${v}`).join('')}`);
  };
  const reply = (text: string) => {
    try {
      bot.queueText(text);
    } catch (e) {
      return warn(`could not queue a reply: ${e instanceof Error ? e.message : 'error'}`);
    }
    void bot.flushOutbox().catch(() => {});
  };
  const runner = new Runner({ program: o.program, args: o.args, session: o.session, timeoutMs: o.timeoutMs, reply, event });

  /** Judges every message nobody judged yet. Each id is claimed in the state file first, so it can never run twice. */
  const scan = () => {
    bot.store.reload();
    if (!bot.store.data.inbox.some((m) => m.order === 'new')) return;
    const now = Date.now();
    const claimed = bot.store.update((d) => {
      const out: { m: (typeof d.inbox)[number]; seen: boolean }[] = [];
      for (const m of d.inbox) {
        if (m.order !== 'new') continue;
        m.order = 'done';
        // Already shown by `cha7 read`: it was information, it never becomes an order.
        out.push({ m: { ...m }, seen: d.orders[m.id] !== undefined || !!m.read });
        d.orders[m.id] = now;
      }
      return out;
    });
    const taken: string[] = [];
    for (const { m, seen } of claimed) {
      const v = judgeOrder(
        { id: m.id, from: owner.pub, to: bot.pub, ts: m.ts, kind: m.kind === 'text' ? 'text' : m.kind, text: m.text, once: m.once, fwd: m.fwd },
        { owner: owner.pub, me: bot.pub, now, maxAgeMs: o.maxAgeMs, prefix: o.prefix, seen: () => seen },
      );
      if (!v.ok) {
        event('ignored', { id: m.id, why: v.why });
        continue;
      }
      taken.push(m.id);
      if (v.control === 'status') reply(runner.status());
      else if (v.control === 'stop' || v.control === 'stop-all') reply(runner.stop(v.control === 'stop-all'));
      else {
        event('order', { id: m.id });
        runner.add(m.id, v.text);
      }
    }
    if (taken.length) {
      bot.store.update((d) => {
        for (const m of d.inbox) if (taken.includes(m.id)) m.read = true;
      });
      void bot.receipt('read', taken).catch(() => {});
    }
  };
  const safeScan = () => {
    try {
      scan();
    } catch (e) {
      warn(e instanceof Error ? e.message : 'could not read the state file');
    }
  };

  let stopping = false;
  let exitCode = 0;
  let closed: ((code: number) => void) | null = null;
  bot.onInbox = safeScan;
  bot.onClose = (code) => closed?.(code);

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    runner.killAll();
    stopNow(); // out of a connection, or of a wait between connects
  };
  let stopNow: () => void = () => {};
  const stopped = new Promise<number>((r) => (stopNow = () => r(1000)));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  // Another cha7 process (a `cha7 send` started by the job) may have taken a message first: it is in the state file.
  let mtime = bot.store.mtime();
  const poll = setInterval(() => {
    const now = bot.store.mtime();
    if (now === mtime) return;
    mtime = now;
    safeScan();
  }, POLL_MS);
  const retry = setInterval(() => {
    if (bot.outboxSize && bot.connected) void bot.retryOutbox().catch(() => {});
  }, OUTBOX_RETRY_MS);

  event('listening', { bot: bot.store.data.name, owner: owner.name || owner.pub.slice(0, 8) });
  // Tells the owner it is up. Queued like any reply: it goes out with the first connection and never holds the start back.
  const host = os.hostname();
  if (!o.quiet) reply(listeningText(bot.store.data.name, host, o.agent, o.dir));
  let attempt = 0;
  while (!stopping) {
    let up = 0;
    try {
      await bot.connect();
      up = Date.now();
      debug('connected');
      const gone = new Promise<number>((r) => (closed = r));
      await bot.drain();
      await bot.retryOutbox().catch(() => {});
      safeScan();
      // Keepalive: a dead connection is noticed within a minute. And a fresh connect twice a day.
      const ping = setInterval(() => {
        void bot.alive().then((ok) => {
          if (!ok && bot.connected) {
            debug('no pong: reconnecting');
            bot.close();
            closed?.(1006);
          }
        });
      }, PING_MS);
      const refresh = setTimeout(() => {
        bot.close();
        closed?.(1000);
      }, REFRESH_MS);
      const code = await Promise.race([gone, stopped]);
      clearInterval(ping);
      clearTimeout(refresh);
      closed = null;
      if (code === 4001 || code === 4003) {
        warn(code === 4001 ? 'The bot was removed from this cha7 server.' : 'The server says this device was forgotten by its account.');
        exitCode = 1;
        break;
      }
      debug(`connection closed (${code})`);
    } catch (e) {
      if (e instanceof CliError && (e.code === 2 || e.fatal)) throw e;
      warn(e instanceof Error ? e.message : 'connection failed');
    }
    if (stopping) break;
    // Start the backoff from scratch only after a connection that stayed up.
    if (up && Date.now() - up > 10_000) attempt = 0;
    // Never before the time the server asked to wait until (an inbox over its daily limit: 00:00 UTC).
    const wait = Math.max(bot.heldMs, up && Date.now() - up > REFRESH_MS - 60_000 ? 0 : backoff(attempt++));
    debug(`next connect in ${Math.round(wait / 1000)} s`);
    await Promise.race([sleep(wait), stopped]);
  }
  clearInterval(poll);
  clearInterval(retry);
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  runner.killAll();
  // A clean stop (Ctrl+C, SIGTERM) says so, if the connection is still there. One that can't leave now is dropped: late, it would be wrong.
  if (stopping && exitCode === 0 && !o.quiet && bot.connected) {
    let id: string | undefined;
    try {
      id = bot.queueText(stoppedText(bot.store.data.name, host));
      await Promise.race([bot.retryOutbox().catch(() => {}), sleep(GOODBYE_MS)]);
    } catch {
      // best effort
    }
    try {
      if (id) bot.unqueue(id);
    } catch {
      // the state file can't be written: nothing more to do
    }
  }
  bot.close();
  // The process ends by itself once the job's processes are gone and the socket is closed.
  return exitCode;
}
