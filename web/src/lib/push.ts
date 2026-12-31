// Web Push subscription for "notify me when the app is closed".
// A push says only "a message" or "a call is ringing" ({"t":"msg"} or
// {"t":"call"}), encrypted for this subscription: the service worker shows
// "New message" or "Incoming call". For that the inbox gets the
// subscription's public key and auth secret with the endpoint.
// In the Android app the app itself subscribes and shows them (lib/shell.ts).

import { fromB64url, toB64url } from '@cha7/shared';
import { kvGet, kvSet } from './db.ts';
import { inShell, shellPush, tellShell } from './shell.ts';

export const pushSupported = () =>
  inShell ||
  (location.protocol === 'https:' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);

export const pushWanted = async () => (await kvGet<boolean>('pushOn')) === true;
export const setPushWanted = (on: boolean) => kvSet('pushOn', on);

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

/** What the inbox keeps of this device's subscription: where to push, and the keys to encrypt a payload for it. */
export interface PushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Subscribes (or reuses the subscription) and returns it. Needs notification permission. */
export async function subscribePush(vapid: string): Promise<PushSub> {
  const key = fromB64url(vapid);
  if (!key || key.length !== 65) throw new Error('Push is not set up on the server.');
  if (inShell) {
    const sub = await shellPush(vapid);
    if (!sub) throw new Error('Push setup failed. This phone needs a connection, and Google Play services or the app Sunup.');
    return sub;
  }
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // Server key changed: the old subscription would be rejected.
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  try {
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  } catch (e) {
    throw new Error(pushErrorHint(e));
  }
  const p256dh = sub.getKey('p256dh');
  const auth = sub.getKey('auth');
  if (!p256dh || !auth) throw new Error("Push setup failed: the browser gave no keys for it.");
  return { endpoint: sub.endpoint, p256dh: toB64url(new Uint8Array(p256dh)), auth: toB64url(new Uint8Array(auth)) };
}

/** Turns the browser's cryptic subscribe errors into something actionable. */
function pushErrorHint(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  // Brave ships with Google's push service (which Chrome-based browsers use) switched off.
  if ((navigator as { brave?: unknown }).brave !== undefined || /push service/i.test(msg)) {
    // Brave for Android has no such switch: there it can't do web push at all.
    if (/Android/i.test(navigator.userAgent))
      return (
        'Brave on Android doesn’t support notifications from web apps when they’re closed. For those, open cha7 in ' +
        'Chrome or Firefox on this phone. In Brave you still get pop-ups while cha7 is open.'
      );
    return (
      'Your browser refused to set up push. In Brave: open brave://settings/privacy, turn on ' +
      '“Use Google services for push messaging”, restart Brave and try again.'
    );
  }
  return `Push setup failed: ${msg}`;
}

export async function unsubscribePush(): Promise<void> {
  if (inShell) return tellShell({ t: 'unpush' });
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager?.getSubscription();
  await sub?.unsubscribe();
}
