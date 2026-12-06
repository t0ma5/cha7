import qrcode from 'qrcode-generator';

/**
 * SVG path data for a QR code (1 unit per module), plus its size. Rendered without innerHTML.
 * `mode`: 'Alphanumeric' packs text of digits, capitals and " $%*+-./:" tighter (a Nearby code, lib/nearwire.ts).
 */
export function qrPath(text: string, mode: 'Byte' | 'Alphanumeric' = 'Byte'): { d: string; size: number } {
  const qr = qrcode(0, 'M');
  qr.addData(text, mode);
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    }
  }
  return { d, size: n };
}
