/** Provisions (the turn faucet) + intel (paid exploration). */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, initialPortStock } from "@bbs/domain";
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

async function serviceWorld() {
  const id = `psv-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 8, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    Array.from({ length: 8 }, (_, n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const }))
  );
  const mk = async (archetypeKey: string, sector: number) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: sector, name: `${archetypeKey}-${sector}`, archetype: archetypeKey }).returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  await mk("agri", 0); // supplies
  await mk("pirate", 0); // tavern (intel)
  await db.insert(planets).values({ galaxyId: id, sectorNumber: 4, name: "Intel World", planetType: "terran" });
  return { id };
}

async function enroll(galaxyId: string, turns = 200) {
  const uid = `psv-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Psv ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 100_000, turns }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "psv-tests");
  await seedShipCatalog(db, "psv-tests");
});

describe("provisions", () => {
  it("#369: 800 × 1.5ⁿ per turn within a cycle, 20 per cycle, the quote served up front, cap-aware at 250", async () => {
    const w = await serviceWorld();
    const a = await enroll(w.id, 200);

    // The port screen serves the schedule BEFORE buying.
    let pricing = (await a.caller.screens.port()).pricing;
    expect(pricing.provisionRate).toBe(800); // the next turn's price
    expect(pricing.provisionBaseRate).toBe(800);
    expect(pricing.provisionPriceGrowth).toBe(1.5);
    expect(pricing.provisionMaxPerCycle).toBe(20);
    expect(pricing.provisionPrices.slice(0, 4)).toEqual([800, 1_200, 1_800, 2_700]);
    expect(pricing.provisionPrices).toHaveLength(20);

    // A new client confirms the exact escalating total.
    const first = await a.caller.portServices.buyProvisions({ turns: 3, maxCost: 3_800 });
    expect(first.cost).toBe(800 + 1_200 + 1_800);
    expect(first.player.turns).toBe(203);
    expect(first.boughtThisCycle).toBe(3);
    expect(first.nextPrice).toBe(2_700);
    pricing = (await a.caller.screens.port()).pricing;
    expect(pricing.provisionRate).toBe(2_700);
    expect(pricing.provisionPrices).toHaveLength(17);

    // A stale quote is refused, never over-charged.
    await expect(a.caller.portServices.buyProvisions({ turns: 1, maxCost: 800 })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("refresh the quote"),
    });

    // Play 2.6.0 (no maxCost) quoted turns × provisionRate = 3 × 2,700 = 8,100:
    // 2,700 + 4,050 fits, a third (6,075) would not — it gets 2 turns, never a
    // charge above what its screen showed.
    const legacy = await a.caller.portServices.buyProvisions({ turns: 3 });
    expect(legacy.turnsGranted).toBe(2);
    expect(legacy.cost).toBe(2_700 + 4_050);
    expect(legacy.boughtThisCycle).toBe(5);

    // The ration is 20 TURNS per cycle.
    await db.update(players).set({ credits: 100_000_000 }).where(eq(players.id, a.playerId));
    const bulk = await a.caller.portServices.buyProvisions({ turns: 15, maxCost: 100_000_000 });
    expect(bulk.boughtThisCycle).toBe(20);
    expect(bulk.cost).toBe(Array.from({ length: 15 }, (_, i) => Math.round(800 * 1.5 ** (5 + i))).reduce((x, y) => x + y, 0));
    await expect(a.caller.portServices.buyProvisions({ turns: 1, maxCost: 100_000_000 })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("20 turns per cycle"),
    });

    // Cap-aware: at 249 turns, buying jams against 250 — and you are charged
    // ONLY for the turn that fit (v2.0.8: the clamp used to cost full price).
    const rich = await enroll(w.id, 249);
    const capped = await rich.caller.portServices.buyProvisions({ turns: 5 });
    expect(capped.player.turns).toBe(250);
    expect(capped.turnsGranted).toBe(1);
    expect(capped.cost).toBe(800);
    expect(capped.boughtThisCycle).toBe(1); // the ration counts delivered turns
    // A full tank is refused outright rather than charged for nothing.
    await expect(rich.caller.portServices.buyProvisions({ turns: 1 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("already full"),
    });
  });
});

