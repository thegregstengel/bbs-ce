/**
 * The last console admin cannot delete their account.
 *
 * Deleting an account removes its `admin_users` row. If that row was the only
 * one, the roster is empty — and an empty roster is an open door: on the
 * hosted game the first signed-in account to call
 * `admin.admins.bootstrapSelf` becomes owner; a self-hosted server falls back
 * to unclaimed. `admins.revoke` already refuses to remove the last admin;
 * `purgeAccount` now refuses for the same reason.
 *
 * Needs a roster nobody else is writing to, so it runs in a database of its
 * own (support/scratch-db.ts) rather than the shared one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { adminUsers, auditLog, createDb, users, type Db } from "@bbs/db";
import { AccountPurgeError, purgeAccount } from "../repos/account.js";
import { createScratchDatabase, type ScratchDatabase } from "./support/scratch-db.js";

let scratch: ScratchDatabase;
let db: Db;

beforeAll(async () => {
  scratch = await createScratchDatabase("lastadmin");
  db = createDb(scratch.url);
}, 120_000);

afterAll(async () => {
  await scratch?.drop();
});

async function account(uid: string): Promise<void> {
  await db.insert(users).values({ id: uid, displayName: `Captain ${uid}`, email: `${uid}@example.com` });
}

// The sign-in side of a deletion is not what is under test: a stub that succeeds.
const authAdmin = { deleteUser: async () => {} };
const purge = (uid: string) => purgeAccount(db, { uid, actorUserId: uid, action: "account.delete", authAdmin });

describe("deleting the last console admin", () => {
  it("is refused, and nothing is touched", async () => {
    await account("only-admin");
    await db.insert(adminUsers).values({ userId: "only-admin", role: "owner", createdBy: "test" });

    await expect(purge("only-admin")).rejects.toMatchObject({ code: "LAST_ADMIN" });
    await expect(purge("only-admin")).rejects.toBeInstanceOf(AccountPurgeError);

    expect(await db.select().from(adminUsers)).toHaveLength(1);
    const [row] = await db.select().from(users).where(eq(users.id, "only-admin"));
    expect(row?.email).toBe("only-admin@example.com"); // not scrubbed
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "account.delete"))).toEqual([]);
  });

  it("does not stop anyone else deleting their account while one admin remains", async () => {
    await account("a-player");
    await expect(purge("a-player")).resolves.toMatchObject({ scrubbed: true });
    expect(await db.select().from(adminUsers)).toHaveLength(1);
  });

  it("is allowed once another admin exists — and the one left is then the last", async () => {
    await account("second-admin");
    await db.insert(adminUsers).values({ userId: "second-admin", role: "admin", createdBy: "test" });

    await expect(purge("only-admin")).resolves.toMatchObject({ scrubbed: true });
    expect((await db.select().from(adminUsers)).map((r) => r.userId)).toEqual(["second-admin"]);

    await expect(purge("second-admin")).rejects.toMatchObject({ code: "LAST_ADMIN" });
  });
});
