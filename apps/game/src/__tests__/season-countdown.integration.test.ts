/**
 * Season-ending countdown warnings (#44) + the season-recap acknowledgement
 * (#45), over real Postgres.
 *
 * The countdown's exactly-once lives in the `season_warnings` unique index,
 * NOT in the tick's boundary claim — so these cases hammer the pass from the
 * same boundary repeatedly and assert the feed stays clean.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  outboxEvents,
  players,
  ports,
  portStock,
  seasonSummaries,
  seasonWarnings,
  seasons,
  sectors,
  seedCaptureConfig,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedPlanetConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, initialPortStock, type SeasonConfig } from "@bbs/domain";
import { runSeasonWarnings } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** A minimal active galaxy + season with a planned end. */
async function seasonWorld(opts: { startAt: Date; endAt: Date }) {
  const id = `season-warn-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({
    id,
    galaxyId: id,
    name: `Season ${id}`,
    status: "active",
    createdBy: "test",
    startAt: opts.startAt,
    endAt: opts.endAt,
  });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  const standard = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Countdown Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(standard, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id };
}

async function warningsFor(galaxyId: string) {
  return db
    .select({ eventType: outboxEvents.eventType, payload: outboxEvents.payload })
    .from(outboxEvents)
    .where(and(eq(outboxEvents.galaxyId, galaxyId), eq(outboxEvents.eventType, "SeasonEndingSoon")))
    .orderBy(outboxEvents.id);
}

/** Run the pass twice at the same instant — a re-run must change nothing. */
async function sweepTwice(now: Date, config?: SeasonConfig) {
  const opts = config ? { now, config: async () => config } : { now };
  await runSeasonWarnings(db, opts);
  await runSeasonWarnings(db, opts);
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "season-countdown-tests");
  await seedShipCatalog(db, "season-countdown-tests");
  await seedOrdnanceCatalog(db, "season-countdown-tests");
  await seedNpcTables(db, "season-countdown-tests");
  await seedCaptureConfig(db, "season-countdown-tests");
  await seedPlanetConfig(db, "season-countdown-tests");
});

describe("runSeasonWarnings (#44)", () => {
  it("posts each threshold exactly once, public, and is idempotent across re-runs", async () => {
    const endAt = new Date(Date.now() + 40 * DAY);
    const w = await seasonWorld({ startAt: new Date(endAt.getTime() - 60 * DAY), endAt });

    // Well clear of every threshold: silence.
    await sweepTwice(new Date(endAt.getTime() - 10 * DAY));
    expect(await warningsFor(w.id)).toHaveLength(0);

    // Walk the countdown an hour at a time, sweeping twice at each step.
    for (const remaining of [8 * DAY, 7 * DAY, 6 * DAY, 3 * DAY, 2 * DAY, 25 * HOUR, 24 * HOUR, 2 * HOUR, HOUR, 5 * 60_000]) {
      await sweepTwice(new Date(endAt.getTime() - remaining));
    }

    const posted = await warningsFor(w.id);
    expect(posted.map((r) => (r.payload as Record<string, unknown>).threshold)).toEqual(["7d", "3d", "24h", "1h"]);
    const first = posted[0]!.payload as Record<string, unknown>;
    expect(first.seasonId).toBe(w.id);
    expect(first.label).toBe("7 days");
    // PUBLIC lane (visibility rule: playerId null = public).
    const rows = await db
      .select({ playerId: outboxEvents.playerId })
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "SeasonEndingSoon")));
    expect(rows.every((r) => r.playerId === null)).toBe(true);

    // A third pass over the whole walk still adds nothing.
    for (const remaining of [7 * DAY, 3 * DAY, 24 * HOUR, HOUR]) await sweepTwice(new Date(endAt.getTime() - remaining));
    expect(await warningsFor(w.id)).toHaveLength(4);
  });

  it("a season shorter than a threshold never posts that threshold", async () => {
    const endAt = new Date(Date.now() + 40 * DAY);
    const w = await seasonWorld({ startAt: new Date(endAt.getTime() - 2 * DAY), endAt }); // 2-day season

    await sweepTwice(new Date(endAt.getTime() - 2 * DAY)); // the moment it opens
    expect(await warningsFor(w.id)).toHaveLength(0);
    // 7d/3d are recorded as fired-but-silent so they can never surface.
    const ledger = await db.select().from(seasonWarnings).where(eq(seasonWarnings.seasonId, w.id));
    expect(ledger.map((r) => r.thresholdKey).sort()).toEqual(["3d", "7d"]);
    expect(ledger.every((r) => r.announced === false)).toBe(true);

    await sweepTwice(new Date(endAt.getTime() - 20 * HOUR));
    await sweepTwice(new Date(endAt.getTime() - 10 * 60_000));
    expect((await warningsFor(w.id)).map((r) => (r.payload as Record<string, unknown>).threshold)).toEqual(["24h", "1h"]);
  });

  it("a late sweep announces the tightest crossed threshold, not the whole countdown", async () => {
    const endAt = new Date(Date.now() + 40 * DAY);
    const w = await seasonWorld({ startAt: new Date(endAt.getTime() - 60 * DAY), endAt });
    await sweepTwice(new Date(endAt.getTime() - 12 * HOUR)); // nothing ran for a week
    const posted = await warningsFor(w.id);
    expect(posted).toHaveLength(1);
    expect((posted[0]!.payload as Record<string, unknown>).threshold).toBe("24h");
  });

  it("never warns for a season whose end has already passed", async () => {
    const endAt = new Date(Date.now() - HOUR);
    const w = await seasonWorld({ startAt: new Date(endAt.getTime() - 30 * DAY), endAt });
    await sweepTwice(new Date());
    expect(await warningsFor(w.id)).toHaveLength(0);
  });

  it("open-ended seasons (no endAt) are untouched", async () => {
    const id = `season-open-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 2, seed: "s" });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
    await sweepTwice(new Date());
    expect(await warningsFor(id)).toHaveLength(0);
  });

  it("honours tightened per-galaxy thresholds (short test seasons)", async () => {
    const endAt = new Date(Date.now() + 40 * DAY);
    const w = await seasonWorld({ startAt: new Date(endAt.getTime() - 6 * HOUR), endAt });
    const config: SeasonConfig = {
      warningThresholds: [
        { key: "2h", hoursBefore: 2, label: "2 hours" },
        { key: "10m", hoursBefore: 1 / 6, label: "10 minutes" },
      ],
    };
    await sweepTwice(new Date(endAt.getTime() - 3 * HOUR), config);
    expect(await warningsFor(w.id)).toHaveLength(0);
    await sweepTwice(new Date(endAt.getTime() - 90 * 60_000), config);
    await sweepTwice(new Date(endAt.getTime() - 5 * 60_000), config);
    expect((await warningsFor(w.id)).map((r) => (r.payload as Record<string, unknown>).threshold)).toEqual(["2h", "10m"]);
  });
});

