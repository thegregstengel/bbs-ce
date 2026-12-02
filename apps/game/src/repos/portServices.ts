/**
 * Port services — provisions (the turn faucet), intel (paid exploration),
 * and the PRICE BOARD (the Merchant Exchange's trader's-tavern: live prices
 * for every port in space you've charted — walkthrough items 12/21).
 * v1: provisions at agri ports, 800cr/turn, max 5 per 4h cycle; intel at
 * taverns/research ports reveals nearby space without the flying.
 */
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { landmarks, outboxEvents, planets, players, ports, portStock, sectorVisits, sectors, wormholes, type Db } from "@bbs/db";
import {
  effectiveUnitPrices,
  getCycleBoundary,
  provisionQuote,
  provisionUnitPrice,
  stackImmunity,
  type DefenseContractConfig,
  type MarketCatalog,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { getFactionConfig } from "./config.js";
import { turnStateFor } from "./turns.js";
import { applyFedTowOnRegen } from "./fedTow.js";
import { chartQuotesOf, priceModifiersFor } from "./trade.js";
import { assertDockedForMutation, assertDockedForQuery } from "./docking.js";
import { recordChartPrices, recordChartSightings } from "./chart.js";
import { recordCreditFlow } from "@bbs/jobs";

// Provisions knobs live on the `turn_costs` config (progression spec §5:
// provisionRate 800cr base, × provisionPriceGrowth per turn within a cycle,
// provisionMaxPerCycle 20 — #369) — buyProvisions reads them.
export const INTEL = { cost: 2_000, sectorsRevealed: 5 } as const;
/** Response cap: the nearest N visited ports make the board. */
export const PRICE_BOARD = { maxPorts: 200 } as const;

export class PortServiceError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_SERVICE"
      | "INSUFFICIENT_CREDITS"
      | "CYCLE_LIMIT"
      | "TANK_FULL"
      | "NOTHING_TO_REVEAL"
      | "NO_SUCH_SECTOR"
      | "ALREADY_CHARTED"
      | "NOT_IMMUNE"
      | "PRICE_CHANGED",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * THE port-service gate: a live port in the player's sector whose archetype
 * operates the service. `message` overrides the canned line when a service
 * owes the player an explanation (banking does).
 */
export async function requireService(
  tx: Tx | Db,
  player: Pick<PlayerRow, "galaxyId" | "sectorNumber">,
  archetypes: string[],
  label: string,
  message?: string
): Promise<void> {
  const rows = await tx
    .select({ archetype: ports.archetype })
    .from(ports)
    .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
  if (!rows.some((p) => archetypes.includes(p.archetype))) {
    throw new PortServiceError("NO_SERVICE", message ?? `No ${label} service in this sector`);
  }
}

/** Which archetypes operate a service in THIS galaxy's catalog (never hardcoded keys). */
export function archetypesWithService(market: MarketCatalog, service: string): string[] {
  return market.archetypes.filter((a) => a.services.includes(service)).map((a) => a.key);
}

/** Buy turns with credits — rationed per TURN cycle (turn_costs.cycleLengthHours), capped at the player's own maxTurns (the bank cap in accrue mode). */
export async function buyProvisions(
  db: Db,
  input: { playerId: string; turns: number; suppliesArchetypes: string[]; maxCost?: number | undefined; now?: Date }
): Promise<{ player: PlayerRow; cost: number; turnsGranted: number; boughtThisCycle: number; nextPrice: number }> {
  const now = input.now ?? new Date();
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new PortServiceError("NOT_IN_GALAXY", "Not in an active season");
    await requireService(tx, player, input.suppliesArchetypes, "supplies");

    // Turn-economy knobs (progression spec §5): rate + ration are season config.
    const { config: turnCosts, state: tank } = await turnStateFor(tx, player, now);
    const { provisionMaxPerCycle, cycleLengthHours } = turnCosts;
    const { currentBoundary } = getCycleBoundary(now, cycleLengthHours);
    // Price against the tank the player is ALREADY OWED, never the stale row
    // (`tank` above folds in any refill/bank grant due since the last boundary).
    // A grant leaves `last_turn_reset` alone, so the pending refill still
    // fires on the next request and wipes whatever was bought — a captain
    // who docks just after a boundary would pay full freight for turns the
    // game was about to hand over free.
    const stats = { ...(player.stats as Record<string, unknown>) };
    const sameCycle = stats.lastProvisionCycle === currentBoundary.toISOString();
    const already = sameCycle ? Number(stats.provisionsThisCycle ?? 0) : 0;
    // Charge for what the tank can actually TAKE (playtest 2026-08-03: at
    // 246/250 the 5-turn ration cost the full 4,000 and banked +4). The cap
    // is the player's own maxTurns — never below where they already sit.
    const cap = Math.max(tank.remaining, player.maxTurns);
    let turnsGranted = Math.min(input.turns, Math.max(0, cap - tank.remaining));
    // Escalating price (#369): each turn in the cycle costs more than the
    // last. A client that sends `maxCost` agreed to an exact total; a client
    // that sends nothing (Play 2.6.0) quoted `turns × provisionRate`, and the
    // port screen now serves THE NEXT turn's price as that rate — so a
    // legacy buy delivers only as many turns as fit inside that quote. A
    // legacy captain is never charged more than their screen showed.
    if (input.maxCost === undefined && turnsGranted > 1) {
      const legacyBudget = input.turns * provisionUnitPrice(turnCosts, already);
      while (turnsGranted > 1 && provisionQuote(turnCosts, already, turnsGranted) > legacyBudget) turnsGranted--;
    }
    // The ration gates DELIVERED turns (what is charged + counted below), not
    // the ask — at 3/5 bought and a tank with room for 2, asking 5 delivers 2.
    if (already + turnsGranted > provisionMaxPerCycle) {
      throw new PortServiceError("CYCLE_LIMIT", `Provisions are rationed: ${provisionMaxPerCycle} turns per cycle (${already} bought)`);
    }
    if (turnsGranted <= 0) {
      throw new PortServiceError("TANK_FULL", `Your turn tank is already full (${tank.remaining}/${cap})`);
    }
    const cost = provisionQuote(turnCosts, already, turnsGranted);
    if (input.maxCost !== undefined && cost > input.maxCost) {
      throw new PortServiceError(
        "PRICE_CHANGED",
        `Provisions now cost ${cost.toLocaleString("en-US")} cr for ${turnsGranted} turn${turnsGranted === 1 ? "" : "s"} — refresh the quote`
      );
    }
    if (player.credits < cost) throw new PortServiceError("INSUFFICIENT_CREDITS", `Costs ${cost} credits`);

    stats.lastProvisionCycle = currentBoundary.toISOString();
    // The ration counts turns actually delivered, not turns asked for.
    stats.provisionsThisCycle = already + turnsGranted;
    // #601: fold the Fed tow when this buy materializes a due regen.
    const tow = tank.shouldReset ? await applyFedTowOnRegen(tx, player, now) : { fields: {} };
    const [updated] = await tx
      .update(players)
      .set({
        credits: player.credits - cost,
        turns: tank.remaining + turnsGranted,
        // Fold the refill in when one was due, exactly as spendTurns does —
        // otherwise the top-up rides a stale clock and the next request
        // resets it away.
        lastTurnReset: tank.lastReset,
        stats,
        ...tow.fields,
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "provisions", amount: cost, now });
    return {
      player: updated!,
      cost,
      turnsGranted,
      boughtThisCycle: already + turnsGranted,
      nextPrice: provisionUnitPrice(turnCosts, already + turnsGranted),
    };
  });
}

