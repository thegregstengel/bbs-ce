/**
 * NPC living world — lifecycle sweep (despawn TTL / wander / traveling
 * traders / sighting rumors) over real Postgres, plus the named-NPC behavior
 * flags (alwaysAmbush, bounty payout + public feed event, contraband drop).
 * The sweep is driven exactly as the worker drives it (runNpcLifecycleTick),
 * with injected RNG for determinism.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  createDb,
  galaxies,
  npcs,
  outboxEvents,
  pendingCombat,
  players,
  ports,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedShipCatalog,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_NPC_TABLES,
  DEFAULT_SHIP_CATALOG,
  seededRng,
  type NamedNpcBehavior,
  type NpcTablesConfig,
  type Region,
} from "@bbs/domain";
import { applyPass, passLedger, runNpcLifecycleTick, STANDARD_PASS_SEQUENCE } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { movePlayer } from "../repos/nav.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Tables with lifecycle pinned for determinism: always wander, 2h TTL. */
function alwaysWander(overrides: Partial<NonNullable<NpcTablesConfig["lifecycle"]>> = {}): NpcTablesConfig {
  const t = structuredClone(DEFAULT_NPC_TABLES);
  t.lifecycle = { ...t.lifecycle, wanderChance: 1, ...overrides };
  return t;
}

interface SectorSpec {
  number: number;
  region?: Region;
  territory?: "federation" | "pirate" | "unincorporated";
}

/** Small hand-built world: explicit sectors + bidirectional links. */
async function world(specs: SectorSpec[], links: Array<[number, number]>) {
  const id = `lw-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: specs.length, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    specs.map((s) => ({
      galaxyId: id,
      number: s.number,
      gridX: s.number,
      gridY: 0,
      region: s.region ?? ("middle" as const),
      territory: s.territory ?? ("unincorporated" as const),
    }))
  );
  if (links.length > 0) {
    await db.insert(sectorLinks).values(
      links.flatMap(([a, b]) => [
        { galaxyId: id, fromSector: a, toSector: b },
        { galaxyId: id, fromSector: b, toSector: a },
      ])
    );
  }
  return id;
}

type NpcSeed = Partial<typeof npcs.$inferInsert> & { sectorNumber: number };

async function spawnNpc(galaxyId: string, seed: NpcSeed) {
  const [row] = await db
    .insert(npcs)
    .values({
      galaxyId,
      name: "Raider Skiff",
      npcType: "PIRATE",
      tier: 2,
      stats: { fighters: 20, shields: 20, torps: 5 },
      ...seed,
    })
    .returning();
  return row!;
}

async function enroll(galaxyId: string, opts: { sector?: number; alignment?: number } = {}) {
  const uid = `lw-uid-${randomUUID().slice(0, 16)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Lw ${randomUUID().replace(/-/g, "").slice(0, 8)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 100_000, sectorNumber: opts.sector ?? 1, alignment: opts.alignment ?? 0 })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

const HOURS = 3_600_000;

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "lw-tests");
  await seedShipCatalog(db, "lw-tests");
  await seedOrdnanceCatalog(db, "lw-tests");
  await seedNpcTables(db, "lw-tests");
});

describe("despawn TTL (the rot-bug fix)", () => {
  it("removes stale transients (and old corpses) but never pending-protected or named NPCs", async () => {
    const g = await world([{ number: 0 }, { number: 1 }], [[0, 1]]);
    const old = new Date(Date.now() - 3 * HOURS);
    const stale = await spawnNpc(g, { sectorNumber: 1, createdAt: old });
    const corpse = await spawnNpc(g, { sectorNumber: 1, createdAt: old, alive: false });
    const fresh = await spawnNpc(g, { sectorNumber: 1 });
    const protectedNpc = await spawnNpc(g, { sectorNumber: 1, createdAt: old });
    const named = await spawnNpc(g, {
      sectorNumber: 1,
      name: "Redmaw Vex",
      title: "the Warlord",
      named: true,
      createdAt: old,
    });
    // A player is mid-decision on protectedNpc — the sweep must not yank it.
    const a = await enroll(g, { sector: 1 });
    await db
      .insert(pendingCombat)
      .values({ playerId: a.playerId, npcId: protectedNpc.id, seed: 1, expiresAt: new Date(Date.now() + 10 * 60_000) });

    const result = await runNpcLifecycleTick(db, g, DEFAULT_NPC_TABLES, { rng: () => 0.99 }); // suppress wander
    expect(result.despawned).toBe(2); // stale + corpse

    const left = new Set((await db.select({ id: npcs.id }).from(npcs).where(eq(npcs.galaxyId, g))).map((r) => r.id));
    expect(left.has(stale.id)).toBe(false);
    expect(left.has(corpse.id)).toBe(false);
    expect(left.has(fresh.id)).toBe(true); // under TTL
    expect(left.has(protectedNpc.id)).toBe(true); // pending combat shield
    expect(left.has(named.id)).toBe(true); // named are despawn-immune
  });

  it("respects a config TTL override", async () => {
    const g = await world([{ number: 0 }, { number: 1 }], [[0, 1]]);
    await spawnNpc(g, { sectorNumber: 1, createdAt: new Date(Date.now() - 20 * 60_000) });
    const tables = structuredClone(DEFAULT_NPC_TABLES);
    tables.lifecycle = { ...tables.lifecycle, ttlMinutes: 15 };
    const result = await runNpcLifecycleTick(db, g, tables, { rng: () => 0.99 });
    expect(result.despawned).toBe(1); // 20min old > 15min TTL
  });
});

