// The front door: the one piece of code every /api/* and /inbox/* request
// passes before a Durable Object. It runs in the two Pages Functions
// (web/functions) and in the Worker's own fetch handler (worker/src/index.ts),
// so both ways of hosting check and forward exactly the same.
//
//   /api/<action>                              -> the single RegistryDO
//   /inbox/<pub>/(ws|send|key|lock|blob/..)    -> that member's InboxDO
//
// The path is checked first (a random URL never creates a Durable Object),
// then the cheap checks of prefilter.ts (junk never wakes one). The request
// is passed on unchanged: a WebSocket upgrade goes through as it is.

import { parseApiPath, parseInboxPath } from './protocol.ts';
import { prefilterApi, prefilterInbox, refuse } from './prefilter.ts';

/** What the front door needs of a Durable Object binding. */
export interface DoorNamespace<Id> {
  idFromName(name: string): Id;
  get(id: Id): { fetch(request: Request): Promise<Response> };
}

/** The name of the one registry object. */
export const REGISTRY_NAME = 'registry';

const notFound = () => new Response('Not found', { status: 404 });

/**
 * The pieces of `pathname` after `prefix`: cut at "/", each decoded (what
 * Pages hands a `[[path]]` Function as `params.path`). Null when the path is
 * not under the prefix or a piece can't be decoded. An empty piece
 * ("/api/", "/api/join/", "/inbox//ws") stays in the list as '', which no
 * route accepts.
 */
export function splitPath(pathname: string, prefix: string): string[] | null {
  if (!pathname.startsWith(prefix)) return null;
  try {
    return pathname
      .slice(prefix.length)
      .split('/')
      .map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}

/** Checks a request and passes it to its Durable Object. Anything that is not a known /api or /inbox path: 404. */
export async function frontDoor<A, B>(request: Request, env: { REGISTRY: DoorNamespace<A>; INBOX: DoorNamespace<B> }, now = Date.now()): Promise<Response> {
  const { pathname } = new URL(request.url);

  const api = splitPath(pathname, '/api/');
  if (api) {
    const action = parseApiPath(api);
    if (!action) return notFound();
    const refused = prefilterApi(action, request, now);
    if (refused !== null) return refuse(refused, now);
    return env.REGISTRY.get(env.REGISTRY.idFromName(REGISTRY_NAME)).fetch(request);
  }

  const inbox = splitPath(pathname, '/inbox/');
  if (inbox) {
    const route = parseInboxPath(inbox);
    if (!route) return notFound();
    const refused = prefilterInbox(route, request, now);
    if (refused !== null) return refuse(refused, now);
    return env.INBOX.get(env.INBOX.idFromName(route.inbox)).fetch(request);
  }

  return notFound();
}