describe("season recap acknowledgement (#45)", () => {
  it("persists per-season: acking one season leaves the next one's recap pending", async () => {
    const endAt = new Date(Date.now() + 40 * DAY);
    const first = await seasonWorld({ startAt: new Date(), endAt });
    const uid = `recap-uid-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: `Recap ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await caller.player.joinSeason({ seasonId: first.id });

    // The ceremony record the client's recap reads.
    await db.insert(seasonSummaries).values({
      seasonId: first.id,
      galaxyId: first.id,
      name: `Season ${first.id}`,
      headline: "A season for the ages",
      categoryWinners: [],
      topBoard: [],
      playerCount: 1,
      endedAt: new Date(),
    });
    // Season end stamps leftAt; the enrollment row (and its ack) survives.
    await db.update(players).set({ leftAt: new Date() }).where(and(eq(players.userId, uid), eq(players.galaxyId, first.id)));

    expect((await caller.season.summary({ seasonId: first.id })).acknowledged).toBe(false);
    expect(await caller.season.pendingRecap()).toEqual({ seasonId: first.id, name: `Season ${first.id}` });

    expect(await caller.season.acknowledgeRecap({ seasonId: first.id })).toEqual({ acknowledged: true });
    expect((await caller.season.summary({ seasonId: first.id })).acknowledged).toBe(true);
    expect(await caller.season.pendingRecap()).toBeNull();
    // Idempotent — dismissing twice is not an error and does not un-ack.
    expect(await caller.season.acknowledgeRecap({ seasonId: first.id })).toEqual({ acknowledged: true });
    expect(await caller.season.pendingRecap()).toBeNull();

    // NEXT season: the same account gets its ceremony back.
    const second = await seasonWorld({ startAt: new Date(), endAt });
    await caller.player.joinSeason({ seasonId: second.id });
    await db.insert(seasonSummaries).values({
      seasonId: second.id,
      galaxyId: second.id,
      name: `Season ${second.id}`,
      headline: "And another",
      categoryWinners: [],
      topBoard: [],
      playerCount: 1,
      endedAt: new Date(),
    });
    await db.update(players).set({ leftAt: new Date() }).where(and(eq(players.userId, uid), eq(players.galaxyId, second.id)));
    expect((await caller.season.summary({ seasonId: second.id })).acknowledged).toBe(false);
    expect(await caller.season.pendingRecap()).toEqual({ seasonId: second.id, name: `Season ${second.id}` });
  });

  it("an account that never played a season has nothing to acknowledge", async () => {
    const w = await seasonWorld({ startAt: new Date(), endAt: new Date(Date.now() + 40 * DAY) });
    const uid = `recap-uid-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: `Recap ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    expect(await caller.season.acknowledgeRecap({ seasonId: w.id })).toEqual({ acknowledged: false });
    expect(await caller.season.pendingRecap()).toBeNull();
  });
});
