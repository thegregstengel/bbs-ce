/**
 * Console role tiers — beta-exit S8 / comms-hub v0.3 leg 1 (P1).
 *
 * A row in admin_users is console ACCESS (viewer). Writes are gated by rank:
 * moderator → content moderation, admin → operations, owner → the roster and
 * galaxy nuke. The completeness test walks EVERY admin.* / seasons.* mutation
 * as a viewer so a new procedure can't ship on the bare `adminProcedure`.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { adminUsers, createDb, type Db } from "@bbs/db";
import { createCallerFactory, ADMIN_ROLES, type AdminRole } from "@bbs/contracts";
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

async function roster(role: AdminRole) {
  const uid = `role-${role}-${randomUUID().slice(0, 10)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Role ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role, createdBy: "test" });
  return { uid, caller };
}

const forbidden = { code: "FORBIDDEN" };

beforeAll(async () => {
  db = createDb(DATABASE_URL);
});

describe("admin role tiers", () => {
  it("admins.me reports the caller's own role", async () => {
    for (const role of ADMIN_ROLES) {
      const { uid, caller } = await roster(role);
      await expect(caller.admin.admins.me()).resolves.toEqual({ userId: uid, role });
    }
  });

  it("viewer: reads everything, writes nothing", async () => {
    const { caller } = await roster("viewer");
    await expect(caller.admin.health()).resolves.toMatchObject({ activeGalaxies: expect.any(Number) });
    await expect(caller.admin.audit.list({})).resolves.toBeTruthy();
    await expect(caller.admin.admins.list()).resolves.toBeTruthy();
    await expect(caller.admin.social.resolveReport({ reportId: 1, resolution: "x" })).rejects.toMatchObject(forbidden);
    await expect(caller.admin.bans.revoke({ banId: randomUUID() })).rejects.toMatchObject(forbidden);
  });

  it("moderator: past the moderation gate, stopped at operations", async () => {
    const { caller } = await roster("moderator");
    // NOT_FOUND, not FORBIDDEN — the role gate passed and the procedure ran.
    await expect(caller.admin.social.resolveReport({ reportId: 2_000_000_000, resolution: "test" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(caller.admin.bans.revoke({ banId: randomUUID() })).rejects.toMatchObject(forbidden);
    await expect(caller.admin.config.set({ key: "x", galaxyId: null, value: {}, reason: "no" } as never)).rejects.toMatchObject(forbidden);
    await expect(caller.admin.admins.revoke({ userId: "nobody" })).rejects.toMatchObject(forbidden);
  });

  it("admin: operations pass, the roster and nuke stay owner-only", async () => {
    const { caller } = await roster("admin");
    await expect(caller.admin.bans.revoke({ banId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.admin.admins.grant({ userId: "nobody", role: "viewer" })).rejects.toMatchObject(forbidden);
    await expect(caller.admin.admins.revoke({ userId: "nobody" })).rejects.toMatchObject(forbidden);
    await expect(caller.admin.worlds.nuke({ galaxyId: "nope", confirm: "nope" } as never)).rejects.toMatchObject(forbidden);
  });

  it("owner: the roster is theirs", async () => {
    const { caller } = await roster("owner");
    // Past the gate: an unknown uid is refused by the procedure, not the role check.
    await expect(caller.admin.admins.grant({ userId: `ghost-${randomUUID()}`, role: "viewer" })).rejects.not.toMatchObject(forbidden);
  });

  it("COMPLETENESS: every admin.* and seasons.* mutation refuses a viewer before parsing input", async () => {
    const { caller } = await roster("viewer");
    const procedures = appRouter._def.procedures as unknown as Record<string, { _def: { type: string } }>;
    const mutations = Object.entries(procedures)
      .filter(([path, p]) => (path.startsWith("admin.") || path.startsWith("seasons.")) && p._def.type === "mutation")
      .map(([path]) => path)
      // bootstrapSelf is deliberately NOT admin-gated (empty-roster promotion);
      // it refuses on its own once any row exists.
      .filter((path) => path !== "admin.admins.bootstrapSelf");
    expect(mutations.length).toBeGreaterThan(40);

    const leaks: string[] = [];
    for (const path of mutations) {
      const fn = path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], caller) as (i: unknown) => Promise<unknown>;
      try {
        await fn({});
        leaks.push(`${path} (resolved)`);
      } catch (err) {
        const code = (err as { code?: string }).code;
        // BAD_REQUEST here would mean input parsing ran BEFORE the role gate.
        if (code !== "FORBIDDEN") leaks.push(`${path} (${code})`);
      }
    }
    expect(leaks).toEqual([]);
  });
});
