/**
 * Port capture-and-hold — conflict spec §3/§10.6-10.7 over real Postgres.
 * The lifecycle walk: attack → capturable → capture → truce → skim →
 * delinquent ×2 → neutral. Sieges run through the repo with seeded RNG.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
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
  ships,
  type Db,
} from "@bbs/db";
import {
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SHIP_CATALOG,
  FEED_EVENT_TYPES,
  initialPortStock,
  seededRng,
} from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { attackPort, capturePort, processPortUpkeep, razePort } from "../repos/capture.js";

/** Delinquency walks: the #358 levy would pay a standard port's upkeep by itself. */
const NO_LEVY = { ...DEFAULT_CAPTURE_CONFIG, levyFactor: 0 };

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function captureWorld() {
  const id = `cap-test-${randomUUID().slice(0, 8)}`;
  await db
    .insert(galaxies)
    .values({ id, name: id, status: "active", sectorCount: 2, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const },
    { galaxyId: id, number: 1, gridX: 1, gridY: 0, region: "middle" as const },
  ]);
  const buildPort = async (archetypeKey: string, sector = 0) => {
    const archetype = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === archetypeKey)!;
    const [port] = await db
      .insert(ports)
      .values({ galaxyId: id, sectorNumber: sector, name: archetype.name, archetype: archetypeKey })
      .returning();
    await db
      .insert(portStock)
      .values(initialPortStock(archetype, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: port!.id, ...r })));
    return port!;
  };
  return { id, standard: await buildPort("standard"), stardock: await buildPort("stardock", 0) };
}

