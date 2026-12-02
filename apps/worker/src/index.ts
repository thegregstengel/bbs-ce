/**
 * Cloud Run service: worker — jobs & cron (S1.5).
 *
 * pg-boss owns the schedule (galaxy tick at every 4h UTC boundary + a daily
 * ordnance-decay variant); Cloud Scheduler pings /internal/tick as the
 * dead-man backup — ticks are idempotent per boundary, so double-runs are
 * harmless.
 *
 * Boots WITHOUT a database (health-only mode) so deploys stay green until
 * the DATABASE_URL secret lands via infra.
 */
import Fastify from "fastify";
import PgBoss from "pg-boss";
import { SERVICE_NAMES } from "@bbs/shared";
import { createDb, type Db } from "@bbs/db";
import {
  getCaptureConfig,
  getMarketCatalog,
  getNpcTables,
  getCorpAlignmentConfig,
  getFactionConfig,
  getOrdnanceCatalog,
  getPlanetConfig,
  getProgressionConfig,
  getSeasonConfig,
  getSeasonScoringConfig,
  getShipCatalog,
  runSeasonWarnings,
  generateDailyEvents,
  pgNotifySink,
  runEventLifecycle,
  runGalaxyTick,
  startConfigListener,
  startOutboxDispatcher,
  endDueSeasons,
  getMercenariesConfig,
  resumeStuckGenerations,
  fcmSink,
  DRAINING_SERVER_OPTIONS,
  createHttpDrain,
  installGracefulShutdown,
  shutdownGraceMs,
  publishPublicStats,
  publicStatsFingerprint,
  getMetaSocialConfig,
  backfillSeasonLongestStreaks,
  pruneLocalAuth,
  isSelfHosted,
  selectPublicStatsSink,
} from "@bbs/jobs";
import { createFcmTransport, createPublicStatsSink } from "./hosted/sinks.js";

const app = Fastify({ logger: true, ...DRAINING_SERVER_OPTIONS });
const drainHttp = createHttpDrain(app.server);
const databaseUrl = process.env.DATABASE_URL;
let db: Db | null = null;
let boss: PgBoss | null = null;

// Public site metrics (bigbangsmugglers.com season readout). The sink is
// null without a project id, and every publish failure is swallowed: the
// feed is a nice-to-have, the tick is not.
//
// A self-hosted BBS sets PUBLIC_STATS_DIR instead: the same two documents go
// into that folder (atomically) and the Google sink below is never built.
// Unset — the hosted worker — this is the one call it always was.
const statsSink = selectPublicStatsSink({
  dir: process.env.PUBLIC_STATS_DIR,
  gcs: () =>
    createPublicStatsSink({
      projectId: process.env.FIREBASE_PROJECT_ID,
      bucket: process.env.PUBLIC_STATS_BUCKET,
      log: (msg) => app.log.warn(msg),
    }),
});
let lastStatsFingerprint: string | null = null;
async function publishStats(reason: string): Promise<void> {
  if (!db || !statsSink) return;
  try {
    const result = await publishPublicStats(db, statsSink);
    lastStatsFingerprint = result.fingerprint;
    app.log.info({ ...result, fingerprint: undefined, reason, bucket: statsSink.bucket, metric: "publicstats.publish" }, "public stats published");
  } catch (err) {
    app.log.error({ err, reason }, "public stats publish failed (swallowed — the tick is unaffected)");
  }
}

// Every trigger (pg-boss cron, the dead-man ping) runs the tick through here
// so a failure is logged ONCE, by name. Without this a failed tick is silent
// on the pg-boss path: pg-boss files the error in its own table and retries,
// the retry finds the boundary already claimed, and logs "galaxy tick done"
// with nothing run. The claim is kept on purpose (the cycle body is not safe
// to apply twice), so that boundary stays un-ticked — this line is how
// anyone finds out. Alerts count only runs that did work (infra/index.ts).
async function tick(daily: boolean): Promise<{ galaxies: number }> {
  try {
    return await runTick(daily);
  } catch (err) {
    app.log.error({ err, daily }, "galaxy tick failed");
    throw err;
  }
}

