/**
 * Mercenaries & trader interactions — spec §8 invariants over real Postgres.
 *
 * The two that matter most:
 *  - §8.1 the PvP firewall: a contract must not move a PvP fight by one bit.
 *  - §8.5 rob atomicity: alignment, standing, Guild and heat land together.
 *
 * Neither `mercenaries` nor `trader_interactions` is seeded anywhere on
 * purpose — the loaders fall back to the shipped defaults, which is what lets
 * LIVE galaxies get this feature with no console paste. This suite never
 * seeds them either, so that fallback is under test on every run.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bounties,
  combatLogs,
  createDb,
  galaxies,
  mercContracts,
  npcs,
  outboxEvents,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedBountyConfig,
  seedFactionConfig,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedProgressionConfig,
  seedRolesConfig,
  seedShipCatalog,
  seedSmugglingConfig,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_MERCENARIES_CONFIG,
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_TRADER_INTERACTIONS_CONFIG,
  contrabandBuyPrice,
  gateFor,
  initialPortStock,
  seededRng,
  standardAnchors,
} from "@bbs/domain";
import { processMercWages } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { initiateCombat } from "../repos/combat.js";
import { robTrader, traderManifest, type TraderContext } from "../repos/npcTraders.js";
import {
  getBountyConfig,
  getFactionConfig,
  getMarketCatalog,
  getMercenariesConfig,
  getNpcTables,
  getProgressionConfig,
  getRolesConfig,
  getShipCatalog,
  getSmugglingConfig,
  getTraderInteractionsConfig,
} from "../repos/config.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const MERCS = DEFAULT_MERCENARIES_CONFIG;
const TRADERS = DEFAULT_TRADER_INTERACTIONS_CONFIG;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Sector 0 fed_core + stardock, 2 pirate port, 3 inner (heat), 4 outer_rim (lawless). */
const REGION_OF: Record<number, "fed_core" | "middle" | "inner" | "outer_rim"> = {
  0: "fed_core",
  1: "middle",
  2: "middle",
  3: "inner",
  4: "outer_rim",
  5: "middle",
};

