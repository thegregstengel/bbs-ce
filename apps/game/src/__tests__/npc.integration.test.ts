/**
 * NPC encounters leg — conflict spec §6 over real Postgres. Encounter rolls
 * are driven through the repo layer with seeded RNG; rates are forced to 1.0
 * via a hot table config where determinism needs it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  bounties,
  combatLogs,
  createDb,
  galaxies,
  npcs,
  pendingCombat,
  playerGoals,
  players,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import {
  COMBAT_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_NPC_TABLES,
  DEFAULT_ORDNANCE_CATALOG,
  DEFAULT_SHIP_CATALOG,
  rollEncounter,
  seededRng,
  validateNpcTables,
  warpInterruptPerHopRate,
  type NpcTablesConfig,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { movePlayer, warpTo } from "../repos/nav.js";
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

/** Tables tuned for determinism: pirates spawn ALWAYS in middle, never elsewhere. */
function certainPirates(): NpcTablesConfig {
  const t = structuredClone(DEFAULT_NPC_TABLES);
  t.types.PIRATE!.baseRate = 1.0;
  t.types.PIRATE!.regionMultipliers.middle = 1.0;
  t.types.TRADER!.baseRate = 0;
  t.types.PATROL!.baseRate = 0;
  return t;
}

/** Mirror image: only patrols can materialize. */
function certainPatrols(): NpcTablesConfig {
  const t = structuredClone(DEFAULT_NPC_TABLES);
  t.types.PATROL!.baseRate = 1.0;
  t.types.PATROL!.regionMultipliers.middle = 1.0;
  t.types.PIRATE!.baseRate = 0;
  t.types.TRADER!.baseRate = 0;
  return t;
}

async function npcWorld() {
  const id = `npc-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 6, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  const region = (n: number) => (n === 0 ? ("fed_core" as const) : ("middle" as const));
  const territory = (n: number) => (n === 0 ? ("federation" as const) : ("unincorporated" as const));
  await db
    .insert(sectors)
    .values([0, 1, 2, 3, 4, 5].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: region(n), territory: territory(n) })));
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 2), ...both(2, 3), ...both(3, 4), ...both(4, 5)]);
  return id;
}

async function enroll(galaxyId: string, opts: { sector?: number; alignment?: number } = {}) {
  const uid = `npc-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Npc ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 100_000, sectorNumber: opts.sector ?? 1, alignment: opts.alignment ?? 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "npc-tests");
  await seedShipCatalog(db, "npc-tests");
  await seedOrdnanceCatalog(db, "npc-tests");
  await seedNpcTables(db, "npc-tests");
});

describe("npc tables (domain)", () => {
  it("launch tables validate; a bad region key is caught (spec §10.9)", () => {
    expect(validateNpcTables(DEFAULT_NPC_TABLES)).toEqual([]);
    const broken = structuredClone(DEFAULT_NPC_TABLES);
    (broken.types.PIRATE!.regionMultipliers as Record<string, number>).LAWLESS = 2; // v1's dead key
    expect(validateNpcTables(broken).some((e) => e.includes("unknown region key LAWLESS"))).toBe(true);
  });

  it("territory hard blocks and density caps suppress spawns", () => {
    const t = certainPirates();
    const always = () => 0; // rng always under rate
    expect(rollEncounter(t, { region: "middle", territory: "federation" }, 0.05, {}, always)).toBeNull();
    expect(rollEncounter(t, { region: "middle", territory: "unincorporated" }, 0.05, { PIRATE: 3 }, always)).toBeNull();
    expect(rollEncounter(t, { region: "middle", territory: "unincorporated" }, 0.05, {}, seededRng(2))).not.toBeNull();
  });

  it("warp interruption per-hop rate respects the 30% journey cap", () => {
    const t = DEFAULT_NPC_TABLES;
    const perHop = warpInterruptPerHopRate(t, 0.5, 10); // huge base rate
    const journey = 1 - Math.pow(1 - perHop, 10);
    expect(journey).toBeLessThanOrEqual(0.301);
    expect(warpInterruptPerHopRate(t, 0.01, 10)).toBe(0.01); // low base unclamped
  });
});