/**
 * One named thing intel found. `type` is the POI's own key — a port's
 * archetype ("stardock"), a landmark's type ("ancient_ruins"), "planet", or
 * "wormhole" — so the client labels it without a mirror table of its own.
 */
export interface IntelPoi {
  type: string;
  name: string;
}

export interface IntelSector {
  number: number;
  region: string;
  territory: string;
  /** Player-bestowed sector name, when someone has named it. */
  sectorName: string | null;
  hasPort: boolean;
  hasPlanet: boolean;
  /**
   * The NAMED points of interest in the revealed sector (gap #37). v1's intel
   * handed over real places; v2 was reporting "<region> space" for everything
   * because the payload carried two booleans and no names.
   */
  pois: IntelPoi[];
}

/**
 * Buy intel: the nearest unvisited sectors become known (no exploration XP —
 * you paid, you didn't fly). With `sector` (STARNAV spec §9 Q1, "Buy the
 * visit"): exactly that sector, at the SAME price — choosing is the feature,
 * not a surcharge. It must exist (NO_SUCH_SECTOR) and be unvisited
 * (ALREADY_CHARTED); every other gate is the five-nearest path's own.
 */
export async function buyIntel(
  db: Db,
  input: { playerId: string; intelArchetypes: string[]; sector?: number | undefined; now?: Date }
): Promise<{ player: PlayerRow; revealed: IntelSector[] }> {
  const now = input.now ?? new Date();
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new PortServiceError("NOT_IN_GALAXY", "Not in an active season");
    await requireService(tx, player, input.intelArchetypes, "intel");
    if (player.credits < INTEL.cost) throw new PortServiceError("INSUFFICIENT_CREDITS", `Intel costs ${INTEL.cost} credits`);

    const chosen = input.sector === undefined ? await nearestUnvisited(tx, player) : await targetedUnvisited(tx, player, input.sector);

    await tx
      .insert(sectorVisits)
      .values(chosen.map((s) => ({ playerId: player.id, sectorNumber: s.number, lastVisitedAt: now })))
      .onConflictDoNothing();
    const numbers = chosen.map((s) => s.number);
    // Named POIs (gap #37): ports, planets, landmarks AND wormhole mouths.
    // Destroyed ports are omitted — intel that sells you a crater is a lie.
    const [portRows, planetRows, landmarkRows, wormholeRows] = await Promise.all([
      tx
        .select({ n: ports.sectorNumber, name: ports.name, archetype: ports.archetype })
        .from(ports)
        .where(and(eq(ports.galaxyId, player.galaxyId), inArray(ports.sectorNumber, numbers), eq(ports.destroyed, false))),
      tx
        .select({ n: planets.sectorNumber, name: planets.name })
        .from(planets)
        .where(and(eq(planets.galaxyId, player.galaxyId), inArray(planets.sectorNumber, numbers))),
      tx
        .select({ n: landmarks.sectorNumber, name: landmarks.name, landmarkType: landmarks.landmarkType })
        .from(landmarks)
        .where(and(eq(landmarks.galaxyId, player.galaxyId), inArray(landmarks.sectorNumber, numbers))),
      tx
        .select({ from: wormholes.fromSector, to: wormholes.toSector, bidirectional: wormholes.bidirectional, name: wormholes.name })
        .from(wormholes)
        .where(eq(wormholes.galaxyId, player.galaxyId)),
    ]);
    const wormholeMouths = (sector: number) =>
      wormholeRows.filter((w) => w.from === sector || (w.bidirectional && w.to === sector));
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - INTEL.cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "port_intel", amount: INTEL.cost, now });
    // STARNAV chart (spec §3.2): the bought intel persists as `poi` rows —
    // exactly the named POIs the receipt below lists, best-effort, same tx.
    await recordChartSightings(
      tx,
      player.id,
      chosen.map((s) => ({
        sectorNumber: s.number,
        detail: "poi" as const,
        seenAt: now.toISOString(),
        region: s.region,
        territory: s.territory,
        gridX: s.gridX,
        gridY: s.gridY,
        poi: {
          ports: portRows.filter((p) => p.n === s.number).length,
          tradingPosts: null,
          planets: planetRows.filter((p) => p.n === s.number).length,
          landmarks: landmarkRows.filter((l) => l.n === s.number).length,
        },
      })),
      "buyIntel"
    );
    return {
      player: updated!,
      revealed: chosen.map((s) => ({
        number: s.number,
        region: s.region,
        territory: s.territory,
        sectorName: s.playerName,
        hasPort: portRows.some((p) => p.n === s.number),
        hasPlanet: planetRows.some((p) => p.n === s.number),
        pois: [
          ...portRows.filter((p) => p.n === s.number).map((p) => ({ type: p.archetype, name: p.name })),
          ...planetRows.filter((p) => p.n === s.number).map((p) => ({ type: "planet", name: p.name })),
          ...landmarkRows.filter((l) => l.n === s.number).map((l) => ({ type: l.landmarkType, name: l.name })),
          ...wormholeMouths(s.number).map((w) => ({ type: "wormhole", name: w.name ?? "Unnamed Wormhole" })),
        ],
      })),
    };
  });
}

