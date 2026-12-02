/**
 * Federation tow on turn renewal (#601): when a cycle boundary materializes
 * (`shouldReset`), a Paragon sitting in Fed territory is relocated to the
 * nearest non-Fed sector. Called from every regen materializer —
 * `resetTurnsIfDue`, `spendTurns`, `buyProvisions`.
 *
 * Does NOT open SAFE_TERRITORY. Does NOT run mines/NPC entry hooks (escort
 * tow, not a hop). Side effects mirror a forced move: launch, drop cloak,
 * visit + chart, presence dirty, private outbox.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { outboxEvents, players, presenceSessions, sectorLinks, sectors, sectorVisits, ships, type Db } from "@bbs/db";
import { pickAdjacentFedTowDestination, shouldFedTow } from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { getFactionConfig } from "./config.js";
import { recordChartArrival } from "./chart.js";
import { notifyPresenceDirty } from "../live.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface FedTowResult {
  /** Null when the captain was not eligible or no non-Fed destination exists. */
  towed: { fromSector: number; toSector: number } | null;
  /** Fields to merge into the caller's player UPDATE (sector only when towed). */
  fields: Partial<Pick<PlayerRow, "sectorNumber" | "cloakedUntil">>;
}

const NO_TOW: FedTowResult = { towed: null, fields: {} };

/**
 * BFS from `fromSector` for the nearest non-federation sector. Prefers
 * adjacent (stable lowest number); expands by hop distance, then sector
 * number. Returns null on a degenerate all-Fed component.
 */
async function findNonFedDestination(tx: Tx, galaxyId: string, fromSector: number): Promise<number | null> {
  const [here] = await tx
    .select({ territory: sectors.territory })
    .from(sectors)
    .where(and(eq(sectors.galaxyId, galaxyId), eq(sectors.number, fromSector)))
    .limit(1);
  if (!here || here.territory !== "federation") return null;

  const adjLinks = await tx
    .select({ toSector: sectorLinks.toSector })
    .from(sectorLinks)
    .where(and(eq(sectorLinks.galaxyId, galaxyId), eq(sectorLinks.fromSector, fromSector)));
  if (adjLinks.length > 0) {
    const adjNums = adjLinks.map((l) => l.toSector);
    const adjSectors = await tx
      .select({ number: sectors.number, territory: sectors.territory })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, galaxyId), inArray(sectors.number, adjNums)));
    const adjacent = pickAdjacentFedTowDestination(adjSectors);
    if (adjacent !== null) return adjacent;
  }

  // BFS: hop distance, then lowest sector number.
  const visited = new Set<number>([fromSector]);
  let frontier = [fromSector];
  while (frontier.length > 0) {
    const links = await tx
      .select({ fromSector: sectorLinks.fromSector, toSector: sectorLinks.toSector })
      .from(sectorLinks)
      .where(and(eq(sectorLinks.galaxyId, galaxyId), inArray(sectorLinks.fromSector, frontier)));
    const nextNums = [...new Set(links.map((l) => l.toSector).filter((n) => !visited.has(n)))].sort((a, b) => a - b);
    if (nextNums.length === 0) break;
    const nextSectors = await tx
      .select({ number: sectors.number, territory: sectors.territory })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, galaxyId), inArray(sectors.number, nextNums)));
    const byNum = new Map(nextSectors.map((s) => [s.number, s.territory]));
    for (const n of nextNums) {
      visited.add(n);
      if (byNum.get(n) !== "federation") return n;
    }
    frontier = nextNums;
  }
  return null;
}

/**
 * Apply the Fed tow if this captain is due. Caller must already know a turn
 * boundary is materializing (`shouldReset`). Idempotent when not eligible.
 *
 * Writes cloak clear + landed clear immediately; returns `sectorNumber` for
 * the caller's player UPDATE so it stays one row write with the turns patch.
 * Presence / visit / chart / outbox run here.
 */
export async function applyFedTowOnRegen(tx: Tx, player: PlayerRow, now: Date): Promise<FedTowResult> {
  const factions = await getFactionConfig(tx as never, player.galaxyId, now);
  const [sector] = await tx
    .select({ territory: sectors.territory })
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, player.sectorNumber)))
    .limit(1);
  if (!sector || !shouldFedTow({ alignment: player.alignment, territory: sector.territory }, factions)) {
    return NO_TOW;
  }

  const toSector = await findNonFedDestination(tx, player.galaxyId, player.sectorNumber);
  if (toSector === null) return NO_TOW;

  const fromSector = player.sectorNumber;

  // Forced relocation: sector + cloak in one write; leave any planet (same as move/warp).
  await tx
    .update(players)
    .set({ sectorNumber: toSector, cloakedUntil: null })
    .where(eq(players.id, player.id));
  await tx.update(ships).set({ landedOnPlanet: null }).where(and(eq(ships.playerId, player.id), eq(ships.active, true)));

  // Visit without exploration XP — the Federation escorted you; you did not explore.
  await tx
    .insert(sectorVisits)
    .values({ playerId: player.id, sectorNumber: toSector, firstVisitedAt: now, lastVisitedAt: now })
    .onConflictDoUpdate({
      target: [sectorVisits.playerId, sectorVisits.sectorNumber],
      set: { lastVisitedAt: now, visitCount: sql`${sectorVisits.visitCount} + 1` },
    });

  await recordChartArrival(tx, {
    playerId: player.id,
    galaxyId: player.galaxyId,
    sectorNumber: toSector,
    now,
    source: "fedTow",
  });

  await tx.insert(outboxEvents).values({
    galaxyId: player.galaxyId,
    playerId: player.id,
    eventType: "TowedFromFederation",
    payload: { fromSector, toSector, alignment: player.alignment },
  });

  // Presence: cloak already cleared above; ping both sectors when online.
  const [session] = await tx
    .select({ playerId: presenceSessions.playerId })
    .from(presenceSessions)
    .where(eq(presenceSessions.playerId, player.id))
    .limit(1);
  if (session) {
    await notifyPresenceDirty(tx, { galaxyId: player.galaxyId, sectorNumber: fromSector });
    await notifyPresenceDirty(tx, { galaxyId: player.galaxyId, sectorNumber: toSector });
  }

  return {
    towed: { fromSector, toSector },
    fields: { sectorNumber: toSector, cloakedUntil: null },
  };
}
