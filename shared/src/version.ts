// /version.json: a plain file the build writes next to the app.
//
//   {"build":"<hash>","v":5,"built":"2026-12-15"}
//
// - `build`: a hash of the app's code and styles (web/vite.config.ts). An
//   open app compares it with its own and offers "Update" when it differs.
//   That check looks at `build` and nothing else.
// - `v`: the protocol version the server speaks (PROTOCOL_VERSION). The app
//   and the server go out in one deploy, so the file's `v` is the server's.
// - `built`: the UTC day of the build.
//
// `v` and `built` are for another server's admin (federation): whether this
// server is up, and whether it is behind. The file is static, so reading it
// costs this server nothing, however often and by whomever. It is not signed
// and says nothing a visitor could not see by loading the app.

import { PROTOCOL_VERSION } from './protocol.ts';

export interface VersionFile {
  build: string;
  v: number;
  built: string;
}

/** What the build writes. `now`: the time of the build (ms). */
export function versionFile(build: string, now: number): VersionFile {
  return { build, v: PROTOCOL_VERSION, built: new Date(now).toISOString().slice(0, 10) };
}

/**
 * The app's update check: the build to update to, or null (the same build,
 * or an answer without one). Only `build` counts: a new `built` day or
 * another `v` with the same `build` is no update.
 */
export function updateBuild(body: unknown, own: string): string | null {
  const build = typeof body === 'object' && body !== null ? (body as { build?: unknown }).build : undefined;
  return typeof build === 'string' && build !== '' && build !== own ? build : null;
}

/**
 * Another server's /version.json, read with care: its shape may change with
 * a protocol version. A field that is not as expected is null ("unknown"),
 * never an error.
 */
export function readVersion(body: unknown): { build: string | null; v: number | null; built: string | null } {
  const o = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  return {
    build: typeof o.build === 'string' && o.build !== '' && o.build.length <= 64 ? o.build : null,
    v: typeof o.v === 'number' && Number.isInteger(o.v) && o.v > 0 && o.v < 1_000_000 ? o.v : null,
    built: typeof o.built === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.built) ? o.built : null,
  };
}
