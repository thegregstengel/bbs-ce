/**
 * Combat core integration tests — conflict spec §2/§10 over real Postgres.
 * Deterministic: seeds are injected through the repo (the router draws them
 * from a CSPRNG in production) and chosen per-test to force specific paths.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  createDb,
  combatLogs,
  galaxies,
  npcs,
  outboxEvents,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { COMBAT_CONFIG, DEFAULT_MARKET_CATALOG, DEFAULT_SHIP_CATALOG, seededRng, resolveCombat } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { initiateCombat } from "../repos/combat.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Galaxy with a PvP-legal middle sector 0 and a federation sector 1. */
async function combatWorld(opts: { pvpEnabled?: boolean } = {}) {
  const id = `combat-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 2, seed: "s", pvpEnabled: opts.pvpEnabled ?? true });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "fed_core" as const, territory: "federation" as const },
  ]);
  return id;
}

async function enroll(galaxyId: string, opts: { credits?: number; sector?: number } = {}) {
  const uid = `combat-uid-${randomUUID().slice(0, 13)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cmb ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  const patch: Record<string, unknown> = {};
  if (opts.credits !== undefined) patch.credits = opts.credits;
  if (opts.sector !== undefined) patch.sectorNumber = opts.sector;
  if (Object.keys(patch).length) await db.update(players).set(patch).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Beef up a player's active ship so outcomes are forceable. */
async function armShip(playerId: string, stats: { fighters?: number; shields?: number; torps?: number; hull?: number }) {
  const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  await db.update(ships).set(stats).where(eq(ships.id, ship!.id));
  return ship!.id;
}

async function spawnNpc(galaxyId: string, sector: number, npcType = "PIRATE", stats = { fighters: 5, shields: 5, torps: 0 }) {
  const [npc] = await db
    .insert(npcs)
    .values({ galaxyId, name: `Redjack ${randomUUID().slice(0, 4)}`, npcType, tier: 2, sectorNumber: sector, stats })
    .returning();
  return npc!;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "combat-tests");
  await seedShipCatalog(db, "combat-tests");
});

