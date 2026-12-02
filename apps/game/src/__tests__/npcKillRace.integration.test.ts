/**
 * Concurrency + credit-arithmetic regressions in the combat settlement
 * (open-items #8 and #9), over real Postgres.
 *
 * #8 — NPC kill row-lock. Two captains firing on the same named NPC both read
 * `alive: true` off an unlocked snapshot, both settled the kill, and the
 * roster paid its head money twice while minting two copies of a "unique"
 * Bane. (`grantInsignia` de-dupes per PLAYER, which is no help at all when the
 * two killers are different players.) `lockNpc` takes the row's write lock
 * inside the transaction; the loser wakes to a corpse.
 *
 * #9 — credits written as SQL deltas, never as re-stated snapshots. The old
 * `attacker.player.credits + …` used the value read at the TOP of the
 * transaction, so any credit movement that landed in between was silently
 * reverted by the final write. That was not merely theoretical: combat's own
 * `collectBountiesOnWin` starts with `sweepExpired`, which refunds expired
 * player-posted bounties with a delta — and the snapshot write then ate the
 * refund. Same shape that made `fleet.strike` mintable.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  bounties,
  createDb,
  galaxies,
  npcs,
  outboxEvents,
  playerInsignia,
  players,
  seasons,
  sectors,
  seedMarketConfig,
  seedProgressionConfig,
  seedShipCatalog,
  ships,
  type Db,
} from "@bbs/db";
import { DEFAULT_BOUNTY_CONFIG } from "@bbs/domain";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";
import { initiateCombat } from "../repos/combat.js";
import { getMarketCatalog, getShipCatalog } from "../repos/config.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

/** One PvP-legal middle sector; encounters off so nothing spawns under us. */
async function raceWorld() {
  const id = `npcrace-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({
    id,
    name: id,
    status: "active",
    sectorCount: 1,
    seed: "s",
    pvpEnabled: true,
    config: { combat: { npcEncounterRate: 0 } },
  });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([
    { galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const, territory: "unincorporated" as const },
  ]);
  return id;
}

async function enroll(galaxyId: string, opts: { credits?: number } = {}) {
  const uid = `npcrace-uid-${randomUUID().slice(0, 12)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Rce ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  if (opts.credits !== undefined) {
    await db.update(players).set({ credits: opts.credits }).where(eq(players.id, player.id));
  }
  return { uid, caller, playerId: player.id, handle: player.handle };
}

/** Overwhelming force, so "did they win?" is never the variable under test. */
async function armShip(playerId: string, stats: { fighters?: number; shields?: number; torps?: number; hull?: number }) {
  const [ship] = await db.select().from(ships).where(and(eq(ships.playerId, playerId), eq(ships.active, true)));
  await db.update(ships).set(stats).where(eq(ships.id, ship!.id));
  return ship!.id;
}

async function creditsOf(playerId: string): Promise<number> {
  const [row] = await db.select({ credits: players.credits }).from(players).where(eq(players.id, playerId));
  return row!.credits;
}

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "npcrace-tests");
  await seedShipCatalog(db, "npcrace-tests");
  await seedProgressionConfig(db, "npcrace-tests");
});

describe("open-items #8 — the named NPC dies exactly once", () => {
  it("two concurrent kills of the same named NPC pay ONE bounty and mint ONE Bane", async () => {
    const g = await raceWorld();
    const a = await enroll(g, { credits: 0 });
    const b = await enroll(g, { credits: 0 });
    await armShip(a.playerId, { fighters: 400, shields: 400, torps: 40 });
    await armShip(b.playerId, { fighters: 400, shields: 400, torps: 40 });

    const HEAD_MONEY = 25_000;
    const [npc] = await db
      .insert(npcs)
      .values({
        galaxyId: g,
        name: `Grim Tally ${randomUUID().slice(0, 4)}`,
        npcType: "PIRATE",
        tier: 1,
        sectorNumber: 0,
        // A husk: both captains win outright, so the race is the only variable.
        stats: { fighters: 0, shields: 0, torps: 0, basePower: 0, escape: 0 },
        bounty: HEAD_MONEY,
        named: true,
        title: "the Butcher",
      })
      .returning();

    const [shipCatalog, market] = await Promise.all([getShipCatalog(db, g), getMarketCatalog(db, g)]);
    const fire = (playerId: string) =>
      initiateCombat(db, {
        playerId,
        target: { kind: "npc" as const, npcId: npc!.id },
        allowRetreat: false,
        shipCatalog,
        market,
        bounty: DEFAULT_BOUNTY_CONFIG,
        seed: 11,
      });

    // Both barrels at once. Without the row lock BOTH transactions read
    // `alive: true` and BOTH settled.
    const results = await Promise.allSettled([fire(a.playerId), fire(b.playerId)]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    // The loser is told the truth, not handed a second corpse.
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({ code: "NO_SUCH_TARGET" });

    // The roster row: dead once, attributed to exactly one captain.
    const [dead] = await db.select().from(npcs).where(eq(npcs.id, npc!.id));
    expect(dead!.alive).toBe(false);
    expect([a.playerId, b.playerId]).toContain(dead!.killedByPlayerId);
    const winnerId = dead!.killedByPlayerId!;
    const loserId = winnerId === a.playerId ? b.playerId : a.playerId;

    // ONE Bane in the whole galaxy, on the winner.
    const banes = await db
      .select()
      .from(playerInsignia)
      .where(eq(playerInsignia.insigniaKey, `npc_bane:${npc!.id}`));
    expect(banes).toHaveLength(1);
    expect(banes[0]!.playerId).toBe(winnerId);

    // ONE payout. Both started at 0; the head money is system-minted, so the
    // winner's wallet is the bounty plus whatever loot the husk carried, and
    // the loser's transaction rolled back to nothing.
    const outcome = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof initiateCombat>>>).value;
    expect(await creditsOf(winnerId)).toBe(HEAD_MONEY + outcome.lootCredits);
    expect(await creditsOf(loserId)).toBe(0);

    // ONE public feed event.
    const feed = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "NamedNpcDefeated")));
    expect(feed).toHaveLength(1);
  });
});

