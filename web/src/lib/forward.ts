/**
 * Forwarding a file to several chats: which chats can share one upload. Pure,
 * so the rule is tested apart from the app (scripts/forward-test.ts).
 *
 * A forwarded file is uploaded once, to my own inbox, with the people of
 * every chosen chat as its readers (as group media is, see media.ts), instead
 * of once per chat. Two things limit what one upload can carry:
 *  - a file has at most MAX_BLOB_READERS readers, and a chat is never split
 *    (its one message names one file);
 *  - nobody gets the same file in two chats: their app stores a file under
 *    its id, and the server lets a file go once each reader has it, so the
 *    second chat's copy could be gone when they tap it.
 * Chats that don't fit together go into another upload, in as few as needed.
 */
import { MAX_BLOB_READERS } from '@cha7/shared';

/** A chat a file is forwarded to, and who reads the file there (1:1: the contact; a group: its other members; my notes: nobody). */
export interface ForwardTarget {
  pub: string;
  readers: readonly string[];
}

/** One upload: the chats whose messages point at it, and everyone who may download it. */
export interface ForwardUpload {
  chats: string[];
  readers: string[];
}

/** Above this many chats the plan is made greedily (first fit, largest first) instead of trying every split. */
const EXACT_UP_TO = 8;

/**
 * Sorts the chats into as few uploads as possible: within one upload no
 * reader twice, and at most `max` readers. A chat with nobody to read the
 * file (my notes, a group of one) or with more than `max` readers stands
 * alone. The order of the chats is kept, in and between uploads.
 */
export function planUploads(targets: readonly ForwardTarget[], max: number = MAX_BLOB_READERS): ForwardUpload[] {
  const sets = targets.map((t) => [...new Set(t.readers)]);
  const alone = (i: number) => sets[i].length === 0 || sets[i].length > max;
  const fits = (bin: number[], i: number) => {
    if (alone(i) || bin.some(alone)) return false;
    const have = new Set(bin.flatMap((j) => sets[j]));
    return have.size + sets[i].length <= max && sets[i].every((r) => !have.has(r));
  };
  let best: number[][] | null = null;
  if (targets.length <= EXACT_UP_TO) {
    // Every way to put chat i into one of the bins so far, or a new one; a branch that can't beat the best is dropped.
    const walk = (i: number, bins: number[][]) => {
      if (best && bins.length >= best.length) return;
      if (i === targets.length) {
        best = bins.map((b) => [...b]);
        return;
      }
      for (const b of bins) {
        if (!fits(b, i)) continue;
        b.push(i);
        walk(i + 1, bins);
        b.pop();
      }
      bins.push([i]);
      walk(i + 1, bins);
      bins.pop();
    };
    walk(0, []);
  } else {
    const bins: number[][] = [];
    const order = targets.map((_, i) => i).sort((a, b) => sets[b].length - sets[a].length || a - b);
    for (const i of order) {
      const b = bins.find((x) => fits(x, i));
      if (b) b.push(i);
      else bins.push([i]);
    }
    best = bins;
  }
  return (best ?? [])
    .map((b) => [...b].sort((x, y) => x - y))
    .sort((x, y) => x[0] - y[0])
    .map((b) => ({ chats: b.map((i) => targets[i].pub), readers: b.flatMap((i) => sets[i]) }));
}