describe("PvP gates", () => {
  it("blocks federation territory unconditionally and honors the galaxy flag", async () => {
    const g = await combatWorld({ pvpEnabled: true });
    const a = await enroll(g, { sector: 1 });
    const b = await enroll(g, { sector: 1 });
    await expect(a.caller.combat.initiate({ targetPlayerId: b.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("protected"),
    });

    const g2 = await combatWorld({ pvpEnabled: false });
    const c = await enroll(g2);
    const d = await enroll(g2);
    await expect(c.caller.combat.initiate({ targetPlayerId: d.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("PvP is disabled"),
    });
  });

  it("blocks corp-mates, self, and cross-sector targets", async () => {
    const g = await combatWorld();
    const a = await enroll(g);
    const b = await enroll(g, { sector: 1 });
    await expect(a.caller.combat.initiate({ targetPlayerId: a.playerId })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(a.caller.combat.initiate({ targetPlayerId: b.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("not in this sector"),
    });
    const corpId = randomUUID();
    await db.update(players).set({ corpId, sectorNumber: 0 }).where(eq(players.id, a.playerId));
    await db.update(players).set({ corpId, sectorNumber: 0 }).where(eq(players.id, b.playerId));
    await expect(a.caller.combat.initiate({ targetPlayerId: b.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("corp-mate"),
    });
  });
});

describe("PvP resolution", () => {
  it("attacker win: zero-sum credits, attrition, immunity stamped at EXACTLY the 2-minute config (the v1 5s-bug regression)", async () => {
    const g = await combatWorld();
    const a = await enroll(g, { credits: 10_000 });
    const b = await enroll(g, { credits: 8_000 });
    await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50 });
    await armShip(b.playerId, { fighters: 10, shields: 20, torps: 0 });

    const now = new Date();
    // Search seeds directly through the repo with allowRetreat disabled for determinism.
    let outcome: Awaited<ReturnType<typeof initiateCombat>> | null = null;
    for (let s = 1; s <= 60 && !outcome; s++) {
      try {
        const candidate = await initiateCombat(db, {
          playerId: a.playerId,
          target: { kind: "player", playerId: b.playerId },
          allowRetreat: false,
          shipCatalog: DEFAULT_SHIP_CATALOG,
          market: DEFAULT_MARKET_CATALOG,
          seed: s,
          now,
        });
        if (candidate.result.winner === "attacker") outcome = candidate;
        else break; // state changed; with this stat gap the first non-escape roll should win
      } catch {
        break;
      }
    }
    expect(outcome, "expected an attacker win on the first resolved fight").toBeTruthy();

    const loot = outcome!.lootCredits;
    expect(loot).toBeGreaterThan(0);
    expect(outcome!.attacker.player.credits).toBe(10_000 + loot);
    const [defender] = await db.select().from(players).where(eq(players.id, b.playerId));
    expect(defender!.credits).toBe(8_000 - loot); // zero-sum

    // THE regression test: immunity == now + config, not 5 seconds.
    expect(defender!.pvpImmuneUntil?.getTime()).toBe(now.getTime() + COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
    expect(COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS).toBe(120_000);

    // Attrition landed on the winner too (combat is never free).
    const [aShip] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    expect(aShip!.fighters).toBeLessThanOrEqual(300);

    // Combat log carries the seed for replay.
    const logs = await db.select().from(combatLogs).where(eq(combatLogs.attackerPlayerId, a.playerId));
    expect(logs).toHaveLength(1);
    expect((logs[0]!.outcome as { seed: number }).seed).toBe(outcome!.seed);

    // v2.0.4: every resolved PvP battle writes a PUBLIC PvpBattleReported
    // row (playerId null = the galaxy feed) alongside the two private copies.
    const reports = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "PvpBattleReported")));
    expect(reports).toHaveLength(1);
    expect(reports[0]!.playerId).toBeNull();
    expect(reports[0]!.payload).toMatchObject({
      winner: "attacker",
      sectorNumber: 0,
      attackerDestroyed: false,
      lootCredits: loot,
    });
    const payload = reports[0]!.payload as { attackerHandle?: string; defenderHandle?: string };
    expect(payload.attackerHandle).toBeTruthy();
    expect(payload.defenderHandle).toBeTruthy();

    // Immunity now blocks a re-attack.
    await expect(a.caller.combat.initiate({ targetPlayerId: b.playerId })).rejects.toMatchObject({
      message: expect.stringContaining("immunity"),
    });
  });

  it("destruction at hull 0 (hull spec §5): cargo gone, turns wiped, wallet kept post-loot, pod auto-respawn grants a starter at sector 0", async () => {
    const g = await combatWorld();
    const a = await enroll(g);
    const b = await enroll(g, { credits: 8_000 });
    await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50 });
    // Shieldless with 1 hull: any lost fight spills ≥1 hull damage and destroys.
    const bShipId = await armShip(b.playerId, { fighters: 0, shields: 0, torps: 0, hull: 1 });
    const { shipCargo } = await import("@bbs/db");
    await db.insert(shipCargo).values({ shipId: bShipId, commodity: "fuel", units: 5, contraband: false });

    let outcome: Awaited<ReturnType<typeof initiateCombat>> | null = null;
    for (let s = 1; s <= 60 && !outcome; s++) {
      const candidate = await initiateCombat(db, {
        playerId: a.playerId,
        target: { kind: "player", playerId: b.playerId },
        allowRetreat: false,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        market: DEFAULT_MARKET_CATALOG,
        seed: s,
      });
      if (candidate.result.winner === "attacker") {
        outcome = candidate;
      } else {
        // 5% clamp let the underdog win — reset the battlefield and reroll.
        await db.update(players).set({ pvpImmuneUntil: null, credits: 5_000 }).where(eq(players.id, a.playerId));
        await db.update(players).set({ pvpImmuneUntil: null, credits: 8_000 }).where(eq(players.id, b.playerId));
        await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50, hull: 40 });
        await armShip(b.playerId, { fighters: 0, shields: 0, torps: 0, hull: 1 });
      }
    }
    expect(outcome?.defender?.destroyed).toBe(true);
    expect(outcome!.defender!.hullDamage).toBeGreaterThanOrEqual(1);

    const [oldShip] = await db.select().from(ships).where(eq(ships.id, bShipId));
    expect(oldShip).toBeUndefined(); // deleted (cargo + installed tech cascade)
    const remainingCargo = await db.select().from(shipCargo).where(eq(shipCargo.shipId, bShipId));
    expect(remainingCargo).toHaveLength(0);
    const [newShip] = await db.select().from(ships).where(and(eq(ships.playerId, b.playerId), eq(ships.active, true)));
    expect(newShip).toMatchObject({ classKey: "starter_scout", holds: 20, shields: 15, hull: 40 }); // NOT frontier_scout
    const [loser] = await db.select().from(players).where(eq(players.id, b.playerId));
    expect(loser!.turns).toBe(0); // ALL remaining turns wiped — deliberate
    expect(loser!.sectorNumber).toBe(0);
    expect(loser!.podChoice).toBeNull(); // no starbase ⇒ auto branch
    // Wallet survived destruction minus normal combat looting (zero-sum).
    expect(loser!.credits).toBe(8_000 - outcome!.lootCredits);
  });

  it("losing with shields up dents the hull but does NOT disable — the loser can still act (2-minute immunity aside)", async () => {
    const g = await combatWorld();
    const a = await enroll(g);
    const b = await enroll(g);
    await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50 });
    // Real shields + healthy hull: a dominated loss overflows into hull
    // without destroying (spill ≤ ~280 of 500 at worst for this pool).
    await armShip(b.playerId, { fighters: 10, shields: 300, torps: 0, hull: 500 });

    let outcome: Awaited<ReturnType<typeof initiateCombat>> | null = null;
    for (let s = 1; s <= 60 && !outcome; s++) {
      const candidate = await initiateCombat(db, {
        playerId: a.playerId,
        target: { kind: "player", playerId: b.playerId },
        allowRetreat: false,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        market: DEFAULT_MARKET_CATALOG,
        seed: s,
      });
      if (candidate.result.winner === "attacker") {
        outcome = candidate;
      } else {
        // 5% clamp let the underdog win — reset the battlefield and reroll.
        await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, a.playerId));
        await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, b.playerId));
        await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50, hull: 40 });
        await armShip(b.playerId, { fighters: 10, shields: 300, torps: 0, hull: 500 });
      }
    }
    expect(outcome?.defender?.destroyed).toBe(false);
    expect(outcome!.defender!.hullDamage).toBeGreaterThan(0); // overflow spilled ×1.5

    const [bShip] = await db.select().from(ships).where(and(eq(ships.playerId, b.playerId), eq(ships.active, true)));
    expect(bShip!.hull).toBeLessThan(500);
    expect(bShip!.hull).toBeGreaterThan(0);
    // No disabled state exists: the loser still moves (immunity only gates PvP).
    const [loser] = await db.select().from(players).where(eq(players.id, b.playerId));
    expect(loser!.turns).toBeGreaterThan(0);
  });

  it("escape pod choice (hull spec §6): starbase + garage ⇒ pending choice, POD_CHOICE_PENDING signal, choosePodDestination places at the starbase", async () => {
    const g = await combatWorld();
    const a = await enroll(g);
    const b = await enroll(g);
    await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50 });
    const bShipId = await armShip(b.playerId, { fighters: 0, shields: 0, torps: 0, hull: 1 });
    // Give b a starbase planet in sector 1 and a garage ship.
    const { planets } = await import("@bbs/db");
    await db.insert(planets).values({
      galaxyId: g,
      sectorNumber: 1,
      name: "Haven",
      planetType: "terran",
      ownerPlayerId: b.playerId,
      isStarbase: true,
    });
    const [garageShip] = await db
      .insert(ships)
      .values({ playerId: b.playerId, classKey: "patrol_corvette", name: "Spare", active: false, holds: 25, shields: 150, fighters: 33, torps: 17, hull: 125 })
      .returning();

    let destroyed = false;
    for (let s = 1; s <= 60 && !destroyed; s++) {
      const candidate = await initiateCombat(db, {
        playerId: a.playerId,
        target: { kind: "player", playerId: b.playerId },
        allowRetreat: false,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        market: DEFAULT_MARKET_CATALOG,
        seed: s,
      });
      destroyed = candidate.defender?.destroyed ?? false;
      if (!destroyed) {
        // 5% clamp let the underdog win — reset the battlefield and reroll.
        await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, a.playerId));
        await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, b.playerId));
        await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50, hull: 40 });
        await armShip(b.playerId, { fighters: 0, shields: 0, torps: 0, hull: 1 });
      }
    }
    expect(destroyed).toBe(true);

    // Choice branch: no active ship, podChoice pending with the starbase payload.
    const [pending] = await db.select().from(players).where(eq(players.id, b.playerId));
    expect(pending!.podChoice).toMatchObject({ planetName: "Haven", sectorNumber: 1 });
    expect((pending!.stats as Record<string, number>).deaths).toBe(1); // counted once — pod + settlement don't double up
    const activeShips = await db.select().from(ships).where(and(eq(ships.playerId, b.playerId), eq(ships.active, true)));
    expect(activeShips).toHaveLength(0);

    // Ship-requiring procedures carry the POD_CHOICE_PENDING marker.
    await expect(b.caller.nav.move({ fromSector: 0, toSector: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("POD_CHOICE_PENDING"),
    });

    // Choose the starbase: placed in its sector, garage ship activated.
    const chosen = await b.caller.combat.choosePodDestination({ destination: "starbase" });
    expect(chosen.player.sectorNumber).toBe(1);
    expect(chosen.player.podChoice).toBeNull();
    expect(chosen.ship.id).toBe(garageShip!.id);
    expect(chosen.starterGranted).toBe(false);
    expect(chosen.ship.hull).toBe(125); // garage ship as stored — hull never auto-heals

    // Old ship stays dead.
    const [oldShip] = await db.select().from(ships).where(eq(ships.id, bShipId));
    expect(oldShip).toBeUndefined();
  });
});