describe("encounters on move", () => {
  it("pirate-aligned players are never ambushed; contact goes pending and is confirmable", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: -600 }); // fellow traveller
    await db.update(ships).set({ fighters: 300, shields: 400, torps: 50 }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));

    const result = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 1,
      toSector: 2,
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(5) },
    });
    expect(result.npcEncounter).not.toBeNull();
    expect(result.npcEncounter!.aggressive).toBe(false);
    expect(result.npcEncounter!.pendingExpiresAt).not.toBeNull();

    const pending = await a.caller.combat.pending();
    expect(pending?.npcId).toBe(result.npcEncounter!.npcId);

    const fight = await a.caller.combat.confirm();
    expect(["attacker", "defender"]).toContain(fight.winner);
    expect(await a.caller.combat.pending()).toBeNull(); // consumed
  });

  it("fed-aligned players in open space get ambushed (no flee) and take damage", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: 600 });
    await db.update(ships).set({ fighters: 200, shields: 300, torps: 30 }).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));

    // Find a seed whose aggression roll fires (0.66 chance in unincorporated).
    let report = null;
    for (let s = 1; s <= 30 && !report; s++) {
      const result = await movePlayer(db, {
        playerId: a.playerId,
        fromSector: s % 2 === 1 ? 1 : 2,
        toSector: s % 2 === 1 ? 2 : 1,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(s * 101) },
      });
      if (result.npcEncounter?.aggressive) report = result.npcEncounter;
    }
    expect(report, "expected an ambush within 30 seeded moves").not.toBeNull();
    expect(report!.ambush).not.toBeNull();
    expect(["npc", "player"]).toContain(report!.ambush!.winner);
    // The recap snapshot rides the report in the PLAYER's frame: your
    // pre-fight ship is what you brought, odds are a real probability.
    const recap = report!.ambush!.recap!;
    expect(recap).not.toBeNull();
    expect(recap.you.ship).toMatchObject({ fighters: 200, shields: 300, torpedoes: 30 });
    expect(recap.winProbability).toBeGreaterThanOrEqual(0);
    expect(recap.winProbability).toBeLessThanOrEqual(1);
    expect(recap.you.power).toBeGreaterThan(0);
    expect(recap.npc.power).toBeGreaterThan(0);
  });

  it("winning a PIRATE ambush pays defensive alignment (the lawful ramp's passive earner)", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: 600 });
    // Overwhelming defender: the ambush resolves as a player win every time.
    await db
      .update(ships)
      .set({ fighters: 100_000, shields: 5_000, torps: 500, hull: 5_000 })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));

    let won: { alignmentBefore: number } | null = null;
    for (let s = 1; s <= 30 && !won; s++) {
      const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
      const result = await movePlayer(db, {
        playerId: a.playerId,
        fromSector: s % 2 === 1 ? 1 : 2,
        toSector: s % 2 === 1 ? 2 : 1,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(s * 101) },
      });
      if (result.npcEncounter?.ambush?.winner === "player") won = { alignmentBefore: before.alignment };
    }
    expect(won, "expected an ambush WIN within 30 seeded moves").not.toBeNull();
    const after = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    expect(after.alignment).toBe(won!.alignmentBefore + COMBAT_CONFIG.SELF_DEFENSE_ALIGNMENT);
    expect(COMBAT_CONFIG.SELF_DEFENSE_ALIGNMENT).toBeGreaterThan(0);
  });

  it("winning an NPC-initiated encounter advances goals — the ambush kill IS an npc_defeated action", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: 600 });
    // Overwhelming defender: any ambush resolves as a player win.
    await db
      .update(ships)
      .set({ fighters: 100_000, shields: 5_000, torps: 500, hull: 5_000 })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));

    let won = false;
    for (let s = 1; s <= 30 && !won; s++) {
      const result = await movePlayer(db, {
        playerId: a.playerId,
        fromSector: s % 2 === 1 ? 1 : 2,
        toSector: s % 2 === 1 ? 2 : 1,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(s * 101) },
      });
      if (result.npcEncounter?.ambush?.winner === "player") won = true;
    }
    expect(won, "expected an ambush WIN within 30 seeded moves").toBe(true);

    // The bug: the kill showed in stats but the goals/events stream never
    // heard about it — 'pirate-scourge' (npc_defeated, npcType PIRATE) sat
    // at zero forever. One win = one action = progress 1.
    const [goal] = await db
      .select()
      .from(playerGoals)
      .where(and(eq(playerGoals.playerId, a.playerId), eq(playerGoals.goalId, "pirate-scourge")));
    expect(goal, "encounter win must create the pirate-scourge progress row").toBeDefined();
    expect(goal!.progress).toBe(1);
  });

  it("the FSS Writ of the Council waves through patrols entirely — no transponder module, no federation side", async () => {
    const g = await npcWorld();
    // NEUTRAL captain: the transponder module would refuse them (fed-side only).
    const a = await enroll(g, { sector: 1, alignment: 0 });

    // Control: a plain hull meets the certain patrol.
    const control = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 1,
      toSector: 2,
      npc: { tables: certainPatrols(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(7) },
    });
    expect(control.npcEncounter?.npcType).toBe("PATROL");
    await db.delete(npcs).where(eq(npcs.galaxyId, g));
    await db.delete(pendingCombat).where(eq(pendingCombat.playerId, a.playerId));

    // The commission: same captain, same seed, Writ hull — the patrol never materializes.
    await db
      .update(ships)
      .set({ classKey: "fss_writ_of_the_council" })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const writRun = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 2,
      toSector: 1,
      npc: { tables: certainPatrols(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(7) },
    });
    expect(writRun.npcEncounter).toBeNull();
    expect(await db.select().from(npcs).where(eq(npcs.galaxyId, g))).toEqual([]); // deleted in-tx, never materialized
  });

  it("no spawns in safe/federation territory or beyond density caps", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1 });
    const result = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 1,
      toSector: 0, // federation territory
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(1) },
    });
    expect(result.npcEncounter).toBeNull();
  });
});