describe("provisions ration counts DELIVERED turns", () => {
  it("at 3 bought with room for 2, asking 5 delivers 2 instead of refusing — priced on rungs 4 and 5", async () => {
    const w = await serviceWorld();
    const a = await enroll(w.id, 200);
    await a.caller.portServices.buyProvisions({ turns: 3, maxCost: 3_800 }); // 3 bought, tank 203
    await db.update(players).set({ turns: 248 }).where(eq(players.id, a.playerId)); // room for 2
    const topped = await a.caller.portServices.buyProvisions({ turns: 5 });
    expect(topped.turnsGranted).toBe(2);
    expect(topped.cost).toBe(2_700 + 4_050);
    expect(topped.boughtThisCycle).toBe(5);
    expect(topped.player.turns).toBe(250);
  });
});

describe("price board", () => {
  it("prices through the requesting player's §4 bands — the same numbers trade.port quotes", async () => {
    const w = await serviceWorld();
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "merchant_exchange")!;
    const [exchange] = await db.insert(ports).values({ galaxyId: w.id, sectorNumber: 6, name: "Exchange", archetype: "merchant_exchange" }).returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: exchange!.id, ...r })));
    const fedArchetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "federation")!;
    const [fed] = await db.insert(ports).values({ galaxyId: w.id, sectorNumber: 5, name: "Fed", archetype: "federation" }).returning();
    await db.insert(portStock).values(initialPortStock(fedArchetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: fed!.id, ...r })));

    const paragon = await enroll(w.id);
    const neutral = await enroll(w.id);
    await db.update(players).set({ alignment: 1_000, standing: { guild: 5_000 } }).where(eq(players.id, paragon.playerId));
    const boardRow = async (who: typeof paragon) => {
      await db.insert(sectorVisits).values({ playerId: who.playerId, sectorNumber: 5 }).onConflictDoNothing();
      await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, who.playerId));
      const quote = await who.caller.trade.port({ portId: fed!.id });
      await db.update(players).set({ sectorNumber: 6 }).where(eq(players.id, who.playerId));
      const board = await who.caller.portServices.priceBoard();
      const row = board.ports.find((p) => p.portId === fed!.id)!;
      return { quote: quote.commodities, board: row.commodities };
    };
    const p = await boardRow(paragon);
    const n = await boardRow(neutral);
    for (const side of [p, n]) {
      expect(side.board.map((c) => [c.commodity, c.buyPrice, c.sellPrice])).toEqual(
        side.quote.map((c) => [c.commodity, c.buyPrice, c.sellPrice])
      );
    }
    // …and the bands really differ: the paragon's fed-port buys are cheaper.
    const pb = p.board.find((c) => c.sells)!;
    const nb = n.board.find((c) => c.commodity === pb.commodity)!;
    expect(pb.buyPrice).toBeLessThan(nb.buyPrice);
  });
});

describe("intel", () => {
  it("reveals the 5 nearest unknown sectors with contents, no XP; no service = rejected", async () => {
    const w = await serviceWorld();
    const a = await enroll(w.id);
    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;

    const intel = await a.caller.portServices.buyIntel();
    expect(intel.revealed).toHaveLength(5);
    expect(intel.player.credits).toBe(before.credits - 2_000);
    // Nearest-first from sector 0 — the spawn is already a visit record
    // (v2.0.8), so intel starts at the first genuinely unknown sector.
    expect(intel.revealed.map((r) => r.number).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);
    expect(intel.revealed.find((r) => r.number === 4)!.hasPlanet).toBe(true);
    // No exploration XP for paid knowledge.
    const after = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    expect(after.xp).toBe(before.xp);
    // The visits are real: warping/moving now treats them as known.
    const visits = await db.select().from(sectorVisits).where(eq(sectorVisits.playerId, a.playerId));
    expect(visits.length).toBeGreaterThanOrEqual(5);

    // Away from any tavern/research port: rejected.
    await db.update(players).set({ sectorNumber: 7 }).where(eq(players.id, a.playerId));
    await expect(a.caller.portServices.buyIntel()).rejects.toMatchObject({
      message: expect.stringContaining("intel"),
    });
  });
});