describe("attrition regen (2026-08-04 balance ruling)", () => {
  it("heals a wounded NPC back toward SPAWN strength, never past it, and leaves whole NPCs alone", async () => {
    const g = await world([{ number: 1 }], []);
    // A boss ground down in earlier fights: base* keys are the spawn strength
    // the damage sites captured.
    const wounded = await spawnNpc(g, {
      sectorNumber: 1,
      stats: { fighters: 10, shields: 0, torps: 5, baseFighters: 100, baseShields: 80, baseTorps: 5 },
    });
    const untouched = await spawnNpc(g, { sectorNumber: 1, stats: { fighters: 20, shields: 20, torps: 5 } });
    const tables = structuredClone(DEFAULT_NPC_TABLES);
    tables.attrition = { persistent: true, regenPerTick: 0.25 };

    await runNpcLifecycleTick(db, g, tables, { rng: () => 0.99 }); // suppress wander
    const [healed] = await db.select().from(npcs).where(eq(npcs.id, wounded.id));
    const stats = healed!.stats as Record<string, number>;
    expect(stats.fighters).toBe(35); // 10 + 25% of 100
    expect(stats.shields).toBe(20);
    expect(stats.torps).toBe(5); // already at baseline

    // Four more ticks cannot overshoot the spawn strength.
    for (let i = 0; i < 4; i++) await runNpcLifecycleTick(db, g, tables, { rng: () => 0.99 });
    const [full] = await db.select().from(npcs).where(eq(npcs.id, wounded.id));
    expect((full!.stats as Record<string, number>).fighters).toBe(100);
    expect((full!.stats as Record<string, number>).shields).toBe(80);

    // An NPC that was never wounded carries no baseline and is never touched.
    const [same] = await db.select().from(npcs).where(eq(npcs.id, untouched.id));
    expect(same!.stats).toEqual({ fighters: 20, shields: 20, torps: 5 });
  });

  it("regen is config-driven: regenPerTick 0 leaves the wounds open", async () => {
    const g = await world([{ number: 1 }], []);
    const wounded = await spawnNpc(g, { sectorNumber: 1, stats: { fighters: 1, shields: 1, torps: 0, baseFighters: 50 } });
    const tables = structuredClone(DEFAULT_NPC_TABLES);
    tables.attrition = { persistent: true, regenPerTick: 0 };
    await runNpcLifecycleTick(db, g, tables, { rng: () => 0.99 });
    const [still] = await db.select().from(npcs).where(eq(npcs.id, wounded.id));
    expect((still!.stats as Record<string, number>).fighters).toBe(1);
  });
});

