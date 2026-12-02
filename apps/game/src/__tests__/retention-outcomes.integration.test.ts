/**
 * Retention & outcomes (#333) — the NPC encounter telemetry write paths and
 * the three read-only admin.telemetry reports, over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  galaxies,
  gameLog,
  npcEncounterDaily,
  npcs,
  outboxEvents,
  pendingCombat,
  planets,
  players,
  ports,
  seasons,
  sectorLinks,
  sectors,
  seedDiplomacyConfig,
  seedMarketConfig,
  seedNpcTables,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_DIPLOMACY_CONFIG,
  DEFAULT_NPC_TABLES,
  DEFAULT_SHIP_CATALOG,
  NPC_ENCOUNTER_OUTCOMES,
  seededRng,
  type NpcTablesConfig,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { movePlayer } from "../repos/nav.js";
import { bribePirate, surrenderCargo } from "../repos/diplomacy.js";
import { resolvePendingEncounter } from "../repos/encounterTelemetry.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Pirates spawn ALWAYS in middle space, nothing else does. */
function certainPirates(): NpcTablesConfig {
  const t = structuredClone(DEFAULT_NPC_TABLES);
  t.types.PIRATE!.baseRate = 1.0;
  t.types.PIRATE!.regionMultipliers.middle = 1.0;
  t.types.TRADER!.baseRate = 0;
  t.types.PATROL!.baseRate = 0;
  return t;
}

async function world() {
  const id = `ret-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 3, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    [0, 1, 2].map((n) => ({
      galaxyId: id,
      number: n,
      gridX: n,
      gridY: 0,
      region: n === 0 ? ("fed_core" as const) : ("middle" as const),
      territory: n === 0 ? ("federation" as const) : ("unincorporated" as const),
    }))
  );
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 1, toSector: 2 },
    { galaxyId: id, fromSector: 2, toSector: 1 },
  ]);
  return id;
}

async function enroll(galaxyId: string, alignment = 0) {
  const uid = `ret-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ret ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 100_000, sectorNumber: 1, alignment })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function viewer() {
  const uid = `ret-view-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `View ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "viewer" });
  return caller;
}

async function plantPending(galaxyId: string, playerId: string, npcType = "PIRATE") {
  const [npc] = await db
    .insert(npcs)
    .values({ galaxyId, name: `${npcType} contact`, npcType, tier: 1, sectorNumber: 1, stats: { fighters: 1, shields: 1, torps: 0 } })
    .returning();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  await db
    .insert(pendingCombat)
    .values({ playerId, npcId: npc!.id, seed: 1, expiresAt })
    .onConflictDoUpdate({ target: pendingCombat.playerId, set: { npcId: npc!.id, expiresAt, resolution: null } });
  return npc!;
}

/** outcome → count for one player, all days. */
async function tally(playerId: string): Promise<Record<string, number>> {
  const rows = await db.select().from(npcEncounterDaily).where(eq(npcEncounterDaily.playerId, playerId));
  const out: Record<string, number> = {};
  for (const r of rows) out[r.outcome] = (out[r.outcome] ?? 0) + r.count;
  return out;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ret-tests");
  await seedShipCatalog(db, "ret-tests");
  await seedDiplomacyConfig(db, "ret-tests");
  await seedNpcTables(db, "ret-tests");
});

