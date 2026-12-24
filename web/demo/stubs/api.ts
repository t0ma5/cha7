// Demo stand-in for lib/api.ts: the registry's answers made up in memory.
// Nothing that would make a real invite or change a real account works here.

import { DAY_MS, DEFAULT_CONFIG, FREE_LIMITS, MAX_FED_PEERS, PROTOCOL_VERSION, TURN_FREE_BYTES, USAGE_KEYS, type FedOp, type FedResponse, type MembersResponse, type InvitesResponse, type JoinResponse, type ServerConfig, type UsageResponse } from '@cha7/shared';
import type { Identity } from '../../src/lib/identity.ts';
import { demoMembers } from '../people.ts';

export { MY_INVITES_KEY, type MyInvites } from '../../src/lib/api.ts';

const NOT_HERE = 'Not in the demo: this needs a real cha7 account.';
let config: ServerConfig = { ...DEFAULT_CONFIG, maxGroupSize: 10 };

export async function join(_kind: 'invite' | 'bootstrap', _secret: string, _seed: Uint8Array): Promise<JoinResponse> {
  throw new Error(NOT_HERE);
}
export async function createInvite(_me: Identity): Promise<{ link: string; exp: number }> {
  throw new Error(NOT_HERE);
}
export function turnServers(_me: Identity, _fresh = false): Promise<RTCIceServer[]> {
  return Promise.resolve([]);
}
export const relayAllowanceGone = (): boolean => false;
export async function listMembers(me: Identity): Promise<MembersResponse['members']> {
  return demoMembers(me.pub);
}
export async function serverConfig(_me: Identity, set?: Partial<ServerConfig>): Promise<{ config: ServerConfig; defaults: ServerConfig; relay: boolean }> {
  if (set) config = { ...config, ...set };
  // The demo shows the hint an admin of a new server sees (no TURN key yet).
  return { config, defaults: DEFAULT_CONFIG, relay: false };
}
/** The Federation card in the demo: one made-up friend server, connected. Nothing is asked of anyone; changes are not kept. */
export async function fedAdmin(_me: Identity, op: FedOp, _host = '', _key = ''): Promise<FedResponse> {
  const key = 'q'.repeat(43);
  const list: FedResponse = {
    key: 'd'.repeat(43), v: PROTOCOL_VERSION, max: MAX_FED_PEERS,
    peers: [{ host: 'chat.friends.example', key, added: Date.now() - 12 * DAY_MS, paused: false, state: 'ok', v: PROTOCOL_VERSION, at: Date.now() - DAY_MS, online: true, fileV: PROTOCOL_VERSION, built: new Date(Date.now() - 3 * DAY_MS).toISOString().slice(0, 10) }],
  };
  return op === 'list' ? list : { ...list, error: NOT_HERE };
}
/** Made-up numbers in line with a real small instance's day (a handful of people chatting): all at 2% or less. */
export async function usageToday(me: Identity, _fresh = false): Promise<UsageResponse> {
  const share = { requests: 0.013, doRequests: 0.02, rowsRead: 0.007, rowsWritten: 0.018, duration: 0.012, storedBytes: 0.014 };
  return {
    setup: true,
    at: Date.now(),
    lines: USAGE_KEYS.map((key) => ({ key, used: Math.round(FREE_LIMITS[key] * share[key]), limit: FREE_LIMITS[key] })),
    yesterday: { requests: 1_870, doRequests: 2_940, rowsRead: 51_200, rowsWritten: 2_310, duration: 208 },
    parts: { worker: 0, pages: Math.round(FREE_LIMITS.requests * share.requests), own: 1_210, scripts: [{ name: 'pages-worker--1234567-production', requests: 1_210 }, { name: 'pages-worker--7654321-production', requests: 90 }], ownScript: 'pages-worker--1234567-production', mode: 'pages', workerName: 'cha7-inbox' },
    turn: { used: 1_200_000_000, limit: TURN_FREE_BYTES },
    own: { members: demoMembers(me.pub).length, registryReads: 412, registryReadLimit: config.registryDailyReads, inboxReadLimit: config.inboxDailyReads, deviceForgetDays: config.deviceForgetDays },
    // In line with the storage share above: mostly photos waiting for a laptop that wasn't opened for a while.
    store: {
      asked: demoMembers(me.pub).length,
      answered: demoMembers(me.pub).length,
      db: Math.round(FREE_LIMITS.storedBytes * share.storedBytes),
      msgs: 46,
      msgBytes: 410_000,
      files: 9,
      fileBytes: 38_000_000,
      oldest: Date.now() - 9.5 * DAY_MS,
      idle: 1,
      idleDays: 9,
      // Whose: one member's laptop holds nearly all of it; the others were only offline for a bit.
      members: [
        { pub: demoMembers(me.pub).find((m) => m.pub !== me.pub)?.pub ?? me.pub, msgs: 41, msgBytes: 371_000, files: 8, fileBytes: 35_500_000, idle: 1, idleDays: 9 },
        { pub: me.pub, msgs: 5, msgBytes: 39_000, files: 1, fileBytes: 2_500_000, idle: 0, idleDays: 0 },
      ],
      more: 0,
    },
    rows: demoRows(me.pub, Math.round(FREE_LIMITS.rowsWritten * share.rowsWritten)),
  };
}
/** The rows written above, split by who and by hour (quiet at night, busier in the day). */
function demoRows(mine: string, total: number): UsageResponse['rows'] {
  const now = Date.now();
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  const hoursSoFar = Math.max(1, Math.floor((now - day) / 3_600_000) + 1);
  const weight = (h: number) => (h >= 7 && h <= 21 ? 4 : 1);
  const all = Array.from({ length: hoursSoFar }, (_, h) => weight(h));
  const sum = all.reduce((a, b) => a + b, 0);
  const others = demoMembers(mine)
    .map((m) => m.pub)
    .filter((p) => p !== mine);
  const registry = Math.round(total * 0.15);
  const other = Math.round(total * 0.02);
  const inboxes = total - registry - other;
  return {
    registry,
    inboxes,
    other,
    busiest: [
      { pub: mine, written: Math.round(inboxes * 0.45) },
      ...others.slice(0, 2).map((pub, i) => ({ pub, written: Math.round(inboxes * (i ? 0.15 : 0.25)) })),
    ],
    hours: all.map((w, h) => ({ at: day + h * 3_600_000, written: Math.round((total * w) / sum) })),
  };
}
export async function listInvites(_me: Identity): Promise<InvitesResponse['invites']> {
  return [];
}
export async function deleteInvite(_me: Identity, _id: string): Promise<void> {}
export async function removeMember(_me: Identity, _target: string): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function deleteAccount(_me: Identity): Promise<void> {
  throw new Error(NOT_HERE);
}
