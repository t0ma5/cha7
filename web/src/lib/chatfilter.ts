// The tabs above the chat list: All / Unread / Groups / Starred. Pure, so it
// can be tested in node. The filter is this device's own: nothing of it is synced.

/** What of a chat's row the tabs look at. */
export type TabChat = {
  pub: string;
  status: string;
  unread: number;
  marked?: boolean;
  group?: { mentions?: number } | null;
};

/** `starred` is no filter of the chats: it lists starred messages, of every chat. */
export type ChatTab = 'all' | 'unread' | 'groups' | 'starred';

export const isChatTab = (x: unknown): x is ChatTab => x === 'all' || x === 'unread' || x === 'groups' || x === 'starred';

/** The tabs show from this many chats on (archived ones count): below it there is nothing worth filtering. */
export const TAB_MIN_CHATS = 6;

/**
 * Are the tabs on screen? From TAB_MIN_CHATS chats on, or as soon as a
 * message is starred: "Starred" is the only way to the starred messages, so
 * it must be there with two chats too.
 */
export function tabsWanted(chats: number, starred: boolean): boolean {
  return chats >= TAB_MIN_CHATS || starred;
}

/** Unread: messages not read yet, a mention, or my own "Mark as unread". Never a blocked contact. */
export function isUnreadChat(c: TabChat): boolean {
  if (c.status === 'blocked') return false;
  return c.unread > 0 || !!c.marked || (c.group?.mentions ?? 0) > 0;
}

/**
 * Is this chat in the tab? `active`: the open chat, which stays in "Unread"
 * while it is open (opening it reads it; it must not vanish under the finger).
 * No chat is in "Starred": that tab lists messages.
 */
export function inTab(c: TabChat, tab: ChatTab, active: string | null = null): boolean {
  if (tab === 'starred') return false;
  if (tab === 'groups') return !!c.group;
  if (tab === 'unread') return isUnreadChat(c) || (active !== null && c.pub === active);
  return true;
}
