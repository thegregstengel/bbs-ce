/**
 * Admin broadcasts — the interrupt channel, over real Postgres.
 *
 * v1's dashboard could push a notice that appeared as a toast or a blocking
 * modal; the mobile client half survived the port and has been polling into
 * a stub ever since. These tests hold the contract that makes it real: only
 * an admin may send, a notice reaches exactly the galaxy it was addressed
 * to, it stops being delivered when it expires or is revoked, an
 * acknowledgement is per ACCOUNT and permanent, and every mutation is
 * audited.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  adminBroadcasts,
  adminBroadcastDismissals,
  adminUsers,
  auditLog,
  createDb,
  galaxies,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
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
  const id = `bc-${randomUUID().slice(0, 10)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return id;
}

async function enroll(galaxyId: string) {
  const uid = `bc-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cap ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  return { uid, caller, playerId: player.id };
}

async function adminCaller() {
  const uid = `bc-adm-${randomUUID().slice(0, 13)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ad ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" });
  return { uid, caller };
}

const NOTICE = {
  title: "Server maintenance",
  message: "The galaxy goes read-only at 21:00 ET for about an hour.",
  style: "modal" as const,
  priority: "warning" as const,
};

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "bc-tests");
  await seedShipCatalog(db, "bc-tests");
});

describe("the admin gate", () => {
  it("refuses a captain, and refuses a captain who is merely enrolled", async () => {
    const g = await world();
    const player = await enroll(g);
    await expect(player.caller.admin.broadcast.send({ ...NOTICE, galaxyId: g })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.caller.admin.broadcast.recent({ galaxyId: g })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(player.caller.admin.broadcast.revoke({ broadcastId: randomUUID() })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("delivery", () => {
  it("reaches every captain in the target galaxy and NOBODY in another", async () => {
    const here = await world();
    const elsewhere = await world();
    const [a, b, outsider, adm] = [await enroll(here), await enroll(here), await enroll(elsewhere), await adminCaller()];

    const sent = await adm.caller.admin.broadcast.send({ ...NOTICE, galaxyId: here });
    expect(sent).toMatchObject({ sent: 1, galaxyIds: [here] });

    for (const captain of [a, b]) {
      const mine = await captain.caller.player.broadcasts();
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({
        galaxyId: here,
        title: NOTICE.title,
        message: NOTICE.message,
        style: "modal",
        priority: "warning",
        source: "admin",
        url: null,
        urlLabel: null,
        expiresAt: null,
        createdBy: adm.uid,
      });
    }
    expect(await outsider.caller.player.broadcasts()).toEqual([]);
  });

  it("carries the optional call to action, and refuses a label with no link", async () => {
    const g = await world();
    const player = await enroll(g);
    const adm = await adminCaller();
    await adm.caller.admin.broadcast.send({
      ...NOTICE,
      title: "Patch notes",
      style: "toast",
      priority: "info",
      galaxyId: g,
      url: "https://example.com/notes",
      urlLabel: "Read them",
    });
    const [notice] = await player.caller.player.broadcasts();
    expect(notice).toMatchObject({ style: "toast", priority: "info", url: "https://example.com/notes", urlLabel: "Read them" });

    await expect(
      adm.caller.admin.broadcast.send({ ...NOTICE, title: "Dangling", galaxyId: g, urlLabel: "Open" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("sorts critical ahead of the rest, so the first modal is the urgent one", async () => {
    const g = await world();
    const player = await enroll(g);
    const adm = await adminCaller();
    await adm.caller.admin.broadcast.send({ ...NOTICE, title: "Routine", priority: "info", galaxyId: g });
    await adm.caller.admin.broadcast.send({ ...NOTICE, title: "EVACUATE", priority: "critical", galaxyId: g });
    const mine = await player.caller.player.broadcasts();
    expect(mine.map((n) => n.title)).toEqual(["EVACUATE", "Routine"]);
  });

  it("omitting the galaxy hits every ACTIVE galaxy — and only active ones", async () => {
    const a = await world();
    const b = await world();
    const archived = await world();
    await db.update(galaxies).set({ status: "archived" }).where(eq(galaxies.id, archived));
    const adm = await adminCaller();

    const sent = await adm.caller.admin.broadcast.send({ ...NOTICE, title: `Fleet-wide ${randomUUID().slice(0, 8)}` });
    expect(sent.galaxyIds).toEqual(expect.arrayContaining([a, b]));
    expect(sent.galaxyIds).not.toContain(archived);
    expect(sent.sent).toBe(sent.galaxyIds.length);
  });

  it("un-enrolled accounts poll into an empty list rather than an error", async () => {
    const uid = `bc-solo-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: `So ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
    expect(await caller.player.broadcasts()).toEqual([]);
  });
});

describe("lifetime", () => {
  it("stops delivering once the expiry passes", async () => {
    const g = await world();
    const player = await enroll(g);
    const adm = await adminCaller();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await adm.caller.admin.broadcast.send({ ...NOTICE, title: "Short notice", galaxyId: g, expiresAt });

    const live = await player.caller.player.broadcasts();
    expect(live).toHaveLength(1);
    expect(live[0]!.expiresAt).toBeTruthy();

    // Walk the clock past the window (the notice is deliverable while
    // expires_at is in the FUTURE — no job flips a flag).
    await db
      .update(adminBroadcasts)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(adminBroadcasts.id, live[0]!.id));
    expect(await player.caller.player.broadcasts()).toEqual([]);
  });

  it("refuses an expiry in the past or beyond the 30-day ceiling", async () => {
    const g = await world();
    const adm = await adminCaller();
    await expect(
      adm.caller.admin.broadcast.send({ ...NOTICE, galaxyId: g, expiresAt: new Date(Date.now() - 1000).toISOString() })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      adm.caller.admin.broadcast.send({
        ...NOTICE,
        galaxyId: g,
        expiresAt: new Date(Date.now() + 31 * 86_400_000).toISOString(),
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("revoking pulls it out of every captain's poll and is audited", async () => {
    const g = await world();
    const player = await enroll(g);
    const adm = await adminCaller();
    await adm.caller.admin.broadcast.send({ ...NOTICE, title: "Oops, wrong galaxy", galaxyId: g });
    const [live] = await player.caller.player.broadcasts();

    await adm.caller.admin.broadcast.revoke({ broadcastId: live!.id });
    expect(await player.caller.player.broadcasts()).toEqual([]);
    await expect(adm.caller.admin.broadcast.revoke({ broadcastId: live!.id })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    const [row] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "broadcast.revoke"), eq(auditLog.targetId, live!.id)));
    expect(row).toBeTruthy();
    expect(row!.actorUserId).toBe(adm.uid);
  });
});

describe("acknowledgement", () => {
  it("is per account and permanent — and leaves everyone else's copy alone", async () => {
    const g = await world();
    const mine = await enroll(g);
    const theirs = await enroll(g);
    const adm = await adminCaller();
    await adm.caller.admin.broadcast.send({ ...NOTICE, title: "Read me once", galaxyId: g });
    const [notice] = await mine.caller.player.broadcasts();

    expect(await mine.caller.player.dismissBroadcast({ broadcastId: notice!.id })).toEqual({ dismissed: true });
    expect(await mine.caller.player.broadcasts()).toEqual([]);
    // The other captain still owes an acknowledgement.
    expect((await theirs.caller.player.broadcasts()).map((n) => n.id)).toEqual([notice!.id]);

    // Idempotent: a double tap (or a retried request) is one row, not a crash.
    await mine.caller.player.dismissBroadcast({ broadcastId: notice!.id });
    const rows = await db
      .select()
      .from(adminBroadcastDismissals)
      .where(and(eq(adminBroadcastDismissals.broadcastId, notice!.id), eq(adminBroadcastDismissals.userId, mine.uid)));
    expect(rows).toHaveLength(1);
  });

  it("404s an unknown broadcast id", async () => {
    const g = await world();
    const player = await enroll(g);
    await expect(player.caller.player.dismissBroadcast({ broadcastId: randomUUID() })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("guardrails", () => {
  it("audits the send with the whole shape of what went out", async () => {
    const g = await world();
    const adm = await adminCaller();
    const title = `Audited ${randomUUID().slice(0, 8)}`;
    const sent = await adm.caller.admin.broadcast.send({ ...NOTICE, title, galaxyId: g, style: "toast", priority: "critical" });

    const [row] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "broadcast.send"), eq(auditLog.targetId, g)))
      .orderBy(desc(auditLog.id))
      .limit(1);
    expect(row).toBeTruthy();
    expect(row!.actorUserId).toBe(adm.uid);
    expect(row!.after).toMatchObject({ title, style: "toast", priority: "critical", galaxies: 1 });
    expect((row!.after as { broadcastIds: string[] }).broadcastIds).toHaveLength(sent.sent);
  });

  it("refuses to fire the same live notice twice — a double-clicked form is not two interruptions", async () => {
    const g = await world();
    const adm = await adminCaller();
    const notice = { ...NOTICE, title: `Dupe ${randomUUID().slice(0, 8)}`, galaxyId: g };
    await adm.caller.admin.broadcast.send(notice);
    await expect(adm.caller.admin.broadcast.send(notice)).rejects.toMatchObject({ code: "CONFLICT" });

    // Revoking clears the way to re-send the same words.
    const [live] = await adm.caller.admin.broadcast.recent({ galaxyId: g });
    await adm.caller.admin.broadcast.revoke({ broadcastId: live!.id });
    await expect(adm.caller.admin.broadcast.send(notice)).resolves.toMatchObject({ sent: 1 });
  });

  it("bounds the input", async () => {
    const g = await world();
    const adm = await adminCaller();
    await expect(adm.caller.admin.broadcast.send({ ...NOTICE, title: "", galaxyId: g })).rejects.toBeTruthy();
    await expect(adm.caller.admin.broadcast.send({ ...NOTICE, title: "x".repeat(121), galaxyId: g })).rejects.toBeTruthy();
    await expect(adm.caller.admin.broadcast.send({ ...NOTICE, message: "y".repeat(1001), galaxyId: g })).rejects.toBeTruthy();
  });

  it("counts acknowledgements on the console's recent list", async () => {
    const g = await world();
    const captain = await enroll(g);
    const adm = await adminCaller();
    await adm.caller.admin.broadcast.send({ ...NOTICE, title: `Counted ${randomUUID().slice(0, 8)}`, galaxyId: g });
    const [before] = await adm.caller.admin.broadcast.recent({ galaxyId: g });
    expect(before!.dismissals).toBe(0);

    await captain.caller.player.dismissBroadcast({ broadcastId: before!.id });
    const [after] = await adm.caller.admin.broadcast.recent({ galaxyId: g });
    expect(after!.dismissals).toBe(1);
  });
});
