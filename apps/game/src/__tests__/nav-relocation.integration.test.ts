/**
 * Relocation-path integrity (nav bug hunt, 2026-09): every path that moves a
 * player — move, warp, wormhole, jump gate — launches off planets, needs an
 * active hull, feeds sector_visit, and returns the post-arrival truth. Plus
 * the warp-interrupt ordering rules: a stop's arrival hazard waits for the
 * forced contact to prove the stop real, a fatal forced ambush ends the
 * arrival sequence (no mines/limpets on the respawned hull), and ghost
 * recovery never fails on turns.
 *
 * Ghost stops are made deterministic by wrapping maybeEncounter: with
 * `ghost.on`, a FORCED spawn materializes nothing — the exact shape the
 * recovery path exists for — while ordinary arrival rolls stay real.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  deployables,
  galaxies,
  hazards,
  landmarks,
  npcs,
  planets,
  playerGoals,
  players,
  seasons,
  sectorLinks,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedProgressionConfig,
  seedShipCatalog,
  ships,
  wormholes,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_NPC_TABLES,
  DEFAULT_SHIP_CATALOG,
  seededRng,
  warpTurnCost,
  type HazardDamageConfig,
  type NpcTablesConfig,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";

const ghost = vi.hoisted(() => ({ on: false }));
vi.mock("../repos/npc.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../repos/npc.js")>();
  return {
    ...mod,
    maybeEncounter: (async (tx, input) =>
      ghost.on && input.forceSpawn ? null : mod.maybeEncounter(tx, input)) as typeof mod.maybeEncounter,
  };
});

import { appRouter } from "../router.js";
import { NavError, movePlayer, warpTo, wormholeTransit } from "../repos/nav.js";
import { NavExtrasError, interactLandmark } from "../repos/navExtras.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { getOrdnanceCatalog } from "../repos/config.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Only pirates, always, in the middle region. */
function certainPirates(): NpcTablesConfig {
  const t = structuredClone(DEFAULT_NPC_TABLES);
  t.types.PIRATE!.baseRate = 1.0;
  t.types.PIRATE!.regionMultipliers.middle = 1.0;
  t.types.TRADER!.baseRate = 0;
  t.types.PATROL!.baseRate = 0;
  t.warpInterruptJourneyCap = 0.999;
  return t;
}

/** Radiation always bites for flat 25 on arrival; pass-throughs never roll. */
const STOP_ONLY_HAZARDS: HazardDamageConfig = {
  types: { radiation_zone: { triggerChancePct: 100, damageMin: 25, damageMax: 25, effect: "shield_damage" } },
  warpTransitChanceMultiplier: 0,
};

/** 0 (fed_core) – 1 – 2 – 3 – 4 – 5, all middle/unincorporated past 0. */
async function chainWorld() {
  const id = `reloc-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 6, seed: "s", config: { combat: { npcEncounterRate: 1 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    [0, 1, 2, 3, 4, 5].map((n) => ({
      galaxyId: id,
      number: n,
      gridX: n,
      gridY: 0,
      region: n === 0 ? ("fed_core" as const) : ("middle" as const),
      territory: n === 0 ? ("federation" as const) : ("unincorporated" as const),
    }))
  );
  const links = [];
  for (let n = 0; n < 5; n++) links.push({ galaxyId: id, fromSector: n, toSector: n + 1 }, { galaxyId: id, fromSector: n + 1, toSector: n });
  await db.insert(sectorLinks).values(links);
  return id;
}

async function enroll(galaxyId: string, opts: { sector?: number; alignment?: number } = {}) {
  const uid = `reloc-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Rl ${randomUUID().replace(/-/g, "").slice(0, 8)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 100_000, turns: 250, sectorNumber: opts.sector ?? 1, alignment: opts.alignment ?? 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function activeShip(playerId: string) {
  const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  return ship!;
}

async function playerRow(playerId: string) {
  return (await db.select().from(players).where(eq(players.id, playerId)))[0]!;
}

/** Charted chain 1..5 walked for real, parked at 5 with a level-1 warp drive. */
async function warpRig(alignment: number, hull: Partial<typeof ships.$inferInsert> = {}) {
  const g = await chainWorld();
  const a = await enroll(g, { sector: 1, alignment });
  for (const [from, to] of [[1, 2], [2, 3], [3, 4], [4, 5]] as const) {
    await movePlayer(db, { playerId: a.playerId, fromSector: from, toSector: to });
  }
  await armShip(a.playerId, hull);
  return { g, a };
}

async function armShip(playerId: string, hull: Partial<typeof ships.$inferInsert> = {}) {
  await db
    .update(ships)
    .set({ upgrades: { warpDrive: { installed: true, level: 1 } }, fighters: 300, shields: 400, torps: 50, ...hull })
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "reloc-tests");
  await seedShipCatalog(db, "reloc-tests");
  await seedOrdnanceCatalog(db, "reloc-tests");
  await seedNpcTables(db, "reloc-tests");
  await seedProgressionConfig(db, "reloc-tests");
});

