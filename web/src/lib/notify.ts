// New-message notifications while the app is open in a hidden tab or
// minimized. Opt-in only. By default the notification shows the sender's
// name but not the text (it would sit on the lock screen in plain sight).
// When the app is fully closed, Web Push takes over (see push.ts): the
// server sends only a contentless wake-up, never names or text.

import { kvGet, kvSet } from './db.ts';
import { askShellPermission, inShell, onShellOpen, tellShell } from './shell.ts';

export interface NotifySettings {
  enabled: boolean;
  preview: boolean;
}

export const notifySupported = () => 'Notification' in window;
/** (The Android app shows its own, and Android drops them if they aren't allowed: nothing to look up.) */
export const notifyPermission = () => (inShell ? 'granted' : notifySupported() ? Notification.permission : 'denied');

export async function loadNotifySettings(): Promise<NotifySettings> {
  return (await kvGet<NotifySettings>('notify')) ?? { enabled: false, preview: false };
}

export async function saveNotifySettings(s: NotifySettings): Promise<void> {
  await kvSet('notify', { enabled: s.enabled, preview: s.preview });
}

/** Asks the browser for permission. Must be called from a click. */
export async function requestNotifyPermission(): Promise<boolean> {
  if (inShell) return askShellPermission();
  if (!notifySupported()) return false;
  if (Notification.permission === 'granted') return true;
  return (await Notification.requestPermission()) === 'granted';
}

/**
 * Shows a notification. Uses the service worker when there is one (needed on
 * Android); `onOpen` runs when the user clicks a page-created notification.
 */
export async function showNotification(title: string, body: string, pub: string, onOpen: (pub: string) => void, tag = `chat-${pub}`) {
  // The Android app: its own notifications. A call already rings there (lib/ring.ts), and now it gets its name.
  if (inShell) return tellShell(tag === CALL_TAG ? { t: 'ring', on: true, name: title } : { t: 'notify', pub, title, body });
  if (!notifySupported() || notifyPermission() !== 'granted') return;
  const opts: NotificationOptions = { body, tag, icon: '/icon-192.png', data: { pub } };
  const reg = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
  if (reg) {
    await reg.showNotification(title, opts);
    return;
  }
  const n = new Notification(title, opts);
  n.onclick = () => {
    window.focus();
    onOpen(pub);
    n.close();
  };
}

/** A contact's key, or a group's id. */
const CHAT_RE = /^[A-Za-z0-9_-]{43}$|^[A-Za-z0-9_-]{22}$/;

/** Clicks on service-worker notifications arrive here as messages. */
export function onNotificationClick(fn: (pub: string) => void): () => void {
  if (inShell) return onShellOpen((pub) => CHAT_RE.test(pub) && fn(pub));
  const handler = (ev: MessageEvent) => {
    const d = ev.data as { t?: string; pub?: string };
    if (d?.t === 'open' && typeof d.pub === 'string' && CHAT_RE.test(d.pub)) fn(d.pub);
  };
  navigator.serviceWorker?.addEventListener('message', handler);
  return () => navigator.serviceWorker?.removeEventListener('message', handler);
}

/** Every notification of the app goes, whatever it says (this device is being logged out). */
export async function clearAllNotifications(): Promise<void> {
  if (inShell) return tellShell({ t: 'unnotify' });
  const reg = await navigator.serviceWorker?.getRegistration();
  for (const n of (await reg?.getNotifications()) ?? []) n.close();
}

/** The tag of "Incoming call" notifications: the service worker's (from a push) and the page's replace each other. */
export const CALL_TAG = 'cha7-call';

/** The service worker's notifications for a push (public/sw.js): "New message", and the one shown and taken away while the app is in front. */
const PUSH_TAGS = ['cha7-new', 'cha7-seen'];

/**
 * The app is on screen: an "Incoming call" notification has done its job (the
 * call screen shows what there is), and so has a "New message" one (the chat
 * list shows what is new).
 */
export async function clearNotifications(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const tag of [CALL_TAG, ...PUSH_TAGS]) for (const n of (await reg?.getNotifications({ tag })) ?? []) n.close();
  } catch {
    // no service worker, or no permission: nothing to clear
  }
}
