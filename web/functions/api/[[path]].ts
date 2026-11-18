// Forwards /api/<action> (join, invites, admin actions, device links, TURN credentials) to the single RegistryDO in "cha7-inbox".

import { parseApiPath, prefilterApi } from '@cha7/shared';

export const onRequest: PagesFunction<Env> = async ({ request, env, params }) => {
  const raw = params.path;
  const segments = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const action = parseApiPath(segments);
  if (!action) return new Response('Not found', { status: 404 });
  // Junk never wakes the registry (see shared/src/prefilter.ts).
  const refused = prefilterApi(action, request);
  if (refused !== null) return new Response(null, { status: refused, headers: { 'X-Content-Type-Options': 'nosniff' } });
  const stub = env.REGISTRY.get(env.REGISTRY.idFromName('registry'));
  return stub.fetch(request);
};
