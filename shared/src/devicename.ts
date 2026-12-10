// The name a device gives itself: "Chrome on Windows", "Safari on iPhone".
// Made on the device from what its browser says about itself, and sent only
// to my own devices, encrypted (devices.ts, "Device names"). Short on
// purpose: no versions, no model, nothing that tells one person from another.

import { cleanDeviceName } from './devices.ts';

/** navigator.userAgentData, as far as it is used (Chromium browsers only). */
export interface UaData {
  brands?: readonly { brand?: string; version?: string }[];
  platform?: string;
  mobile?: boolean;
}

/** What the browser says about itself. Everything is optional: what is missing is left out of the name. */
export interface PlatformHints {
  /** navigator.userAgent */
  ua?: string;
  /** navigator.userAgentData */
  uaData?: UaData | null;
  /** navigator.maxTouchPoints: an iPad says "Macintosh" in its user agent, and has a touch screen. */
  touch?: number;
  /** Brave says "Chrome" everywhere, and has navigator.brave. */
  brave?: boolean;
}

/** Browsers by their brand in userAgentData; the first that matches wins ("Chromium" is in every list, so it is last). */
const BRANDS: [RegExp, string][] = [
  [/^Microsoft Edge$/i, 'Edge'],
  [/^Opera( GX)?$/i, 'Opera'],
  [/^Brave$/i, 'Brave'],
  [/^Vivaldi$/i, 'Vivaldi'],
  [/^Samsung Internet$/i, 'Samsung Internet'],
  [/^Yandex( Browser)?$/i, 'Yandex'],
  [/^DuckDuckGo$/i, 'DuckDuckGo'],
  [/^Google Chrome$/i, 'Chrome'],
  [/^Chromium$/i, 'Chromium'],
];

/** Browsers by a token of the user agent; order matters (Edge and Opera also say "Chrome", Chrome also says "Safari"). */
const UA_BROWSERS: [RegExp, string][] = [
  [/\b(?:Edg|EdgA|EdgiOS|Edge)\//, 'Edge'],
  [/\b(?:OPR|OPiOS|OPT|OPX)\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\bVivaldi\//, 'Vivaldi'],
  [/\bYaBrowser\//, 'Yandex'],
  [/\b(?:DuckDuckGo|Ddg)\//, 'DuckDuckGo'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/\bChromium\//, 'Chromium'],
  [/\b(?:Chrome|CriOS)\//, 'Chrome'],
  [/\bVersion\/[\d.]+ .*Safari\//, 'Safari'],
];

function browserOf(h: PlatformHints): string {
  let name = '';
  for (const [re, n] of BRANDS) {
    if (h.uaData?.brands?.some((b) => typeof b?.brand === 'string' && re.test(b.brand))) {
      name = n;
      break;
    }
  }
  if (!name) {
    const ua = typeof h.ua === 'string' ? h.ua : '';
    for (const [re, n] of UA_BROWSERS) {
      if (re.test(ua)) {
        name = n;
        break;
      }
    }
  }
  // Brave gives itself away only by navigator.brave (on iOS it is Safari's engine with Safari's user agent).
  if (h.brave && (name === 'Chrome' || name === 'Chromium' || name === 'Safari' || name === '')) return 'Brave';
  return name;
}

function osOf(h: PlatformHints): string {
  const ua = typeof h.ua === 'string' ? h.ua : '';
  const p = typeof h.uaData?.platform === 'string' ? h.uaData.platform.trim().toLowerCase() : '';
  if (p === 'windows') return 'Windows';
  if (p === 'macos') return 'Mac';
  if (p === 'android') return 'Android';
  if (p === 'chrome os' || p === 'chromeos' || p === 'chromium os') return 'ChromeOS';
  if (p === 'linux') return 'Linux';
  if (p === 'ios') return /\biPad\b/.test(ua) ? 'iPad' : 'iPhone';
  if (/\biPad\b/.test(ua)) return 'iPad';
  if (/\biP(?:hone|od)\b/.test(ua)) return 'iPhone';
  if (/\bAndroid\b/.test(ua)) return 'Android';
  if (/\bCrOS\b/.test(ua)) return 'ChromeOS';
  if (/\bWindows\b/.test(ua)) return 'Windows';
  // An iPad asks for the desktop site by default: "Macintosh", with a touch screen (no Mac has one).
  if (/\bMacintosh\b|\bMac OS X\b/.test(ua)) return (h.touch ?? 0) > 1 ? 'iPad' : 'Mac';
  if (/\bLinux\b|\bX11\b/.test(ua)) return 'Linux';
  return '';
}

/**
 * "Chrome on Windows". An unknown browser: the system alone ("Windows"); an
 * unknown system: the browser alone ("Firefox"); both unknown: "Browser".
 */
export function autoDeviceName(h: PlatformHints): string {
  const browser = browserOf(h);
  const os = osOf(h);
  return cleanDeviceName(browser && os ? `${browser} on ${os}` : browser || os || 'Browser');
}

/**
 * The command line's name for itself: "cha7 CLI on Linux", from Node's
 * process.platform. Never the host name, the user name or a path.
 */
export function cliDeviceName(platform: unknown): string {
  const os = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'Mac' : platform === 'linux' ? 'Linux' : platform === 'android' ? 'Android' : '';
  return os ? `cha7 CLI on ${os}` : 'cha7 CLI';
}