beforeEach(() => {
  ghost.on = false;
});

describe("wormholes and jump gates launch off planets and need a hull", () => {
  it("a landed player who takes a wormhole arrives launched (no hidden, protected arrival)", async () => {
    const g = await chainWorld();
    const a = await enroll(g, { sector: 1 });
    const [planet] = await db.insert(planets).values({ galaxyId: g, sectorNumber: 1, name: "Dock", planetType: "terran" }).returning();
    await db.update(ships).set({ landedOnPlanet: planet!.id }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const [wh] = await db.insert(wormholes).values({ galaxyId: g, fromSector: 1, toSector: 5, bidirectional: true, stable: true }).returning();

    const out = await wormholeTransit(db, { playerId: a.playerId, wormholeId: wh!.id, rng: () => 0.99 });
    expect(out.player.sectorNumber).toBe(5);
    expect((await activeShip(a.playerId)).landedOnPlanet).toBeNull();
  });

  it("a landed player who flies a jump gate arrives launched", async () => {
    const g = await chainWorld();
    const a = await enroll(g, { sector: 1 });
    const [planet] = await db.insert(planets).values({ galaxyId: g, sectorNumber: 1, name: "Dock", planetType: "terran" }).returning();
    await db.update(ships).set({ landedOnPlanet: planet!.id }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.insert(landmarks).values({ galaxyId: g, sectorNumber: 1, name: "The Cinder", landmarkType: "dead_star", unique: true });

    // resolveScatter rng 0.5 → floor(0.5×6)=3.
    const out = await interactLandmark(db, { playerId: a.playerId, rng: () => 0.5, sectorCount: 6 });
    expect(out.jumpedTo).toBe(3);
    expect((await activeShip(a.playerId)).landedOnPlanet).toBeNull();
  });

  it("wormhole transit and landmark interaction refuse NO_ACTIVE_SHIP, like move and warp", async () => {
    const g = await chainWorld();
    const a = await enroll(g, { sector: 1 });
    const [wh] = await db.insert(wormholes).values({ galaxyId: g, fromSector: 1, toSector: 5, bidirectional: true, stable: true }).returning();
    await db.insert(landmarks).values({ galaxyId: g, sectorNumber: 1, name: "The Cinder", landmarkType: "dead_star", unique: true });
    await db.update(ships).set({ active: false }).where(eq(ships.playerId, a.playerId));

    const wErr = await wormholeTransit(db, { playerId: a.playerId, wormholeId: wh!.id, rng: () => 0.99 }).catch((e) => e);
    expect(wErr).toBeInstanceOf(NavError);
    expect((wErr as NavError).code).toBe("NO_ACTIVE_SHIP");
    const lErr = await interactLandmark(db, { playerId: a.playerId, rng: () => 0.5, sectorCount: 6 }).catch((e) => e);
    expect(lErr).toBeInstanceOf(NavExtrasError);
    expect((lErr as NavExtrasError).code).toBe("NO_ACTIVE_SHIP");
    // Nothing moved.
    expect((await playerRow(a.playerId)).sectorNumber).toBe(1);
  });
});

describe("warp discoveries feed sector_visit", () => {
  it("each freshly charted warp hop advances the Wayfarer goal; revisits do not", async () => {
    const g = await chainWorld();
    const a = await enroll(g, { sector: 1 });
    await armShip(a.playerId);
    // Destination charted, hops 2..4 never visited.
    await db
      .insert(sectorVisits)
      .values([1, 5].map((sectorNumber) => ({ playerId: a.playerId, sectorNumber })))
      .onConflictDoNothing();

    const out = await warpTo(db, { playerId: a.playerId, toSector: 5 });
    expect(out.route).toEqual([2, 3, 4, 5]);
    const wayfarer = async () =>
      (
        await db
          .select()
          .from(playerGoals)
          .where(and(eq(playerGoals.playerId, a.playerId), eq(playerGoals.goalId, "wayfarer")))
      )[0];
    expect((await wayfarer())?.progress).toBe(3); // 2, 3, 4 — not the already-charted 5

    // Warp back over the same, now-charted lanes: nothing new.
    await warpTo(db, { playerId: a.playerId, toSector: 1 });
    expect((await wayfarer())?.progress).toBe(3);
  });
});

describe("warp interrupt ordering", () => {
  it("a ghost stop is a pass-through: no full-chance arrival hazard roll, never interrupted-without-contact", async () => {
    // Paper hull: any full-chance radiation hit at the tentative stop would
    // destroy it and report interrupted:true + npcEncounter:null.
    const { g, a } = await warpRig(-600, { shields: 0, hull: 1 });
    await db.insert(hazards).values([3, 4].map((n) => ({ galaxyId: g, sectorNumber: n, hazardType: "radiation_zone", damage: 25 })));
    ghost.on = true;

    const out = await warpTo(db, {
      playerId: a.playerId,
      toSector: 2,
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: () => 0 }, // interrupt at hop 1
      hazard: { config: STOP_ONLY_HAZARDS, rng: () => 0 },
    });
    expect(out.interrupted).toBe(false);
    // (Any contact now is the ordinary arrival roll at the real destination.)
    expect(out.route).toEqual([4, 3, 2]);
    expect(out.player.sectorNumber).toBe(2);
    expect(out.hazardDamage).toBeNull(); // 4 and 3 were only flown through
    const ship = await activeShip(a.playerId);
    expect(ship.hull).toBe(1);
  });

  it("a CONFIRMED stop still takes its full-chance arrival roll", async () => {
    const { g, a } = await warpRig(-600, { shields: 100 });
    await db.update(players).set({ turns: 250 }).where(eq(players.id, a.playerId));
    await db.insert(hazards).values({ galaxyId: g, sectorNumber: 4, hazardType: "radiation_zone", damage: 25 });

    const out = await warpTo(db, {
      playerId: a.playerId,
      toSector: 2,
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: () => 0 },
      hazard: { config: STOP_ONLY_HAZARDS, rng: () => 0 },
    });
    expect(out.interrupted).toBe(true);
    expect(out.npcEncounter).not.toBeNull();
    expect(out.route).toEqual([4]);
    expect(out.hazardDamage?.effects).toEqual([
      { sectorNumber: 4, hazardType: "radiation_zone", effect: "shield_damage", damage: 25 },
    ]);
    expect((await activeShip(a.playerId)).shields).toBe(75);
    // Refund of the unflown share landed on the row that is returned.
    expect(out.refunded).toBeGreaterThan(0);
    expect(out.player.turns).toBe(250 - out.cost);
    expect((await playerRow(a.playerId)).turns).toBe(out.player.turns);
  });

  it("a fatal forced-contact ambush ends the arrival: no mines or limpets on the respawned hull", async () => {
    const { g, a } = await warpRig(600, { fighters: 0, shields: 0, torps: 0, hull: 1 });
    const layer = await enroll(g, { sector: 0 });
    await db.insert(deployables).values(
      [2, 3, 4].map((n) => ({ galaxyId: g, sectorNumber: n, ownerPlayerId: layer.playerId, kind: "mines" as const, quantity: 50 }))
    );
    const catalog = await getOrdnanceCatalog(db, g);

    let killed = false;
    for (let s = 1; s <= 40 && !killed; s++) {
      await db.update(players).set({ sectorNumber: 5, turns: 250, pvpImmuneUntil: null }).where(eq(players.id, a.playerId));
      await db.update(npcs).set({ alive: false }).where(eq(npcs.galaxyId, g));
      await armShip(a.playerId, { fighters: 0, shields: 0, torps: 0, hull: 1 });
      // Earlier non-fatal stops may legitimately have tripped mines — compare per run.
      const minesBefore = await db.select().from(deployables).where(eq(deployables.galaxyId, g));
      const out = await warpTo(db, {
        playerId: a.playerId,
        toSector: 2,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(s * 131) },
        ordnance: { catalog, rng: () => 0 }, // every mine trips if the pass runs
      });
      if (!out.interrupted || !out.npcEncounter?.ambush?.shipDestroyed) continue;
      killed = true;
      expect(out.encounter, "mines must not fire after the forced ambush destroyed the ship").toBeNull();
      expect(out.player.sectorNumber).toBe(0); // the pod's placement, not the stop
      const mines = await db.select().from(deployables).where(eq(deployables.galaxyId, g));
      expect(mines.map((m) => [m.id, m.quantity]).sort()).toEqual(minesBefore.map((m) => [m.id, m.quantity]).sort());
    }
    expect(killed, "expected a fatal forced ambush within 40 seeded warps").toBe(true);
  });

  it("ghost recovery never fails on turns: the full planned cost is checked and charged up front", async () => {
    const { a } = await warpRig(-600);
    ghost.on = true;
    const cost = warpTurnCost(3, 1);

    // One short of the planned warp: refused cleanly, nothing moved.
    await db.update(players).set({ turns: cost - 1 }).where(eq(players.id, a.playerId));
    await expect(
      warpTo(db, {
        playerId: a.playerId,
        toSector: 2,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: () => 0 },
      })
    ).rejects.toBeInstanceOf(InsufficientTurnsError);
    expect((await playerRow(a.playerId)).sectorNumber).toBe(5);
    // Affordability no longer depends on the interrupt roll: a REAL stop
    // (which used to charge only the truncated share) is refused the same way.
    ghost.on = false;
    await expect(
      warpTo(db, {
        playerId: a.playerId,
        toSector: 2,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: () => 0 },
      })
    ).rejects.toBeInstanceOf(InsufficientTurnsError);
    expect((await playerRow(a.playerId)).sectorNumber).toBe(5);
    ghost.on = true;

    // Exactly enough: the ghost stop recovers to the destination for exactly `cost`.
    await db.update(players).set({ turns: cost }).where(eq(players.id, a.playerId));
    const out = await warpTo(db, {
      playerId: a.playerId,
      toSector: 2,
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: () => 0 },
    });
    expect(out.interrupted).toBe(false);
    expect(out.player.sectorNumber).toBe(2);
    expect(out.cost).toBe(cost);
    expect(out.refunded).toBe(0);
    expect(out.player.turns).toBe(0);
  });
});

