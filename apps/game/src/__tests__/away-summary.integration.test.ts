/**
 * #368 away summary — every passive line is the receipt the game wrote:
 * the bank delta from the production tick, the till/bank deltas from the
 * trading-post ticks, the corp-ledger levy/upkeep, the turns a regen credited.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  corps,
  galaxies,
  outboxEvents,
  planets,
  players,
  ports,
  portStakes,
  portStock,
  seasons,
  sectors,
  seedBountyConfig,
  seedCaptureConfig,
  seedMarketConfig,
  seedShipCatalog,
  tradingPosts,
  type Db,
} from "@bbs/db";
import { DEFAULT_CAPTURE_CONFIG, DEFAULT_MARKET_CATALOG, DEFAULT_PLANET_CONFIG, heldPortTickNet, initialPortStock } from "@bbs/domain";
import { runTradingPostAutoBank, runTradingPostSales } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { runPlanetProductionTick } from "../repos/planets.js";
import { processPortUpkeep } from "../repos/capture.js";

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
  const id = `away-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: 0, name: "Away World", planetType: "terran" }).returning();
  const standard = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Away Port", archetype: "standard" }).returning();
  await db.insert(portStock).values(initialPortStock(standard, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id, planet: planet!, port: port! };
}

async function enroll(galaxyId: string) {
  const uid = `away-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Aw ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 500_000, alignment: 0 }).where(eq(players.id, player.id));
  return { caller, playerId: player.id };
}

async function bankOf(playerId: string) {
  const [p] = await db.select({ bank: players.bankCredits }).from(players).where(eq(players.id, playerId));
  return p!.bank;
}

type Line = { key: string; tone: string; amount: number | null; text: string };
const line = (lines: Line[], key: string) => lines.find((l) => l.key === key);

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "away-tests");
  await seedShipCatalog(db, "away-tests");
  await seedCaptureConfig(db, "away-tests");
  await seedBountyConfig(db, "away-tests");
});

describe("#368 away summary passive lines", () => {
  it("planet dividend, trading-post sales and till auto-bank are the amounts the ticks paid", async () => {
    const w = await world();
    const owner = await enroll(w.id);
    await owner.caller.planets.claim({ planetId: w.planet.id });
    await owner.caller.tradingPosts.build({ planetId: w.planet.id });
    const since = new Date(Date.now() - 1_000).toISOString();

    // Production tick → dividend to bank.
    await db.update(planets).set({ storage: {}, nextTick: null }).where(eq(planets.id, w.planet.id));
    const bank0 = await bankOf(owner.playerId);
    await runPlanetProductionTick(db, w.id, DEFAULT_PLANET_CONFIG, new Date(Date.now() + 5 * 3600_000));
    const dividend = (await bankOf(owner.playerId)) - bank0;
    expect(dividend).toBeGreaterThan(0);

    // Sales tick → till; auto-bank tick → bank.
    await db.update(tradingPosts).set({ stock: { fuel: 40 } }).where(eq(tradingPosts.planetId, w.planet.id));
    const sales = await runTradingPostSales(db, w.id, DEFAULT_MARKET_CATALOG);
    expect(sales.proceeds).toBeGreaterThan(0);
    const bank1 = await bankOf(owner.playerId);
    const auto = await runTradingPostAutoBank(db, w.id);
    expect((await bankOf(owner.playerId)) - bank1).toBe(auto.banked);

    const s = await owner.caller.utilities.awaySummary({ since });
    const lines = s.lines as Line[];
    expect(line(lines, "planet_export")).toMatchObject({ tone: "gain", amount: dividend });
    expect(line(lines, "planet_output")?.amount).toBeGreaterThan(0);
    expect(line(lines, "trading_post_sales")).toMatchObject({ tone: "gain", amount: sales.proceeds });
    expect(line(lines, "till_auto_banked")).toMatchObject({ tone: "gain", amount: auto.banked });
    expect(line(lines, "planet_storage_full")).toBeUndefined();

    // A full warehouse: the dividend stops and the summary says so by name.
    const [pl] = await db.select().from(planets).where(eq(planets.id, w.planet.id));
    await db.update(planets).set({ storage: { fuel: pl!.storageCap, organics: 0, equipment: 0 } }).where(eq(planets.id, w.planet.id));
    const full = await owner.caller.utilities.awaySummary({ since });
    expect(line(full.lines as Line[], "planet_storage_full")?.text).toBe("Storage FULL on Away World — the dividend has stopped");

    // Receipts before `since` are not "while you were away".
    const later = await owner.caller.utilities.awaySummary({ since: new Date(Date.now() + 1_000).toISOString() });
    expect(line(later.lines as Line[], "planet_export")).toBeUndefined();
  });

  it("held-port levy and upkeep come from the corp ledger", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const { corp } = await a.caller.corps.create({ name: `Away ${randomUUID().slice(0, 4)}` });
    await db.update(ports).set({ ownerCorpId: corp.id }).where(eq(ports.id, w.port.id));
    const rows = await db.select().from(portStock).where(eq(portStock.portId, w.port.id));
    const books = heldPortTickNet(DEFAULT_CAPTURE_CONFIG, rows.reduce((t, r) => t + r.stock * r.anchorBuy, 0));
    // #364: a silent partner draws a slice of the same levy into their wallet.
    const partner = await enroll(w.id);
    await db.insert(portStakes).values({ galaxyId: w.id, portId: w.port.id, playerId: partner.playerId, price: 0, shareBp: 1000 });
    const walletOf = async (id: string) => (await db.select({ c: players.credits }).from(players).where(eq(players.id, id)))[0]!.c;
    const partner0 = await walletOf(partner.playerId);
    const since = new Date(Date.now() - 1_000).toISOString();
    await processPortUpkeep(db, w.id, DEFAULT_CAPTURE_CONFIG);
    const dividend = (await walletOf(partner.playerId)) - partner0;
    expect(dividend).toBeGreaterThan(0);
    const ps = await partner.caller.utilities.awaySummary({ since });
    expect(line(ps.lines as Line[], "port_stake_dividend")).toMatchObject({ tone: "gain", amount: dividend });
    const [c] = await db.select().from(corps).where(eq(corps.id, corp.id));
    const s = await a.caller.utilities.awaySummary({ since });
    const lines = s.lines as Line[];
    // The holder banks the levy net of the partner's slice.
    expect(line(lines, "port_levy")).toMatchObject({ tone: "gain", amount: books.levy - dividend });
    expect(line(lines, "port_levy")?.text).toContain(c!.name);
    expect(line(lines, "port_upkeep")).toMatchObject({ tone: "loss", amount: books.upkeep });
  });

  it("turns banked = what the regen credited (receipt) even after player.me materialized it", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const since = new Date(Date.now() - 9 * 3600_000).toISOString();
    await db
      .update(players)
      .set({ turns: 10, lastTurnReset: new Date(Date.now() - 9 * 3600_000) })
      .where(eq(players.id, a.playerId));
    // Owed but not yet materialized.
    const before = await a.caller.utilities.awaySummary({ since });
    expect(before.turnsBanked).toBe(before.turns - 10);
    expect(before.turnsBanked).toBeGreaterThan(0);
    // The app's first read folds the grant into the row → a receipt keeps it.
    await a.caller.player.me();
    const after = await a.caller.utilities.awaySummary({ since });
    expect(after.turnsBanked).toBe(before.turnsBanked);
    expect(line(after.lines as Line[], "turns_banked")?.amount).toBe(before.turnsBanked);
  });

  it("faction heat cooled since you left (#415 on-read decay)", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const offenceAt = Date.now() - 80 * 3600_000; // > one default 72h half-life ago
    await db
      .update(players)
      .set({ stats: { federationKills: 4, federationHeatAt: offenceAt } })
      .where(eq(players.id, a.playerId));
    const s = await a.caller.utilities.awaySummary({ since: new Date(offenceAt - 1_000).toISOString() });
    expect(line(s.lines as Line[], "heat_cooled")).toMatchObject({ tone: "gain", amount: 2, text: "Federation heat cooled 4 → 2" });
  });

  it("counts buoy contacts and informant tips exactly", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const since = new Date(Date.now() - 1_000).toISOString();
    const payload = { sectorNumber: 0, entrantHandle: "x" };
    await db.insert(outboxEvents).values([
      { galaxyId: w.id, playerId: a.playerId, eventType: "BuoyContact", payload },
      { galaxyId: w.id, playerId: a.playerId, eventType: "BuoyContact", payload },
      { galaxyId: w.id, playerId: a.playerId, eventType: "InformantTip", payload },
    ]);
    const s = await a.caller.utilities.awaySummary({ since });
    expect(line(s.lines as Line[], "intel_alerts")).toMatchObject({ amount: 3, text: "2 buoy contacts · 1 informant tip" });
  });
});