describe("warp interruption", () => {
  it("an interrupted warp stops mid-route, refunds unused turns, and rolls an encounter", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: -600 });
    // Visit the chain legitimately, then warp back with certain interruption.
    for (const [from, to] of [[1, 2], [2, 3], [3, 4], [4, 5]] as const) {
      await movePlayer(db, { playerId: a.playerId, fromSector: from, toSector: to });
    }
    // Warp drive on the ship.
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db.update(ships).set({ upgrades: { warpDrive: { installed: true, level: 1 } } }).where(eq(ships.id, ship!.id));

    const tables = certainPirates();
    tables.warpInterruptJourneyCap = 0.999; // effectively always interrupt on hop 1
    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    const result = await warpTo(db, {
      playerId: a.playerId,
      toSector: 2, // 3 hops from 5 (sector 1 was the never-visited start — v1 quirk)
      npc: { tables, shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(3) },
    });

    expect(result.interrupted).toBe(true);
    expect(result.route.length).toBeLessThan(3);
    expect(result.refunded).toBeGreaterThan(0);
    expect(result.player.turns).toBe(before.turns - result.cost); // cost is already net of refund
    expect(result.player.sectorNumber).toBe(result.route[result.route.length - 1]);
    expect(result.npcEncounter).not.toBeNull(); // the thing that stopped you
    // Real alignment mid-warp: −600 is a fellow traveller — never an ambush.
    expect(result.npcEncounter!.aggressive).toBe(false);
    expect(result.npcEncounter!.ambush).toBeNull();
  });

  /** Shared rig for the real-state warp tests: visited chain + warp drive.
   * Galaxy encounter rate cranked to 1.0 so the per-hop interruption roll
   * (min(baseRate, journey cap)) actually bites under the test seeds. */
  async function warpRig(alignment: number) {
    const g = await npcWorld();
    await db.update(galaxies).set({ config: { combat: { npcEncounterRate: 1 } } }).where(eq(galaxies.id, g));
    const a = await enroll(g, { sector: 1, alignment });
    for (const [from, to] of [[1, 2], [2, 3], [3, 4], [4, 5]] as const) {
      await movePlayer(db, { playerId: a.playerId, fromSector: from, toSector: to });
    }
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    await db
      .update(ships)
      .set({ upgrades: { warpDrive: { installed: true, level: 1 } }, fighters: 300, shields: 400, torps: 50 })
      .where(eq(ships.id, ship!.id));
    return { g, a };
  }

  /** Warp between the middle sectors, always ≥2 hops so interruption can bite. */
  async function seededInterruptibleWarp(g: string, playerId: string, tables: NpcTablesConfig, seed: number) {
    const [row] = await db.select().from(players).where(eq(players.id, playerId));
    await db.update(players).set({ turns: 250 }).where(eq(players.id, playerId)); // refill (turns_bounds caps at max)
    // Every contact stays alive between runs — retire them so density caps
    // never suppress the forced spawn under test.
    await db.update(npcs).set({ alive: false }).where(eq(npcs.galaxyId, g));
    const toSector = row!.sectorNumber >= 4 ? 2 : 5; // sector 1 stays never-visited (v1 quirk)
    return warpTo(db, { playerId, toSector, npc: { tables, shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(seed) } });
  }

  it("a pirate-aligned player (< −300) is NEVER ambushed mid-warp — v1's neutral-mid-warp quirk stays dead", async () => {
    const { g, a } = await warpRig(-600);
    const tables = certainPirates();
    tables.warpInterruptJourneyCap = 0.999; // interruption near-certain every journey
    let interruptions = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const result = await seededInterruptibleWarp(g, a.playerId, tables, seed * 977);
      if (result.interrupted) {
        interruptions++;
        expect(result.npcEncounter, `interrupted warp (seed ${seed * 977}) must produce the contact`).not.toBeNull();
      }
      if (result.npcEncounter) {
        expect(result.npcEncounter.aggressive).toBe(false);
        expect(result.npcEncounter.ambush).toBeNull();
        expect(result.npcEncounter.pendingExpiresAt).not.toBeNull();
      }
    }
    expect(interruptions).toBeGreaterThan(0);
  });

  it("a fed-bountied player gets patrol shoot-on-sight mid-warp; without heat the same patrol just scans", async () => {
    // Contrast case first: neutral, no bounty — patrols never ambush.
    const calm = await warpRig(0);
    const calmTables = certainPatrols();
    calmTables.warpInterruptJourneyCap = 0.999;
    const calmRun = await seededInterruptibleWarp(calm.g, calm.a.playerId, calmTables, 3);
    expect(calmRun.interrupted).toBe(true);
    expect(calmRun.npcEncounter).not.toBeNull();
    expect(calmRun.npcEncounter!.npcType).toBe("PATROL");
    expect(calmRun.npcEncounter!.aggressive).toBe(false);

    // Now with an active federation bounty: the override fires mid-warp too.
    const hot = await warpRig(0);
    await db.insert(bounties).values({
      galaxyId: hot.g,
      targetPlayerId: hot.a.playerId,
      source: "federation",
      amount: 10_000,
      status: "active",
      expiresAt: null, // faction warrants have no fixed expiry (they lapse when heat cools, #415)
    });
    // Shoot-on-sight needs heat ABOVE the threshold (#415, default 2), fresh.
    await db
      .update(players)
      .set({ stats: { federationKills: 3, federationHeatAt: Date.now() } })
      .where(eq(players.id, hot.a.playerId));
    const hotTables = certainPatrols();
    hotTables.warpInterruptJourneyCap = 0.999;
    const hotRun = await seededInterruptibleWarp(hot.g, hot.a.playerId, hotTables, 3);
    expect(hotRun.interrupted).toBe(true);
    expect(hotRun.npcEncounter).not.toBeNull();
    expect(hotRun.npcEncounter!.npcType).toBe("PATROL");
    expect(hotRun.npcEncounter!.aggressive).toBe(true); // shoot on sight
    expect(hotRun.npcEncounter!.ambush).not.toBeNull();
  });

  it("bug #3: an IMMUNE player is never interrupted — no 'stopped by nothing' warps", async () => {
    const { g, a } = await warpRig(-600);
    const tables = certainPirates();
    tables.warpInterruptJourneyCap = 0.999; // interruption near-certain every journey

    // Under a defense contract: the roll is skipped entirely, so no journey is
    // truncated with `interrupted:true, npcEncounter:null` (the live symptom).
    await db.update(players).set({ pvpImmuneUntil: new Date(Date.now() + 2 * 3600_000) }).where(eq(players.id, a.playerId));
    for (let seed = 1; seed <= 6; seed++) {
      const shielded = await seededInterruptibleWarp(g, a.playerId, tables, seed * 977);
      expect(shielded.interrupted, `seed ${seed * 977} interrupted a contract holder`).toBe(false);
      expect(shielded.npcEncounter).toBeNull();
      expect(shielded.refunded).toBe(0);
    }

    // Contract lapses → the same tables and seeds interrupt again.
    await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, a.playerId));
    let interruptions = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const exposed = await seededInterruptibleWarp(g, a.playerId, tables, seed * 977);
      if (exposed.interrupted) {
        interruptions++;
        expect(exposed.npcEncounter, "a real interruption always names its cause").not.toBeNull();
        expect(exposed.refunded).toBeGreaterThan(0); // refunds still work
      }
    }
    expect(interruptions).toBeGreaterThan(0);
  });

  it("ghost interrupt: when no mid-hop can host a contact, the warp finishes the planned route", async () => {
    // Last-resort safety net: interrupt wants to fire, but every mid hop is a
    // safe zone so the pre-check refuses to truncate. Journey completes
    // quietly. Density no longer causes ghosts — forceSpawn ignores caps.
    const { g, a } = await warpRig(-600);
    const tables = certainPirates();
    tables.warpInterruptJourneyCap = 0.999;

    await db
      .update(sectors)
      .set({ safeZone: true })
      .where(and(eq(sectors.galaxyId, g), inArray(sectors.number, [2, 3, 4])));

    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    const toSector = before.sectorNumber >= 4 ? 2 : 5;
    await db.update(sectors).set({ safeZone: false }).where(and(eq(sectors.galaxyId, g), eq(sectors.number, toSector)));

    await db.update(players).set({ turns: 250 }).where(eq(players.id, a.playerId));
    await db.update(npcs).set({ alive: false }).where(eq(npcs.galaxyId, g));

    const result = await warpTo(db, {
      playerId: a.playerId,
      toSector,
      npc: { tables, shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(3) },
    });

    expect(result.interrupted, "unhostable hops must not report interrupted").toBe(false);
    expect(result.refunded).toBe(0);
    expect(result.player.sectorNumber).toBe(toSector);
    expect(result.route[result.route.length - 1]).toBe(toSector);
    expect(result.plannedHops).toBe(result.hopsCompleted);
    expect(result.plannedHops).toBeGreaterThan(1);
    expect(result.cost).toBeGreaterThan(0);
    expect(result.player.turns).toBe(250 - result.cost);
  });

  it("density-capped sector still yields a forced interrupt contact", async () => {
    const { g, a } = await warpRig(-600);
    const tables = certainPirates();
    tables.warpInterruptJourneyCap = 0.999;
    tables.types.PIRATE!.maxPerSector = 1;

    const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
    await db.update(players).set({ turns: 250 }).where(eq(players.id, a.playerId));
    const toSector = row!.sectorNumber >= 4 ? 2 : 5;

    // Pack every sector on the route (incl. mid hops) to the pirate density cap.
    for (const n of [1, 2, 3, 4, 5]) {
      await db.insert(npcs).values({
        galaxyId: g,
        name: `Cap ${n}`,
        npcType: "PIRATE",
        tier: 1,
        sectorNumber: n,
        stats: { fighters: 10, shields: 10, attack: 1, defense: 1, holdCapacity: 0, warpLevel: 0 },
        alive: true,
      });
    }

    const result = await warpTo(db, {
      playerId: a.playerId,
      toSector,
      npc: { tables, shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(3) },
    });

    expect(result.interrupted).toBe(true);
    expect(result.npcEncounter, "crowded sector must still produce the interrupt contact").not.toBeNull();
    expect(result.npcEncounter!.npcType).toBe("PIRATE");
    expect(result.plannedHops).toBeGreaterThan(result.hopsCompleted);
  });

  it("true interrupt exposes plannedHops > hopsCompleted for the client toast", async () => {
    const { a } = await warpRig(-600);
    const tables = certainPirates();
    tables.warpInterruptJourneyCap = 0.999;
    const result = await seededInterruptibleWarp(
      (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.galaxyId,
      a.playerId,
      tables,
      3
    );
    expect(result.interrupted).toBe(true);
    expect(result.npcEncounter).not.toBeNull();
    expect(result.plannedHops).toBeGreaterThan(result.hopsCompleted);
    expect(result.hopsCompleted).toBe(result.route.length);
  });
});

