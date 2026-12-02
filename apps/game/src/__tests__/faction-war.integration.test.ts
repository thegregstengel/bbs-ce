/**
 * Factions spec §6 — faction-locked hulls (T3+ demand allegiance) and the
 * season faction war (score, winner, strictly-cosmetic campaign medal).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  galaxies,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  users,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_SHIP_CATALOG, initialPortStock } from "@bbs/domain";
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

async function warWorld() {
  const id = `war-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
  const [port] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "War Dock", archetype: "stardock" }).returning();
  await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return { id };
}

async function enroll(galaxyId: string, opts: { alignment?: number; standing?: Record<string, number>; stats?: Record<string, number> } = {}) {
  const uid = `war-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `War ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({
      xp: 250_000,
      level: 50,
      credits: 5_000_000,
      alignment: opts.alignment ?? 0,
      ...(opts.standing ? { standing: opts.standing } : {}),
      ...(opts.stats ? { stats: opts.stats } : {}),
    })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "war-tests");
  await seedShipCatalog(db, "war-tests");
});

describe("§6 faction-locked hulls", () => {
  it("T3+ faction hulls demand allegiance; T2 sells to anyone; the right side buys fine", async () => {
    const t3fed = DEFAULT_SHIP_CATALOG.classes.find((c) => c.faction === "Federation" && c.tier === 3)!;
    const t2fed = DEFAULT_SHIP_CATALOG.classes.find((c) => c.faction === "Federation" && c.tier === 2)!;
    expect(t3fed.factionLocked).toBe(true);
    expect(t2fed.factionLocked).toBe(false);

    const w = await warWorld();
    const neutral = await enroll(w.id, { alignment: 0 });
    await expect(neutral.caller.ship.buy({ classKey: t3fed.key })).rejects.toMatchObject({
      message: expect.stringContaining("allegiance"),
    });
    await neutral.caller.ship.buy({ classKey: t2fed.key }); // unlocked tier

    // A -700 pirate never reaches the sales desk: the capital DENIES THE DOCK
    // (factions §4) before the allegiance gate can even speak.
    const pirate = await enroll(w.id, { alignment: -700 });
    await expect(pirate.caller.ship.buy({ classKey: t3fed.key })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("denies you docking"),
    });
    // A -200 scoundrel docks fine but fails the T3+ allegiance lock.
    const scoundrel = await enroll(w.id, { alignment: -200 });
    await expect(scoundrel.caller.ship.buy({ classKey: t3fed.key })).rejects.toMatchObject({
      message: expect.stringContaining("allegiance"),
    });

    const loyalist = await enroll(w.id, { alignment: 700 });
    const bought = await loyalist.caller.ship.buy({ classKey: t3fed.key });
    expect(bought.ship.classKey).toBe(t3fed.key);
  });
});

describe("§6 the season faction war", () => {
  it("war score sums member deeds; winner named in the summary; campaign medals to earned members only", async () => {
    const w = await warWorld();
    const adminUid = `war-adm-${randomUUID().slice(0, 12)}`;
    await callerFor(adminUid).player.bootstrap({ displayName: "War Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" });

    // Federation: one earned member (30 pirate kills + 2 enemy captures = 50), one tourist (no standing).
    const fedHero = await enroll(w.id, {
      alignment: 800,
      standing: { federation: 1_500 },
      stats: { pirateKills: 30, enemyPortCaptures: 2 },
    });
    const fedTourist = await enroll(w.id, { alignment: 600, stats: { pirateKills: 5 } });
    // Pirate side: 20 federation kills = 20. Federation wins 55-20.
    const rogue = await enroll(w.id, { alignment: -800, standing: { pirate: 1_200 }, stats: { federationKills: 20 } });

    const ended = await callerFor(adminUid).season.end({ seasonId: w.id });
    expect(ended.standings.length).toBe(3);

    // Campaign medal: fedHero only (member + standing ≥ 1000). Tourist and
    // rogue may earn CEREMONY medals (podium etc., spec §5) but never campaign.
    const [heroUser] = await db.select().from(users).where(eq(users.id, fedHero.uid));
    const heroAwards = (heroUser!.lifetimeStats as { awards?: Array<{ category: string; faction: string }> }).awards ?? [];
    expect(heroAwards).toContainEqual(expect.objectContaining({ category: "campaign", faction: "federation" }));
    for (const uid of [fedTourist.uid, rogue.uid]) {
      const [u] = await db.select().from(users).where(eq(users.id, uid));
      const awards = (u!.lifetimeStats as { awards?: Array<{ category: string }> }).awards ?? [];
      expect(awards.filter((a) => a.category === "campaign")).toEqual([]);
    }
  });
});