describe("open-items #9 — combat credits are SQL deltas", () => {
  it("an expired-bounty refund that lands mid-transaction survives the settlement write", async () => {
    const g = await raceWorld();
    const a = await enroll(g, { credits: 10_000 });
    const b = await enroll(g, { credits: 8_000 });
    const victim = await enroll(g, { credits: 1_000 });
    await armShip(a.playerId, { fighters: 400, shields: 400, torps: 40 });
    await armShip(b.playerId, { fighters: 1, shields: 0, torps: 0 });

    // A posted a bounty on `victim` that has since lapsed. `sweepExpired` runs
    // FIRST inside collectBountiesOnWin — i.e. inside A's combat transaction,
    // after A's player row was read — and refunds A with a delta.
    const REFUND = 4_000;
    await db.insert(bounties).values({
      galaxyId: g,
      targetPlayerId: victim.playerId,
      source: "player",
      postedByPlayerId: a.playerId,
      amount: REFUND,
      status: "active",
      expiresAt: new Date(Date.now() - 60_000),
    });

    const before = await creditsOf(a.playerId);
    const beforeDefender = await creditsOf(b.playerId);
    const [shipCatalog, market] = await Promise.all([getShipCatalog(db, g), getMarketCatalog(db, g)]);

    let outcome: Awaited<ReturnType<typeof initiateCombat>> | null = null;
    for (let seed = 1; seed <= 60 && !outcome; seed++) {
      const candidate = await initiateCombat(db, {
        playerId: a.playerId,
        target: { kind: "player" as const, playerId: b.playerId },
        allowRetreat: false,
        shipCatalog,
        market,
        bounty: DEFAULT_BOUNTY_CONFIG,
        seed,
      });
      if (candidate.result.winner === "attacker") outcome = candidate;
      // A loss stamps immunity; this arming makes one practically impossible.
    }
    expect(outcome).not.toBeNull();

    // The bounty swept.
    const [swept] = await db.select().from(bounties).where(eq(bounties.postedByPlayerId, a.playerId));
    expect(swept!.status).toBe("expired");

    // THE ASSERTION: refund + loot, both. Under the old snapshot write the
    // final `attacker.player.credits + loot` re-stated the pre-transaction
    // number and the 4,000 refund vanished.
    expect(await creditsOf(a.playerId)).toBe(before + REFUND + outcome!.lootCredits);

    // Zero-sum on the other side, and the defender's row is a delta too.
    expect(await creditsOf(b.playerId)).toBe(beforeDefender - outcome!.lootCredits);
  });

  it("an NPC win credits exactly loot + head money, and moves no other wallet", async () => {
    const g = await raceWorld();
    const a = await enroll(g, { credits: 500 });
    const bystander = await enroll(g, { credits: 777 });
    await armShip(a.playerId, { fighters: 400, shields: 400, torps: 40 });

    const HEAD_MONEY = 9_000;
    const [npc] = await db
      .insert(npcs)
      .values({
        galaxyId: g,
        name: `Blackline ${randomUUID().slice(0, 4)}`,
        npcType: "PIRATE",
        tier: 1,
        sectorNumber: 0,
        stats: { fighters: 0, shields: 0, torps: 0, basePower: 0, escape: 0 },
        bounty: HEAD_MONEY,
        named: true,
      })
      .returning();

    const [shipCatalog, market] = await Promise.all([getShipCatalog(db, g), getMarketCatalog(db, g)]);
    const outcome = await initiateCombat(db, {
      playerId: a.playerId,
      target: { kind: "npc" as const, npcId: npc!.id },
      allowRetreat: false,
      shipCatalog,
      market,
      bounty: DEFAULT_BOUNTY_CONFIG,
      seed: 3,
    });
    expect(outcome.result.winner).toBe("attacker");

    // NPC loot is system-minted; nobody else pays for it.
    expect(await creditsOf(a.playerId)).toBe(500 + HEAD_MONEY + outcome.lootCredits);
    expect(await creditsOf(bystander.playerId)).toBe(777);
  });
});
