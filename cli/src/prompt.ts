// The passphrase of the state file: from CHA7_PASSPHRASE, or typed at a
// terminal without echo. Never printed, never logged.

import { CliError } from './errors.ts';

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
 * `fresh`: a new state file is being made, so a typed passphrase is asked for
 * twice. Throws CliError (code 2) when there is neither the variable nor a terminal.
 */
export async function passphrase(fresh: boolean, env: Record<string, string | undefined> = process.env): Promise<string> {
  const fromEnv = env.CHA7_PASSPHRASE;
  if (fromEnv !== undefined) {
    if (fromEnv.length === 0) throw new CliError('CHA7_PASSPHRASE is empty.', 2);
    if (fresh && fromEnv.length < 8) throw new CliError('CHA7_PASSPHRASE: use at least 8 characters.', 2);
    return fromEnv;
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new CliError('No passphrase: set CHA7_PASSPHRASE (there is no terminal to ask on).', 2);
  const one = await hidden(fresh ? 'New passphrase for the bot key: ' : 'Passphrase: ');
  if (one.length === 0) throw new CliError('The passphrase is empty.', 2);
  if (fresh) {
    if (one.length < 8) throw new CliError('Use at least 8 characters.', 2);
    if ((await hidden('Again: ')) !== one) throw new CliError('The two passphrases differ.', 2);
  }
  return one;
}
