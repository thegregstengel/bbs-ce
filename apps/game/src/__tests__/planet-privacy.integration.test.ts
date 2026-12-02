/**
 * Hidden planet locations (#338): no player-facing surface hands a stranger
 * the sector of a planet they don't own (or share a corp with) and haven't
 * found. Owner, corpmate, a party to the story, and anyone who has been in
 * the sector still see it.
 *
 * The historic rows are inserted WITH a sector on purpose — that is the
 * shape every claim before #338 left in the outbox, and the read-path gate
 * is what keeps them from leaking.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  corpMembers,
  corps,
  createDb,
  galaxies,
  outboxEvents,
  planets,
  players,
  seasons,
  sectorLinks,
  sectorVisits,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { emitLiveEvent, eventBus, type LiveEvent } from "../live.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const HIDDEN = 2; // the remote dead-end the owner wants kept secret

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function enroll(galaxyId: string) {
  const uid = `pp-uid-${randomUUID().slice(0, 16)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Pp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits: 2_000_000 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id, handle: player.handle };
}

/**
 * Sectors 0–1–2 (2 = the dead end with the planet). Owner claims it; a
 * corpmate shares the owner's corp; a finder has a sector_visits row for 2;
 * a stranger has only ever seen spawn.
 */
async function world() {
  const id = `pp-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 3, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([0, 1, 2].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: "middle" as const })));
  await db.insert(sectorLinks).values([
    { galaxyId: id, fromSector: 0, toSector: 1 },
    { galaxyId: id, fromSector: 1, toSector: 0 },
    { galaxyId: id, fromSector: 1, toSector: 2 },
    { galaxyId: id, fromSector: 2, toSector: 1 },
  ]);
  const [planet] = await db.insert(planets).values({ galaxyId: id, sectorNumber: HIDDEN, name: "Hollow Reach", planetType: "terran" }).returning();

  const owner = await enroll(id);
  const corpmate = await enroll(id);
  const finder = await enroll(id);
  const stranger = await enroll(id);

  const [corp] = await db
    .insert(corps)
    .values({ galaxyId: id, name: `Pp Corp ${randomUUID().replace(/-/g, "").slice(0, 10)}`, leaderPlayerId: owner.playerId, foundedByPlayerId: owner.playerId })
    .returning();
  await db.insert(corpMembers).values([
    { corpId: corp!.id, playerId: owner.playerId, role: "leader" },
    { corpId: corp!.id, playerId: corpmate.playerId, role: "member" },
  ]);
  await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, owner.playerId));
  await db.update(players).set({ corpId: corp!.id }).where(eq(players.id, corpmate.playerId));
  await db.insert(sectorVisits).values({ playerId: finder.playerId, sectorNumber: HIDDEN });

  // The owner flies out and claims it (the move itself is not under test).
  await db.update(players).set({ sectorNumber: HIDDEN }).where(eq(players.id, owner.playerId));
  await owner.caller.planets.claim({ planetId: planet!.id });
  await db.update(players).set({ sectorNumber: 0 }).where(eq(players.id, owner.playerId));

  return { id, planet: planet!, owner, corpmate, finder, stranger };
}

/** A pre-#338 public claim row: the sector rides the payload. */
async function historicClaim(w: Awaited<ReturnType<typeof world>>) {
  const [row] = await db
    .insert(outboxEvents)
    .values({
      galaxyId: w.id,
      playerId: null,
      eventType: "PlanetClaimed",
      payload: { planetId: w.planet.id, sectorNumber: HIDDEN, planetName: w.planet.name, handle: w.owner.handle, playerId: w.owner.playerId },
    })
    .returning();
  return row!;
}

type FeedEvent = { id: number; eventType: string; payload: unknown };

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "pp-tests");
  await seedShipCatalog(db, "pp-tests");
});

describe("hidden planet locations (#338)", () => {
  it("write path: the public PlanetClaimed row carries no sector", async () => {
    const w = await world();
    const rows = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, w.id));
    const claimed = rows.find((r: { eventType: string }) => r.eventType === "PlanetClaimed");
    expect(claimed?.playerId).toBeNull();
    expect(claimed?.payload).toMatchObject({ planetName: "Hollow Reach", handle: w.owner.handle });
    expect(claimed?.payload).not.toHaveProperty("sectorNumber");
  });

  it("feed hydrate (Comms → Galaxy): historic rows lose the sector for a stranger only", async () => {
    const w = await world();
    const claim = await historicClaim(w);
    const [capture] = await db
      .insert(outboxEvents)
      .values({
        galaxyId: w.id,
        playerId: null,
        eventType: "PlanetCaptured",
        payload: { planetId: w.planet.id, planetName: w.planet.name, sectorNumber: HIDDEN, fromPlayerId: w.stranger.playerId, toPlayerId: randomUUID(), capturedByHandle: "Vex", fromHandle: "Ori" },
      })
      .returning();

    const sectorIn = async (who: { caller: ReturnType<typeof callerFor> }, id: number) => {
      const feed = await who.caller.screens.feed();
      const e = (feed.events as FeedEvent[]).find((x) => x.id === id);
      expect(e).toBeDefined(); // the STORY still reaches everyone
      return (e!.payload as Record<string, unknown>).sectorNumber;
    };

    // Stranger: no key at all (old builds render "sector ?" off a null).
    const strangerFeed = await w.stranger.caller.screens.feed();
    const strangerClaim = (strangerFeed.events as FeedEvent[]).find((x) => x.id === claim.id)!;
    expect(strangerClaim.payload).not.toHaveProperty("sectorNumber");
    expect(strangerClaim.payload).toMatchObject({ planetName: "Hollow Reach" });
    // Nothing else in the hydrate locates it either (the capture row below
    // names the stranger as a party, so it is exempt by design).
    const others = (strangerFeed.events as FeedEvent[]).filter((x) => x.id !== capture!.id);
    expect(JSON.stringify(others)).not.toContain(`"sectorNumber":${HIDDEN}`);

    expect(await sectorIn(w.owner, claim.id)).toBe(HIDDEN);
    expect(await sectorIn(w.corpmate, claim.id)).toBe(HIDDEN);
    expect(await sectorIn(w.finder, claim.id)).toBe(HIDDEN);
    // A party to the capture story (the dispossessed side) keeps it; the
    // corpmate of the CURRENT owner does too.
    expect(await sectorIn(w.stranger, capture!.id)).toBe(HIDDEN);
    expect(await sectorIn(w.corpmate, capture!.id)).toBe(HIDDEN);
  });

  it("live tail: a stranger's copy has no sector; entitled subscribers' copies do", async () => {
    const w = await world();
    const event: LiveEvent = {
      id: 990_001,
      galaxyId: w.id,
      playerId: null,
      eventType: "PlanetClaimed",
      payload: { planetId: w.planet.id, sectorNumber: HIDDEN, planetName: w.planet.name, handle: w.owner.handle, playerId: w.owner.playerId },
    };
    const streams = await Promise.all([w.stranger, w.owner, w.corpmate, w.finder].map((p) => p.caller.live.events()));
    const firstOf = async (stream: AsyncIterable<any>) => {
      for await (const e of stream) return e;
      return undefined;
    };
    const pending = streams.map(firstOf);
    setTimeout(() => emitLiveEvent(event), 400);
    const [strangerGot, ownerGot, corpmateGot, finderGot] = await Promise.all(pending);

    expect(strangerGot).toMatchObject({ eventType: "PlanetClaimed", private: false, payload: { planetName: "Hollow Reach" } });
    expect(strangerGot.payload).not.toHaveProperty("sectorNumber");
    expect(ownerGot.payload).toMatchObject({ sectorNumber: HIDDEN });
    expect(corpmateGot.payload).toMatchObject({ sectorNumber: HIDDEN });
    expect(finderGot.payload).toMatchObject({ sectorNumber: HIDDEN });
    // One event object fans out to every subscriber — redaction must copy.
    expect((event.payload as Record<string, unknown>).sectorNumber).toBe(HIDDEN);
    expect(eventBus.listenerCount("event")).toBe(0);
  });

  it("planets.info: a stranger holding the planetId learns nothing; owner, corp and finder see it", async () => {
    const w = await world();
    await expect(w.stranger.caller.planets.info({ planetId: w.planet.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const who of [w.owner, w.corpmate, w.finder]) {
      expect((await who.caller.planets.info({ planetId: w.planet.id })).sectorNumber).toBe(HIDDEN);
    }
    // Standing in the sector is finding it.
    await db.update(players).set({ sectorNumber: HIDDEN }).where(eq(players.id, w.stranger.playerId));
    expect((await w.stranger.caller.planets.info({ planetId: w.planet.id })).sectorNumber).toBe(HIDDEN);
  });

  it("public profile and leaderboards never carry a planet sector", async () => {
    const w = await world();
    const profile = await w.stranger.caller.utilities.publicProfile({ playerId: w.owner.playerId });
    expect(JSON.stringify(profile)).not.toContain("sectorNumber");
    const board = await w.stranger.caller.screens.leaderboard({ category: "overall", limit: 25 });
    expect(JSON.stringify(board)).not.toContain("sectorNumber");
  });
});
