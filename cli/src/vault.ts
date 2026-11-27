// Remembering the passphrase of a state file, in the system's own store, so
// `cha7` doesn't ask for it every time (`cha7 bot` saves it; every command
// reads it when CHA7_PASSPHRASE isn't set):
//   - Windows: DPAPI for the current Windows user (PowerShell's
//     ConvertFrom-SecureString), kept as <state>.pass next to the state file.
//     Only this Windows user on this PC can turn it back.
//   - macOS: the login Keychain (`security`), service "cha7-bot".
//   - Linux: the Secret Service keyring (`secret-tool`, GNOME Keyring /
//     KWallet), service "cha7-bot".
// None of these protect against programs running as the same user: that is
// the same trust as an environment variable, but nothing lies around in
// plain text and other users / other machines can't read it. Without such a
// store (Linux without secret-tool), nothing is remembered.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';

export type VaultKind = 'dpapi' | 'keychain' | 'libsecret';

const SERVICE = 'cha7-bot';
/** Windows PowerShell: input and output as UTF-8 (a passphrase may have any characters). */
const PS_UTF8 = '[Console]::InputEncoding=[Text.Encoding]::UTF8;[Console]::OutputEncoding=[Text.Encoding]::UTF8;';

function run(cmd: string, args: string[], input?: string): { ok: boolean; out: string } {
  try {
    const r = spawnSync(cmd, args, { input, encoding: 'utf8', windowsHide: true, timeout: 20_000, shell: false });
    return { ok: r.status === 0 && !r.error, out: (r.stdout ?? '').replace(/\r?\n$/, '') };
  } catch {
    return { ok: false, out: '' };
  }
}

const has = (cmd: string): boolean => run(process.platform === 'win32' ? 'where.exe' : 'which', [cmd]).ok;

/** Which store this system has (null: none usable). */
export function vaultKind(platform: string = process.platform): VaultKind | null {
  if (platform === 'win32') return 'dpapi';
  if (platform === 'darwin') return has('security') ? 'keychain' : null;
  return has('secret-tool') ? 'libsecret' : null;
}

export function vaultName(k: VaultKind | null): string {
  return k === 'dpapi' ? 'Windows (DPAPI, this user)' : k === 'keychain' ? 'the macOS Keychain' : k === 'libsecret' ? 'the system keyring (secret-tool)' : 'nothing (no keyring found)';
}

/** The remembered passphrase of the state file `stateFile`, or null. */
export function vaultGet(stateFile: string): string | null {
  const k = vaultKind();
  if (k === 'dpapi') {
    const file = `${stateFile}.pass`;
    if (!fs.existsSync(file)) return null;
    const r = run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        `${PS_UTF8}$e=[Console]::In.ReadToEnd().Trim();$s=$e|ConvertTo-SecureString;$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);try{[Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b))}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)}`],
      fs.readFileSync(file, 'utf8'),
    );
    return r.ok && r.out ? r.out : null;
  }
  if (k === 'keychain') {
    const r = run('security', ['find-generic-password', '-a', stateFile, '-s', SERVICE, '-w']);
    return r.ok && r.out ? r.out : null;
  }
  if (k === 'libsecret') {
    const r = run('secret-tool', ['lookup', 'service', SERVICE, 'account', stateFile]);
    return r.ok && r.out ? r.out : null;
  }
  return null;
}

/** Remembers the passphrase. Returns which store took it, or null if none could. */
export function vaultSet(stateFile: string, pass: string): VaultKind | null {
  const k = vaultKind();
  if (k === 'dpapi') {
    const r = run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `${PS_UTF8}$p=[Console]::In.ReadToEnd();$s=ConvertTo-SecureString -String $p -AsPlainText -Force;[Console]::Out.Write(($s|ConvertFrom-SecureString))`],
      pass,
    );
    if (!r.ok || !r.out) return null;
    fs.writeFileSync(`${stateFile}.pass`, r.out, { mode: 0o600 });
    return k;
  }
  if (k === 'keychain') {
    // `security` takes the secret as an argument (it shows briefly in the process list of this user).
    return run('security', ['add-generic-password', '-U', '-a', stateFile, '-s', SERVICE, '-l', 'cha7 bot passphrase', '-w', pass]).ok ? k : null;
  }
  if (k === 'libsecret') {
    return run('secret-tool', ['store', '--label=cha7 bot passphrase', 'service', SERVICE, 'account', stateFile], pass).ok ? k : null;
  }
  return null;
}

/** Forgets it. True if something was removed. */
export function vaultDelete(stateFile: string): boolean {
  const k = vaultKind();
  if (k === 'dpapi') {
    const file = `${stateFile}.pass`;
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file, { force: true });
    return true;
  }
  if (k === 'keychain') return run('security', ['delete-generic-password', '-a', stateFile, '-s', SERVICE]).ok;
  if (k === 'libsecret') return run('secret-tool', ['clear', 'service', SERVICE, 'account', stateFile]).ok;
  return false;
}
