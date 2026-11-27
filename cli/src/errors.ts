// Exit codes: 0 ok, 1 failed (network, server, refused), 2 not set up or bad usage.

export class CliError extends Error {
  code: 1 | 2;
  /** Trying again cannot help (the account is gone): a long-running command stops. */
  fatal: boolean;
  constructor(message: string, code: 1 | 2 = 1, fatal = false) {
    super(message);
    this.code = code;
    this.fatal = fatal;
  }
}

/** Extra lines on stderr with CHA7_DEBUG=1. Never message text, keys or the passphrase. */
export function debug(line: string): void {
  if (process.env.CHA7_DEBUG === '1') process.stderr.write(`cha7: ${line}\n`);
}

export function warn(line: string): void {
  process.stderr.write(`cha7: ${line}\n`);
}
