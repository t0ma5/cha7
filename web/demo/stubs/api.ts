// Demo stand-in for lib/api.ts: the registry's answers made up in memory.
// Nothing that would make a real invite or change a real account works here.

import { DEFAULT_CONFIG, FREE_LIMITS, TURN_FREE_BYTES, USAGE_KEYS, type MembersResponse, type InvitesResponse, type JoinResponse, type ServerConfig, type UsageResponse } from '@cha7/shared';
import type { Identity } from '../../src/lib/identity.ts';
import { demoMembers } from '../people.ts';

export { MY_INVITES_KEY, type MyInvites } from '../../src/lib/api.ts';

const NOT_HERE = 'Not in the demo: this needs a real cha7 account.';
let config: ServerConfig = { ...DEFAULT_CONFIG, maxGroupSize: 20 };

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
export async function serverConfig(_me: Identity, set?: Partial<ServerConfig>): Promise<{ config: ServerConfig; defaults: ServerConfig }> {
  if (set) config = { ...config, ...set };
  return { config, defaults: DEFAULT_CONFIG };
}
/** Made-up numbers, one of them close to its limit. */
export async function usageToday(me: Identity, _fresh = false): Promise<UsageResponse> {
  const share = { requests: 0.31, doRequests: 0.38, rowsRead: 0.12, rowsWritten: 0.84, storedBytes: 0.06 };
  return {
    setup: true,
    at: Date.now(),
    lines: USAGE_KEYS.map((key) => ({ key, used: Math.round(FREE_LIMITS[key] * share[key]), limit: FREE_LIMITS[key] })),
    parts: { worker: 0, pages: Math.round(FREE_LIMITS.requests * share.requests), own: 27_400, scripts: [{ name: 'pages-worker--1234567-production', requests: 27_400 }, { name: 'pages-worker--7654321-production', requests: 3_600 }], ownScript: 'pages-worker--1234567-production' },
    turn: { used: 41_300_000_000, limit: TURN_FREE_BYTES },
    own: { members: demoMembers(me.pub).length, registryReads: 412, registryReadLimit: config.registryDailyReads, inboxReadLimit: config.inboxDailyReads },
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