describe("wander", () => {
  it("moves a transient to a linked sector but never across a territory hard block", async () => {
    // Pirate at 1: only neighbor is federation space — hard-blocked, stays put.
    const blockedWorld = await world([{ number: 1 }, { number: 2, territory: "federation" }], [[1, 2]]);
    const pinned = await spawnNpc(blockedWorld, { sectorNumber: 1 });
    const r1 = await runNpcLifecycleTick(db, blockedWorld, alwaysWander(), { rng: seededRng(3) });
    expect(r1.moved).toBe(0);
    expect((await db.select().from(npcs).where(eq(npcs.id, pinned.id)))[0]!.sectorNumber).toBe(1);

    // Same shape, unincorporated neighbor — the pirate walks.
    const openWorld = await world([{ number: 1 }, { number: 2 }], [[1, 2]]);
    const walker = await spawnNpc(openWorld, { sectorNumber: 1 });
    const r2 = await runNpcLifecycleTick(db, openWorld, alwaysWander(), { rng: seededRng(3) });
    expect(r2.moved).toBe(1);
    expect((await db.select().from(npcs).where(eq(npcs.id, walker.id)))[0]!.sectorNumber).toBe(2);

    // Patrols are blocked out of pirate territory the same way.
    const pirateWorld = await world([{ number: 1 }, { number: 2, territory: "pirate" }], [[1, 2]]);
    const patrol = await spawnNpc(pirateWorld, { sectorNumber: 1, npcType: "PATROL", name: "Federation Patrol Cutter" });
    const r3 = await runNpcLifecycleTick(db, pirateWorld, alwaysWander(), { rng: seededRng(3) });
    expect(r3.moved).toBe(0);
    expect((await db.select().from(npcs).where(eq(npcs.id, patrol.id)))[0]!.sectorNumber).toBe(1);
  });

  it("skips the move when the destination is at its density cap", async () => {
    // 1 (outer) ↔ 2 (middle). The three residents at 2 are NAMED pirates
    // confined to middle — they cannot vacate — so sector 2 sits pinned at
    // the PIRATE cap (3) and the transient wanderer at 1 must stay put.
    const g = await world([{ number: 1, region: "outer" }, { number: 2, region: "middle" }], [[1, 2]]);
    for (let i = 0; i < 3; i++) {
      await spawnNpc(g, {
        sectorNumber: 2,
        name: `Resident ${i}`,
        named: true,
        behavior: { roamRegions: ["middle"] } satisfies NamedNpcBehavior,
      });
    }
    const wanderer = await spawnNpc(g, { sectorNumber: 1 });
    const result = await runNpcLifecycleTick(db, g, alwaysWander(), { rng: seededRng(9) });
    expect(result.moved).toBe(0); // residents confined, wanderer capped out
    expect((await db.select().from(npcs).where(eq(npcs.id, wanderer.id)))[0]!.sectorNumber).toBe(1);
  });
});

describe("named NPC roaming + sighting rumors", () => {
  it("roams only inside its region band and emits a fuzzed PUBLIC sighting rumor", async () => {
    // 10(outer) links to 11(middle — out of band) and 12(outer — in band).
    const g = await world(
      [
        { number: 10, region: "outer" },
        { number: 11, region: "middle" },
        { number: 12, region: "outer" },
        { number: 13, region: "outer" },
      ],
      [
        [10, 11],
        [10, 12],
        [12, 13],
      ]
    );
    const behavior: NamedNpcBehavior = { roamRegions: ["outer"], rumorFrequency: 1 };
    const vex = await spawnNpc(g, {
      sectorNumber: 10,
      name: "Redmaw Vex",
      title: "the Warlord",
      npcType: "PIRATE",
      tier: 5,
      named: true,
      bounty: 150_000,
      behavior,
    });

    const result = await runNpcLifecycleTick(db, g, alwaysWander(), { rng: seededRng(21) });
    expect(result.moved).toBe(1);
    expect(result.rumors).toBe(1);

    const [after] = await db.select().from(npcs).where(eq(npcs.id, vex.id));
    expect(after!.sectorNumber).toBe(12); // 11 is out of band — the ONLY legal hop is 12

    const [rumor] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "NamedNpcSighted")))
      .orderBy(desc(outboxEvents.id))
      .limit(1);
    expect(rumor).toBeTruthy();
    expect(rumor!.playerId).toBeNull(); // PUBLIC feed post
    const payload = rumor!.payload as { name: string; title: string; nearSector: number };
    expect(payload.name).toBe("Redmaw Vex");
    expect(payload.title).toBe("the Warlord");
    expect(payload.nearSector).not.toBe(12); // fuzzed — never the exact sector
    expect([10, 11, 13]).toContain(payload.nearSector); // within rumorFuzzHops (2) of the truth
  });

  it("honors a low per-NPC rumor frequency (the Phantom stays dark)", async () => {
    const g = await world(
      [
        { number: 10, region: "outer" },
        { number: 12, region: "outer" },
      ],
      [[10, 12]]
    );
    await spawnNpc(g, {
      sectorNumber: 10,
      name: "Saber Quill",
      title: "the Phantom",
      named: true,
      behavior: { roamRegions: ["outer"], rumorFrequency: 0 } satisfies NamedNpcBehavior,
    });
    const result = await runNpcLifecycleTick(db, g, alwaysWander(), { rng: seededRng(5) });
    expect(result.moved).toBe(1);
    expect(result.rumors).toBe(0);
  });
});

