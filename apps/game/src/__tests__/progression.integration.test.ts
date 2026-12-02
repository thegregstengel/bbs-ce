/**
 * Progression module (spec v1.0 §7) — validators, the universal
 * multiplier through awardXp, and write-path gate enforcement.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  ships,
  xpDaily,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_PROGRESSION_CONFIG,
  awardXp,
  gateFor,
  initialPortStock,
  levelForXp,
  validateProgressionConfig,
  validateProgressionConfigForWrite,
  xpForLevel,
} from "@bbs/domain";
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

async function gateWorld() {
  const id = `prg-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 }, xpMultiplier: 2 } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
  ]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Gate Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "Gated World", planetType: "terran" }).returning();
  return { id, planet: planet! };
}

async function enroll(galaxyId: string, xp = 0) {
  const uid = `prg-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Prg ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000, xp }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "prg-tests");
  await seedShipCatalog(db, "prg-tests");
  await seedProgressionConfig(db, "prg-tests");
});

describe("§7.1/§7.4 validators", () => {
  it("the shipped ladder fits the season; an uncompletable ladder fails to WRITE; tiers must be monotonic", () => {
    expect(validateProgressionConfigForWrite(DEFAULT_PROGRESSION_CONFIG)).toEqual([]);

    const uncompletable = {
      ...DEFAULT_PROGRESSION_CONFIG,
      referenceXpPerDay: 100, // 8,400 XP in 12 weeks — nowhere near the top gate
    };
    // Rejected when AUTHORING a season (write path)…
    const errors = validateProgressionConfigForWrite(uncompletable);
    expect(errors.some((e) => e.includes("must fit the season"))).toBe(true);
    // …but a stored copy still LOADS: pacing judgements never 500 the game
    // (the split exists because a read-path config check took prod down once).
    expect(validateProgressionConfig(uncompletable)).toEqual([]);

    const inverted = {
      ...DEFAULT_PROGRESSION_CONFIG,
      gates: [
        { contentKind: "ship_tier", contentKey: "2", minLevel: 20 },
        { contentKind: "ship_tier", contentKey: "3", minLevel: 10 },
      ],
    };
    expect(validateProgressionConfig(inverted).some((e) => e.includes("must exceed"))).toBe(true);
  });
});

describe("§7.2 the universal multiplier", () => {
  it("awardXp scales every source by weight × season multiplier — including the v1 bypass sources", () => {
    for (const source of ["exploration", "trade", "combat", "missions", "landmarks", "goals", "planets"] as const) {
      const base = awardXp(100, source, DEFAULT_PROGRESSION_CONFIG, 1);
      const doubled = awardXp(100, source, DEFAULT_PROGRESSION_CONFIG, 2);
      expect(doubled).toBe(base * 2); // landmarks/goals bypassed the multiplier in v1 — pinned
    }
    const weighted = { ...DEFAULT_PROGRESSION_CONFIG, weights: { ...DEFAULT_PROGRESSION_CONFIG.weights, combat: 2 } };
    expect(awardXp(100, "combat", weighted, 1)).toBe(200);
    expect(awardXp(100, "trade", weighted, 1)).toBe(100);
  });

  it("a stored config written before the planets source still validates and weighs planets at 1.0", () => {
    const { planets: _omit, ...legacyWeights } = DEFAULT_PROGRESSION_CONFIG.weights;
    const legacy = { ...DEFAULT_PROGRESSION_CONFIG, weights: legacyWeights };
    expect(validateProgressionConfig(legacy)).toEqual([]);
    expect(awardXp(100, "planets", legacy, 1)).toBe(100);
    const broken = { ...DEFAULT_PROGRESSION_CONFIG, weights: { ...DEFAULT_PROGRESSION_CONFIG.weights, planets: -1 } };
    expect(validateProgressionConfig(broken).some((e) => e.includes("planets"))).toBe(true);
  });

  it("the exploration award path honors the galaxy xpMultiplier end-to-end", async () => {
    const w = await gateWorld(); // xpMultiplier: 2
    const a = await enroll(w.id);
    const move = await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(move.exploration.xpAwarded).toBe(20); // base 10 × mult 2
  });
});

// ── Season-pacing telemetry (xp_daily) ────────────────────────────────────
// `players.xp` is a running total with no history, so an award that is not
// recorded here is unattributable forever. xp-telemetry.test.ts guards that
// every faucet CALLS the recorder; this guards that the call actually lands
// the right numbers against a real database.

describe("xp_daily records what the season actually paid out", () => {
  it("attributes a real award to its source, with the multiplier already applied", async () => {
    const w = await gateWorld(); // xpMultiplier: 2
    const a = await enroll(w.id);
    const move = await a.caller.nav.move({ fromSector: 0, toSector: 1 });

    const rows = await db
      .select()
      .from(xpDaily)
      .where(and(eq(xpDaily.galaxyId, w.id), eq(xpDaily.playerId, a.playerId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "exploration", awards: 1 });
    // The RECORDED number is the granted number — post-weight, post-multiplier.
    // A recorder fed the pre-multiplier base would read 10 here and every
    // pacing conclusion drawn from it would be half the truth.
    expect(rows[0]!.gained).toBe(move.exploration.xpAwarded);
    expect(rows[0]!.gained).toBe(20);
  });

  it("folds repeat awards into one row per day per source", async () => {
    const w = await gateWorld();
    const a = await enroll(w.id);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 0 });
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });

    const rows = await db
      .select()
      .from(xpDaily)
      .where(and(eq(xpDaily.galaxyId, w.id), eq(xpDaily.playerId, a.playerId), eq(xpDaily.source, "exploration")));
    // Still ONE row — the aggregate is the point; raw events would be tens of
    // millions a season. Only the first visit to each sector pays, so `awards`
    // counts paid awards, not moves.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.awards).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.gained).toBeGreaterThan(0);
  });

  it("writes nothing for a zero-XP award", async () => {
    const w = await gateWorld();
    const a = await enroll(w.id);
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    await a.caller.nav.move({ fromSector: 1, toSector: 0 }); // already explored: 0 XP

    const [row] = await db
      .select()
      .from(xpDaily)
      .where(and(eq(xpDaily.galaxyId, w.id), eq(xpDaily.playerId, a.playerId), eq(xpDaily.source, "exploration")));
    // A no-op award must not inflate the `awards` denominator — per-award size
    // is how we tell a season that ran hot on rates from one that ran hot on
    // volume.
    expect(row!.awards).toBe(1);
  });
});

describe("§7.5 write-path gates", () => {
  it("under-leveled players are rejected at claim, corp, bounty, and ship-tier; exactly-at-level passes", async () => {
    const w = await gateWorld();
    const rookie = await enroll(w.id, 0); // level 1

    // Gate levels come FROM the config, not literals: the ladder is re-tuned
    // per season (100-ladder, 2026-08-15) and hardcoding the numbers here just
    // re-breaks this suite every time it moves.
    const gate = (kind: string, key: string) => gateFor(DEFAULT_PROGRESSION_CONFIG, kind, key);

    await expect(rookie.caller.planets.claim({ planetId: w.planet.id })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining(`Requires level ${gate("action", "planet_claim")}`),
    });
    await expect(rookie.caller.corps.create({ name: `Gate ${randomUUID().slice(0, 4)}` })).rejects.toMatchObject({
      message: expect.stringContaining(`Requires level ${gate("action", "corp_create")}`),
    });
    await expect(
      rookie.caller.bounty.post({ targetPlayerId: rookie.playerId, amount: 1000 })
    ).rejects.toMatchObject({ message: expect.stringContaining(`Requires level ${gate("action", "bounty_post")}`) });

    // Exactly at the gate: the claim gate's own XP threshold claims fine.
    const settler = await enroll(w.id, xpForLevel(gate("action", "planet_claim"), DEFAULT_PROGRESSION_CONFIG.curve));
    const claimed = await settler.caller.planets.claim({ planetId: w.planet.id });
    expect(claimed.planet.ownerPlayerId).toBe(settler.playerId);

    // Structure gates: warehouse (L1) fine; barracks sits above the claim gate.
    await settler.caller.planets.build({ planetId: w.planet.id, structure: "warehouse" });
    await expect(settler.caller.planets.build({ planetId: w.planet.id, structure: "barracks" })).rejects.toMatchObject({
      message: expect.stringContaining(`Requires level ${gate("structure", "barracks")}`),
    });
  });
});

// ── §7.6 players.level is DERIVED, never guessed ──────────────────────────
/** 4-sector chain 0-1-2-3 with a stardock at 0 (drives) and a port at 2. */
async function curveWorld() {
  const id = `prgc-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 4, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db
    .insert(sectors)
    .values([0, 1, 2, 3].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const })));
  const links = [];
  for (let n = 0; n < 3; n++) links.push({ galaxyId: id, fromSector: n, toSector: n + 1 }, { galaxyId: id, fromSector: n + 1, toSector: n });
  await db.insert(sectorLinks).values(links);
  const mk = async (archetypeKey: string, sector: number) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: sector, name: `${archetypeKey}-${sector}`, archetype: archetypeKey })
      .returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  const dock = await mk("stardock", 0);
  return { id, portId: dock.id };
}

async function levelOf(playerId: string): Promise<{ xp: number; level: number }> {
  const [row] = await db.select().from(players).where(eq(players.id, playerId));
  return { xp: row!.xp, level: row!.level };
}

describe("§7.6 players.level is derived from the SEASON curve at every write path", () => {
  it("trade, move, warp and combat all leave the same capped level — xp climbs, level never flips", async () => {
    const w = await curveWorld();
    // Enough XP to sit ONE level past the season cap if the cap were ignored.
    // Any write path that forgets the curve writes cap+1 and the stored level
    // oscillates per action (live playtest 2026-08-03: 55 → 50 → 56 → 50 over
    // ~3k XP).
    const CAP = DEFAULT_PROGRESSION_CONFIG.curve.maxLevel!;
    const startXp = xpForLevel(CAP + 1, { divisor: DEFAULT_PROGRESSION_CONFIG.curve.divisor, maxLevel: null });
    // The bare DEFAULT_XP_CURVE disagrees with the season curve on BOTH the
    // divisor and the cap, so it cannot land on the season's answer — which is
    // the whole hazard this test guards. (Asserting its exact value would pin
    // the default divisor, which is not what's under test.)
    expect(levelForXp(startXp)).not.toBe(CAP);
    expect(levelForXp(startXp, DEFAULT_PROGRESSION_CONFIG.curve)).toBe(CAP);

    const a = await enroll(w.id, startXp);
    const b = await enroll(w.id, startXp);
    await db.update(players).set({ credits: 2_000_000, level: 1 }).where(eq(players.id, a.playerId));

    const seen: number[] = [];
    const check = async (label: string) => {
      const { xp, level } = await levelOf(a.playerId);
      expect(level, `${label}: level must be the curve's answer for ${xp} XP`).toBe(
        levelForXp(xp, DEFAULT_PROGRESSION_CONFIG.curve)
      );
      expect(level, `${label}: level must respect the season cap`).toBeLessThanOrEqual(CAP);
      seen.push(xp);
      return xp;
    };

    // trade.ts write path
    await a.caller.trade.buy({ portId: w.portId, commodity: "fuel", units: 10 });
    const afterTrade = await check("trade.buy");

    // nav.ts first-visit write path
    await a.caller.nav.move({ fromSector: 0, toSector: 1 });
    const afterMove = await check("nav.move (first visit)");
    expect(afterMove).toBeGreaterThan(afterTrade);

    // nav.ts route-visit write path (fresh hops on a warp route)
    await a.caller.nav.move({ fromSector: 1, toSector: 0 });
    await a.caller.ship.buy({ classKey: "corestar_freighter" });
    await a.caller.ship.installDrive({ drive: "warp" });
    await db.insert(sectorVisits).values({ playerId: a.playerId, sectorNumber: 3 }); // known, hops 2 is not
    const warped = await a.caller.nav.warp({ toSector: 3 });
    expect(warped.xpAwarded).toBeGreaterThan(0);
    const afterWarp = await check("nav.warp (fresh route hops)");
    expect(afterWarp).toBeGreaterThan(afterMove);

    // combat.ts write paths — attacker AND defender rows.
    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId));
    await db.update(players).set({ sectorNumber: 0, pvpImmuneUntil: null }).where(eq(players.id, b.playerId));
    const [aShip] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.update(ships).set({ fighters: 400, shields: 400, torps: 40 }).where(eq(ships.id, aShip!.id));
    await a.caller.combat.initiate({ targetPlayerId: b.playerId });
    await check("combat.initiate (attacker)");
    const defender = await levelOf(b.playerId);
    expect(defender.level).toBe(levelForXp(defender.xp, DEFAULT_PROGRESSION_CONFIG.curve));
    expect(defender.level).toBeLessThanOrEqual(CAP);

    // XP only ever climbed — the level pinned at the cap the whole way.
    expect(seen).toEqual([...seen].sort((x, y) => x - y));
  });
});