async function world() {
  const id = `mt-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 6, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    [0, 1, 2, 3, 4, 5].map((n) => ({
      galaxyId: id,
      number: n,
      gridX: n,
      gridY: 0,
      region: REGION_OF[n]!,
      territory: n === 0 ? ("federation" as const) : ("unincorporated" as const),
    }))
  );
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 2), ...both(2, 3), ...both(3, 4), ...both(4, 5)]);

  const mkPort = async (archetypeKey: string, sector: number) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: sector, name: `${archetypeKey}-${sector}`, archetype: archetypeKey })
      .returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  };
  await mkPort("stardock", 0);
  await mkPort("pirate", 2);
  await mkPort("agri", 5); // no tavern anywhere near it
  return id;
}

async function enroll(galaxyId: string, opts: { sector?: number; alignment?: number; credits?: number; xp?: number } = {}) {
  const uid = `mt-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Mt ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({
      xp: opts.xp ?? 250_000,
      level: opts.xp === undefined ? 50 : 1,
      credits: opts.credits ?? 500_000,
      sectorNumber: opts.sector ?? 0,
      alignment: opts.alignment ?? 0,
      standing: {},
      stats: {},
      turns: 200,
    })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function spawnTrader(galaxyId: string, sector: number, tier = 2, named = false) {
  const [npc] = await db
    .insert(npcs)
    .values({
      galaxyId,
      name: named ? "Ondrea Vask" : `Cargo Hauler ${randomUUID().slice(0, 4)}`,
      npcType: "TRADER",
      tier,
      sectorNumber: sector,
      stats: { fighters: 20, shields: 30, torps: 2 },
      named,
      ...(named ? { title: "the Cargo Baroness" } : {}),
    })
    .returning();
  return npc!;
}

async function traderCtx(galaxyId: string): Promise<TraderContext> {
  const [config, market, smuggling, factions, shipCatalog] = await Promise.all([
    getTraderInteractionsConfig(db, galaxyId),
    getMarketCatalog(db, galaxyId),
    getSmugglingConfig(db, galaxyId),
    getFactionConfig(db, galaxyId),
    getShipCatalog(db, galaxyId),
  ]);
  return { config, market, contraband: smuggling.contraband, factions, shipCatalog };
}

async function robInputs(galaxyId: string) {
  const [ctx, roles, mercs, progression, bounty, npcTables] = await Promise.all([
    traderCtx(galaxyId),
    getRolesConfig(db, galaxyId),
    getMercenariesConfig(db, galaxyId),
    getProgressionConfig(db, galaxyId),
    getBountyConfig(db, galaxyId),
    getNpcTables(db, galaxyId),
  ]);
  return { ctx, roles, mercs, progression, bounty, npcTables };
}

/** First mulberry32 draw for a seed — how the yield/resist branch is chosen. */
const firstDraw = (seed: number) => seededRng(seed)();
function seedWhere(predicate: (draw: number) => boolean): number {
  for (let seed = 1; seed < 200_000; seed++) if (predicate(firstDraw(seed))) return seed;
  throw new Error("no seed found");
}
/** rng() < yieldChance ⇒ they hand it over. A tiny first draw always yields. */
const YIELD_SEED = seedWhere((d) => d < 0.01);
/** A first draw above the 0.90 ceiling can never yield. */
const RESIST_SEED = seedWhere((d) => d > 0.95);

async function playerRow(id: string) {
  const [row] = await db.select().from(players).where(eq(players.id, id));
  return row!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "mt-tests");
  await seedShipCatalog(db, "mt-tests");
  await seedOrdnanceCatalog(db, "mt-tests");
  await seedNpcTables(db, "mt-tests");
  await seedProgressionConfig(db, "mt-tests");
  await seedFactionConfig(db, "mt-tests");
  await seedRolesConfig(db, "mt-tests");
  await seedBountyConfig(db, "mt-tests");
  await seedSmugglingConfig(db, "mt-tests");
  // NOTE: mercenaries / trader_interactions are deliberately NOT seeded.
});

// ---------------------------------------------------------------------------
// §2 the retinue contract
// ---------------------------------------------------------------------------

