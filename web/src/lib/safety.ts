// Safety number: the same 60 digits on both phones if and only if both
// sides hold each other's real keys. Compare in person or over a call to
// rule out a swapped contact link.

import { fromB64url } from '@cha7/shared';

export async function safetyNumber(a: string, b: string): Promise<string> {
  const [x, y] = [a, b].sort();
  const bx = fromB64url(x);
  const by = fromB64url(y);
  if (!bx || !by) return '';
  const data = new Uint8Array(bx.length + by.length + 13);
  data.set(new TextEncoder().encode('cha7-safety-1'), 0);
  data.set(bx, 13);
  data.set(by, 13 + bx.length);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-512', data));
  const groups: string[] = [];
  for (let i = 0; i < 12; i++) {
    const v = ((h[i * 4] << 24) | (h[i * 4 + 1] << 16) | (h[i * 4 + 2] << 8) | h[i * 4 + 3]) >>> 0;
    groups.push(String(v % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}
