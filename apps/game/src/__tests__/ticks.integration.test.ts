/**
 * S1.5 tick jobs — @bbs/jobs over real Postgres, driven exactly as the
 * worker's pg-boss handlers drive them (runGalaxyTick), plus per-job cases.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  deployables,
  galaxies,
  limpets,
  outboxEvents,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedBountyConfig,
  seedCaptureConfig,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedPlanetConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_ORDNANCE_CATALOG, DEFAULT_SHIP_CATALOG, initialPortStock } from "@bbs/domain";
import {
  getCaptureConfig,
  getMarketCatalog,
  getNpcTables,
  getOrdnanceCatalog,
  getPlanetConfig,
  getShipCatalog,
  runGalaxyTick,
  runIdleEnrollmentReap,
  runMarketTick,
  runOrdnanceDecay,
  runBountySweep,
  runShieldRegenTick,
} from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function tickWorld() {
  const id = `tick-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  const standard = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Tick Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(standard, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id, portId: port!.id };
}

async function enroll(galaxyId: string) {
  const uid = `tick-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Tick ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 200_000 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id, handle: player.handle };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "tick-tests");
  await seedShipCatalog(db, "tick-tests");
  await seedOrdnanceCatalog(db, "tick-tests");
  await seedNpcTables(db, "tick-tests");
  await seedCaptureConfig(db, "tick-tests");
  await seedBountyConfig(db, "tick-tests");
  await seedPlanetConfig(db, "tick-tests");
});

describe("runMarketTick", () => {
  it("drifts depleted stock toward baseline and decays only IDLE pressure", async () => {
    const w = await tickWorld();
    const past = new Date(Date.now() - 12 * 3600_000);
    await db
      .update(portStock)
      .set({ stock: 1_000, pressure: 5_000, lastTradeAt: past }) // idle since a prior cycle
      .where(and(eq(portStock.portId, w.portId), eq(portStock.commodity, "fuel")));
    await db
      .update(portStock)
      .set({ stock: 2_000, pressure: 5_000, lastTradeAt: new Date() }) // traded THIS cycle
      .where(and(eq(portStock.portId, w.portId), eq(portStock.commodity, "organics")));

    await runMarketTick(db, w.id, DEFAULT_MARKET_CATALOG);

    const rows = await db.select().from(portStock).where(eq(portStock.portId, w.portId));
    const fuel = rows.find((r) => r.commodity === "fuel")!;
    const organics = rows.find((r) => r.commodity === "organics")!;
    expect(fuel.stock).toBeGreaterThan(1_000); // drifted home
    expect(fuel.pressure).toBe(4_000); // idle → −1000
    expect(organics.pressure).toBe(5_000); // active → untouched
  });
});

describe("runOrdnanceDecay + runBountySweep + runShieldRegenTick", () => {
  it("daily decay compounds; expired cloaks die; bounty refunds land; sub-50% shields regen to exactly 50% (hull untouched)", async () => {
    const w = await tickWorld();
    const a = await enroll(w.id);

    // Ordnance: 100 mines (2%/day → 98), an expired cloak field.
    await db.insert(deployables).values([
      { galaxyId: w.id, sectorNumber: 1, ownerPlayerId: a.playerId, kind: "mines", quantity: 100 },
      { galaxyId: w.id, sectorNumber: 1, ownerPlayerId: a.playerId, kind: "cloak_fields", quantity: 1, expiresAt: new Date(Date.now() - 1000) },
    ]);
    await runOrdnanceDecay(db, w.id, DEFAULT_ORDNANCE_CATALOG, { daily: true });
    const remaining = await db.select().from(deployables).where(eq(deployables.galaxyId, w.id));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ kind: "mines", quantity: 98 });

    // Bounty: expired player bounty refunds the poster.
    const target = await enroll(w.id);
    await db.insert(bounties).values({
      galaxyId: w.id,
      targetPlayerId: target.playerId,
      source: "player",
      postedByPlayerId: a.playerId,
      amount: 5_000,
      expiresAt: new Date(Date.now() - 1000),
    });
    const creditsBefore = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits;
    await runBountySweep(db, w.id);
    const [expired] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, target.playerId));
    expect(expired!.status).toBe("expired");
    expect((await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits).toBe(creditsBefore + 5_000);

    // Shield regen (hull spec §4): ALL sub-50% ships regen to exactly floor(max × 0.5);
    // ships at/above 50% are untouched; hull NEVER auto-heals.
    const [shipRow] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.update(ships).set({ shields: 0, hull: 9 }).where(eq(ships.id, shipRow!.id));
    const [freshShip] = await db.select().from(ships).where(and(eq(ships.playerId, target.playerId), eq(ships.active, true)));
    await db.update(ships).set({ shields: 12 }).where(eq(ships.id, freshShip!.id)); // above 50% of 15

    await runShieldRegenTick(db, w.id, DEFAULT_SHIP_CATALOG);
    const [revived] = await db.select().from(ships).where(eq(ships.id, shipRow!.id));
    expect(revived).toMatchObject({ shields: 7, hull: 9 }); // starter 15 → floor(7.5); hull unchanged
    const [untouched] = await db.select().from(ships).where(eq(ships.id, freshShip!.id));
    expect(untouched!.shields).toBe(12); // at/above the floor: no clamp down, no top-up
  });

  // ── Provenance (P1): the tick used to delete expired stacks, decayed-out
  // stacks and timed-out limpets in complete silence. ─────────────────────
  it("tells each owner what the tick took — batched, one row per owner", async () => {
    const w = await tickWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const past = new Date(Date.now() - 1000);

    await db.insert(deployables).values([
      // Two expired stacks for A in two sectors — ONE event, not two.
      { galaxyId: w.id, sectorNumber: 1, ownerPlayerId: a.playerId, kind: "cloak_fields", quantity: 1, expiresAt: past },
      { galaxyId: w.id, sectorNumber: 0, ownerPlayerId: a.playerId, kind: "cloak_fields", quantity: 2, expiresAt: past },
      // A stack that DECAYS to nothing on the daily leg (1 mine, 2%/day → 0).
      { galaxyId: w.id, sectorNumber: 1, ownerPlayerId: a.playerId, kind: "mines", quantity: 1 },
      // B's field survives untouched — no news is no event.
      { galaxyId: w.id, sectorNumber: 1, ownerPlayerId: b.playerId, kind: "mines", quantity: 100 },
    ]);
    // An attached limpet of B's, timed out (the attached shape check wants
    // the carrier's ship too).
    const [carrier] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.insert(limpets).values({
      galaxyId: w.id,
      ownerPlayerId: b.playerId,
      state: "attached",
      plantedSector: 1,
      targetPlayerId: a.playerId,
      targetShipId: carrier!.id,
      lastKnownSector: 1,
      attachedAt: past,
      expiresAt: past,
    });

    await runOrdnanceDecay(db, w.id, DEFAULT_ORDNANCE_CATALOG, { daily: true });

    const mine = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, a.playerId), eq(outboxEvents.eventType, "OrdnanceExpired")));
    expect(mine).toHaveLength(1); // BATCHED: 3 vanished stacks, one notice
    expect(mine[0]!.payload).toMatchObject({
      units: 4, // 1 + 2 expired cloak fields + 1 decayed mine
      expiredUnits: 3,
      decayedUnits: 1,
      kind: "cloak_fields", // the heaviest loss
    });
    expect((mine[0]!.payload as { sectors: number[] }).sectors).toEqual([0, 1]);
    expect(mine[0]!.payload).not.toHaveProperty("corpId");

    // B lost nothing to decay, so B hears nothing about ordnance…
    expect(
      await db
        .select()
        .from(outboxEvents)
        .where(and(eq(outboxEvents.playerId, b.playerId), eq(outboxEvents.eventType, "OrdnanceExpired")))
    ).toHaveLength(0);
    // …but does learn their tracker ran out, and on whom.
    const tracker = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, b.playerId), eq(outboxEvents.eventType, "LimpetExpired")));
    expect(tracker).toHaveLength(1);
    expect(tracker[0]!.payload).toMatchObject({ count: 1, targetHandle: a.handle, lastKnownSector: 1 });
    expect((tracker[0]!.payload as { targets: Array<{ targetPlayerId: string }> }).targets).toEqual([
      { targetPlayerId: a.playerId, targetHandle: a.handle, lastKnownSector: 1 },
    ]);

    // A quiet tick writes nothing at all (the rows are already gone).
    await runOrdnanceDecay(db, w.id, DEFAULT_ORDNANCE_CATALOG, { daily: false });
    const after = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "OrdnanceExpired")));
    expect(after).toHaveLength(1);
  });

  it("shield regen honors maxStatsFor: shield tiers + shield_booster raise the 50% floor", async () => {
    const w = await tickWorld();
    const a = await enroll(w.id);
    const [shipRow] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    // shieldTier 1 on a starter (base 15, cap 0.5): ladder tier-1 gain = 2 → max 17;
    // shield_booster adds floor(15 × 0.15) = 2 → max 19 → regen floor = 9.
    await db
      .update(ships)
      .set({ shields: 0, upgrades: { shieldTier: 1, modules: { shield_booster: true } } })
      .where(eq(ships.id, shipRow!.id));
    await runShieldRegenTick(db, w.id, DEFAULT_SHIP_CATALOG);
    const [revived] = await db.select().from(ships).where(eq(ships.id, shipRow!.id));
    const { maxStatsFor, normalizeTech } = await import("@bbs/domain");
    const starter = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "starter_scout")!;
    const expected = Math.floor(maxStatsFor(starter, normalizeTech(revived!.upgrades)).shields * 0.5);
    expect(revived!.shields).toBe(expected);
    expect(expected).toBeGreaterThan(7); // booster + tier raised the floor
  });
});

describe("runGalaxyTick (the pg-boss handler path)", () => {
  it("runs every job for every active galaxy using the shared config loaders", async () => {
    const w = await tickWorld();
    await db
      .update(portStock)
      .set({ stock: 500 })
      .where(and(eq(portStock.portId, w.portId), eq(portStock.commodity, "fuel")));

    const result = await runGalaxyTick(
      db,
      {
        market: (g) => getMarketCatalog(db, g),
        capture: (g) => getCaptureConfig(db, g),
        planet: (g) => getPlanetConfig(db, g),
        ordnance: (g) => getOrdnanceCatalog(db, g),
        ship: (g) => getShipCatalog(db, g),
        npc: (g) => getNpcTables(db, g),
      },
      { galaxyIds: [w.id] }
    );
    expect(result.galaxies).toBeGreaterThanOrEqual(1);

    const [fuel] = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w.portId), eq(portStock.commodity, "fuel")));
    expect(fuel!.stock).toBeGreaterThan(500); // the market tick ran through the full path
  });

  // 20s: THREE full runGalaxyTick invocations, each with the global presence
  // + season-warning sweeps (slow on a long-lived dev DB full of old worlds).
  it("is idempotent per cycle boundary: the second invocation is a no-op", { timeout: 20_000 }, async () => {
    // Production fires every boundary TWICE by design — pg-boss cron, then the
    // Cloud Scheduler dead-man ping five minutes later (with retries). Before
    // the boundary claim that meant 2× market restock, 2× port upkeep, 2×
    // trading-post income and half the configured delinquency grace.
    const w = await tickWorld();
    await db
      .update(portStock)
      .set({ stock: 500 })
      .where(and(eq(portStock.portId, w.portId), eq(portStock.commodity, "fuel")));

    const loaders = {
      market: (g: string) => getMarketCatalog(db, g),
      capture: (g: string) => getCaptureConfig(db, g),
      planet: (g: string) => getPlanetConfig(db, g),
      ordnance: (g: string) => getOrdnanceCatalog(db, g),
      ship: (g: string) => getShipCatalog(db, g),
      npc: (g: string) => getNpcTables(db, g),
    };
    // Pin the clock 1h into the PREVIOUS 4h cycle: with a bare `new Date()`,
    // a run in the 5 minutes before a boundary put the dead-man ping into
    // the NEXT cycle — a legitimate re-tick, and a 6×-daily flake window.
    // (Past, not future: the presence/warning sweeps run on real data.)
    const CYCLE_MS = 4 * 3_600_000;
    const now = new Date(Math.floor(Date.now() / CYCLE_MS) * CYCLE_MS - CYCLE_MS + 3_600_000);

    const first = await runGalaxyTick(db, loaders, { galaxyIds: [w.id], now });
    expect(first).toMatchObject({ galaxies: 1, skipped: 0 });
    const afterFirst = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w.portId), eq(portStock.commodity, "fuel")));
    expect(afterFirst[0]!.stock).toBeGreaterThan(500);

    // The dead-man ping, arriving inside the same boundary.
    const second = await runGalaxyTick(db, loaders, { galaxyIds: [w.id], now: new Date(now.getTime() + 5 * 60_000) });
    expect(second).toMatchObject({ galaxies: 0, skipped: 1 });
    const afterSecond = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w.portId), eq(portStock.commodity, "fuel")));
    expect(afterSecond[0]!.stock).toBe(afterFirst[0]!.stock); // effects applied EXACTLY once

    // The NEXT boundary is a fresh claim — the world keeps ticking.
    const next = await runGalaxyTick(db, loaders, { galaxyIds: [w.id], now: new Date(now.getTime() + 4 * 3_600_000) });
    expect(next).toMatchObject({ galaxies: 1, skipped: 0 });
    const afterNext = await db
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, w.portId), eq(portStock.commodity, "fuel")));
    expect(afterNext[0]!.stock).toBeGreaterThan(afterFirst[0]!.stock);
  });
});

describe("runIdleEnrollmentReap (bot/bounce hygiene)", () => {
  const backdate = (playerId: string, days: number) =>
    db.update(players).set({ joinedAt: new Date(Date.now() - days * 86_400_000) }).where(eq(players.id, playerId));

  it("deletes only NEVER-TOUCHED enrollments past the cutoff — and the seat owner can rejoin", async () => {
    const w = await tickWorld();
    const pristine = await enroll(w.id); // xp 0, stats {}, bank 0, no corp
    const fresh = await enroll(w.id); // pristine but inside the window
    const veteran = await enroll(w.id); // has XP — never reaped
    const banked = await enroll(w.id); // deposited — engagement, never reaped
    await backdate(pristine.playerId, 4);
    await backdate(veteran.playerId, 4);
    await backdate(banked.playerId, 4);
    await db.update(players).set({ xp: 10 }).where(eq(players.id, veteran.playerId));
    await db.update(players).set({ bankCredits: 1 }).where(eq(players.id, banked.playerId));

    const reaped = await runIdleEnrollmentReap(db, w.id, 3);
    expect(reaped).toBe(1);

    const remaining = await db.select({ id: players.id }).from(players).where(eq(players.galaxyId, w.id));
    const ids = remaining.map((r: (typeof remaining)[number]) => r.id).sort();
    expect(ids).toEqual([fresh.playerId, veteran.playerId, banked.playerId].sort());
    // The starter footprint cascades with the row.
    expect(await db.select().from(ships).where(eq(ships.playerId, pristine.playerId))).toEqual([]);

    // THE point of deleting instead of leaving: the reaped captain is not
    // ALREADY_PARTICIPATED-locked — they can simply join the season again.
    const rejoin = await pristine.caller.player.joinSeason({ seasonId: w.id });
    expect(rejoin.player.galaxyId).toBe(w.id);
  });

  it("a corp member is an engaged captain — never reaped; 0 days = off", async () => {
    const w = await tickWorld();
    const member = await enroll(w.id);
    await backdate(member.playerId, 10);
    await db.update(players).set({ corpId: randomUUID() }).where(eq(players.id, member.playerId));
    expect(await runIdleEnrollmentReap(db, w.id, 3)).toBe(0);

    const off = await enroll(w.id);
    await backdate(off.playerId, 400);
    expect(await runIdleEnrollmentReap(db, w.id, 0)).toBe(0);
    expect((await db.select().from(players).where(eq(players.id, off.playerId))).length).toBe(1);
  });
});