describe("PvE", () => {
  it("kills an NPC, mints loot credits (no zero-sum), marks the kill", async () => {
    const g = await combatWorld();
    const a = await enroll(g, { credits: 5_000 });
    await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50 });
    const npc = await spawnNpc(g, 0);

    let outcome: Awaited<ReturnType<typeof initiateCombat>> | null = null;
    for (let s = 1; s <= 60 && !outcome; s++) {
      const candidate = await initiateCombat(db, {
        playerId: a.playerId,
        target: { kind: "npc", npcId: npc.id },
        allowRetreat: false,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        market: DEFAULT_MARKET_CATALOG,
        seed: s,
      });
      if (candidate.result.winner === "attacker") outcome = candidate;
      else break;
    }
    expect(outcome?.npc?.killed).toBe(true);
    expect(outcome!.lootCredits).toBeGreaterThan(0);
    expect(outcome!.attacker.player.credits).toBe(5_000 + outcome!.lootCredits);
    expect(outcome!.attacker.player.stats).toMatchObject({ kills: 1 });

    const [dead] = await db.select().from(npcs).where(eq(npcs.id, npc.id));
    expect(dead).toMatchObject({ alive: false, killedByPlayerId: a.playerId });
    await expect(a.caller.combat.initiate({ npcId: npc.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("PvE works in federation space and costs 1 turn", async () => {
    const g = await combatWorld();
    const a = await enroll(g, { sector: 1 });
    await armShip(a.playerId, { fighters: 300, shields: 400, torps: 50 });
    const npc = await spawnNpc(g, 1, "PIRATE");
    const result = await a.caller.combat.initiate({ npcId: npc.id });
    expect(result.you.player.turns).toBe(249);
  });
});

describe("determinism", () => {
  it("the same seed resolves the same fight (pure resolver replay from the log)", () => {
    const participant = (id: string, fighters: number) => ({
      id,
      alignment: "neutral" as const,
      xpTier: 2,
      region: "middle" as const,
      fighters,
      shields: 100,
      torpedoes: 10,
      hull: 100,
      role: { offense: 1, defense: 1, escapeRating: 0.4, basePower: 200, lootFactor: { credits: 0.25, cargo: 0.3 }, creditCap: 20000 },
      isPlayer: true,
      credits: 1000,
      cargo: {},
    });
    const r1 = resolveCombat(participant("a", 80), participant("b", 40), { rng: seededRng(1234), allowRetreat: false });
    const r2 = resolveCombat(participant("a", 80), participant("b", 40), { rng: seededRng(1234), allowRetreat: false });
    expect(r1).toEqual(r2);
  });
});

describe("deaths + kills on a losing attack (2026-10-08)", () => {
  it("an attacker destroyed by the defender books the death; the defender is credited the kill", async () => {
    const g = await combatWorld();
    const a = await enroll(g);
    const b = await enroll(g);
    const reset = async () => {
      await db.update(players).set({ pvpImmuneUntil: null, turns: 250 }).where(inArray(players.id, [a.playerId, b.playerId]));
      await armShip(a.playerId, { fighters: 0, shields: 0, torps: 0, hull: 1 });
      await armShip(b.playerId, { fighters: 300, shields: 400, torps: 50, hull: 40 });
    };
    await reset();

    let destroyed = false;
    for (let s = 1; s <= 60 && !destroyed; s++) {
      const outcome = await initiateCombat(db, {
        playerId: a.playerId,
        target: { kind: "player", playerId: b.playerId },
        allowRetreat: false,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        market: DEFAULT_MARKET_CATALOG,
        seed: s,
      });
      destroyed = outcome.result.winner === "defender" && outcome.attacker.destroyed;
      if (!destroyed) {
        // Undo whatever the reroll moved so the asserted counters start clean.
        await db.update(players).set({ stats: {} }).where(inArray(players.id, [a.playerId, b.playerId]));
        await reset();
      }
    }
    expect(destroyed, "expected the defender to destroy the attacker").toBe(true);

    const [attacker] = await db.select().from(players).where(eq(players.id, a.playerId));
    const [defender] = await db.select().from(players).where(eq(players.id, b.playerId));
    // The attacker's own post-fight stats write lands after the pod — it must not clobber the death.
    expect((attacker!.stats as Record<string, number>).deaths).toBe(1);
    expect((attacker!.stats as Record<string, number>).pvpLosses).toBe(1);
    expect((defender!.stats as Record<string, number>).kills).toBe(1);
    expect((defender!.stats as Record<string, number>).pvpWins).toBe(1);
    expect((defender!.stats as Record<string, number>).deaths ?? 0).toBe(0);
  });
});
