/**
 * Ordnance leg integration tests — conflict spec §4 over real Postgres.
 * Entry triggers are exercised through nav.move with a seeded RNG via the
 * repo layer (mine rolls are deterministic under seed).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  deployables,
  galaxies,
  outboxEvents,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  seedItemsCatalog,
  seedMarketConfig,
  seedOrdnanceCatalog,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, DEFAULT_ORDNANCE_CATALOG, initialPortStock, seededRng } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { movePlayer } from "../repos/nav.js";
import { attackOrdnance } from "../repos/ordnance.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/**
 * Sectors: 0 (fed_core, ring-protected) — 1 (middle) — 2 (middle) — 3 (fed_space)
 * plus a stardock at 2 (protected-port sector). Deployable space: sector… none
 * adjacent to 0! So links: 0-1, 1-2, 2-3, and 1-4, 4-5 where 4/5 are middle and
 * NOT ring neighbors. Deployables live in 4/5.
 */
async function ordnanceWorld() {
  const id = `ord-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 6, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  const region = (n: number) => (n === 0 ? ("fed_core" as const) : n === 3 ? ("fed_space" as const) : ("middle" as const));
  await db.insert(sectors).values([0, 1, 2, 3, 4, 5].map((n) => ({ galaxyId: id, number: n, gridX: n, gridY: 0, region: region(n) })));
  const both = (a: number, b: number) => [
    { galaxyId: id, fromSector: a, toSector: b },
    { galaxyId: id, fromSector: b, toSector: a },
  ];
  await db.insert(sectorLinks).values([...both(0, 1), ...both(1, 2), ...both(2, 3), ...both(1, 4), ...both(4, 5)]);
  const stardock = DEFAULT_MARKET_CATALOG.archetypes.find((a) => a.key === "stardock")!;
  const [dock] = await db.insert(ports).values({ galaxyId: id, sectorNumber: 2, name: "Dock", archetype: "stardock" }).returning();
  await db.insert(portStock).values(initialPortStock(stardock, DEFAULT_MARKET_CATALOG.tuning).map((r) => ({ portId: dock!.id, ...r })));
  return id;
}

async function enroll(galaxyId: string, sector = 4, credits = 200_000) {
  const uid = `ord-uid-${randomUUID().slice(0, 15)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Ord ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  // v1 buy-then-carry: deploys consume inventory — stock the hold for tests.
  await db
    .update(players)
    .set({
      xp: 250_000,
      level: 50,
      credits,
      sectorNumber: sector,
      inventory: { proximity_mine: 100, turret: 20, sentry_drone: 20 },
    })
    .where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "ord-tests");
  await seedShipCatalog(db, "ord-tests");
  await seedOrdnanceCatalog(db, "ord-tests");
  await seedItemsCatalog(db, "ord-tests");
});

