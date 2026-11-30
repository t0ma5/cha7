// The demo's made-up people: invented names, keys made fresh on every load.

import { newSeed, pubFromSeed } from '../src/lib/identity.ts';
import type { MembersResponse } from '@cha7/shared';

const person = (name: string) => ({ name, pub: pubFromSeed(newSeed()) });

export const TAIKA = person('Taika');
export const ILKE = person('Ilke');
export const TOM = person('Tom');
export const MAYA = person('Maya');
export const ALL = [TAIKA, ILKE, TOM, MAYA];

const DAY = 86400_000;

/** Settings › Members (the demo account is the admin). */
export function demoMembers(me: string): MembersResponse['members'] {
  const now = Date.now();
  return [
    { pub: me, joined: now - 120 * DAY, admin: true },
    { pub: TAIKA.pub, joined: now - 110 * DAY, admin: false, invitedBy: me },
    { pub: ILKE.pub, joined: now - 95 * DAY, admin: false, invitedBy: me },
    { pub: MAYA.pub, joined: now - 60 * DAY, admin: false, invitedBy: TAIKA.pub },
    { pub: TOM.pub, joined: now - 2 * DAY, admin: false, invitedBy: TAIKA.pub },
  ];
}
