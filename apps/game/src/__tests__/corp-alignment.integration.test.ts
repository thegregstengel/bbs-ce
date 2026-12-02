/**
 * Corp alignment mechanics over real Postgres — spec v0.1 (APPROVED
 * 2026-08-04). The full-stack half of §11: the membership ceiling at every
 * enforcement point, the flip's fee/cooldown/confirm/hold-conflict, the drift
 * lifecycle through the 4h tick, territory + hold cap at capturePort, the
 * occupation levy inside a real trade tx — and, above all, the kill switch:
 * with `corp_alignment.enabled = false` the game must behave exactly as
 * v2.0.8 did.
 *
 * Config is written per-galaxy (`galaxy:<id>` beats global), so each test
 * owns its own switch state and nothing leaks between them.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  auditLog,
  createDb,
  corpMembers,
  corps,
  galaxies,
  outboxEvents,
  players,
  ports,
  portStock,
  seasons,
  sectors,
  seedCaptureConfig,
  seedMarketConfig,
  seedShipCatalog,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_CORP_ALIGNMENT_CONFIG,
  DEFAULT_MARKET_CATALOG,
  initialPortStock,
  taxRateFor,
  type CorpAlignmentConfig,
} from "@bbs/domain";
import { clearConfigCache, processCorpBannerDrift, setGameConfig } from "@bbs/jobs";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { capturePort } from "../repos/capture.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** Per-galaxy config write — the scope a season override uses in production. */
async function setBannerConfig(galaxyId: string, patch: Partial<CorpAlignmentConfig>): Promise<void> {
  await setGameConfig(db, {
    scope: `galaxy:${galaxyId}`,
    key: "corp_alignment",
    value: { ...DEFAULT_CORP_ALIGNMENT_CONFIG, ...patch },
    updatedBy: "test",
  });
  clearConfigCache();
}

async function bannerWorld(opts: { enabled?: boolean; patch?: Partial<CorpAlignmentConfig> } = {}) {
  const id = `banner-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", maxPlayers: 100, createdBy: "test" });
  await db.insert(sectors).values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const });
  await setBannerConfig(id, { enabled: opts.enabled ?? true, ...(opts.patch ?? {}) });
  return id;
}

async function buildPort(galaxyId: string, archetypeKey: string) {
  const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
  const [port] = await db
    .insert(ports)
    .values({ galaxyId, sectorNumber: 0, name: archetype.name, archetype: archetypeKey })
    .returning();
  await db
    .insert(portStock)
    .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
  return port!;
}

/** A player at the given alignment, funded and levelled past every gate. */
async function enroll(galaxyId: string, alignment = 0, credits = 500_000) {
  const uid = `banner-uid-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ban ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits, alignment }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

const name = () => `Corp ${randomUUID().replace(/-/g, "").slice(0, 10)}`;

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "banner-tests");
  await seedShipCatalog(db, "banner-tests");
  await seedCaptureConfig(db, "banner-tests");
});

// ---------------------------------------------------------------------------
// §11.11 — the kill switch. This block runs FIRST because everything else is
// only safe to ship if this holds.
// ---------------------------------------------------------------------------

