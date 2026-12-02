/**
 * Smuggling repository — spec v1.0. Buy at fences, sell flat at fences or
 * at premium anywhere else under sale-time detection (spec §3; the sale
 * flow lives here rather than inside trade.sell — same tx pattern, cleaner
 * seam; contraband lots remain invisible to honest trading). Patrol scans
 * (§4) hook the encounter path in npc.ts via runPatrolScan.
 */
import { and, eq, inArray, sql as dsql } from "drizzle-orm";
import { outboxEvents, players, ports, portStock, sectors, shipCargo, ships, type Db } from "@bbs/db";
import {
  TURN_COSTS,
  applyAlignmentDeed,
  blendAvgCost,
  bribeCost,
  cleanScanAlignment,
  contrabandBuyPrice,
  commodityVolumes,
  effectiveHoldsOf,
  contrabandSalePrice,
  creditBoostBonus,
  fenceSalePrice,
  patrolScanChance,
  hiddenContrabandVolume,
  patrolSeizurePlan,
  saleDetected,
  saleDetectionChance,
  saleFine,
  smugglerScanReduction,
  type ContrabandCatalog,
  type MarketCatalog,
  type ShipCatalog,
  type SmugglingConfig,
} from "@bbs/domain";
import { sellPrice } from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { noShipMessage } from "./destruction.js";
import { spendTurns } from "./turns.js";
import { breakCloak, inventoryOf } from "./items.js";
import { assertDockedForMutation } from "./docking.js";
import { hasFullHoldCloak } from "./luxury.js";
import { dispatchEventAction } from "./events.js";
import { getRolesConfig } from "./config.js";
import { recordCreditFlow } from "@bbs/jobs";

/**
 * Honest engine price for the mapped commodity at the best local port
 * (off-book deals don't move port stock — the buyer isn't the port).
 */
async function bestLocalHonestPrice(
  tx: Tx,
  portRows: Array<{ id: string }>,
  commodity: string,
  market: MarketCatalog
): Promise<number> {
  let best = 0;
  for (const port of portRows) {
    const [stockRow] = await tx
      .select()
      .from(portStock)
      .where(and(eq(portStock.portId, port.id), eq(portStock.commodity, commodity)))
      .limit(1);
    if (!stockRow) continue;
    const price = sellPrice(stockRow.anchorBuy, stockRow.stock, stockRow.baselineStock, stockRow.maxStock, 0, market.tuning);
    if (price > best) best = price;
  }
  if (best > 0) return best;
  // No local port stocks it: fall back to the best catalog anchor.
  return Math.max(...market.archetypes.map((a) => a.commodities[commodity]?.anchorBuy ?? 0));
}

export class SmugglingError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "UNKNOWN_CONTRABAND"
      | "NO_FENCE"
      | "NO_PORT"
      | "BAD_QUANTITY"
      | "INSUFFICIENT_CREDITS"
      | "INSUFFICIENT_CARGO"
      | "NO_ACTIVE_SHIP"
      | "NO_SPACE",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];


async function lockPlayerAndShip(tx: Tx, playerId: string) {
  const [player] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!player || player.leftAt) throw new SmugglingError("NOT_IN_GALAXY", "Not in an active season");
  const [ship] = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .for("update");
  if (!ship) throw new SmugglingError("NO_ACTIVE_SHIP", noShipMessage(player));
  return { player, ship };
}

export interface ContrabandQuote {
  atFence: boolean;
  /** Sale-time detection percent THIS seller accepts here — region rate scaled by
   *  the active hull's hidden_compartments (0 at a fence). */
  scanPercent: number;
  rows: Array<{
    key: string;
    name: string;
    unitPrice: number;
    /** Fence shelf price per unit here (null when no fence operates in the sector). */
    buyUnitPrice: number | null;
    maxUnitsPerTxn: number;
  }>;
}

/**
 * Read-only §3 quote at the player's sector — THE numbers smuggling.sell
 * settles with (fence flat price when a fence operates here, else the
 * regional premium under its sale-time detection). Quoted so clients render
 * real prices instead of the #1165 fictions this codebase deleted.
 */
