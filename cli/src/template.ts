// The command `cha7 listen --run "<template>"` starts for an order.
//
// The template is split into arguments ONCE, when listen starts, by the
// rules below. A message then replaces whole arguments only ({text}, {id},
// {session}); the command is started without a shell, so nothing in a
// message is ever parsed: quotes, $, `, ;, |, &, newlines stay plain text.
//
// Quoting in a template:
//   - spaces and tabs separate arguments;
//   - "double" and 'single' quotes keep spaces together (the quotes go);
//     pieces that touch are one argument: a"b c"d is `ab cd`;
//   - inside double quotes \" is a quote and \\ a backslash; every other
//     backslash, anywhere, is a plain backslash (so C:\tools\x.js works);
//   - inside single quotes everything is plain;
//   - "" is an empty argument. Nothing else is special: no variables, no
//     wildcards, no pipes.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { CliError } from './errors.ts';

export const PLACEHOLDERS = ['{text}', '{id}', '{session}'] as const;

/** Splits a template into arguments. Throws CliError (code 2) on an open quote or an empty template. */
export function parseTemplate(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false; // an argument has begun (so "" counts)
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\')) cur += s[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote) throw new CliError(`--run: a ${quote} quote is not closed.`, 2);
  if (has) out.push(cur);
  if (out.length === 0) throw new CliError('--run: the command is empty.', 2);
  return out;
}

/**
 * A template `cha7 listen` accepts: the program is fixed, {text} is there,
 * and a placeholder is always a whole argument (never glued to other text:
 * "--prompt={text}" is refused, write "--prompt {text}").
 */
export function checkTemplate(argv: string[], hasSession: boolean): void {
  if (PLACEHOLDERS.some((p) => argv[0].includes(p))) throw new CliError('--run: the program itself cannot be a placeholder.', 2);
  for (const a of argv) {
    for (const p of PLACEHOLDERS) {
      if (a !== p && a.includes(p)) throw new CliError(`--run: ${p} must be an argument of its own (found "${a}").`, 2);
    }
  }
  if (!argv.includes('{text}')) throw new CliError('--run: the command needs a {text} argument (the message).', 2);
  if (argv.includes('{session}') && !hasSession) throw new CliError('--run uses {session}: give --session <id> too.', 2);
}

/** The arguments for one order. Values are never split or parsed. */
export function fillTemplate(argv: string[], v: { text: string; id: string; session?: string }): string[] {
  return argv.map((a) => (a === '{text}' ? v.text : a === '{id}' ? v.id : a === '{session}' ? (v.session ?? '') : a));
}

// ---------- Finding the program (and Windows .cmd files) ----------

/** What to start: `file` with `pre` in front of the template's own arguments. */
export interface Program {
  file: string;
  pre: string[];
}

/**
 * What an npm ".cmd" launcher starts, or null if the file is not such a
 * launcher. npm writes them for every package with a command (claude.cmd,
 * tsc.cmd, ...). Three shapes are known:
 *   SET "_prog=node" ... "%_prog%"  "%dp0%\node_modules\<package>\cli.js" %*    node + a script
 *   "%~dp0\node.exe"  "%~dp0\node_modules\<package>\cli.js" %*                  the same, older npm
 *   "%dp0%\node_modules\<package>\<program>.exe"   %*                          a program
 * The path is relative to the launcher's own folder (a project's
 * node_modules\.bin points one folder up: "%dp0%\..\typescript\bin\tsc").
 * A launcher for another interpreter (sh, python) or with extra arguments
 * is not taken.
 */
export function npmShimTarget(cmdText: string, dir: string): { kind: 'node' | 'exe'; path: string } | null {
  const DP0 = String.raw`%(?:~dp0|dp0%)\\`;
  const node =
    (/SET "_prog=node"/i.test(cmdText) ? new RegExp(String.raw`"%_prog%"\s+"${DP0}([^"%]+)"\s+%\*`, 'i').exec(cmdText) : null) ??
    new RegExp(String.raw`"${DP0}node\.exe"\s+"${DP0}([^"%]+)"\s+%\*`, 'i').exec(cmdText);
  if (node) return { kind: 'node', path: path.win32.resolve(dir, node[1]) };
  const exe = new RegExp(String.raw`^[^"\r\n]*"${DP0}([^"%]+\.exe)"\s+%\*`, 'im').exec(cmdText);
  return exe ? { kind: 'exe', path: path.win32.resolve(dir, exe[1]) } : null;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Finds the program of a template the way the system would (PATH; on Windows
 * also PATHEXT), without a shell. The current folder is not searched: write
 * .\tool or a full path for that.
 *
 * Windows: Node refuses to start .cmd / .bat files without a shell, and a
 * shell would parse the message. So a .cmd that is an npm launcher is
 * replaced by what it does (node + its script); any other .cmd / .bat is
 * refused, with a hint.
 */
export function resolveProgram(name: string, env: Record<string, string | undefined> = process.env, platform: string = process.platform): Program {
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  const hasDir = name.includes('/') || (win && name.includes('\\'));
  const exts = win && !P.extname(name) ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const pathVar = win ? (env.Path ?? env.PATH ?? '') : (env.PATH ?? '');
  const dirs = hasDir ? [''] : pathVar.split(win ? ';' : ':').filter(Boolean);
  let found: string | null = null;
  search: for (const d of dirs) {
    for (const e of exts) {
      const p = hasDir ? P.resolve(name + e) : P.join(d, name + e);
      if (isFile(p)) {
        found = p;
        break search;
      }
    }
  }
  if (!found) throw new CliError(`--run: program not found: ${name}`, 2);
  if (!win) return { file: found, pre: [] };
  const ext = P.extname(found).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') {
    let target: ReturnType<typeof npmShimTarget> = null;
    try {
      target = npmShimTarget(fs.readFileSync(found, 'utf8'), P.dirname(found));
    } catch {
      // unreadable: treated as not a launcher
    }
    if (!target || !isFile(target.path)) {
      throw new CliError(
        `--run: ${found} is a ${ext} file, which cannot be started safely without a shell. Give the real program instead, e.g. --run "node C:\\path\\to\\script.js {text}".`,
        2,
      );
    }
    if (target.kind === 'exe') return { file: target.path, pre: [] };
    const own = P.join(P.dirname(found), 'node.exe');
    return { file: isFile(own) ? own : process.execPath, pre: [target.path] };
  }
  if (ext === '.ps1' || ext === '.vbs' || ext === '.js') throw new CliError(`--run: ${found} is a script, not a program. Start it with its interpreter, e.g. --run "node ${name} {text}".`, 2);
  return { file: found, pre: [] };
}