type SectorRow = typeof sectors.$inferSelect;

/** The five-nearest pick (pre-3.0 behaviour, unchanged): unvisited sectors by grid distance. */
async function nearestUnvisited(tx: Tx, player: PlayerRow): Promise<SectorRow[]> {
  const visited = await tx
    .select({ sectorNumber: sectorVisits.sectorNumber })
    .from(sectorVisits)
    .where(eq(sectorVisits.playerId, player.id));
  const known = visited.map((v) => v.sectorNumber);
  const candidates = await tx
    .select()
    .from(sectors)
    .where(
      known.length
        ? and(eq(sectors.galaxyId, player.galaxyId), notInArray(sectors.number, known))
        : eq(sectors.galaxyId, player.galaxyId)
    );
  if (candidates.length === 0) throw new PortServiceError("NOTHING_TO_REVEAL", "You already know this whole galaxy");

  // Nearest by grid distance from the player's sector.
  const [here] = await tx
    .select()
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, player.sectorNumber)));
  const dist = (s: { gridX: number; gridY: number }) =>
    Math.abs(s.gridX - (here?.gridX ?? 0)) + Math.abs(s.gridY - (here?.gridY ?? 0));
  return candidates.sort((a, b) => dist(a) - dist(b)).slice(0, INTEL.sectorsRevealed);
}