describe("NPC combat consequences (2026-08-04 balance ruling)", () => {
  it("bug #5: dying to an NPC grants the standard post-loss immunity (respawn protection)", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: 600 }); // fed-aligned: pirates ambush
    // Paper ship: any lost ambush spills ≥1 hull damage and destroys.
    await db
      .update(ships)
      .set({ fighters: 0, shields: 0, torps: 0, hull: 1 })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    expect((await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.pvpImmuneUntil).toBeNull();

    let killed = false;
    for (let s = 1; s <= 40 && !killed; s++) {
      const [row] = await db.select().from(players).where(eq(players.id, a.playerId));
      await db.update(players).set({ turns: 250 }).where(eq(players.id, a.playerId));
      const from = row!.sectorNumber;
      const to = from === 1 ? 2 : 1;
      if (from !== 1 && from !== 2) await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId));
      const result = await movePlayer(db, {
        playerId: a.playerId,
        fromSector: from === 1 || from === 2 ? from : 1,
        toSector: from === 1 || from === 2 ? to : 2,
        npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(s * 101) },
      });
      killed = result.npcEncounter?.ambush?.shipDestroyed ?? false;
      if (!killed) {
        await db
          .update(ships)
          .set({ fighters: 0, shields: 0, torps: 0, hull: 1 })
          .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
        await db.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, a.playerId));
      }
    }
    expect(killed, "expected an NPC kill within 40 seeded moves").toBe(true);

    // The victim respawns protected — no insta-ambush at 0 turns.
    const [victim] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(victim!.pvpImmuneUntil).toBeInstanceOf(Date);
    expect(victim!.pvpImmuneUntil!.getTime()).toBeGreaterThan(Date.now());

    // 2026-10-08: an ambush death is a death (it used to read 0 forever)…
    expect((victim!.stats as Record<string, number>).deaths).toBe(1);
    // …and every ambush reaches the fight record, NPC as the aggressor.
    const logs = await db.select().from(combatLogs).where(eq(combatLogs.defenderPlayerId, a.playerId));
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.every((l) => l.kind === "ambush" && l.attackerPlayerId === null && l.npcId !== null)).toBe(true);
    expect(logs.filter((l) => (l.outcome as { shipDestroyed?: boolean }).shipDestroyed)).toHaveLength(1);
  });

  it("a surviving NPC keeps its wounds, and losing pays no XP", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: 0 });
    await db
      .update(ships)
      .set({ fighters: 5, shields: 5, torps: 0, hull: 500 })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const [boss] = await db
      .insert(npcs)
      .values({
        galaxyId: g,
        name: "Adm. Aster Vale",
        npcType: "PATROL",
        tier: 5,
        sectorNumber: 1,
        stats: { fighters: 750, shields: 700, torps: 125 },
        named: true,
        bounty: 100_000,
      })
      .returning();
    const [before] = await db.select().from(players).where(eq(players.id, a.playerId));

    const fight = await initiateCombat(db, {
      playerId: a.playerId,
      target: { kind: "npc", npcId: boss!.id },
      allowRetreat: false,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      market: DEFAULT_MARKET_CATALOG,
      seed: 11,
    });
    expect(fight.result.winner).toBe("defender"); // the boss wins, as bosses do

    // Attrition STICKS: the boss is measurably softer than it spawned, with
    // its spawn strength captured for the lifecycle tick to heal back.
    const [wounded] = await db.select().from(npcs).where(eq(npcs.id, boss!.id));
    const stats = wounded!.stats as Record<string, number>;
    expect(stats.fighters).toBeLessThan(750);
    expect(stats.baseFighters).toBe(750);
    expect(stats.shields).toBeLessThan(700);

    // Losing is no longer an XP faucet at 1 turn a pull.
    const [after] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(after!.xp).toBe(before!.xp);
  });
});