export async function quoteContraband(
  db: Db,
  player: Pick<PlayerRow, "id" | "galaxyId" | "sectorNumber">,
  input: {
    catalog: ContrabandCatalog;
    market: MarketCatalog;
    config: SmugglingConfig;
    shipCatalog: ShipCatalog;
    fenceArchetypes: string[];
  }
): Promise<ContrabandQuote> {
  const tx = db as unknown as Tx;
  const portRows = await tx
    .select()
    .from(ports)
    .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
  const atFence = portRows.some((p) => input.fenceArchetypes.includes(p.archetype));
  const [sector] = await tx
    .select({ region: sectors.region })
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, player.sectorNumber)))
    .limit(1);
  const region = sector?.region ?? "middle";
  const rows: ContrabandQuote["rows"] = [];
  for (const row of input.catalog.rows) {
    const unitHonest = await bestLocalHonestPrice(tx, portRows, row.mapsTo, input.market);
    rows.push({
      key: row.key,
      name: row.name,
      unitPrice: atFence
        ? fenceSalePrice(unitHonest, input.config)
        : contrabandSalePrice(unitHonest, row, input.config, region),
      // THE numbers smuggling.buy settles with (ruling 2026-09-22).
      buyUnitPrice: atFence ? contrabandBuyPrice(unitHonest, row) : null,
      maxUnitsPerTxn: row.maxUnitsPerTxn,
    });
  }
  // The seller's hull scales the risk (hidden_compartments) — quote what the sale rolls.
  const [ship] = await tx
    .select({ classKey: ships.classKey })
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  const shipClass = ship ? input.shipCatalog.classes.find((c) => c.key === ship.classKey) : null;
  return {
    atFence,
    scanPercent: atFence ? 0 : Math.round(saleDetectionChance(input.config, region, shipClass) * 100),
    rows,
  };
}

/** Buy contraband at a fence (spec §2): 1 turn, never detected. */
export async function buyContraband(
  db: Db,
  input: {
    playerId: string;
    key: string;
    units: number;
    catalog: ContrabandCatalog;
    market: MarketCatalog;
    shipCatalog: ShipCatalog;
    fenceArchetypes: string[];
    turnCost?: number;
    now?: Date;
  }
): Promise<{ player: PlayerRow; cost: number }> {
  const now = input.now ?? new Date();
  const row = input.catalog.rows.find((r) => r.key === input.key);
  if (!row) throw new SmugglingError("UNKNOWN_CONTRABAND", `Unknown contraband: ${input.key}`);
  if (!Number.isInteger(input.units) || input.units < 1 || input.units > row.maxUnitsPerTxn) {
    throw new SmugglingError("BAD_QUANTITY", `1-${row.maxUnitsPerTxn} per transaction`);
  }
  // Docking gate + arrest flow (factions §4/§14) — a fence is a port service.
  await assertDockedForMutation(db, { playerId: input.playerId, now });
  return db.transaction(async (tx) => {
    const { player, ship } = await lockPlayerAndShip(tx, input.playerId);
    const portRows = await tx
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    if (!portRows.some((p) => input.fenceArchetypes.includes(p.archetype))) {
      throw new SmugglingError("NO_FENCE", "No fence operates here");
    }

    // Market-priced shelf (ruling 2026-09-22): the same local honest price the
    // fence buys back at, × the row's buy factor — quoteContraband shows it.
    const unitPrice = contrabandBuyPrice(await bestLocalHonestPrice(tx, portRows, row.mapsTo, input.market), row);
    const cost = unitPrice * input.units;
    if (player.credits < cost) throw new SmugglingError("INSUFFICIENT_CREDITS", `Costs ${cost} credits`);

    const cargo = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
    const volumes = commodityVolumes(input.market, input.catalog);
    const used = cargo.reduce((sum, lot) => sum + lot.units * (volumes[lot.commodity] ?? 1), 0);
    const vol = volumes[input.key] ?? 1;
    // Effective capacity — one path (cargo_compressors bonus included).
    const capacity = effectiveHoldsOf(input.shipCatalog.classes.find((c) => c.key === ship.classKey), ship);
    if (used + input.units * vol > capacity) throw new SmugglingError("NO_SPACE", "Not enough cargo space");
    await breakCloak(tx, player.id); // dealing at a fence drops the cloak (as trading does)

    // Record what the lot cost — THE patrol penalty basis (ruling 2026-09-22).
    const existing = cargo.find((lot) => lot.commodity === input.key && lot.contraband);
    const avgCost = existing
      ? blendAvgCost(existing.units, existing.avgCost, input.units, cost)
      : Math.round(cost / input.units);
    await tx
      .insert(shipCargo)
      .values({ shipId: ship.id, commodity: input.key, units: input.units, contraband: true, avgCost })
      .onConflictDoUpdate({
        target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
        set: { units: dsql`${shipCargo.units} + ${input.units}`, avgCost },
      });
    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.smuggleBuy, now);
    const [updated] = await tx
      .update(players)
      .set({ ...turnFields, credits: player.credits - cost })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "contraband_buy", amount: cost, now });
    return { player: updated!, cost };
  });
}