/** The targeted pick (§9 Q1): exactly one sector — it must exist and be unvisited. */
async function targetedUnvisited(tx: Tx, player: PlayerRow, sectorNumber: number): Promise<SectorRow[]> {
  const [target] = await tx
    .select()
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, sectorNumber)))
    .limit(1);
  if (!target) throw new PortServiceError("NO_SUCH_SECTOR", "That sector does not exist");
  const [seen] = await tx
    .select({ sectorNumber: sectorVisits.sectorNumber })
    .from(sectorVisits)
    .where(and(eq(sectorVisits.playerId, player.id), eq(sectorVisits.sectorNumber, sectorNumber)))
    .limit(1);
  if (seen) throw new PortServiceError("ALREADY_CHARTED", `You have already charted sector ${sectorNumber}`);
  return [target];
}

/**
 * Defense contract (§16, v1 defense stations): purchasable PvP immunity sold
 * where the `defense` service operates. WALLET-ONLY (the v1 bank-draw is
 * dead). Stacks ADDITIVELY on any live immunity window — same
 * `pvp_immune_until` column the 2-minute post-loss immunity uses: extend,
 * never replace.
 */
export async function buyDefenseContract(
  db: Db,
  input: { playerId: string; defenseArchetypes: string[]; config: DefenseContractConfig; now?: Date }
): Promise<{ player: PlayerRow; cost: number; immunityUntil: Date }> {
  const now = input.now ?? new Date();
  // Docking gate + arrest flow (factions §4/§14).
  await assertDockedForMutation(db, { playerId: input.playerId });
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new PortServiceError("NOT_IN_GALAXY", "Not in an active season");
    await requireService(tx, player, input.defenseArchetypes, "defense");

    // Wallet only — a rich bank buys no immunity.
    if (player.credits < input.config.price) {
      throw new PortServiceError("INSUFFICIENT_CREDITS", `Defense contracts cost ${input.config.price} credits (on hand)`);
    }
    const immunityUntil = stackImmunity(player.pvpImmuneUntil, now, input.config.hours);
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - input.config.price, pvpImmuneUntil: immunityUntil })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "defense_contract", amount: input.config.price, now });
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "DefenseContractPurchased",
      payload: { cost: input.config.price, hours: input.config.hours, immunityUntil: immunityUntil.toISOString() },
    });
    return { player: updated!, cost: input.config.price, immunityUntil };
  });
}

/**
 * Void a defense contract (#412): end combat immunity NOW, anywhere, no
 * refund. Immunity blocks your own attacks and mines (pvpGates), and
 * contracts stack, so without this a captain could be locked out of fighting
 * for hours. Clears the shared window — the post-loss 2 minutes included;
 * giving up protection is the player's call. No re-buy cooldown: contracts
 * are sold only at defense ports, so a strike-then-rebuy already means a trip.
 */
export async function voidDefenseContract(
  db: Db,
  input: { playerId: string; now?: Date }
): Promise<{ player: PlayerRow }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new PortServiceError("NOT_IN_GALAXY", "Not in an active season");
    if (!player.pvpImmuneUntil || player.pvpImmuneUntil <= now) {
      throw new PortServiceError("NOT_IMMUNE", "You have no active combat immunity to void");
    }
    const [updated] = await tx.update(players).set({ pvpImmuneUntil: null }).where(eq(players.id, player.id)).returning();
    return { player: updated! };
  });
}

export interface PriceBoardCommodity {
  commodity: string;
  sells: boolean;
  stock: number;
  maxStock: number;
  buyPrice: number;
  sellPrice: number;
}

export interface PriceBoardPort {
  portId: string;
  name: string;
  archetype: string;
  sectorNumber: number;
  /** Grid (manhattan) distance from the player's sector — the board sorts nearest-first. */
  distance: number;
  commodities: PriceBoardCommodity[];
}

/**
 * The Price Board (walkthrough items 12/21) — the Merchant Exchange's unique
 * service: current commodity prices + stock for every port in sectors the
 * player has VISITED, priced through the one domain path (effectiveUnitPrices
 * over live stock + pressure, with the player's own §4 price bands). Zero turns, zero credits — the reason traders
 * fly to the Exchange. Response capped at PRICE_BOARD.maxPorts nearest-first.
 */
