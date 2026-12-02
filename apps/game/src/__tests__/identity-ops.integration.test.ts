/**
 * Gap #33 (substring captain search, converged onto ONE implementation) and
 * gap #35 (rename renames the VISIBLE handle, behind v1's restored guards).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  galaxies,
  gameConfig,
  outboxEvents,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedShipCatalog,
  users,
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
  const id = `idops-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return id;
}

async function enroll(galaxyId: string, handle: string) {
  const uid = `idops-uid-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Boot ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId, handle });
  return { uid, caller, playerId: player.id };
}

/** Per-galaxy `meta_social` override — the console-paste path. */
async function setMetaSocial(galaxyId: string, value: Record<string, unknown>) {
  await db
    .insert(gameConfig)
    .values({ key: "meta_social", scope: `galaxy:${galaxyId}`, value, active: true, updatedBy: "test" })
    .onConflictDoNothing();
  // Config reads cache for 10s; a per-test galaxy id is never cached before
  // its first read, so the insert above is always the value that lands.
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "idops-tests");
  await seedShipCatalog(db, "idops-tests");
});

describe("captain search is SUBSTRING again (gap #33)", () => {
  it("finds a mid-name fragment — 'smug' resolves 'The Smuggler'", async () => {
    const g = await world();
    const target = await enroll(g, "The Smuggler");
    const seeker = await enroll(g, "Zeta Seeker");

    const hits = await seeker.caller.player.search({ query: "smug" });
    expect(hits.map((h) => h.id)).toContain(target.playerId);
    // Prefix still works — this widens the match, it does not move it.
    expect((await seeker.caller.player.search({ query: "The" })).map((h) => h.id)).toContain(target.playerId);
  });

  it("excludes the caller, scopes to the galaxy, and orders by lower(handle)", async () => {
    const g = await world();
    const other = await world();
    await enroll(other, "Match Alien");
    const a = await enroll(g, "Match Bravo");
    const z = await enroll(g, "match alpha");
    const self = await enroll(g, "Match Self");

    const hits = await self.caller.player.search({ query: "match" });
    const ids = hits.map((h) => h.id);
    expect(ids).not.toContain(self.playerId); // caller excluded (the old player.search did not)
    expect(ids).toEqual([z.playerId, a.playerId]); // "match alpha" < "Match Bravo"
    expect(hits.every((h) => typeof h.level === "number")).toBe(true);
  });

  it("skips departed captains", async () => {
    const g = await world();
    const gone = await enroll(g, "Ghost Runner");
    const seeker = await enroll(g, "Live Runner");
    await db.update(players).set({ leftAt: new Date() }).where(eq(players.id, gone.playerId));
    expect((await seeker.caller.player.search({ query: "ghost" })).map((h) => h.id)).not.toContain(gone.playerId);
  });

  it("treats LIKE metacharacters as literals — `_` is not a wildcard", async () => {
    const g = await world();
    await enroll(g, "abc Wildcard");
    const seeker = await enroll(g, "Seeker Two");
    // The shipped code stripped `%` but left `_`, so this matched "abc".
    expect(await seeker.caller.player.search({ query: "a_c" })).toEqual([]);
    expect(await seeker.caller.player.search({ query: "abc" })).toHaveLength(1);
  });

  it("floors the query at 2 chars rather than returning the roster", async () => {
    const g = await world();
    await enroll(g, "Anyone Here");
    const seeker = await enroll(g, "Seeker Three");
    await expect(seeker.caller.player.search({ query: "a" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("utilities.search is now the SAME implementation, not a second one", async () => {
    const g = await world();
    const target = await enroll(g, "The Smuggler");
    const seeker = await enroll(g, "Seeker Four");
    // Before: utilities.search was an independent prefix ilike that disagreed
    // with player.search on min length, self-exclusion, ordering and limit.
    const viaPlayer = await seeker.caller.player.search({ query: "smug" });
    const viaUtilities = await seeker.caller.utilities.search({ query: "smug" });
    expect(viaUtilities.players).toEqual(viaPlayer);
    expect(viaUtilities.players.map((p) => p.id)).toContain(target.playerId);
  });

  it("admin.players.find shares the matching rule and stays cross-galaxy", async () => {
    const g = await world();
    const fragment = randomUUID().replace(/-/g, "").slice(0, 6);
    const target = await enroll(g, `Ops ${fragment} X`);
    const adminUid = `idops-admin-${randomUUID().slice(0, 8)}`;
    await db.insert(users).values({ id: adminUid, email: `${adminUid}@test.local`, displayName: "Ops Admin" });
    await db.insert(adminUsers).values({ userId: adminUid, role: "owner" });

    const rows = await callerFor(adminUid).admin.players.find({ query: fragment });
    expect(rows.map((r: { id: string }) => r.id)).toContain(target.playerId);
    expect(rows.find((r: { id: string }) => r.id === target.playerId)).toMatchObject({ active: true, galaxyId: g });
  });
});

describe("rename renames the VISIBLE captain (gap #35)", () => {
  it("moves players.handle AND users.display_name, and posts a public story", async () => {
    const g = await world();
    const me = await enroll(g, "Old Name");

    const result = await me.caller.player.updateProfile({ displayName: "New Name" });
    expect(result.handle).toBe("New Name");
    expect(result.user.displayName).toBe("New Name");

    // The bug: the old procedure wrote users.display_name ONLY, and no game
    // screen reads it — so a rename visibly did nothing.
    const [row] = await db.select().from(players).where(eq(players.id, me.playerId));
    expect(row!.handle).toBe("New Name");
    const [account] = await db.select().from(users).where(eq(users.id, me.uid));
    expect(account!.displayName).toBe("New Name");
    expect(account!.displayNameChangedAt).toBeInstanceOf(Date);

    // Public lane (playerId null) so the galaxy can connect the two names.
    const stories = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "CaptainRenamed")));
    expect(stories).toHaveLength(1);
    expect(stories[0]!.playerId).toBeNull();
    expect(stories[0]!.payload).toMatchObject({ from: "Old Name", to: "New Name", playerId: me.playerId });
  });

  it("live-joined surfaces follow the rename with no backfill", async () => {
    const g = await world();
    const me = await enroll(g, "Before Rename");
    await me.caller.player.updateProfile({ displayName: "After Rename" });
    const seeker = await enroll(g, "Watcher One");
    // Search reads players.handle live — so does the leaderboard, corp
    // roster, bounty board and public profile.
    const hits = await seeker.caller.player.search({ query: "After" });
    expect(hits.map((h) => h.handle)).toContain("After Rename");
    expect(await seeker.caller.player.search({ query: "Before Ren" })).toEqual([]);
  });

  it("screens profanity off the ONE meta_social denylist (restored v1 guard)", async () => {
    const g = await world();
    const me = await enroll(g, "Clean Name");
    await expect(me.caller.player.updateProfile({ displayName: "Big Bastard" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    // Untouched — a rejected rename must not consume the cooldown either.
    const [row] = await db.select().from(players).where(eq(players.id, me.playerId));
    expect(row!.handle).toBe("Clean Name");
    const [account] = await db.select().from(users).where(eq(users.id, me.uid));
    expect(account!.displayNameChangedAt).toBeNull();
  });

  it("enforces the cooldown and surfaces when it lifts (restored v1 guard)", async () => {
    const g = await world();
    const me = await enroll(g, "First Name");

    await me.caller.player.updateProfile({ displayName: "Second Name" });
    await expect(me.caller.player.updateProfile({ displayName: "Third Name" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("again in"),
    });

    // The client renders the disabled state off the server's clock.
    const me1 = await me.caller.player.me();
    expect(me1.user!.renameAvailableAt).not.toBeNull();
    expect(new Date(me1.user!.renameAvailableAt!).getTime()).toBeGreaterThan(Date.now());

    // Cooldown expired → allowed again.
    await db
      .update(users)
      .set({ displayNameChangedAt: new Date(Date.now() - 48 * 3_600_000) })
      .where(eq(users.id, me.uid));
    expect((await me.caller.player.updateProfile({ displayName: "Third Name" })).handle).toBe("Third Name");
  });

  it("a no-op rename never burns the cooldown", async () => {
    const g = await world();
    const me = await enroll(g, "Same Name");
    await expect(me.caller.player.updateProfile({ displayName: "same  name" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    const [account] = await db.select().from(users).where(eq(users.id, me.uid));
    expect(account!.displayNameChangedAt).toBeNull();
  });

  it("refuses a handle already live in the galaxy", async () => {
    const g = await world();
    await enroll(g, "Taken Handle");
    const me = await enroll(g, "Free Handle");
    await expect(me.caller.player.updateProfile({ displayName: "taken handle" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("honours a season that freezes names, and a season that shortens the cooldown", async () => {
    const frozen = await world();
    await setMetaSocial(frozen, { profanityDenylist: [], rename: { enabled: false } });
    const a = await enroll(frozen, "Frozen One");
    await expect(a.caller.player.updateProfile({ displayName: "Thawed One" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("frozen"),
    });

    const quiet = await world();
    await setMetaSocial(quiet, { profanityDenylist: [], rename: { cooldownHours: 0, announce: false } });
    const b = await enroll(quiet, "Quiet One");
    await b.caller.player.updateProfile({ displayName: "Quiet Two" });
    // cooldownHours 0 → no lock at all.
    expect((await b.caller.player.updateProfile({ displayName: "Quiet Three" })).handle).toBe("Quiet Three");
    const stories = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, quiet), eq(outboxEvents.eventType, "CaptainRenamed")));
    expect(stories).toHaveLength(0); // announce: false
  });

  it("an un-enrolled account renames the label only, and the next join inherits it", async () => {
    const uid = `idops-solo-${randomUUID().slice(0, 12)}`;
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Drifting Alone" });
    const res = await caller.player.updateProfile({ displayName: "Settled Alone" });
    expect(res.handle).toBeNull();
    expect(res.user.displayName).toBe("Settled Alone");

    const g = await world();
    const { player } = await caller.player.joinSeason({ seasonId: g });
    expect(player.handle).toBe("Settled Alone");
  });
});
