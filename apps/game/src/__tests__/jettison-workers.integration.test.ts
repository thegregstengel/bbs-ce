/**
 * Jettison workers (factions spec §2 deed — gap inventory #9): the designed
 * fast lever toward Pirate. items.jettisonWorkers over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  gameConfig,
  gameLog,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedProgressionConfig,
  seedShipCatalog,
  seedSmugglingConfig,
  type Db,
} from "@bbs/db";
import { DEFAULT_FACTION_CONFIG, DEFAULT_TURN_COSTS_CONFIG } from "@bbs/domain";
import { clearConfigCache } from "@bbs/jobs";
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

async function world() {
  const id = `jw-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string, workers: number, alignment = 0) {
  const uid = `jw-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Jw ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ inventory: { mining_workers: workers }, alignment }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function rowOf(playerId: string) {
  return (await db.select().from(players).where(eq(players.id, playerId)))[0]!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "jw-tests");
  await seedShipCatalog(db, "jw-tests");
  await seedOrdnanceCatalog(db, "jw-tests");
  await seedNpcTables(db, "jw-tests");
  await seedSmugglingConfig(db, "jw-tests");
  await seedProgressionConfig(db, "jw-tests");
});

describe("items.jettisonWorkers", () => {
  it("debits workers, moves alignment −10×N through the clamp, costs 0 turns, drops the cloak, game-logs", async () => {
    const w = await world();
    const a = await enroll(w.id, 12, 40);
    await db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, a.playerId));
    const before = await rowOf(a.playerId);

    const r = await a.caller.items.jettisonWorkers({ quantity: 7 });
    expect(r.jettisoned).toBe(7);
    expect(r.alignmentDelta).toBe(-70);
    expect(r.player.alignment).toBe(-30);
    expect(r.workersRemaining).toBe(5);
    expect(r.inventory.mining_workers).toBe(5);
    expect(r.player.cloakedUntil).toBeNull();

    const after = await rowOf(a.playerId);
    expect(after.alignment).toBe(-30);
    expect((after.inventory as Record<string, number>).mining_workers).toBe(5);
    expect(after.turns).toBe(before.turns); // turn_costs.jettisonWorkers ships 0 (v1 parity)

    const [log] = await db
      .select()
      .from(gameLog)
      .where(and(eq(gameLog.playerId, a.playerId), eq(gameLog.action, "items.jettisonWorkers")))
      .orderBy(desc(gameLog.at))
      .limit(1);
    expect(log?.details).toMatchObject({ quantity: 7 });
  });

  it("clamps at −1000 and reports only the delta the clamp APPLIED", async () => {
    const w = await world();
    const a = await enroll(w.id, 10, -995);
    const r = await a.caller.items.jettisonWorkers({ quantity: 3 });
    expect(r.alignmentDelta).toBe(-5);
    expect(r.player.alignment).toBe(-1000);
    expect(r.workersRemaining).toBe(7);

    // Pinned at the floor: workers still vent, alignment cannot move further.
    const again = await a.caller.items.jettisonWorkers({ quantity: 7 });
    expect(again.alignmentDelta).toBe(0);
    expect(again.player.alignment).toBe(-1000);
    expect(again.workersRemaining).toBe(0);
  });

  it("rejects more than aboard, zero, fractional, and an empty crew — nothing changes", async () => {
    const w = await world();
    const a = await enroll(w.id, 4, 100);
    await expect(a.caller.items.jettisonWorkers({ quantity: 5 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Only 4 mining workers aboard"),
    });
    await expect(a.caller.items.jettisonWorkers({ quantity: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(a.caller.items.jettisonWorkers({ quantity: 1.5 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const row = await rowOf(a.playerId);
    expect(row.alignment).toBe(100);
    expect((row.inventory as Record<string, number>).mining_workers).toBe(4);

    const empty = await enroll(w.id, 0);
    await expect(empty.caller.items.jettisonWorkers({ quantity: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("No mining workers aboard"),
    });
  });

  it("a stored factions row predating the knob gets the −10 default; a galaxy override applies; turn cost is a knob", async () => {
    // Legacy row: a live galaxy's `factions` config written before the key existed.
    const legacy = await world();
    const { jettisonWorkerAlignment: _omit, ...withoutKnob } = DEFAULT_FACTION_CONFIG;
    await db.insert(gameConfig).values({ scope: `galaxy:${legacy.id}`, key: "factions", value: withoutKnob, updatedBy: "test" });
    clearConfigCache();
    const a = await enroll(legacy.id, 2);
    expect((await a.caller.items.jettisonWorkers({ quantity: 2 })).alignmentDelta).toBe(-20);

    // Tuned season: −25/worker and 2 turns per jettison.
    const tuned = await world();
    await db.insert(gameConfig).values([
      { scope: `galaxy:${tuned.id}`, key: "factions", value: { ...DEFAULT_FACTION_CONFIG, jettisonWorkerAlignment: -25 }, updatedBy: "test" },
      {
        scope: `galaxy:${tuned.id}`,
        key: "turn_costs",
        value: { ...DEFAULT_TURN_COSTS_CONFIG, costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, jettisonWorkers: 2 } },
        updatedBy: "test",
      },
    ]);
    clearConfigCache();
    const b = await enroll(tuned.id, 3);
    const turnsBefore = (await rowOf(b.playerId)).turns;
    const r = await b.caller.items.jettisonWorkers({ quantity: 3 });
    expect(r.alignmentDelta).toBe(-75);
    expect(r.player.turns).toBe(turnsBefore - 2);
  });
});
