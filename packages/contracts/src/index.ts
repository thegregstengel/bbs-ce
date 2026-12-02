/**
 * @bbs/contracts — the ONE copy of every API type.
 *
 * tRPC routers are defined in apps/game and export their type here-adjacent;
 * clients (mobile, admin) consume `AppRouter` for end-to-end types with zero
 * codegen. Zod schemas shared by client + server live in this package so the
 * v1 mirror-drift class (resourceTypes.ts twins) is impossible by construction.
 *
 * Stage 0 scope: the tRPC init + the ping contract used by Milestone M0.
 */
import { initTRPC, TRPCError } from "@trpc/server";
// Type-only: erased at runtime, so clients consuming contracts never load drizzle.
import type { Db } from "@bbs/db";
import type { LocalAuthContext } from "./auth.js";

/** Per-request context. S0.5 fills `auth` from Firebase ID + App Check tokens. */
export interface RequestContext {
  auth: {
    uid: string | null;
    /** Whether an App Check token was presented and verified. */
    appCheckVerified: boolean;
    /** From the ID token — bootstrap gates password-provider accounts on this (v1 parity). */
    emailVerified: boolean;
    /** `firebase.sign_in_provider` claim: 'password' | 'google.com' | … */
    signInProvider: string | null;
    email: string | null;
  };
  /**
   * Which client build sent this request (#497) — the resolved label from
   * @bbs/domain `resolveClientLabel` (`android/2.11.0/3e15443`,
   * `undeclared:android-okhttp`, `malformed:…`). Attribution only, never a
   * gate; written to game_log.client. Optional: tests and worker contexts omit it.
   */
  client?: string | null;
  /** Drizzle client, injected by the service (S1.3). */
  db: Db;
  /**
   * Firebase Auth admin surface, injected by the service (account deletion).
   * Optional: integration tests inject a stub; contexts that never delete
   * accounts (worker jobs) omit it.
   */
  authAdmin?: {
    /** Deletes the Firebase Auth user. Must reject with `code: "auth/user-not-found"` semantics preserved. */
    deleteUser(uid: string): Promise<void>;
  };
  /**
   * Built-in accounts (the `auth.*` router's tools). The service sets it ONLY
   * when it runs with `AUTH_MODE=local`; on the hosted game the key is absent,
   * and every `auth.*` procedure except `methods` answers PRECONDITION_FAILED.
   */
  localAuth?: LocalAuthContext;
  /**
   * Which transport carried this call (#492). The service sets it in
   * createContext; server-side callers (createCallerFactory, worker jobs)
   * leave it unset, which the WS guard treats as "not WS".
   */
  transport?: "http" | "ws";
  /** Collapsed user-agent family (apps/game appcheck.ts) — log attribution only. */
  clientFamily?: string;
}

/**
 * What a 500 tells the client. v2.0.8 hardening: an unhandled throw used to
 * ship its raw message over the wire — with the DB down that was drizzle's
 * `Failed query: select … from "bans" … params: account,<uid>` (schema, table
 * and column names, and parameter VALUES) to any authed caller. Internal
 * detail now stays server-side; the client gets this plus a correlation ref.
 */
export const INTERNAL_ERROR_MESSAGE = "Internal server error";

/**
 * Stable per-error correlation ref, so the terse client message and the fat
 * server log line name the same incident. Stamped once and memoized ON the
 * error, so the formatter and the service's `onError` hook agree no matter
 * which tRPC runs first. Deliberately not `node:crypto` — contracts ships
 * into the mobile/admin bundles.
 */
export function internalErrorRef(error: unknown): string {
  const e = error as { bbsErrorRef?: string };
  if (typeof e?.bbsErrorRef === "string") return e.bbsErrorRef;
  const ref = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  if (e && typeof e === "object") e.bbsErrorRef = ref;
  return ref;
}

/**
 * The scrub is deny-by-default, so the handful of 500s whose message IS the
 * player's instruction (account deletion's "your data was removed, please
 * retry") have to opt in HERE rather than by convention. Anything not built
 * through this factory gets the generic line.
 */
