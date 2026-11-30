// Demo stand-in for lib/api.ts: the registry's answers made up in memory.
// Nothing that would make a real invite or change a real account works here.

import { DEFAULT_CONFIG, type MembersResponse, type InvitesResponse, type JoinResponse, type ServerConfig } from '@cha7/shared';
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
export async function listMembers(me: Identity): Promise<MembersResponse['members']> {
  return demoMembers(me.pub);
}
export async function serverConfig(_me: Identity, set?: Partial<ServerConfig>): Promise<{ config: ServerConfig; defaults: ServerConfig }> {
  if (set) config = { ...config, ...set };
  return { config, defaults: DEFAULT_CONFIG };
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
