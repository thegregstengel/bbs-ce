/**
 * W2 "ports that pay and can be taken" over real Postgres (#358–#363):
 * the levy lands in the corp bank before upkeep (ledger faucet + corp ledger
 * row), neutral garrisons regrow instead of reseeding, raze locks the port
 * for 7 days, a solo corp holds one port, holders fortify — and regrowth
 * never strips what they bought.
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
  players,
  ports,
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
  garrisonSeed,
  heldPortTickNet,
  initialPortStock,
  seededRng,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { attackPort, processPortUpkeep, razePort } from "../repos/capture.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const C = DEFAULT_CAPTURE_CONFIG;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `w2pp-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "standard")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Pay Port", archetype: "standard" }).returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id, port: port! };
}

async function enroll(galaxyId: string, credits = 200_000) {
  const uid = `w2pp-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Pp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits }).where(eq(players.id, player.id));
  await db
    .update(ships)
    .set({ fighters: 5_000, shields: 5_000, torps: 500 })
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)));
  return { uid, caller, playerId: player.id };
}

async function breakGarrison(portId: string, playerId: string) {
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
    if (r.capturable) return r;
    if (!r.won) await db.update(ships).set({ fighters: 5000, shields: 5000, hull: 5000 }).where(eq(ships.playerId, playerId));
  }
  throw new Error("garrison never broke");
}

async function stockValue(portId: string): Promise<number> {
  const rows = await db.select().from(portStock).where(eq(portStock.portId, portId));
  return rows.reduce((s, r) => s + r.stock * r.anchorBuy, 0);
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "w2pp-tests");
  await seedShipCatalog(db, "w2pp-tests");
  await seedCaptureConfig(db, "w2pp-tests");
});

describe("#358/#361 a solo corp holds a port and it pays", () => {
  it("levy lands before upkeep: net positive bank, faucet + corp ledger rows", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await breakGarrison(w.port.id, a.playerId);
    const { corp } = await a.caller.corps.create({ name: `Solo ${randomUUID().slice(0, 4)}` });
    // #361: a ONE-member corp captures.
    await a.caller.capture.capture({ portId: w.port.id });

    const books = heldPortTickNet(C, await stockValue(w.port.id));
    expect(books.net).toBeGreaterThan(0);
    const [before] = await db.select().from(corps).where(eq(corps.id, corp.id));
    await processPortUpkeep(db, w.id, C);
    const [after] = await db.select().from(corps).where(eq(corps.id, corp.id));
    // An empty bank pays its upkeep out of the levy — no delinquency.
    expect(after!.bankCredits - before!.bankCredits).toBe(books.net);
    const [port] = await db.select().from(ports).where(eq(ports.id, w.port.id));
    expect(port!.ownerCorpId).toBe(corp.id);
    expect(port!.delinquentTicks).toBe(0);

    const ledger = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, w.id));
    expect(ledger.find((r) => r.category === "port_levy")).toMatchObject({ kind: "faucet", amount: books.levy });
    expect(ledger.find((r) => r.category === "port_upkeep")).toMatchObject({ kind: "sink", amount: books.upkeep });
    const corpRows = await db.select().from(corpLedger).where(eq(corpLedger.corpId, corp.id));
    expect(corpRows.find((r) => r.action === "port_levy")?.amount).toBe(books.levy);

    // The status read shows the same books and the solo slot used.
    const status = await a.caller.capture.status({ portId: w.port.id });
    expect(status.books).toEqual(books);
    expect(status.heldByMyCorp).toBe(true);
    expect(status.holdings).toEqual({ held: 1, cap: 1 });
  });
});

describe("#359 neutral garrisons regrow toward the seed", () => {
  it("a broken neutral port regrows 10% of its seed per tick, not a full reseed", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await breakGarrison(w.port.id, a.playerId);
    const seed = garrisonSeed(C, await stockValue(w.port.id));
    await processPortUpkeep(db, w.id, C);
    const [port] = await db.select().from(ports).where(eq(ports.id, w.port.id));
    expect(port!.garrison).toBe(Math.ceil(seed * C.neutralRegrowthPerTick));
    expect(port!.capturableUntil).toBeNull(); // the window still closes at the boundary
  });
});

describe("#360 raze lock", () => {
  it("a razed port respawns but can't be razed again for 7 days", async () => {
    const w = await world();
    const a = await enroll(w.id);
    await breakGarrison(w.port.id, a.playerId);
    await a.caller.capture.raze({ portId: w.port.id });
    const [razed] = await db.select().from(ports).where(eq(ports.id, w.port.id));
    expect(razed!.lastRazedAt).toBeInstanceOf(Date);

    // Respawn, then force the garrison open again.
    await processPortUpkeep(db, w.id, C, new Date(Date.now() + 5 * 3600_000));
    const reopen = async (at: Date) =>
      db
        .update(ports)
        .set({ garrison: 0, garrisonSeeded: true, capturableUntil: new Date(at.getTime() + 3600_000) })
        .where(eq(ports.id, w.port.id));
    const soon = new Date(Date.now() + 2 * 86_400_000);
    await reopen(soon);
    await expect(
      razePort(db, { playerId: a.playerId, portId: w.port.id, config: C, shipCatalog: DEFAULT_SHIP_CATALOG, now: soon })
    ).rejects.toMatchObject({ code: "RAZE_LOCKED" });
    const status = await a.caller.capture.status({ portId: w.port.id });
    expect(status.razeLockedUntil).not.toBeNull();

    const later = new Date(Date.now() + 8 * 86_400_000);
    await reopen(later);
    await db.update(players).set({ turns: 250 }).where(eq(players.id, a.playerId));
    const again = await razePort(db, { playerId: a.playerId, portId: w.port.id, config: C, shipCatalog: DEFAULT_SHIP_CATALOG, now: later });
    expect(again.loot).toBeGreaterThan(0);
  });
});

describe("#363 fortification", () => {
  it("holders buy fighters up to 2× seed; the tick never strips them; outsiders can't", async () => {
    const w = await world();
    const a = await enroll(w.id, 1_000_000);
    await breakGarrison(w.port.id, a.playerId);
    const { corp } = await a.caller.corps.create({ name: `Fort ${randomUUID().slice(0, 4)}` });
    await a.caller.capture.capture({ portId: w.port.id });
    const seed = garrisonSeed(C, await stockValue(w.port.id));
    const cap = seed * C.fortifyCapMultiple;

    const [me] = await db.select().from(players).where(eq(players.id, a.playerId));
    const r = await a.caller.capture.fortify({ portId: w.port.id, fighters: 1_000_000 });
    expect(r.bought).toBe(cap); // garrison was 0 → clamped to the cap
    expect(r.cost).toBe(cap * C.fortifyCostPerFighter);
    expect(r.player.credits).toBe(me!.credits - r.cost);
    await expect(a.caller.capture.fortify({ portId: w.port.id, fighters: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("limit"),
    });

    await processPortUpkeep(db, w.id, C);
    const [port] = await db.select().from(ports).where(eq(ports.id, w.port.id));
    expect(port!.garrison).toBe(cap); // above the seed — untouched by regrowth

    const ledger = await db.select().from(creditLedgerDaily).where(eq(creditLedgerDaily.galaxyId, w.id));
    expect(ledger.find((x) => x.category === "port_fortify")).toMatchObject({ kind: "sink", amount: r.cost });
    const rows = await db.select().from(corpLedger).where(eq(corpLedger.corpId, corp.id));
    expect(rows.find((x) => x.action === "port_fortified")).toMatchObject({ actorPlayerId: a.playerId, amount: null });

    const b = await enroll(w.id, 1_000_000);
    await expect(b.caller.capture.fortify({ portId: w.port.id, fighters: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("holding corporation"),
    });
  });
});
