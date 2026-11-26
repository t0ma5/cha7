// Sharing a place: one reading of where this device is, sent as numbers
// inside an encrypted message. No map is drawn and nothing is loaded from
// anywhere: the bubble shows the coordinates as text. Only a tap on "Open in
// …" hands them to a maps app or a maps website. Never a live location.
//
// The first half is pure (tested in node); `currentPosition` asks the browser.

import { MAX_LOC_ACC, roundCoord, type LocInfo } from '@cha7/shared';

/** How long the browser gets to find the position. */
export const LOCATE_TIMEOUT_MS = 20_000;

/**
 * A browser's position reading as it is sent: coordinates rounded to 5
 * decimals (about a metre; the reading is never more exact than that), the
 * accuracy as whole metres. null: not a usable reading.
 */
export function fromReading(lat: number, lon: number, accuracy: number): LocInfo | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const acc = Number.isFinite(accuracy) && accuracy >= 0 ? Math.min(MAX_LOC_ACC, Math.ceil(accuracy)) : MAX_LOC_ACC;
  const r = (x: number) => {
    const v = roundCoord(x);
    return v === 0 ? 0 : v; // never -0
  };
  return { lat: r(lat), lon: r(lon), acc };
}

/** "60.16952, 24.93545": what the bubble shows and "Copy" copies (always 5 decimals, a dot, no thousands marks). */
export const coordsText = (l: Pick<LocInfo, 'lat' | 'lon'>): string => `${l.lat.toFixed(5)}, ${l.lon.toFixed(5)}`;

/** "about 12 m" / "about 3 km": how far off the sender's device said it may be. */
export function accText(acc: number): string {
  if (acc >= MAX_LOC_ACC) return 'accuracy unknown';
  if (acc < 1000) return `accurate to about ${Math.max(1, acc)} m`;
  return `accurate to about ${acc < 10_000 ? (acc / 1000).toFixed(1).replace(/\.0$/, '') : Math.round(acc / 1000)} km`;
}

export type MapsTarget = 'android' | 'apple' | 'other';

/** Which maps link fits this device, from its user agent (an iPad may say it is a Mac: both are Apple here). */
export function mapsTarget(ua: string): MapsTarget {
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod|macintosh|mac os x/i.test(ua)) return 'apple';
  return 'other';
}

/**
 * Where "Open in …" goes, and what the button says (it names who gets to see
 * the place). Android: a `geo:` link, which the phone hands to its maps app.
 * Apple: maps.apple.com, which opens Apple Maps. Anything else:
 * openstreetmap.org. Built from numbers only (the message's coordinates,
 * checked when it arrived), so nothing of a message can end up in the link.
 */
export function mapsLink(l: Pick<LocInfo, 'lat' | 'lon'>, target: MapsTarget): { href: string; label: string } {
  const at = `${l.lat.toFixed(5)},${l.lon.toFixed(5)}`;
  if (target === 'android') return { href: `geo:${at}?q=${at}`, label: 'Open in maps app' };
  if (target === 'apple') return { href: `https://maps.apple.com/?ll=${at}&q=${at}`, label: 'Open in Apple Maps' };
  return {
    href: `https://www.openstreetmap.org/?mlat=${l.lat.toFixed(5)}&mlon=${l.lon.toFixed(5)}#map=16/${l.lat.toFixed(5)}/${l.lon.toFixed(5)}`,
    label: 'Open in OpenStreetMap',
  };
}

export const locationSupported = (): boolean => typeof navigator !== 'undefined' && 'geolocation' in navigator;

/**
 * Asks the browser where this device is: one reading, as exact as it can
 * give, nothing cached, with a time limit. The browser asks the person for
 * permission the first time. Throws an Error with a line for the screen.
 */
export function currentPosition(): Promise<LocInfo> {
  return new Promise((resolve, reject) => {
    if (!locationSupported()) return reject(new Error("This browser can't tell where it is."));
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const loc = fromReading(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
        if (loc) resolve(loc);
        else reject(new Error('The device gave no usable position.'));
      },
      (err) => {
        reject(
          new Error(
            err.code === err.PERMISSION_DENIED
              ? 'Location is blocked. Allow it for this site in the browser settings.'
              : err.code === err.TIMEOUT
                ? 'Finding your position took too long. Try again, outdoors or near a window.'
                : "Couldn't find your position.",
          ),
        );
      },
      { enableHighAccuracy: true, timeout: LOCATE_TIMEOUT_MS, maximumAge: 0 },
    );
  });
}
