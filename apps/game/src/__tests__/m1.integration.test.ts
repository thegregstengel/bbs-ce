/**
 * ★ M1 — the milestone acceptance loop, as a permanent test.
 *
 * "A scripted headless bot completes a full loop — bootstrap, move, trade,
 * fight an NPC, claim a planet, join a corp, tick a cycle boundary, end a
 * mini-season — entirely on Postgres."
 *
 * Every ACTION goes through the real tRPC routers on a GENERATED galaxy.
 * The harness only assists with distance compression (teleporting between
 * far-apart POIs) and admin bootstrap (admin_users row) — both annotated.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  galaxies,
  npcs,
  planets,
  players,
  ports,
  sectors,
  seasons,
  seedBountyConfig,
  seedCaptureConfig,
  seedMarketConfig,
  seedNpcTables,
  seedOrdnanceCatalog,
  seedPlanetConfig,
  seedShipCatalog,
  users,
  type Db,
} from "@bbs/db";
import {
  getCaptureConfig,
  getMarketCatalog,
  getNpcTables,
  getOrdnanceCatalog,
  getPlanetConfig,
  getShipCatalog,
  runGalaxyTick,
} from "@bbs/jobs";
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

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "m1");
  await seedShipCatalog(db, "m1");
  await seedOrdnanceCatalog(db, "m1");
  await seedNpcTables(db, "m1");
  await seedCaptureConfig(db, "m1");
  await seedBountyConfig(db, "m1");
  await seedPlanetConfig(db, "m1");
});

describe("★ M1 acceptance", () => {
  it("bootstrap → move → trade → fight → claim → corp → tick → season end, entirely on Postgres", async () => {
    // ── Admin creates the mini-season through the S1.4 generator ──────────
    const adminUid = `m1-admin-${randomUUID().slice(0, 12)}`;
    const admin = callerFor(adminUid);
    await admin.player.bootstrap({ displayName: "M1 Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" }); // harness: admin bootstrap
    const seasonId = `m1-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id: seasonId, name: "M1 Mini Season", seed: "m1-seed", sectorCount: 60, maxPlayers: 10 });
    // Harness: pin random encounters off — the bot's walk is deterministic;
    // its NPC fight is scripted below (real generated galaxies keep the 3%).
    await db
      .update(galaxies)
      .set({ config: { combat: { npcEncounterRate: 0 } } })
      .where(eq(galaxies.id, seasonId));

    // ── The bot bootstraps and joins ───────────────────────────────────────
    const botUid = `m1-bot-${randomUUID().slice(0, 12)}`;
    const bot = callerFor(botUid);
    const boot = await bot.player.bootstrap({ displayName: "M1 Bot" });
    expect(boot.created).toBe(true);
    const joined = await bot.player.joinSeason({ seasonId });
    expect(joined.player.credits).toBe(5000);
    expect(joined.ship.classKey).toBe("starter_scout");

    // ── MOVE: into an adjacent generated sector and back ───────────────────
    let view = await bot.nav.sector();
    expect(view.sector.ports.some((p) => p.archetype === "stardock")).toBe(true);
    const neighbor = view.sector.neighbors[0]!.number;
    const out = await bot.nav.move({ fromSector: 0, toSector: neighbor });
    expect(out.exploration.firstVisit).toBe(true);
    await bot.nav.move({ fromSector: neighbor, toSector: 0 });

    // ── TRADE: buy at the capital, sell back (whole loop through the market)─
    view = await bot.nav.sector();
    const stardock = view.sector.ports.find((p) => p.archetype === "stardock")!;
    const bought = await bot.trade.buy({ portId: stardock.id, commodity: "fuel", units: 10 });
    expect(bought.cargo).toMatchObject([{ commodity: "fuel", units: 10, contraband: false }]);
    const sold = await bot.trade.sell({ portId: stardock.id, commodity: "fuel", units: 10 });
    expect(sold.cargo).toEqual([]);
    expect(sold.totals.total).toBeLessThan(bought.totals.total); // round trips lose (market spec)

    // ── FIGHT AN NPC: a pirate wanders into the sector (harness spawn);
    //    the kill goes through combat.initiate with everything it entails ──
    const [npc] = await db
      .insert(npcs)
      .values({ galaxyId: seasonId, name: "M1 Pirate", npcType: "PIRATE", tier: 1, sectorNumber: 0, stats: { fighters: 1, shields: 1, torps: 0 } })
      .returning();
    await db
      .update((await import("@bbs/db")).ships)
      .set({ fighters: 200, shields: 200, torps: 20 })
      .where(eq((await import("@bbs/db")).ships.playerId, joined.player.id));
    let killed = false;
    for (let i = 0; i < 10 && !killed; i++) {
      const fight = await bot.combat.initiate({ npcId: npc!.id, allowRetreat: false });
      killed = fight.target.killed;
      if (!killed) {
        // Win probability clamps at 95% (conflict spec §2) — a loss can
        // disable the bot. Harness-repair and try again; the kill itself
        // always goes through the real combat stack.
        await db
          .update((await import("@bbs/db")).ships)
          .set({ fighters: 200, shields: 200, torps: 20, hull: 200 })
          .where((await import("drizzle-orm")).eq((await import("@bbs/db")).ships.playerId, joined.player.id));
      }
    }
    expect(killed).toBe(true);
    const afterFight = await bot.player.me();
    expect((afterFight.enrollment!.player as { credits: number }).credits).toBeGreaterThan(0);

    // ── CLAIM A PLANET: fly-assist to a generated planet's sector, claim it ─
    // NEUTRAL territory only, and that filter is LOAD-BEARING. `limit(1)` with
    // no territory filter picks an arbitrary planet, and the claim gate refuses
    // federation space below +100 alignment (pirate space above −100). The bot
    // sits near 0 — it fights one NPC just above, which moves it a few points —
    // so a federation-territory draw fails with "The Federation does not grant
    // deeds to the unaligned". Each run generates a fresh galaxy from a random
    // season id, so this was a coin flip that CI finally lost on 2026-08-13.
    // Unincorporated territory has no gate, which keeps this step about CLAIMING
    // rather than about alignment.
    const [planet] = await db
      .select({ id: planets.id, sectorNumber: planets.sectorNumber })
      .from(planets)
      .innerJoin(
        sectors,
        and(eq(sectors.galaxyId, planets.galaxyId), eq(sectors.number, planets.sectorNumber))
      )
      .where(and(eq(planets.galaxyId, seasonId), eq(sectors.territory, "unincorporated")))
      .limit(1);
    expect(planet, "the generator placed a planet in unincorporated territory").toBeTruthy();
    // Harness compression: level/credits for gates, sector for distance. The
    // .where is LOAD-BEARING — this line once shipped with it swallowed into a
    // trailing comment, silently rewriting EVERY player in the database and
    // causing months of "impossible" cross-suite flakes (task #43).
    await db
      .update(players)
      .set({ sectorNumber: planet!.sectorNumber, credits: 250_000, xp: 250_000, level: 50 })
      .where(eq(players.id, joined.player.id));
    const claimed = await bot.planets.claim({ planetId: planet!.id });
    expect(claimed.planet.ownerPlayerId).toBe(joined.player.id);

    // ── JOIN A CORP: found one (founding = the strongest form of joining) ──
    const { corp } = await bot.corps.create({ name: `M1 Corp ${randomUUID().slice(0, 4)}` });
    expect((await bot.corps.my())?.myRole).toBe("leader");
    await bot.corps.bank({ action: "deposit", amount: 9_000 }); // A5: this must come BACK at season end

    // ── TICK A CYCLE BOUNDARY: the exact worker path, future-dated ─────────
    await runGalaxyTick(
      db,
      {
        market: (g) => getMarketCatalog(db, g),
        capture: (g) => getCaptureConfig(db, g),
        planet: (g) => getPlanetConfig(db, g),
        ordnance: (g) => getOrdnanceCatalog(db, g),
        ship: (g) => getShipCatalog(db, g),
        npc: (g) => getNpcTables(db, g),
      },
      { galaxyIds: [seasonId], now: new Date(Date.now() + 5 * 3600_000) }
    );
    const [tickedPlanet] = await db.select().from(planets).where(eq(planets.id, planet!.id));
    // The colony produced — auto-collect lands the cycle in storage (2026-09-22).
    expect(Object.values(tickedPlanet!.dailyOutput as Record<string, number>).some((n) => n > 0)).toBe(true);
    expect(tickedPlanet!.productionReady).toBe(false);

    // ── END THE MINI-SEASON ────────────────────────────────────────────────
    const creditsBeforeEnd = (await bot.player.me()).enrollment!.player.credits;
    const ended = await admin.season.end({ seasonId });
    expect(ended.standings.length).toBeGreaterThanOrEqual(1);
    expect(ended.standings[0]!.handle).toBe("M1 Bot"); // our bot tops the table

    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, seasonId));
    expect(galaxy!.status).toBe("archived");
    const [season] = await db.select().from(seasons).where(eq(seasons.id, seasonId));
    expect(season!.status).toBe("ended");
    const [botPlayer] = await db.select().from(players).where(eq(players.id, joined.player.id));
    expect(botPlayer!.leftAt).toBeInstanceOf(Date);
    // A5: the corp bank auto-distributed pro-rata — the 9k deposit returned
    // to the sole member instead of silently burning.
    expect(botPlayer!.credits).toBe(creditsBeforeEnd + 9_000);

    // Lifetime rollup landed on the ACCOUNT (survives the season).
    const [account] = await db.select().from(users).where(eq(users.id, botUid));
    const lifetime = account!.lifetimeStats as Record<string, number>;
    expect(lifetime.kills).toBe(1);
    expect(lifetime.tradesCompleted).toBe(2);
    expect(lifetime.seasonsPlayed).toBe(1);

    // Prestige doctrine: nothing mechanical carries over — turns die with the season.
    // (Re-joining a NEW season starts at 5000/250 — enforced by schema defaults, tested in player suite.)
  }, 120_000);
});

describe("season discovery (S2 leg 2a)", () => {
  it("season.list shows active seasons with live player counts — pre-join", async () => {
    const uid = `disco-uid-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Disco Scout" });
    const list = await caller.season.list();
    expect(Array.isArray(list)).toBe(true);
    for (const season of list) {
      expect(season.status).toBe("active");
      expect(season.currentPlayers).toBeLessThanOrEqual(season.maxPlayers + 1000); // sane shape
      expect(season.sectorCount).toBeGreaterThan(0);
    }
  });
});
