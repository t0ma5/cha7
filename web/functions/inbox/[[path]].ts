// /inbox/<pubkey>/(ws|send|key|lock|blob/..) goes through the shared front
// door (shared/src/frontdoor.ts) to that user's InboxDO in the Worker
// "cha7-inbox". The path is checked there, so random URLs never create a DO,
// and junk never wakes one. WebSocket upgrades pass through unchanged (same
// origin, no CORS).

import { frontDoor } from '@cha7/shared';

export const onRequest: PagesFunction<Env> = ({ request, env }) => frontDoor(request, env);
