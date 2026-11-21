// File names of shared files (P2P chat and normal chats): cleaned by the
// sender before sending and checked again by the receiver.

export const MAX_FILE_NAME_CHARS = 120;
/** Any "other file": never shown, only saved, so the browser is told nothing about what it is. */
export const FILE_MIME = 'application/octet-stream';

/**
 * A file name safe to show and to save under: no folders, no control or
 * invisible characters (line breaks, text-direction tricks), nothing Windows
 * refuses, at most 120 characters (the extension is kept).
 */
export function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const s = base
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^\.+/, '');
  const chars = [...s];
  if (chars.length === 0) return 'file';
  if (chars.length <= MAX_FILE_NAME_CHARS) return s;
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 ? [...s.slice(dot)] : [];
  if (ext.length < 2 || ext.length > 12) return chars.slice(0, MAX_FILE_NAME_CHARS).join('');
  return chars.slice(0, MAX_FILE_NAME_CHARS - ext.length).join('') + ext.join('');
}