export interface ContrabandSaleResult {
  player: PlayerRow;
  detected: boolean;
  /** Credits that landed in the wallet — the Credit Booster bonus included. */
  proceeds: number;
  fine: number;
  unitPrice: number;
  /** Credit Booster share of `proceeds` (0 when none/busted/at a loss). */
  boostBonus: number;
}

/** Sell contraband (spec §3): fence = flat & safe; anywhere else = premium under detection. */
export async function sellContraband(
  db: Db,
  input: {
    playerId: string;
    key: string;
    units: number;
    catalog: ContrabandCatalog;
    market: MarketCatalog;
    config: SmugglingConfig;
    shipCatalog: ShipCatalog;
    fenceArchetypes: string[];
    rng: () => number;
    turnCost?: number;
    now?: Date;
  }
): Promise<ContrabandSaleResult> {
  const now = input.now ?? new Date();
  const row = input.catalog.rows.find((r) => r.key === input.key);
  if (!row) throw new SmugglingError("UNKNOWN_CONTRABAND", `Unknown contraband: ${input.key}`);
  // Docking gate + arrest flow (factions §4/§14) — selling to a port's buyers is docking.
  await assertDockedForMutation(db, { playerId: input.playerId, now });
  return db.transaction(async (tx) => {
    const { player, ship } = await lockPlayerAndShip(tx, input.playerId);
    const [lot] = await tx
      .select()
      .from(shipCargo)
      .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.key), eq(shipCargo.contraband, true)))
      .for("update");
    if (!lot || lot.units < input.units) throw new SmugglingError("INSUFFICIENT_CARGO", "Not that much contraband aboard");

    const portRows = await tx
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
    if (portRows.length === 0) throw new SmugglingError("NO_PORT", "No buyer in this sector");
    const atFence = portRows.some((p) => input.fenceArchetypes.includes(p.archetype));
    // Any sale — fence or premium, clean or busted — drops the cloak.
    await breakCloak(tx, player.id);

    const [sector] = await tx
      .select({ region: sectors.region })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, player.sectorNumber)))
      .limit(1);
    const region = sector?.region ?? "middle";

    const unitHonest = await bestLocalHonestPrice(tx, portRows, row.mapsTo, input.market);

    const consumeLot = async () => {
      if (lot.units === input.units) {
        await tx.delete(shipCargo).where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.key), eq(shipCargo.contraband, true)));
      } else {
        await tx
          .update(shipCargo)
          .set({ units: lot.units - input.units })
          .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.key), eq(shipCargo.contraband, true)));
      }
    };
    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.smuggleSell, now);

    // Successful sales count toward smuggling volume (leaderboard +
    // the meta-social smuggler role); confiscations don't.
    const soldStats = { ...(player.stats as Record<string, number>) };
    soldStats.contrabandSold = (soldStats.contrabandSold ?? 0) + input.units;
    const dispatchSold = () =>
      dispatchEventAction(tx, player, "contraband_sold", { amount: input.units, metadata: { commodity: row.mapsTo } }, now);

    // Credit Booster: +pct of the sale's PROFIT over the lot's cost basis
    // (the same rule as port trades), paid on top — never of gross revenue.
    const boostOn = (saleTotal: number) => creditBoostBonus(saleTotal - lot.avgCost * input.units, player.boosters, now);

    if (atFence) {
      const unitPrice = fenceSalePrice(unitHonest, input.config);
      const boostBonus = boostOn(unitPrice * input.units);
      const proceeds = unitPrice * input.units + boostBonus;
      await consumeLot();
      await dispatchSold();
      const [updated] = await tx
        .update(players)
        .set({ ...turnFields, credits: player.credits + proceeds, stats: soldStats })
        .where(eq(players.id, player.id))
        .returning();
      await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "contraband_sale", amount: proceeds, now });
      return { player: updated!, detected: false, proceeds, fine: 0, unitPrice, boostBonus };
    }

    const unitPrice = contrabandSalePrice(unitHonest, row, input.config, region);
    // Hidden compartments scale the regional rate (ruling 2026-09-29).
    const shipClass = input.shipCatalog.classes.find((c) => c.key === ship.classKey);
    if (saleDetected(input.rng, input.config, region, shipClass)) {
      // Confiscation + fine + alignment (spec §3 — no free retry). The bust
      // counter feeds the Phantom Manifest epic ladder's zero-bust condition.
      const bustStats = { ...(player.stats as Record<string, number>) };
      bustStats.contrabandBusts = (bustStats.contrabandBusts ?? 0) + 1;
      const fine = saleFine(unitPrice * input.units, player.credits, input.config);
      await consumeLot();
      const [updated] = await tx
        .update(players)
        .set({
          ...turnFields,
          credits: player.credits - fine,
          stats: bustStats,
          alignment: applyAlignmentDeed(player.alignment, input.config.alignmentSaleDetected),
        })
        .where(eq(players.id, player.id))
        .returning();
      await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "fines", amount: fine, now });
      await tx.insert(outboxEvents).values({
        galaxyId: player.galaxyId,
        playerId: player.id,
        eventType: "ContrabandSaleDetected",
        payload: { key: input.key, units: input.units, fine },
      });
      return { player: updated!, detected: true, proceeds: 0, fine, unitPrice, boostBonus: 0 };
    }

    const boostBonus = boostOn(unitPrice * input.units);
    const proceeds = unitPrice * input.units + boostBonus;
    await consumeLot();
    await dispatchSold();
    const [updated] = await tx
      .update(players)
      .set({ ...turnFields, credits: player.credits + proceeds, stats: soldStats })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "contraband_sale", amount: proceeds, now });
    return { player: updated!, detected: false, proceeds, fine: 0, unitPrice, boostBonus };
  });
}