describe("traveling traders", () => {
  it("picks a port destination in the hop band, walks one BFS hop per move, and docks on arrival", async () => {
    // Line 0-1-2-3-4-5, port at 4: from 1 that is exactly 3 hops (in the 3-10 band).
    const g = await world(
      [0, 1, 2, 3, 4, 5].map((n) => ({ number: n })),
      [
        [0, 1],
        [1, 2],
        [2, 3],
        [3, 4],
        [4, 5],
      ]
    );
    await db.insert(ports).values({ galaxyId: g, sectorNumber: 4, name: "Dock Target", archetype: "standard" });
    const trader = await spawnNpc(g, { sectorNumber: 1, npcType: "TRADER", name: "Cargo Hauler", tier: 2 });

    const tick = () => runNpcLifecycleTick(db, g, alwaysWander(), { rng: seededRng(13) });

    await tick(); // destination assigned + first hop
    let [row] = await db.select().from(npcs).where(eq(npcs.id, trader.id));
    expect(row!.destinationSector).toBe(4); // the only port 3-10 hops out
    expect(row!.sectorNumber).toBe(2); // one hop along the path, not a teleport

    await tick();
    [row] = await db.select().from(npcs).where(eq(npcs.id, trader.id));
    expect(row!.sectorNumber).toBe(3);

    const final = await tick(); // arrives at 4 → docks
    expect(final.docked).toBe(1);
    expect(await db.select().from(npcs).where(eq(npcs.id, trader.id))).toHaveLength(0);
  });

  it("falls back to plain wandering when no port sits in the hop band", async () => {
    const g = await world([{ number: 1 }, { number: 2 }], [[1, 2]]); // portless world
    const trader = await spawnNpc(g, { sectorNumber: 1, npcType: "TRADER", name: "Cargo Hauler", tier: 2 });
    const result = await runNpcLifecycleTick(db, g, alwaysWander(), { rng: seededRng(3) });
    expect(result.moved).toBe(1);
    expect(result.docked).toBe(0);
    const [row] = await db.select().from(npcs).where(eq(npcs.id, trader.id));
    expect(row!.sectorNumber).toBe(2); // wandered
    expect(row!.destinationSector).toBeNull(); // nothing to walk toward
  });
});

describe("named_npcs@v2 generation", () => {
  it("applies the v2 roster (5+5, named, titled) and ledgers it; params patch the roster", async () => {
    const g = await world(
      [
        { number: 0, region: "fed_core", territory: "federation" },
        { number: 1, region: "fed_space", territory: "federation" },
        { number: 2, region: "inner" },
        { number: 3, region: "middle" },
        { number: 4, region: "outer" },
        { number: 5, region: "outer_rim" },
      ],
      [
        [0, 1],
        [1, 2],
        [2, 3],
        [3, 4],
        [4, 5],
      ]
    );
    const { rowCounts } = await applyPass(db, g, "named_npcs", "v2", {}, { market: DEFAULT_MARKET_CATALOG }, "lw-test");
    // 5 pirates + 5 federation officers + the 2 merchant princes the
    // mercenaries & trader-interactions spec §6 added to the roster.
    expect(rowCounts.npcs).toBe(12);
    const rows = await db.select().from(npcs).where(eq(npcs.galaxyId, g));
    expect(rows.filter((r) => r.named)).toHaveLength(12);
    expect(rows.filter((r) => r.npcType === "PIRATE")).toHaveLength(5);
    expect(rows.filter((r) => r.npcType === "PATROL")).toHaveLength(5);
    expect(rows.filter((r) => r.npcType === "TRADER")).toHaveLength(2);
    expect(rows.every((r) => r.title !== null)).toBe(true);
    const ledger = await passLedger(db, g);
    expect(ledger.find((r) => r.pass === "named_npcs")?.version).toBe("v2");
    // The standard sequence ships v2 for NEW galaxies (live ones keep their v1 ledger rows).
    expect(STANDARD_PASS_SEQUENCE.find((s) => s.pass === "named_npcs")?.version).toBe("v2");

    // World patch: a custom roster replaces the default wholesale — and validates.
    const g2 = await world([{ number: 0 }, { number: 1, region: "outer" }], [[0, 1]]);
    const custom = [
      {
        name: "Test Corsair",
        title: "the Understudy",
        npcType: "PIRATE",
        tier: 2,
        roamRegions: ["outer"],
        bounty: 1_000,
      },
    ];
    const patched = await applyPass(db, g2, "named_npcs", "v2", { roster: custom }, { market: DEFAULT_MARKET_CATALOG }, "lw-test");
    expect(patched.rowCounts.npcs).toBe(1);
    const [only] = await db.select().from(npcs).where(eq(npcs.galaxyId, g2));
    expect(only).toMatchObject({ name: "Test Corsair", title: "the Understudy", named: true, sectorNumber: 1 });
    await expect(
      applyPass(db, g2, "named_npcs", "v2", { roster: [{ ...custom[0]!, roamRegions: ["LAWLESS"] }] }, { market: DEFAULT_MARKET_CATALOG })
    ).rejects.toThrow(/unknown region/);
  });
});

