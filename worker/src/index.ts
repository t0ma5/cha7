// The Worker. Holds the two Durable Object classes and answers /api/* and
// /inbox/* through the shared front door (shared/src/frontdoor.ts):
//   /inbox/<pub>/(ws|send|key|lock|cert|blob/..) -> InboxDO (one per member)
//   /api/<action> -> RegistryDO (single instance)
//   /api/instance -> answered here, no Durable Object (instance.ts)
// Anything else is 404.
//
// It is one Worker that also serves the app's files as static assets
// (`run_worker_first`: only /api/* and /inbox/* run this handler): the live
// instance "cha7-inbox" (worker/wrangler.jsonc) and every button instance
// (the root wrangler.jsonc).

import { frontDoor } from '@cha7/shared';
import { INSTANCE_PATH, instance } from './instance.ts';

export { InboxDO } from './inbox.ts';
export { RegistryDO } from './registry.ts';

export default {
  fetch(request, env): Promise<Response> {
    if (new URL(request.url).pathname === INSTANCE_PATH) return instance(request, env);
    return frontDoor(request, env);
  },
} satisfies ExportedHandler<Env>;