describe("ordnance.deploy", () => {
  it("consumes INVENTORY, charges NO credits, and stacks quantities (v1 buy-then-carry)", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 4, 5_000);
    await db.update(players).set({ inventory: { proximity_mine: 25 } }).where(eq(players.id, a.playerId));

    const result = await a.caller.ordnance.deploy({ kind: "mines", quantity: 20 });
    expect(result.deployed).toBe(20);
    expect(result.remaining).toBe(5);
    expect(result.player.credits).toBe(5_000); // deploying charges NOTHING
    expect(result.player.bankCredits).toBe(0);
    expect(result.player.turns).toBe(249); // spec §5: deploying costs a turn

    // Short on stock: credits (even a rich wallet) do not rescue the hold.
    await expect(a.caller.ordnance.deploy({ kind: "mines", quantity: 10 })).rejects.toMatchObject({
      message: expect.stringContaining("Supply shop"),
    });
    const [untouched] = await db.select().from(players).where(eq(players.id, a.playerId));
    expect(untouched!.credits).toBe(5_000);
    expect((untouched!.inventory as Record<string, number>).proximity_mine).toBe(5);

    await db.update(players).set({ inventory: { proximity_mine: 10 } }).where(eq(players.id, a.playerId));
    await a.caller.ordnance.deploy({ kind: "mines", quantity: 10 });
    const rows = await db
      .select()
      .from(deployables)
      .where(and(eq(deployables.ownerPlayerId, a.playerId), eq(deployables.kind, "mines")));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.quantity).toBe(30);
  });

  it("the full v1 loop: buy mines at a starport Supply shop, deploy them free elsewhere", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 2, 50_000); // the stardock sector — Supply operates here now
    await db.update(players).set({ inventory: {} }).where(eq(players.id, a.playerId));

    // Not sold in open space (the service-gate case rides items.integration).
    await db.update(players).set({ sectorNumber: 4 }).where(eq(players.id, a.playerId));
    await expect(a.caller.items.buy({ key: "proximity_mine", quantity: 10 })).rejects.toMatchObject({
      message: expect.stringContaining("No vendor"),
    });

    // Buy at the stardock: charged at BUY time (items catalog price authority).
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, a.playerId));
    const bought = await a.caller.items.buy({ key: "proximity_mine", quantity: 10 });
    expect(bought.cost).toBe(2_500); // 10 × 250
    expect(bought.player.credits).toBe(47_500);
    expect(bought.inventory.proximity_mine).toBe(10);

    // Deploy in open space: consumes the items, charges nothing more.
    await db.update(players).set({ sectorNumber: 4 }).where(eq(players.id, a.playerId));
    const deployed = await a.caller.ordnance.deploy({ kind: "mines", quantity: 10 });
    expect(deployed.remaining).toBe(0);
    expect(deployed.player.credits).toBe(47_500);
  });

  it("enforces no-deploy zones: regions, sector-0 ring, protected-port sectors", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 3); // fed_space region
    await expect(a.caller.ordnance.deploy({ kind: "mines", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("protected space"),
    });
    await db.update(players).set({ sectorNumber: 1 }).where(eq(players.id, a.playerId)); // ring neighbor of 0
    await expect(a.caller.ordnance.deploy({ kind: "mines", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("ring"),
    });
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, a.playerId)); // stardock sector
    await expect(a.caller.ordnance.deploy({ kind: "mines", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("Starport"),
    });
  });

  it("enforces player and sector caps", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 4, 1_000_000);
    await a.caller.ordnance.deploy({ kind: "mines", quantity: 50 });
    // A second player pushes the SECTOR to its 100 cap.
    const b = await enroll(g, 4, 1_000_000);
    await b.caller.ordnance.deploy({ kind: "mines", quantity: 50 });
    const c = await enroll(g, 4, 1_000_000);
    await expect(c.caller.ordnance.deploy({ kind: "mines", quantity: 10 })).rejects.toMatchObject({
      message: expect.stringContaining("Sector cap for Mines is 100"),
    });
  });

  it("mines playerCap is 500 galaxy-wide (ruling 2026-09-22)", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 4, 1_000_000);
    // Only two sectors here are deployable, so seed a 495-mine stack elsewhere
    // directly — the cap is galaxy-wide, not per sector.
    await db.insert(deployables).values({ galaxyId: g, sectorNumber: 5, ownerPlayerId: a.playerId, kind: "mines", quantity: 495 });
    await expect(a.caller.ordnance.deploy({ kind: "mines", quantity: 6 })).rejects.toMatchObject({
      message: expect.stringContaining("Your cap for Mines is 500"),
    });
    await a.caller.ordnance.deploy({ kind: "mines", quantity: 5 }); // exactly 500
    const room = await a.caller.ordnance.headroom();
    expect(room.kinds.find((k) => k.kind === "mines")).toMatchObject({ playerCap: 500, playerDeployed: 500, remaining: 0 });
  });

  it("owning a planet in the sector lifts THAT owner's sector ceiling by the bonus (100 → 150)", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await db.update(players).set({ inventory: { proximity_mine: 200 } }).where(eq(players.id, owner.playerId));
    await db.insert(planets).values({ galaxyId: g, sectorNumber: 4, name: "Keep", planetType: "terran", ownerPlayerId: owner.playerId });

    const before = await owner.caller.ordnance.headroom();
    expect(before.ownsPlanetInSector).toBe(true);
    expect(before.kinds.find((k) => k.kind === "mines")).toMatchObject({ sectorCap: 150, remaining: 150 });

    await owner.caller.ordnance.deploy({ kind: "mines", quantity: 100 });
    await owner.caller.ordnance.deploy({ kind: "mines", quantity: 50 }); // 150 — past the plain cap
    await expect(owner.caller.ordnance.deploy({ kind: "mines", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("Sector cap for Mines is 150"),
    });

    // Everyone else still stops at the plain cap — and the sector is over it.
    const other = await enroll(g, 4, 1_000_000);
    const theirs = await other.caller.ordnance.headroom();
    expect(theirs.ownsPlanetInSector).toBe(false);
    expect(theirs.kinds.find((k) => k.kind === "mines")).toMatchObject({ sectorCap: 100, sectorDeployed: 150, remaining: 0 });
    await expect(other.caller.ordnance.deploy({ kind: "mines", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("Sector cap for Mines is 100"),
    });
  });

  it("concurrent entrants cannot double-fire a field or resurrect consumed mines (row lock)", async () => {
    const g = await ordnanceWorld();
    const miner = await enroll(g, 4, 100_000);
    await miner.caller.ordnance.deploy({ kind: "mines", quantity: 3 });
    const v1 = await enroll(g, 5, 100_000);
    const v2 = await enroll(g, 5, 100_000);
    for (const v of [v1, v2]) {
      await db.update(ships).set({ shields: 5_000 }).where(and(eq(ships.playerId, v.playerId), eq(ships.active, true)));
    }
    // An always-fire RNG: each entrant would consume the whole 3-mine field.
    const rng = () => 0;
    const results = await Promise.all(
      [v1, v2].map((v) =>
        movePlayer(db, { playerId: v.playerId, fromSector: 5, toSector: 4, ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng } })
      )
    );
    const fired = results.reduce((sum, r) => sum + (r.encounter?.minesTriggered ?? 0), 0);
    expect(fired).toBe(3); // the field fires ONCE in total — never 3 + 3
    const rows = await db
      .select()
      .from(deployables)
      .where(and(eq(deployables.ownerPlayerId, miner.playerId), eq(deployables.kind, "mines")));
    expect(rows).toHaveLength(0); // consumed, not resurrected by a stale write
  });

  it("bug #7: an empty hold says so — the caps no longer mask the real blocker", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 4, 1_000_000);
    await db.update(players).set({ inventory: {} }).where(eq(players.id, a.playerId));
    // Over the player cap AND with nothing aboard: inventory is the truth the
    // player can act on (buy more at a Supply shop), so it reports first.
    await expect(a.caller.ordnance.deploy({ kind: "mines", quantity: 999 })).rejects.toMatchObject({
      message: expect.stringContaining("Supply shop"),
    });
    await expect(a.caller.ordnance.deploy({ kind: "mines", quantity: 10 })).rejects.toMatchObject({
      message: expect.stringContaining("Only 0 Mines aboard"),
    });
  });
});