describe("mercs.* — hiring the retinue (§2.1/§2.2)", () => {
  it("loads its config with no game_config row at all (live galaxies need no paste)", async () => {
    const id = await world();
    expect(await getMercenariesConfig(db, id)).toEqual(MERCS);
    expect(await getTraderInteractionsConfig(db, id)).toEqual(TRADERS);
  });

  it("offers nothing where nobody is recruiting", async () => {
    const id = await world();
    const { caller } = await enroll(id, { sector: 5 }); // agri port only
    const status = await caller.mercs.status();
    expect(status.line).toBeNull();
    expect(status.offers).toEqual([]);
    expect(status.contract).toBeNull();
  });

  it("signs the Federation line at a stardock and charges exactly the fee", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 0, credits: 50_000 });
    const status = await caller.mercs.status();
    expect(status.line).toEqual({ faction: "federation", name: "Federation Auxiliary" });
    expect(status.offers.map((o) => o.name)).toEqual(["Marine Escort", "Marine Veterans", "Fleet Irregulars"]);

    const hired = await caller.mercs.hire({ tierKey: "escort_wing" });
    expect(hired.fee).toBe(2_000);
    expect(hired.contract).toMatchObject({ tierKey: "escort_wing", faction: "federation", name: "Marine Escort", bonus: 0.04 });
    expect((await playerRow(playerId)).credits).toBe(48_000);
    // Hiring is a port service: it costs credits, never turns (§2.1).
    expect((await playerRow(playerId)).turns).toBe(200);
  });

  it("signs Cutthroats at a pirate port with the mirrored numbers", async () => {
    const id = await world();
    const { caller } = await enroll(id, { sector: 2 });
    const status = await caller.mercs.status();
    expect(status.line).toEqual({ faction: "pirate", name: "Cutthroat Company" });
    const hired = await caller.mercs.hire({ tierKey: "escort_wing" });
    expect(hired.contract).toMatchObject({ faction: "pirate", name: "Hired Guns", bonus: 0.04 });
    // Stat mirror: the pirate line's bonus is the Federation line's bonus.
    expect(hired.contract!.bonus).toBe(MERCS.tiers[0]!.bonus);
    expect(hired.fee).toBe(MERCS.tiers[0]!.hireFee);
  });

  it("closes the door at ±300 alignment (§2.2)", async () => {
    const id = await world();
    const { caller } = await enroll(id, { sector: 0, alignment: -400 });
    const status = await caller.mercs.status();
    expect(status.offers).toEqual([]);
    expect(status.blockedReason).toContain("Federation Auxiliary");
    await expect(caller.mercs.hire({ tierKey: "escort_wing" })).rejects.toThrow(/reputation/);
  });

  it("enforces the tier level gates server-side", async () => {
    const id = await world();
    const { caller } = await enroll(id, { sector: 0, xp: 0 });
    const status = await caller.mercs.status();
    expect(status.offers.map((o) => o.meetsLevel)).toEqual([false, false, false]);
    await expect(caller.mercs.hire({ tierKey: "elite_wing" })).rejects.toThrow(/Requires level 22/);
  });

  it("refuses a tier the wallet cannot cover", async () => {
    const id = await world();
    const { caller } = await enroll(id, { sector: 0, credits: 100 });
    await expect(caller.mercs.hire({ tierKey: "escort_wing" })).rejects.toThrow(/2000 credits/);
  });

  it("re-hiring REPLACES with no refund, and dismiss files a private note", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 0, credits: 100_000 });
    await caller.mercs.hire({ tierKey: "escort_wing" });
    const upgraded = await caller.mercs.hire({ tierKey: "elite_wing" });
    expect(upgraded.contract!.tierKey).toBe("elite_wing");
    expect(upgraded.contract!.ticksPaid).toBe(0); // the clock restarts
    expect((await playerRow(playerId)).credits).toBe(100_000 - 2_000 - 25_000); // no refund
    expect(await db.select().from(mercContracts).where(eq(mercContracts.playerId, playerId))).toHaveLength(1);

    await caller.mercs.dismiss();
    expect(await db.select().from(mercContracts).where(eq(mercContracts.playerId, playerId))).toHaveLength(0);
    const notes = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, playerId), eq(outboxEvents.eventType, "MercsDeserted")));
    expect(notes).toHaveLength(1);
    expect((notes[0]!.payload as { reason: string }).reason).toBe("dismissed");
    await expect(caller.mercs.dismiss()).rejects.toThrow(/no retinue/i);
  });
});

// ---------------------------------------------------------------------------
// §2.3 wages, desertion, the hard cap
// ---------------------------------------------------------------------------

describe("processMercWages — the 4h wage tick (§8.3)", () => {
  it("collects from the WALLET and advances the counter", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 0, credits: 100_000 });
    await caller.mercs.hire({ tierKey: "veteran_wing" }); // 8,000 fee, 750/tick
    const afterHire = (await playerRow(playerId)).credits;

    const out = await processMercWages(db, id, MERCS);
    expect(out).toMatchObject({ paid: 1, deserted: 0, expired: 0, credits: 750 });
    expect((await playerRow(playerId)).credits).toBe(afterHire - 750);
    const [contract] = await db.select().from(mercContracts).where(eq(mercContracts.playerId, playerId));
    expect(contract!.ticksPaid).toBe(1);
    expect(contract!.lastPaidAt).not.toBeNull();
  });

  it("never touches the bank — an unpayable tick deserts instead", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 0, credits: 30_000 });
    await caller.mercs.hire({ tierKey: "elite_wing" }); // 25,000 fee, 2,000/tick
    // Wallet is short but the BANK is flush: mercs don't take IOUs.
    await db.update(players).set({ credits: 100, bankCredits: 1_000_000 }).where(eq(players.id, playerId));

    const out = await processMercWages(db, id, MERCS);
    expect(out).toMatchObject({ paid: 0, deserted: 1, expired: 0, credits: 0 });
    const after = await playerRow(playerId);
    expect(after.credits).toBe(100); // nothing taken on a desertion
    expect(after.bankCredits).toBe(1_000_000); // the bank is never reachable
    expect(await db.select().from(mercContracts).where(eq(mercContracts.playerId, playerId))).toHaveLength(0);
    const notes = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, playerId), eq(outboxEvents.eventType, "MercsDeserted")));
    expect((notes.at(-1)!.payload as { reason: string }).reason).toBe("unpaid");
  });

  it("expires at maxContractTicks even on an infinite wallet (§2.3 hard cap)", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 0, credits: 10_000_000 });
    await caller.mercs.hire({ tierKey: "escort_wing" });
    for (let tick = 1; tick < MERCS.maxContractTicks; tick++) {
      const out = await processMercWages(db, id, MERCS);
      expect(out.expired).toBe(0);
      expect(out.paid).toBe(1);
    }
    const last = await processMercWages(db, id, MERCS);
    expect(last).toMatchObject({ paid: 1, expired: 1, deserted: 0 }); // the last tick still gets paid
    expect(await db.select().from(mercContracts).where(eq(mercContracts.playerId, playerId))).toHaveLength(0);
    const notes = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, playerId), eq(outboxEvents.eventType, "MercsDeserted")));
    expect((notes.at(-1)!.payload as { reason: string }).reason).toBe("expired");
  });
});

