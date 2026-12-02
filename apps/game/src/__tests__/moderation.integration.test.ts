/** Moderation floor for chat (comms-hub v0.3 §5, leg 6): reports, auto-hide, silence, hide/restore, the pulse. */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql as dsql } from "drizzle-orm";
import { adminUsers, auditLog, commsMentions, createDb, galaxies, galaxyMessages, players, seasons, sectors, seedMarketConfig, seedShipCatalog, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { DEFAULT_CHAT_CONFIG } from "@bbs/domain";
import { EVENTS_CHANNEL } from "@bbs/jobs";
import { and } from "drizzle-orm";
import { appRouter } from "../router.js";
import { reportMessage } from "../repos/moderation.js";
import { eventBus, startEventBus, GALAXY_MESSAGE_HIDDEN_LIVE_EVENT, type LiveEvent } from "../live.js";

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

async function world() {
  const id = `mod-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  await db.execute(
    dsql`insert into game_config (scope, key, value, active, version, updated_by) values (${`galaxy:${id}`}, 'meta_social', ${JSON.stringify({ chat: { enabled: { galaxy: true, hails: true } } })}::jsonb, true, 1, 'test')`
  );
  return { id };
}

async function enroll(galaxyId: string, handle?: string) {
  const uid = `mod-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: handle ?? `Md ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ credits: 500_000, xp: 250_000, level: 50 }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id, handle: player.handle };
}

async function staff(role: "moderator" | "viewer" = "moderator") {
  const uid = `mod-staff-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `St ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role, createdBy: "test" });
  return { uid, caller };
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
  await seedMarketConfig(db, "mod-tests");
  await seedShipCatalog(db, "mod-tests");
});

describe("reports", { timeout: 20_000 }, () => {
  it("a Galaxy post: not your own, one per reporter, cooldown across kinds, frozen snapshot, console sees the kind", async () => {
    const w = await world();
    const author = await enroll(w.id);
    const r1 = await enroll(w.id);
    const r2 = await enroll(w.id);
    const post = await author.caller.chat.post({ body: "an objectionable opinion" });
    await expect(author.caller.chat.report({ messageId: post.id, reason: "self" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const first = await r1.caller.chat.report({ messageId: post.id, reason: "harassment" });
    expect(first).toEqual({ reportId: expect.any(Number), reportCount: 1, autoHidden: false });
    await expect(r1.caller.chat.report({ messageId: post.id, reason: "again" })).rejects.toMatchObject({ code: "CONFLICT" });
    // Cooldown spans kinds: r1 just reported, so a hail report right after bounces too.
    const { hailId } = await author.caller.hails.start({ playerId: r1.playerId });
    const hail = await author.caller.hails.send({ hailId, body: "rude hail" });
    await expect(r1.caller.hails.report({ messageId: hail.id, reason: "rude" })).rejects.toMatchObject({ code: "CONFLICT" });
    // Someone outside the hail cannot report it (NOT_FOUND, not a leak).
    await expect(r2.caller.hails.report({ messageId: hail.id, reason: "nosy" })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const { caller: mod } = await staff();
    const queue = await mod.admin.social.reports({ status: "pending", limit: 200 });
    const row = queue.find((q: { galaxyMessageId: number | null }) => q.galaxyMessageId === post.id);
    expect(row).toMatchObject({ kind: "galaxy_message", snapshot: { handle: author.handle, playerId: author.playerId, body: "an objectionable opinion" }, reason: "harassment" });
  });

  it("auto-hide at the threshold: the post leaves every list, its mentions stop badging, clients drop it live, reports resolve", async () => {
    const w = await world();
    const author = await enroll(w.id);
    const target = await enroll(w.id, `Tg ${randomUUID().slice(0, 4)}`);
    const reporters = [await enroll(w.id), await enroll(w.id), await enroll(w.id)];
    const reader = await enroll(w.id);
    const post = await author.caller.chat.post({ body: `@${target.handle} you smell` });
    expect((await target.caller.comms.unread()).mentions).toBe(1);

    const stop = startEventBus(DATABASE_URL);
    try {
      await waitForListen(w.id);
      const stream = await reader.caller.live.events();
      const received = (async () => {
        for await (const e of stream) if (e.eventType === GALAXY_MESSAGE_HIDDEN_LIVE_EVENT) return e;
        return null;
      })();
      for (let i = 0; i < 100 && eventBus.listenerCount("event") === 0; i++) await new Promise((r) => setTimeout(r, 100));

      // Three DISTINCT reporters (the per-reporter cooldown is bypassed via the repo's `now`).
      const t0 = Date.now();
      const results = [];
      for (const [i, r] of reporters.entries()) {
        results.push(await reportMessage(db, { playerId: r.playerId, kind: "galaxy_message", messageId: post.id, reason: `r${i}`, config: ON, now: new Date(t0 + i) }));
      }
      expect(results.map((x) => x.autoHidden)).toEqual([false, false, true]);
      const event = await Promise.race([received, new Promise((_, reject) => setTimeout(() => reject(new Error("no hide within 10s")), 10_000))]);
      expect(event).toMatchObject({ private: false, payload: { messageId: post.id } });
    } finally {
      await stop();
    }
    expect((await reader.caller.chat.list()).messages.some((m) => m.id === post.id)).toBe(false);
    expect((await reader.caller.screens.feed({ limit: 20 })).posts.some((m) => m.id === post.id)).toBe(false);
    expect(await db.select().from(commsMentions).where(eq(commsMentions.messageId, post.id))).toHaveLength(0);
    expect((await target.caller.comms.unread()).mentions).toBe(0);
    const [row] = await db.select().from(galaxyMessages).where(eq(galaxyMessages.id, post.id));
    expect(row!.hiddenBy).toBe("auto");
    const { caller: mod } = await staff();
    const resolved = await mod.admin.social.reports({ status: "resolved", limit: 200 });
    expect(resolved.filter((q: { galaxyMessageId: number | null }) => q.galaxyMessageId === post.id)).toHaveLength(3);
  }, 30_000);
});

describe("the desk", { timeout: 20_000 }, () => {
  it("moderator hides + restores a hail message with audit; a viewer is refused", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const { hailId } = await a.caller.hails.start({ playerId: b.playerId });
    const msg = await a.caller.hails.send({ hailId, body: "take this down" });
    const { uid, caller: mod } = await staff("moderator");
    const { caller: viewer } = await staff("viewer");
    await expect(viewer.admin.social.hideMessage({ kind: "hail_message", messageId: msg.id, reason: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(mod.admin.social.hideMessage({ kind: "hail_message", messageId: msg.id, reason: "abuse" })).resolves.toEqual({ hidden: true, reportsResolved: 0 });
    expect((await b.caller.hails.thread({ hailId })).messages).toHaveLength(0);
    expect((await b.caller.hails.list()).threads[0]).toMatchObject({ hailId, preview: null, unread: 0 });
    const [audited] = await db.select().from(auditLog).where(and(eq(auditLog.actorUserId, uid), eq(auditLog.action, "social.message.hide")));
    expect(audited).toMatchObject({ targetKind: "hail_message", targetId: String(msg.id), before: { body: "take this down", playerId: a.playerId } });
    await mod.admin.social.restoreMessage({ kind: "hail_message", messageId: msg.id });
    expect((await b.caller.hails.thread({ hailId })).messages[0]).toMatchObject({ id: msg.id });
    await expect(mod.admin.social.hideMessage({ kind: "galaxy_message", messageId: 2_000_000_000, reason: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("silence stops every chat surface, tells the composer, lists on the desk, revokes, and expires", async () => {
    const w = await world();
    const loud = await enroll(w.id);
    const other = await enroll(w.id);
    const { corp } = await loud.caller.corps.create({ name: `Md ${randomUUID().slice(0, 6)}` });
    expect(corp).toBeTruthy();
    const { hailId } = await loud.caller.hails.start({ playerId: other.playerId });
    const { uid, caller: mod } = await staff();
    const silenced = await mod.admin.social.silence({ playerId: loud.playerId, duration: "24h", reason: "spamming the galaxy" });
    expect(silenced).toMatchObject({ silenceId: expect.any(Number), handle: loud.handle, galaxyId: w.id });

    await expect(loud.caller.chat.post({ body: "still here" })).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("silenced until") });
    await expect(loud.caller.corps.postMessage({ message: "still here" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(loud.caller.corps.setNotice({ notice: "still here" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(loud.caller.hails.send({ hailId, body: "still here" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Every composer learns it from its own rules — nothing mirrored.
    expect((await loud.caller.chat.list()).posting).toMatchObject({ canPost: false, blockedReason: expect.stringContaining("Silenced until"), silencedUntil: silenced.until });
    expect((await loud.caller.corps.messages()).silencedUntil).toBe(silenced.until);
    expect((await loud.caller.hails.list()).silencedUntil).toBe(silenced.until);
    expect((await loud.caller.screens.feed({ limit: 5 })).posting.silencedUntil).toBe(silenced.until);
    // Reading is untouched.
    await expect(loud.caller.chat.list()).resolves.toBeTruthy();
    // Others are untouched.
    await expect(other.caller.chat.post({ body: "free as ever" })).resolves.toBeTruthy();

    const listed = await mod.admin.social.silences({ galaxyId: w.id });
    expect(listed).toEqual([expect.objectContaining({ id: silenced.silenceId, playerId: loud.playerId, handle: loud.handle, reason: "spamming the galaxy", createdBy: uid })]);
    await mod.admin.social.revokeSilence({ silenceId: silenced.silenceId });
    await expect(loud.caller.chat.post({ body: "back" })).resolves.toBeTruthy();
    expect(await mod.admin.social.silences({ galaxyId: w.id })).toEqual([]);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.actorUserId, uid), eq(auditLog.targetId, loud.playerId)));
    expect(audits.map((a) => a.action).sort()).toEqual(["social.silence", "social.silence.revoke"]);

    // Expiry: a silence in the past is not a silence.
    await db.execute(dsql`insert into chat_silences (player_id, galaxy_id, until, reason, created_by) values (${loud.playerId}, ${w.id}, now() - interval '1 minute', 'old', 'test')`);
    await expect(loud.caller.chat.post({ body: "expired" })).resolves.toBeTruthy();
  });

  it("the pulse: 24 hourly buckets of messages (three surfaces) and reports on admin.health", async () => {
    const w = await world();
    const a = await enroll(w.id);
    const b = await enroll(w.id);
    const { caller: mod } = await staff("viewer");
    const before = (await mod.admin.health()).chat;
    expect(before.messagesByHour).toHaveLength(24);
    expect(before.reportsByHour).toHaveLength(24);
    const post = await a.caller.chat.post({ body: "pulse" });
    const { hailId } = await a.caller.hails.start({ playerId: b.playerId });
    await a.caller.hails.send({ hailId, body: "pulse" });
    await b.caller.chat.report({ messageId: post.id, reason: "pulse" });
    const after = (await mod.admin.health()).chat;
    expect(after.messagesByHour[23]! - before.messagesByHour[23]!).toBeGreaterThanOrEqual(2);
    expect(after.reportsByHour[23]! - before.reportsByHour[23]!).toBeGreaterThanOrEqual(1);
  });
});
