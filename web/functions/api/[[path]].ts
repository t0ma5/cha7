// Forwards /api/(bootstrap|join|invite) to the single RegistryDO in "cha7-inbox".

import { parseApiPath } from '@cha7/shared';

export const onRequest: PagesFunction<Env> = async ({ request, env, params }) => {
  const raw = params.path;
  const segments = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (!parseApiPath(segments)) return new Response('Not found', { status: 404 });
  const stub = env.REGISTRY.get(env.REGISTRY.idFromName('registry'));
  return stub.fetch(request);
};