export async function priceBoard(
  db: Db,
  input: { playerId: string; priceboardArchetypes: string[]; catalog: MarketCatalog }
): Promise<{ ports: PriceBoardPort[]; visiblePorts: number; truncated: boolean }> {
  const [player] = await db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
  if (!player || player.leftAt) throw new PortServiceError("NOT_IN_GALAXY", "Not in an active season");
  await requireService(db, player, input.priceboardArchetypes, "price board");
  // Capital docking gate (§4 — query flavor: alignment only).
  await assertDockedForQuery(db, player);

  const visited = await db
    .select({ sectorNumber: sectorVisits.sectorNumber })
    .from(sectorVisits)
    .where(eq(sectorVisits.playerId, player.id));
  const visitedNumbers = visited.map((v) => v.sectorNumber);
  if (visitedNumbers.length === 0) return { ports: [], visiblePorts: 0, truncated: false };

  const [here] = await db
    .select({ gridX: sectors.gridX, gridY: sectors.gridY })
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, player.sectorNumber)))
    .limit(1);

  const portRows = await db
    .select({
      id: ports.id,
      name: ports.name,
      archetype: ports.archetype,
      sectorNumber: ports.sectorNumber,
      gridX: sectors.gridX,
      gridY: sectors.gridY,
    })
    .from(ports)
    .innerJoin(sectors, and(eq(sectors.galaxyId, ports.galaxyId), eq(sectors.number, ports.sectorNumber)))
    .where(
      and(eq(ports.galaxyId, player.galaxyId), eq(ports.destroyed, false), inArray(ports.sectorNumber, visitedNumbers))
    );

  const distance = (p: { gridX: number; gridY: number }) =>
    Math.abs(p.gridX - (here?.gridX ?? 0)) + Math.abs(p.gridY - (here?.gridY ?? 0));
  const ordered = portRows
    .map((p) => ({ ...p, distance: distance(p) }))
    .sort((a, b) => a.distance - b.distance || a.sectorNumber - b.sectorNumber || a.name.localeCompare(b.name));
  const chosen = ordered.slice(0, PRICE_BOARD.maxPorts);

  const stockRows = chosen.length
    ? await db.select().from(portStock).where(inArray(portStock.portId, chosen.map((p) => p.id)))
    : [];
  const byPort = new Map<string, typeof stockRows>();
  for (const row of stockRows) byPort.set(row.portId, [...(byPort.get(row.portId) ?? []), row]);
  const archetypeByKey = new Map(input.catalog.archetypes.map((a) => [a.key, a]));
  // Per-player price bands (factions §4) — THE modifier path trade.port and
  // the trade tx use, so the board shows what THIS captain would pay.
  const factions = await getFactionConfig(db, player.galaxyId);

  const board: PriceBoardPort[] = chosen.map((p) => {
      const pressureEligible = archetypeByKey.get(p.archetype)?.pressureEligible ?? false;
      const modifiers = priceModifiersFor(player, p.archetype, factions, input.catalog.tuning);
      return {
        portId: p.id,
        name: p.name,
        archetype: p.archetype,
        sectorNumber: p.sectorNumber,
        distance: p.distance,
        commodities: (byPort.get(p.id) ?? [])
          .sort((a, b) => a.commodity.localeCompare(b.commodity))
          .map((row) => {
            const pressure = pressureEligible ? row.pressure : 0;
            const prices = effectiveUnitPrices(row, pressure, modifiers, input.catalog.tuning);
            return {
              commodity: row.commodity,
              sells: row.sells,
              stock: row.stock,
              maxStock: row.maxStock,
              buyPrice: prices.buy,
              sellPrice: prices.sell,
            };
          }),
      };
    });

  // STARNAV §9 Q4 — the Exchange is the chart updater: every port this board
  // just showed lands in the captain's price memory in ONE batched,
  // best-effort write (same ≤ PRICE_BOARD.maxPorts cap). Response unchanged.
  await recordChartPrices(db, {
    playerId: player.id,
    galaxyId: player.galaxyId,
    now: new Date(),
    source: "portServices.priceBoard",
    ports: board.map((p) => ({ sectorNumber: p.sectorNumber, portId: p.portId, commodities: chartQuotesOf(p.commodities) })),
  });

  return {
    visiblePorts: portRows.length,
    truncated: portRows.length > chosen.length,
    ports: board,
  };
}
