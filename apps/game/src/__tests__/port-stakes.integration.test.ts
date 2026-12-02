/**
 * #364 lawful port stake ("silent partner") over real Postgres: a lawful
 * captain buys a stake (price burned — sink `port_stake`), draws its share of
 * the 4h levy (faucet `port_stake_dividend`, carved OUT of the holder's
 * levy), and loses it to a pirate-side capture or a raze;
 * a lawful capture keeps it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  corpLedger,
  corps,
  creditLedgerDaily,
  galaxies,
  outboxEvents,
  players,
  ports,
  portStakes,
  portStock,
  seasons,
  sectors,
  seedCaptureConfig,
  seedMarketConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SHIP_CATALOG,
  initialPortStock,
  portLevyPerTick,
  portStakeDividend,
  portStakePrice,
  seededRng,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { attackPort, processPortUpkeep } from "../repos/capture.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const C = DEFAULT_CAPTURE_CONFIG;
const LAWFUL = 500;
const PIRATE = -500;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `w2st-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Stake Port", archetype: "standard" }).returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id, port: port! };
}

async function enroll(galaxyId: string, alignment: number, credits = 2_000_000) {
  const uid = `w2st-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `St ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits, alignment }).where(eq(players.id, player.id));
  await db
    .update(ships)
    .set({ fighters: 5_000, shields: 5_000, torps: 500 })
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)));
  return { uid, caller, playerId: player.id };
}

async function breakGarrison(portId: string, playerId: string, alignment: number) {
  const base = Date.now();
  for (let i = 0; i < 20; i++) {
    const r = await attackPort(db, {
      playerId,
      portId,
      config: C,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: seededRng(i + 10),
      now: new Date(base + i * (C.attackCooldownMs + 1000)),
    });
    if (r.capturable) {
      // Sieges nudge alignment — put the captor back where the test wants them.
      await db.update(players).set({ alignment }).where(eq(players.id, playerId));
      return r;
    }
    if (!r.won) await db.update(ships).set({ fighters: 5000, shields: 5000, hull: 5000 }).where(eq(ships.playerId, playerId));
  }
  throw new Error("garrison never broke");
}

async function stockValue(portId: string): Promise<number> {
  const rows = await db.select().from(portStock).where(eq(portStock.portId, portId));
  return rows.reduce((s, r) => s + r.stock * r.anchorBuy, 0);
}

async function credits(playerId: string): Promise<number> {
  const [p] = await db.select({ c: players.credits }).from(players).where(eq(players.id, playerId));
  return p!.c;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "w2st-tests");
  await seedShipCatalog(db, "w2st-tests");
  await seedCaptureConfig(db, "w2st-tests");
});

describe("#364 buying a stake", () => {
  it("a lawful captain buys in: price burned, quote + My stakes reflect it; a neutral captain can't", async () => {
    const w = await world();
    const fed = await enroll(w.id, LAWFUL);
    const nobody = await enroll(w.id, 0);
    const sv = await stockValue(w.port.id);
    const price = portStakePrice(C, sv);

    const quote = await fed.caller.capture.stakeQuote({ portId: w.port.id });
    expect(quote.block).toBeNull();
    expect(quote.price).toBe(price);
    expect(quote.dividendPerTick).toBe(portStakeDividend(portLevyPerTick(C, sv), C.stakeLevyShare));
    expect(quote.dividendPerDay).toBe(quote.dividendPerTick * 6);

    const before = await credits(fed.playerId);
    const r = await fed.caller.capture.buyStake({ portId: w.port.id });
    expect(r.price).toBe(price);
    expect(await credits(fed.playerId)).toBe(before - price);
    const ledger = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, w.id));
    expect(ledger.find((x) => x.category === "port_stake")).toMatchObject({ kind: "sink", amount: price });

    const again = await fed.caller.capture.stakeQuote({ portId: w.port.id });
    expect(again.block).toBe("ALREADY_STAKED");
    expect(again.myStake?.price).toBe(price);
    await expect(fed.caller.capture.buyStake({ portId: w.port.id })).rejects.toThrow(/already hold a stake/);

    const nq = await nobody.caller.capture.stakeQuote({ portId: w.port.id });
    expect(nq.block).toBe("NOT_LAWFUL");
    expect(nq.lawful).toBe(false);
    await expect(nobody.caller.capture.buyStake({ portId: w.port.id })).rejects.toThrow(/lawful/);
  });

  it("the per-port cap holds", async () => {
    const w = await world();
    const buyers = [];
    for (let i = 0; i < C.maxStakesPerPort + 1; i++) buyers.push(await enroll(w.id, LAWFUL));
    for (const b of buyers.slice(0, C.maxStakesPerPort)) await b.caller.capture.buyStake({ portId: w.port.id });
    const last = buyers[C.maxStakesPerPort]!;
    expect((await last.caller.capture.stakeQuote({ portId: w.port.id })).block).toBe("PORT_FULL");
    await expect(last.caller.capture.buyStake({ portId: w.port.id })).rejects.toThrow(/silent partners/);
  });
});

describe("#364 dividends come out of the levy", () => {
  it("a neutral staked port pays only the stakeholder's slice", async () => {
    const w = await world();
    const fed = await enroll(w.id, LAWFUL);
    await fed.caller.capture.buyStake({ portId: w.port.id });
    const div = portStakeDividend(portLevyPerTick(C, await stockValue(w.port.id)), C.stakeLevyShare);
    expect(div).toBeGreaterThan(0);
    const before = await credits(fed.playerId);
    await processPortUpkeep(db, w.id, C);
    expect(await credits(fed.playerId)).toBe(before + div);
    const ledger = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, w.id));
    expect(ledger.find((x) => x.category === "port_stake_dividend")).toMatchObject({ kind: "faucet", amount: div });
    expect(ledger.find((x) => x.category === "port_levy")).toBeUndefined();

    const mine = await fed.caller.capture.myStakes();
    expect(mine.stakes).toHaveLength(1);
    expect(mine.stakes[0]).toMatchObject({ portName: "Stake Port", dividendsEarned: div, heldBy: null });
    expect(mine.totalDividends).toBe(div);
  });

  it("a held port: holder banks levy − dividends; Σ never exceeds the levy; a lawful capture keeps the stake", async () => {
    const w = await world();
    const fed = await enroll(w.id, LAWFUL);
    await fed.caller.capture.buyStake({ portId: w.port.id });
    // A LAWFUL captain takes the port for an independent corp — the stake survives.
    const holder = await enroll(w.id, LAWFUL);
    await breakGarrison(w.port.id, holder.playerId, LAWFUL);
    const { corp } = await holder.caller.corps.create({ name: `Hold ${randomUUID().slice(0, 4)}` });
    await holder.caller.capture.capture({ portId: w.port.id });
    expect(await db.select().from(portStakes).where(eq(portStakes.portId, w.port.id))).toHaveLength(1);

    const levy = portLevyPerTick(C, await stockValue(w.port.id));
    const div = portStakeDividend(levy, C.stakeLevyShare);
    const before = await credits(fed.playerId);
    await processPortUpkeep(db, w.id, C);
    expect(await credits(fed.playerId)).toBe(before + div);
    const ledger = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, w.id));
    const levyRow = ledger.find((x) => x.category === "port_levy")!;
    const divRow = ledger.find((x) => x.category === "port_stake_dividend")!;
    expect(levyRow.amount).toBe(levy - div);
    expect(levyRow.amount + divRow.amount).toBe(levy);
    const corpRows = await db.select().from(corpLedger).where(eq(corpLedger.corpId, corp.id));
    expect(corpRows.find((r) => r.action === "port_levy")?.amount).toBe(levy - div);
    const [c] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(c!.bankCredits).toBeGreaterThanOrEqual(0);
  });
});

describe("pirate capture or raze wipes stakes (no refund)", () => {
  it("a pirate-side capture wipes every stake and tells each stakeholder privately", async () => {
    const w = await world();
    const fed = await enroll(w.id, LAWFUL);
    await fed.caller.capture.buyStake({ portId: w.port.id });
    const pirate = await enroll(w.id, PIRATE);
    await breakGarrison(w.port.id, pirate.playerId, PIRATE);
    await pirate.caller.corps.create({ name: `Pir ${randomUUID().slice(0, 4)}` });
    const walletBefore = await credits(fed.playerId);
    await pirate.caller.capture.capture({ portId: w.port.id });

    expect(await db.select().from(portStakes).where(eq(portStakes.portId, w.port.id))).toHaveLength(0);
    expect(await credits(fed.playerId)).toBe(walletBefore); // no refund
    const events = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "PortStakeWiped")));
    expect(events).toHaveLength(1);
    expect(events[0]!.playerId).toBe(fed.playerId);
    expect(events[0]!.payload).toMatchObject({ reason: "captured", portName: "Stake Port" });

    // And a lawful captain can't buy back in while pirates hold it.
    const quote = await fed.caller.capture.stakeQuote({ portId: w.port.id });
    expect(quote.block).toBe("PIRATE_HELD");
  });

  it("a raze wipes stakes, whoever razes", async () => {
    const w = await world();
    const fed = await enroll(w.id, LAWFUL);
    await fed.caller.capture.buyStake({ portId: w.port.id });
    const razer = await enroll(w.id, LAWFUL);
    await breakGarrison(w.port.id, razer.playerId, LAWFUL);
    await razer.caller.capture.raze({ portId: w.port.id });
    expect(await db.select().from(portStakes).where(eq(portStakes.portId, w.port.id))).toHaveLength(0);
    const [ev] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "PortStakeWiped")));
    expect(ev!.payload).toMatchObject({ reason: "razed" });
    expect((await fed.caller.capture.myStakes()).stakes).toHaveLength(0);
  });
});
