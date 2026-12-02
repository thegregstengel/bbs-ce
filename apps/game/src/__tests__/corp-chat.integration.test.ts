/** Corp chat — meta-social spec §1: limits, gates, corp-lane fan-out, retention. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql as dsql } from "drizzle-orm";
import { adminUsers, corpMessages, createDb, galaxies, players, presenceSessions, seasons, sectors, seedMarketConfig, seedShipCatalog, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { EVENTS_CHANNEL, runCorpChatRetention } from "@bbs/jobs";
import { DEFAULT_CHAT_CONFIG } from "@bbs/domain";
import { appRouter } from "../router.js";
import { postCorpMessage } from "../repos/corps.js";
import { emitLiveEvent, eventBus, startEventBus, type LiveEvent } from "../live.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function chatWorld() {
  const id = `chat-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

async function enroll(galaxyId: string) {
  const uid = `chat-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ch ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000, xp: 250_000, level: 50 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function foundCorp(galaxyId: string) {
  const founder = await enroll(galaxyId);
  const { corp } = await founder.caller.corps.create({ name: `Chat ${randomUUID().slice(0, 6)}` });
  return { founder, corpId: corp.id };
}

/** pg_notify a throwaway envelope until this process's LISTEN echoes it onto the bus. */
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
  await seedMarketConfig(db, "chat-tests");
  await seedShipCatalog(db, "chat-tests");
});

