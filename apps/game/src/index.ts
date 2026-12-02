/**
 * Cloud Run service: game — the player-facing API (Fastify + tRPC + WS).
 *
 * Stage 0: HTTP tRPC at /trpc, /health for Cloud Run health checks. The
 * WebSocket subscription transport and the Firebase auth middleware (S0.5)
 * land next; context.auth is stubbed unauthenticated until then.
 */
import Fastify, { type FastifyError } from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";

// Type-only export for typed clients (the console). Erased at compile —
// importing the type pulls no server runtime into the client bundle.
export type { AppRouter } from "./router.js";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import { sql } from "drizzle-orm";
import { INTERNAL_ERROR_MESSAGE, internalErrorRef } from "@bbs/contracts";
import { SERVICE_NAMES } from "@bbs/shared";
import { adminUsers, createDb, users } from "@bbs/db";
import { DRAINING_SERVER_OPTIONS, createHttpDrain, installGracefulShutdown, isSelfHosted, startConfigListener } from "@bbs/jobs";
import { appRouter } from "./router.js";
import { authMode, logAppCheckMode } from "./auth.js";
import { registerBbsConfig } from "./bbsConfig.js";
import { buildCreateContext } from "./context.js";
import { corsSettings } from "./cors.js";
import { startEventBus } from "./live.js";
import { registerRateLimit } from "./ratelimit.js";
import { MAX_BATCH_SIZE, buildOnError } from "./transport.js";
import { registerCspReport } from "./cspreport.js";

// tRPC batches ride one route param (`/trpc/proc1,proc2,...`); Fastify's
// default maxParamLength of 100 chars 414s any batch of ~9+ procedures
// (FST_ERR_MAX_PARAM_LENGTH — the documented tRPC/Fastify gotcha).
// DRAINING_SERVER_OPTIONS: `close()` must wait for in-flight requests, not cut
// them — see the SIGTERM handler at the bottom of this file.
const app = Fastify({ logger: true, maxParamLength: 5000, ...DRAINING_SERVER_OPTIONS });
const drainHttp = createHttpDrain(app.server);

// Non-tRPC Fastify failures (plugin throws, malformed bodies) leak
// `error.message` through Fastify's default handler for the same reason tRPC
// 500s did. Same rule: 5xx and unclassified throws get the generic line + a
// ref that matches the log; 4xx keeps its message. MUST be set before the
// plugin registrations below — child scopes inherit the handler at register
// time, so a late setErrorHandler never reaches them.
app.setErrorHandler((err: FastifyError, req, reply) => {
  const status = err.statusCode ?? 500;
  if (status < 500) return reply.code(status).send({ error: err.message, statusCode: status });
  const ref = internalErrorRef(err);
  req.log.error({ err, errorRef: ref }, "unhandled request error");
  return reply.code(status).send({ error: `${INTERNAL_ERROR_MESSAGE} (ref ${ref})`, statusCode: status });
});

// Is this a self-hosted BBS (SELF_HOSTED=1) or the hosted game (unset)? Asked
// once, here, so that a mistyped value stops the boot before anything is
// served. Everything self-hosted in this file hangs off this one constant;
// with it false the file does what it did before the flag existed.
const selfHosted = isSelfHosted();

// Browser clients — which origins may call. The hosted game's list (the
// console, the hosted game clients, localhost outside prod) or, on a
// self-hosted BBS, CORS_ORIGINS and nothing else: cors.ts has both rules and
// why exactly one applies. Auth still rules — CORS only lets browsers ASK.
await app.register(cors, corsSettings(process.env, (message) => app.log.warn(message)));

// A self-hosted BBS tells its browser apps how it is set up (auth mode,
// version, Firebase web config). The route exists ONLY there — bbsConfig.ts.
registerBbsConfig(app);

// Rate limiting (security review A20 / F-03) — AFTER cors so a rejected
// browser still gets its CORS headers, BEFORE the tRPC plugin so the limiter's
// onRequest hook is inherited by every /trpc route. /health is the only
// exemption; /ready is inside the limit because it costs a real DB round trip.
await registerRateLimit(app);
// #499: play.'s CSP violation sink (Firebase Hosting rewrites play./csp-report
// here). After the limiter so it rides its own `report` bucket.
await registerCspReport(app);
// S2 leg 4: WS transport for tRPC subscriptions (live.events). Must register
// before the tRPC plugin so useWSS finds the server.
await app.register(websocket);
const db = createDb();

