/**
 * #582 — "combat win counter stays near zero despite many wins". The only
 * WIN number any profile showed was the PvP-only `pvpWins`, so a captain
 * whose fights were against NPCs read 0. Every NPC win now counts
 * `stats.npcWins` (with `kills`) through pvpSettlement.countNpcWin, it rides
 * player.me seasonStats + utilities.publicProfile, and the combat_logs
 * backfill reconstructs the history idempotently.
 *
 * Configs are passed per call / read at galaxy scope, so a polluted global
 * game_config in a local dev DB can't steer these fights.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  combatLogs,
  createDb,
  galaxies,
  gameConfig,
  npcs,
  players,
  seasons,
  sectorLinks,
  sectors,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedShipCatalog,
  ships,
  users,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_CONTRABAND_CATALOG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_NPC_TABLES,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_SMUGGLING_CONFIG,
  seededRng,
  type NpcTablesConfig,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { movePlayer } from "../repos/nav.js";
import { initiateCombat } from "../repos/combat.js";
import { backfillNpcWins } from "../repos/npcWinsBackfill.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

function certainPirates(): NpcTablesConfig {
  const t = structuredClone(DEFAULT_NPC_TABLES);
  t.types.PIRATE!.baseRate = 1.0;
  t.types.PIRATE!.regionMultipliers.middle = 1.0;
  t.types.TRADER!.baseRate = 0;
  t.types.PATROL!.baseRate = 0;
  return t;
}

async function world() {
  const id = `npcwins-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 3, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    [0, 1, 2].map((n) => ({
      galaxyId: id,
      number: n,
      gridX: n,
      gridY: 0,
      region: n === 0 ? ("fed_core" as const) : ("middle" as const),
      territory: n === 0 ? ("federation" as const) : ("unincorporated" as const),
    }))
  );
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
    { galaxyId: id, fromSector: 1, toSector: 2 },
    { galaxyId: id, fromSector: 2, toSector: 1 },
  ]);
  // Galaxy-scoped pins: a polluted GLOBAL game_config in a local dev DB must
  // not steer the loot path (CI is the source of truth).
  await db.insert(gameConfig).values([
    { scope: `galaxy:${id}`, key: "contraband", value: DEFAULT_CONTRABAND_CATALOG, updatedBy: "npc-wins-tests" },
    { scope: `galaxy:${id}`, key: "smuggling_config", value: DEFAULT_SMUGGLING_CONFIG, updatedBy: "npc-wins-tests" },
  ]);
  return id;
}

async function enroll(galaxyId: string, uid = `npcw-uid-${randomUUID().slice(0, 15)}`) {
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Nw ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 100_000, sectorNumber: 1, alignment: 600 })
    .where(eq(players.id, player.id));
  // Overwhelming ship: every fight below is a player win.
  await db
    .update(ships)
    .set({ fighters: 100_000, shields: 5_000, torps: 500, hull: 5_000 })
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)));
  return { uid, caller, playerId: player.id };
}

const statsOf = async (playerId: string) =>
  ((await db.select().from(players).where(eq(players.id, playerId)))[0]!.stats ?? {}) as Record<string, number>;

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "npc-wins-tests");
  await seedShipCatalog(db, "npc-wins-tests");
  await seedOrdnanceCatalog(db, "npc-wins-tests");
  await seedNpcTables(db, "npc-wins-tests");
});

describe("#582 npcWins — the PvE win record", () => {
  it("a player-initiated NPC win counts npcWins AND kills, never pvpWins, and rides player.me + publicProfile", async () => {
    const g = await world();
    const a = await enroll(g);
    const [pirate] = await db
      .insert(npcs)
      .values({ galaxyId: g, name: "Scrap Raider", npcType: "PIRATE", tier: 1, sectorNumber: 1, stats: { fighters: 0, shields: 0, torps: 0, basePower: 0, escape: 0 } })
      .returning();

    const fight = await initiateCombat(db, {
      playerId: a.playerId,
      target: { kind: "npc", npcId: pirate!.id },
      allowRetreat: false,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      market: DEFAULT_MARKET_CATALOG,
      seed: 3, // win probability caps at 0.95 — this seed lands the win
    });
    expect(fight.result.winner).toBe("attacker");

    const stats = await statsOf(a.playerId);
    expect(stats.npcWins).toBe(1);
    expect(stats.kills).toBe(1);
    expect(stats.pvpWins ?? 0).toBe(0);

    const me = await a.caller.player.me();
    expect(me.enrollment!.player.seasonStats.npcWins).toBe(1);
    expect(me.enrollment!.player.seasonStats.pvpWins).toBe(0);

    const profile = await a.caller.utilities.publicProfile({ playerId: a.playerId });
    expect(profile.npcWins).toBe(1);
    expect(profile.pvpWins).toBe(0);
    // Career = archived + the season in flight (ROLLUP_KEYS carries npcWins).
    expect(profile.lifetimeStats.npcWins).toBe(1);
  });

  it("beating off an NPC ambush counts npcWins too", async () => {
    const g = await world();
    const a = await enroll(g);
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
    const stats = await statsOf(a.playerId);
    expect(stats.npcWins).toBeGreaterThanOrEqual(1);
    expect(stats.npcWins).toBe(stats.kills);
  });
});

describe("#582 backfill from combat_logs", () => {
  const log = (galaxyId: string, v: { kind: string; attacker?: string | null; defender?: string | null; winner: string }) => ({
    galaxyId,
    sectorNumber: 1,
    attackerPlayerId: v.attacker ?? null,
    defenderPlayerId: v.defender ?? null,
    npcId: randomUUID(),
    kind: v.kind,
    outcome: { winner: v.winner },
  });

  it("counts pve attacker wins + ambush defender wins only; dry run writes nothing; apply is idempotent", async () => {
    const g = await world();
    const a = await enroll(g);
    const other = await enroll(g);
    await db.insert(combatLogs).values([
      log(g, { kind: "pve", attacker: a.playerId, winner: "attacker" }), // win
      log(g, { kind: "pve", attacker: a.playerId, winner: "attacker" }), // win
      log(g, { kind: "ambush", defender: a.playerId, winner: "defender" }), // win
      log(g, { kind: "pve", attacker: a.playerId, winner: "defender" }), // loss
      log(g, { kind: "pve", attacker: a.playerId, winner: "escape" }), // escape
      log(g, { kind: "ambush", defender: a.playerId, winner: "attacker" }), // ambush loss
      log(g, { kind: "pvp", attacker: a.playerId, defender: other.playerId, winner: "attacker" }), // PvP — not an NPC win
    ]);

    const dry = await backfillNpcWins(db, { galaxyId: g, dryRun: true });
    expect(dry).toMatchObject({ players: 1, playersChanged: 1, seasonWins: 3 });
    expect((await statsOf(a.playerId)).npcWins).toBeUndefined();

    const applied = await backfillNpcWins(db, { galaxyId: g });
    expect(applied.playersChanged).toBe(1);
    expect((await statsOf(a.playerId)).npcWins).toBe(3);
    expect((await statsOf(other.playerId)).npcWins).toBeUndefined();

    const again = await backfillNpcWins(db, { galaxyId: g });
    expect(again.playersChanged).toBe(0);
    expect((await statsOf(a.playerId)).npcWins).toBe(3);
  });

  it("never lowers a live counter that is already ahead of the log", async () => {
    const g = await world();
    const a = await enroll(g);
    await db.update(players).set({ stats: { npcWins: 9, kills: 9 } }).where(eq(players.id, a.playerId));
    await db.insert(combatLogs).values([log(g, { kind: "pve", attacker: a.playerId, winner: "attacker" })]);
    const res = await backfillNpcWins(db, { galaxyId: g });
    expect(res.playersChanged).toBe(0);
    expect((await statsOf(a.playerId)).npcWins).toBe(9);
  });

  it("finished-season enrollments land on the account's lifetime_stats, idempotently", async () => {
    const g = await world();
    const a = await enroll(g);
    await db.insert(combatLogs).values([
      log(g, { kind: "pve", attacker: a.playerId, winner: "attacker" }),
      log(g, { kind: "ambush", defender: a.playerId, winner: "defender" }),
    ]);
    await db.update(players).set({ leftAt: new Date() }).where(eq(players.id, a.playerId));

    const res = await backfillNpcWins(db, { galaxyId: g });
    expect(res).toMatchObject({ players: 0, accounts: 1, accountsChanged: 1, lifetimeWins: 2 });
    const lifetime = async () =>
      ((await db.select().from(users).where(eq(users.id, a.uid)))[0]!.lifetimeStats ?? {}) as Record<string, number>;
    expect((await lifetime()).npcWins).toBe(2);
    expect((await backfillNpcWins(db, { galaxyId: g })).accountsChanged).toBe(0);
    expect((await lifetime()).npcWins).toBe(2);
  });
});
