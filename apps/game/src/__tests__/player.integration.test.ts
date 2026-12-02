/**
 * Player module integration tests — the real router over real Postgres
 * (local compose / CI service container). Each test builds its own fixtures
 * with unique ids, so the suite is re-runnable without teardown.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDb, gameConfig, galaxies, seasons, players, bans, users, type Db } from "@bbs/db";
import { DEFAULT_SIGNUP_CONFIG } from "@bbs/domain";
import { clearConfigCache, setGameConfig } from "@bbs/jobs";
import { createCallerFactory, type RequestContext } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string, overrides: Partial<RequestContext["auth"]> = {}) {
  return createCaller({
    db,
    auth: {
      uid,
      appCheckVerified: true,
      emailVerified: true,
      signInProvider: "google.com",
      email: `${uid}@test.local`,
      ...overrides,
    },
  });
}

/** A joinable galaxy+season pair; returns the season id. */
async function createSeason(opts: { status?: "creating" | "active"; maxPlayers?: number } = {}) {
  const id = `test-season-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 100, seed: "s" });
  await db.insert(seasons).values({
    id,
    galaxyId: id,
    name: id,
    status: opts.status ?? "active",
    maxPlayers: opts.maxPlayers ?? 100,
    createdBy: "test",
  });
  return id;
}

function uniqueUid() {
  return `test-uid-${randomUUID().slice(0, 18)}`;
}

beforeAll(() => {
  db = createDb(DATABASE_URL);
});

describe("player.bootstrap", () => {
  it("creates the account profile once, then is idempotent (v1 parity)", async () => {
    const uid = uniqueUid();
    const caller = callerFor(uid);

    const first = await caller.player.bootstrap({ displayName: "  Test   Pilot " });
    expect(first.created).toBe(true);
    expect(first.user.displayName).toBe("Test Pilot"); // canonicalized
    expect(first.warnings).toEqual([]);

    const again = await caller.player.bootstrap({ displayName: "Different Name" });
    expect(again.created).toBe(false);
    expect(again.user.displayName).toBe("Test Pilot"); // repeat does NOT rename
    expect(again.warnings).toEqual(["Player profile already existed"]);
  });

  it("rejects invalid display names at the contract boundary", async () => {
    const caller = callerFor(uniqueUid());
    await expect(caller.player.bootstrap({ displayName: "ab" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.player.bootstrap({ displayName: "bad!name" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("gates unverified password-provider accounts (v1 email-verification gate)", async () => {
    const caller = callerFor(uniqueUid(), { signInProvider: "password", emailVerified: false });
    await expect(caller.player.bootstrap({ displayName: "Legit Name" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects unauthenticated calls", async () => {
    const caller = callerFor(uniqueUid(), { uid: null } as never);
    await expect(caller.player.me()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  /**
   * Disposable-email screening — v1 ran it in a `beforeUserCreated` blocking
   * trigger; that project was deleted 2026-08-02, so bootstrap is the gate.
   */
  describe("disposable-email screening", () => {
    it("turns a throwaway address away before any row is written", async () => {
      const uid = uniqueUid();
      const caller = callerFor(uid, { email: "captain@mailinator.com" });
      await expect(caller.player.bootstrap({ displayName: "Throwaway Pilot" })).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: expect.stringContaining("permanent email address"),
      });
      const rows = await db.select().from(users).where(eq(users.id, uid));
      expect(rows).toHaveLength(0);
    });

    it("catches provider subdomains and lets real providers through", async () => {
      await expect(
        callerFor(uniqueUid(), { email: "a@inbox.mailinator.com" }).player.bootstrap({ displayName: "Sub Pilot" })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      const ok = await callerFor(uniqueUid(), { email: "a@gmail.com" }).player.bootstrap({ displayName: "Real Pilot A" });
      expect(ok.created).toBe(true);
    });

    it("gates NEW signups only — an existing account on a listed domain still works", async () => {
      const uid = uniqueUid();
      // Signed up before the domain was listed.
      const before = await callerFor(uid, { email: "a@gmail.com" }).player.bootstrap({ displayName: "Grandfathered" });
      expect(before.created).toBe(true);
      // The list grows; the same account re-bootstraps on the now-blocked domain.
      const after = await callerFor(uid, { email: "a@yopmail.com" }).player.bootstrap({ displayName: "Grandfathered" });
      expect(after.created).toBe(false);
    });

    it("takes the season override without a deploy (config-driven both ways)", async () => {
      await setGameConfig(db, {
        scope: "global",
        key: "signup",
        value: { ...DEFAULT_SIGNUP_CONFIG, extraDisposableEmailDomains: ["burner.test"], allowedEmailDomains: ["mailinator.com"] },
        updatedBy: "test",
      });
      clearConfigCache();
      try {
        await expect(
          callerFor(uniqueUid(), { email: "a@burner.test" }).player.bootstrap({ displayName: "Extra Blocked" })
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        // The escape hatch re-opens a default-blocked domain.
        const allowed = await callerFor(uniqueUid(), { email: "a@mailinator.com" }).player.bootstrap({
          displayName: `Unblocked ${randomUUID().slice(0, 4)}`,
        });
        expect(allowed.created).toBe(true);
      } finally {
        await db.delete(gameConfig).where(and(eq(gameConfig.scope, "global"), eq(gameConfig.key, "signup")));
        clearConfigCache();
      }
    });
  });
});

describe("player.joinSeason", () => {
  it("seeds the v1 starting state: 5000 credits, 250 turns, sector 0, starter ship", async () => {
    const uid = uniqueUid();
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Join Tester" });
    const seasonId = await createSeason();

    const { player, ship } = await caller.player.joinSeason({ seasonId });
    expect(player).toMatchObject({
      handle: "Join Tester",
      credits: 5000,
      bankCredits: 0,
      xp: 0,
      level: 1,
      turns: 250,
      maxTurns: 250,
      sectorNumber: 0,
      alignment: 0,
    });
    expect(ship).toMatchObject({
      classKey: "starter_scout",
      holds: 20,
      shields: 15,
      fighters: 0,
      torps: 0,
      hull: 40,
      active: true,
    });

    const me = await caller.player.me();
    expect(me.enrollment?.player.id).toBe(player.id);
    expect(me.enrollment?.ship?.id).toBe(ship.id);
  });

  it("requires bootstrap first", async () => {
    const caller = callerFor(uniqueUid());
    const seasonId = await createSeason();
    await expect(caller.player.joinSeason({ seasonId })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("enforces case-insensitive handle uniqueness within a galaxy", async () => {
    const seasonId = await createSeason();
    const a = callerFor(uniqueUid());
    await a.player.bootstrap({ displayName: "Ace Pilot" });
    await a.player.joinSeason({ seasonId });

    const b = callerFor(uniqueUid());
    await b.player.bootstrap({ displayName: "ACE   pilot" });
    await expect(b.player.joinSeason({ seasonId })).rejects.toMatchObject({ code: "CONFLICT" });
    // …but an explicit different handle works.
    const joined = await b.player.joinSeason({ seasonId, handle: "Second Pilot" });
    expect(joined.player.handle).toBe("Second Pilot");
  });

  it("allows one live enrollment, and never re-joining the same galaxy", async () => {
    const uid = uniqueUid();
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "One Season" });
    const first = await createSeason();
    const second = await createSeason();

    const { player } = await caller.player.joinSeason({ seasonId: first });
    await expect(caller.player.joinSeason({ seasonId: second })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("leave your current season"),
    });

    // Leave (repo for this ports with season lifecycle; flip the row directly).
    await db.update(players).set({ leftAt: new Date() }).where(eq(players.id, player.id));
    await expect(caller.player.joinSeason({ seasonId: first })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("already participated"),
    });
    await expect(caller.player.joinSeason({ seasonId: second })).resolves.toBeTruthy();
  });

  it("rejects full and not-yet-active seasons", async () => {
    const full = await createSeason({ maxPlayers: 1 });
    const a = callerFor(uniqueUid());
    await a.player.bootstrap({ displayName: "First In" });
    await a.player.joinSeason({ seasonId: full });

    const b = callerFor(uniqueUid());
    await b.player.bootstrap({ displayName: "Turned Away" });
    await expect(b.player.joinSeason({ seasonId: full })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Season is full",
    });

    const creating = await createSeason({ status: "creating" });
    await expect(b.player.joinSeason({ seasonId: creating })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(b.player.joinSeason({ seasonId: "no-such-season" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("player.updateProfile", () => {
  /**
   * Gap #35 REVERSED this test's central assertion, deliberately. It used to
   * pin "leaves season handles alone" — which WAS the bug: the visible
   * captain name is `players.handle`, so renaming only `users.display_name`
   * changed nothing a player could see. Guards and knock-on effects are
   * covered in identity-ops.integration.test.ts.
   */
  it("renames the VISIBLE season handle as well as the account, and enforces handle rules", async () => {
    const seasonId = await createSeason();
    const uid = uniqueUid();
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Original Name" });
    await caller.player.joinSeason({ seasonId, handle: "SeasonHandle" });

    const { user, handle } = await caller.player.updateProfile({ displayName: "Renamed Captain" });
    expect(user.displayName).toBe("Renamed Captain");
    expect(handle).toBe("Renamed Captain");
    const me = await caller.player.me();
    expect(me.user?.displayName).toBe("Renamed Captain");
    expect(me.enrollment?.player.handle).toBe("Renamed Captain");

    // Handle rules come from @bbs/domain via the contracts schema (one copy).
    await expect(caller.player.updateProfile({ displayName: "x" })).rejects.toThrow();
  });

  it("requires bootstrap first", async () => {
    await expect(callerFor(uniqueUid()).player.updateProfile({ displayName: "Ghost Account" })).rejects.toThrow(
      /[Bb]ootstrap/
    );
  });
});

describe("bans and turn regeneration", () => {
  it("blocks banned accounts on every player procedure", async () => {
    const uid = uniqueUid();
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Soon Banned" });
    await db.insert(bans).values({ scope: "account", value: uid, reason: "test", createdBy: "test" });

    await expect(caller.player.me()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.player.bootstrap({ displayName: "Soon Banned" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lazily resets turns to max after a cycle boundary (A7: full reset, no carryover)", async () => {
    const uid = uniqueUid();
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Turn Burner" });
    const seasonId = await createSeason();
    const { player } = await caller.player.joinSeason({ seasonId });

    // Burn turns and age the reset stamp past the previous 4h UTC boundary.
    const tenHoursAgo = new Date(Date.now() - 10 * 3600 * 1000);
    await db.update(players).set({ turns: 3, lastTurnReset: tenHoursAgo }).where(eq(players.id, player.id));

    const me = await caller.player.me();
    expect(me.enrollment?.player.turns).toBe(250);

    // And the reset persisted — a second read doesn't re-reset.
    const [row] = await db.select().from(players).where(eq(players.id, player.id));
    expect(row?.turns).toBe(250);
    expect(row?.lastTurnReset.getTime()).toBeGreaterThan(tenHoursAgo.getTime());
  });

  it("records lastSeenAt on bootstrap", async () => {
    const uid = uniqueUid();
    await callerFor(uid).player.bootstrap({ displayName: "Seen Once" });
    const [user] = await db.select().from(users).where(eq(users.id, uid));
    expect(user?.lastSeenAt).toBeInstanceOf(Date);
  });
});
