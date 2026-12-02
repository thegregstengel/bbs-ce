/**
 * The first hour (#345 / #427) — read side for the Captain's Log and the
 * guided first trade run. Read-only: nothing here writes.
 *
 * Both answers come from the season's own config and live market state, via
 * the same helpers the write paths use (gate levels from `progression`,
 * prices through `effectiveUnitPrices` + `priceModifiersFor`, tax through
 * `taxRateFor`), so the card can never promise what the game won't do.
 */
import { and, eq, gte, inArray } from "drizzle-orm";
import { portStock, ports, sectorLinks, sectorVisits, shipCargo, ships, xpDaily, type Db } from "@bbs/db";
import {
  ROUTE_HINT_MAX_HOPS,
  commodityVolumes,
  dockingDeniedBy,
  effectiveHoldsOf,
  effectiveUnitPrices,
  firstTradeRunPending,
  legendUnlockLadder,
  levelForXp,
  paragonProgress,
  planTradeRoute,
  routeProfitPerTurn,
  taxRateFor,
  traderTaxReduction,
  unlockLadder,
  xpForLevel,
  xpPaceFromHistory,
  PACE_WINDOW_DAYS,
  type Adjacency,
  type RoutePort,
  type TradeRouteHint,
  type UnlockStep,
  type XpPace,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import {
  getFactionConfig,
  getMarketCatalog,
  getProgressionConfig,
  getRolesConfig,
  getShipCatalog,
  getSmugglingConfig,
} from "./config.js";
import { priceModifiersFor } from "./trade.js";

/** How many locked gates the card shows. */
export const NEXT_UNLOCKS_COUNT = 3;

/** #377: the Legend section shows from this many levels below the cap (and always once a Legend). */
export const LEGEND_SECTION_LEVELS_BELOW_CAP = 10;

export interface LegendSectionView {
  show: boolean;
  rank: number;
  xpIntoRank: number;
  xpStep: number;
  unlocks: Array<{
    key: string;
    minLegend: number;
    kind: "content" | "cosmetic";
    title: string;
    detail: string;
    unlocked: boolean;
    xpRequired: number;
    xpToGo: number;
    daysAtPace: number | null;
  }>;
}

export interface NextUnlocksView {
  level: number;
  xp: number;
  maxLevel: number | null;
  levelXp: number;
  nextLevelXp: number | null;
  pace: XpPace;
  next: UnlockStep[];
  ladder: UnlockStep[];
  /** #377 — absent on an uncapped curve (no Legend there). */
  legend?: LegendSectionView;
}

export async function nextUnlocksFor(db: Db, player: PlayerRow, now = new Date()): Promise<NextUnlocksView> {
  const config = await getProgressionConfig(db, player.galaxyId);
  const since = new Date(now.getTime() - (PACE_WINDOW_DAYS + 1) * 86_400_000).toISOString().slice(0, 10);
  const rows = await db
    .select({ day: xpDaily.day, gained: xpDaily.gained })
    .from(xpDaily)
    .where(and(eq(xpDaily.galaxyId, player.galaxyId), eq(xpDaily.playerId, player.id), gte(xpDaily.day, since)));
  const pace = xpPaceFromHistory({
    daily: rows.map((r) => ({ day: String(r.day), gained: Number(r.gained) })),
    joinedAt: player.joinedAt,
    now,
    referenceXpPerDay: config.referenceXpPerDay,
  });
  const ladder = unlockLadder(config, player.xp, pace.xpPerDay);
  // Level off the XP and the season's curve — the same derivation every gate check uses.
  const level = levelForXp(player.xp, config.curve);
  const atCap = config.curve.maxLevel !== null && level >= config.curve.maxLevel;
  const cap = config.curve.maxLevel;
  let legend: LegendSectionView | undefined;
  if (cap !== null) {
    const progress = paragonProgress(player.xp, config);
    legend = {
      show: progress.rank > 0 || level >= cap - LEGEND_SECTION_LEVELS_BELOW_CAP,
      rank: progress.rank,
      xpIntoRank: progress.xpIntoRank,
      xpStep: progress.xpStep,
      // Capped curve → every xp figure is a number (null only when uncapped).
      unlocks: legendUnlockLadder(player.xp, config, pace.xpPerDay).map((u) => ({
        key: u.key,
        minLegend: u.minLegend,
        kind: u.kind,
        title: u.title,
        detail: u.detail,
        unlocked: u.unlocked,
        xpRequired: u.xpRequired ?? 0,
        xpToGo: u.xpToGo ?? 0,
        daysAtPace: u.daysAtPace,
      })),
    };
  }
  return {
    level,
    xp: player.xp,
    maxLevel: config.curve.maxLevel,
    levelXp: xpForLevel(level, config.curve),
    nextLevelXp: atCap ? null : xpForLevel(level + 1, config.curve),
    pace,
    next: ladder.filter((s) => !s.unlocked).slice(0, NEXT_UNLOCKS_COUNT),
    ladder,
    ...(legend ? { legend } : {}),
  };
}

/**
 * The sector graph around the player, one query per ring (the scanner's
 * pattern), plus the rim's out-links so paths inside the ball are exact.
 *
 * `visitedBy` (#502): walk only sectors that captain has visited (the start
 * always counts) — links into unvisited sectors are dropped, so neither a
 * path nor a port quote can come from a sector they've never seen.
 */
async function adjacencyAround(
  db: Db,
  galaxyId: string,
  from: number,
  maxHops: number,
  visitedBy?: string
): Promise<{ adjacency: Adjacency; reach: Set<number> }> {
  const adjacency: Adjacency = new Map();
  const reach = new Set<number>([from]);
  let frontier = [from];
  for (let d = 0; d <= maxHops && frontier.length > 0; d++) {
    let links = await db
      .select({ fromSector: sectorLinks.fromSector, toSector: sectorLinks.toSector })
      .from(sectorLinks)
      .where(and(eq(sectorLinks.galaxyId, galaxyId), inArray(sectorLinks.fromSector, frontier)));
    if (visitedBy !== undefined && links.length > 0) {
      const targets = [...new Set(links.map((l) => l.toSector))];
      const seen = await db
        .select({ sectorNumber: sectorVisits.sectorNumber })
        .from(sectorVisits)
        .where(and(eq(sectorVisits.playerId, visitedBy), inArray(sectorVisits.sectorNumber, targets)));
      const known = new Set(seen.map((v) => v.sectorNumber));
      known.add(from);
      links = links.filter((l) => known.has(l.toSector));
    }
    for (const l of links) {
      const out = adjacency.get(l.fromSector);
      if (out) out.push(l.toSector);
      else adjacency.set(l.fromSector, [l.toSector]);
    }
    if (d === maxHops) break;
    frontier = [...new Set(links.map((l) => l.toSector))].filter((n) => !reach.has(n));
    for (const n of frontier) reach.add(n);
  }
  return { adjacency, reach };
}

/** Everything planTradeRoute needs about the captain's surroundings — shared by the hint and the hull projection. */
interface RouteContext {
  adjacency: Adjacency;
  ports: RoutePort[];
  volumes: Record<string, number>;
  /** Effective holds of the active ship. */
  capacity: number;
  /** Volume already aboard. */
  used: number;
  cargo: Array<{ commodity: string; units: number; avgCost: number; contraband: boolean }>;
}

async function routeContextFor(db: Db, player: PlayerRow, opts: { visitedOnly?: boolean } = {}): Promise<RouteContext | null> {
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  if (!ship || ship.landedOnPlanet) return null;

  const [catalog, factions, roles, shipCatalog, smuggling] = await Promise.all([
    getMarketCatalog(db, player.galaxyId),
    getFactionConfig(db, player.galaxyId),
    getRolesConfig(db, player.galaxyId),
    getShipCatalog(db, player.galaxyId),
    getSmugglingConfig(db, player.galaxyId),
  ]);
  const { adjacency, reach } = await adjacencyAround(
    db,
    player.galaxyId,
    player.sectorNumber,
    ROUTE_HINT_MAX_HOPS,
    opts.visitedOnly ? player.id : undefined
  );

  const portRows = await db
    .select()
    .from(ports)
    .where(and(eq(ports.galaxyId, player.galaxyId), inArray(ports.sectorNumber, [...reach]), eq(ports.destroyed, false)));
  const archetypes = new Map(catalog.archetypes.map((a) => [a.key, a]));
  const tradable = portRows.filter((p) => {
    const a = archetypes.get(p.archetype);
    return (
      !!a &&
      !a.underworld &&
      a.services.includes("trading") &&
      !!catalog.taxTable[p.archetype] &&
      // A capital that would refuse this captain at the dock is no route.
      !dockingDeniedBy(player.alignment, p.archetype, factions)
    );
  });
  if (tradable.length === 0) return null;

  const stockRows = await db.select().from(portStock).where(inArray(portStock.portId, tradable.map((p) => p.id)));
  const reduction = traderTaxReduction(roles, player.stats as Record<string, number>);
  const routePorts: RoutePort[] = tradable.map((port) => {
    const archetype = archetypes.get(port.archetype)!;
    const modifiers = priceModifiersFor(player, port.archetype, factions, catalog.tuning);
    return {
      portId: port.id,
      name: port.name,
      archetype: port.archetype,
      sectorNumber: port.sectorNumber,
      taxRate: taxRateFor(catalog.taxTable[port.archetype]!, reduction),
      feePct: catalog.tuning.portFeePct,
      quotes: stockRows
        .filter((r) => r.portId === port.id)
        .map((row) => {
          const prices = effectiveUnitPrices(row, archetype.pressureEligible ? row.pressure : 0, modifiers, catalog.tuning);
          return {
            commodity: row.commodity,
            sells: row.sells,
            stock: row.stock,
            buyPrice: prices.buy,
            sellPrice: prices.sell,
            // #490: lots price through lotUnitPrice — the hint promises what the trade charges.
            lot: { row, pressureEligible: archetype.pressureEligible, modifiers, tuning: catalog.tuning },
          };
        }),
    };
  });

  const cargo = await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
  const volumes = commodityVolumes(catalog, smuggling.contraband);
  const used = cargo.reduce((sum, lot) => sum + lot.units * (volumes[lot.commodity] ?? 1), 0);
  const capacity = effectiveHoldsOf(shipCatalog.classes.find((c) => c.key === ship.classKey), ship);

  return { adjacency, ports: routePorts, volumes, capacity, used, cargo };
}

/**
 * One suggested trade run for this captain (#427's guided first loop), or
 * null when nothing within {@link ROUTE_HINT_MAX_HOPS} jumps turns a profit.
 *
 * Underworld ports are left out on purpose: a first run should not walk a
 * new captain into a black market. Tax is the archetype's base rate with
 * the captain's own trader-role cut — a corp-held port's levy can differ,
 * which is one reason the card says "est.".
 *
 * #502: it is a FIRST-run guide, not a free market scanner — null once the
 * captain has banked a profitable sale (`firstTradeRunPending`, the card's
 * own predicate), and the search walks only sectors they have visited.
 */
export async function tradeRouteHintFor(db: Db, player: PlayerRow): Promise<TradeRouteHint | null> {
  if (!firstTradeRunPending(player.stats as { profitableSells?: number } | null)) return null;
  const ctx = await routeContextFor(db, player, { visitedOnly: true });
  if (!ctx) return null;
  return planTradeRoute({
    adjacency: ctx.adjacency,
    from: player.sectorNumber,
    ports: ctx.ports,
    freeVolume: Math.max(0, ctx.capacity - ctx.used),
    credits: player.credits,
    volumes: ctx.volumes,
    cargo: ctx.cargo.filter((l) => !l.contraband).map((l) => ({ commodity: l.commodity, units: l.units, avgCost: l.avgCost })),
  });
}

/** #353: what a hull's holds would earn on the best run near here, vs the active ship. */
export interface HoldsRouteValue {
  holds: number;
  holdsDelta: number;
  /** Est. profit per turn of the best fresh run within reach with these holds empty (0 = none). */
  creditsPerTurn: number;
  creditsPerTurnDelta: number;
}

/**
 * #353 "+70 holds ≈ +X credits/turn on your route": runs the guided-run
 * planner (planTradeRoute — the same estimate the route card shows) once per
 * distinct hold count with EMPTY holds, so the only thing that differs is
 * capacity. Credits are not the limit here (the question is what the hull is
 * worth once you can fill it); port stock still is. Null when there is no
 * route context (no active ship, landed, nothing tradable in reach).
 */
export async function holdsRouteValues(db: Db, player: PlayerRow, holdsByKey: Map<string, number>): Promise<Map<string, HoldsRouteValue> | null> {
  const ctx = await routeContextFor(db, player);
  if (!ctx) return null;
  const memo = new Map<number, number>();
  const perTurn = (holds: number): number => {
    const hit = memo.get(holds);
    if (hit !== undefined) return hit;
    const hint = planTradeRoute({
      adjacency: ctx.adjacency,
      from: player.sectorNumber,
      ports: ctx.ports,
      freeVolume: holds,
      credits: Number.MAX_SAFE_INTEGER,
      volumes: ctx.volumes,
      cargo: [],
    });
    const value = hint ? Math.round(routeProfitPerTurn(hint)) : 0;
    memo.set(holds, value);
    return value;
  };
  const base = perTurn(ctx.capacity);
  const out = new Map<string, HoldsRouteValue>();
  for (const [key, holds] of holdsByKey) {
    const creditsPerTurn = perTurn(holds);
    out.set(key, { holds, holdsDelta: holds - ctx.capacity, creditsPerTurn, creditsPerTurnDelta: creditsPerTurn - base });
  }
  return out;
}