export function clientSafeInternalError(opts: { message: string; cause?: unknown }): TRPCError {
  const err = new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: opts.message, ...(opts.cause ? { cause: opts.cause } : {}) });
  (err as { bbsClientSafe?: boolean }).bbsClientSafe = true;
  return err;
}

/**
 * Some game errors must survive the wire with a MACHINE-READABLE code the
 * client can branch on (docking denials, dockside arrests — factions §4).
 * Routers attach the repo error as the TRPCError `cause`; the formatter
 * copies its `gameCode`/`details` into `error.data` for typed clients.
 *
 * INTERNAL_SERVER_ERROR is the one code whose message is NOT game-facing:
 * it's scrubbed (message + stack) down to INTERNAL_ERROR_MESSAGE + a ref.
 * Every intentional TRPCError (BAD_REQUEST / PRECONDITION_FAILED / CONFLICT
 * / FORBIDDEN …) keeps its message verbatim — those messages ARE the UX.
 */
const t = initTRPC.context<RequestContext>().create({
  errorFormatter({ shape, error }) {
    const cause = error.cause as { gameCode?: string; details?: unknown } | undefined;
    const machineReadable =
      cause && typeof cause.gameCode === "string"
        ? { gameCode: cause.gameCode, details: cause.details ?? null }
        : undefined;
    if (error.code === "INTERNAL_SERVER_ERROR" && !(error as { bbsClientSafe?: boolean }).bbsClientSafe) {
      const ref = internalErrorRef(error);
      // `stack` rides shape.data outside production — drop it with the message.
      const { stack: _stack, ...data } = shape.data;
      return {
        ...shape,
        message: `${INTERNAL_ERROR_MESSAGE} (ref ${ref})`,
        data: { ...data, ...machineReadable, errorRef: ref },
      };
    }
    if (machineReadable) return { ...shape, data: { ...shape.data, ...machineReadable } };
    return shape;
  },
});

/**
 * The rejection message for a query/mutation frame sent over the WebSocket
 * (#492). Exported so the service's onError can recognise its own rejection
 * and emit the `ws.op_rejected` line without string drift.
 */
export const WS_SUBSCRIPTIONS_ONLY_MESSAGE = "This transport carries subscriptions only; send queries and mutations over HTTP";

/**
 * WebSocket = subscriptions only (#492). The tRPC WS adapter will execute
 * query and mutation frames too, and the edge rate limiter only ever sees the
 * upgrade — so one socket could drive the whole API unmetered. Every official
 * client (apps/mobile services/trpc.ts, unchanged since before v2.6.0) routes
 * ONLY `op.type === "subscription"` to wsLink; queries/mutations ride
 * httpBatchLink. Applied at the BASE procedure so public procedures are
 * covered too, not just authed ones. A clean per-call TRPCError: the WS
 * adapter answers that one request id with an error frame and the socket
 * (and any live subscription on it) stays up.
 */
const wsSubscriptionsOnly = t.middleware(({ ctx, type, next }) => {
  if (ctx.transport === "ws" && type !== "subscription") {
    throw new TRPCError({ code: "METHOD_NOT_SUPPORTED", message: WS_SUBSCRIPTIONS_ONLY_MESSAGE });
  }
  return next();
});

export const router = t.router;
export const publicProcedure = t.procedure.use(wsSubscriptionsOnly);
/** Server-side direct invocation — integration tests drive routers through this. */
export const createCallerFactory = t.createCallerFactory;

/** Requires a verified Firebase user (S0.5); narrows `uid` to string. */
export const authedProcedure = publicProcedure.use(({ ctx, next }) => {
  if (!ctx.auth.uid) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  return next({ ctx: { ...ctx, auth: { ...ctx.auth, uid: ctx.auth.uid } } });
});

// The browser-safe half — schemas, constants, inferred types. Server code
// keeps importing everything from the barrel; browsers import the subpath.
export * from "./schemas.js";
export * from "./publicStats.js";