export interface PatrolScanReport {
  scanned: boolean;
  caught: boolean;
  bribed: boolean;
  seizedUnits: number;
  fine: number;
  bribe: number;
  deviceConsumed: boolean;
  /** Alignment the scan paid (clean holds only — see the lawful ramp). */
  alignmentAwarded: number;
}

/**
 * Customs scan on a PATROL encounter (spec §4). Runs INSIDE the encounter
 * transaction in npc.ts. Pirate-hull hidden volume is invisible; a goods
 * cloaking device is consumed by the scan attempt regardless of outcome.
 */
export async function runPatrolScan(
  tx: Tx,
  input: {
    player: PlayerRow;
    catalog: ContrabandCatalog;
    market: MarketCatalog;
    config: SmugglingConfig;
    shipCatalog: ShipCatalog;
    autoBribe: boolean;
    rng: () => number;
    now: Date;
  }
): Promise<PatrolScanReport> {
  const none: PatrolScanReport = { scanned: false, caught: false, bribed: false, seizedUnits: 0, fine: 0, bribe: 0, deviceConsumed: false, alignmentAwarded: 0 };
  const { player } = input;

  // Cooldown gate (spec §4: a gauntlet, not a strobe) — and THE anti-farm on
  // the clean-scan reward below.
  const stats = player.stats as Record<string, unknown>;
  const lastScanAt = typeof stats.lastCustomsScanAt === "string" ? new Date(stats.lastCustomsScanAt) : null;
  if (lastScanAt && input.now.getTime() - lastScanAt.getTime() < input.config.scanCooldownMinutes * 60_000) return none;
  // Full-hold cloak (#380 luxury): the whole hold reads empty to customs for
  // its window — no scan registers at all (so no seizure, no device spent,
  // and no clean-scan lawful reward for a hold full of contraband). The SHIP
  // cloak / StarNav reveal are a separate system and are not consulted.
  if (await hasFullHoldCloak(tx, player.id, input.now)) return none;

  const [ship] = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .for("update");
  if (!ship) return none;
  const lots = await tx
    .select()
    .from(shipCargo)
    .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.contraband, true)))
    .for("update");
  if (lots.length === 0) {
    // CLEAN HOLD — the scan still happened, and running clean through a
    // Federation checkpoint is lawful behaviour that must register. Stamps the
    // same cooldown the gate above reads (so this cannot be farmed) and pays
    // the config knob. This is a load-bearing rung of the lawful ramp.
    const cleanAlignment = cleanScanAlignment(input.config);
    await tx
      .update(players)
      .set({
        stats: { ...stats, lastCustomsScanAt: input.now.toISOString() },
        ...(cleanAlignment !== 0 ? { alignment: applyAlignmentDeed(player.alignment, cleanAlignment) } : {}),
      })
      .where(eq(players.id, player.id));
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "CustomsScanClear",
      payload: { alignment: cleanAlignment },
    });
    return { ...none, scanned: true, alignmentAwarded: cleanAlignment };
  }

  // Hidden allowance: pirate-line hull capacity (spec §5) + the smuggling
  // line's hidden_compartments signature ability — invisible to the scan.
  const shipClass = input.shipCatalog.classes.find((c) => c.key === ship.classKey);
  const hiddenVolume = hiddenContrabandVolume(shipClass, ship.holds, input.config);
  const scanVolumes = commodityVolumes(input.market, input.catalog);
  const totalVolume = lots.reduce((sum, lot) => sum + lot.units * (scanVolumes[lot.commodity] ?? 1), 0);
  if (totalVolume <= hiddenVolume) return none;

  const inventory = inventoryOf(player);
  const hasDevice = (inventory.goods_cloaking_device ?? 0) > 0;
  const { normalizeTech } = await import("./ship.js");
  const modules = normalizeTech(ship.upgrades).modules;
  // Smuggler-branch role perk (meta-social spec §6) — the spec §5 counter-stack slot.
  const roles = await getRolesConfig(tx as never, player.galaxyId);
  const chance = patrolScanChance(
    input.config,
    { goodsCloak: hasDevice, stealthPlating: !!modules.stealth_plating },
    smugglerScanReduction(roles, player.stats as Record<string, number>)
  );
  if (hasDevice) inventory.goods_cloaking_device = inventory.goods_cloaking_device! - 1; // consumed by the attempt

  const newStats: Record<string, unknown> = { ...stats, lastCustomsScanAt: input.now.toISOString() };
  let caught = input.rng() < chance;
  // False manifest (pirate tech): one failed scan per day quietly rerolls.
  const today = input.now.toISOString().slice(0, 10);
  if (caught && modules.false_manifest && stats.lastManifestUse !== today) {
    newStats.lastManifestUse = today;
    caught = input.rng() < chance;
  }
  if (!caught) {
    await tx.update(players).set({ inventory, stats: newStats }).where(eq(players.id, player.id));
    return { ...none, scanned: true, deviceConsumed: hasDevice };
  }

  // Overflow only (spec §4, ruling 2026-09-22): customs takes the volume
  // above the hidden allowance; fine + bribe price that overflow alone.
  // Penalty basis = what the seized cargo cost (ruling 2026-09-22). Lots
  // with no recorded cost fall back to today's fence shelf price off the
  // catalog anchor (a patrol stops you in transit — there is no local port).
  const fallbackCost: Record<string, number> = {};
  for (const lot of lots) {
    const row = input.catalog.rows.find((r) => r.key === lot.commodity);
    if (row && !(lot.commodity in fallbackCost)) {
      fallbackCost[lot.commodity] = contrabandBuyPrice(await bestLocalHonestPrice(tx, [], row.mapsTo, input.market), row);
    }
  }
  const plan = patrolSeizurePlan(lots, scanVolumes, input.catalog, hiddenVolume, (key) => fallbackCost[key] ?? 0);
  const { streetValue, seizedUnits } = plan;

  const bribe = bribeCost(streetValue, input.config);
  if (input.autoBribe && player.credits >= bribe) {
    await tx
      .update(players)
      .set({
        inventory,
        stats: newStats,
        credits: player.credits - bribe,
        alignment: applyAlignmentDeed(player.alignment, input.config.alignmentBribe),
      })
      .where(eq(players.id, player.id));
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "bribes", amount: bribe });
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "CustomsBribed",
      payload: { bribe },
    });
    return { scanned: true, caught: true, bribed: true, seizedUnits: 0, fine: 0, bribe, deviceConsumed: hasDevice, alignmentAwarded: 0 };
  }

  // Seizure: the overflow lots/units + 10% fine + alignment.
  for (const take of plan.seized) {
    const lot = lots.find((l) => l.commodity === take.commodity)!;
    const where = and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, take.commodity), eq(shipCargo.contraband, true));
    if (take.units >= lot.units) await tx.delete(shipCargo).where(where);
    else await tx.update(shipCargo).set({ units: lot.units - take.units }).where(where);
  }
  const fine = Math.min(player.credits, Math.round(streetValue * input.config.seizureFinePct));
  await tx
    .update(players)
    .set({
      inventory,
      stats: newStats,
      credits: player.credits - fine,
      alignment: applyAlignmentDeed(player.alignment, input.config.alignmentScanCaught),
    })
    .where(eq(players.id, player.id));
  await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "fines", amount: fine });
  await tx.insert(outboxEvents).values({
    galaxyId: player.galaxyId,
    playerId: player.id,
    eventType: "ContrabandSeized",
    payload: { seizedUnits, fine },
  });
  return { scanned: true, caught: true, bribed: false, seizedUnits, fine, bribe, deviceConsumed: hasDevice, alignmentAwarded: 0 };
}
