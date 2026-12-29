// The app's own code, as the terminal client uses it: the chat controller
// (web/src/lib/chats.svelte.ts), the device link and the account on this
// device. Nothing here is a copy; the modules are the browser app's, built
// into dist/cha7-tui.mjs.
//
// Loaded only after shims.ts has put the browser's few globals in place
// (tui.ts imports this file with `await import`), since the app's modules
// expect them from their first line on.

import { Chats } from '../../../web/src/lib/chats.svelte.ts';
import type { Status } from '../../../web/src/lib/inbox.ts';

export { Chats };
export type { Status };
export { loadIdentity } from '../../../web/src/lib/identity.ts';
export { fetchLink, LinkError } from '../../../web/src/lib/link.ts';
export { applyLinked } from '../../../web/src/lib/restore.ts';

/**
 * Calls `seen` with the connection's state now, and again whenever it
 * changes (the controller's fields are reactive; this is the one place that
 * listens the way a page's component would). Returns the stop function.
 */
export function watchStatus(chats: Chats, seen: (s: Status) => void): () => void {
  return $effect.root(() => {
    $effect(() => seen(chats.status));
  });
}

// ---------- For the chat screen (screen.ts) ----------
// The app's own helpers, so the terminal says what the app says: names,
// previews, quotes, formatted text, group lines, ticks, timers.

export { displayName, preview } from '../../../web/src/lib/chats.svelte.ts';
export { kvDel, kvGet, kvSet } from '../../../web/src/lib/db.ts';
export type { Contact, Message } from '../../../web/src/lib/db.ts';
export { shownBlocks } from '../../../web/src/lib/markdown.ts';
export { canOpenOnce, onceLabel, quoteText } from '../../../web/src/lib/once.ts';
export { TTL_CHOICES, ttlLabel } from '../../../web/src/lib/expire.ts';
export { activeMembers, countedMem, groupStatus, listedMembers, mentionsIn, sysText, unreached, waitingFor } from '../../../web/src/lib/groups.ts';
export { runEnd, runStart } from '../../../web/src/lib/group.ts';
export { accText, coordsText } from '../../../web/src/lib/location.ts';
export { clockNow } from '../../../web/src/lib/clock.ts';
export { safetyNumber } from '../../../web/src/lib/safety.ts';
export { NOTE_CUT } from '../../../web/src/lib/notes.ts';
export { REACTIONS, reactionOf } from '@cha7/shared';
export type { Quote, Reaction } from '@cha7/shared';

/**
 * Calls `changed` whenever something the chat screen shows has changed in
 * the controller (the same fields a page's components read). Returns the
 * stop function.
 */
export function watchScreen(chats: Chats, changed: () => void): () => void {
  return $effect.root(() => {
    $effect(() => {
      void chats.status;
      void chats.contacts;
      void chats.messages;
      void chats.active;
      void chats.error;
      void chats.errorPeer;
      void chats.refused;
      void chats.held;
      void chats.clockOff;
      void chats.unreachable;
      void chats.queued;
      void chats.hasOlder;
      void chats.hasNewer;
      void chats.loadingOlder;
      void chats.unreadFrom;
      void chats.readReceipts;
      void chats.groupReadReceipts;
      void chats.hidePreviews;
      void chats.autoDownload;
      void chats.maxFile;
      void chats.retention;
      void chats.devices;
      void chats.reminders;
      void chats.muteEnded;
      void chats.scheduled;
      changed();
    });
  });
}
export { fmtDur } from '../../../web/src/lib/media.ts';
export { pinnable } from '../../../web/src/lib/batch.ts';
export { canStar } from '../../../web/src/lib/star.ts';

// ---------- Files and search (step 3) ----------
export type { Attachment } from '../../../web/src/lib/chats.svelte.ts';
export { SEARCH_ALL_MAX, getMedia, getMessage, searchAll } from '../../../web/src/lib/db.ts';
export { plainText } from '../../../web/src/lib/markdown.ts';
export { tagQuery } from '../../../web/src/lib/tags.ts';
export { HUGE_SHOWN, MAX_IMAGE_PIXELS, imageSize, tooManyPixels } from '../../../web/src/lib/imagesize.ts';
export { FILE_MIME, cleanFileName } from '@cha7/shared';

// ---------- Forward, starred, later, reminders, long notes, contacts, groups ----------
import { cleanName, parseContactLink } from '@cha7/shared';
export { cleanName };
export { MAX_ALBUM, MIN_GROUP_CREATE } from '@cha7/shared';
export { MAX_FORWARD_CHATS } from '../../../web/src/lib/chats.svelte.ts';
export { STARRED_MAX, listStarredAll } from '../../../web/src/lib/db.ts';
export { MAX_FORMAT_NOTE, toggleTask } from '../../../web/src/lib/markdown.ts';
export { LATER_TOO_FAR, REMIND_TOO_FAR, laterOk, parseWhen, remindOk, whenText } from '../../../web/src/lib/remind.ts';
export { muteText, untilText } from '../../../web/src/lib/mute.ts';
export { takesFiles } from '../../../web/src/lib/sharein.ts';
/** A contact link as it was typed or pasted; `home` is the server it names, '' for the one this profile is on. */
export const contactLink = (text: string): ReturnType<typeof parseContactLink> => parseContactLink(text, location.host);
