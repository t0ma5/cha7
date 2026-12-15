// The Worker. Holds the two Durable Object classes and answers /api/* and
// /inbox/* through the shared front door (shared/src/frontdoor.ts):
//   /inbox/<pub>/(ws|send|key|lock|cert|blob/..) -> InboxDO (one per member)
//   /api/<action> -> RegistryDO (single instance)
//   /api/instance -> answered here, no Durable Object (instance.ts)
// and, between servers (fed.ts):
//   /inbox/<pub>/(send|key|blob) with Cha7-Home (or Cha7-Home-Key) -> passed on to that server
//   /inbox/<pub>/(send|key|blob) with Cha7-Server -> taken from a trusted server
//   GET /api/peer                            -> "do you take my requests?"
//   POST /api/peer                           -> "I moved to this address"
// Anything else is 404.
//
// It is one Worker that also serves the app's files as static assets
// (`run_worker_first`: only /api/* and /inbox/* run this handler): the live
// instance "cha7-inbox" (worker/wrangler.jsonc) and every button instance
// (the root wrangler.jsonc).

import { frontDoor } from '@cha7/shared';
import { INSTANCE_PATH, instance } from './instance.ts';
import { fedForget, fedInbound, fedKind, fedOutbound, fedPeer } from './fed.ts';

export { InboxDO } from './inbox.ts';
export { RegistryDO } from './registry.ts';

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === INSTANCE_PATH) return instance(request, env);
    // A request for, or from, another server. Without one of its two headers nothing here runs.
    const fed = fedKind(request, pathname);
    if (fed === 'peer') return fedPeer(request, env);
    if (fed === 'in') return fedInbound(request, env);
    if (fed === 'out') {
      // Null: the server the app named is this one, so it is a request inside this server after all.
      const out = await fedOutbound(request, env);
      if (out) return out;
    }
    const res = await frontDoor(request, env);
    // The admin changed the trusted list, or a member was removed: this Worker forgets what it remembered (fed.ts).
    fedForget(pathname, res.status);
    return res;
  },
} satisfies ExportedHandler<Env>;