describe("NPC encounter telemetry (write side)", () => {
  it("a hail is counted at contact, and fighting it is counted once as `fought`", async () => {
    const g = await world();
    const a = await enroll(g, -600); // pirate-aligned → contact goes pending, never ambushed
    await db.update(ships).set({ fighters: 300, shields: 400 }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const moved = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 1,
      toSector: 2,
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(5) },
    });
    expect(moved.npcEncounter?.aggressive).toBe(false);
    expect(await tally(a.playerId)).toEqual({ hail: 1 });

    await a.caller.combat.confirm();
    expect(await tally(a.playerId)).toEqual({ hail: 1, fought: 1 });
  });

  it("an ambush is counted as `ambush` (and is never a hail)", async () => {
    const g = await world();
    const a = await enroll(g, 600); // lawful in open space → pirates may jump you
    await db
      .update(ships)
      .set({ fighters: 100_000, shields: 5_000, hull: 5_000 })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    let ambushes = 0;
    let hails = 0;
    for (let s = 1; s <= 20; s++) {
      await db.delete(pendingCombat).where(eq(pendingCombat.playerId, a.playerId));
      const r = await movePlayer(db, {
        playerId: a.playerId,
        fromSector: s % 2 === 1 ? 1 : 2,
        toSector: s % 2 === 1 ? 2 : 1,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(s * 101) },
      });
      if (r.npcEncounter?.aggressive) ambushes++;
      else if (r.npcEncounter) hails++;
    }
    expect(ambushes).toBeGreaterThan(0);
    const t = await tally(a.playerId);
    expect(t.ambush ?? 0).toBe(ambushes);
    expect(t.hail ?? 0).toBe(hails);
  });

  it("diplomacy resolutions record their outcome; a failed bribe records nothing", async () => {
    const g = await world();
    const a = await enroll(g, -400);
    await plantPending(g, a.playerId);
    await bribePirate(db, { playerId: a.playerId, config: DEFAULT_DIPLOMACY_CONFIG, rng: () => 0.99 }); // fails, contact live
    expect(await tally(a.playerId)).toEqual({});
    await bribePirate(db, { playerId: a.playerId, config: DEFAULT_DIPLOMACY_CONFIG, rng: () => 0 });
    expect(await tally(a.playerId)).toEqual({ bribed: 1 });

    await plantPending(g, a.playerId);
    await surrenderCargo(db, { playerId: a.playerId, tables: DEFAULT_NPC_TABLES });
    expect(await tally(a.playerId)).toEqual({ bribed: 1, surrendered: 1 });
  });

  it("a hail is resolved at most once, and only by acting on THAT npc", async () => {
    const g = await world();
    const a = await enroll(g);
    const npc = await plantPending(g, a.playerId, "TRADER");
    await db.transaction(async (tx) => {
      await resolvePendingEncounter(tx, { playerId: a.playerId, npcId: randomUUID(), outcome: "fought" }); // a stranger
      await resolvePendingEncounter(tx, { playerId: a.playerId, npcId: npc.id, outcome: "traded" });
      await resolvePendingEncounter(tx, { playerId: a.playerId, npcId: npc.id, outcome: "traded" }); // second deal
    });
    expect(await tally(a.playerId)).toEqual({ traded: 1 });
    const [row] = await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId));
    expect(row?.resolution).toBe("traded");
  });

  it("the DB CHECK and the domain vocabulary agree", async () => {
    const g = await world();
    const a = await enroll(g);
    for (const outcome of NPC_ENCOUNTER_OUTCOMES) {
      await db.insert(npcEncounterDaily).values({ galaxyId: g, playerId: a.playerId, day: "2026-01-01", outcome, count: 1 });
    }
    await expect(
      db.insert(npcEncounterDaily).values({ galaxyId: g, playerId: a.playerId, day: "2026-01-01", outcome: "fled", count: 1 })
    ).rejects.toThrow();
  });
});