describe("the corp channel", () => {
  it("members post and read newest-first; outsiders get nothing", async () => {
    const w = await chatWorld();
    const { founder } = await foundCorp(w.id);

    const posted = await founder.caller.corps.postMessage({ message: "First transmission" });
    expect(posted).toMatchObject({ body: "First transmission" });

    const { messages } = await founder.caller.corps.messages();
    expect(messages[0]).toMatchObject({ body: "First transmission", handle: expect.stringContaining("Ch ") });

    const outsider = await enroll(w.id);
    await expect(outsider.caller.corps.messages()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(outsider.caller.corps.postMessage({ message: "hi" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("the ONE spam gate: 3 per 10s burst, then a retryAfter; profanity + links blocked; 30/min corp flood cap", async () => {
    const w = await chatWorld();
    const { founder, corpId } = await foundCorp(w.id);
    const denylist = ["fuck"];
    const config = DEFAULT_CHAT_CONFIG;
    const t0 = new Date("2026-07-09T12:00:00Z");
    const at = (ms: number) => new Date(t0.getTime() + ms);

    await postCorpMessage(db, { playerId: founder.playerId, body: "one", denylist, config, now: at(0) });
    await postCorpMessage(db, { playerId: founder.playerId, body: "two", denylist, config, now: at(1_000) });
    await postCorpMessage(db, { playerId: founder.playerId, body: "three", denylist, config, now: at(2_000) });
    // 4th inside the 10s burst window: refused, and told when the oldest ages out (t0+10s → 7s from t0+3s).
    await expect(
      postCorpMessage(db, { playerId: founder.playerId, body: "four", denylist, config, now: at(3_000) })
    ).rejects.toMatchObject({ code: "CHAT_RATE_LIMITED", details: { retryAfterSeconds: 7 } });
    // Just past the window — clear.
    await postCorpMessage(db, { playerId: founder.playerId, body: "four", denylist, config, now: at(10_500) });
    await expect(founder.caller.corps.postMessage({ message: "well FUCK that" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("blocked"),
    });
    for (const body of ["join https://evil.example/x", "see www.scam.io", "free credits at bbs-hax.com/claim", "discord.gg/abc"]) {
      await expect(postCorpMessage(db, { playerId: founder.playerId, body, denylist, config, now: at(600_000) })).rejects.toMatchObject({
        code: "BAD_MESSAGE",
        message: expect.stringContaining("Links"),
      });
    }
    // Ordinary punctuation is not a link.
    await postCorpMessage(db, { playerId: founder.playerId, body: "meet at sector 12. bring fuel...", denylist, config, now: at(600_000) });

    // Fill the corp-wide minute window to the cap with a CREWMATE's rows
    // (the founder's own would trip the per-player sustained gate first),
    // then the founder's next post bounces on the channel ceiling.
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId });
    const nowish = at(1_200_000);
    await db.insert(corpMessages).values(
      Array.from({ length: 30 }, (_, i) => ({
        corpId,
        galaxyId: w.id,
        playerId: mate.playerId,
        handle: "Flooder",
        body: `spam ${i}`,
        createdAt: new Date(nowish.getTime() - 30_000 + i * 100),
      }))
    );
    await expect(
      postCorpMessage(db, { playerId: founder.playerId, body: "over cap", denylist, config, now: nowish })
    ).rejects.toMatchObject({ code: "CHAT_FLOOD" });

    // Over the wire, in real time: three land, the fourth is CONFLICT with the
    // game code + retryAfter riding error.data for the "slow down — Ns" toast.
    for (const m of ["a", "b", "c"]) await founder.caller.corps.postMessage({ message: m });
    await expect(founder.caller.corps.postMessage({ message: "d" })).rejects.toMatchObject({ code: "CONFLICT" });

    // The kill switch (per surface — corp is on by default).
    await expect(
      postCorpMessage(db, { playerId: founder.playerId, body: "x", denylist, config: { ...config, enabled: { ...config.enabled, corp: false } }, now: nowish })
    ).rejects.toMatchObject({ code: "CHAT_DISABLED" });
  });

  it("history pages newest-first with a `before` cursor; the first page carries the composer's rules", async () => {
    const w = await chatWorld();
    const { founder, corpId } = await foundCorp(w.id);
    await db.insert(corpMessages).values(
      Array.from({ length: 120 }, (_, i) => ({ corpId, galaxyId: w.id, playerId: founder.playerId, handle: "H", body: `m${i}`, createdAt: new Date(Date.now() - (120 - i) * 1000) }))
    );
    const first = await founder.caller.corps.messages({ limit: 50 });
    expect(first.messages).toHaveLength(50);
    expect(first.messages[0]!.body).toBe("m119");
    expect(first).toMatchObject({ maxLength: 500, enabled: true, nextBefore: first.messages[49]!.id });
    expect(first.messages[0]).toMatchObject({ decoratedHandle: "H", epithet: null });
    const second = await founder.caller.corps.messages({ limit: 50, before: first.nextBefore! });
    expect(second.messages[0]!.body).toBe("m69");
    const third = await founder.caller.corps.messages({ limit: 50, before: second.nextBefore! });
    expect(third.messages).toHaveLength(20);
    expect(third.nextBefore).toBeNull();
  });

  it("presence: '1 of 2 online' + who, members only", async () => {
    const w = await chatWorld();
    const { founder, corpId } = await foundCorp(w.id);
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId });
    await db.insert(presenceSessions).values({ playerId: founder.playerId, galaxyId: w.id });
    await expect(mate.caller.corps.presence()).resolves.toEqual({ total: 2, online: 1, onlinePlayerIds: [founder.playerId] });
    const outsider = await enroll(w.id);
    await expect(outsider.caller.corps.presence()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("instant delivery: a post reaches a connected crewmate WITHOUT the outbox dispatcher", async () => {
    const w = await chatWorld();
    const { founder, corpId } = await foundCorp(w.id);
    const mate = await enroll(w.id);
    await mate.caller.corps.join({ corpId });
    const stop = startEventBus(DATABASE_URL);
    try {
      await waitForListen(w.id);
      const stream = await mate.caller.live.events();
      const received = (async () => {
        for await (const event of stream) {
          if (event.eventType === "CorpMessagePosted") return event;
        }
        return null;
      })();
      for (let i = 0; i < 100 && eventBus.listenerCount("event") === 0; i++) await new Promise((r) => setTimeout(r, 100));
      const posted = await founder.caller.corps.postMessage({ message: "instant" });
      const event = await Promise.race([
        received,
        new Promise((_, reject) => setTimeout(() => reject(new Error("no CorpMessagePosted within 10s")), 10_000)),
      ]);
      expect(event).toMatchObject({ eventType: "CorpMessagePosted", payload: { corpId, messageId: posted.id, body: "instant", decoratedHandle: posted.decoratedHandle } });
    } finally {
      await stop();
    }
  }, 30_000);

  it("fan-out rides the corp lane: payload.corpId reaches members only", async () => {
    const w = await chatWorld();
    const { founder, corpId } = await foundCorp(w.id);
    const outsider = await enroll(w.id);

    const memberStream = await founder.caller.live.events();
    const outsiderStream = await outsider.caller.live.events();

    const memberGot: any[] = [];
    const outsiderGot: any[] = [];
    const memberDone = (async () => {
      for await (const e of memberStream) {
        memberGot.push(e);
        break;
      }
    })();
    const outsiderDone = (async () => {
      for await (const e of outsiderStream) {
        outsiderGot.push(e);
        break;
      }
    })();

    // Generous arm delay: the generators run their enrollment lookups on
    // first next(), and both streams must be attached before the emits.
    setTimeout(() => {
      emitLiveEvent({ id: 900001, galaxyId: w.id, playerId: null, eventType: "CorpMessagePosted", payload: { corpId, body: "secret" } });
      // A public event follows so the outsider's stream can end too.
      emitLiveEvent({ id: 900002, galaxyId: w.id, playerId: null, eventType: "PlanetClaimed", payload: {} });
    }, 400);

    await Promise.all([memberDone, outsiderDone]);
    expect(memberGot[0]).toMatchObject({ eventType: "CorpMessagePosted" });
    expect(outsiderGot[0]).toMatchObject({ eventType: "PlanetClaimed" }); // the corp message never reached them
  });

  it("moderation floor: MOTD is officer-gated + profanity-gated; reports freeze evidence; admin delete audits + fans out", async () => {
    const w = await chatWorld();
    const { founder, corpId } = await foundCorp(w.id);

    // MOTD: officers/leaders only, profanity-gated, empty clears.
    const set = await founder.caller.corps.setNotice({ notice: "Rally at sector 7" });
    expect(set.notice).toBe("Rally at sector 7");
    const view = await founder.caller.corps.my();
    expect(view!.corp.notice).toBe("Rally at sector 7");
    await expect(founder.caller.corps.setNotice({ notice: "fuck this" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const member = await enroll(w.id);
    await member.caller.corps.join({ corpId });
    await expect(member.caller.corps.setNotice({ notice: "coup" })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Report: member files against a message; snapshot freezes the evidence.
    const posted = await founder.caller.corps.postMessage({ message: "reportable" });
    const { reportId } = await member.caller.corps.report({ messageId: posted.id, reason: "spam" });
    expect(reportId).toBeGreaterThan(0);
    // Cooldown: a second immediate report bounces.
    await expect(member.caller.corps.report({ messageId: posted.id, reason: "again" })).rejects.toMatchObject({ code: "CONFLICT" });

    // Admin: queue lists it, delete removes the message + audits, resolve closes it.
    const adminUid = `chat-adm-${randomUUID().slice(0, 12)}`;
    await callerFor(adminUid).player.bootstrap({ displayName: "Mod Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" });
    const admin = callerFor(adminUid);
    const queue = await admin.admin.social.reports();
    const mine = queue.find((r: { id: number }) => r.id === reportId);
    expect(mine).toMatchObject({ snapshot: expect.objectContaining({ body: "reportable" }) });
    await admin.admin.social.deleteCorpMessage({ messageId: posted.id, reason: "spam confirmed" });
    const { messages } = await founder.caller.corps.messages();
    expect(messages.some((m: { id: number }) => m.id === posted.id)).toBe(false);
    await admin.admin.social.resolveReport({ reportId, resolution: "deleted + warned" });
    const resolved = await admin.admin.social.reports({ status: "resolved" });
    expect(resolved.some((r: { id: number }) => r.id === reportId)).toBe(true);
  });

  it("retention keeps last-500-or-14-days, whichever is larger", async () => {
    const w = await chatWorld();
    const { founder, corpId } = await foundCorp(w.id);
    const now = new Date();
    const old = new Date(now.getTime() - 20 * 24 * 3_600_000); // 20 days back
    // 505 ancient messages: the newest 500 survive on the count rule even
    // though ALL are past 14 days; the 5 oldest die.
    await db.insert(corpMessages).values(
      Array.from({ length: 505 }, (_, i) => ({
        corpId,
        galaxyId: w.id,
        playerId: founder.playerId,
        handle: "Historian",
        body: `log ${i}`,
        createdAt: new Date(old.getTime() + i * 1000),
      }))
    );
    await runCorpChatRetention(db, w.id, now);
    const remaining = await db.select().from(corpMessages).where(eq(corpMessages.corpId, corpId));
    expect(remaining).toHaveLength(500);
    // The knobs are config (v0.3 §4 chat.retention.corp): a tighter season keeps fewer.
    await runCorpChatRetention(db, w.id, now, { messages: 10, days: 1 });
    expect(await db.select().from(corpMessages).where(eq(corpMessages.corpId, corpId))).toHaveLength(10);
    // The survivors are the newest 500 (log 5..504).
    expect(remaining.some((m) => m.body === "log 4")).toBe(false);
    expect(remaining.some((m) => m.body === "log 5")).toBe(true);
  });
});
