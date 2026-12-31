// "Log out this device" (Settings › Devices, components/LogOut.svelte): the
// server forgets this device, then everything cha7 keeps in this browser goes
// and the start page shows. The account itself lives on, on my other devices
// or in a backup. See DOCS "Log out this device".

import type { Chats } from './chats.svelte.ts';
import { wipeLocal } from './db.ts';
import { reloadOthers } from './lock.svelte.ts';
import { clearAllNotifications } from './notify.ts';
import { unsubscribePush } from './push.ts';

/** What the start page says after a logout: 'out', or 'listed' (the server could not be told, so my other devices still list this one). */
export const LOGGED_OUT_FLAG = 'cha7-logged-out';

/** Waits for `p`, but never longer than `ms`, and never fails. */
const within = (ms: number, p: Promise<unknown>): Promise<unknown> =>
  Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);

/** Is there a server to load the start page from? (The copy for offline use is deleted with everything else.) */
async function reachable(): Promise<boolean> {
  try {
    return (await fetch('/version.json', { cache: 'no-store', signal: AbortSignal.timeout(3_000) })).ok;
  } catch {
    return false;
  }
}

/** Offline: the last thing this page shows, in place of the whole app (the chats were still on it). */
function farewell(told: boolean): void {
  const main = document.createElement('main');
  main.className = 'narrow';
  const h = document.createElement('h1');
  h.textContent = 'Logged out';
  const p = document.createElement('p');
  p.textContent =
    'cha7 deleted your account and chats from this device. ' +
    (told ? '' : 'There is no connection, so your other devices may still list this one: open Settings › Devices there and tap “Forget”. ') +
    'You can close this page.';
  main.append(h, p);
  document.body.replaceChildren(main);
}

/**
 * When it worked, the page leaves for the start page (offline: it only says so). Throws
 * if what is stored here could not be deleted.
 */
export async function logOut(chats: Chats): Promise<void> {
  const told = await chats.leave();
  // The browser's push subscription: without this, a server that wasn't told could go on alerting here.
  await within(3_000, unsubscribePush());
  await within(1_000, clearAllNotifications()); // they show names
  void navigator.clearAppBadge?.().catch(() => {}); // the unread count on the app's icon
  await wipeLocal(true);
  reloadOthers();
  try {
    sessionStorage.clear();
    sessionStorage.setItem(LOGGED_OUT_FLAG, told ? 'out' : 'listed');
  } catch {
    // storage off: the start page just won't say it
  }
  if (await reachable()) location.replace('/');
  else farewell(told);
}

/** Read once by the start page. */
export function loggedOut(): 'out' | 'listed' | null {
  try {
    const v = sessionStorage.getItem(LOGGED_OUT_FLAG);
    sessionStorage.removeItem(LOGGED_OUT_FLAG);
    return v === 'out' || v === 'listed' ? v : null;
  } catch {
    return null;
  }
}
