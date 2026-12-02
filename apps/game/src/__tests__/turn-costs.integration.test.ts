/** Turn-cost catalog (progression spec §5 leg 4) — config-driven costs at the write paths. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  gameConfig,
  landmarks,
  players,
  ports,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedProgressionConfig,
  seedShipCatalog,
  seedSmugglingConfig,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_TURN_COSTS_CONFIG, validateTurnCostsConfig, type TurnCostsConfig } from "@bbs/domain";
import { clearConfigCache, getTurnCosts, setGameConfig, startConfigListener, ConfigError } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { spendTurns } from "../repos/turns.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function turnWorld() {
  const id = `tc-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `tc-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Tc ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "tc-tests");
  await seedShipCatalog(db, "tc-tests");
  await seedOrdnanceCatalog(db, "tc-tests");
  await seedNpcTables(db, "tc-tests");
  await seedSmugglingConfig(db, "tc-tests");
  await seedProgressionConfig(db, "tc-tests");
});

/** Galaxy-scoped turn_costs override built on the defaults. */
async function overrideTurnCosts(
  galaxyId: string,
  patch: { costs?: Partial<TurnCostsConfig["costs"]> } & Partial<Omit<TurnCostsConfig, "costs">>
): Promise<void> {
  await db.insert(gameConfig).values({
    scope: `galaxy:${galaxyId}`,
    key: "turn_costs",
    value: {
      ...DEFAULT_TURN_COSTS_CONFIG,
      ...patch,
      costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, ...(patch.costs ?? {}) },
    },
    updatedBy: "test",
  });
  clearConfigCache();
}

async function turnsOf(playerId: string): Promise<number> {
  return (await db.select().from(players).where(eq(players.id, playerId)))[0]!.turns;
}

