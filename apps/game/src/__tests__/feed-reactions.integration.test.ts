/**
 * Feed reactions (meta-social spec §4: "keep v1's five, per-player dedup"),
 * over real Postgres.
 *
 * The client half of this shipped with 2.0 and has been dead ever since —
 * REACTION_TYPES, the chip row and its styles were all in FeedScreen with no
 * mutation behind them and no `onToggleReaction` passed, so the row never
 * mounted. These tests cover the backend that lights it up, and in particular
 * the two rules that make it safe: dedup is per (event, player, TYPE), and you
 * can only react to a story you can actually see.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createDb,
  feedReactions,
  galaxies,
  outboxEvents,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { FEED_REACTION_LIVE_EVENT } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { bucketFor } from "../ratelimit.js";
import { emitLiveEvent, eventBus, type LiveEvent } from "../live.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function reactionWorld() {
  const id = `rxn-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `rxn-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Rx ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

/** A curated public story in this galaxy — the thing a captain reacts to. */
async function publicStory(galaxyId: string, eventType = "PlanetClaimed") {
  const [row] = await db
    .insert(outboxEvents)
    .values({ galaxyId, playerId: null, eventType, payload: { handle: "Someone", planetName: "Rock", sectorNumber: 0 } })
    .returning();
  return row!.id;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "rxn-tests");
  await seedShipCatalog(db, "rxn-tests");
});