async function runTick(daily: boolean): Promise<{ galaxies: number }> {
  if (!db) throw new Error("worker has no database");
  return runGalaxyTick(
    db,
    {
      market: (g) => getMarketCatalog(db!, g),
      capture: (g) => getCaptureConfig(db!, g),
      planet: (g) => getPlanetConfig(db!, g),
      ordnance: (g) => getOrdnanceCatalog(db!, g),
      ship: (g) => getShipCatalog(db!, g),
      npc: (g) => getNpcTables(db!, g),
      season: (g) => getSeasonConfig(db!, g),
      factions: (g) => getFactionConfig(db!, g),
      metaSocial: (g) => getMetaSocialConfig(db!, g),
      corpAlignment: (g) => getCorpAlignmentConfig(db!, g),
      mercenaries: (g) => getMercenariesConfig(db!, g),
      progression: (g) => getProgressionConfig(db!, g),
      seasonScoring: (g) => getSeasonScoringConfig(db!, g),
      events: async (g, when) => {
        await generateDailyEvents(db!, g, when);
        await runEventLifecycle(db!, g, when);
      },
    },
    { daily }
  ).then(async (result) => {
    // Season ops: planned endings get the full ceremony, unattended.
    const { ended } = await endDueSeasons(db!, new Date(), (seasonId, err) =>
      app.log.error({ seasonId, err }, "auto season end failed")
    );
    if (ended.length > 0) app.log.info({ ended }, "seasons auto-ended at planned endAt");
    // Site metrics ride the same boundary — AFTER the end sweep so a season
    // that just closed never publishes as joinable.
    await publishStats(daily ? "daily tick" : "tick");
    // Built-in accounts (a self-hosted BBS, AUTH_MODE=local) only: once a day,
    // delete sessions and reset codes that died over a month ago. With
    // AUTH_MODE unset — the hosted game — this is one string comparison and
    // nothing else. Like the stats publish, a failure here never fails the tick.
    if (daily && process.env.AUTH_MODE === "local") {
      try {
        app.log.info(await pruneLocalAuth(db!, new Date()), "built-in account housekeeping done");
      } catch (err) {
        app.log.error({ err }, "built-in account housekeeping failed (swallowed — the tick is unaffected)");
      }
    }
    return result;
  });
}

app.get("/health", async () => ({ ok: true, service: SERVICE_NAMES.worker, jobs: !!boss }));

// Deferred/stuck galaxy builds: a 60s in-process sweep (NOT the dead-man
// ping — that's every 4 HOURS, which is why fiftyk sat stuck). min-instances
// 1 + cpu-throttling=false means this runs reliably at full speed. The
// atomic generation_claimed_at lease keeps overlapping sweeps and the
// second worker instance off the same galaxy.
//
// SELF_HOSTED=1 only: a deferred create is built on the next sweep instead of
// after the three-minute wait (packages/jobs generation.ts says why that is
// safe). Read once, here — a bad value stops the worker's boot. The hosted
// worker passes `false`, which is the sweep exactly as it was.
const deferredSkipsWait = isSelfHosted();
let sweepInFlight = false;
setInterval(() => {
  if (sweepInFlight || !db) return;
  sweepInFlight = true;
  void resumeStuckGenerations(db, {
    marketFor: (g) => getMarketCatalog(db!, g),
    deferredSkipsWait,
    onResumed: (g, ran) => app.log.info({ galaxyId: g, ran }, "worker generation completed"),
    onError: (g, err) => app.log.error({ galaxyId: g, err }, "worker generation failed"),
  })
    .catch((err) => app.log.error({ err }, "generation sweep failed"))
    .finally(() => {
      sweepInFlight = false;
    });
}, 60_000);

// Season-ending countdown warnings (#44). The world tick is every 4 HOURS,
// which cannot deliver a "final hour" warning at all — the last tick before
// a season ends is up to 4h early. The pass is idempotent through the
// season_warnings unique index rather than the tick's boundary claim, so it
// is safe to run on its own, much finer cadence. One indexed query per
// sweep over active seasons with a planned endAt.
let warningsInFlight = false;
setInterval(() => {
  if (warningsInFlight || !db) return;
  warningsInFlight = true;
  void runSeasonWarnings(db, { config: (g) => getSeasonConfig(db!, g) })
    .then(({ announced }) => {
      if (announced.length > 0) app.log.info({ announced }, "season countdown warnings posted");
    })
    .catch((err) => app.log.error({ err }, "season warning sweep failed"))
    .finally(() => {
      warningsInFlight = false;
    });
}, 5 * 60_000);

// Public stats roster sweep: republish when a season is created, activated
// or ended, so the site reflects lifecycle changes within minutes instead
// of at the next 4h boundary. Fingerprint only — numbers refresh on the tick.
let statsInFlight = false;
setInterval(() => {
  if (statsInFlight || !db || !statsSink) return;
  statsInFlight = true;
  void publicStatsFingerprint(db)
    .then(async (fingerprint) => {
      if (fingerprint !== lastStatsFingerprint) await publishStats("season roster changed");
    })
    .catch((err) => app.log.error({ err }, "public stats roster sweep failed"))
    .finally(() => {
      statsInFlight = false;
    });
}, 5 * 60_000);

// Dead-man backup trigger (Cloud Scheduler, internal ingress).
app.post("/internal/tick", async (req) => {
  const daily = (req.query as { daily?: string }).daily === "true";
  const result = await tick(daily);
  req.log.info({ ...result, daily }, "tick completed via scheduler ping");
  return { ok: true, ...result };
});

