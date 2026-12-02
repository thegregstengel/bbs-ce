/**
 * Game log (console: "Game logs for all the things!") — the playerProcedure
 * middleware writes one game_log row per successful player mutation. Total
 * coverage comes from the single code path, so a couple of representative
 * mutations prove the layer; per-dimension reads are the console's queries.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { adminUsers, createDb, feedback, gameLog, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { resolveClientLabel } from "@bbs/domain";
import { sanitizeGameLogDetails } from "../routers/player.js";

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

describe("game log middleware", () => {
  it("logs successful mutations with action path and account uid", async () => {
    const uid = `glog-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Log Subject" });

    const rows = await db.select().from(gameLog).where(eq(gameLog.userId, uid)).orderBy(desc(gameLog.id));
    expect(rows.length).toBe(1);
    expect(rows[0]!.action).toBe("player.bootstrap");
    expect((rows[0]!.details as { displayName?: string }).displayName).toBe("Log Subject");
    // Pre-enrollment: account attribution only.
    expect(rows[0]!.galaxyId).toBeNull();
    expect(rows[0]!.playerId).toBeNull();
  });

  it("does not log failed mutations or queries", async () => {
    const uid = `glog-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await expect(caller.player.bootstrap({ displayName: "!" })).rejects.toThrow(); // invalid handle
    await caller.player.me(); // query — never logged
    const rows = await db.select().from(gameLog).where(eq(gameLog.userId, uid));
    expect(rows.length).toBe(0);
  });

  it("extracts targets and serves the admin per-dimension queries", async () => {
    const uid = `glog-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Log Target" });
    const seasonId = `glog-${randomUUID().slice(0, 8)}`;
    // joinSeason fails (no such season) — must NOT log…
    await expect(caller.player.joinSeason({ seasonId })).rejects.toThrow();
    const failed = await db
      .select()
      .from(gameLog)
      .where(and(eq(gameLog.userId, uid), eq(gameLog.action, "player.joinSeason")));
    expect(failed.length).toBe(0);

    // …and the admin logs surface reads by user/action.
    await db.insert(adminUsers).values({ userId: uid, role: "owner" }); // harness: admin bootstrap
    const admin = callerFor(uid);
    const byUser = await admin.admin.logs.query({ userId: uid });
    expect(byUser.length).toBe(1);
    expect(byUser[0]!.action).toBe("player.bootstrap");
    const filtered = await admin.admin.logs.query({ userId: uid, actionPrefix: "trade." });
    expect(filtered.length).toBe(0);
  });
});

describe("game log sanitizer — what happened, never what was said", () => {
  it("redacts user-authored content fields and passes structure through", () => {
    expect(
      sanitizeGameLogDetails({
        body: "secret message",
        message: "hi crew",
        notice: "MOTD here",
        reason: "he was mean",
        note: null, // clearing a note is structure, not content
        sectorNumber: 42,
        planetId: "p-1",
        favorite: true,
        tag: "hideout",
        nested: { note: "deep secret", amount: 7, list: [{ memo: "x" }] },
      })
    ).toEqual({
      body: "[redacted len=14]",
      message: "[redacted len=7]",
      notice: "[redacted len=9]",
      reason: "[redacted len=11]",
      note: null,
      sectorNumber: 42,
      planetId: "p-1",
      favorite: true,
      tag: "[redacted len=7]",
      nested: { note: "[redacted len=11]", amount: 7, list: [{ memo: "[redacted len=1]" }] },
    });
    // Non-object inputs survive unchanged.
    expect(sanitizeGameLogDetails(undefined)).toBeUndefined();
    expect(sanitizeGameLogDetails("plain")).toBe("plain");
  });

  it("stores redacted feedback bodies in game_log while the feature keeps the full text", async () => {
    const uid = `glog-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Log Redact" });
    await caller.feedback.submit({ body: "secret message", platform: "web" });

    const [row] = await db
      .select()
      .from(gameLog)
      .where(and(eq(gameLog.userId, uid), eq(gameLog.action, "feedback.submit")));
    const details = row!.details as Record<string, unknown>;
    expect(details.body).toBe("[redacted len=14]"); // content gone…
    expect(details.platform).toBe("web"); // …structure kept
    expect(JSON.stringify(details)).not.toContain("secret message");

    // The feedback feature itself is untouched — the console still reads the
    // full body from the feedback table (which purgeAccount handles).
    const [fb] = await db.select().from(feedback).where(eq(feedback.userId, uid));
    expect(fb!.body).toBe("secret message");

    // The admin logs explorer serves redacted rows without complaint.
    await db.insert(adminUsers).values({ userId: uid, role: "owner" }); // harness: admin bootstrap
    const admin = callerFor(uid);
    const rows = await admin.admin.logs.query({ userId: uid, actionPrefix: "feedback." });
    expect(rows.length).toBe(1);
    expect((rows[0]!.details as Record<string, unknown>).body).toBe("[redacted len=14]");
  });
});

describe("game log client attribution (#497)", () => {
  function callerWithClient(uid: string, client: string | null | undefined) {
    return createCaller({
      db,
      auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
      ...(client !== undefined ? { client } : {}),
    });
  }

  it("writes the edge-resolved client label on the row and the console reads + filters it", async () => {
    const uid = `glog-${randomUUID().slice(0, 12)}`;
    const label = resolveClientLabel("android/2.11.0/3e15443", "android-okhttp").label;
    await callerWithClient(uid, label).player.bootstrap({ displayName: "Log Client" });

    const [row] = await db.select().from(gameLog).where(eq(gameLog.userId, uid));
    expect(row!.client).toBe("android/2.11.0/3e15443");

    await db.insert(adminUsers).values({ userId: uid, role: "owner" }); // harness: admin bootstrap
    const admin = callerWithClient(uid, label);
    const rows = await admin.admin.logs.query({ userId: uid });
    expect(rows[0]!.client).toBe("android/2.11.0/3e15443");
    expect(await admin.admin.logs.query({ userId: uid, clientPrefix: "android/2.11" })).toHaveLength(1);
    expect(await admin.admin.logs.query({ userId: uid, clientPrefix: "undeclared:" })).toHaveLength(0);
  });

  it("a pre-2.11 build (no header) is served and recorded as undeclared", async () => {
    const uid = `glog-${randomUUID().slice(0, 12)}`;
    const label = resolveClientLabel(undefined, "android-okhttp").label;
    await callerWithClient(uid, label).player.bootstrap({ displayName: "Log Legacy" });
    const [row] = await db.select().from(gameLog).where(eq(gameLog.userId, uid));
    expect(row!.client).toBe("undeclared:android-okhttp");
  });

  it("contexts that never crossed the edge leave the column null", async () => {
    const uid = `glog-${randomUUID().slice(0, 12)}`;
    await callerWithClient(uid, undefined).player.bootstrap({ displayName: "Log Direct" });
    const [row] = await db.select().from(gameLog).where(eq(gameLog.userId, uid));
    expect(row!.client).toBeNull();
  });

  it("the DB caps the column (CHECK game_log_client_len) so no write path can store a blob", async () => {
    await expect(
      db.insert(gameLog).values({ userId: `glog-${randomUUID().slice(0, 12)}`, action: "test.blob", client: "x".repeat(97) })
    ).rejects.toThrow();
  });
});
