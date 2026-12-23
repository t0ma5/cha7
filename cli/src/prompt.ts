// The passphrase of the state file: from CHA7_PASSPHRASE, or typed at a
// terminal without echo. Never printed, never logged.

import { CliError } from './errors.ts';
import { vaultGet } from './vault.ts';

/** Reads one line from the terminal without showing it. */
function hidden(question: string): Promise<string> {
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    process.stderr.write(question);
    let buf = '';
    const end = (fn: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      fn();
    };
    const onData = (chunk: Buffer) => {
      for (const c of chunk.toString('utf8')) {
        if (c === '\r' || c === '\n') return end(() => resolve(buf));
        if (c === '\u0003' || c === '\u0004') return end(() => reject(new CliError('Cancelled.', 2)));
        if (c === '\u007f' || c === '\b') buf = [...buf].slice(0, -1).join('');
        else if (c >= ' ') buf += c;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

/**
 * Reads one visible line: typed or pasted at a terminal (asked with
 * `question`), or the first line piped in. Nothing goes through a shell, so
 * a link with `&` arrives whole.
 */
export async function askLine(question: string): Promise<string> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdin.isTTY ? process.stderr : undefined, terminal: !!process.stdin.isTTY });
  try {
    if (process.stdin.isTTY) process.stderr.write(question);
    for await (const line of rl) return line.trim();
    return '';
  } finally {
    rl.close();
  }
}

/**
 * `fresh`: a new state file is being made, so a typed passphrase is asked for
 * twice. Order: CHA7_PASSPHRASE, then the one `cha7 bot` remembered for
 * `stateFile` (see vault.ts), then a terminal prompt. Throws CliError (code 2)
 * when there is none of them. `words`: the question for a new passphrase and
 * the line when there is nowhere to get one from, for a command other than
 * the bot's.
 */
export async function passphrase(
  fresh: boolean,
  env: Record<string, string | undefined> = process.env,
  stateFile?: string,
  words: { fresh?: string; none?: string } = {},
): Promise<string> {
  const fromEnv = env.CHA7_PASSPHRASE;
  if (fromEnv !== undefined) {
    if (fromEnv.length === 0) throw new CliError('CHA7_PASSPHRASE is empty.', 2);
    if (fresh && fromEnv.length < 8) throw new CliError('CHA7_PASSPHRASE: use at least 8 characters.', 2);
    return fromEnv;
  }
  if (!fresh && stateFile) {
    const kept = vaultGet(stateFile);
    if (kept) return kept;
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new CliError(words.none ?? 'No passphrase: run `cha7 bot` once to remember it, or set CHA7_PASSPHRASE (there is no terminal to ask on).', 2);
  const one = await hidden(fresh ? (words.fresh ?? 'New passphrase for the bot key: ') : 'Passphrase: ');
  if (one.length === 0) throw new CliError('The passphrase is empty.', 2);
  if (fresh) {
    if (one.length < 8) throw new CliError('Use at least 8 characters.', 2);
    if ((await hidden('Again: ')) !== one) throw new CliError('The two passphrases differ.', 2);
  }
  return one;
}