describe("§11.11 kill switch — enabled=false leaves every gate inert", () => {
  it("the shipped DEFAULT is off, so an unseeded galaxy changes nothing", async () => {
    expect(DEFAULT_CORP_ALIGNMENT_CONFIG.enabled).toBe(false);
    // A galaxy with NO corp_alignment row at all: the loader falls back to
    // the defaults, so live galaxies need no console paste to stay as-is.
    const id = `banner-unseeded-${randomUUID().slice(0, 8)}`;
    await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
    await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", maxPlayers: 100, createdBy: "test" });
    await db.insert(sectors).values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const });
    clearConfigCache();

    const rules = await (await enroll(id, -900)).caller.corps.bannerRules();
    expect(rules.enabled).toBe(false);
    // Every banner is flyable when the feature is dark.
    expect(rules.allowedBanners).toEqual(["federation", "independent", "pirate"]);
  });

  it("a scourge founds, joins and is invited to a FEDERATION corp without a murmur", async () => {
    const g = await bannerWorld({ enabled: false });
    const villain = await enroll(g, -900);
    const { corp } = await villain.caller.corps.create({ name: name(), alignment: "federation" });
    expect(corp.alignment).toBe("federation");

    const otherLeader = await enroll(g, 900);
    const { corp: fedCorp } = await otherLeader.caller.corps.create({ name: name(), alignment: "federation" });
    const villain2 = await enroll(g, -900);
    const joined = await villain2.caller.corps.join({ corpId: fedCorp.id });
    expect(joined.joined).toBe(true);
  });

  it("no flip is possible and the corp view reports the banner as cosmetic", async () => {
    const g = await bannerWorld({ enabled: false });
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: name() });
    await expect(
      leader.caller.corps.setAlignment({ alignment: "pirate", confirmName: corp.name })
    ).rejects.toMatchObject({ message: expect.stringContaining("cosmetic") });

    const view = await leader.caller.corps.my();
    expect(view!.bannerStatus.enabled).toBe(false);
    expect(view!.bannerStatus.inTolerance).toBe(true);
    expect(view!.bannerStatus.outOfToleranceCount).toBe(0);
  });

  it("the drift tick is a no-op — no stamp, no discharge, no banner change", async () => {
    const g = await bannerWorld({ enabled: false });
    const leader = await enroll(g, 900);
    const { corp } = await leader.caller.corps.create({ name: name(), alignment: "federation" });
    const villain = await enroll(g, -900);
    await villain.caller.corps.join({ corpId: corp.id });

    const result = await processCorpBannerDrift(db, g, { ...DEFAULT_CORP_ALIGNMENT_CONFIG, enabled: false });
    expect(result).toEqual({ stamped: 0, cleared: 0, discharged: 0, bannersFlipped: 0 });
    const [row] = await db.select().from(corpMembers).where(eq(corpMembers.playerId, villain.playerId));
    expect(row?.outOfBannerSince).toBeNull();
  });

  it("territory and the hold cap are exactly v2.0.8's", async () => {
    const g = await bannerWorld({ enabled: false });
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: name(), alignment: "federation" });
    const pirate = await buildPort(g, "pirate");
    await db.update(ports).set({ garrison: 0, capturableUntil: new Date(Date.now() + 3_600_000) }).where(eq(ports.id, pirate.id));

    // A Federation corp holding a PIRATE port: fine while the flag is off.
    await capturePort(db, {
      playerId: leader.playerId,
      portId: pirate.id,
      config: DEFAULT_CAPTURE_CONFIG,
      corpAlignment: { ...DEFAULT_CORP_ALIGNMENT_CONFIG, enabled: false },
    });
    const [held] = await db.select().from(ports).where(eq(ports.id, pirate.id));
    expect(held?.ownerCorpId).toBe(corp.id);

    // …and the cap gains nothing: a 1-member corp still holds exactly 1.
    const second = await buildPort(g, "standard");
    await db.update(ports).set({ garrison: 0, capturableUntil: new Date(Date.now() + 3_600_000) }).where(eq(ports.id, second.id));
    await expect(
      capturePort(db, {
        playerId: leader.playerId,
        portId: second.id,
        config: DEFAULT_CAPTURE_CONFIG,
        corpAlignment: { ...DEFAULT_CORP_ALIGNMENT_CONFIG, enabled: false },
      })
    ).rejects.toMatchObject({ code: "HOLD_CAP" });
  });
});

// ---------------------------------------------------------------------------
// §3 membership
// ---------------------------------------------------------------------------

