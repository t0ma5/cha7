// What can be done with a chat from outside it: Mute, Pin to top, Archive,
// Mark as unread. One rule for the chat info page (ChatView) and the menu on
// the rows of the chat list (components/ChatMenu.svelte), so both offer the
// same things under the same words and icons. Pure, so node can test it.

import { isUnreadChat } from './chatfilter.ts';

/** What of a chat's row the rule looks at. */
export type ActChat = {
  pub: string;
  status: string;
  unread: number;
  marked?: boolean;
  /** Muted now (a mute for a time may have ended: lib/mute.ts). */
  muted?: boolean;
  pinned?: boolean;
  archived?: boolean;
  group?: { mentions?: number } | null;
};

export type ChatActId = 'mute' | 'pin' | 'archive' | 'unread' | 'read';

export interface ChatAct {
  id: ChatActId;
  /** The icon (lib/icons.ts). */
  icon: 'mute' | 'bell' | 'pin' | 'archive' | 'unread' | 'read';
  label: string;
  /** A switch that is on now (Unmute, Unpin, Unarchive). */
  on: boolean;
}

/**
 * The entries for this chat, in their order. `notes`: it is my notes chat,
 * which has no Mute, Archive or "Mark as unread" (nothing comes in from
 * anyone, and it should stay first); one muted or archived before still gets
 * the way back. "Mark as unread" needs an accepted contact (not a blocked
 * one). `read`: offer "Mark as read" in its place while the chat is unread
 * (the chat list; an open chat is read already).
 */
export function chatActs(c: ActChat, notes: boolean, read = false): ChatAct[] {
  const out: ChatAct[] = [];
  if (!notes || c.muted) out.push({ id: 'mute', icon: c.muted ? 'mute' : 'bell', label: c.muted ? 'Unmute' : 'Mute', on: !!c.muted });
  out.push({ id: 'pin', icon: 'pin', label: c.pinned ? 'Unpin' : 'Pin to top', on: !!c.pinned });
  if (!notes || c.archived) out.push({ id: 'archive', icon: 'archive', label: c.archived ? 'Unarchive' : 'Archive', on: !!c.archived });
  if (read && isUnreadChat(c)) out.push({ id: 'read', icon: 'read', label: 'Mark as read', on: false });
  else if (!notes && c.status === 'accepted') out.push({ id: 'unread', icon: 'unread', label: 'Mark as unread', on: false });
  return out;
}

/** The menu keeps this far from the edges of the screen. */
export const MENU_EDGE = 8;

/**
 * Where a menu of w x h opens for a press at (x, y) in a screen of vw x vh:
 * its corner at the press, moved left and up as far as needed to be on the
 * screen whole (near the right edge, at the last row), never past the top or
 * the left. A menu taller than the screen starts at the top.
 */
export function placeMenu(x: number, y: number, w: number, h: number, vw: number, vh: number): { left: number; top: number } {
  const left = Math.max(MENU_EDGE, Math.min(x, vw - w - MENU_EDGE));
  // Under the press when it fits; else above it; else as low as it can be.
  const top = y + h <= vh - MENU_EDGE ? y : y - h >= MENU_EDGE ? y - h : Math.max(MENU_EDGE, vh - h - MENU_EDGE);
  return { left: Math.round(left), top: Math.round(top) };
}