describe("entry triggers", () => {
  it("mines fire on hostile entry (seeded), consume themselves, and damage shields", async () => {
    const g = await ordnanceWorld();
    const miner = await enroll(g, 4, 100_000);
    await miner.caller.ordnance.deploy({ kind: "mines", quantity: 10 });

    const victim = await enroll(g, 5, 100_000);
    await db.update(ships).set({ shields: 500 }).where(and(eq(ships.playerId, victim.playerId), eq(ships.active, true)));

    // Seed 7 with mineTriggerChance 0.6: deterministic — assert against a fresh roll of the same RNG.
    const result = await movePlayer(db, {
      playerId: victim.playerId,
      fromSector: 5,
      toSector: 4,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(7) },
    });
    expect(result.encounter).not.toBeNull();
    expect(result.encounter!.minesTriggered).toBeGreaterThan(0);
    expect(result.encounter!.minesTriggered).toBeLessThanOrEqual(3); // trigger cap
    expect(result.encounter!.mineDamage).toBeGreaterThan(0);

    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, victim.playerId), eq(ships.active, true)));
    expect(ship!.shields).toBe(500 - result.encounter!.mineDamage);
    const [field] = await db
      .select()
      .from(deployables)
      .where(and(eq(deployables.ownerPlayerId, miner.playerId), eq(deployables.kind, "mines")));
    expect(field!.quantity).toBe(10 - result.encounter!.minesTriggered); // consumed
  });

  it("owner and corp-mates are exempt from mines; NOTHING auto-engages anymore (fighters removed)", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "mines", quantity: 50 });
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 5 }); // passive presence only now

    // Owner re-entry: exempt.
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));
    const ownerMove = await movePlayer(db, {
      playerId: owner.playerId,
      fromSector: 5,
      toSector: 4,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(1) },
    });
    expect(ownerMove.encounter).toBeNull();

    // Corp-mate: exempt.
    const { corp } = await owner.caller.corps.create({ name: `FF Corp ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(g, 5, 100_000);
    await mate.caller.corps.join({ corpId: corp.id });
    const mateMove = await movePlayer(db, {
      playerId: mate.playerId,
      fromSector: 5,
      toSector: 4,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(1) },
    });
    expect(mateMove.encounter).toBeNull();

    // Hostile: only MINES fire (and consume); turrets sit passive, unworn.
    const hostile = await enroll(g, 5, 100_000);
    await db.update(ships).set({ shields: 2_000 }).where(and(eq(ships.playerId, hostile.playerId), eq(ships.active, true)));
    const hit = await movePlayer(db, {
      playerId: hostile.playerId,
      fromSector: 5,
      toSector: 4,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(7) },
    });
    expect(hit.encounter).not.toBeNull();
    expect(hit.encounter!.minesTriggered).toBeGreaterThan(0);
    expect(hit.encounter!.mineDamage).toBeGreaterThan(0);
    const [turrets] = await db
      .select()
      .from(deployables)
      .where(and(eq(deployables.ownerPlayerId, owner.playerId), eq(deployables.kind, "turrets")));
    expect(turrets!.quantity).toBe(5); // passive stacks never engage or wear
  });

  it("a turret-only sector triggers NOTHING on entry (auto-engage path is gone)", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 5 });
    const entrant = await enroll(g, 5, 100_000);
    const pass = await movePlayer(db, {
      playerId: entrant.playerId,
      fromSector: 5,
      toSector: 4,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(1) },
    });
    expect(pass.encounter).toBeNull();
  });

  it("PvP-immune entrants pass through minefields untouched (v1 parity)", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "mines", quantity: 50 });
    const immune = await enroll(g, 5, 100_000);
    await db
      .update(players)
      .set({ pvpImmuneUntil: new Date(Date.now() + 60_000) })
      .where(eq(players.id, immune.playerId));
    const pass = await movePlayer(db, {
      playerId: immune.playerId,
      fromSector: 5,
      toSector: 4,
      ordnance: { catalog: DEFAULT_ORDNANCE_CATALOG, rng: seededRng(1) },
    });
    expect(pass.encounter).toBeNull();
  });

  it("the catalog no longer sells sector fighters", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 4, 1_000_000);
    await expect(a.caller.ordnance.deploy({ kind: "fighters", quantity: 10 })).rejects.toMatchObject({
      message: expect.stringContaining("Unknown ordnance type"),
    });
  });
});

describe("ordnance.attack", () => {
  it("clears the sector on a win, disables the ship on a loss, costs a turn", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 3 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));

    const attacker = await enroll(g, 4, 100_000);
    await db
      .update(ships)
      .set({ fighters: 500, torps: 100, shields: 500 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));

    // rng ≡ 0 → max negative swing AND a guaranteed sub-chance roll: deterministic win.
    const result = await attackOrdnance(db, {
      playerId: attacker.playerId,
      catalog: DEFAULT_ORDNANCE_CATALOG,
      rng: () => 0,
    });
    expect(result.player.turns).toBe(249);
    expect(result.winChance).toBeGreaterThan(0.7);
    expect(result.won).toBe(true);
    expect(result.destroyedUnits).toBe(3);
    const remaining = await db.select().from(deployables).where(eq(deployables.ownerPlayerId, owner.playerId));
    expect(remaining).toHaveLength(0);

    await expect(attacker.caller.ordnance.attack()).rejects.toMatchObject({
      message: expect.stringContaining("No hostile ordnance"),
    });
  });

  // ── v2.0.13: the client can finally CALL this. Wiring it demanded an
  // honest pre-attack readout and a real damage report. ──────────────────
  it("reports what a defeat cost the ship (fighters, shields, hull) — the client no longer guesses", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 8 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));

    const attacker = await enroll(g, 4, 100_000);
    await db
      .update(ships)
      .set({ fighters: 100, torps: 0, shields: 400, hull: 400 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));

    // rng ≡ 1 → max POSITIVE swing then a roll of 1, which never beats a
    // clamped-to-0.95 chance: a deterministic loss.
    const result = await attackOrdnance(db, {
      playerId: attacker.playerId,
      catalog: DEFAULT_ORDNANCE_CATALOG,
      rng: () => 1,
    });
    expect(result.won).toBe(false);
    expect(result.destroyedUnits).toBe(0);
    expect(result.shipDestroyed).toBe(false);
    // Losses are REAL — they match what actually landed on the ship row.
    const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));
    expect(result.losses.fighters).toBe(100 - ship!.fighters);
    expect(result.losses.shields).toBe(400 - ship!.shields);
    expect(result.losses.hullDamage).toBe(400 - ship!.hull);
    expect(result.losses.fighters).toBeGreaterThan(0);
    expect(result.losses.shields).toBeGreaterThan(0);
    // The stacks survive a repelled attack.
    const survivors = await db.select().from(deployables).where(eq(deployables.ownerPlayerId, owner.playerId));
    expect(survivors[0]?.quantity).toBe(8);
  });

  // ── Provenance (P1): a destroyed field had an OWNER, and they were never
  // named to the attacker nor told anything at all. ──────────────────────
  it("names the field's owner to the attacker AND tells the owner who shot it", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 3 });
    await owner.caller.ordnance.deploy({ kind: "sentry_drones", quantity: 10 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));
    const [ownerRow] = await db.select().from(players).where(eq(players.id, owner.playerId));

    const attacker = await enroll(g, 4, 100_000);
    const [attackerRow] = await db.select().from(players).where(eq(players.id, attacker.playerId));
    await db
      .update(ships)
      .set({ fighters: 800, torps: 200 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));

    const result = await attackOrdnance(db, { playerId: attacker.playerId, catalog: DEFAULT_ORDNANCE_CATALOG, rng: () => 0 });
    expect(result.won).toBe(true);
    expect(result.destroyedUnits).toBe(13);

    // The attacker's receipt now names whose field it was — id AND handle,
    // because handles are renameable and reusable.
    const [attacked] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, attacker.playerId), eq(outboxEvents.eventType, "OrdnanceAttacked")));
    expect(attacked!.payload).toMatchObject({
      sectorNumber: 4,
      won: true,
      destroyedUnits: 13,
      ownerPlayerId: owner.playerId,
      ownerHandle: ownerRow!.handle,
      ownerCount: 1,
    });

    // The owner hears about it at all — privately, with the attacker named.
    const owned = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, owner.playerId), eq(outboxEvents.eventType, "OrdnanceDestroyed")));
    expect(owned).toHaveLength(1);
    expect(owned[0]!.payload).toMatchObject({
      sectorNumber: 4,
      attackerPlayerId: attacker.playerId,
      attackerHandle: attackerRow!.handle,
      units: 13,
      kind: "sentry_drones", // the heaviest stack lost
    });
    expect((owned[0]!.payload as { kinds: Array<{ kind: string; quantity: number }> }).kinds).toEqual([
      { kind: "sentry_drones", quantity: 10 },
      { kind: "turrets", quantity: 3 },
    ]);
    // PRIVATE, and never corp-lane keyed (payload.corpId confines a row to
    // one corp in live.ts).
    expect(owned[0]!.playerId).toBe(owner.playerId);
    expect(owned[0]!.payload).not.toHaveProperty("corpId");
  });

  it("tells EVERY owner whose stack was cleared, one event each", async () => {
    const g = await ordnanceWorld();
    const one = await enroll(g, 4, 1_000_000);
    await one.caller.ordnance.deploy({ kind: "turrets", quantity: 2 });
    const two = await enroll(g, 4, 1_000_000);
    await two.caller.ordnance.deploy({ kind: "turrets", quantity: 5 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, one.playerId));
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, two.playerId));

    const attacker = await enroll(g, 4, 100_000);
    await db
      .update(ships)
      .set({ fighters: 900, torps: 200 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));
    const result = await attackOrdnance(db, { playerId: attacker.playerId, catalog: DEFAULT_ORDNANCE_CATALOG, rng: () => 0 });
    expect(result.won).toBe(true);

    for (const [victim, units] of [
      [one, 2],
      [two, 5],
    ] as const) {
      const rows = await db
        .select()
        .from(outboxEvents)
        .where(and(eq(outboxEvents.playerId, victim.playerId), eq(outboxEvents.eventType, "OrdnanceDestroyed")));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload).toMatchObject({ units, attackerPlayerId: attacker.playerId });
    }
    // The attacker's own copy names the BIGGEST holding, and says there were two.
    const [attacked] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, attacker.playerId), eq(outboxEvents.eventType, "OrdnanceAttacked")));
    expect(attacked!.payload).toMatchObject({ ownerPlayerId: two.playerId, ownerCount: 2 });
  });

  it("fans OrdnanceDestroyed to corp mates who did not own the stack (#614)", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    const mate = await enroll(g, 5, 100_000);
    const { corp } = await owner.caller.corps.create({ name: `Boom ${randomUUID().slice(0, 4)}` });
    await mate.caller.corps.join({ corpId: corp.id });
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 5 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));
    const [ownerRow] = await db.select().from(players).where(eq(players.id, owner.playerId));
    const attacker = await enroll(g, 4, 100_000);
    const [attackerRow] = await db.select().from(players).where(eq(players.id, attacker.playerId));
    await db
      .update(ships)
      .set({ fighters: 800, torps: 200 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));

    const result = await attackOrdnance(db, { playerId: attacker.playerId, catalog: DEFAULT_ORDNANCE_CATALOG, rng: () => 0 });
    expect(result.won).toBe(true);

    const mateRows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, mate.playerId), eq(outboxEvents.eventType, "OrdnanceDestroyed")));
    expect(mateRows).toHaveLength(1);
    expect(mateRows[0]!.payload).toMatchObject({
      role: "corp",
      attackerPlayerId: attacker.playerId,
      attackerHandle: attackerRow!.handle,
      ownerPlayerId: owner.playerId,
      ownerHandle: ownerRow!.handle,
      units: 5,
      kind: "turrets",
    });
    expect(mateRows[0]!.payload).not.toHaveProperty("corpId");
  });

  it("a REPELLED attack destroys nothing, so no owner is told their field died", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 8 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));
    const attacker = await enroll(g, 4, 100_000);
    await db
      .update(ships)
      .set({ fighters: 100, torps: 0, shields: 400, hull: 400 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));

    const result = await attackOrdnance(db, { playerId: attacker.playerId, catalog: DEFAULT_ORDNANCE_CATALOG, rng: () => 1 });
    expect(result.won).toBe(false);
    const rows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, owner.playerId), eq(outboxEvents.eventType, "OrdnanceDestroyed")));
    expect(rows).toHaveLength(0);
    // …but the attacker's receipt still names whose field held them off.
    const [attacked] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.playerId, attacker.playerId), eq(outboxEvents.eventType, "OrdnanceAttacked")));
    expect(attacked!.payload).toMatchObject({ won: false, ownerPlayerId: owner.playerId });
  });

  it("a win reports zero losses (the ship walks away clean)", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "sentry_drones", quantity: 2 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));
    const attacker = await enroll(g, 4, 100_000);
    await db
      .update(ships)
      .set({ fighters: 800, torps: 200 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));
    const result = await attackOrdnance(db, { playerId: attacker.playerId, catalog: DEFAULT_ORDNANCE_CATALOG, rng: () => 0 });
    expect(result.won).toBe(true);
    expect(result.losses).toEqual({ fighters: 0, shields: 0, hullDamage: 0 });
  });
});

describe("ordnance.attackPreview (v2.0.13 — the confirm dialog's numbers)", () => {
  it("quotes the hostile field, both combat weights and the un-swung odds — and costs nothing", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 3 });
    await owner.caller.ordnance.deploy({ kind: "sentry_drones", quantity: 10 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));

    const attacker = await enroll(g, 4, 100_000);
    await db
      .update(ships)
      .set({ fighters: 500, torps: 100 })
      .where(and(eq(ships.playerId, attacker.playerId), eq(ships.active, true)));

    const preview = await attacker.caller.ordnance.attackPreview();
    expect(preview.hostileUnits).toBe(13);
    expect(preview.stacks).toEqual(
      expect.arrayContaining([
        { kind: "turrets", name: "Turrets", quantity: 3 },
        { kind: "sentry_drones", name: "Sentry Drones", quantity: 10 },
      ])
    );
    // fighters ×2 + torps ×5 = 1500; turrets 3×14 + drones 10×8 = 122.
    expect(preview.playerPower).toBe(1_500);
    expect(preview.ordnancePower).toBe(122);
    expect(preview.winChance).toBeCloseTo(1_500 / 1_622, 5); // the raw ratio, un-swung
    expect(preview.swing).toBe(DEFAULT_ORDNANCE_CATALOG.attackSwing);
    expect(preview.turnCost).toBe(1);
    expect(preview.canAttack).toBe(true);
    expect(preview.blockedReason).toBeNull();

    // Read-only: no turn was burned and nothing was destroyed.
    const [after] = await db.select().from(players).where(eq(players.id, attacker.playerId));
    expect(after!.turns).toBe(250);
    const stillThere = await db.select().from(deployables).where(eq(deployables.ownerPlayerId, owner.playerId));
    expect(stillThere).toHaveLength(2);
  });

  it("hides own and corp-mate stacks — a sector holding only friends reads as empty and blocked", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 3 });

    // Your own field.
    const ownPreview = await owner.caller.ordnance.attackPreview();
    expect(ownPreview.hostileUnits).toBe(0);
    expect(ownPreview.canAttack).toBe(false);
    expect(ownPreview.blockedReason).toContain("No hostile ordnance");

    // A corp-mate's field.
    const { corp } = await owner.caller.corps.create({ name: `Prev Corp ${randomUUID().slice(0, 4)}` });
    const mate = await enroll(g, 4, 100_000);
    await mate.caller.corps.join({ corpId: corp.id });
    const matePreview = await mate.caller.ordnance.attackPreview();
    expect(matePreview.hostileUnits).toBe(0);
    expect(matePreview.canAttack).toBe(false);
  });

  it("blocks (with the reason) when the turn tank is empty", async () => {
    const g = await ordnanceWorld();
    const owner = await enroll(g, 4, 1_000_000);
    await owner.caller.ordnance.deploy({ kind: "turrets", quantity: 3 });
    await db.update(players).set({ sectorNumber: 5 }).where(eq(players.id, owner.playerId));

    const attacker = await enroll(g, 4, 100_000);
    await db.update(players).set({ turns: 0 }).where(eq(players.id, attacker.playerId));
    const preview = await attacker.caller.ordnance.attackPreview();
    expect(preview.hostileUnits).toBe(3);
    expect(preview.canAttack).toBe(false);
    expect(preview.blockedReason).toContain("turn");
  });
});

describe("deploying EVERY catalog kind (v2.0.13 — the client hardcoded mines)", () => {
  it("places sentries, turrets, buoys and cloak fields, each consuming its own Supply item", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 4, 1_000_000);
    await db
      .update(players)
      .set({ inventory: { sentry_drone: 5, turret: 4, sensor_buoy: 3, cloak_field: 1 } })
      .where(eq(players.id, a.playerId));

    for (const [kind, itemKey, qty] of [
      ["sentry_drones", "sentry_drone", 5],
      ["turrets", "turret", 4],
      ["sensor_buoys", "sensor_buoy", 3],
      ["cloak_fields", "cloak_field", 1],
    ] as const) {
      const r = await a.caller.ordnance.deploy({ kind, quantity: qty });
      expect(r.deployed).toBe(qty);
      expect(r.remaining).toBe(0);
      const [row] = await db
        .select()
        .from(deployables)
        .where(and(eq(deployables.ownerPlayerId, a.playerId), eq(deployables.kind, kind)));
      expect(row!.quantity).toBe(qty);
      const [player] = await db.select().from(players).where(eq(players.id, a.playerId));
      expect((player!.inventory as Record<string, number>)[itemKey] ?? 0).toBe(0);
    }
    // Cloak fields carry an expiry (the only kind that does).
    const [cloak] = await db
      .select()
      .from(deployables)
      .where(and(eq(deployables.ownerPlayerId, a.playerId), eq(deployables.kind, "cloak_fields")));
    expect(cloak!.expiresAt).not.toBeNull();
  });

  it("each kind's own caps and gates report their own reason", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 4, 1_000_000);
    await db.update(players).set({ inventory: { turret: 50, cloak_field: 5 } }).where(eq(players.id, a.playerId));

    // Turret player cap is 8, not the mine cap of 50.
    await expect(a.caller.ordnance.deploy({ kind: "turrets", quantity: 9 })).rejects.toMatchObject({
      message: expect.stringContaining("Your cap for Turrets is 8"),
    });
    // Cloak-field SECTOR cap is 1.
    await expect(a.caller.ordnance.deploy({ kind: "cloak_fields", quantity: 2 })).rejects.toMatchObject({
      message: expect.stringContaining("Sector cap for Cloak Fields is 1"),
    });
    // The no-deploy zones apply to every kind, not just mines.
    await db.update(players).set({ sectorNumber: 3 }).where(eq(players.id, a.playerId)); // fed_space
    await expect(a.caller.ordnance.deploy({ kind: "turrets", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("protected space"),
    });
    await db.update(players).set({ sectorNumber: 2 }).where(eq(players.id, a.playerId)); // stardock
    await expect(a.caller.ordnance.deploy({ kind: "sensor_buoys", quantity: 1 })).rejects.toMatchObject({
      message: expect.stringContaining("Starport"),
    });
  });

  it("items.catalog names each deployable's ordnance kind — the client mirrors no key table", async () => {
    const g = await ordnanceWorld();
    const a = await enroll(g, 2, 100_000);
    const catalog = await a.caller.items.catalog();
    const byKind = Object.fromEntries(
      catalog.filter((i) => i.ordnanceKind).map((i) => [i.ordnanceKind, i.key])
    );
    expect(byKind).toMatchObject({
      mines: "proximity_mine",
      sentry_drones: "sentry_drone",
      turrets: "turret",
      sensor_buoys: "sensor_buoy",
    });
    // Cloak fields are retired (2026-11-12): held ones still deploy, none are sold.
    expect(byKind.cloak_fields).toBeUndefined();
    // Non-deployables say so rather than guessing.
    expect(catalog.find((i) => i.key === "limpet_tracker")?.ordnanceKind).toBeNull();
    // Every deployable is sold by the SAME service the shop renders.
    for (const key of Object.values(byKind)) {
      expect(catalog.find((i) => i.key === key)?.requiresService).toBe("supplies");
    }
  });
});
