// Unit test for the safety number and its QR code (web/src/lib/safety.ts,
// safetyqr.ts). Run: npm run test:safety

import { randomBytes, toB64url } from '../shared/src/index.ts';
import { safetyNumber } from '../web/src/lib/safety.ts';
import { SAFETY_QR_PREFIX, judgeSafetyScan, safetyQrText } from '../web/src/lib/safetyqr.ts';
import qrcode from 'qrcode-generator';
import jsQR from 'jsqr';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const a = toB64url(randomBytes(32));
const b = toB64url(randomBytes(32));
const c = toB64url(randomBytes(32));
const ab = await safetyNumber(a, b);
const ba = await safetyNumber(b, a);
const ac = await safetyNumber(a, c);

check('safety number: 12 groups of 5 digits, the same on both sides', /^(\d{5} ){11}\d{5}$/.test(ab) && ab === ba);
check('safety number: another pair has another number', ab !== ac);

const qr = safetyQrText(ab);
check('QR text: the prefix and the 60 digits, nothing else', qr === SAFETY_QR_PREFIX + ab.replace(/ /g, '') && qr.length === SAFETY_QR_PREFIX.length + 60);
check('QR text: the same on both phones', qr === safetyQrText(ba));
check('QR text: empty while there is no number', safetyQrText('') === '' && safetyQrText('12345') === '' && safetyQrText('x'.repeat(60)) === '');

check('scan: the same number matches', judgeSafetyScan(qr, ab) === 'match' && judgeSafetyScan(safetyQrText(ba), ab) === 'match');
check("scan: another chat's code is a mismatch", judgeSafetyScan(safetyQrText(ac), ab) === 'mismatch');
check('scan: one digit off is a mismatch', judgeSafetyScan(qr.slice(0, -1) + (qr.endsWith('0') ? '1' : '0'), ab) === 'mismatch');
check('scan: a code that is not a safety code is "other"', ['', 'hello', 'https://cha7.pages.dev/#i=abc', ab, ab.replace(/ /g, ''), 'cha7-safety-v2:' + ab.replace(/ /g, ''), ' ' + qr].every((t) => judgeSafetyScan(t, ab) === 'other'));
check('scan: the prefix with anything but 60 digits never matches', [SAFETY_QR_PREFIX, SAFETY_QR_PREFIX + ab, qr + '0', qr + ' ', qr.slice(0, -1), SAFETY_QR_PREFIX + 'a'.repeat(60)].every((t) => judgeSafetyScan(t, ab) === 'mismatch'));
check('scan: nothing matches while my own number is unknown', judgeSafetyScan(qr, '') === 'mismatch' && judgeSafetyScan(SAFETY_QR_PREFIX, '') === 'mismatch');

// The code the app draws (qrcode-generator, as lib/qr.ts uses it) is read back by the bundled decoder (jsQR):
// drawn as pixels, 4 px per module with a 4-module white border, like a photo of the screen.
{
  const q = qrcode(0, 'M');
  q.addData(qr, 'Byte');
  q.make();
  const n = q.getModuleCount();
  const scale = 4;
  const pad = 4;
  const side = (n + 2 * pad) * scale;
  const px = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++)
      if (q.isDark(r, c))
        for (let y = 0; y < scale; y++)
          for (let x = 0; x < scale; x++) {
            const i = (((r + pad) * scale + y) * side + (c + pad) * scale + x) * 4;
            px[i] = px[i + 1] = px[i + 2] = 0;
          }
  const read = jsQR(px, side, side, { inversionAttempts: 'dontInvert' })?.data ?? '';
  check('QR: what the app draws, the bundled decoder reads back', read === qr, read);
  check('QR: and that reading is a match', judgeSafetyScan(read, ab) === 'match' && judgeSafetyScan(read, ac) === 'mismatch');
}

console.log(failures === 0 ? '\nAll safety tests passed.' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