describe("named NPC kill semantics", () => {
  it("pays the head-money bounty, posts a PUBLIC feed event and drops flagged contraband", async () => {
    const g = await world([{ number: 0 }, { number: 1 }], [[0, 1]]);
    const kord = await spawnNpc(g, {
      sectorNumber: 1,
      name: "Blackline Kord",
      title: "the Smuggler King",
      named: true,
      tier: 1,
      stats: { fighters: 1, shields: 1, torps: 0 }, // paper boss — the kill is the point
      bounty: 60_000,
      behavior: { contrabandDrop: { key: "stolen_equipment", units: 10 } } satisfies NamedNpcBehavior,
    });
    const a = await enroll(g, { sector: 1 });
    await db
      .update(ships)
      .set({ fighters: 300, shields: 400, torps: 50 })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits;

    let killed = false;
    for (let i = 0; i < 10 && !killed; i++) {
      const fight = await a.caller.combat.initiate({ npcId: kord.id, allowRetreat: false });
      killed = fight.target.killed;
      if (!killed) {
        await db
          .update(ships)
          .set({ fighters: 300, shields: 400, torps: 50, hull: 400 })
          .where(eq(ships.playerId, a.playerId));
      }
    }
    expect(killed).toBe(true);

    // Head money landed (loot credits ride on top — assert at least the bounty).
    const after = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!.credits;
    expect(after).toBeGreaterThanOrEqual(before + 60_000);

    // Once per season: the row stays dead.
    const [dead] = await db.select().from(npcs).where(eq(npcs.id, kord.id));
    expect(dead!.alive).toBe(false);
    expect(dead!.killedByPlayerId).toBe(a.playerId);

    // Public feed event.
    const [event] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "NamedNpcDefeated")))
      .limit(1);
    expect(event).toBeTruthy();
    expect(event!.playerId).toBeNull(); // public
    expect(event!.payload).toMatchObject({ name: "Blackline Kord", title: "the Smuggler King", bounty: 60_000 });

    // Contraband drop (Smuggler King flag) — lands as contraband cargo.
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
    const [lot] = await db
      .select()
      .from(shipCargo)
      .where(and(eq(shipCargo.shipId, ship!.id), eq(shipCargo.commodity, "stolen_equipment"), eq(shipCargo.contraband, true)));
    expect(lot).toBeTruthy();
    expect(lot!.units).toBe(10);
  });

  it("alwaysAmbush (the Butcher) jumps arrivals regardless of alignment", async () => {
    const g = await world([{ number: 1 }, { number: 2 }], [[1, 2]]);
    const tally = await spawnNpc(g, {
      sectorNumber: 2,
      name: "Grim Tally",
      title: "the Butcher",
      named: true,
      tier: 1,
      stats: { fighters: 1, shields: 1, torps: 0 },
      bounty: 75_000,
      behavior: { alwaysAmbush: true } satisfies NamedNpcBehavior,
    });
    // A -600 pirate fellow-traveller — ordinary pirates would NEVER ambush them.
    const a = await enroll(g, { sector: 1, alignment: -600 });
    await db
      .update(ships)
      .set({ fighters: 300, shields: 400, torps: 50 })
      .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));

    const quiet = structuredClone(DEFAULT_NPC_TABLES); // no ordinary spawns
    for (const type of Object.keys(quiet.types)) quiet.types[type]!.baseRate = 0;
    const result = await movePlayer(db, {
      playerId: a.playerId,
      fromSector: 1,
      toSector: 2,
      npc: { tables: quiet, shipCatalog: DEFAULT_SHIP_CATALOG, rng: seededRng(7) },
    });
    expect(result.npcEncounter).not.toBeNull();
    expect(result.npcEncounter!.npcId).toBe(tally.id); // the resident boss, not a fresh spawn
    expect(result.npcEncounter!.aggressive).toBe(true);
    expect(result.npcEncounter!.ambush).not.toBeNull();
  });
});
