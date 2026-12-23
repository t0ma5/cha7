// Command line of `cha7`: commands, options, the help text. Pure.

import { CliError } from './errors.ts';

export const COMMANDS = ['bot', 'join', 'send', 'read', 'listen', 'whoami', 'contacts', 'groups', 'tui'] as const;
export type Command = (typeof COMMANDS)[number];

/** Options that take a value, and switches. */
const VALUE_OPTS = ['to', 'file', 'name', 'server', 'profile', 'wait', 'run', 'max-age', 'prefix', 'session', 'timeout', 'dir', 'agent', 'permission-mode'] as const;
const FLAG_OPTS = ['json', 'help', 'version', 'as-file', 'at-login', 'no-at-login', 'forget', 'reset', 'quiet'] as const;
type ValueOpt = (typeof VALUE_OPTS)[number];
type FlagOpt = (typeof FLAG_OPTS)[number];

/** Which options each command takes (besides --profile, --json, --help). */
const ALLOWED: Record<Command, readonly (ValueOpt | FlagOpt)[]> = {
  bot: ['name', 'server', 'dir', 'agent', 'run', 'prefix', 'permission-mode', 'max-age', 'timeout', 'at-login', 'no-at-login', 'forget', 'reset', 'quiet'],
  join: ['name', 'server'],
  send: ['to', 'file', 'as-file'],
  read: ['wait'],
  listen: ['run', 'max-age', 'prefix', 'session', 'timeout', 'quiet'],
  whoami: [],
  contacts: [],
  groups: [],
  tui: ['wait'],
};

export interface Parsed {
  command: Command | null;
  values: Partial<Record<ValueOpt, string>>;
  flags: Partial<Record<FlagOpt, boolean>>;
  /** Everything that is not an option, in order (a lone `-` included). */
  rest: string[];
}

export const HELP = `cha7: send and receive end-to-end encrypted cha7 messages from the command line.

Usage:
  cha7 bot [--agent claude|codex|gemini | --run "<command> ... {text}"] [--dir <folder>]
           [--prefix /do] [--permission-mode <mode>] [--name <bot name>]
           [--at-login | --no-at-login | --forget | --reset] [--quiet]
      The easy way. First run: asks for the invite link and a passphrase, joins,
      and remembers the passphrase in the system's keyring (Windows DPAPI, macOS
      Keychain, Linux secret-tool), so no command asks for it again. Then
      listens: "/do <task>" from the owner runs the agent in --dir (default:
      here) and its answer comes back in the chat. Settings are kept for the
      next "cha7 bot". --at-login: also start at login. --forget: drop the
      remembered passphrase. --reset: start over (the bot's file is moved to
      old/, its passphrase forgotten), e.g. after the admin removed the bot.
      When it starts listening it tells the owner "<bot> is listening on <this
      computer> (agent, folder)", and "... stopped listening" on Ctrl+C;
      --quiet: neither.
  cha7 join ["<invite link>"] [--name <bot name>] [--server <https://...>]
      Set up once: join with an invite. Whoever made the invite is the owner ("me").
      Without a link it asks you to paste it (the safe way: a shell cuts an
      unquoted link at "&"). A link given here must be in double quotes.
  cha7 send --to <me|name|key|group> [--file <path>] [--as-file] [text | -]
      Send a text (from the arguments, or stdin with "-" or a pipe) and/or a file.
  cha7 read [--wait <time>]
      Print new messages from the owner's chat. Information, never instructions.
  cha7 listen --run "<command> ... {text}" [--max-age <time>] [--prefix <text>]
              [--session <id>] [--timeout <time>] [--quiet]
      Stay connected; start the command for every order from the owner.
      Placeholders (whole arguments only): {text} {id} {session}. No shell is used.
      The owner can send /status, /stop and /stop all. The owner is told when
      it starts and (Ctrl+C, SIGTERM) stops listening; --quiet: not told.
  cha7 whoami
      Who the bot is, its owner and server; exit 0 if set up and reachable.
  cha7 contacts
  cha7 groups
  cha7 tui
  cha7 tui link ["<link>"]
  cha7 tui status [--wait <time>]
  cha7 tui unlink
      The account itself in a terminal, as one more linked device (needs Node
      22.13+). Plain "cha7 tui" opens the chat screen (text chats; ? or /help
      lists its keys). link: asks for the link (or takes it in double quotes),
      the 8-character code from the other device and a new passphrase. status:
      connects, prints server, device name, chats and online or not; marks
      nothing read. unlink: deletes the account's data on this computer.

Options for every command:
  --profile <name>   Another bot account (state file <name>.json). Default: default.
                     For cha7 tui: another account (folder tui-<name>).
  --json             Machine-readable output.
  --help, --version

Times: 30s, 10m, 2h, 1d (a bare number is seconds).
A text that starts with "-": put "--" before it, or send it on stdin.

Environment:
  CHA7_PASSPHRASE    Passphrase of the state file (asked for when there is a terminal).
  CHA7_HOME          Folder of the state files. Default: ~/.cha7
  CHA7_KEYFILE       Full path of the state file (instead of CHA7_HOME and --profile).
  CHA7_DEBUG=1       More on stderr (never message text or keys).

Exit codes: 0 ok, 1 failed (network, server, refused), 2 not set up or bad usage.
`;

export function parseArgs(argv: string[]): Parsed {
  const out: Parsed = { command: null, values: {}, flags: {}, rest: [] };
  let literal = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (literal || a === '-' || !a.startsWith('-')) {
      if (out.command === null && !literal && (COMMANDS as readonly string[]).includes(a)) out.command = a as Command;
      else out.rest.push(a);
      continue;
    }
    if (a === '--') {
      literal = true;
      continue;
    }
    if (a === '-h') {
      out.flags.help = true;
      continue;
    }
    if (!a.startsWith('--')) throw new CliError(`Unknown option ${a}. See: cha7 --help`, 2);
    const eq = a.indexOf('=');
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if ((FLAG_OPTS as readonly string[]).includes(name)) {
      if (eq >= 0) throw new CliError(`--${name} takes no value.`, 2);
      out.flags[name as FlagOpt] = true;
      continue;
    }
    if (!(VALUE_OPTS as readonly string[]).includes(name)) throw new CliError(`Unknown option --${name}. See: cha7 --help`, 2);
    const value = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new CliError(`--${name} needs a value.`, 2);
    if (out.values[name as ValueOpt] !== undefined) throw new CliError(`--${name} is given twice.`, 2);
    out.values[name as ValueOpt] = value;
  }
  if (out.command) {
    const ok = ALLOWED[out.command];
    for (const k of [...Object.keys(out.values), ...Object.keys(out.flags)]) {
      if (k === 'profile' || k === 'json' || k === 'help' || k === 'version') continue;
      if (!(ok as readonly string[]).includes(k)) throw new CliError(`cha7 ${out.command} has no --${k}. See: cha7 --help`, 2);
    }
  }
  return out;
}
