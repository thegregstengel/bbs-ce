/**
 * NPC diplomacy — negotiating pending encounters (v1 interactV1 port).
 * Seeded RNG through the repos for every probabilistic path.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  npcs,
  pendingCombat,
  players,
  seasons,
  sectors,
  seedDiplomacyConfig,
  seedMarketConfig,
  seedNpcTables,
  seedShipCatalog,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_DIPLOMACY_CONFIG, DEFAULT_MARKET_CATALOG, DEFAULT_NPC_TABLES, DEFAULT_SHIP_CATALOG } from "@bbs/domain";
import {
  bribePatrol,
  bribePirate,
  jettisonCargo,
  robTrader,
  submitToScan,
  surrenderCargo,
  tradeWithTrader,
} from "../repos/diplomacy.js";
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

async function diplomacyWorld() {
  const id = `dip-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string, alignment = 0) {
  const uid = `dip-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Dip ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 100_000, alignment }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Plant a pending encounter of the given type. */
async function plantPending(galaxyId: string, playerId: string, npcType: string, tier = 2) {
  const [npc] = await db
    .insert(npcs)
    .values({ galaxyId, name: `${npcType} contact`, npcType, tier, sectorNumber: 0, stats: { fighters: 10, shields: 10, torps: 0 } })
    .returning();
  await db
    .insert(pendingCombat)
    .values({ playerId, npcId: npc!.id, seed: 1, expiresAt: new Date(Date.now() + 10 * 60_000) })
    .onConflictDoUpdate({ target: pendingCombat.playerId, set: { npcId: npc!.id, expiresAt: new Date(Date.now() + 10 * 60_000) } });
  return npc!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "dip-tests");
  await seedShipCatalog(db, "dip-tests");
  await seedDiplomacyConfig(db, "dip-tests");
  await seedNpcTables(db, "dip-tests");
});

/** Snapshot the fields the no-penalty paths must NOT move. */
async function playerBaseline(playerId: string) {
  const [row] = await db.select().from(players).where(eq(players.id, playerId));
  return { turns: row!.turns, alignment: row!.alignment, credits: row!.credits };
}

async function activeShipOf(playerId: string) {
  const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  return ship!;
}

async function cargoByCommodity(shipId: string): Promise<Record<string, number>> {
  const lots = await db.select().from(shipCargo).where(eq(shipCargo.shipId, shipId));
  return Object.fromEntries(lots.map((l) => [`${l.commodity}${l.contraband ? "#c" : ""}`, l.units]));
}

