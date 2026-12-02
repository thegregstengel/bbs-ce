/**
 * Faction heat decay over real Postgres: heat halves every 72h with no new
 * offence against that faction; the warrant shrinks along the √ curve and
 * lapses (status `expired`) at zero; shoot-on-sight needs heat above the
 * threshold. Raw kill counters are never touched.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  galaxies,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedBountyConfig,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { DEFAULT_BOUNTY_CONFIG, DEFAULT_MARKET_CATALOG, factionBountyAmount, initialPortStock } from "@bbs/domain";
import { runBountySweep } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { applyFactionHeat, wrongedFactionShootsOnSight } from "../repos/bounty.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const DAY = 86_400_000;

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `heat-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 4, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values(
    [0, 1, 2, 3].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const }))
  );
  const mk = async (archetypeKey: string, sectorNumber: number) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber, name: archetypeKey, archetype: archetypeKey })
      .returning();
    await db.insert(portStock).values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  return { id, mk };
}

async function enroll(galaxyId: string, patch: Record<string, unknown> = {}) {
  const uid = `heat-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Heat ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db
    .update(players)
    .set({ xp: 250_000, level: 50, credits: 500_000, alignment: 0, ...patch })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "heat-tests");
  await seedShipCatalog(db, "heat-tests");
  await seedBountyConfig(db, "heat-tests");
});

describe("#415 faction heat decay", () => {
  it("the wanted card reads cooled heat, a shrunk warrant, and the next step", async () => {
    const w = await world();
    await w.mk("stardock", 1);
    const now = Date.now();
    // Heat 8 at the last offence, 73h ago → round(8 × 0.5^(73/72)) = round(3.96) = 4.
    const outlaw = await enroll(w.id, { credits: 100, stats: { federationKills: 8, federationHeatAt: now - 73 * 3_600_000 } });
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: outlaw.playerId, source: "federation", amount: 10_000 });
    const me = await outlaw.caller.factions.me();
    const cooled = Math.floor(10_000 * Math.sqrt(4 / 8));
    expect(me.wantedBy).toEqual([{ faction: "federation", amount: cooled }]);
    const row = me.wantedStatus![0]!;
    expect(row).toMatchObject({ heat: 4, bountyAmount: cooled, shootOnSight: true, decays: true, halfLifeHours: 72, shootOnSightHeat: 2 });
    // 4 → 3 when 8 × 0.5^(t/72h) < 3.5: t ≈ 85.9h, ~13h from now; ≤ 2 (shooting stops) at t ≈ 120.8h, ~48h from now.
    const next = new Date(row.nextDecayAt!).getTime();
    expect(next).toBeGreaterThan(now + 12 * 3_600_000);
    expect(next).toBeLessThan(now + 14 * 3_600_000);
    const calm = new Date(row.shootOnSightEndsAt!).getTime();
    expect(calm).toBeGreaterThan(now + 47 * 3_600_000);
    expect(calm).toBeLessThan(now + 49 * 3_600_000);
    // Another half-life on, heat is 2: the warrant is still live but no longer shoot-on-sight.
    await db
      .update(players)
      .set({ stats: { federationKills: 8, federationHeatAt: now - 145 * 3_600_000 } })
      .where(eq(players.id, outlaw.playerId));
    const later = (await outlaw.caller.factions.me()).wantedStatus![0]!;
    expect(later).toMatchObject({ heat: 2, shootOnSight: false, shootOnSightEndsAt: null });
  });

  it("arrest seizes the COOLED warrant; a fully cooled warrant has lapsed — no arrest", async () => {
    const w = await world();
    const stardock = await w.mk("stardock", 1);
    const now = Date.now();
    const outlaw = await enroll(w.id, {
      credits: 10_000,
      sectorNumber: 1,
      stats: { federationKills: 4, federationHeatAt: now - 6 * DAY - 60_000 }, // two half-lives: 4 → 1
    });
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: outlaw.playerId, source: "federation", amount: 4_000 });
    await expect(outlaw.caller.trade.buy({ portId: stardock.id, commodity: "fuel", units: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("2000 credits seized"),
    });
    const [after] = await db.select().from(players).where(eq(players.id, outlaw.playerId));
    expect(after!.credits).toBe(8_000);

    const ghost = await enroll(w.id, {
      credits: 10_000,
      sectorNumber: 1,
      stats: { federationKills: 2, federationHeatAt: now - 7 * DAY }, // 2 × 0.2 → 0
    });
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: ghost.playerId, source: "federation", amount: 1_414 });
    await expect(ghost.caller.trade.buy({ portId: stardock.id, commodity: "fuel", units: 1 })).resolves.toBeTruthy();
    const [lapsed] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, ghost.playerId));
    expect(lapsed!.status).toBe("expired");
    const [ghostAfter] = await db.select().from(players).where(eq(players.id, ghost.playerId));
    expect((ghostAfter!.stats as Record<string, number>).federationKills).toBe(2); // raw counters untouched
  });

  it("payoff charges the cooled amount; a lapsed warrant cannot be paid", async () => {
    const w = await world();
    await w.mk("pirate_haven", 2);
    const now = Date.now();
    const outlaw = await enroll(w.id, {
      credits: 50_000,
      sectorNumber: 2,
      stats: { pirateKills: 9, pirateHeatAt: now - 3 * DAY - 60_000 }, // one half-life: 9 → 4.499 → 4
    });
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: outlaw.playerId, source: "pirate_syndicate", amount: 9_000 });
    const paid = await outlaw.caller.bounty.payoff({ source: "pirate_syndicate" });
    expect(paid.paid).toBe(Math.floor(9_000 * Math.sqrt(4 / 9)));

    const cold = await enroll(w.id, { credits: 50_000, sectorNumber: 2, stats: { pirateKills: 1, pirateHeatAt: now - 4 * DAY } });
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: cold.playerId, source: "pirate_syndicate", amount: 500 });
    await expect(cold.caller.bounty.payoff({ source: "pirate_syndicate" })).rejects.toBeTruthy();
    const [row] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, cold.playerId));
    expect(row!.status).toBe("expired");
  });

  it("the 4h bounty sweep lapses warrants whose heat has cooled to zero (and leaves warm ones)", async () => {
    const w = await world();
    const now = Date.now();
    const cold = await enroll(w.id, { stats: { pirateKills: 1, pirateHeatAt: now - 4 * DAY } }); // 0.4 → 0
    const warm = await enroll(w.id, { stats: { pirateKills: 3, pirateHeatAt: now - 4 * DAY } }); // 1.19 → 1
    for (const who of [cold, warm]) {
      await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: who.playerId, source: "pirate_syndicate", amount: 500 });
    }
    await runBountySweep(db, w.id, new Date(now));
    const [c] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, cold.playerId));
    const [h] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, warm.playerId));
    expect(c!.status).toBe("expired");
    expect(h!.status).toBe("active");
    expect(h!.amount).toBe(500); // the face amount is never rewritten
    // The board shows the warm one at its cooled value, never the lapsed one.
    const board = await warm.caller.bounty.board();
    const mine = board.bounties.filter((b) => b.targetPlayerId === warm.playerId || b.targetPlayerId === cold.playerId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.amount).toBe(Math.floor(500 * Math.sqrt(1 / 3)));
  });

  it("a new offence resumes from the cooled heat and restarts the clock", async () => {
    const w = await world();
    const now = new Date();
    const outlaw = await enroll(w.id, { stats: { pirateKills: 6, pirateHeatAt: now.getTime() - 4 * DAY - 60_000 } }); // 6 × 0.5^(96/72) = 2.38 → 2
    const [row] = await db.select().from(players).where(eq(players.id, outlaw.playerId));
    const stats = row!.stats as Record<string, number>;
    const heat = await db.transaction((tx) =>
      applyFactionHeat(tx, { killer: row!, killerStats: stats, npcType: "PIRATE", tier: 1, config: DEFAULT_BOUNTY_CONFIG, now })
    );
    expect(heat.statsPatch).toMatchObject({ pirateKills: 7, pirateHeatPaid: 4, pirateHeatAt: now.getTime() });
    const [bounty] = await db.select().from(bounties).where(eq(bounties.targetPlayerId, outlaw.playerId));
    expect(bounty!.amount).toBe(factionBountyAmount(DEFAULT_BOUNTY_CONFIG, 1, 3)); // √3, not √7
  });

  it("shoot on sight needs a live warrant AND heat above the threshold", async () => {
    const w = await world();
    const now = new Date();
    const outlaw = await enroll(w.id, { stats: { federationKills: 3, federationHeatAt: now.getTime() } });
    await db.insert(bounties).values({ galaxyId: w.id, targetPlayerId: outlaw.playerId, source: "federation", amount: 866 });
    const [p] = await db.select().from(players).where(eq(players.id, outlaw.playerId));
    expect(await wrongedFactionShootsOnSight(db, p!, "federation", now)).toBe(true); // 3 > 2
    expect(await wrongedFactionShootsOnSight(db, p!, "federation", new Date(now.getTime() + DAY))).toBe(false); // 2.38 → 2
    expect(await wrongedFactionShootsOnSight(db, p!, "pirate_syndicate", now)).toBe(false); // no heat, no warrant
  });
});
