// A text too long for one message (over MAX_TEXT_BYTES, 10 KB as UTF-8) can
// go as a text file instead: the composer asks, and "Send as file" sends it
// as `note.txt` the way a picked file goes. Pure, so it can be tested in node.

import { MAX_CAPTION_BYTES, MAX_TEXT_BYTES, utf8 } from '@cha7/shared';
import { cleanLinks } from './text.ts';

/** The name and type of the file a long text becomes. */
export const NOTE_FILE_NAME = 'note.txt';
export const NOTE_FILE_TYPE = 'text/plain';

export interface LongText {
  /** The text as it would be sent (links cleaned, like every message). */
  text: string;
  /** Its size as UTF-8. */
  bytes: number;
  /** What the composer asks. */
  ask: string;
}

/**
 * Is this text too long for one message? null: it fits (send it as it is).
 * Else what to offer: the size counts as the message would be sent, so a
 * text that only fits once its links are cleaned is not asked about.
 */
export function longText(raw: string): LongText | null {
  const text = cleanLinks(raw);
  const bytes = utf8(text).length;
  if (bytes <= MAX_TEXT_BYTES) return null;
  // Rounded up: a text just over the limit never reads "10 KB".
  return { text, bytes, ask: `Too long for one message (${Math.ceil(bytes / 1024)} KB).` };
}

/**
 * Why this caption can't go with a file, or '' when it fits. Counted the way
 * it is sent (links cleaned, UTF-8 bytes), so the composer can ask before it
 * clears anything and the send says the same.
 */
export function longCaption(raw: string): string {
  return utf8(cleanLinks(raw)).length > MAX_CAPTION_BYTES ? 'Caption is over 2 KB.' : '';
}

/** The text as a file: UTF-8, `text/plain`, named `note.txt`. */
export function noteFile(text: string): File {
  return new File([utf8(text)], NOTE_FILE_NAME, { type: NOTE_FILE_TYPE });
}
