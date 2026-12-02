/**
 * player.getUiLayout / setUiLayout (3.0 E7, #513) — the real router over real
 * Postgres. Account-level: works with no season joined. Each test uses a
 * unique uid, so the suite is re-runnable without teardown.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { createDb, users, type Db } from "@bbs/db";
import { createCallerFactory, panelsForTab, type RequestContext } from "@bbs/contracts";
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

function uniqueUid() {
  return `test-uid-${randomUUID().slice(0, 18)}`;
}

const EMPTY = { v: 1, tabs: {} };

beforeAll(() => {
  db = createDb(DATABASE_URL);
});

describe("player.getUiLayout / setUiLayout", () => {
  it("bootstrap carries the (default) layout; get reads the empty record before any write", async () => {
    const caller = callerFor(uniqueUid());
    const boot = await caller.player.bootstrap({ displayName: "Layout Pilot" });
    expect(boot.uiLayout).toEqual(EMPTY);
    expect(await caller.player.getUiLayout()).toEqual(EMPTY);
  });

  it("an account that never bootstrapped reads defaults and cannot write", async () => {
    const caller = callerFor(uniqueUid());
    expect(await caller.player.getUiLayout()).toEqual(EMPTY);
    await expect(caller.player.setUiLayout({ v: 1, tabs: { nav: { hidden: ["nav.beacons"] } } })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });

  it("set is a normalized full replace; get and bootstrap echo what was stored", async () => {
    const uid = uniqueUid();
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Layout Pilot" });

    const stored = await caller.player.setUiLayout({
      v: 1,
      tabs: {
        // pinned nav.sector can't hide; unknown key dropped; order completed.
        nav: { hidden: ["nav.sector", "nav.beacons", "not.a.panel"], order: ["nav.captainsLog"] },
        // nothing survives → tab dropped
        ship: { hidden: ["ship.ship"], collapsed: ["ship.log"] },
      },
    });
    expect(stored.tabs.nav?.hidden).toEqual(["nav.beacons"]);
    // Given keys first, the rest in default order; only nav.sector is pinned (slot 3).
    // (nav.starnav is LOCKED at default slot 5 — reorderable, so it flows.)
    const pinnedNav = panelsForTab("nav").filter((p) => p.pinned).map((p) => p.key);
    expect(pinnedNav).toEqual(["nav.sector"]);
    expect(stored.tabs.nav?.order).toEqual([
      "nav.captainsLog",
      "nav.whatNow",
      "nav.firstTrade",
      "nav.sector",
      "nav.onboarding",
      "nav.contacts",
      "nav.starnav",
      "nav.move",
      "nav.warp",
      "nav.wormholes",
      "nav.beacons",
    ]);
    expect(stored.tabs.ship).toBeUndefined();

    expect(await caller.player.getUiLayout()).toEqual(stored);
    const [row] = await db.select({ uiLayout: users.uiLayout }).from(users).where(eq(users.id, uid));
    expect(row?.uiLayout).toEqual(stored);
    // The startup call carries the same record (no extra round trip).
    const boot = await caller.player.bootstrap({ displayName: "ignored on repeat" });
    expect(boot.uiLayout).toEqual(stored);

    // Full replace: the next write does not merge.
    const next = await caller.player.setUiLayout({ v: 1, tabs: { captain: { hidden: ["captain.stats"] } } });
    expect(next).toEqual({ v: 1, tabs: { captain: { hidden: ["captain.stats"] } } });
    expect(await caller.player.getUiLayout()).toEqual(next);
  });

  it("reset tab = write without the key; reset all = the empty record", async () => {
    const caller = callerFor(uniqueUid());
    await caller.player.bootstrap({ displayName: "Layout Pilot" });
    await caller.player.setUiLayout({ v: 1, tabs: { nav: { hidden: ["nav.beacons"] }, bridge: { hidden: ["bridge.cloak"] } } });
    const tabReset = await caller.player.setUiLayout({ v: 1, tabs: { bridge: { hidden: ["bridge.cloak"] } } });
    expect(tabReset).toEqual({ v: 1, tabs: { bridge: { hidden: ["bridge.cloak"] } } });
    const allReset = await caller.player.setUiLayout({ v: 1, tabs: {} });
    expect(allReset).toEqual(EMPTY);
    expect(await caller.player.getUiLayout()).toEqual(EMPTY);
  });

  it("a malformed input is rejected at the schema (BAD_REQUEST), never stored", async () => {
    const caller = callerFor(uniqueUid());
    await caller.player.bootstrap({ displayName: "Layout Pilot" });
    await expect(caller.player.setUiLayout({ v: 2, tabs: {} } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.player.setUiLayout({ v: 1, tabs: { nav: { hidden: [1] } } } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await caller.player.getUiLayout()).toEqual(EMPTY);
  });

  it("a row that fails validation reads as the defaults (never a 500)", async () => {
    const uid = uniqueUid();
    const caller = callerFor(uid);
    await caller.player.bootstrap({ displayName: "Layout Pilot" });
    // Bypass the router: a future-version record, and a stale one with keys the registry no longer knows.
    await db.update(users).set({ uiLayout: { v: 99, tabs: { nav: { hidden: ["nav.beacons"] } } } }).where(eq(users.id, uid));
    expect(await caller.player.getUiLayout()).toEqual(EMPTY);
    await db.update(users).set({ uiLayout: { v: 1, tabs: { nav: { hidden: ["retired.panel"], order: ["also.gone"] } } } }).where(eq(users.id, uid));
    expect(await caller.player.getUiLayout()).toEqual(EMPTY);
    expect((await caller.player.bootstrap({ displayName: "Layout Pilot" })).uiLayout).toEqual(EMPTY);
  });

  it("the DB refuses a non-object layout (CHECK users_ui_layout_object)", async () => {
    const uid = uniqueUid();
    await callerFor(uid).player.bootstrap({ displayName: "Layout Pilot" });
    // Drizzle wraps the postgres error; the constraint name rides on the cause.
    const violates = { cause: { constraint_name: "users_ui_layout_object" } };
    await expect(db.execute(sql`update users set ui_layout = '[]'::jsonb where id = ${uid}`)).rejects.toMatchObject(violates);
    await expect(db.execute(sql`update users set ui_layout = '"nope"'::jsonb where id = ${uid}`)).rejects.toMatchObject(violates);
  });

  it("works without an enrollment and with no season at all (account-level)", async () => {
    const caller = callerFor(uniqueUid());
    await caller.player.bootstrap({ displayName: "Layout Pilot" });
    const me = await caller.player.me();
    expect(me.enrollment).toBeNull();
    const out = await caller.player.setUiLayout({ v: 1, tabs: { settings: { hidden: ["settings.help", "settings.account"] } } });
    expect(out).toEqual({ v: 1, tabs: { settings: { hidden: ["settings.help"] } } }); // account is pinned
  });
});