// ---------------------------------------------------------------------------
// §8.1/§8.2 the PvP firewall and the PvE arithmetic
// ---------------------------------------------------------------------------

describe("the retinue in combat", () => {
  /** Two clones of the same fight; only the contract differs. */
  async function pveWinProbability(withContract: boolean): Promise<number> {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 0, credits: 1_000_000 });
    if (withContract) await caller.mercs.hire({ tierKey: "elite_wing" });
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, playerId));
    await db.update(ships).set({ fighters: 80, shields: 60, torps: 10 }).where(eq(ships.playerId, playerId));
    const npc = await spawnTrader(id, 1);
    const outcome = await initiateCombat(db, {
      playerId,
      target: { kind: "npc", npcId: npc.id },
      allowRetreat: false,
      shipCatalog: await getShipCatalog(db, id),
      market: await getMarketCatalog(db, id),
      seed: 24_680,
    });
    return outcome.result.calculations.winProbability;
  }

  it("§8.2 raises PvE odds by the tier bonus", async () => {
    const bare = await pveWinProbability(false);
    const escorted = await pveWinProbability(true);
    expect(escorted).toBeGreaterThan(bare);
  });

  it("§8.1 leaves PvP bit-identical with and without a contract, at EVERY tier", async () => {
    async function pvp(tierKey: string | null): Promise<number> {
      const id = await world();
      const attacker = await enroll(id, { sector: 0, credits: 1_000_000 });
      if (tierKey) await attacker.caller.mercs.hire({ tierKey });
      const defender = await enroll(id, { sector: 1 });
      await db.update(players).set({ sectorNumber: 1, pvpImmuneUntil: null }).where(eq(players.id, attacker.playerId));
      await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, defender.playerId));
      await db.update(ships).set({ fighters: 80, shields: 60, torps: 10 }).where(eq(ships.playerId, attacker.playerId));
      await db.update(ships).set({ fighters: 70, shields: 55, torps: 8 }).where(eq(ships.playerId, defender.playerId));
      const outcome = await initiateCombat(db, {
        playerId: attacker.playerId,
        target: { kind: "player", playerId: defender.playerId },
        allowRetreat: false,
        shipCatalog: await getShipCatalog(db, id),
        market: await getMarketCatalog(db, id),
        seed: 13_579,
      });
      return outcome.result.calculations.winProbability;
    }
    const baseline = await pvp(null);
    for (const tier of MERCS.tiers) {
      expect(await pvp(tier.key)).toBe(baseline);
    }
  });

  it("§2.3 deserts on a PvE loss", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 0, credits: 1_000_000 });
    await caller.mercs.hire({ tierKey: "escort_wing" });
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, playerId));
    // A paper ship against a tier-5 wall: the loss is not in doubt.
    await db.update(ships).set({ fighters: 0, shields: 1, torps: 0 }).where(eq(ships.playerId, playerId));
    const [boss] = await db
      .insert(npcs)
      .values({
        galaxyId: id,
        name: "Wall",
        npcType: "PIRATE",
        tier: 5,
        sectorNumber: 1,
        stats: { fighters: 5_000, shields: 5_000, torps: 900 },
      })
      .returning();
    const outcome = await initiateCombat(db, {
      playerId,
      target: { kind: "npc", npcId: boss!.id },
      allowRetreat: false,
      shipCatalog: await getShipCatalog(db, id),
      market: await getMarketCatalog(db, id),
      seed: 555,
    });
    expect(outcome.result.winner).toBe("defender");
    expect(await db.select().from(mercContracts).where(eq(mercContracts.playerId, playerId))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// §4 TRADE
// ---------------------------------------------------------------------------

describe("npc.traderManifest / npc.trade (§4)", () => {
  it("§8.6 prices derive from the market catalog anchors — no constant mirror", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 1 });
    const npc = await spawnTrader(id, 1);
    const manifest = await caller.npc.traderManifest({ npcId: npc.id });
    const anchors = standardAnchors(await getMarketCatalog(db, id));
    for (const row of manifest.rows.filter((r) => !r.contraband)) {
      const anchor = anchors[row.key]!.anchorBuy;
      expect(row.buyUnitPrice).toBe(Math.round(anchor * TRADERS.buyMarkup));
      expect(row.sellUnitPrice).toBe(Math.round(anchor * TRADERS.sellDiscount));
    }
    expect(manifest.transactionsRemaining).toBe(TRADERS.maxTransactionsPerNpc);
    expect(manifest.robYieldChance).toBeGreaterThan(0);
    void playerId;
  });

  it("pays Guild standing, the trader role stat and XP through the one path (§4.3)", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 1 });
    const npc = await spawnTrader(id, 1, 3);
    const before = await playerRow(playerId);
    const result = await caller.npc.trade({ npcId: npc.id, side: "buy", commodity: "fuel", units: 3 });

    expect(result.total).toBe(result.unitPrice * 3);
    const after = await playerRow(playerId);
    expect(after.credits).toBe(before.credits - result.total);
    expect(after.turns).toBe(before.turns - 1); // §4.1: 1 turn per transaction
    expect((after.stats as Record<string, number>).tradesCompleted).toBe(1);
    expect((after.standing as Record<string, number>).guild).toBe(1);
    expect(after.xp).toBeGreaterThanOrEqual(before.xp);

    const [lot] = await db
      .select()
      .from(shipCargo)
      .innerJoin(ships, eq(ships.id, shipCargo.shipId))
      .where(and(eq(ships.playerId, playerId), eq(shipCargo.commodity, "fuel")));
    expect(lot!.ship_cargo.units).toBeGreaterThanOrEqual(3);
    expect(lot!.ship_cargo.contraband).toBe(false);
    expect(result.transactionsRemaining).toBe(TRADERS.maxTransactionsPerNpc - 1);
  });

  it("§8.6 rejects the 4th deal with the same trader", async () => {
    const id = await world();
    const { caller } = await enroll(id, { sector: 1 });
    const npc = await spawnTrader(id, 1, 3);
    for (let i = 0; i < TRADERS.maxTransactionsPerNpc; i++) {
      await caller.npc.trade({ npcId: npc.id, side: "buy", commodity: "fuel", units: 1 });
    }
    await expect(caller.npc.trade({ npcId: npc.id, side: "buy", commodity: "fuel", units: 1 })).rejects.toThrow(/only deal 3/);
  });

  it("emits NO feed row — routine commerce is not a story (§4.3)", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 1 });
    const npc = await spawnTrader(id, 1, 2);
    await caller.npc.trade({ npcId: npc.id, side: "buy", commodity: "fuel", units: 1 });
    const rows = await db.select().from(outboxEvents).where(eq(outboxEvents.playerId, playerId));
    expect(rows.filter((r) => r.eventType.startsWith("Npc") || r.eventType.startsWith("Trader"))).toEqual([]);
  });

  it("§8.7 traders never buy contraband back, and the level-3 gate holds on the buy", async () => {
    const id = await world();
    const ctx = await traderCtx(id);
    // Find a rim trader whose seeded manifest carries product.
    const { caller, playerId } = await enroll(id, { sector: 4 }); // outer_rim: 0.35 carry
    let npc = await spawnTrader(id, 4, 3);
    let manifest = await traderManifest(db, {
      playerId,
      npcId: npc.id,
      ctx,
      roles: await getRolesConfig(db, id),
      mercs: await getMercenariesConfig(db, id),
    });
    for (let attempt = 0; attempt < 40 && !manifest.rows.some((r) => r.contraband); attempt++) {
      npc = await spawnTrader(id, 4, 3);
      manifest = await traderManifest(db, {
        playerId,
        npcId: npc.id,
        ctx,
        roles: await getRolesConfig(db, id),
        mercs: await getMercenariesConfig(db, id),
      });
    }
    const hot = manifest.rows.find((r) => r.contraband)!;
    expect(hot).toBeDefined();
    expect(hot.sellUnitPrice).toBeNull(); // fences keep the sell-side monopoly
    const catalogRow = ctx.contraband.rows.find((r) => r.key === hot.key)!;
    // Market-priced shelf off the `standard` anchor × the trader premium (ruling 2026-09-22).
    const shelf = contrabandBuyPrice(standardAnchors(await getMarketCatalog(db, id))[catalogRow.mapsTo]!.anchorBuy, catalogRow);
    expect(hot.buyUnitPrice).toBe(Math.round(shelf * TRADERS.contraband.priceMultiplier));

    await expect(caller.npc.trade({ npcId: npc.id, side: "sell", commodity: hot.key, units: 1 })).rejects.toThrow(/will not touch/);

    // The contraband career door: the same gate the fence uses. Read from the
    // config — the ladder is re-tuned per season (100-ladder, 2026-08-15).
    const blackMarketGate = gateFor(DEFAULT_PROGRESSION_CONFIG, "action", "blackmarket_buy");
    await db.update(players).set({ xp: 0, level: 1 }).where(eq(players.id, playerId));
    await expect(caller.npc.trade({ npcId: npc.id, side: "buy", commodity: hot.key, units: 1 })).rejects.toThrow(
      new RegExp(`Requires level ${blackMarketGate}`)
    );

    // Cleared gate: the lot lands FLAGGED and never merges with clean cargo.
    await db.update(players).set({ xp: 250_000, level: 50 }).where(eq(players.id, playerId));
    await caller.npc.trade({ npcId: npc.id, side: "buy", commodity: hot.key, units: 1 });
    const lots = await db
      .select()
      .from(shipCargo)
      .innerJoin(ships, eq(ships.id, shipCargo.shipId))
      .where(and(eq(ships.playerId, playerId), eq(shipCargo.commodity, hot.key)));
    expect(lots).toHaveLength(1);
    expect(lots[0]!.ship_cargo.contraband).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// §5 ROB
// ---------------------------------------------------------------------------

describe("npc.rob (§5)", () => {
  it("yields without a shot on a low roll, despawns the trader and pays loot", async () => {
    const id = await world();
    const { playerId } = await enroll(id, { sector: 3 });
    const npc = await spawnTrader(id, 2);
    await db.update(npcs).set({ sectorNumber: 3 }).where(eq(npcs.id, npc.id));
    const before = await playerRow(playerId);

    const result = await robTrader(db, { playerId, npcId: npc.id, ...(await robInputs(id)), seed: YIELD_SEED });
    expect(result.yielded).toBe(true);
    expect(result.combat).toBeNull();
    expect(result.lootCredits).toBeGreaterThan(0);
    const after = await playerRow(playerId);
    expect(after.credits).toBe(before.credits + result.lootCredits);
    expect(after.turns).toBe(before.turns - 1);
    const [dead] = await db.select().from(npcs).where(eq(npcs.id, npc.id));
    expect(dead!.alive).toBe(false);
    // A yield is not a resolver win: no combat log, no kill counter.
    expect(await db.select().from(combatLogs).where(eq(combatLogs.npcId, npc.id))).toHaveLength(0);
  });

  it("§8.5 moves alignment, pirate standing, Guild standing and heat in ONE transaction", async () => {
    const id = await world();
    const { playerId } = await enroll(id, { sector: 3 }); // inner = a heat region
    await db.update(players).set({ alignment: 100, standing: { guild: 40, pirate: 5 } }).where(eq(players.id, playerId));
    const npc = await spawnTrader(id, 3, 3);

    const result = await robTrader(db, { playerId, npcId: npc.id, ...(await robInputs(id)), seed: YIELD_SEED });
    const after = await playerRow(playerId);
    expect(after.alignment).toBe(90); // −10, through the clamped write path
    expect((after.standing as Record<string, number>).pirate).toBe(5 + 5 * 3); // +5 × tier
    expect((after.standing as Record<string, number>).guild).toBe(15); // −25
    expect((after.stats as Record<string, number>).traderRobberies).toBe(1);
    expect(result.consequences).toMatchObject({ alignmentDelta: -10, pirateStandingGain: 15, guildStandingLoss: 25, wanted: true });
    expect(after.xp).toBeGreaterThan(0);
  });

  it("floors Guild standing at 0 rather than going negative", async () => {
    const id = await world();
    const { playerId } = await enroll(id, { sector: 3 });
    await db.update(players).set({ standing: { guild: 10 } }).where(eq(players.id, playerId));
    const npc = await spawnTrader(id, 3, 1);
    await robTrader(db, { playerId, npcId: npc.id, ...(await robInputs(id)), seed: YIELD_SEED });
    expect(((await playerRow(playerId)).standing as Record<string, number>).guild).toBe(0);
  });

  it("§5.3 feeds the √-stacking Federation bounty in the lanes — and not in the deep", async () => {
    const id = await world();

    // Lane robbery ⇒ WANTED.
    const lawful = await enroll(id, { sector: 3 });
    const npcA = await spawnTrader(id, 3);
    await db.update(npcs).set({ sectorNumber: 3 }).where(eq(npcs.id, npcA.id));
    const first = await robTrader(db, { playerId: lawful.playerId, npcId: npcA.id, ...(await robInputs(id)), seed: YIELD_SEED });
    expect(first.consequences.wanted).toBe(true);
    const [posted] = await db
      .select()
      .from(bounties)
      .where(and(eq(bounties.targetPlayerId, lawful.playerId), eq(bounties.source, "federation")));
    expect(posted!.status).toBe("active");
    expect(posted!.expiresAt).toBeNull(); // faction heat never expires
    expect(posted!.amount).toBe(first.consequences.bountyAmount);

    // It STACKS with patrol kills through the same counter set: a second
    // robbery raises the head price (√2 > √1).
    const npcB = await spawnTrader(id, 3);
    await db.update(npcs).set({ sectorNumber: 3 }).where(eq(npcs.id, npcB.id));
    const second = await robTrader(db, { playerId: lawful.playerId, npcId: npcB.id, ...(await robInputs(id)), seed: YIELD_SEED });
    expect(second.consequences.bountyAmount).toBeGreaterThan(first.consequences.bountyAmount);
    expect(((await playerRow(lawful.playerId)).stats as Record<string, number>).traderRobberies).toBe(2);

    // The board carries ONE federation row, re-priced — not a second bounty
    // (the generalized factionKills + traderRobberies counter, not a new one).
    expect(
      await db
        .select()
        .from(bounties)
        .where(and(eq(bounties.targetPlayerId, lawful.playerId), eq(bounties.source, "federation")))
    ).toHaveLength(1);

    // Deep-space robbery ⇒ no heat at all (the region gradient: the deep is lawless).
    const pirate = await enroll(id, { sector: 4 });
    const npcC = await spawnTrader(id, 3);
    await db.update(npcs).set({ sectorNumber: 4 }).where(eq(npcs.id, npcC.id));
    const deep = await robTrader(db, { playerId: pirate.playerId, npcId: npcC.id, ...(await robInputs(id)), seed: YIELD_SEED });
    expect(deep.consequences.wanted).toBe(false);
    expect(deep.consequences.bountyAmount).toBe(0);
    expect(
      await db.select().from(bounties).where(eq(bounties.targetPlayerId, pirate.playerId))
    ).toHaveLength(0);
    expect(((await playerRow(pirate.playerId)).stats as Record<string, number>).traderRobberies ?? 0).toBe(0);
  });

  it("resists into real combat — and a loss costs the retinue (§2.3/§5.1)", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 0, credits: 1_000_000 });
    await caller.mercs.hire({ tierKey: "escort_wing" });
    await db.update(players).set({ sectorNumber: 3 }).where(eq(players.id, playerId));
    await db.update(ships).set({ fighters: 0, shields: 1, torps: 0 }).where(eq(ships.playerId, playerId));
    const npc = await spawnTrader(id, 3);
    await db.update(npcs).set({ sectorNumber: 3, stats: { fighters: 900, shields: 900, torps: 200 } }).where(eq(npcs.id, npc.id));

    const result = await robTrader(db, { playerId, npcId: npc.id, ...(await robInputs(id)), seed: RESIST_SEED });
    expect(result.yielded).toBe(false);
    expect(result.combat).not.toBeNull();
    expect(result.combat!.winner).toBe("defender");
    expect(result.lootCredits).toBe(0);
    // The consequences still land — you drew the gun.
    expect((await playerRow(playerId)).alignment).toBe(-10);
    expect(result.mercsDeserted).toBe(true);
    expect(await db.select().from(mercContracts).where(eq(mercContracts.playerId, playerId))).toHaveLength(0);
    // A resisted robbery IS a resolver fight: it leaves a replayable log.
    expect(await db.select().from(combatLogs).where(eq(combatLogs.npcId, npc.id))).toHaveLength(1);
  });

  it("§8.8 gates rob on immunity while TRADE stays legal", async () => {
    const id = await world();
    const { caller, playerId } = await enroll(id, { sector: 3 });
    const npc = await spawnTrader(id, 2);
    await db.update(npcs).set({ sectorNumber: 3 }).where(eq(npcs.id, npc.id));
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() + 120_000) })
      .where(eq(players.id, playerId));

    await expect(caller.npc.rob({ npcId: npc.id })).rejects.toThrow(/immunity/i);
    // Parley is not combat.
    const trade = await caller.npc.trade({ npcId: npc.id, side: "buy", commodity: "fuel", units: 1 });
    expect(trade.units).toBe(1);
  });

  it("§6 robbing a merchant prince is public news and doubles the heat", async () => {
    const id = await world();
    const { playerId } = await enroll(id, { sector: 3 });
    const prince = await spawnTrader(id, 3, 4, true);

    const result = await robTrader(db, { playerId, npcId: prince.id, ...(await robInputs(id)), seed: YIELD_SEED });
    expect(result.yielded).toBe(true);
    expect(((await playerRow(playerId)).stats as Record<string, number>).traderRobberies).toBe(2); // ×2
    const [news] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, id), eq(outboxEvents.eventType, "NamedNpcRobbed")));
    expect(news).toBeDefined();
    expect(news!.playerId).toBeNull(); // playerId null = the public lane
    expect((news!.payload as { name: string }).name).toBe("Ondrea Vask");
  });

  it("refuses non-traders and out-of-sector targets", async () => {
    const id = await world();
    const { caller } = await enroll(id, { sector: 1 });
    const [pirate] = await db
      .insert(npcs)
      .values({ galaxyId: id, name: "Raider", npcType: "PIRATE", tier: 2, sectorNumber: 1, stats: { fighters: 10, shields: 10, torps: 1 } })
      .returning();
    await expect(caller.npc.rob({ npcId: pirate!.id })).rejects.toThrow(/not a trader/i);
    const far = await spawnTrader(id, 5);
    await expect(caller.npc.rob({ npcId: far.id })).rejects.toThrow(/not in this sector/i);
  });
});