// The per-request context (who is asking, over which transport) — context.ts.
const createContext = buildCreateContext({ db, log: app.log });

// LIVENESS — is the process up? Deliberately touches nothing: Cloud Run's
// health check must not restart a healthy container over a DB blip.
//
// It also answers "should a proxy keep sending me requests?": once SIGTERM has
// landed it turns 503, which is what makes the box's Caddy (which probes it
// every second) hold new requests BEFORE the listener closes — see the
// shutdown handler at the bottom of this file. logLevel warn: a once-a-second
// probe must not write two request-log lines a second.
let shuttingDown = false;
app.get("/health", { logLevel: "warn" }, async (_req, reply) => {
  if (shuttingDown) return reply.code(503).send({ ok: false, service: SERVICE_NAMES.game, draining: true });
  return { ok: true, service: SERVICE_NAMES.game };
});

/** Readiness `select 1` budget. The probe answers fast or answers 503. */
const READY_TIMEOUT_MS = 2_000;

app.get("/ready", async (_req, reply) => {
  const started = Date.now();
  try {
    await Promise.race([
      db.execute(sql`select 1`),
      new Promise((_r, rej) => setTimeout(() => rej(new Error(`db probe exceeded ${READY_TIMEOUT_MS}ms`)), READY_TIMEOUT_MS)),
    ]);
    return { ok: true, service: SERVICE_NAMES.game, db: "up", latencyMs: Date.now() - started };
  } catch (err) {
    app.log.error({ err, latencyMs: Date.now() - started }, "readiness probe failed");
    return reply.code(503).send({ ok: false, service: SERVICE_NAMES.game, db: "down" });
  }
});

await app.register(fastifyTRPCPlugin, {
  prefix: "/trpc",
  useWSS: true,
  // Cloud Run idle-closes quiet connections; server pings keep live streams up.
  keepAlive: { enabled: true, pingMs: 30_000, pongWaitMs: 10_000 },
  // Client batches queries over POST (methodOverride — GET batches 414 on
  // composite screens); without this flag the server 405s every query.
  trpcOptions: {
    router: appRouter,
    createContext,
    allowMethodOverride: true,
    // #493: one POST may carry at most this many procedures — a 300-wide batch
    // ran concurrently against the 10-connection pool and starved the instance.
    maxBatchSize: MAX_BATCH_SIZE,
    // ws.op_rejected / trpc.batch_rejected warn lines + the full-detail log
    // for scrubbed 500s (transport.ts).
    onError: buildOnError(app.log),
  },
});

// First-admin bootstrap: nothing else seeds admin_users, so a fresh stack
// locks its own console out. Set ADMIN_BOOTSTRAP_UID (the owner's Firebase
// uid) once; idempotent upserts, safe to leave set. The users row must
// exist first (admin_users FK).
//
// STILL HONOURED ON A SELF-HOSTED BBS. It is an environment variable: whoever
// can set it already controls the server (and its database). It is how a
// bring-your-own-Firebase sysop can name their own uid without the setup
// code, and what the existing test harnesses use.
if (process.env.ADMIN_BOOTSTRAP_UID) {
  const uid = process.env.ADMIN_BOOTSTRAP_UID;
  try {
    // Handle-valid name (letters/spaces only — 'bootstrap-admin' broke season
    // joins that fall back to users.displayName), plus a repair for rows the
    // old seed already wrote.
    await db.insert(users).values({ id: uid, displayName: "Bootstrap Admin" }).onConflictDoNothing();
    const { and, eq } = await import("drizzle-orm");
    await db
      .update(users)
      .set({ displayName: "Bootstrap Admin" })
      .where(and(eq(users.id, uid), eq(users.displayName, "bootstrap-admin")));
    await db
      .insert(adminUsers)
      .values({ userId: uid, role: "owner", createdBy: "env-bootstrap", notes: "seeded via ADMIN_BOOTSTRAP_UID" })
      .onConflictDoNothing();
    app.log.info({ uid }, "admin bootstrap ensured");
  } catch (err) {
    app.log.error({ err }, "admin bootstrap failed");
  }
}

