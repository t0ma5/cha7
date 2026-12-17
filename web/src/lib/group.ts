// Consecutive-message grouping for the chat log.
//
// A run is a stretch of messages from the same side, sent within a short
// window, on the same day, none of them deleted. Runs get tighter spacing,
// joined corners and one timestamp at the end, instead of repeating the whole
// footer under every bubble. Pure, so it can be tested in node.

/** Messages further apart than this start a new visual block. */
export const GROUP_WINDOW_MS = 3 * 60_000;

/** `from`: in a group chat, who sent a received message. `sys`: a line about the group, never part of a run. */
export type Groupable = { out: boolean; ts: number; deleted?: boolean; from?: string; sys?: unknown };

/** True when `b` visually continues the run started by `a`. */
export function sameRun(a: Groupable | undefined, b: Groupable | undefined): boolean {
  if (!a || !b) return false;
  if (a.out !== b.out || a.deleted || b.deleted) return false;
  // In a group chat a run is one member's messages; a line about the group breaks it.
  if (a.sys || b.sys || (a.from ?? '') !== (b.from ?? '')) return false;
  const gap = b.ts - a.ts;
  if (gap < 0 || gap > GROUP_WINDOW_MS) return false;
  // A date separator always starts a new block, even at 23:59 -> 00:01.
  return new Date(a.ts).toDateString() === new Date(b.ts).toDateString();
}

/** True when the message at `i` is the first of its run. */
export function runStart(list: readonly Groupable[], i: number): boolean {
  return i === 0 || !sameRun(list[i - 1], list[i]);
}

/** True when the message at `i` is the last of its run. */
export function runEnd(list: readonly Groupable[], i: number): boolean {
  return i === list.length - 1 || !sameRun(list[i], list[i + 1]);
}

// ---------- Albums ----------
// Photos picked and sent together carry the same album id (`al`). In the chat
// log they are drawn as one grid: the photos of one album that stand next to
// each other, from the same sender, on the same day. Each is still a message
// of its own (its own menu, reactions, ticks).

/** What the album grouping looks at. */
export type AlbumRow = Groupable & { id: string; al?: string; once?: unknown; media?: { kind: string }; trash?: true };

/** At most this many photos in one grid (the most that are sent as one album). */
export const ALBUM_MAX = 10;

const albumPhoto = (m: AlbumRow | undefined): m is AlbumRow => !!m && !!m.al && !m.deleted && !m.sys && !m.once && m.media?.kind === 'image';

/** Do `a` and `b` (neighbours in the log) belong in the same grid? */
export function sameAlbum(a: AlbumRow | undefined, b: AlbumRow | undefined): boolean {
  if (!albumPhoto(a) || !albumPhoto(b)) return false;
  if (a.al !== b.al || a.out !== b.out || (a.from ?? '') !== (b.from ?? '')) return false;
  // (My notes: a photo in the trash is not in the grid of the ones that are not.)
  if (!!a.trash !== !!b.trash) return false;
  return new Date(a.ts).toDateString() === new Date(b.ts).toDateString();
}

/**
 * The log as rows: `i` is where a row starts in the list, `n` how many
 * messages it holds (1: a message by itself; 2 or more: an album).
 * `breakAt`: the id of a message that always starts a new row (the first
 * unread one: the "Unread messages" line stands above it).
 */
export function logRows(list: readonly AlbumRow[], breakAt: string | null = null): { i: number; n: number }[] {
  const rows: { i: number; n: number }[] = [];
  for (let i = 0; i < list.length; ) {
    let n = 1;
    while (n < ALBUM_MAX && i + n < list.length && list[i + n].id !== breakAt && sameAlbum(list[i + n - 1], list[i + n])) n++;
    rows.push({ i, n });
    i += n;
  }
  return rows;
}