describe("admin.telemetry reports (viewer-readable)", () => {
  it("retention: join week × last-active week, never-active counted apart", async () => {
    const g = await world();
    const v = await viewer();
    const a = await enroll(g);
    const b = await enroll(g);
    const c = await enroll(g);
    // a joined week of 2026-09-07 (Mon), last active the following week; b same
    // cohort, active only that week; c joined the next week, never acted.
    await db.update(players).set({ joinedAt: new Date("2026-09-08T10:00:00Z") }).where(eq(players.id, a.playerId));
    await db.update(players).set({ joinedAt: new Date("2026-09-09T10:00:00Z") }).where(eq(players.id, b.playerId));
    await db.update(players).set({ joinedAt: new Date("2026-09-15T10:00:00Z") }).where(eq(players.id, c.playerId));
    await db.delete(gameLog).where(eq(gameLog.galaxyId, g)); // bootstrap/join rows
    await db.insert(gameLog).values([
      { userId: a.uid, galaxyId: g, playerId: a.playerId, action: "nav.move", at: new Date("2026-09-08T11:00:00Z") },
      { userId: a.uid, galaxyId: g, playerId: a.playerId, action: "nav.move", at: new Date("2026-09-16T11:00:00Z") },
      { userId: b.uid, galaxyId: g, playerId: b.playerId, action: "trade.buy", at: new Date("2026-09-10T11:00:00Z") },
    ]);

    const r = await v.admin.telemetry.retention({ galaxyId: g });
    expect(r.totalPlayers).toBe(3);
    expect(r.weeks).toEqual(["2026-09-07", "2026-09-14"]);
    expect(r.cohorts).toEqual([
      { joinWeek: "2026-09-07", size: 2, neverActive: 0, lastActive: { "2026-09-07": 1, "2026-09-14": 1 } },
      { joinWeek: "2026-09-14", size: 1, neverActive: 1, lastActive: {} },
    ]);
  });

  it("outcomes: planets by structure level, port captures vs reverts, hulls per tier, system usage", async () => {
    const g = await world();
    const v = await viewer();
    const a = await enroll(g);
    const b = await enroll(g);
    const hull = DEFAULT_SHIP_CATALOG.classes.find((cl) => cl.tier === 2)!;
    await db.insert(gameLog).values([
      { userId: a.uid, galaxyId: g, playerId: a.playerId, action: "planets.claim" },
      { userId: a.uid, galaxyId: g, playerId: a.playerId, action: "planets.claim" },
      { userId: b.uid, galaxyId: g, playerId: b.playerId, action: "planets.claim" },
      { userId: a.uid, galaxyId: g, playerId: a.playerId, action: "capture.capture" },
      { userId: a.uid, galaxyId: g, playerId: a.playerId, action: "ship.buy", details: { classKey: hull.key } },
      { userId: b.uid, galaxyId: g, playerId: b.playerId, action: "ship.buy", details: { classKey: hull.key } },
      { userId: b.uid, galaxyId: g, playerId: b.playerId, action: "bank.deposit" },
      { userId: b.uid, galaxyId: g, playerId: b.playerId, action: "bank.deposit" },
    ]);
    await db.insert(planets).values([
      { galaxyId: g, sectorNumber: 1, name: "Bare", planetType: "M", ownerPlayerId: a.playerId, structures: {} },
      { galaxyId: g, sectorNumber: 1, name: "One", planetType: "M", ownerPlayerId: a.playerId, structures: { factory: 1 } },
      { galaxyId: g, sectorNumber: 2, name: "Built", planetType: "M", ownerPlayerId: b.playerId, structures: { factory: 1, habitat: 3 } },
      { galaxyId: g, sectorNumber: 2, name: "Wild", planetType: "M", structures: {} },
    ]);
    await db.insert(ports).values({ galaxyId: g, sectorNumber: 1, name: "P", archetype: "standard" });
    await db.insert(outboxEvents).values({ galaxyId: g, playerId: null, eventType: "PortReverted", payload: { reason: "delinquent" } });

    const r = await v.admin.telemetry.outcomes({ galaxyId: g });
    expect(r.totalPlayers).toBe(2);
    expect(r.planets).toMatchObject({ claims: 3, claimers: 2, owned: 3, noStructures: 1, builtL1: 1, builtPastL1: 1 });
    expect(r.ports).toMatchObject({ captures: 1, heldNow: 0, revertedDelinquent: 1, revertedCorpDissolved: 0 });
    expect(r.hulls).toEqual([{ tier: 2, purchases: 2, buyers: 2 }]);
    const bank = r.usage.find((u) => u.key === "bank")!;
    expect(bank).toMatchObject({ players: 1, actions: [{ action: "bank.deposit", calls: 2, players: 1 }] });
    expect(r.usage.find((u) => u.key === "mercs")).toMatchObject({ players: 0, now: { value: 0 } });
  });

  it("encounters: per player per day, fled derived from unanswered hails, moves as the denominator", async () => {
    const g = await world();
    const v = await viewer();
    const a = await enroll(g);
    const today = new Date().toISOString().slice(0, 10);
    await db.insert(npcEncounterDaily).values([
      { galaxyId: g, playerId: a.playerId, day: today, outcome: "ambush", count: 2 },
      { galaxyId: g, playerId: a.playerId, day: today, outcome: "hail", count: 3 },
      { galaxyId: g, playerId: a.playerId, day: today, outcome: "bribed", count: 1 },
    ]);
    await db.delete(gameLog).where(eq(gameLog.galaxyId, g));
    await db.insert(gameLog).values(
      Array.from({ length: 4 }, () => ({ userId: a.uid, galaxyId: g, playerId: a.playerId, action: "nav.move" }))
    );

    const r = await v.admin.telemetry.encounters({ galaxyId: g, days: 7 });
    expect(r.players).toHaveLength(1);
    expect(r.players[0]).toMatchObject({ day: today, playerId: a.playerId, fled: 2, moves: 4 });
    expect(r.players[0]!.counts).toMatchObject({ ambush: 2, hail: 3, bribed: 1, fought: 0 });
    expect(r.days).toEqual([expect.objectContaining({ day: today, players: 1, fled: 2, moves: 4 })]);
  });
});