describe("feed.toggleReaction", () => {
  it("toggles on, toggles off, and never double-counts a repeated tap", async () => {
    const w = await reactionWorld();
    const a = await enroll(w.id);
    const eventId = await publicStory(w.id);

    const on = await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    expect(on).toMatchObject({ eventId, toggled: "on", reactions: { great: 1 }, myReactions: ["great"] });

    const off = await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    expect(off).toMatchObject({ toggled: "off", reactions: {}, myReactions: [] });
    expect(await db.select().from(feedReactions).where(eq(feedReactions.eventId, eventId))).toHaveLength(0);

    // On again, then twice more — the count is a set membership, not a tally.
    await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    const final = await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    expect(final).toMatchObject({ toggled: "on", reactions: { great: 1 } });
    expect(await db.select().from(feedReactions).where(eq(feedReactions.eventId, eventId))).toHaveLength(1);
  });

  /**
   * The model decision: v1 stored an ARRAY of types per player per item, and
   * the client's `myReactions.includes(key)` chip state assumes exactly that.
   * "Dedup" was never "one reaction per player".
   */
  it("lets one captain hold several reactions at once, each toggling on its own", async () => {
    const w = await reactionWorld();
    const a = await enroll(w.id);
    const eventId = await publicStory(w.id);

    await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    const both = await a.caller.feed.toggleReaction({ eventId, reactionType: "upvote" });
    expect(both.reactions).toEqual({ great: 1, upvote: 1 });
    expect([...both.myReactions].sort()).toEqual(["great", "upvote"]);

    // Dropping one leaves the other standing.
    const dropped = await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    expect(dropped.reactions).toEqual({ upvote: 1 });
    expect(dropped.myReactions).toEqual(["upvote"]);
  });

  it("counts every captain once — the dedup is per player, not per galaxy", async () => {
    const w = await reactionWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const eventId = await publicStory(w.id);

    await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    await a.caller.feed.toggleReaction({ eventId, reactionType: "great" }); // off
    await a.caller.feed.toggleReaction({ eventId, reactionType: "great" }); // on
    const second = await b.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    expect(second.reactions).toEqual({ great: 2 });
    // …and B's own set never includes A's tap.
    expect(second.myReactions).toEqual(["great"]);
  });

  it("rejects a reaction the server does not know", async () => {
    const w = await reactionWorld();
    const a = await enroll(w.id);
    const eventId = await publicStory(w.id);
    await expect(
      a.caller.feed.toggleReaction({ eventId, reactionType: "shrug" as never })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("you can only react to what you can see", () => {
  it("refuses somebody else's private story, another galaxy's story, and engine-bus noise", async () => {
    const w = await reactionWorld();
    const other = await reactionWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);

    // B's private lane — A can neither read it in the feed nor react to it.
    const [priv] = await db
      .insert(outboxEvents)
      .values({ galaxyId: w.id, playerId: b.playerId, eventType: "CombatResolved", payload: { winner: "attacker" } })
      .returning();
    await expect(a.caller.feed.toggleReaction({ eventId: priv!.id, reactionType: "great" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    // …and B, whose story it is, can.
    await expect(b.caller.feed.toggleReaction({ eventId: priv!.id, reactionType: "great" })).resolves.toMatchObject({
      toggled: "on",
    });

    // A public story in a galaxy A is not in.
    const elsewhere = await publicStory(other.id);
    await expect(a.caller.feed.toggleReaction({ eventId: elsewhere, reactionType: "great" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // The outbox is the ENGINE bus: a TradeExecuted row is public and in the
    // right galaxy, but it is not a curated story, so it is not reactable.
    const [engine] = await db
      .insert(outboxEvents)
      .values({ galaxyId: w.id, playerId: null, eventType: "TradeExecuted", payload: {} })
      .returning();
    await expect(a.caller.feed.toggleReaction({ eventId: engine!.id, reactionType: "great" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // A story that does not exist at all.
    await expect(a.caller.feed.toggleReaction({ eventId: 2_000_000_000, reactionType: "great" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("counts cross the seam on both feed paths", () => {
  it("screens.feed hydrates aggregate counts plus the viewer's OWN set", async () => {
    const w = await reactionWorld();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const eventId = await publicStory(w.id);
    const quiet = await publicStory(w.id, "PlayerJoined");

    await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    await b.caller.feed.toggleReaction({ eventId, reactionType: "great" });
    await b.caller.feed.toggleReaction({ eventId, reactionType: "downvote" });

    const feed = await b.caller.screens.feed({ limit: 50 });
    const reacted = feed.events.find((e) => e.id === eventId)!;
    expect(reacted.reactions).toEqual({ great: 2, downvote: 1 });
    expect([...reacted.myReactions].sort()).toEqual(["downvote", "great"]);

    // A's view of the same row: same counts, only A's own set.
    const feedA = await a.caller.screens.feed({ limit: 50 });
    expect(feedA.events.find((e) => e.id === eventId)!.myReactions).toEqual(["great"]);

    // An untouched story still ships the fields, empty — the chip row needs
    // a shape, not a special case.
    const untouched = feed.events.find((e) => e.id === quiet)!;
    expect(untouched.reactions).toEqual({});
    expect(untouched.myReactions).toEqual([]);
  });

  /**
   * The live half: a reaction is NOT a story, so it carries no outbox row.
   * It rides the events channel as a synthetic envelope, live.ts allowlists
   * the type, and the client patches counts on the item it names.
   */
  it("the live tail forwards reaction deltas without them becoming feed rows", async () => {
    const w = await reactionWorld();
    const a = await enroll(w.id);
    const eventId = await publicStory(w.id);
    const stream = await a.caller.live.events();

    const emits: LiveEvent[] = [
      {
        id: 0,
        galaxyId: w.id,
        playerId: null,
        eventType: FEED_REACTION_LIVE_EVENT,
        payload: { eventId, actorPlayerId: randomUUID(), reactions: { great: 4 } },
      },
    ];
    const received: any[] = [];
    setTimeout(() => emits.forEach(emitLiveEvent), 400);
    for await (const event of stream) {
      received.push(event);
      break;
    }
    expect(received[0]).toMatchObject({
      eventType: FEED_REACTION_LIVE_EVENT,
      private: false,
      payload: { eventId, reactions: { great: 4 } },
    });
    expect(eventBus.listenerCount("event")).toBe(0);

    // Nothing was persisted, so nothing shows up as a story.
    const feed = await a.caller.screens.feed({ limit: 50 });
    expect(feed.events.some((e) => e.eventType === FEED_REACTION_LIVE_EVENT)).toBe(false);
  });
});

describe("rate limiting", () => {
  /**
   * Cheap to serve, but every accepted toggle fans a notify out to every live
   * subscriber in the galaxy — so it bills to the expensive counter, which is
   * separate from the one ordinary play runs on.
   */
  it("bills reaction toggles to the expensive bucket", () => {
    expect(bucketFor("/trpc/feed.toggleReaction")).toBe("expensive");
    expect(bucketFor("/trpc/trade.buy")).toBe("default");
  });
});

describe("reactions die with the story they were about", () => {
  it("cascades when the outbox row goes (retention or an admin delete)", async () => {
    const w = await reactionWorld();
    const a = await enroll(w.id);
    const eventId = await publicStory(w.id);
    await a.caller.feed.toggleReaction({ eventId, reactionType: "great" });

    await db.delete(outboxEvents).where(eq(outboxEvents.id, eventId));
    expect(await db.select().from(feedReactions).where(eq(feedReactions.eventId, eventId))).toHaveLength(0);
  });

  it("cascades when the player leaves the players table", async () => {
    const w = await reactionWorld();
    const a = await enroll(w.id);
    const eventId = await publicStory(w.id);
    await a.caller.feed.toggleReaction({ eventId, reactionType: "upvote" });

    await db.delete(players).where(eq(players.id, a.playerId));
    expect(await db.select().from(feedReactions).where(eq(feedReactions.eventId, eventId))).toHaveLength(0);
  });
});