describe("§3 membership ceiling — both directions, every enforcement point", () => {
  it("a Federation banner refuses a pirate record at create, join, invite and approve", async () => {
    const g = await bannerWorld();
    const villain = await enroll(g, -400);

    // create: the founder must satisfy their own banner.
    await expect(villain.caller.corps.create({ name: name(), alignment: "federation" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("vetting"),
    });

    const leader = await enroll(g, 900);
    const { corp } = await leader.caller.corps.create({ name: name(), alignment: "federation", joinPolicy: "open" });

    // join
    await expect(villain.caller.corps.join({ corpId: corp.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // invite
    await expect(leader.caller.corps.invite({ targetPlayerId: villain.playerId })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // approve: a record that drifts BETWEEN filing and approval is caught
    // at the approval, not waved through on the strength of a stale check.
    await db.update(corps).set({ joinPolicy: "request" }).where(eq(corps.id, corp.id));
    const borderline = await enroll(g, 0);
    const requested = await borderline.caller.corps.join({ corpId: corp.id });
    expect(requested.requested).toBe(true);
    await db.update(players).set({ alignment: -500 }).where(eq(players.id, borderline.playerId));
    await expect(
      leader.caller.corps.handleRequest({ targetPlayerId: borderline.playerId, decision: "approve" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a Pirate banner is the exact mirror, and the ±300 boundary itself passes", async () => {
    const g = await bannerWorld();
    const paragon = await enroll(g, 400);
    await expect(paragon.caller.corps.create({ name: name(), alignment: "pirate" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // Exactly +300 is INSIDE a pirate banner's ceiling (§11.4).
    const boundary = await enroll(g, 300);
    const { corp } = await boundary.caller.corps.create({ name: name(), alignment: "pirate", joinPolicy: "open" });
    expect(corp.alignment).toBe("pirate");
    // And exactly −300 is inside a Federation banner's.
    const fedBoundary = await enroll(g, -300);
    const { corp: fed } = await fedBoundary.caller.corps.create({ name: name(), alignment: "federation" });
    expect(fed.alignment).toBe("federation");
  });

  it("independent takes all comers, at either extreme", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 0);
    const { corp } = await leader.caller.corps.create({ name: name(), joinPolicy: "open" });
    expect(corp.alignment).toBe("independent");
    const scourge = await enroll(g, -1000);
    expect((await scourge.caller.corps.join({ corpId: corp.id })).joined).toBe(true);
    const paragon = await enroll(g, 1000);
    expect((await paragon.caller.corps.join({ corpId: corp.id })).joined).toBe(true);
  });

  it("bannerRules tells the client which banners a record may fly (no client-side ±300)", async () => {
    const g = await bannerWorld();
    const villain = await enroll(g, -900);
    const rules = await villain.caller.corps.bannerRules();
    expect(rules.enabled).toBe(true);
    expect(rules.joinTolerance).toBe(300);
    expect(rules.myAlignment).toBe(-900);
    expect(rules.allowedBanners).toEqual(["independent", "pirate"]);

    const paragon = await enroll(g, 900);
    expect((await paragon.caller.corps.bannerRules()).allowedBanners).toEqual(["federation", "independent"]);
  });
});

// ---------------------------------------------------------------------------
// §4 the flip
// ---------------------------------------------------------------------------

describe("§4 the flip — leader-only, name-typed, fee, cooldown", () => {
  it("§9 grandfather: the first flip of a never-flipped corp is FREE and cooldown-exempt", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: name() });
    // Empty bank on purpose — a free flip must not need one.
    expect(corp.bankCredits).toBe(0);

    const result = await leader.caller.corps.setAlignment({ alignment: "pirate", confirmName: corp.name });
    expect(result.fee).toBe(0);
    expect(result.corp.alignment).toBe("pirate");
    expect(result.corp.alignmentChangedAt).not.toBeNull();
  });

  it("the SECOND flip costs 250k from the BANK and is locked for 7 days", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 0, 1_000_000);
    const { corp } = await leader.caller.corps.create({ name: name() });
    await leader.caller.corps.setAlignment({ alignment: "pirate", confirmName: corp.name }); // free
    await leader.caller.corps.bank({ action: "deposit", amount: 400_000 });

    // Cooldown bites first.
    await expect(leader.caller.corps.setAlignment({ alignment: "federation", confirmName: corp.name })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("too recently"),
    });

    // Rewind the stamp past the 7-day window and it goes through, on the bank.
    await db
      .update(corps)
      .set({ alignmentChangedAt: new Date(Date.now() - 169 * 3_600_000) })
      .where(eq(corps.id, corp.id));
    const before = (await leader.caller.corps.my())!.corp.bankCredits;
    const result = await leader.caller.corps.setAlignment({ alignment: "federation", confirmName: corp.name });
    expect(result.fee).toBe(250_000);
    expect(result.corp.bankCredits).toBe(before - 250_000);
    // The fee NEVER touches a member's wallet (§4.1).
    const [row] = await db.select().from(players).where(eq(players.id, leader.playerId));
    expect(row!.credits).toBe(550_000); // 1M − 50k founding − 400k deposited; the fee never touched it
  });

  it("a short bank blocks the flip and burns nothing", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 0, 1_000_000);
    const { corp } = await leader.caller.corps.create({ name: name() });
    // Consume the free flip, then rewind past the cooldown with a thin bank.
    await leader.caller.corps.setAlignment({ alignment: "pirate", confirmName: corp.name });
    await leader.caller.corps.bank({ action: "deposit", amount: 1_000 });
    await db.update(corps).set({ alignmentChangedAt: new Date(Date.now() - 169 * 3_600_000) }).where(eq(corps.id, corp.id));

    await expect(leader.caller.corps.setAlignment({ alignment: "federation", confirmName: corp.name })).rejects.toMatchObject({
      message: expect.stringContaining("250000"),
    });
    const [after] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(after!.bankCredits).toBe(1_000);
    expect(after!.alignment).toBe("pirate");
  });

  it("requires the corporation's name typed exactly, and refuses officers outright", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: name(), joinPolicy: "open" });

    await expect(leader.caller.corps.setAlignment({ alignment: "pirate", confirmName: "wrong" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("Type the corporation's name"),
    });
    // Case and surrounding whitespace are forgiven; the name is not.
    const ok = await leader.caller.corps.setAlignment({ alignment: "pirate", confirmName: `  ${corp.name.toUpperCase()} ` });
    expect(ok.corp.alignment).toBe("pirate");

    // An OFFICER may not raise a banner — this is the corp's identity.
    const officer = await enroll(g, -100);
    await officer.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "promote" });
    await expect(officer.caller.corps.setAlignment({ alignment: "federation", confirmName: corp.name })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("refuses a flip to the banner already flown", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: name() });
    await expect(leader.caller.corps.setAlignment({ alignment: "independent", confirmName: corp.name })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("a conflicting HOLD blocks the flip — and nothing is auto-released", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: name() });
    const pirate = await buildPort(g, "pirate");
    await db.update(ports).set({ ownerCorpId: corp.id }).where(eq(ports.id, pirate.id));

    await expect(leader.caller.corps.setAlignment({ alignment: "federation", confirmName: corp.name })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("Release your pirate"),
    });
    // The port is untouched: a silent release would hand it to a rival free.
    const [stillHeld] = await db.select().from(ports).where(eq(ports.id, pirate.id));
    expect(stillHeld!.ownerCorpId).toBe(corp.id);
    // The corp view names the same conflict for the client's control.
    const view = await leader.caller.corps.my();
    expect(view!.bannerStatus.flip.conflicts.federation).toEqual(["pirate"]);
    expect(view!.bannerStatus.flip.conflicts.pirate).toEqual([]);
    // …and a flip to PIRATE (which may hold it) is still available.
    const ok = await leader.caller.corps.setAlignment({ alignment: "pirate", confirmName: corp.name });
    expect(ok.corp.alignment).toBe("pirate");
  });

  it("audits the flip and tells the galaxy — publicly, without leaking into the corp lane", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: name() });
    await leader.caller.corps.setAlignment({ alignment: "pirate", confirmName: corp.name });

    const [audit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "corp.setAlignment"), eq(auditLog.targetId, corp.id)));
    expect(audit).toBeDefined();
    expect(audit!.actorUserId).toBe(leader.uid);
    expect(audit!.before).toMatchObject({ alignment: "independent" });
    expect(audit!.after).toMatchObject({ alignment: "pirate", fee: 0, free: true });

    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, g));
    const story = events.find((e) => e.eventType === "CorpBannerChanged")!;
    expect(story.playerId).toBeNull(); // public
    // `corpId` would trip live.ts's corp-lane restriction and hide the story
    // from everyone but the corp — the id rides as bannerCorpId instead.
    expect((story.payload as Record<string, unknown>).corpId).toBeUndefined();
    expect(story.payload).toMatchObject({ bannerCorpId: corp.id, from: "independent", to: "pirate" });
  });

  it("§4.3 starts the grace clock for the crew the new banner no longer covers", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 0);
    const { corp } = await leader.caller.corps.create({ name: name(), joinPolicy: "open" });
    const villain = await enroll(g, -900);
    const paragon = await enroll(g, 900);
    await villain.caller.corps.join({ corpId: corp.id });
    await paragon.caller.corps.join({ corpId: corp.id });

    const result = await leader.caller.corps.setAlignment({ alignment: "federation", confirmName: corp.name });
    // Nobody is discharged AT the flip — the crew gets the full 48h.
    expect(result.outOfTolerance).toBe(1);
    const rows = await db.select().from(corpMembers).where(eq(corpMembers.corpId, corp.id));
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.playerId === villain.playerId)!.outOfBannerSince).not.toBeNull();
    expect(rows.find((r) => r.playerId === paragon.playerId)!.outOfBannerSince).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// §3.3 drift
