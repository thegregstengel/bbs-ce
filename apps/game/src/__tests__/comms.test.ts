/**
 * Communications loop — feedback in, admin reply out, inbox read/delete,
 * unread count (the Settings tab dot), broadcasts w/ read receipts, and
 * admin feed posts (announcement + version update).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { adminUsers, createDb, outboxEvents, type Db } from "@bbs/db";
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
});

describe("communications", () => {
  it("feedback → admin respond → inbox → read → delete (the whole loop)", async () => {
    const playerUid = `comms-p-${randomUUID().slice(0, 10)}`;
    const adminUid = `comms-a-${randomUUID().slice(0, 10)}`;
    const player = callerFor(playerUid);
    const admin = callerFor(adminUid);
    await player.player.bootstrap({ displayName: "Comms Player" });
    await admin.player.bootstrap({ displayName: "Comms Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" }); // harness: admin bootstrap

    // Player submits feedback (Settings card).
    await player.feedback.submit({ body: "The tavern music is too quiet.", platform: "web", appVersion: "2.0.0" });
    const queue = await admin.admin.feedback.list({ status: "new", limit: 200 });
    const mine = queue.find((f: (typeof queue)[number]) => f.userId === playerUid);
    expect(mine).toBeTruthy();
    expect(mine!.handle).toBe("Comms Player");

    // Admin responds — feedback flips to responded, mail lands in the inbox.
    await admin.admin.feedback.respond({ feedbackId: mine!.id, subject: "Re: your feedback", body: "Turning it up. Thanks, captain." });
    const responded = await admin.admin.feedback.list({ status: "responded", limit: 200 });
    expect(responded.some((f: (typeof responded)[number]) => f.id === mine!.id)).toBe(true);

    // Inbox: unread → dot; read; delete.
    expect((await player.mail.unreadCount()).count).toBe(1);
    const inbox = await player.mail.list();
    expect(inbox.length).toBe(1);
    expect(inbox[0]!.isFeedbackReply).toBe(true);
    expect(inbox[0]!.readAt).toBeNull();
    await player.mail.read({ mailId: inbox[0]!.id });
    expect((await player.mail.unreadCount()).count).toBe(0);
    await player.mail.remove({ mailId: inbox[0]!.id });
    expect((await player.mail.list()).length).toBe(0);

    // Another player's mail is not touchable.
    await expect(admin.mail.read({ mailId: inbox[0]!.id })).rejects.toThrow();
  });

  it("broadcast mail fans out with read receipts", async () => {
    const adminUid = `comms-b-${randomUUID().slice(0, 10)}`;
    const admin = callerFor(adminUid);
    await admin.player.bootstrap({ displayName: "Blast Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" });

    const r = await admin.admin.mail.send({ subject: "Season 2 approaches", body: "Sharpen your torps.", toUserId: adminUid });
    expect(r.sent).toBe(1);
    const sent = await admin.admin.mail.sent({ limit: 20 });
    const blast = sent.find((m: (typeof sent)[number]) => m.subject === "Season 2 approaches");
    expect(blast).toBeTruthy();
    expect(blast!.recipients).toBe(1);
    expect(blast!.reads).toBe(0);
    const inbox = await admin.mail.list();
    await admin.mail.read({ mailId: inbox[0]!.id });
    const after = await admin.admin.mail.sent({ limit: 20 });
    expect(after.find((m: (typeof after)[number]) => m.subject === "Season 2 approaches")!.reads).toBe(1);
  });

  it("admin feed post + version update land as outbox events; delete removes", async () => {
    const adminUid = `comms-f-${randomUUID().slice(0, 10)}`;
    const admin = callerFor(adminUid);
    await admin.player.bootstrap({ displayName: "Feed Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" });

    const seasonId = `comms-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id: seasonId, name: "Comms Season", seed: "comms", sectorCount: 60, maxPlayers: 5 });

    const posted = await admin.admin.feed.post({ galaxyId: seasonId, title: "Double XP weekend", body: "Go wild." });
    // feed.versionUpdate is retired (version announcements are toast
    // broadcasts now) — historical VersionUpdate rows must still list.
    await db.insert(outboxEvents).values({ galaxyId: seasonId, eventType: "VersionUpdate", payload: { version: "2.1.0", notes: "" } });

    const list = await admin.admin.feed.list({ galaxyId: seasonId, publicOnly: true, limit: 50 });
    expect(list.rows.some((e: (typeof list.rows)[number]) => e.eventType === "AdminAnnouncement" && e.id === posted.eventId)).toBe(true);
    expect(list.rows.some((e: (typeof list.rows)[number]) => e.eventType === "VersionUpdate")).toBe(true);
    expect(list.total).toBeGreaterThanOrEqual(2);

    await admin.admin.feed.delete({ eventId: posted.eventId });
    const [gone] = await db.select().from(outboxEvents).where(eq(outboxEvents.id, posted.eventId));
    expect(gone).toBeUndefined();
  });
});
