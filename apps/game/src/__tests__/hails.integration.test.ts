/** Hails (comms-hub v0.3 §2, leg 5): threads, gates, blocks, badges, delivery, retention. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql as dsql } from "drizzle-orm";
import { createDb, galaxies, hailMessages, hails, players, seasons, sectors, seedMarketConfig, seedShipCatalog, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { DEFAULT_CHAT_CONFIG } from "@bbs/domain";
import { EVENTS_CHANNEL, runHailRetention } from "@bbs/jobs";
import { appRouter } from "../router.js";
import { sendHail } from "../repos/hails.js";
import { postCorpMessage } from "../repos/corps.js";
import { postGalaxyMessage } from "../repos/chat.js";
import { eventBus, startEventBus, HAIL_MESSAGE_LIVE_EVENT, type LiveEvent } from "../live.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const ON = { ...DEFAULT_CHAT_CONFIG, enabled: { corp: true, galaxy: true, hails: true } };

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world(chat: Record<string, unknown> = { enabled: { galaxy: true, hails: true } }) {
  const id = `hail-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  await db.execute(
    dsql`insert into game_config (scope, key, value, active, version, updated_by) values (${`galaxy:${id}`}, 'meta_social', ${JSON.stringify({ chat })}::jsonb, true, 1, 'test')`
  );
  return { id };
}

async function enroll(galaxyId: string, handle?: string, level = 50) {
  const uid = `hail-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: handle ?? `Hl ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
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
  await seedMarketConfig(db, "hail-tests");
  await seedShipCatalog(db, "hail-tests");
});

describe("threads", { timeout: 20_000 }, () => {
  it("ONE thread per pair, whoever hails; L5 to START, no gate to reply; no self, no strangers", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id, undefined, 2);
    const first = await a.caller.hails.start({ playerId: b.playerId });
    expect(first.created).toBe(true);
    // b is L2 — cannot START a new hail, but the existing thread is theirs to reply in.
    expect(await b.caller.hails.start({ playerId: a.playerId })).toEqual({ hailId: first.hailId, created: false });
    const c = await enroll(w.id);
    await expect(b.caller.hails.start({ playerId: c.playerId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: expect.stringContaining("level 5") });
    await expect(a.caller.hails.start({ playerId: a.playerId })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const elsewhere = await enroll((await world()).id);
    await expect(a.caller.hails.start({ playerId: elsewhere.playerId })).rejects.toMatchObject({ code: "NOT_FOUND" });

    await a.caller.hails.send({ hailId: first.hailId, body: "hello there" });
    const reply = await b.caller.hails.send({ hailId: first.hailId, body: "general kenobi" });
    expect(reply).toMatchObject({ hailId: first.hailId, authorPlayerId: b.playerId, body: "general kenobi" });
    // A non-participant cannot read or write the thread.
    await expect(c.caller.hails.send({ hailId: first.hailId, body: "psst" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(c.caller.hails.thread({ hailId: first.hailId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("is OFF by default, blocks links/profanity, and the ONE spam gate counts corp + galaxy + hails together", async () => {
    const off = await world({ enabled: { galaxy: true } });
    const x = await enroll(off.id);
    const y = await enroll(off.id);
    await expect(x.caller.hails.start({ playerId: y.playerId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await x.caller.hails.list()).enabled).toBe(false);

    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const { hailId } = await a.caller.hails.start({ playerId: b.playerId });
    await expect(a.caller.hails.send({ hailId, body: "join discord.gg/x" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("Links") });
    await expect(a.caller.hails.send({ hailId, body: "what the fuck" })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const { corp } = await a.caller.corps.create({ name: `Hl ${randomUUID().slice(0, 6)}` });
    expect(corp).toBeTruthy();
    const t0 = new Date("2026-07-09T12:00:00Z");
    const at = (ms: number) => new Date(t0.getTime() + ms);
    await postCorpMessage(db, { playerId: a.playerId, body: "c1", denylist: [], config: ON, now: at(0) });
    await postGalaxyMessage(db, { playerId: a.playerId, body: "g1", denylist: [], config: ON, now: at(1_000) });
    await sendHail(db, { playerId: a.playerId, hailId, body: "h1", denylist: [], config: ON, now: at(2_000) });
    await expect(sendHail(db, { playerId: a.playerId, hailId, body: "h2", denylist: [], config: ON, now: at(3_000) })).rejects.toMatchObject({
      code: "CHAT_RATE_LIMITED",
      details: { retryAfterSeconds: 7 },
    });
  });

  it("list carries preview + per-thread unread; markRead is per side and monotonic; the Comms chip sums it", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const c = await enroll(w.id);
    const ab = await a.caller.hails.start({ playerId: b.playerId });
    const ac = await a.caller.hails.start({ playerId: c.playerId });
    await a.caller.hails.send({ hailId: ab.hailId, body: "one" });
    const two = await a.caller.hails.send({ hailId: ab.hailId, body: "two" });
    await a.caller.hails.send({ hailId: ac.hailId, body: "three" });

    const mine = await a.caller.hails.list();
    expect(mine.threads.map((t) => t.hailId)).toEqual([ac.hailId, ab.hailId]); // most recent first
    expect(mine.threads.every((t) => t.unread === 0)).toBe(true); // my own messages never count

    const theirs = await b.caller.hails.list();
    expect(theirs.threads).toHaveLength(1);
    expect(theirs.threads[0]).toMatchObject({ hailId: ab.hailId, preview: "two", unread: 2, other: { playerId: a.playerId, handle: a.handle } });
    expect((await b.caller.comms.unread()).hails).toBe(2);
    expect((await c.caller.comms.unread()).hails).toBe(1);

    await b.caller.hails.markRead({ hailId: ab.hailId, lastSeenId: two.id });
    expect((await b.caller.comms.unread()).hails).toBe(0);
    await b.caller.hails.markRead({ hailId: ab.hailId, lastSeenId: 1 }); // stale — no un-read
    expect((await b.caller.comms.unread()).hails).toBe(0);

    const page = await b.caller.hails.thread({ hailId: ab.hailId, limit: 1 });
    expect(page.messages[0]!.body).toBe("two");
    expect(page.nextBefore).toBe(page.messages[0]!.id);
    expect(page.other).toMatchObject({ playerId: a.playerId, decoratedHandle: a.handle });
    const older = await b.caller.hails.thread({ hailId: ab.hailId, limit: 1, before: page.nextBefore! });
    expect(older.messages[0]!.body).toBe("one");
    expect(older.nextBefore).toBeNull();
  });
});

describe("search + blocks", { timeout: 20_000 }, () => {
  it("search is a handle prefix in my galaxy, excludes me and my blocks, never says who is online", async () => {
    const w = await world();
    const tag = randomUUID().slice(0, 4);
    const me = await enroll(w.id, `Zed ${tag}`);
    const alpha = await enroll(w.id, `Zorro ${tag}`);
    const beta = await enroll(w.id, `Zulu ${tag}`);
    const stranger = await enroll((await world()).id, `Zoe ${tag}`);
    expect(stranger).toBeTruthy();
    const hits = await me.caller.hails.search({ q: "z" + "o" });
    expect(hits.map((h) => h.playerId).sort()).toEqual([alpha.playerId].sort());
    const zu = await me.caller.hails.search({ q: "zu" });
    expect(zu).toEqual([{ playerId: beta.playerId, handle: beta.handle, epithet: null, decoratedHandle: beta.handle }]);
    await expect(me.caller.hails.search({ q: "z" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // #496: old builds send every keystroke uncapped — a long query is an
    // empty answer, never a 400; only an absurd payload is refused.
    expect(await me.caller.hails.search({ q: "zu" + "x".repeat(40) })).toEqual([]);
    await expect(me.caller.hails.search({ q: "z".repeat(300) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await me.caller.hails.block({ playerId: beta.playerId });
    expect(await me.caller.hails.search({ q: "zu" })).toEqual([]);
  });

  it("block is silent and both ways: the blocker can't hail them, they can hail into the void, and their Galaxy posts vanish for the blocker", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const { hailId } = await a.caller.hails.start({ playerId: b.playerId });
    await b.caller.hails.send({ hailId, body: "before the block" });
    await b.caller.chat.post({ body: "b's galaxy post" });

    await a.caller.hails.block({ playerId: b.playerId });
    expect(await a.caller.hails.blocks()).toEqual([{ playerId: b.playerId, handle: b.handle }]);
    await expect(a.caller.hails.send({ hailId, body: "no" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(a.caller.hails.start({ playerId: b.playerId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await a.caller.hails.list()).threads).toEqual([]);
    expect((await a.caller.comms.unread()).hails).toBe(0);
    await expect(a.caller.hails.thread({ hailId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await a.caller.chat.list()).messages.some((m) => m.playerId === b.playerId)).toBe(false);

    // b is never told: their send succeeds and their view is unchanged.
    await expect(b.caller.hails.send({ hailId, body: "still talking" })).resolves.toMatchObject({ body: "still talking" });
    expect((await b.caller.hails.list()).threads[0]).toMatchObject({ hailId, preview: "still talking" });
    expect((await a.caller.comms.unread()).hails).toBe(0);

    await a.caller.hails.unblock({ playerId: b.playerId });
    expect((await a.caller.hails.list()).threads[0]).toMatchObject({ hailId, unread: 2 });
    expect((await a.caller.chat.list()).messages.some((m) => m.playerId === b.playerId)).toBe(true);
  });
});

describe("delivery + retention", () => {
  it("a hail reaches the recipient on the PRIVATE lane; a bystander in the galaxy never sees it", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const bystander = await enroll(w.id);
    const { hailId } = await a.caller.hails.start({ playerId: b.playerId });
    const stop = startEventBus(DATABASE_URL);
    try {
      await waitForListen(w.id);
      const bStream = await b.caller.live.events();
      const byStream = await bystander.caller.live.events();
      const gotB = (async () => {
        for await (const e of bStream) if (e.eventType === HAIL_MESSAGE_LIVE_EVENT) return e;
        return null;
      })();
      let bystanderSaw = false;
      const gotBy = (async () => {
        for await (const e of byStream) if (e.eventType === HAIL_MESSAGE_LIVE_EVENT) bystanderSaw = true;
      })();
      for (let i = 0; i < 100 && eventBus.listenerCount("event") < 2; i++) await new Promise((r) => setTimeout(r, 100));
      const sent = await a.caller.hails.send({ hailId, body: "incoming" });
      const event = await Promise.race([gotB, new Promise((_, reject) => setTimeout(() => reject(new Error("no hail within 10s")), 10_000))]);
      expect(event).toMatchObject({ private: true, payload: { hailId, id: sent.id, body: "incoming", authorPlayerId: a.playerId } });
      await new Promise((r) => setTimeout(r, 500));
      expect(bystanderSaw).toBe(false);
      void gotBy;
    } finally {
      await stop();
    }
  }, 30_000);

  it("retention per thread: newest N or `days`, whichever is larger", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const { hailId } = await a.caller.hails.start({ playerId: b.playerId });
    const old = new Date(Date.now() - 40 * 24 * 3_600_000);
    await db.insert(hailMessages).values(Array.from({ length: 12 }, (_, i) => ({ hailId, authorPlayerId: a.playerId, handle: "H", body: `m${i}`, createdAt: new Date(old.getTime() + i * 1000) })));
    await runHailRetention(db, w.id, new Date(), { messages: 5, days: 30 });
    expect(await db.select().from(hailMessages).where(eq(hailMessages.hailId, hailId))).toHaveLength(5);
    expect((await db.select().from(hails).where(eq(hails.id, hailId))).length).toBe(1);
  });
});