describe("pirate bribes", () => {
  it("success clears the contact (tier pricing, criminal discount); failure keeps the ambush live and the money gone", async () => {
    const w = await diplomacyWorld();
    const a = await enroll(w.id, -400); // criminal discount applies (< -300)
    await plantPending(w.id, a.playerId, "PIRATE", 3);

    // rng ≡ 0 → success under any chance; tier 3 = 4,000 credits.
    const ok = await bribePirate(db, { playerId: a.playerId, config: DEFAULT_DIPLOMACY_CONFIG, rng: () => 0 });
    expect(ok).toMatchObject({ success: true, cost: 4_000 });
    expect(ok.player.credits).toBe(100_000 - 4_000);
    expect(ok.player.alignment).toBe(-401); // success −1
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).toEqual([]);

    // Fresh contact; rng ≡ 0.99 → failure at 80% (0.65 + 0.15): money kept by pirate, pending LIVE.
    await plantPending(w.id, a.playerId, "PIRATE", 1);
    const fail = await bribePirate(db, { playerId: a.playerId, config: DEFAULT_DIPLOMACY_CONFIG, rng: () => 0.99 });
    expect(fail).toMatchObject({ success: false, cost: 500 });
    expect(fail.player.alignment).toBe(-403); // fail −2
    expect((await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).length).toBe(1);
  });

  it("wrong NPC type rejected; no pending rejected", async () => {
    const w = await diplomacyWorld();
    const a = await enroll(w.id);
    await expect(a.caller.diplomacy.bribePirate()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await plantPending(w.id, a.playerId, "TRADER");
    await expect(a.caller.diplomacy.bribePirate()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("pirate surrender", () => {
  it("takes 30% of cargo units proportionally (contraband included), 0 turns, no alignment move, contact cleared", async () => {
    const w = await diplomacyWorld();
    const a = await enroll(w.id, 200);
    const ship = await activeShipOf(a.playerId);
    await db.insert(shipCargo).values([
      { shipId: ship.id, commodity: "fuel", units: 10, contraband: false },
      { shipId: ship.id, commodity: "black_tech", units: 5, contraband: true },
      { shipId: ship.id, commodity: "organics", units: 1, contraband: false },
    ]);
    await plantPending(w.id, a.playerId, "PIRATE", 3);
    const before = await playerBaseline(a.playerId);

    const r = await a.caller.diplomacy.surrender();
    // total 16 × 0.3 = 4.8 → 5 units, largest remainder: fuel 3, black_tech 2, organics 0.
    expect(r.cargoTaken).toBe(5);
    expect(r.creditsTaken).toBe(0); // holds were NOT empty — wallet untouched
    expect(await cargoByCommodity(ship.id)).toEqual({ fuel: 7, "black_tech#c": 3, organics: 1 });

    const after = await playerBaseline(a.playerId);
    expect(after).toEqual(before); // no turns, no alignment, no credits
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).toEqual([]);
  });

  it("EMPTY holds: 10% of wallet capped at 5,000 — never both", async () => {
    const w = await diplomacyWorld();
    const rich = await enroll(w.id); // 100,000 cr, empty holds
    await plantPending(w.id, rich.playerId, "PIRATE");
    const capped = await surrenderCargo(db, { playerId: rich.playerId, tables: DEFAULT_NPC_TABLES });
    expect(capped).toMatchObject({ cargoTaken: 0, creditsTaken: 5_000 }); // 10% of 100k hits the cap
    expect(capped.player.credits).toBe(95_000);
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, rich.playerId))).toEqual([]);

    const modest = await enroll(w.id);
    await db.update(players).set({ credits: 20_000 }).where(eq(players.id, modest.playerId));
    await plantPending(w.id, modest.playerId, "PIRATE");
    const shake = await surrenderCargo(db, { playerId: modest.playerId, tables: DEFAULT_NPC_TABLES });
    expect(shake).toMatchObject({ cargoTaken: 0, creditsTaken: 2_000 }); // under the cap: straight 10%
    expect(shake.player.credits).toBe(18_000);
  });

  it("only works on pirates; no pending rejected", async () => {
    const w = await diplomacyWorld();
    const a = await enroll(w.id);
    await expect(a.caller.diplomacy.surrender()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await plantPending(w.id, a.playerId, "PATROL");
    await expect(a.caller.diplomacy.surrender()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("jettison", () => {
  it("pirate distraction: dumps 25% of cargo, always escapes, no other penalty", async () => {
    const w = await diplomacyWorld();
    const a = await enroll(w.id, -100);
    const ship = await activeShipOf(a.playerId);
    await db.insert(shipCargo).values([
      { shipId: ship.id, commodity: "fuel", units: 8, contraband: false },
      { shipId: ship.id, commodity: "organics", units: 4, contraband: false },
    ]);
    await plantPending(w.id, a.playerId, "PIRATE", 4);
    const before = await playerBaseline(a.playerId);

    const r = await a.caller.diplomacy.jettisonCargo();
    expect(r.unitsJettisoned).toBe(3); // 12 × 0.25
    expect(await cargoByCommodity(ship.id)).toEqual({ fuel: 6, organics: 3 });
    expect(await playerBaseline(a.playerId)).toEqual(before);
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).toEqual([]);

    // Empty holds still escape — always succeeds, nothing to dump.
    await db.delete(shipCargo).where(eq(shipCargo.shipId, ship.id));
    await plantPending(w.id, a.playerId, "PIRATE");
    const empty = await jettisonCargo(db, { playerId: a.playerId, tables: DEFAULT_NPC_TABLES });
    expect(empty.unitsJettisoned).toBe(0);
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).toEqual([]);
  });

  it("patrol pre-scan: dumps ALL contraband and ONLY contraband — free, no alignment move", async () => {
    const w = await diplomacyWorld();
    const a = await enroll(w.id, 150);
    const ship = await activeShipOf(a.playerId);
    await db.insert(shipCargo).values([
      { shipId: ship.id, commodity: "fuel", units: 10, contraband: false },
      { shipId: ship.id, commodity: "black_tech", units: 5, contraband: true },
      { shipId: ship.id, commodity: "spice", units: 2, contraband: true },
    ]);
    await plantPending(w.id, a.playerId, "PATROL", 3);
    const before = await playerBaseline(a.playerId);

    const r = await a.caller.diplomacy.jettisonContraband();
    expect(r.unitsJettisoned).toBe(7);
    expect(await cargoByCommodity(ship.id)).toEqual({ fuel: 10 }); // legit cargo untouched
    expect(await playerBaseline(a.playerId)).toEqual(before); // unlike submitToScan: NO −5, no fine
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).toEqual([]);

    // Pirates don't run customs.
    await plantPending(w.id, a.playerId, "PIRATE");
    await expect(a.caller.diplomacy.jettisonContraband()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("trader commerce + robbery", () => {
  it("buys at markup / sells below anchor, earns guild standing, clears the contact", async () => {
    const w = await diplomacyWorld();
    const a = await enroll(w.id);
    await plantPending(w.id, a.playerId, "TRADER");

    const buy = await tradeWithTrader(db, {
      playerId: a.playerId,
      side: "buy",
      commodity: "fuel",
      units: 10,
      config: DEFAULT_DIPLOMACY_CONFIG,
      market: DEFAULT_MARKET_CATALOG,
      shipCatalog: DEFAULT_SHIP_CATALOG,
    });
    expect(buy.total).toBe(buy.unitPrice * 10);
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const lots = await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship!.id));
    expect(lots).toEqual([expect.objectContaining({ commodity: "fuel", units: 10 })]);
    expect((buy.player.standing as Record<string, number>).guild).toBe(1);
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).toEqual([]);
  });

  it("robbery is gated to deep criminals; success loots the tier purse and the trader flees", async () => {
    const w = await diplomacyWorld();
    const lawful = await enroll(w.id, 0);
    await plantPending(w.id, lawful.playerId, "TRADER", 4);
    await expect(
      robTrader(db, { playerId: lawful.playerId, config: DEFAULT_DIPLOMACY_CONFIG, rng: () => 0 })
    ).rejects.toMatchObject({ code: "ALIGNMENT_GATE" });

    const rogue = await enroll(w.id, -600);
    const npc = await plantPending(w.id, rogue.playerId, "TRADER", 4);
    const heist = await robTrader(db, { playerId: rogue.playerId, config: DEFAULT_DIPLOMACY_CONFIG, rng: () => 0 });
    expect(heist).toMatchObject({ success: true, loot: 25_000 }); // tier 4 purse
    expect(heist.player.alignment).toBe(-602);
    const [fled] = await db.select().from(npcs).where(eq(npcs.id, npc.id));
    expect(fled!.alive).toBe(false);
  });
});

describe("patrol scans + bribes", () => {
  it("clean scan earns +2 and clears; dirty scan seizes contraband at −5", async () => {
    const w = await diplomacyWorld();
    const clean = await enroll(w.id, 100);
    await plantPending(w.id, clean.playerId, "PATROL");
    const okScan = await submitToScan(db, { playerId: clean.playerId, config: DEFAULT_DIPLOMACY_CONFIG });
    expect(okScan.clean).toBe(true);
    expect(okScan.player.alignment).toBe(102);
    expect(okScan.alignmentDelta).toBe(DEFAULT_DIPLOMACY_CONFIG.alignCleanScan);

    const mule = await enroll(w.id, 0);
    const [muleShip] = await db.select().from(ships).where(and(eq(ships.playerId, mule.playerId), eq(ships.active, true)));
    await db.insert(shipCargo).values({ shipId: muleShip!.id, commodity: "black_tech", units: 5, contraband: true });
    await plantPending(w.id, mule.playerId, "PATROL");
    const busted = await submitToScan(db, { playerId: mule.playerId, config: DEFAULT_DIPLOMACY_CONFIG });
    expect(busted.clean).toBe(false);
    expect(busted.player.alignment).toBe(-5);
    expect(busted.alignmentDelta).toBe(-5);
    expect(await db.select().from(shipCargo).where(eq(shipCargo.shipId, muleShip!.id))).toEqual([]);
  });

  it("failed patrol bribe fines 2000 and leaves the patrol waiting", async () => {
    const w = await diplomacyWorld();
    const a = await enroll(w.id, 0);
    await plantPending(w.id, a.playerId, "PATROL");
    const fail = await bribePatrol(db, { playerId: a.playerId, config: DEFAULT_DIPLOMACY_CONFIG, rng: () => 0.99 });
    expect(fail).toMatchObject({ success: false, fine: 2_000 });
    expect((await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).length).toBe(1);

    const ok = await bribePatrol(db, { playerId: a.playerId, config: DEFAULT_DIPLOMACY_CONFIG, rng: () => 0 });
    expect(ok.success).toBe(true);
    expect(await db.select().from(pendingCombat).where(eq(pendingCombat.playerId, a.playerId))).toEqual([]);
  });
});