describe("combat immunity vs NPCs (2026-08-02 amendment)", () => {
  it("an immune player triggers NO encounter — ordinary spawns AND named bosses suppressed; lapses cleanly", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: 600 }); // fed-aligned: pirates would ambush
    // Resident alwaysAmbush boss in the destination — the strongest gate.
    await db.insert(npcs).values({
      galaxyId: g,
      name: "Grim Tally",
      npcType: "PIRATE",
      tier: 1,
      sectorNumber: 2,
      stats: { fighters: 1, shields: 1, torps: 0 },
      named: true,
      bounty: 75_000,
      behavior: { alwaysAmbush: true },
    });
    await db.update(players).set({ pvpImmuneUntil: new Date(Date.now() + 60_000) }).where(eq(players.id, a.playerId));

    const shielded = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 1,
      toSector: 2,
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(5) },
    });
    expect(shielded.npcEncounter).toBeNull(); // boss suppressed too
    // Nothing materialized either — the roll never ran.
    expect(await db.select().from(npcs).where(and(eq(npcs.galaxyId, g), eq(npcs.named, false)))).toEqual([]);

    // Both directions: immunity lapsed → the same tables meet a contact again.
    await db.update(players).set({ pvpImmuneUntil: new Date(Date.now() - 1_000) }).where(eq(players.id, a.playerId));
    const exposed = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 2,
      toSector: 1,
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(5) },
    });
    expect(exposed.npcEncounter).not.toBeNull();
  });

  it("initiateCombat against an NPC is IMMUNE while immune — pending confirm can't be forced either", async () => {
    const g = await npcWorld();
    const a = await enroll(g, { sector: 1, alignment: -600 }); // fellow traveller → contact goes pending
    const move = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 1,
      toSector: 2,
      npc: { tables: certainPirates(), shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(5) },
    });
    expect(move.npcEncounter?.pendingExpiresAt).not.toBeNull();

    // Contract bought AFTER the contact was filed — the ambush can't be committed.
    await db.update(players).set({ pvpImmuneUntil: new Date(Date.now() + 60_000) }).where(eq(players.id, a.playerId));
    await expect(a.caller.combat.confirm()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("combat immunity"),
    });
    // Symmetry with PvP: an immune player can't initiate against NPCs either.
    await expect(a.caller.combat.initiate({ npcId: move.npcEncounter!.npcId })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("combat immunity"),
    });
  });
});
