// Server settings the admin can change (Me › Admin › Server settings). Stored
// by the registry; inboxes receive them with their membership checks (no
// extra requests) and keep a copy; apps learn the limits they enforce
// themselves (largest file) from the inbox's hello. Every value is clamped.

export interface ServerConfig {
  // Free-plan safety
  /** SQL rows one inbox may read per UTC day; past it the inbox pauses until midnight UTC. */
  inboxDailyReads: number;
  /** SQL rows the registry may read per UTC day (joins, invites, admin, device links). */
  registryDailyReads: number;
  /**
   * Share of an inbox's daily read limit that one sender (anyone but the inbox's
   * owner) may use up, in percent. Past it that sender gets 429 until 00:00 UTC.
   */
  senderReadShare: number;
  /** WebSocket connects per minute per inbox. */
  connectsPerMinute: number;
  // Messages
  /** Messages per minute one sender may send to one inbox. */
  sendsPerMinute: number;
  /** Messages a stranger can send before being accepted. */
  strangerMessages: number;
  /** Days an undelivered message or file waits on the server. */
  retentionDays: number;
  // Files
  /** Largest photo, video, audio or other file, in MB. */
  maxFileMB: number;
  /** File space a stranger (not accepted yet) may use in an inbox, in MB. */
  strangerFileMB: number;
  // Groups
  /** Most members a group chat can have, owner included (checked by the apps: the server can't see groups). */
  maxGroupSize: number;
  // Members and invites
  /** Members (not only the admin) can create invites. */
  membersCanInvite: boolean;
  /** Nobody new can join (invites stop working) until switched off again. */
  joinsPaused: boolean;
  /** Days an invite link stays valid. */
  inviteDays: number;
  /** Open invites a member can have at once. */
  memberOpenInvites: number;
  /** Invites a member can create per day. */
  memberInvitesPerDay: number;
  // Devices
  /** Days after which a device that never connected again is forgotten. */
  deviceForgetDays: number;
}

export const DEFAULT_CONFIG: ServerConfig = {
  inboxDailyReads: 300_000,
  registryDailyReads: 1_000_000,
  senderReadShare: 10,
  connectsPerMinute: 30,
  sendsPerMinute: 60,
  strangerMessages: 10,
  retentionDays: 30,
  maxFileMB: 10,
  strangerFileMB: 2,
  maxGroupSize: 3,
  membersCanInvite: true,
  joinsPaused: false,
  inviteDays: 7,
  memberOpenInvites: 3,
  memberInvitesPerDay: 5,
  deviceForgetDays: 30,
};

type NumKey = { [K in keyof ServerConfig]: ServerConfig[K] extends number ? K : never }[keyof ServerConfig];
type BoolKey = { [K in keyof ServerConfig]: ServerConfig[K] extends boolean ? K : never }[keyof ServerConfig];

/** Allowed range per number setting (inclusive). Retention can only go down
 *  (the apps and the protocol are built for 30 days); the file size goes up to
 *  what they are built for, MAX_MEDIA_BYTES (25 MB). */
export const CONFIG_RANGES: Record<NumKey, [number, number]> = {
  inboxDailyReads: [10_000, 4_000_000],
  registryDailyReads: [50_000, 4_000_000],
  senderReadShare: [1, 100],
  connectsPerMinute: [5, 120],
  sendsPerMinute: [5, 600],
  strangerMessages: [0, 100],
  retentionDays: [1, 30],
  maxFileMB: [1, 25],
  strangerFileMB: [0, 25],
  maxGroupSize: [3, 10],
  inviteDays: [1, 30],
  memberOpenInvites: [1, 20],
  memberInvitesPerDay: [1, 100],
  deviceForgetDays: [3, 90],
};
export const CONFIG_BOOLS: BoolKey[] = ['membersCanInvite', 'joinsPaused'];

/** Any input -> a complete, in-range config (unknown keys dropped, missing ones defaulted). */
export function parseConfig(x: unknown): ServerConfig {
  const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {};
  const out: ServerConfig = { ...DEFAULT_CONFIG };
  for (const [k, [lo, hi]] of Object.entries(CONFIG_RANGES) as [NumKey, [number, number]][]) {
    const v = o[k];
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.min(hi, Math.max(lo, Math.round(v)));
  }
  for (const k of CONFIG_BOOLS) if (typeof o[k] === 'boolean') out[k] = o[k] as boolean;
  return out;
}

export const DAY_MS = 86_400_000;
export const MB = 1024 * 1024;

// ---------- The daily read budget of one sender (worker/src/inbox.ts) ----------

/** SQL rows one sender may make an inbox read per UTC day. */
export function senderBudget(cfg: Pick<ServerConfig, 'inboxDailyReads' | 'senderReadShare'>): number {
  return Math.max(1, Math.floor((cfg.inboxDailyReads * cfg.senderReadShare) / 100));
}

/** A sender's saved count goes up in steps of this many rows: about 50 writes from nothing to the budget. */
export function budgetStep(budget: number): number {
  return Math.max(1, Math.round(budget / 50));
}

/**
 * Rows to add to a sender's saved count for `rows` just read. Whole steps are
 * added as they are; the rest is added as one full step with a chance of
 * rest / step (`rand`: a number in [0, 1)). On average exactly `rows` are
 * added, with one storage write per step instead of one per request, and
 * nothing has to be remembered in memory: an inbox that sleeps between a
 * sender's requests loses no count.
 */
export function budgetCharge(rows: number, step: number, rand: number): number {
  if (rows <= 0) return 0;
  const whole = Math.floor(rows / step) * step;
  return whole + (rand < (rows - whole) / step ? step : 0);
}
