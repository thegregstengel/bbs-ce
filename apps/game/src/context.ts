/**
 * The tRPC request context — built once per HTTP request (shared by every
 * procedure in a batch) and once per WebSocket connection.
 *
 * This is the function that used to sit inline in index.ts, moved here
 * unchanged so a test can drive the REAL one through a throwaway Fastify
 * (index.ts starts the whole service when it is imported, so nothing in it can
 * be imported by a test). The one addition is the last line of the returned
 * object: built-in accounts' per-request tools, present only when the process
 * runs with AUTH_MODE=local.
 */
import type { Db } from "@bbs/db";
import { CLIENT_CONNECTION_PARAM, CLIENT_HEADER } from "@bbs/domain";
import { createContextFromHeaders, deleteAuthUser, localAuthFor, type AuthLogger } from "./auth.js";
import { clientFamilyOf, transportOf } from "./transport.js";

export interface CreateContextOptions {
  req: { headers: Record<string, string | string[] | undefined>; log?: AuthLogger };
  /** HTTP: the Fastify reply. WS: the socket. Only the HTTP one is ever used (to set a cookie). */
  res?: unknown;
  /** The `/trpc/:path` route param — HTTP only; the WS handler has no path. */
  path?: string;
  info?: { connectionParams?: Record<string, string | undefined> | null };
}

// S0.5: real Firebase ID-token + App Check verification, applied once at the
// edge (the v1 stack re-wrapped this per-callable, 224 times). WS upgrades
// can't always set headers (browsers), so tRPC connectionParams synthesize
// the same header bag and flow through the same verification.
export function buildCreateContext(deps: { db: Db; log: AuthLogger }) {
  const { db } = deps;
  return async (opts: CreateContextOptions) => {
    const headers = { ...opts.req.headers };
    const params = opts.info?.connectionParams;
    if (!headers.authorization && params?.token) headers.authorization = `Bearer ${params.token}`;
    if (!headers["x-firebase-appcheck"] && params?.appCheck) headers["x-firebase-appcheck"] = params.appCheck;
    // #497: WS can't carry headers from a browser either — the client sends its
    // build label as connectionParams.client; same header bag, same resolver.
    if (!headers[CLIENT_HEADER] && params?.[CLIENT_CONNECTION_PARAM]) headers[CLIENT_HEADER] = params[CLIENT_CONNECTION_PARAM];
    // Transport tag: the WS handler is invoked with the RAW IncomingMessage (no
    // Fastify decorations) and no `path`, while the HTTP route always carries
    // both. Feeds the appcheck.observe line AND rides ctx so the contracts base
    // procedure can refuse non-subscription ops on WS (#492).
    const transport = transportOf(opts);
    // AUTH_MODE=local only (undefined in firebase mode, and then the key is
    // not on the context at all). The reply is passed for HTTP alone: on a
    // WebSocket `res` is the socket, and no cookie can be set there.
    const localAuth = localAuthFor({
      headers: opts.req.headers,
      reply: transport === "http" ? (opts.res as { header(name: string, value: string): unknown } | undefined) : undefined,
    });
    return {
      ...(await createContextFromHeaders(headers, opts.req.log ?? deps.log, { path: opts.path ?? null, transport })),
      transport,
      clientFamily: clientFamilyOf(opts.req.headers),
      db,
      // authAdmin: the injectable sign-in write surface (account deletion).
      authAdmin: { deleteUser: (uid: string) => deleteAuthUser(uid, db) },
      ...(localAuth ? { localAuth } : {}),
    };
  };
}