// ---------------------------------------------------------------------------

describe("§3.3 drift through the 4h tick — grace, then discharge", () => {
  const config = { ...DEFAULT_CORP_ALIGNMENT_CONFIG, enabled: true };

  it("stamps, warns, clears on return, and discharges only at the 48h line", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 900);
    const { corp } = await leader.caller.corps.create({ name: name(), alignment: "federation", joinPolicy: "open" });
    const member = await enroll(g, 0);
    await member.caller.corps.join({ corpId: corp.id });

    // Tick 1: in tolerance, nothing happens.
    expect(await processCorpBannerDrift(db, g, config)).toMatchObject({ stamped: 0, discharged: 0 });

    // The member turns pirate.
    await db.update(players).set({ alignment: -800 }).where(eq(players.id, member.playerId));
    expect(await processCorpBannerDrift(db, g, config)).toMatchObject({ stamped: 1 });
    const stamped = await db
      .select()
      .from(corpMembers)
      .where(and(eq(corpMembers.corpId, corp.id), eq(corpMembers.playerId, member.playerId)));
    expect(stamped[0]!.outOfBannerSince).not.toBeNull();
    const warning = (await db.select().from(outboxEvents).where(eq(outboxEvents.playerId, member.playerId))).find(
      (e) => e.eventType === "CorpBannerDrift"
    );
    expect(warning).toBeDefined();
    expect(warning!.payload).toMatchObject({ banner: "federation", graceTicks: 12 });

    // Still inside the window: no discharge.
    expect(await processCorpBannerDrift(db, g, config)).toMatchObject({ discharged: 0 });

    // Coming back clears the stamp — one bad trade never ejects anyone.
    await db.update(players).set({ alignment: 0 }).where(eq(players.id, member.playerId));
    expect(await processCorpBannerDrift(db, g, config)).toMatchObject({ cleared: 1 });
    const cleared = await db
      .select()
      .from(corpMembers)
      .where(and(eq(corpMembers.corpId, corp.id), eq(corpMembers.playerId, member.playerId)));
    expect(cleared[0]!.outOfBannerSince).toBeNull();

    // Drift again, then age the stamp past 48h: discharged.
    await db.update(players).set({ alignment: -800 }).where(eq(players.id, member.playerId));
    await processCorpBannerDrift(db, g, config);
    await db
      .update(corpMembers)
      .set({ outOfBannerSince: new Date(Date.now() - 49 * 3_600_000) })
      .where(and(eq(corpMembers.corpId, corp.id), eq(corpMembers.playerId, member.playerId)));
    expect(await processCorpBannerDrift(db, g, config)).toMatchObject({ discharged: 1 });

    // §3.4: they lose the crew and NOTHING else.
    const [gone] = await db.select().from(players).where(eq(players.id, member.playerId));
    expect(gone!.corpId).toBeNull();
    expect(gone!.credits).toBe(500_000);
    expect(gone!.alignment).toBe(-800);
    expect(
      await db.select().from(corpMembers).where(and(eq(corpMembers.corpId, corp.id), eq(corpMembers.playerId, member.playerId)))
    ).toHaveLength(0);

    // The corp survives; the discharge is private + corp lane, never public.
    const [survivor] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(survivor).toBeDefined();
    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, g));
    const discharge = events.find((e) => e.eventType === "CorpMemberDischarged")!;
    expect(discharge.playerId).toBe(member.playerId);
    const lane = events.find((e) => e.eventType === "CorpRosterChanged" && (e.payload as any).reason === "discharged")!;
    expect((lane.payload as any).corpId).toBe(corp.id); // corp lane, not the feed
  });

  it("§3.3.4 a drifted LEADER strikes the banner instead of losing the corp", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 900);
    const { corp } = await leader.caller.corps.create({ name: name(), alignment: "federation", joinPolicy: "open" });
    const crew = await enroll(g, 0);
    await crew.caller.corps.join({ corpId: corp.id });

    await db.update(players).set({ alignment: -800 }).where(eq(players.id, leader.playerId));
    await processCorpBannerDrift(db, g, config); // stamp
    await db
      .update(corpMembers)
      .set({ outOfBannerSince: new Date(Date.now() - 49 * 3_600_000) })
      .where(and(eq(corpMembers.corpId, corp.id), eq(corpMembers.playerId, leader.playerId)));

    const result = await processCorpBannerDrift(db, g, config);
    expect(result).toMatchObject({ bannersFlipped: 1, discharged: 0 });

    const [after] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(after!.alignment).toBe("independent");
    // The forced retreat is FREE and does not consume the leader's own
    // 7-day flip window — alignmentChangedAt stays untouched.
    expect(after!.alignmentChangedAt).toBeNull();
    expect(after!.leaderPlayerId).toBe(leader.playerId);
    // Still leader, still in the corp, bank intact.
    const [stillLeader] = await db.select().from(players).where(eq(players.id, leader.playerId));
    expect(stillLeader!.corpId).toBe(corp.id);
    // The crew is untouched too — nobody is collateral damage.
    expect(await db.select().from(corpMembers).where(eq(corpMembers.corpId, corp.id))).toHaveLength(2);

    const story = (await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, g))).find(
      (e) => e.eventType === "CorpBannerChanged"
    )!;
    expect(story.payload).toMatchObject({ reason: "leader_drift", to: "independent", fee: 0 });
  });

  it("surfaces my own grace clock on the corp view", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 900);
    const { corp } = await leader.caller.corps.create({ name: name(), alignment: "federation", joinPolicy: "open" });
    const member = await enroll(g, 0);
    await member.caller.corps.join({ corpId: corp.id });
    await db.update(players).set({ alignment: -800 }).where(eq(players.id, member.playerId));
    await processCorpBannerDrift(db, g, config);

    const view = await member.caller.corps.my();
    expect(view!.bannerStatus.enabled).toBe(true);
    expect(view!.bannerStatus.inTolerance).toBe(false);
    expect(view!.bannerStatus.outOfBannerSince).not.toBeNull();
    expect(view!.bannerStatus.dischargeAt).not.toBeNull();
    // Officers see the crew's exposure; the badge rides the member row.
    const leaderView = await leader.caller.corps.my();
    expect(leaderView!.bannerStatus.outOfToleranceCount).toBe(1);
    expect(leaderView!.members.find((m) => m.playerId === member.playerId)!.outOfBannerSince).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// §5 territory, hold cap, levy
