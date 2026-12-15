// The Worker. Holds the two Durable Object classes and answers /api/* and
// /inbox/* through the shared front door (shared/src/frontdoor.ts):
//   /inbox/<pub>/(ws|send|key|lock|blob/..) -> InboxDO (one per member)
//   /api/<action> -> RegistryDO (single instance)
// Anything else is 404.
//
// Two ways to host it:
// - "cha7-inbox" (worker/wrangler.jsonc, the live instance today): no public
//   URL. The Pages project "cha7" reaches the Durable Objects through DO
//   bindings, and its two Functions call the same front door. This handler is
//   then never reached.
// - one Worker (the root wrangler.jsonc): the app's files are static assets
//   and only /api/* and /inbox/* run this handler (`run_worker_first`).

import { frontDoor } from '@cha7/shared';

export { InboxDO } from './inbox.ts';
export { RegistryDO } from './registry.ts';

export default {
  fetch(request, env): Promise<Response> {
    return frontDoor(request, env);
  },
} satisfies ExportedHandler<Env>;
