// The demo's made-up people: invented names, keys made fresh on every load.

import { newSeed, pubFromSeed } from '../src/lib/identity.ts';
import type { MembersResponse } from '@cha7/shared';

const person = (name: string) => ({ name, pub: pubFromSeed(newSeed()) });

export const MAYA = person('Maya');
export const JONAS = person('Jonas');
export const THEO = person('Theo');
export const INES = person('Ines');
export const ALL = [MAYA, JONAS, THEO, INES];

const DAY = 86400_000;

/** Settings › Members (the demo account is the admin). */
export function demoMembers(me: string): MembersResponse['members'] {
  const now = Date.now();
  return [
    { pub: me, joined: now - 120 * DAY, admin: true },
    { pub: MAYA.pub, joined: now - 110 * DAY, admin: false, invitedBy: me },
    { pub: JONAS.pub, joined: now - 95 * DAY, admin: false, invitedBy: me },
    { pub: INES.pub, joined: now - 60 * DAY, admin: false, invitedBy: MAYA.pub },
    { pub: THEO.pub, joined: now - 2 * DAY, admin: false, invitedBy: MAYA.pub },
  ];
}