describe("the turn-cost catalog", () => {
  it("unseeded galaxies fall back to the shipped defaults; overrides validate hard", async () => {
    const w = await turnWorld();
    const config = await getTurnCosts(db, w.id);
    expect(config).toEqual(DEFAULT_TURN_COSTS_CONFIG);

    expect(validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, move: -1 } })).toEqual([
      expect.stringContaining("move must be a non-negative integer"),
    ]);
    expect(validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, maxTurns: 0 })).toEqual([
      expect.stringContaining("maxTurns"),
    ]);

    // A poisoned galaxy override fails closed at the loader.
    await db.insert(gameConfig).values({
      scope: `galaxy:${w.id}`,
      key: "turn_costs",
      value: { ...DEFAULT_TURN_COSTS_CONFIG, costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, combat: 1.5 } },
      updatedBy: "test",
    });
    clearConfigCache();
    await expect(getTurnCosts(db, w.id)).rejects.toThrow(ConfigError);
    await db.update(gameConfig).set({ active: false }).where(and(eq(gameConfig.key, "turn_costs"), eq(gameConfig.scope, `galaxy:${w.id}`)));
    clearConfigCache();
  });

  it("a galaxy override changes what the write path actually charges", async () => {
    const w = await turnWorld();
    await db.insert(gameConfig).values({
      scope: `galaxy:${w.id}`,
      key: "turn_costs",
      value: { ...DEFAULT_TURN_COSTS_CONFIG, costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, move: 5 } },
      updatedBy: "test",
    });
    clearConfigCache();

    const a = await enroll(w.id);
    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.turns;
    const moved = await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(before - moved.player.turns).toBe(5); // not the default 1

    await db.update(gameConfig).set({ active: false }).where(and(eq(gameConfig.key, "turn_costs"), eq(gameConfig.scope, `galaxy:${w.id}`)));
    clearConfigCache();
  });

  it("backfills stored rows that predate newer catalog keys (seed-evolution: stored wins, new keys default)", async () => {
    const w = await turnWorld();
    // The #70 shape: no tesseract/scanPerRadius/landmarkInteract/repair/provisionMaxPerCycle.
    await db.insert(gameConfig).values({
      scope: `galaxy:${w.id}`,
      key: "turn_costs",
      value: {
        costs: {
          move: 2, wormhole: 1, trade: 1, combat: 1, ordnanceDeploy: 1, ordnanceAttack: 1,
          smuggleBuy: 1, smuggleSell: 1, fleetStrike: 1, captureFollowup: 1,
        },
        cycleLengthHours: 4,
        maxTurns: 250,
        provisionRate: 800,
      },
      updatedBy: "test",
    });
    clearConfigCache();
    const config = await getTurnCosts(db, w.id);
    expect(config.costs.move).toBe(2); // stored value wins
    expect(config.costs.tesseract).toBe(25); // new keys default in
    expect(config.costs.scanPerRadius).toBe(1);
    expect(config.provisionMaxPerCycle).toBe(20); // #369 default
    expect(config.provisionPriceGrowth).toBe(1.5); // #369: absent on stored rows → default
    await db.update(gameConfig).set({ active: false }).where(and(eq(gameConfig.key, "turn_costs"), eq(gameConfig.scope, `galaxy:${w.id}`)));
    clearConfigCache();
  });

  it("scan charges radius × scanPerRadius", async () => {
    const w = await turnWorld();
    await overrideTurnCosts(w.id, { costs: { scanPerRadius: 4 } });
    const a = await enroll(w.id);
    const before = await turnsOf(a.playerId);
    const scanned = await a.caller.nav.scan({ radius: 2 });
    expect(before - scanned.player.turns).toBe(8); // 2 × 4, not the default 2
  });

  it("tesseract jumps charge the configured flat cost", async () => {
    const w = await turnWorld();
    await overrideTurnCosts(w.id, { costs: { tesseract: 7 } });
    const a = await enroll(w.id);
    // Visit sector 1, return, then tesseract back to it.
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 0 });
    await db
      .update(ships)
      .set({ upgrades: { tesseract: { installed: true } } })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const before = await turnsOf(a.playerId);
    const warped = await a.caller.nav.warp({ toSector: 1, useTesseract: true });
    expect(warped.cost).toBe(7); // not the default 25
    expect(before - warped.player.turns).toBe(7);
  });

  it("landmark interaction charges turn_costs.landmarkInteract (shipped 0; seasons can price it)", async () => {
    const w = await turnWorld();
    await overrideTurnCosts(w.id, { costs: { landmarkInteract: 2 } });
    await db.insert(landmarks).values({ galaxyId: w.id, sectorNumber: 0, landmarkType: "ancient_ruins", name: "Test Ruins" });
    const a = await enroll(w.id);
    const before = await turnsOf(a.playerId);
    const result = await a.caller.navExtras.interactLandmark();
    expect(result.effect).toBe("xp_trove");
    expect(before - result.player.turns).toBe(2);
  });

  it("port repair charges turn_costs.repair (shipped 0; seasons can price it)", async () => {
    const w = await turnWorld();
    await overrideTurnCosts(w.id, { costs: { repair: 2 } });
    await db.insert(ports).values({ galaxyId: w.id, sectorNumber: 0, name: "Test Stardock", archetype: "stardock" });
    const a = await enroll(w.id);
    // Damage the hull (repairCost > 0) and bankroll the fix.
    await db.update(ships).set({ hull: 1 }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.update(players).set({ credits: 1_000_000 }).where(eq(players.id, a.playerId));
    const before = await turnsOf(a.playerId);
    const result = await a.caller.ship.repair();
    expect(result.cost).toBeGreaterThan(0);
    expect(before - result.player.turns).toBe(2);
  });

  it("provisions read provisionRate + provisionMaxPerCycle from the config", async () => {
    const w = await turnWorld();
    await overrideTurnCosts(w.id, { provisionRate: 100, provisionMaxPerCycle: 2, provisionPriceGrowth: 2 });
    await db.insert(ports).values({ galaxyId: w.id, sectorNumber: 0, name: "Test Agri", archetype: "agri" });
    const a = await enroll(w.id);
    // Provisions only sell what the tank can take (v2.0.8) — spend a few first.
    await db.update(players).set({ turns: 200 }).where(eq(players.id, a.playerId));
    const creditsBefore = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits;
    const bought = await a.caller.portServices.buyProvisions({ turns: 2, maxCost: 300 });
    expect(bought.cost).toBe(300); // the configured 100, then ×2 (growth) = 200 — not 800-based
    expect(creditsBefore - bought.player.credits).toBe(300);
    // The ration is the configured 2/cycle, not the shipped 20.
    await expect(a.caller.portServices.buyProvisions({ turns: 1 })).rejects.toThrow(/rationed: 2 turns per cycle/);
  });

  it("hot-reload: a setGameConfig write reaches the spend path in NOTIFY latency (no manual cache drop)", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const reloads: Array<{ key: string }> = [];
    const stop = startConfigListener(DATABASE_URL, { onReload: (c) => reloads.push(c) });
    try {
      // Let the LISTEN connection establish before the write broadcasts.
      await new Promise((r) => setTimeout(r, 300));
      await setGameConfig(db, {
        scope: `galaxy:${w.id}`,
        key: "turn_costs",
        value: { ...DEFAULT_TURN_COSTS_CONFIG, costs: { ...DEFAULT_TURN_COSTS_CONFIG.costs, move: 3 } },
        updatedBy: "test",
      });
      await expect.poll(() => reloads.some((r) => r.key === "turn_costs"), { timeout: 5_000 }).toBe(true);
      const before = await turnsOf(a.playerId);
      const moved = await a.caller.nav.move({ fromSector: 0, toSector: 1 });
      expect(before - moved.player.turns).toBe(3);
    } finally {
      await stop();
      await db.update(gameConfig).set({ active: false }).where(and(eq(gameConfig.key, "turn_costs"), eq(gameConfig.scope, `galaxy:${w.id}`)));
      clearConfigCache();
    }
  });
});

describe("the cycle knobs (leg 4: cycleLengthHours + maxTurns are live config)", () => {
  it("join seeds the turn tank from turn_costs.maxTurns", async () => {
    const w = await turnWorld();
    await overrideTurnCosts(w.id, { maxTurns: 300 });
    const a = await enroll(w.id);
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(row!.maxTurns).toBe(300);
    expect(row!.turns).toBe(300);
  });

  it("spendTurns resets against the configured cycle boundary, not the 4h default", async () => {
    const w = await turnWorld();
    await overrideTurnCosts(w.id, { cycleLengthHours: 1 });
    const a = await enroll(w.id);
    // Fixed clock: 13:30Z. A 12:30Z reset sits inside the 12:00 four-hour
    // block (no reset under the default) but before the 13:00 one-hour
    // boundary — a 1h season regenerates here.
    const now = new Date("2030-01-01T13:30:00Z");
    await db
      .update(players)
      .set({ turns: 5, lastTurnReset: new Date("2030-01-01T12:30:00Z") })
      .where(eq(players.id, a.playerId));
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    const fields = await spendTurns(db, row!, 1, now);
    expect(fields.turns).toBe(row!.maxTurns - 1); // fresh tank, then the spend
  });

  it("control: the same timestamps under the default 4h cycle spend without a reset", async () => {
    const w = await turnWorld();
    const a = await enroll(w.id);
    const now = new Date("2030-01-01T13:30:00Z");
    await db
      .update(players)
      .set({ turns: 5, lastTurnReset: new Date("2030-01-01T12:30:00Z") })
      .where(eq(players.id, a.playerId));
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    const fields = await spendTurns(db, row!, 1, now);
    expect(fields.turns).toBe(4);
  });

});
