// Worker "cha7-inbox". Holds two Durable Object classes; it has no public URL.
// The Pages project "cha7" reaches them through DO bindings:
//   /inbox/<pub>/(ws|send) -> InboxDO (one per member)
//   /api/(bootstrap|join|invite) -> RegistryDO (single instance)

export { InboxDO } from './inbox.ts';
export { RegistryDO } from './registry.ts';

export default {
  async fetch(): Promise<Response> {
    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
