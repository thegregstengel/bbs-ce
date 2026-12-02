/**
 * Three findings from the social/progression playtest.
 *
 * The freeze is the serious one: it is reachable on ANY death, needs no
 * unusual setup, and leaves the player with no action that resolves it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  galaxies,
  players,
  ports,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  users,
  type Db,
} from "@bbs/db";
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

async function world() {
  const id = `pf-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  await db.insert(ports).values({ galaxyId: id, sectorNumber: 0, name: "Stardock", archetype: "stardock" });
  return id;
}

async function enroll(galaxyId: string) {
  const uid = `pf-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Pf ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  const [row] = await db.select({ userId: players.userId }).from(players).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id, userId: row!.userId };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "pf-tests");
  await seedShipCatalog(db, "pf-tests");
});

describe("a wanted captain can always reach their own money", () => {
  it("withdraw works while a warrant blocks docking; deposit still does not", async () => {
    const g = await world();
    const a = await enroll(g);
    // The freeze shape: wallet short, bank full, Federation warrant larger
    // than the wallet, standing at the stardock. Reachable on any death,
    // which respawns at Sector 0 with 0 turns.
    await db
      .update(players)
      .set({ credits: 100, bankCredits: 500_000, sectorNumber: 0, alignment: 0 })
      .where(eq(players.id, a.playerId));
    await db.insert(bounties).values({
      galaxyId: g,
      targetPlayerId: a.playerId,
      source: "federation",
      amount: 90_000,
      expiresAt: null,
    });

    // Withdraw is the escape hatch — it must go through.
    const out = await a.caller.bank.withdraw({ amount: 200_000 });
    expect(out.player.credits).toBe(200_100);

    // ...and having done so the captain can settle the warrant.
    const paid = await a.caller.bounty.payoff({ source: "federation" });
    expect(paid.paid).toBe(90_000);
    const live = await db
      .select()
      .from(bounties)
      .where(and(eq(bounties.targetPlayerId, a.playerId), eq(bounties.status, "active")));
    expect(live).toHaveLength(0);
  });

  it("still refuses a DEPOSIT while wanted — the arrest gate is intact", async () => {
    const g = await world();
    const a = await enroll(g);
    await db
      .update(players)
      .set({ credits: 100, bankCredits: 10_000, sectorNumber: 0, alignment: 0 })
      .where(eq(players.id, a.playerId));
    await db.insert(bounties).values({
      galaxyId: g, targetPlayerId: a.playerId, source: "federation", amount: 90_000, expiresAt: null,
    });

    await expect(a.caller.bank.deposit({ amount: 50 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("the career block reflects the season being played", () => {
  it("reports in-flight season stats instead of twelve zeros", async () => {
    const g = await world();
    const a = await enroll(g);
    const viewer = await enroll(g);

    // Nothing archived — exactly the state of a fresh-start first season.
    const [account] = await db.select().from(users).where(eq(users.id, a.userId));
    expect(account!.lifetimeStats).toEqual({});

    await db
      .update(players)
      .set({ stats: { kills: 7, tradesCompleted: 42 }, credits: 1_000, bankCredits: 500, level: 30 })
      .where(eq(players.id, a.playerId));

    const profile = await viewer.caller.utilities.publicProfile({ playerId: a.playerId });
    expect(profile.lifetimeStats.kills).toBe(7);
    expect(profile.lifetimeStats.tradesCompleted).toBe(42);
    expect(profile.lifetimeStats.creditsEarned).toBe(1_500);
    // seasonsPlayed is a TOP-LEVEL profile field, not part of the deliberate
    // 12-key career block. The season in progress counts as one, not zero.
    expect(profile.seasonsPlayed).toBe(1);
  });

  it("adds the live season ON TOP of archived totals, without double-counting", async () => {
    const g = await world();
    const a = await enroll(g);
    const viewer = await enroll(g);

    await db
      .update(users)
      .set({ lifetimeStats: { kills: 10, seasonsPlayed: 2, creditsEarned: 900 } })
      .where(eq(users.id, a.userId));
    await db
      .update(players)
      .set({ stats: { kills: 3 }, credits: 100, bankCredits: 0 })
      .where(eq(players.id, a.playerId));

    const profile = await viewer.caller.utilities.publicProfile({ playerId: a.playerId });
    expect(profile.lifetimeStats.kills).toBe(13);
    expect(profile.seasonsPlayed).toBe(3);
    expect(profile.lifetimeStats.creditsEarned).toBe(1_000);

    // Crucially the PROJECTION did not persist — season end must still be
    // the only thing that writes, or every profile view would inflate it.
    const [account] = await db.select().from(users).where(eq(users.id, a.userId));
    expect((account!.lifetimeStats as Record<string, number>).kills).toBe(10);
  });
});
