/**
 * Nav module integration tests — real router over real Postgres, hand-seeded
 * mini-galaxy (the generator arrives at S1.4).
 *
 * Topology per fixture:  0 ↔ 1 ↔ 2,  0 → 3 (one-way),  port@1, planet@2,
 * landmark@3, wormhole 1 ↔ 4 (stable), hazard@2, NPC@1.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  gameConfig,
  hazards,
  landmarks,
  npcs,
  planets,
  players,
  ports,
  seasons,
  sectorLinks,
  sectors,
  wormholes,
  type Db,
} from "@bbs/db";
import { createCallerFactory, type RequestContext } from "@bbs/contracts";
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

/** Seed the fixture galaxy + season; returns ids and the seeded wormhole id. */
async function createWorld() {
  const id = `nav-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 5, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });

  const regionFor = (n: number) => (n === 0 ? ("fed_core" as const) : ("middle" as const));
  await db.insert(sectors).values([0, 1, 2, 3, 4].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: regionFor(n) })));
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 2), { galaxyId: id, fromSector: 0, toSector: 3 }]);

  await db.insert(ports).values({ galaxyId: id, sectorNumber: 1, name: "Port One", archetype: "trade_hub" });
  await db.insert(planets).values({ galaxyId: id, sectorNumber: 2, name: "Terra Two", planetType: "terran" });
  await db.insert(landmarks).values({ galaxyId: id, sectorNumber: 3, landmarkType: "ruins", name: "Old Ruins" });
  await db.insert(hazards).values({ galaxyId: id, sectorNumber: 2, hazardType: "asteroid_field", damage: 10 });
  // Inert hazard tuning: these suites assert movement mechanics, not hazard
  // rolls — a live 20% asteroid roll would flake (and can disable the
  // 15-shield starter scout). Hazard rolls get their own deterministic suite
  // (hazard.integration.test.ts).
  await db.insert(gameConfig).values({
    scope: `galaxy:${id}`,
    key: "hazard_damage",
    value: {
      types: { asteroid_field: { triggerChancePct: 0, damageMin: 10, damageMax: 20, effect: "shield_damage" } },
      warpTransitChanceMultiplier: 0.25,
    },
    updatedBy: "nav-tests",
  });
  await db.insert(npcs).values({ galaxyId: id, name: "Redjack", npcType: "PIRATE", tier: 1, sectorNumber: 1, stats: {} });
  const [wh] = await db
    .insert(wormholes)
    .values({ galaxyId: id, fromSector: 1, toSector: 4, bidirectional: true, stable: true })
    .returning();
  return { id, wormholeId: wh!.id };
}

async function enrolledCaller() {
  const uid = `nav-uid-${randomUUID().slice(0, 16)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Nav ${randomUUID().replace(/-/g, "").slice(0, 8)}` });
  const world = await createWorld();
  const { player } = await caller.player.joinSeason({ seasonId: world.id });
  return { caller, world, playerId: player.id };
}

beforeAll(() => {
  db = createDb(DATABASE_URL);
});

describe("nav.move", () => {
  it("moves to an adjacent sector for 1 turn and awards first-visit XP with POI bonuses", async () => {
    const { caller } = await enrolledCaller();

    const result = await caller.nav.move({ fromSector: 0, toSector: 1 });
    expect(result.player.sectorNumber).toBe(1);
    expect(result.player.turns).toBe(249);
    expect(result.exploration).toEqual({ firstVisit: true, xpAwarded: 35 }); // 10 base + 25 port
    expect(result.player.xp).toBe(35);

    // The returned view is the destination: port, NPC, wormhole, neighbors.
    expect(result.sector.number).toBe(1);
    expect(result.sector.ports.map((p) => p.name)).toEqual(["Port One"]);
    expect(result.sector.npcs.map((n) => n.name)).toEqual(["Redjack"]);
    expect(result.sector.wormholes).toHaveLength(1);
    expect(result.sector.wormholes[0]?.exitSector).toBe(4);
    expect(result.sector.wormholes[0]?.bidirectional).toBe(true);
    expect(result.sector.neighbors.map((n) => n.number).sort()).toEqual([0, 2]);
  });

  it("gives no XP on revisit, and planet/landmark bonuses match v1", async () => {
    const { caller } = await enrolledCaller();
    await caller.nav.move({ fromSector: 0, toSector: 1 });

    const toPlanet = await caller.nav.move({ fromSector: 1, toSector: 2 });
    expect(toPlanet.exploration.xpAwarded).toBe(60); // 10 + 50 planet

    const back = await caller.nav.move({ fromSector: 2, toSector: 1 });
    expect(back.exploration).toEqual({ firstVisit: false, xpAwarded: 0 });
    expect(back.player.xp).toBe(95);
    expect(back.player.turns).toBe(247);
    // distanceTraveled counts EVERY hop, revisits included — unlike
    // sectorsExplored (2: the revisit charted nothing new).
    expect(back.player.seasonStats.distanceTraveled).toBe(3);
    expect(back.player.seasonStats.sectorsExplored).toBe(2);
  });

  it("rejects non-adjacent, unknown, and stale-location moves with v1 semantics", async () => {
    const { caller } = await enrolledCaller();
    await expect(caller.nav.move({ fromSector: 0, toSector: 2 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.nav.move({ fromSector: 0, toSector: 99 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.nav.move({ fromSector: 1, toSector: 2 })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("not in that sector"),
    });
  });

  it("honors one-way links (0→3 passes, 3→0 is not adjacent)", async () => {
    const { caller } = await enrolledCaller();
    const out = await caller.nav.move({ fromSector: 0, toSector: 3 });
    expect(out.exploration.xpAwarded).toBe(110); // 10 + 100 landmark
    await expect(caller.nav.move({ fromSector: 3, toSector: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects moves with no turns remaining (CONFLICT, reset countdown message)", async () => {
    const { caller, playerId } = await enrolledCaller();
    await db.update(players).set({ turns: 0, lastTurnReset: new Date() }).where(eq(players.id, playerId));
    await expect(caller.nav.move({ fromSector: 0, toSector: 1 })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("No turns remaining"),
    });
  });

  it("requires an active enrollment", async () => {
    const uid = `nav-uid-${randomUUID().slice(0, 16)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "No Season" });
    await expect(caller.nav.move({ fromSector: 0, toSector: 1 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("nav.sector", () => {
  it("returns the current sector view for free, with visited flags on neighbors", async () => {
    const { caller } = await enrolledCaller();
    await caller.nav.move({ fromSector: 0, toSector: 1 });
    await caller.nav.move({ fromSector: 1, toSector: 2 });
    await caller.nav.move({ fromSector: 2, toSector: 1 });

    const { player, sector } = await caller.nav.sector();
    expect(player.turns).toBe(247); // free read
    expect(sector.number).toBe(1);
    expect(sector.neighbors).toEqual([
      { number: 0, visited: true }, // the spawn counts as visited at join (v2.0.8 — warp needs it)
      { number: 2, visited: true },
    ]);
    expect(sector.hazards).toEqual([]);
    expect(sector.players).toEqual([]); // self excluded
  });

  it("shows other live players in the sector", async () => {
    const a = await enrolledCaller();
    const uidB = `nav-uid-${randomUUID().slice(0, 16)}`;
    const b = callerFor(uidB);
    await b.player.bootstrap({ displayName: "Second Pilot" });
    await b.player.joinSeason({ seasonId: a.world.id });

    const { sector } = await a.caller.nav.sector();
    expect(sector.players.map((p) => p.handle)).toEqual(["Second Pilot"]);
  });
});

describe("nav.scan", () => {
  it("charges radius turns and reports counts at BFS distance", async () => {
    const { caller } = await enrolledCaller();
    const { player, sectors: found } = await caller.nav.scan({ radius: 2 });
    expect(player.turns).toBe(248);

    const byNumber = Object.fromEntries(found.map((s) => [s.number, s]));
    expect(byNumber[1]).toMatchObject({ distance: 1, portCount: 1, npcCount: 1, planetCount: 0 });
    expect(byNumber[3]).toMatchObject({ distance: 1, landmarkCount: 1 }); // via one-way link
    expect(byNumber[2]).toMatchObject({ distance: 2, planetCount: 1, hazardTypes: ["asteroid_field"] });
    expect(byNumber[4]).toBeUndefined(); // wormholes are not scan links
  });

  it("rejects out-of-range radii at the contract boundary", async () => {
    const { caller } = await enrolledCaller();
    await expect(caller.nav.scan({ radius: 4 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.nav.scan({ radius: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("nav.wormhole", () => {
  it("transits a stable wormhole both ways for 1 turn each, no exploration XP (v1 parity)", async () => {
    const { caller, world } = await enrolledCaller();
    await caller.nav.move({ fromSector: 0, toSector: 1 });

    const out = await caller.nav.wormhole({ wormholeId: world.wormholeId });
    expect(out.player.sectorNumber).toBe(4);
    expect(out.player.turns).toBe(248);
    expect(out.scattered).toBe(false);
    expect(out.player.xp).toBe(35); // move XP only — wormhole transit awards none

    const back = await caller.nav.wormhole({ wormholeId: world.wormholeId });
    expect(back.player.sectorNumber).toBe(1);
  });

  it("rejects transit from a sector the wormhole does not touch", async () => {
    const { caller, world } = await enrolledCaller();
    await expect(caller.nav.wormhole({ wormholeId: world.wormholeId })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(caller.nav.wormhole({ wormholeId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