// ---------------------------------------------------------------------------

describe("§5.1/§5.2 territory + hold cap at capturePort", () => {
  const enabled = { ...DEFAULT_CORP_ALIGNMENT_CONFIG, enabled: true };

  it("BANNER_CONFLICT: a Federation corp may not HOLD a pirate port (but may raid it)", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 900);
    const { corp } = await leader.caller.corps.create({ name: name(), alignment: "federation" });
    const pirate = await buildPort(g, "pirate");
    await db.update(ports).set({ garrison: 0, capturableUntil: new Date(Date.now() + 3_600_000) }).where(eq(ports.id, pirate.id));

    await expect(
      capturePort(db, { playerId: leader.playerId, portId: pirate.id, config: DEFAULT_CAPTURE_CONFIG, corpAlignment: enabled })
    ).rejects.toMatchObject({ code: "BANNER_CONFLICT" });
    const [untouched] = await db.select().from(ports).where(eq(ports.id, pirate.id));
    expect(untouched!.ownerCorpId).toBeNull();

    // An INDEPENDENT corp holds it happily — the banner is the only gate.
    const indie = await enroll(g, 0);
    await indie.caller.corps.create({ name: name() });
    await capturePort(db, { playerId: indie.playerId, portId: pirate.id, config: DEFAULT_CAPTURE_CONFIG, corpAlignment: enabled });
    const [taken] = await db.select().from(ports).where(eq(ports.id, pirate.id));
    expect(taken!.ownerCorpId).not.toBe(corp.id);
    expect(taken!.ownerCorpId).not.toBeNull();
  });

  it("a neutral archetype is holdable under any banner, and territoryEnforced=false drops the gate", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, 900);
    await leader.caller.corps.create({ name: name(), alignment: "federation" });
    const industrial = await buildPort(g, "standard");
    await db.update(ports).set({ garrison: 0, capturableUntil: new Date(Date.now() + 3_600_000) }).where(eq(ports.id, industrial.id));
    await capturePort(db, { playerId: leader.playerId, portId: industrial.id, config: DEFAULT_CAPTURE_CONFIG, corpAlignment: enabled });

    const other = await enroll(g, 900);
    const { corp } = await other.caller.corps.create({ name: name(), alignment: "federation" });
    const pirate = await buildPort(g, "pirate");
    await db.update(ports).set({ garrison: 0, capturableUntil: new Date(Date.now() + 3_600_000) }).where(eq(ports.id, pirate.id));
    await capturePort(db, {
      playerId: other.playerId,
      portId: pirate.id,
      config: DEFAULT_CAPTURE_CONFIG,
      corpAlignment: { ...enabled, territoryEnforced: false },
    });
    const [held] = await db.select().from(ports).where(eq(ports.id, pirate.id));
    expect(held!.ownerCorpId).toBe(corp.id);
  });

  it("§5.2 committedHoldBonus: a 1-member committed corp sustains 2 ports where independent sustains 1", async () => {
    const g = await bannerWorld();
    const committed = await enroll(g, 900);
    await committed.caller.corps.create({ name: name(), alignment: "federation" });
    const a = await buildPort(g, "standard");
    const b = await buildPort(g, "agri");
    for (const port of [a, b]) {
      await db.update(ports).set({ garrison: 0, capturableUntil: new Date(Date.now() + 3_600_000) }).where(eq(ports.id, port.id));
    }
    await capturePort(db, { playerId: committed.playerId, portId: a.id, config: DEFAULT_CAPTURE_CONFIG, corpAlignment: enabled });
    // max(1, floor(1/3)) = 1, +1 for the banner = 2 — the second lands.
    await capturePort(db, { playerId: committed.playerId, portId: b.id, config: DEFAULT_CAPTURE_CONFIG, corpAlignment: enabled });

    const third = await buildPort(g, "mining");
    await db.update(ports).set({ garrison: 0, capturableUntil: new Date(Date.now() + 3_600_000) }).where(eq(ports.id, third.id));
    await expect(
      capturePort(db, { playerId: committed.playerId, portId: third.id, config: DEFAULT_CAPTURE_CONFIG, corpAlignment: enabled })
    ).rejects.toMatchObject({ code: "HOLD_CAP" });

    // The same corp flying INDEPENDENT stops at one.
    const indie = await enroll(g, 0);
    await indie.caller.corps.create({ name: name() });
    const c = await buildPort(g, "tech");
    const d = await buildPort(g, "depot");
    for (const port of [c, d]) {
      await db.update(ports).set({ garrison: 0, capturableUntil: new Date(Date.now() + 3_600_000) }).where(eq(ports.id, port.id));
    }
    await capturePort(db, { playerId: indie.playerId, portId: c.id, config: DEFAULT_CAPTURE_CONFIG, corpAlignment: enabled });
    await expect(
      capturePort(db, { playerId: indie.playerId, portId: d.id, config: DEFAULT_CAPTURE_CONFIG, corpAlignment: enabled })
    ).rejects.toMatchObject({ code: "HOLD_CAP" });
  });
});

