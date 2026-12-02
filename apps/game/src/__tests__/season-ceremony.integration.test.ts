/** Season-end ceremony (meta-social spec §5) — summary row, medals, Past Seasons. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  galaxies,
  players,
  seasons,
  seasonSummaries,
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

async function ceremonyWorld() {
  const id = `cer-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: `Season ${id}`, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string, patch: Record<string, unknown> = {}) {
  const uid = `cer-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cer ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  if (Object.keys(patch).length > 0) await db.update(players).set(patch).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "cer-tests");
  await seedShipCatalog(db, "cer-tests");
});

describe("the season-end ceremony", () => {
  it("compiles the summary row, hands out category+podium medals, and Past Seasons lists it", async () => {
    const w = await ceremonyWorld();
    const adminUid = `cer-adm-${randomUUID().slice(0, 12)}`;
    await callerFor(adminUid).player.bootstrap({ displayName: "Ceremony Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" });

    // Rich: credits + xp champion (podium 1). Fighter: kills. Wanderer: sectors.
    const rich = await enroll(w.id, { credits: 900_000, xp: 90_000, level: 30, stats: { tradesCompleted: 50 } });
    const fighter = await enroll(w.id, { credits: 5_000, xp: 20_000, stats: { kills: 12 } });
    const wanderer = await enroll(w.id, { credits: 1_000, xp: 5_000, stats: { sectorsExplored: 300 } });

    await callerFor(adminUid).season.end({ seasonId: w.id });

    const [summary] = await db.select().from(seasonSummaries).where(eq(seasonSummaries.seasonId, w.id));
    expect(summary).toBeTruthy();
    expect(summary!.playerCount).toBe(3);
    expect(summary!.headline).toContain("Cer "); // the champion's handle leads
    const winners = summary!.categoryWinners as Array<{ category: string; playerId: string; label: string }>;
    expect(winners.find((x) => x.category === "credits")).toMatchObject({ playerId: rich.playerId, label: "Tycoon" });
    expect(winners.find((x) => x.category === "kills")).toMatchObject({ playerId: fighter.playerId, label: "Warlord" });
    expect(winners.find((x) => x.category === "sectorsVisited")).toMatchObject({ playerId: wanderer.playerId });
    // Zero-value categories go unawarded (nobody collected bounties).
    expect(winners.find((x) => x.category === "bountiesCollected")).toBeUndefined();
    expect(winners.filter((x) => x.category.startsWith("podium_"))).toHaveLength(3);
    expect((summary!.topBoard as unknown[]).length).toBe(3);

    // Medals land in the trophy case (STRICTLY cosmetic).
    const [richUser] = await db.select().from(users).where(eq(users.id, rich.uid));
    const richAwards = (richUser!.lifetimeStats as { awards?: Array<{ category: string }> }).awards ?? [];
    expect(richAwards).toContainEqual(expect.objectContaining({ category: "credits" }));
    expect(richAwards).toContainEqual(expect.objectContaining({ category: "podium_1" }));

    // Past Seasons + the full summary are browsable.
    const past = await rich.caller.season.past();
    expect(past.some((p: { seasonId: string }) => p.seasonId === w.id)).toBe(true);
    const fetched = await rich.caller.season.summary({ seasonId: w.id });
    expect(fetched.headline).toBe(summary!.headline);
  });
});
