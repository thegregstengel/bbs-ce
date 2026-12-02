/**
 * Season ops — planned duration + worker auto-end, stuck-generation resume,
 * and the NUKE (total removal, not archive).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  adminUsers,
  createDb,
  galaxies,
  gameConfig,
  players,
  seasons,
  seasonSummaries,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import { endDueSeasons, getProgressionConfig, getShipCatalog, setGameConfig } from "@bbs/jobs";
import { DEFAULT_PROGRESSION_CONFIG, DEFAULT_SHIP_CATALOG, nextSeasonGates, xpForLevel, type ProgressionConfig } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { getMarketCatalog } from "../repos/config.js";
import { applyPass, resumeGeneration, STANDARD_PASS_SEQUENCE } from "../repos/generation.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function adminCaller() {
  const uid = `sops-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Sops ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
  await db.insert(adminUsers).values({ userId: uid, role: "owner" }); // harness: admin bootstrap
  return caller;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "sops-tests");
  await seedShipCatalog(db, "sops-tests");
  await seedProgressionConfig(db, "sops-tests");
});

describe("season.list discovery", () => {
  it("orders deterministically — newest createdAt first — and surfaces endAt", async () => {
    const caller = callerFor(`sops-list-${randomUUID().slice(0, 12)}`);
    const stamp = randomUUID().slice(0, 8);
    const endAt = new Date(Date.now() + 30 * 86_400_000);
    // Future createdAt pins both above every other active season in the
    // shared test DB, so the pair lands inside the LIMIT window in order.
    const older = `sops-list-a-${stamp}`;
    const newer = `sops-list-b-${stamp}`;
    for (const [id, createdAt, end] of [
      [older, new Date(Date.now() + 3_600_000), null],
      [newer, new Date(Date.now() + 7_200_000), endAt],
    ] as const) {
      await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 50, seed: "s" });
      await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test", createdAt, endAt: end });
    }
    const rows = await caller.season.list();
    const iNewer = rows.findIndex((r) => r.id === newer);
    const iOlder = rows.findIndex((r) => r.id === older);
    expect(iNewer).toBeGreaterThanOrEqual(0); // a joinable season can't drop out of discovery
    expect(iOlder).toBeGreaterThanOrEqual(0);
    expect(iNewer).toBeLessThan(iOlder); // newest first
    expect(rows[iNewer]!.endAt).toBe(endAt.toISOString()); // countdown data crosses the wire
    expect(rows[iOlder]!.endAt).toBeNull();
  });
});

describe("planned duration + auto-end", () => {
  it("create stamps endAt from durationDays; endDueSeasons runs the FULL end when it passes", async () => {
    const admin = await adminCaller();
    const seasonId = `sops-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id: seasonId, name: "Timed Season", seed: "s", sectorCount: 60, maxPlayers: 5, durationDays: 7 });
    const [row] = await db.select().from(seasons).where(eq(seasons.id, seasonId));
    expect(row!.endAt).toBeInstanceOf(Date);
    const plannedDays = (row!.endAt!.getTime() - row!.startAt!.getTime()) / 86_400_000;
    expect(Math.round(plannedDays)).toBe(7);

    // Not due yet → sweep leaves it alone.
    expect((await endDueSeasons(db, new Date())).ended).not.toContain(seasonId);

    // Time passes (harness: pull endAt into the past) → the sweep ends it
    // with the full ceremony: summary row, archived galaxy, ended season.
    await db.update(seasons).set({ endAt: new Date(Date.now() - 60_000) }).where(eq(seasons.id, seasonId));
    const swept = await endDueSeasons(db, new Date());
    expect(swept.ended).toContain(seasonId);
    const [after] = await db.select().from(seasons).where(eq(seasons.id, seasonId));
    expect(after!.status).toBe("ended");
    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, seasonId));
    expect(galaxy!.status).toBe("archived");
    const [summary] = await db.select().from(seasonSummaries).where(eq(seasonSummaries.seasonId, seasonId));
    expect(summary).toBeTruthy();
    // Sweep is idempotent — nothing left due.
    expect((await endDueSeasons(db, new Date())).ended).not.toContain(seasonId);
  });
});

describe("per-season progression pinning (100-ladder)", () => {
  it("create pins a galaxy-scoped curve tuned to THAT season's length", async () => {
    const admin = await adminCaller();
    const shortId = `sops-${randomUUID().slice(0, 8)}`;
    const longId = `sops-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id: shortId, name: "Sprint", seed: "s", sectorCount: 60, maxPlayers: 5, durationDays: 30 });
    await admin.season.create({ id: longId, name: "Grind", seed: "s", sectorCount: 60, maxPlayers: 5, durationDays: 365 });

    const curveFor = async (galaxyId: string) => {
      const [row] = await db
        .select()
        .from(gameConfig)
        .where(and(eq(gameConfig.scope, `galaxy:${galaxyId}`), eq(gameConfig.key, "progression"), eq(gameConfig.active, true)));
      return row!.value as ProgressionConfig;
    };

    const sprint = await curveFor(shortId);
    const grind = await curveFor(longId);

    // Each season owns a row — without this, both would read `global` and a
    // 30-day and a 365-day season would be paced identically.
    expect(sprint.targetCompletionWeeks).toBeCloseTo(30 / 7, 3);
    expect(grind.targetCompletionWeeks).toBeCloseTo(365 / 7, 3);
    // The longer season needs a bigger divisor to stretch the same ladder.
    expect(grind.curve.divisor).toBeGreaterThan(sprint.curve.divisor);
    // …but the CONTENT SPINE is identical: same gates, same levels.
    expect(grind.gates).toEqual(sprint.gates);
    expect(grind.curve.maxLevel).toBe(sprint.curve.maxLevel);

    // And the running game resolves the galaxy row, not the global one.
    const resolved = await getProgressionConfig(db, longId);
    expect(resolved.curve.divisor).toBe(grind.curve.divisor);
  });

  it("a stale pre-100-ladder base CANNOT leak into a new season's pin — the spine comes from code", async () => {
    // 2026-08-16 review, finding 1: the pinner used to inherit gates+cap from
    // the resolved config. On a live environment that is the ORIGINAL seed
    // (onConflictDoNothing never evolves it), so every future season would
    // have pinned a re-tuned copy of the OLD 50-cap ladder — the Tesseract
    // (catalog L80) unreachable in every season, forever, and "the next
    // season is the migration" a lie. Simulate the stale inheritance with a
    // galaxy-scoped stale row (NOT by mutating the global row, which other
    // test files share).
    const admin = await adminCaller();
    const id = `sops-${randomUUID().slice(0, 8)}`;
    const staleLadder = {
      curve: { divisor: 100, maxLevel: 50 },
      referenceXpPerDay: 4_500,
      targetCompletionWeeks: 12,
      // A distinctive operator dial, to prove the dials DO carry forward.
      weights: { exploration: 1, trade: 2, combat: 1, missions: 1, landmarks: 1, goals: 1 },
      gates: [
        { contentKind: "ship_tier", contentKey: "5", minLevel: 35 },
        { contentKind: "upgrade", contentKey: "tesseract", minLevel: 40 },
      ],
      lossXpMultiplier: 0,
    };
    await setGameConfig(db, { scope: `galaxy:${id}`, key: "progression", value: staleLadder, updatedBy: "stale-seed" });

    await admin.season.create({ id, name: "Migrated", seed: "s", sectorCount: 60, maxPlayers: 5, durationDays: 84 });
    const pinned = await getProgressionConfig(db, id);

    // The SPINE is code's, not the stale row's:
    expect(pinned.curve.maxLevel).toBe(DEFAULT_PROGRESSION_CONFIG.curve.maxLevel);
    // (W4 #385: the shipped spine + the next-season straggler gates.)
    expect(pinned.gates).toEqual(nextSeasonGates());
    expect(pinned.seasonPinned).toBe(true);
    // The operator dials carried:
    expect(pinned.weights.trade).toBe(2);

    // And the ship catalog agrees with the PINNED curve — the review's other
    // confirmed bug (finding 2): absolute catalog gates baked for the default
    // divisor would exceed a differently-paced season's reachable XP.
    const catalog = await getShipCatalog(db, id);
    const t5 = catalog.classes.find((c) => c.tier === 5 && c.cost > 0 && !c.epic)!;
    const t5Gate = pinned.gates.find((g) => g.contentKind === "ship_tier" && g.contentKey === "5")!.minLevel;
    expect(t5.xpRequired).toBe(Math.ceil(xpForLevel(t5Gate, pinned.curve)));
    expect(catalog.drives.starnav.xpGates).toEqual(
      DEFAULT_SHIP_CATALOG.drives.starnav.ladderLevelGates!.map((level) => Math.ceil(xpForLevel(level, pinned.curve)))
    );
  });

  it("an UNPINNED galaxy's catalog is served verbatim — legacy live seasons never move", async () => {
    // The inverse guard: a galaxy with no pinned row (both live seasons, until
    // they end) must get the stored catalog untouched, whatever the defaults
    // now derive to.
    const id = `sops-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
    const catalog = await getShipCatalog(db, id);
    const t5 = catalog.classes.find((c) => c.tier === 5 && c.cost > 0 && !c.epic)!;
    // The global seeded row's baked defaults, byte-for-byte.
    expect(t5.xpRequired).toBe(DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === t5.key)!.xpRequired);
    expect(catalog.drives.starnav.xpGates).toEqual(DEFAULT_SHIP_CATALOG.drives.starnav.xpGates);
  });

  it("an open-ended season keeps the inherited window rather than inventing one", async () => {
    const admin = await adminCaller();
    const id = `sops-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id, name: "Open", seed: "s", sectorCount: 60, maxPlayers: 5 });
    const resolved = await getProgressionConfig(db, id);
    expect(resolved.targetCompletionWeeks).toBe(DEFAULT_PROGRESSION_CONFIG.targetCompletionWeeks);
  });
});

describe("generation progress + resume", () => {
  it("a died create leaves a clean pass prefix; resume runs the rest and activates", async () => {
    const id = `sops-stuck-${randomUUID().slice(0, 8)}`;
    const market = await getMarketCatalog(db, id);
    // Simulate a create that died after the first two passes.
    await db.insert(galaxies).values({ id, name: "Stuck Galaxy", seed: "s", sectorCount: 60, status: "generating" });
    for (const step of STANDARD_PASS_SEQUENCE.slice(0, 2)) {
      await applyPass(db, id, step.pass, step.version, {}, { market }, "test");
    }

    const admin = await adminCaller();
    const before = await admin.admin.worlds.progress({ galaxyId: id });
    expect(before.status).toBe("generating");
    expect(before.passes.filter((p) => p.done).length).toBe(2);

    const resumed = await admin.admin.worlds.resume({ galaxyId: id });
    expect(resumed.status).toBe("active");
    expect(resumed.ran.length).toBe(STANDARD_PASS_SEQUENCE.length - 2);

    const after = await admin.admin.worlds.progress({ galaxyId: id });
    expect(after.status).toBe("active");
    expect(after.passes.every((p) => p.done)).toBe(true);
    // Resuming a finished galaxy is a no-op.
    expect((await resumeGeneration(db, { galaxyId: id, market })).ran).toEqual([]);
  });
});

describe("the nuke", () => {
  it("wrong name refuses; right name removes EVERYTHING galaxy-scoped", async () => {
    const admin = await adminCaller();
    const seasonId = `sops-nuke-${randomUUID().slice(0, 8)}`;
    await admin.season.create({ id: seasonId, name: "Doomed World", seed: "s", sectorCount: 60, maxPlayers: 5 });
    const playerUid = `sops-p-${randomUUID().slice(0, 10)}`;
    const player = callerFor(playerUid);
    await player.player.bootstrap({ displayName: "Doomed Pilot" });
    await player.player.joinSeason({ seasonId });

    await expect(admin.admin.worlds.nuke({ galaxyId: seasonId, confirmName: "wrong name" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    await admin.admin.worlds.nuke({ galaxyId: seasonId, confirmName: "Doomed World" });
    expect((await db.select().from(galaxies).where(eq(galaxies.id, seasonId))).length).toBe(0);
    expect((await db.select().from(seasons).where(eq(seasons.id, seasonId))).length).toBe(0);
    expect((await db.select().from(sectors).where(eq(sectors.galaxyId, seasonId))).length).toBe(0);
    expect((await db.select().from(players).where(eq(players.galaxyId, seasonId))).length).toBe(0);
  });
});

describe("worker generation (deferred big builds)", () => {
  it("big create defers: shell + unjoinable season; the sweep claims, builds, and opens it", async () => {
    const admin = await adminCaller();
    const seasonId = `sops-big-${randomUUID().slice(0, 8)}`;
    // 5001 sectors crosses INLINE_GENERATION_MAX_SECTORS → deferred.
    const created = await admin.season.create({ id: seasonId, name: "Big World", seed: "s", sectorCount: 5_001, maxPlayers: 5 });
    expect(created.deferred).toBe(true);

    // Shell state: galaxy generating, season creating, join refused, unlisted.
    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, seasonId));
    expect(galaxy!.status).toBe("generating");
    const [season] = await db.select().from(seasons).where(eq(seasons.id, seasonId));
    expect(season!.status).toBe("creating");
    const playerUid = `sops-w-${randomUUID().slice(0, 10)}`;
    const player = callerFor(playerUid);
    await player.player.bootstrap({ displayName: "Eager Pilot" });
    await expect(player.player.joinSeason({ seasonId })).rejects.toThrow();
    expect((await player.season.list()).some((s) => s.id === seasonId)).toBe(false);

    // The sweep respects minAge (a live create might still be running)…
    const { resumeStuckGenerations } = await import("@bbs/jobs");
    const { getMarketCatalog } = await import("../repos/config.js");
    const early = await resumeStuckGenerations(db, { marketFor: (g) => getMarketCatalog(db, g), galaxyIds: [seasonId] });
    expect(early.resumed).not.toContain(seasonId);

    // …then claims and builds it (minAgeMs 0 = harness time travel).
    const swept = await resumeStuckGenerations(db, { marketFor: (g) => getMarketCatalog(db, g), minAgeMs: 0, galaxyIds: [seasonId] });
    expect(swept.resumed).toContain(seasonId);
    const [after] = await db.select().from(galaxies).where(eq(galaxies.id, seasonId));
    expect(after!.status).toBe("active");
    expect(after!.generationClaimedAt).toBeNull();
    const [openSeason] = await db.select().from(seasons).where(eq(seasons.id, seasonId));
    expect(openSeason!.status).toBe("active");

    // Now joinable for real.
    const joined = await player.player.joinSeason({ seasonId });
    expect(joined.player.sectorNumber).toBe(0);
  }, 120_000);

  it("admin resume opens the season with the world (the twopoint bug)", async () => {
    const admin = await adminCaller();
    const seasonId = `sops-adm-${randomUUID().slice(0, 8)}`;
    const created = await admin.season.create({ id: seasonId, name: "Admin Resumed", seed: "s", sectorCount: 5_001, maxPlayers: 5 });
    expect(created.deferred).toBe(true);
    // The console button path — previously built the world but stranded the season.
    await admin.admin.worlds.resume({ galaxyId: seasonId });
    const [galaxy] = await db.select().from(galaxies).where(eq(galaxies.id, seasonId));
    expect(galaxy!.status).toBe("active");
    const [season] = await db.select().from(seasons).where(eq(seasons.id, seasonId));
    expect(season!.status).toBe("active");
  }, 120_000);

  it("the sweep self-heals a season stranded 'creating' on an active galaxy", async () => {
    const id = `sops-heal-${randomUUID().slice(0, 8)}`;
    // Simulate the pre-fix damage: world done, season never opened.
    await db.insert(galaxies).values({ id, name: "Stranded World", seed: "s", sectorCount: 60, status: "active" });
    await db.insert(seasons).values({ id, galaxyId: id, name: "Stranded", status: "creating", startAt: new Date(), maxPlayers: 5, createdBy: "test" });
    const { resumeStuckGenerations } = await import("@bbs/jobs");
    const { getMarketCatalog } = await import("../repos/config.js");
    await resumeStuckGenerations(db, { marketFor: (g) => getMarketCatalog(db, g), minAgeMs: 0, galaxyIds: [id] });
    const [season] = await db.select().from(seasons).where(eq(seasons.id, id));
    expect(season!.status).toBe("active");
  }, 120_000);

  it("the claim lease keeps two sweeps off the same galaxy", async () => {
    const id = `sops-race-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id, name: "Race World", seed: "s", sectorCount: 60, status: "generating" });
    const { resumeStuckGenerations } = await import("@bbs/jobs");
    const { getMarketCatalog } = await import("../repos/config.js");
    const marketFor = (g: string) => getMarketCatalog(db, g);
    // Two concurrent sweeps: the claim UPDATE lets exactly one through.
    const [a, b] = await Promise.all([
      resumeStuckGenerations(db, { marketFor, minAgeMs: 0, galaxyIds: [id] }),
      resumeStuckGenerations(db, { marketFor, minAgeMs: 0, galaxyIds: [id] }),
    ]);
    expect([...a.resumed, ...b.resumed].filter((g) => g === id).length).toBe(1);
    // And the world generated exactly once: 60 sectors, not 120.
    const built = await db.select().from(sectors).where(eq(sectors.galaxyId, id));
    expect(built.length).toBe(60);
  }, 120_000);
});