describe("§5.3 occupation levy inside a real trade tx", () => {
  /** Buy 1 unit at a held port and report the tax actually charged. */
  async function taxPaidAt(
    caller: ReturnType<typeof callerFor>,
    portId: string,
    commodity: string
  ): Promise<{ tax: number; subtotal: number }> {
    const result = await caller.trade.buy({ portId, commodity, units: 10 });
    return { tax: result.totals.tax, subtotal: result.totals.subtotal };
  }

  async function heldPortWorld(banner: "federation" | "pirate" | "independent") {
    const g = await bannerWorld();
    const holder = await enroll(g, banner === "pirate" ? -900 : banner === "federation" ? 900 : 0);
    const { corp } = await holder.caller.corps.create({ name: name(), alignment: banner });
    const port = await buildPort(g, "standard");
    await db.update(ports).set({ ownerCorpId: corp.id, capturedAt: new Date() }).where(eq(ports.id, port.id));
    return { g, port, corp };
  }

  it("waives the levy for a same-side trader and doubles it for a hostile one", async () => {
    const { g, port } = await heldPortWorld("pirate");
    const commodity = (await db.select().from(portStock).where(eq(portStock.portId, port.id)))[0]!.commodity;
    const base = taxRateFor(DEFAULT_MARKET_CATALOG.taxTable.standard!);

    // Same side as the holder (pirate trader at a pirate-held port): waived.
    const friendly = await enroll(g, -900);
    const friendlyBuy = await taxPaidAt(friendly.caller, port.id, commodity);
    expect(friendlyBuy.tax).toBe(Math.floor(friendlyBuy.subtotal * base));

    // Opposite side: base + 2pp, not the standard +1pp.
    const hostile = await enroll(g, 900);
    const hostileBuy = await taxPaidAt(hostile.caller, port.id, commodity);
    expect(hostileBuy.tax).toBe(Math.floor(hostileBuy.subtotal * (base + 0.02)));

    // Neutral: today's +1pp, unchanged.
    const neutral = await enroll(g, 0);
    const neutralBuy = await taxPaidAt(neutral.caller, port.id, commodity);
    expect(neutralBuy.tax).toBe(Math.floor(neutralBuy.subtotal * (base + DEFAULT_CAPTURE_CONFIG.occupationLevyPp)));

    // The levy only ever RAISES what a hostile pays.
    expect(hostileBuy.tax / hostileBuy.subtotal).toBeGreaterThan(friendlyBuy.tax / friendlyBuy.subtotal);
  });

  it("trade.port quotes the SAME held-port rate the tx charges (member / same-side / hostile / neutral)", async () => {
    const { g, port } = await heldPortWorld("pirate");
    const commodity = (await db.select().from(portStock).where(eq(portStock.portId, port.id)))[0]!.commodity;
    const base = taxRateFor(DEFAULT_MARKET_CATALOG.taxTable.standard!);
    const cases: Array<[number, number]> = [
      [-900, base], // same side: levy waived
      [900, base + 0.02], // hostile: raised levy
      [0, base + DEFAULT_CAPTURE_CONFIG.occupationLevyPp], // neutral outsider
    ];
    for (const [alignment, expected] of cases) {
      const trader = await enroll(g, alignment);
      const quote = await trader.caller.trade.port({ portId: port.id });
      expect(quote.port.taxRate).toBeCloseTo(expected, 10);
      const buy = await taxPaidAt(trader.caller, port.id, commodity);
      expect(buy.tax).toBe(Math.floor(buy.subtotal * quote.port.taxRate));
    }
  });

  it("an INDEPENDENT holder keeps the flat +1pp for everyone", async () => {
    const { g, port } = await heldPortWorld("independent");
    const commodity = (await db.select().from(portStock).where(eq(portStock.portId, port.id)))[0]!.commodity;
    const expected = taxRateFor(DEFAULT_MARKET_CATALOG.taxTable.standard!) + DEFAULT_CAPTURE_CONFIG.occupationLevyPp;
    for (const alignment of [-900, 0, 900]) {
      const trader = await enroll(g, alignment);
      const buy = await taxPaidAt(trader.caller, port.id, commodity);
      expect(buy.tax).toBe(Math.floor(buy.subtotal * expected));
    }
  });

  it("with the flag OFF every side pays the same flat +1pp", async () => {
    const g = await bannerWorld({ enabled: false });
    const holder = await enroll(g, -900);
    const { corp } = await holder.caller.corps.create({ name: name(), alignment: "pirate" });
    const port = await buildPort(g, "standard");
    await db.update(ports).set({ ownerCorpId: corp.id, capturedAt: new Date() }).where(eq(ports.id, port.id));
    const commodity = (await db.select().from(portStock).where(eq(portStock.portId, port.id)))[0]!.commodity;
    const expected = taxRateFor(DEFAULT_MARKET_CATALOG.taxTable.standard!) + DEFAULT_CAPTURE_CONFIG.occupationLevyPp;

    for (const alignment of [-900, 0, 900]) {
      const trader = await enroll(g, alignment);
      const buy = await taxPaidAt(trader.caller, port.id, commodity);
      expect(buy.tax).toBe(Math.floor(buy.subtotal * expected));
    }
  });
});

// ---------------------------------------------------------------------------
// §11.12 / §9 — schema guardrails
// ---------------------------------------------------------------------------

describe("§9 schema", () => {
  it("the DB refuses a fourth banner value", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: name() });
    await expect(db.update(corps).set({ alignment: "chaotic" }).where(eq(corps.id, corp.id))).rejects.toThrow();
  });

  it("every corp starts grandfathered: independent, never flipped, in tolerance", async () => {
    const g = await bannerWorld();
    const leader = await enroll(g, -900); // even a scourge
    const { corp } = await leader.caller.corps.create({ name: name() });
    expect(corp.alignment).toBe("independent");
    expect(corp.alignmentChangedAt).toBeNull();
    const view = await leader.caller.corps.my();
    expect(view!.bannerStatus.inTolerance).toBe(true);
    expect(view!.bannerStatus.flip.free).toBe(true);
    expect(view!.bannerStatus.flip.fee).toBe(0);
  });
});