describe("nav responses return the post-encounter player", () => {
  it("movePlayer after an ambush WIN returns the looted/XP'd row, not the pre-fight one", async () => {
    const g = await chainWorld();
    const a = await enroll(g, { sector: 1, alignment: 600 });
    await armShip(a.playerId, { fighters: 100_000, shields: 5_000, torps: 500, hull: 5_000 });

    let checked = false;
    for (let s = 1; s <= 30 && !checked; s++) {
      const out = await movePlayer(db, {
        playerId: a.playerId,
        fromSector: s % 2 === 1 ? 1 : 2,
        toSector: s % 2 === 1 ? 2 : 1,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(s * 101) },
      });
      const ambush = out.npcEncounter?.ambush;
      if (ambush?.winner !== "player" || (ambush.lootCredits === 0 && ambush.xpGained === 0)) continue;
      checked = true;
      const row = await playerRow(a.playerId);
      expect(out.player.credits).toBe(row.credits);
      expect(out.player.xp).toBe(row.xp);
      expect(out.player.stats).toEqual(row.stats);
    }
    expect(checked, "expected a paying ambush win within 30 seeded moves").toBe(true);
  });

  it("warpTo after a forced-contact ambush WIN returns the looted/XP'd row", async () => {
    const { g, a } = await warpRig(600, { fighters: 100_000, shields: 5_000, torps: 500, hull: 5_000 });

    let checked = false;
    for (let s = 1; s <= 30 && !checked; s++) {
      await db.update(players).set({ sectorNumber: 5, turns: 250 }).where(eq(players.id, a.playerId));
      await db.update(npcs).set({ alive: false }).where(eq(npcs.galaxyId, g));
      const out = await warpTo(db, {
        playerId: a.playerId,
        toSector: 2,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(s * 131) },
      });
      const ambush = out.npcEncounter?.ambush;
      if (ambush?.winner !== "player" || (ambush.lootCredits === 0 && ambush.xpGained === 0)) continue;
      checked = true;
      const row = await playerRow(a.playerId);
      expect(out.player.credits).toBe(row.credits);
      expect(out.player.xp).toBe(row.xp);
      expect(out.player.turns).toBe(row.turns);
    }
    expect(checked, "expected a paying ambush win within 30 seeded warps").toBe(true);
  });
});