async function enroll(galaxyId: string, credits = 200_000) {
  const uid = `cap-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Cap ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

async function warShip(playerId: string) {
  await db
    .update(ships)
    .set({ fighters: 5_000, shields: 5_000, torps: 500 })
    .where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
}

/** Attack with a war fleet until the garrison breaks (cooldown bypassed via distinct attackers not needed — direct repo w/ time travel). */
async function breakGarrison(w: Awaited<ReturnType<typeof captureWorld>>, playerId: string) {
  let base = Date.now();
  for (let i = 0; i < 20; i++) {
    const result = await attackPort(db, {
      playerId,
      portId: w.standard.id,
      config: DEFAULT_CAPTURE_CONFIG,
      shipCatalog: DEFAULT_SHIP_CATALOG,
      rng: seededRng(i + 10),
      now: new Date(base + i * (DEFAULT_CAPTURE_CONFIG.attackCooldownMs + 1000)),
    });
    if (result.capturable) return result;
    if (!result.won) await db.update(ships).set({ fighters: 5000, shields: 5000, hull: 5000 }).where(eq(ships.playerId, playerId));
  }
  throw new Error("garrison never broke");
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "cap-tests");
  await seedShipCatalog(db, "cap-tests");
  await seedCaptureConfig(db, "cap-tests");
});

describe("capture.attack", () => {
  it("seeds the garrison from stock value, charges 3 turns, enforces cooldown and protection", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);

    await expect(a.caller.capture.attack({ portId: w.stardock.id })).rejects.toMatchObject({
      message: expect.stringContaining("absolute protection"),
    });

    const first = await a.caller.capture.attack({ portId: w.standard.id });
    expect(first.player.turns).toBe(247); // 3 turns
    // standard port stock value ≈ 20.7M → seed clamps to 200.
    const [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.garrisonSeeded).toBe(true);
    expect(first.won ? first.garrison : port!.garrison).toBeLessThanOrEqual(200);

    await expect(a.caller.capture.attack({ portId: w.standard.id })).rejects.toMatchObject({
      message: expect.stringContaining("too recently"),
    });
  });

  it("a war fleet grinds the garrison to zero, opening the capture window", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    const broken = await breakGarrison(w, a.playerId);
    expect(broken.capturable).toBe(true);
    const [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.garrison).toBe(0);
    expect(port!.capturableUntil).toBeInstanceOf(Date);
  });

  it("enforcer-line siege_bonus (star_marshal +12%) raises win probability over an identical neutral hull", async () => {
    // Two identical fresh worlds (same stock → same garrison seed), same rng
    // seed, same ship stats — only the hull's signature ability differs.
    const attackWith = async (classKey: string) => {
      const w = await captureWorld();
      const a = await enroll(w.id);
      await db
        .update(ships)
        .set({ classKey, fighters: 300, shields: 300, torps: 30, hull: 300 })
        .where(and(eq(ships.playerId, a.playerId), eq(ships.active, true)));
      return attackPort(db, {
        playerId: a.playerId,
        portId: w.standard.id,
        config: DEFAULT_CAPTURE_CONFIG,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        rng: seededRng(42),
      });
    };
    const neutral = await attackWith("battle_cruiser"); // war T3: combat_bonus — no siege effect
    const marshal = await attackWith("star_marshal"); // enforcer T4: siege_bonus 0.12
    expect(marshal.winProbability).toBeGreaterThan(neutral.winProbability);
  });
});

describe("capture lifecycle", () => {
  it("corp-only capture → truce blocks attacks → skim + nudges flow in trade → delinquency reverts (spec §10.6)", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await breakGarrison(w, a.playerId);

    // Solo capture rejected; corp capture works.
    await expect(a.caller.capture.capture({ portId: w.standard.id })).rejects.toMatchObject({
      message: expect.stringContaining("requires a corporation"),
    });
    const { corp } = await a.caller.corps.create({ name: `Holders ${randomUUID().slice(0, 4)}` });
    const captured = await a.caller.capture.capture({ portId: w.standard.id });
    expect(captured.corpId).toBe(corp.id);

    // Truce blocks immediate attack.
    const b = await enroll(w.id);
    await warShip(b.playerId);
    await expect(b.caller.capture.attack({ portId: w.standard.id })).rejects.toMatchObject({
      message: expect.stringContaining("truce"),
    });

    // Skim + member discount: member buys → corp bank receives 50% of a HALVED tax.
    const buy = await a.caller.trade.buy({ portId: w.standard.id, commodity: "fuel", units: 10 });
    // standard base tax 2% → member pays 1%: 10 × 115 = 1150 → tax 11.
    expect(buy.totals.tax).toBe(11);
    const [heldCorp] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(heldCorp!.bankCredits).toBe(Math.floor(11 * 0.5)); // 5

    // Non-member pays base + 1pp levy: 3% → tax 34 on 1150.
    const outsiderBuy = await b.caller.trade.buy({ portId: w.standard.id, commodity: "fuel", units: 10 });
    expect(outsiderBuy.totals.tax).toBe(Math.floor(1150 * 0.03));

    // Upkeep: empty the corp bank, run two ticks → port reverts to neutral with a fresh garrison.
    // (Levy off: with the #358 levy on, a standard port pays its own keep.)
    await db.update(corps).set({ bankCredits: 0 }).where(eq(corps.id, corp.id));
    await processPortUpkeep(db, w.id, NO_LEVY);
    let [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.ownerCorpId).toBe(corp.id); // one strike
    expect(port!.delinquentTicks).toBe(1);
    await processPortUpkeep(db, w.id, NO_LEVY);
    [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.ownerCorpId).toBeNull(); // two strikes — reverted
    expect(port!.garrison).toBeGreaterThan(0); // reseeded
  });

  it("records WHO took the port and snapshots the corp name; the hold's provenance clears when the hold ends", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await breakGarrison(w, a.playerId);
    const corpName = `Provenance ${randomUUID().slice(0, 4)}`;
    const { corp } = await a.caller.corps.create({ name: corpName });
    await a.caller.capture.capture({ portId: w.standard.id });

    const [captor] = await db.select().from(players).where(eq(players.id, a.playerId));
    let [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    // The corp holds it, but a PERSON took it — and owner_corp_id has no FK
    // (corps are hard-deleted), so the name is snapshotted alongside.
    expect(port!.capturedByPlayerId).toBe(a.playerId);
    expect(port!.capturedByHandle).toBe(captor!.handle);
    expect(port!.ownerCorpName).toBe(corpName);

    // The public event carries the id, not just the (renameable) handle.
    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, w.id));
    const captured = events.find((e) => e.eventType === "PortCaptured");
    expect(captured?.payload).toMatchObject({ capturedByPlayerId: a.playerId, capturedByHandle: captor!.handle, corpName });

    // Delinquency revert ends the hold — the row stops naming a holder.
    await db.update(corps).set({ bankCredits: 0 }).where(eq(corps.id, corp.id));
    await processPortUpkeep(db, w.id, NO_LEVY);
    await processPortUpkeep(db, w.id, NO_LEVY);
    [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.ownerCorpId).toBeNull();
    expect(port!.capturedByPlayerId).toBeNull();
    expect(port!.capturedByHandle).toBeNull();
    expect(port!.ownerCorpName).toBeNull();
  });

  it("release clears the hold provenance too", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await breakGarrison(w, a.playerId);
    await a.caller.corps.create({ name: `Releasers ${randomUUID().slice(0, 4)}` });
    await a.caller.capture.capture({ portId: w.standard.id });
    await a.caller.capture.release({ portId: w.standard.id });

    const [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.ownerCorpId).toBeNull();
    expect(port!.capturedByPlayerId).toBeNull();
    expect(port!.capturedByHandle).toBeNull();
    expect(port!.ownerCorpName).toBeNull();
  });

  it("paid upkeep drains the corp bank and regrows the garrison", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await breakGarrison(w, a.playerId);
    const { corp } = await a.caller.corps.create({ name: `Payers ${randomUUID().slice(0, 4)}` });
    await a.caller.capture.capture({ portId: w.standard.id });
    await a.caller.corps.bank({ action: "deposit", amount: 100_000 });

    await processPortUpkeep(db, w.id, NO_LEVY);
    const [heldCorp] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(heldCorp!.bankCredits).toBeLessThan(100_000); // upkeep charged (levy off — ports-pay tests cover it)
    const [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.ownerCorpId).toBe(corp.id);
    expect(port!.garrison).toBeGreaterThan(0); // regrowing
  });

  it("razing a defenseless port pays loot and schedules respawn", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await breakGarrison(w, a.playerId);

    const before = (await db.select().from(players).where(eq(players.id, a.playerId)))[0]!;
    const razed = await a.caller.capture.raze({ portId: w.standard.id });
    expect(razed.loot).toBe(DEFAULT_CAPTURE_CONFIG.razeLootCap); // 10% of ~20M stock value, capped (#360: 100k)
    expect(razed.player.credits).toBe(before.credits + DEFAULT_CAPTURE_CONFIG.razeLootCap);
    const [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.destroyed).toBe(true);
    expect(port!.ownerCorpId).toBeNull();

    // The tick respawns it once respawnAt passes.
    await processPortUpkeep(db, w.id, DEFAULT_CAPTURE_CONFIG, new Date(Date.now() + 5 * 3600_000));
    const [respawned] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(respawned!.destroyed).toBe(false);
    expect(respawned!.garrisonSeeded).toBe(false); // fresh defenses on next contact
  });

  // ── Provenance (P1): razing removes a fixture the whole galaxy trades at,
  // and it was reported ONLY to the razer's private lane. ─────────────────
  it("razing is a PUBLIC story that names the razer and the port", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await breakGarrison(w, a.playerId);
    const [me] = await db.select().from(players).where(eq(players.id, a.playerId));

    await a.caller.capture.raze({ portId: w.standard.id });

    const rows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, w.id), eq(outboxEvents.eventType, "PortDestroyed")));
    expect(rows).toHaveLength(1);
    // PUBLIC lane: playerId null = everyone's feed (the visibility rule).
    expect(rows[0]!.playerId).toBeNull();
    expect(rows[0]!.payload).toMatchObject({
      portId: w.standard.id,
      portName: expect.any(String),
      sectorNumber: 0,
      playerId: a.playerId,
      handle: me!.handle,
    });
    // A `corpId` key would confine this public story to one corp in live.ts;
    // the credit haul stays off the public wire (it rides the mutation reply).
    expect(rows[0]!.payload).not.toHaveProperty("corpId");
    expect(rows[0]!.payload).not.toHaveProperty("loot");
    // It is a curated feed type, so the hydrate and the WS tail carry it.
    expect(FEED_EVENT_TYPES).toContain("PortDestroyed");
  });
});

describe("hostile port acts share the conflict gates (conflict hunt 2026-09-22)", () => {
  it("an IMMUNE captain cannot siege, capture or raze — no swinging from behind a shield", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await a.caller.corps.create({ name: `Shielded ${randomUUID().slice(0, 4)}` });
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() + 60 * 60_000) })
      .where(eq(players.id, a.playerId));

    await expect(a.caller.capture.attack({ portId: w.standard.id })).rejects.toMatchObject({
      message: expect.stringContaining("under immunity"),
    });
    // Nothing was written: no garrison seed, no cooldown row, no turns spent.
    const [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.garrisonSeeded).toBe(false);
    const [me] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(me!.turns).toBe(250);

    // Someone else breaks the garrison; the immune captain still may not take or raze it.
    const b = await enroll(w.id);
    await warShip(b.playerId);
    await breakGarrison(w, b.playerId);
    await expect(a.caller.capture.capture({ portId: w.standard.id })).rejects.toMatchObject({
      message: expect.stringContaining("under immunity"),
    });
    await expect(a.caller.capture.raze({ portId: w.standard.id })).rejects.toMatchObject({
      message: expect.stringContaining("under immunity"),
    });
  });

  it("a holding corp cannot siege or re-capture its OWN port (no truce reset / standing farm)", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await breakGarrison(w, a.playerId);
    const { corp } = await a.caller.corps.create({ name: `SelfSiege ${randomUUID().slice(0, 4)}` });
    await a.caller.capture.capture({ portId: w.standard.id });

    // Well past the truce: the holder's own siege is refused outright.
    const afterTruce = new Date(Date.now() + (DEFAULT_CAPTURE_CONFIG.truceHours + 1) * 3600_000);
    await expect(
      attackPort(db, {
        playerId: a.playerId,
        portId: w.standard.id,
        config: DEFAULT_CAPTURE_CONFIG,
        shipCatalog: DEFAULT_SHIP_CATALOG,
        rng: seededRng(1),
        now: afterTruce,
      })
    ).rejects.toMatchObject({ code: "OWN_PORT" });

    // Even with the garrison forced open, re-capture (which would reset the
    // truce + delinquency) and raze are refused for the holder.
    await db
      .update(ports)
      .set({ garrison: 0, capturableUntil: new Date(afterTruce.getTime() + 3600_000), delinquentTicks: 1 })
      .where(eq(ports.id, w.standard.id));
    await expect(
      capturePort(db, { playerId: a.playerId, portId: w.standard.id, config: DEFAULT_CAPTURE_CONFIG, now: afterTruce })
    ).rejects.toMatchObject({ code: "OWN_PORT" });
    await expect(
      razePort(db, { playerId: a.playerId, portId: w.standard.id, config: DEFAULT_CAPTURE_CONFIG, shipCatalog: DEFAULT_SHIP_CATALOG, now: afterTruce })
    ).rejects.toMatchObject({ code: "OWN_PORT" });
    const [port] = await db.select().from(ports).where(eq(ports.id, w.standard.id));
    expect(port!.ownerCorpId).toBe(corp.id);
    expect(port!.delinquentTicks).toBe(1); // untouched
  });

  it("sieging breaks the attacker's cloak (v1 #815: any hostile action drops it)", async () => {
    const w = await captureWorld();
    const a = await enroll(w.id);
    await warShip(a.playerId);
    await db
      .update(players)
      .set({ cloakedUntil: new Date(Date.now() + 60 * 60_000) })
      .where(eq(players.id, a.playerId));
    await a.caller.capture.attack({ portId: w.standard.id });
    const [me] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(me!.cloakedUntil).toBeNull();
  });
});
