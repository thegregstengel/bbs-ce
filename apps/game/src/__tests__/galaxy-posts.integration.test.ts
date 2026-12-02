/** Galaxy posts (comms-hub v0.3 §3, leg 4): free posts, the shared gate, mentions, badges, instant delivery, retention. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql as dsql } from "drizzle-orm";
import { commsMentions, createDb, galaxies, galaxyMessages, players, seasons, sectors, seedMarketConfig, seedShipCatalog, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { DEFAULT_CHAT_CONFIG } from "@bbs/domain";
import { EVENTS_CHANNEL, runGalaxyChatRetention } from "@bbs/jobs";
import { appRouter } from "../router.js";
import { postGalaxyMessage } from "../repos/chat.js";
import { postCorpMessage } from "../repos/corps.js";
import { eventBus, startEventBus, GALAXY_MESSAGE_LIVE_EVENT, type LiveEvent } from "../live.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const ON = { ...DEFAULT_CHAT_CONFIG, enabled: { ...DEFAULT_CHAT_CONFIG.enabled, galaxy: true } };

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** A galaxy with Galaxy posts switched ON (the default is OFF until the console flip). */
async function world(chat: Record<string, unknown> = { enabled: { galaxy: true } }) {
  const id = `post-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  await db.execute(
    dsql`insert into game_config (scope, key, value, active, version, updated_by) values (${`galaxy:${id}`}, 'meta_social', ${JSON.stringify({ chat })}::jsonb, true, 1, 'test')`
  );
  return { id };
}

async function enroll(galaxyId: string, handle?: string, level = 50) {
  const uid = `post-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: handle ?? `Po ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000, xp: level >= 50 ? 250_000 : 0, level }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id, handle: player.handle };
}

async function waitForListen(galaxyId: string): Promise<void> {
  const probeType = `Probe-${randomUUID()}`;
  let probed = false;
  const onProbe = (e: LiveEvent) => {
    if (e.eventType === probeType) probed = true;
  };
  eventBus.on("event", onProbe);
  try {
    const probe: LiveEvent = { id: 0, galaxyId, playerId: null, eventType: probeType, payload: null };
    for (let i = 0; i < 100 && !probed; i++) {
      await db.execute(dsql`select pg_notify(${EVENTS_CHANNEL}, ${JSON.stringify(probe)})`);
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    eventBus.off("event", onProbe);
  }
  if (!probed) throw new Error("LISTEN never attached");
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "post-tests");
  await seedShipCatalog(db, "post-tests");
});

describe("posting", { timeout: 20_000 }, () => {
  it("is free, lands in every captain's hydrate as a post, and carries the composer's rules", async () => {
    const w = await world();
    const author = await enroll(w.id);
    const reader = await enroll(w.id);
    const before = (await db.select().from(players).where(eq(players.id, author.playerId)))[0]!.credits;
    const posted = await author.caller.chat.post({ body: "Buying organics at Kessel, 90cr" });
    expect(posted).toMatchObject({ body: "Buying organics at Kessel, 90cr", handle: author.handle, mentions: [] });
    expect((await db.select().from(players).where(eq(players.id, author.playerId)))[0]!.credits).toBe(before);

    const feed = await reader.caller.screens.feed({ limit: 20 });
    expect(feed.posts[0]).toMatchObject({ id: posted.id, body: posted.body, mentionsMe: false });
    expect(feed.posting).toEqual({ enabled: true, minLevel: 5, maxLength: 280, canPost: true, blockedReason: null, silencedUntil: null });
    // Not an outbox story: the feed's event list never carries it.
    expect(feed.events.some((e) => e.eventType === "GalaxyMessagePosted")).toBe(false);
  });

  it("is OFF by default (the console flip), level-gated, and refuses profanity, links and markup", async () => {
    const off = await world({});
    const p = await enroll(off.id);
    await expect(p.caller.chat.post({ body: "hello" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await p.caller.chat.list()).posting).toMatchObject({ enabled: false, canPost: false, blockedReason: expect.stringContaining("closed") });

    const w = await world();
    const rookie = await enroll(w.id, undefined, 2);
    await expect(rookie.caller.chat.post({ body: "hello" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("level 5") });
    expect((await rookie.caller.chat.list()).posting).toMatchObject({ canPost: false, blockedReason: expect.stringContaining("level 5") });

    const vet = await enroll(w.id);
    await expect(vet.caller.chat.post({ body: "what the fuck" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(vet.caller.chat.post({ body: "free credits at bbs-hax.com" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("Links") });
    await expect(vet.caller.chat.post({ body: "<script>" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(vet.caller.chat.post({ body: "x".repeat(281) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("the ONE spam gate counts corp + galaxy together: two corp lines and one post, the next post waits", async () => {
    const w = await world();
    const p = await enroll(w.id);
    const { corp } = await p.caller.corps.create({ name: `Po ${randomUUID().slice(0, 6)}` });
    expect(corp).toBeTruthy();
    const t0 = new Date("2026-07-09T12:00:00Z");
    const at = (ms: number) => new Date(t0.getTime() + ms);
    const denylist: string[] = [];
    await postCorpMessage(db, { playerId: p.playerId, body: "c1", denylist, config: ON, now: at(0) });
    await postCorpMessage(db, { playerId: p.playerId, body: "c2", denylist, config: ON, now: at(1_000) });
    await postGalaxyMessage(db, { playerId: p.playerId, body: "g1", denylist, config: ON, now: at(2_000) });
    await expect(postGalaxyMessage(db, { playerId: p.playerId, body: "g2", denylist, config: ON, now: at(3_000) })).rejects.toMatchObject({
      code: "CHAT_RATE_LIMITED",
      details: { retryAfterSeconds: 7 },
    });
    // …and the other direction: the corp channel sees the galaxy post too.
    await expect(postCorpMessage(db, { playerId: p.playerId, body: "c3", denylist, config: ON, now: at(3_000) })).rejects.toMatchObject({ code: "CHAT_RATE_LIMITED" });
  });
});

describe("mentions", { timeout: 20_000 }, () => {
  it("@player and @corp resolve longest-first, fan out to members (never the author), badge, and clear", async () => {
    const w = await world();
    const han = await enroll(w.id, `Han Solo ${randomUUID().slice(0, 4)}`);
    const leader = await enroll(w.id);
    const mate = await enroll(w.id);
    const bystander = await enroll(w.id);
    const corpName = `Hunt ${randomUUID().slice(0, 4)}`;
    const { corp } = await leader.caller.corps.create({ name: corpName });
    await mate.caller.corps.join({ corpId: corp.id });

    const posted = await leader.caller.chat.post({ body: `@${han.handle} and @${corpName} rally at 12, @nobody ignored` });
    expect(posted.mentions).toEqual([
      { kind: "player", id: han.playerId, name: han.handle },
      { kind: "corp", id: corp.id, name: corpName },
    ]);
    const rows = await db.select().from(commsMentions).where(eq(commsMentions.messageId, posted.id));
    expect(new Set(rows.map((r) => r.playerId))).toEqual(new Set([han.playerId, mate.playerId])); // the author is a member, never fanned to

    expect((await han.caller.comms.unread()).mentions).toBe(1);
    expect((await mate.caller.comms.unread()).mentions).toBe(1);
    expect((await bystander.caller.comms.unread()).mentions).toBe(0);
    expect((await mate.caller.chat.list()).messages[0]).toMatchObject({ id: posted.id, mentionsMe: true });
    expect((await bystander.caller.chat.list()).messages[0]).toMatchObject({ id: posted.id, mentionsMe: false });

    await mate.caller.comms.markMentionsSeen();
    expect((await mate.caller.comms.unread()).mentions).toBe(0);
    expect((await han.caller.comms.unread()).mentions).toBe(1);
  });

  it("caps distinct targets per post", async () => {
    const w = await world();
    const author = await enroll(w.id);
    const names: string[] = [];
    for (let i = 0; i < 6; i++) names.push((await enroll(w.id, `Cap${i} ${randomUUID().slice(0, 4)}`)).handle);
    await expect(author.caller.chat.post({ body: names.map((n) => `@${n}`).join(" ") })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("at most 5"),
    });
    await expect(author.caller.chat.post({ body: names.slice(0, 5).map((n) => `@${n}`).join(" ") })).resolves.toMatchObject({ mentions: expect.any(Array) });
  });
});

describe("delivery + retention", () => {
  it("a post reaches a connected captain on the public lane with mentionedPlayerIds", async () => {
    const w = await world();
    const author = await enroll(w.id);
    const target = await enroll(w.id, `Tgt ${randomUUID().slice(0, 4)}`);
    const stop = startEventBus(DATABASE_URL);
    try {
      await waitForListen(w.id);
      const stream = await target.caller.live.events();
      const received = (async () => {
        for await (const event of stream) {
          if (event.eventType === GALAXY_MESSAGE_LIVE_EVENT) return event;
        }
        return null;
      })();
      for (let i = 0; i < 100 && eventBus.listenerCount("event") === 0; i++) await new Promise((r) => setTimeout(r, 100));
      const posted = await author.caller.chat.post({ body: `@${target.handle} look alive` });
      const event = await Promise.race([
        received,
        new Promise((_, reject) => setTimeout(() => reject(new Error("no GalaxyMessagePosted within 10s")), 10_000)),
      ]);
      expect(event).toMatchObject({ private: false, payload: { messageId: posted.id, body: posted.body, mentionedPlayerIds: [target.playerId] } });
    } finally {
      await stop();
    }
  }, 30_000);

  it("retention keeps the newest N or `days`, whichever is larger; a hidden row never lists", async () => {
    const w = await world();
    const author = await enroll(w.id);
    const old = new Date(Date.now() - 20 * 24 * 3_600_000);
    await db.insert(galaxyMessages).values(
      Array.from({ length: 15 }, (_, i) => ({ galaxyId: w.id, playerId: author.playerId, handle: "H", body: `p${i}`, createdAt: new Date(old.getTime() + i * 1000) }))
    );
    await runGalaxyChatRetention(db, w.id, new Date(), { messages: 10, days: 7 });
    const left = await db.select().from(galaxyMessages).where(eq(galaxyMessages.galaxyId, w.id));
    expect(left).toHaveLength(10);
    await db.update(galaxyMessages).set({ hiddenAt: new Date(), hiddenBy: "test" }).where(eq(galaxyMessages.id, left[0]!.id));
    const { messages } = await author.caller.chat.list({ limit: 50 });
    expect(messages.some((m) => m.id === left[0]!.id)).toBe(false);
    expect(messages).toHaveLength(9);
  });
});
