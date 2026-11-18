// Forwards /inbox/<pubkey>/(ws|send) to that user's InboxDO in the Worker
// "cha7-inbox". The path is validated here so random URLs never create a DO.
// WebSocket upgrades pass through unchanged (same origin, no CORS).

import { parseInboxPath, prefilterInbox } from '@cha7/shared';

export const onRequest: PagesFunction<Env> = async ({ request, env, params }) => {
  const raw = params.path;
  const segments = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const route = parseInboxPath(segments);
  if (!route) return new Response('Not found', { status: 404 });
  // Junk (wrong method, malformed or stale auth fields, oversized body) never wakes a DO.
  const refused = prefilterInbox(route, request);
  if (refused !== null) return new Response(null, { status: refused, headers: { 'X-Content-Type-Options': 'nosniff' } });
  const stub = env.INBOX.get(env.INBOX.idFromName(route.inbox));
  return stub.fetch(request);
};