// A self-hosted BBS only (selfhost/boot.ts — loaded here and nowhere else, so
// the hosted game never loads it): apply the unattended sysop account and BBS
// name if their variables are set, and, if the server still has no owner,
// print the one-time setup code. AFTER the seed above, so a server claimed by
// ADMIN_BOOTSTRAP_UID gets no code. Never throws.
const selfHostBoot = selfHosted ? await import("./selfhost/boot.js") : null;
await selfHostBoot?.prepareSelfHostedServer(db, process.env, app.log, { authMode });

// Hydrate persisted access-token cutoffs once at boot in local auth mode so
// disables, session revocations, and password changes survive container restarts.
if (authMode === "local") {
  const { hydrateAccessCutoffs } = await import("./repos/localAccounts.js");
  const hydrated = await hydrateAccessCutoffs(db);
  if (hydrated > 0) app.log.info({ count: hydrated }, "hydrated persisted access-token cutoffs");
}

// Kill-switch verification: state the App Check enforcement mode of THIS
// revision, unambiguously, once. `app check: ENFORCING` in the boot log is the
// one-line answer to "did the flip take?" — and to "is the rollback live?".
// (With AUTH_MODE=local there is no App Check; the same call logs
// `auth mode: local (built-in accounts)` instead.)
logAppCheckMode(app.log);

// Cloud Run injects PORT; default matches local dev.
const port = Number(process.env.PORT ?? 8080);
// S1.7: drop config caches instantly when game_config changes anywhere.
if (process.env.DATABASE_URL) {
  startConfigListener(process.env.DATABASE_URL, {
    onReload: (change) => app.log.info(change, "config reloaded"),
    onError: (err) => app.log.error({ err }, "config listener error"),
    ...(process.env.DB_SOCKET_PATH ? { socketPath: process.env.DB_SOCKET_PATH } : {}),
  });
  // S2 leg 4: pump outbox pg_notify events to WS subscribers.
  startEventBus(process.env.DATABASE_URL, {
    onError: (err) => app.log.error({ err }, "event bus listener error"),
    ...(process.env.DB_SOCKET_PATH ? { socketPath: process.env.DB_SOCKET_PATH } : {}),
  });
}

// Drain on SIGTERM (every deploy, on Cloud Run and on the box): stop
// accepting, let in-flight requests finish (answered `Connection: close`, so
// the proxy in front does not reuse the socket), then exit.
// @fastify/websocket's preClose hook sends every live stream a close frame and
// the clients reconnect to the new instance on their own. A peer that never
// answers its close frame would hold the listener open until `ws` gives up
// (30 s), so stragglers are cut after WS_CLOSE_WAIT_MS — the drain is then
// bounded by HTTP work alone.
//
// On the box, SHUTDOWN_LAME_DUCK_MS puts a pause in front of all that:
// /health fails first, Caddy stops routing here, and only then does the
// listener close — so nothing is in a socket buffer when it does.
const WS_CLOSE_WAIT_MS = 2_000;
installGracefulShutdown({
  log: app.log,
  onSignal: () => {
    shuttingDown = true;
  },
  drain: () =>
    drainHttp(async () => {
      const cut = setTimeout(() => {
        for (const client of app.websocketServer.clients) client.terminate();
      }, WS_CLOSE_WAIT_MS);
      try {
        await app.close();
      } finally {
        clearTimeout(cut);
      }
    }),
});

// LISTEN_HOST: the address to bind. Unset = every interface, as always. The
// self-hosted image sets 127.0.0.1, so the game is reachable only through the
// proxy in front of it — which is also what makes the address the rate limiter
// counts by trustworthy (ratelimit.ts).
await app.listen({ port, host: process.env.LISTEN_HOST || "0.0.0.0" });

// A self-hosted BBS only: the unattended first season, if asked for. After
// `listen`, because generating a galaxy takes a while and the server should
// answer meanwhile. Never throws.
void selfHostBoot?.finishSelfHostedBoot(db, process.env, app.log);
