// The safety number as a QR code, and what a scanned code says about it.
// Pure (no DOM): the unit test runs it in Node.
//
// The code carries the same 60 digits both phones show, behind a prefix that
// only this purpose uses, so a QR code from anywhere else (an invite link, a
// device link, a poster) can never count as "the numbers match".

export const SAFETY_QR_PREFIX = 'cha7-safety-v1:';

/** The 60 digits of a safety number as shown ("12345 67890 ..."), or null if it isn't one. */
function digitsOf(number: string): string | null {
  const d = number.replace(/ /g, '');
  return /^\d{60}$/.test(d) ? d : null;
}

/** What the QR code on the safety-number screen holds. '' while the number isn't known. */
export function safetyQrText(number: string): string {
  const d = digitsOf(number);
  return d ? SAFETY_QR_PREFIX + d : '';
}

/**
 * A scanned code against my own safety number for this chat:
 * `match`: the other phone shows the same number; `mismatch`: it is a cha7
 * safety code, of another number (a swapped key, or the code of another
 * chat); `other`: not a cha7 safety code at all.
 */
export function judgeSafetyScan(scanned: string, number: string): 'match' | 'mismatch' | 'other' {
  const mine = digitsOf(number);
  if (!scanned.startsWith(SAFETY_QR_PREFIX)) return 'other';
  const theirs = scanned.slice(SAFETY_QR_PREFIX.length);
  // Anything behind the prefix that isn't 60 digits did not come from this screen: never a match.
  if (!mine || !/^\d{60}$/.test(theirs)) return 'mismatch';
  let diff = 0;
  for (let i = 0; i < 60; i++) diff |= mine.charCodeAt(i) ^ theirs.charCodeAt(i);
  return diff === 0 ? 'match' : 'mismatch';
}
