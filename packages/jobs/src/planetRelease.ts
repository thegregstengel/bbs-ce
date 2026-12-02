/**
 * THE planet release — one copy of "this captain's planets go back to the
 * wild", shared by the mid-season leave (seasonEnd.ts leaveSeason) and the
 * console's season-state reset (apps/game repos/players.ts). The two paths
 * used to diverge: only the reset released planets, so a captain who left
 * mid-season kept every deed on a row whose owner could never act again.
 *
 * Planets are WORLD rows, not player docs (v1 deleted them) — they are
 * released intact-but-unowned (population survives) so the sector still has
 * a planet to claim. Everything that described the old HOLDER goes:
 * structures, storage (+ its cost basis), vaults, starbase status, the
 * trading post, the corp ship pool keyed to the planet, and any ship still
 * parked on it (launched into the sector, like capturePlanet does — a
 * wild planet shields nobody).
 *
 * Caller holds the player row lock; this locks the planet rows after it
 * (the established player → planet order).
 */
import { eq, inArray } from "drizzle-orm";
import { planets, pooledShips, ships, tradingPosts, type Db } from "@bbs/db";
import { recordCreditFlow } from "./credit-ledger.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface PlanetReleaseResult {
  planetIds: string[];
  postsRazed: number;
  pooledShipsDeleted: number;
  shipsLaunched: number;
}

export async function releasePlayerPlanets(tx: Tx, playerId: string): Promise<PlanetReleaseResult> {
  const owned = await tx
    .select({ id: planets.id, galaxyId: planets.galaxyId, vaultCredits: planets.vaultCredits })
    .from(planets)
    .where(eq(planets.ownerPlayerId, playerId))
    .for("update");
  const planetIds = owned.map((p) => p.id);
  if (planetIds.length === 0) return { planetIds, postsRazed: 0, pooledShipsDeleted: 0, shipsLaunched: 0 };

  const razed = await tx
    .delete(tradingPosts)
    .where(inArray(tradingPosts.planetId, planetIds))
    .returning({ id: tradingPosts.id, accruedCredits: tradingPosts.accruedCredits });
  // Ledger (#332): vault credits and uncollected tills go back to the wild with the deed.
  await recordCreditFlow(tx, {
    galaxyId: owned[0]!.galaxyId,
    category: "asset_forfeit",
    amount: owned.reduce((s, p) => s + p.vaultCredits, 0) + razed.reduce((s, p) => s + p.accruedCredits, 0),
  });
  const pooled = await tx.delete(pooledShips).where(inArray(pooledShips.planetId, planetIds)).returning({ id: pooledShips.id });
  const launched = await tx
    .update(ships)
    .set({ landedOnPlanet: null })
    .where(inArray(ships.landedOnPlanet, planetIds))
    .returning({ id: ships.id });

  await tx
    .update(planets)
    .set({
      ownerPlayerId: null,
      claimedAt: null,
      // Back to the wild: the acquisition provenance describes a CURRENT
      // holder, and there isn't one. The permanent record is the outbox
      // event + game_log, not this row.
      acquiredAt: null,
      acquiredFromPlayerId: null,
      acquiredVia: null,
      truceUntil: null,
      isStarbase: false,
      garrison: 0,
      armoryTorps: 0,
      structures: {},
      storage: {},
      storageCost: {},
      dailyOutput: {},
      productionReady: false,
      vaultCredits: 0,
      vaultItems: {},
    })
    .where(inArray(planets.id, planetIds));

  return { planetIds, postsRazed: razed.length, pooledShipsDeleted: pooled.length, shipsLaunched: launched.length };
}
