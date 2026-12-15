// /api/<action> (join, invites, admin actions, device links, TURN credentials)
// goes through the shared front door (shared/src/frontdoor.ts) to the single
// RegistryDO in "cha7-inbox". Junk never wakes the registry.

import { frontDoor } from '@cha7/shared';

export const onRequest: PagesFunction<Env> = ({ request, env }) => frontDoor(request, env);
