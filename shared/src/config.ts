// Server settings the admin can change (Me › Admin › Server settings). Stored
// by the registry; inboxes receive them with their membership checks (no
// extra requests) and keep a copy. Every value is clamped to its range.

export interface ServerConfig {
  /** SQL rows one inbox may read per UTC day; past it the inbox refuses work until midnight UTC. */
  inboxDailyReads: number;
  /** Messages per minute one sender may send to one inbox. */
  sendsPerMinute: number;
  /** Messages a stranger can send before being accepted. */
  strangerMessages: number;
  /** Members (not only the admin) can create invites. */
  membersCanInvite: boolean;
  /** Open invites a member can have at once. */
  memberOpenInvites: number;
  /** Invites a member can create per day. */
  memberInvitesPerDay: number;
}

export const DEFAULT_CONFIG: ServerConfig = {
  inboxDailyReads: 300_000,
  sendsPerMinute: 60,
  strangerMessages: 10,
  membersCanInvite: true,
  memberOpenInvites: 3,
  memberInvitesPerDay: 5,
};

/** Allowed range per number setting (inclusive). */
export const CONFIG_RANGES: Record<Exclude<keyof ServerConfig, 'membersCanInvite'>, [number, number]> = {
  inboxDailyReads: [10_000, 4_000_000],
  sendsPerMinute: [5, 600],
  strangerMessages: [0, 100],
  memberOpenInvites: [1, 20],
  memberInvitesPerDay: [1, 100],
};

/** Any input -> a complete, in-range config (unknown keys dropped, missing ones defaulted). */
export function parseConfig(x: unknown): ServerConfig {
  const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {};
  const out: ServerConfig = { ...DEFAULT_CONFIG };
  for (const [k, [lo, hi]] of Object.entries(CONFIG_RANGES) as [keyof typeof CONFIG_RANGES, [number, number]][]) {
    const v = o[k];
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.min(hi, Math.max(lo, Math.round(v)));
  }
  if (typeof o.membersCanInvite === 'boolean') out.membersCanInvite = o.membersCanInvite;
  return out;
}
