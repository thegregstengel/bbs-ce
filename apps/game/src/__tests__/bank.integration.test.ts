/** Bank — wallet↔vault transfers (v1 parity safe storage; the S4 bank module builds on this). */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, initialPortStock } from "@bbs/domain";
import { clearConfigCache, setGameConfig } from "@bbs/jobs";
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

/**
 * Sector 0 = the stardock (the Federation capital, and one of the three
 * starports that bank), sector 1 = a plain trading port (no teller),
 * sector 2 = deep space, sector 3 = a plain Federation Port.
 *
 * Sector 3 is a plain Federation Port, which banks — kept as a distinct case
 * from the stardock so both sides of "where can you bank" are covered. A
 * fresh player is alignment 0 with no warrant, so the capital's §4 docking
 * gate and §14 arrest never fire here.
 */
async function bankWorld() {
  const id = `bank-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 4, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    Array.from({ length: 4 }, (_, n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const }))
  );
  const mk = async (archetypeKey: string, sector: number) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: sector, name: `${archetypeKey}-${sector}`, archetype: archetypeKey })
      .returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  };
  await mk("stardock", 0); // a starport — banks
  await mk("standard", 1); // trading only — no teller
  await mk("federation", 3); // banks NO LONGER (2026-08-07)
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `bank-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Bk ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 10_000, bankCredits: 0 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "bank-tests");
  await seedShipCatalog(db, "bank-tests");
});

describe("the vault", () => {
  it("deposit and withdraw move credits both ways, fee-free, and report the balance", async () => {
    const w = await bankWorld();
    const a = await enroll(w.id);

    const dep = await a.caller.bank.deposit({ amount: 6_000 });
    expect(dep.bankBalance).toBe(6_000);
    expect(dep.player.credits).toBe(4_000);
    expect(dep.player.bankCredits).toBe(6_000);

    const wd = await a.caller.bank.withdraw({ amount: 2_500 });
    expect(wd.bankBalance).toBe(3_500);
    expect(wd.player.credits).toBe(6_500);
  });

  it("banking is an action: deposit and withdraw drop the cloak; a refused transfer does not (v1 #815)", async () => {
    const w = await bankWorld();
    const a = await enroll(w.id);
    const cloak = () => db.update(players).set({ cloakedUntil: new Date(Date.now() + 3_600_000) }).where(eq(players.id, a.playerId));
    const cloakedUntil = async () => (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.cloakedUntil;

    await cloak();
    await expect(a.caller.bank.deposit({ amount: 10_001 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await cloakedUntil()).not.toBeNull();
    await a.caller.bank.deposit({ amount: 1_000 });
    expect(await cloakedUntil()).toBeNull();

    await cloak();
    await a.caller.bank.withdraw({ amount: 500 });
    expect(await cloakedUntil()).toBeNull();
  });

  it("overdrafts are refused on both sides with the balance in the message", async () => {
    const w = await bankWorld();
    const a = await enroll(w.id);

    await expect(a.caller.bank.deposit({ amount: 10_001 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("10000"),
    });
    await a.caller.bank.deposit({ amount: 1_000 });
    await expect(a.caller.bank.withdraw({ amount: 1_001 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Zero and negative amounts never reach the balance check.
    await expect(a.caller.bank.deposit({ amount: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(a.caller.bank.withdraw({ amount: -5 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

/**
 * The port gate (v1 `depositV1`: "Banking services only available at ports or
 * starports"), restored 2026-08-05. Without it a player parks their whole
 * wallet in the vault from deep space, keeps full spending power, and PvP
 * loot — capped at wallet credits — collects nothing.
 */
describe("the teller's window", () => {
  it("refuses both directions in deep space, and says why", () => runGate(2));

  it("refuses both directions at a port with no financial services", () => runGate(1));

  /**
   * Banking works at the stardock AND at a plain Federation Port.
   *
   * #220 removed the teller from `federation` and this test asserted the
   * refusal. That was REVERTED: the actual goal was killing the DUPLICATE
   * teller in sector 0 (one port row drawn as two tabs, fixed client-side in
   * #217/#221), not taking the service away. Pinned from both sides so a
   * future catalog edit in either direction has to be deliberate.
   */
  it("serves at the stardock and at a plain Federation Port", async () => {
    const w = await bankWorld();
    const a = await enroll(w.id);

    await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, a.playerId)); // stardock
    const atStardock = await a.caller.bank.deposit({ amount: 1_000 });
    expect(atStardock.bankBalance).toBe(1_000);

    await db.update(players).set({ sectorNumber: 3 }).where(eq(players.id, a.playerId)); // Federation Port
    const atFedPort = await a.caller.bank.deposit({ amount: 500 });
    expect(atFedPort.bankBalance).toBe(1_500);
  });

  it("banks at the three starports and the Federation Port in the shipped catalog", () => {
    const banks = DEFAULT_MARKET_CATALOG.archetypes.filter((a) => a.services.includes("banking")).map((a) => a.key);
    expect(banks.sort()).toEqual(["federation", "merchant_exchange", "pirate_haven", "stardock"]);
  });

  async function runGate(sectorNumber: number) {
    const w = await bankWorld();
    const a = await enroll(w.id);
    await db.update(players).set({ sectorNumber, bankCredits: 5_000 }).where(eq(players.id, a.playerId));

    // Built lazily — a pre-made rejected promise would sit unhandled while
    // the first assertion runs.
    const calls = [() => a.caller.bank.deposit({ amount: 1_000 }), () => a.caller.bank.withdraw({ amount: 1_000 })];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringContaining("financial services"),
      });
    }
    // Nothing moved.
    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(row!.credits).toBe(10_000);
    expect(row!.bankCredits).toBe(5_000);
  }

  it("works at any port whose archetype operates banking", async () => {
    const w = await bankWorld();
    const a = await enroll(w.id); // starts in sector 0 = the stardock

    const dep = await a.caller.bank.deposit({ amount: 4_000 });
    expect(dep.bankBalance).toBe(4_000);
    const wd = await a.caller.bank.withdraw({ amount: 1_000 });
    expect(wd.bankBalance).toBe(3_000);
    expect(wd.player.credits).toBe(7_000);
  });

  it("follows the catalog, not a hardcoded archetype list", async () => {
    const w = await bankWorld();
    const a = await enroll(w.id);
    // Give the plain trading port a teller for THIS galaxy only, then bank there.
    const archetypes = DEFAULT_MARKET_CATALOG.archetypes.map((row) =>
      row.key === "standard" ? { ...row, services: [...row.services, "banking"] } : row
    );
    await setGameConfig(db, { scope: `galaxy:${w.id}`, key: "port_archetypes", value: archetypes, updatedBy: "test" });
    clearConfigCache();
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));

    const dep = await a.caller.bank.deposit({ amount: 2_000 });
    expect(dep.bankBalance).toBe(2_000);
  });
});