// Drain on SIGTERM (every deploy): stop the HTTP side, and let pg-boss finish
// the job it is running instead of abandoning a tick halfway. pg-boss waits
// for in-flight jobs up to its timeout, then marks whatever is still running
// as failed so the next worker retries it at once rather than after the job's
// expiry — so its timeout sits just inside ours.
//
// The ceiling is SHUTDOWN_GRACE_MS (8 s unless set). Cloud Run kills at 10 s
// whatever we do, so a tick caught mid-flight there is still cut short; the
// retry or the dead-man re-runs it (ticks are idempotent per boundary). The
// box gives the worker a longer stop_grace_period and raises the ceiling to
// match (deploy/box/stack/compose.yaml).
const graceMs = shutdownGraceMs();
installGracefulShutdown({
  log: app.log,
  graceMs,
  drain: async () => {
    await Promise.all([
      drainHttp(() => app.close()),
      boss?.stop({ graceful: true, wait: true, timeout: Math.max(1_000, graceMs - 2_000) }),
    ]);
  },
});

// Listen FIRST — Cloud Run's startup probe must never wait on the database.
//
// LISTEN_HOST: the address to bind. Unset = every interface, as always. The
// self-hosted image sets 127.0.0.1 — /internal/tick has no auth of its own,
// and being unreachable from outside the container is what protects it.
const port = Number(process.env.PORT ?? 8080);
await app.listen({ port, host: process.env.LISTEN_HOST || "0.0.0.0" });

if (databaseUrl) {
  void (async () => {
    try {
      db = createDb(databaseUrl);
      // pg-boss rides node-postgres, which dials the connection string's TCP
      // host and knows nothing of our postgres-js DB_SOCKET_PATH convention —
      // pass the Cloud SQL socket dir as `host` explicitly.
      const parsed = new URL(databaseUrl);
      boss = new PgBoss({
        host: process.env.DB_SOCKET_PATH ?? parsed.hostname,
        port: Number(parsed.port || 5432),
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
        database: parsed.pathname.slice(1),
        schema: "pgboss",
      });
      boss.on("error", (err) => app.log.error({ err }, "pg-boss error"));
      await boss.start();
      await boss.createQueue("galaxy-tick");
      await boss.createQueue("galaxy-tick-daily");
      await boss.schedule("galaxy-tick", "0 */4 * * *", {}, { tz: "UTC" });
      await boss.schedule("galaxy-tick-daily", "10 0 * * *", {}, { tz: "UTC" });
      await boss.work("galaxy-tick", async () => {
        const result = await tick(false);
        app.log.info(result, "galaxy tick done");
      });
      await boss.work("galaxy-tick-daily", async () => {
        const result = await tick(true);
        app.log.info(result, "daily tick done");
      });
      app.log.info("pg-boss started; galaxy ticks scheduled");
      void publishStats("boot");
      // Iron Will back-fill (#342): replays game_log streak days into
      // players.stats.longestStreak for enrolled players. GREATEST-only, so
      // every boot after the first is a no-op; failures never block boot.
      void backfillSeasonLongestStreaks(db)
        .then((r) => app.log.info({ ...r, metric: "streaks.longest_backfill" }, "longestStreak back-fill done"))
        .catch((err) => app.log.error({ err }, "longestStreak back-fill failed (swallowed)"));
      // S1.6: outbox dispatcher — drains domain events to pg_notify('bbs_events').
      startConfigListener(databaseUrl, {
        onReload: (change) => app.log.info(change, "config reloaded"),
        onError: (err) => app.log.error({ err }, "config listener error"),
        ...(process.env.DB_SOCKET_PATH ? { socketPath: process.env.DB_SOCKET_PATH } : {}),
      });
      // Outbound push (#42/#43) rides the SAME dispatcher as a second sink,
      // ordered AFTER pg_notify so the live in-app feed is never delayed by
      // a slow third party. It reads the `push` config on every pass and
      // does nothing at all until an operator writes `enabled: true` — see
      // docs/runbooks/push-notifications-2026-08-05.md. A null transport
      // (no firebase-admin, no project id) degrades to the no-op sender,
      // which still exercises decisions and the ledger.
      const pushTransport = await createFcmTransport({
        projectId: process.env.FIREBASE_PROJECT_ID,
        log: (msg) => app.log.warn(msg),
      });
      startOutboxDispatcher(db, {
        sinks: [
          pgNotifySink(db),
          fcmSink(db, {
            ...(pushTransport ? { transport: pushTransport } : {}),
            log: (stats) => app.log.info({ ...stats, metric: "push.observe" }, "push pass"),
            onError: (err) => app.log.error({ err }, "push sink error (swallowed — the tick is unaffected)"),
          }),
        ],
        onError: (err) => app.log.error({ err }, "outbox dispatch error"),
        onDispatch: (r) => app.log.info(r, "outbox dispatched"),
      });
    } catch (err) {
      app.log.error({ err }, "job system failed to start — health-only mode");
    }
  })();
} else {
  app.log.warn("DATABASE_URL not set — health-only mode (jobs disabled)");
}
