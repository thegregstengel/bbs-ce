/**
 * Trader NPC interactions (mercenaries & trader-interactions spec §4/§5) —
 * the roadside deal and the shakedown.
 *
 * TRADE is a convenience channel priced off the market catalog's `standard`
 * anchors (never a constant mirror); ROB is yield-or-resist over the resolver,
 * with the whole §5.3 consequence ledger landing in ONE transaction.
 */
import { and, eq, sql as dsql } from "drizzle-orm";
import {
  combatLogs,
  npcs,
  npcTradeLedger,
  outboxEvents,
  players,
  sectors,
  shipCargo,
  ships,
  type Db,
} from "@bbs/db";
import {
  applyAlignmentDeed,
  applyCombatLossesToRow,
  applyNpcAttrition,
  buildNpcParticipant,
  buildPlayerParticipant,
  commodityVolumes,
  boostCredits,
  creditBoostBonus,
  effectiveHoldsOf,
  fighterCombatBonus,
  isPvpImmune,
  maxStatsFor,
  npcAttritionOf,
  npcLootCredits,
  portPriceModifiers,
  previewWinProbability,
  qualifiesVoidScarred,
  resolveCombat,
  robConsequences,
  robYieldChance,
  rollRobCargo,
  rollTraderManifest,
  seededRng,
  standardAnchors,
  sumEquippedBonuses,
  traderTierOf,
  TURN_COSTS,
  type BountyConfig,
  type ContrabandCatalog,
  type FactionConfig,
  type MarketCatalog,
  type MercenariesConfig,
  type ProgressionConfig,
  type Region,
  type RolesConfig,
  type ShipCatalog,
  type TraderInteractionsConfig,
  type TraderManifestRow,
  blendAvgCost,
  tradeLegXpBase,
  hasCostBasis,
  tradeXpModeOf,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { destroyShipAndEjectPod, noShipMessage } from "./destruction.js";
import { applyTraderRobberyHeat } from "./bounty.js";
import { desertOnLoss, retinueBonusFor } from "./mercs.js";
import { countNpcWin, settleCombatOutcome } from "./pvpSettlement.js";
import { spendTurns } from "./turns.js";
import { breakCloak } from "./items.js";
import { resolvePendingEncounter } from "./encounterTelemetry.js";
import { normalizeTech } from "./ship.js";
import { applyXpGain, recordXpDaily } from "../util/xp.js";
import { recordCreditFlow } from "@bbs/jobs";

export class NpcTraderError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_ACTIVE_SHIP"
      | "NO_SUCH_TARGET"
      | "NOT_HERE"
      | "NOT_A_TRADER"
      | "IMMUNE"
      | "TXN_LIMIT"
      | "UNKNOWN_GOODS"
      | "BAD_QUANTITY"
      | "NOT_STOCKED"
      | "TRADER_WONT_BUY"
      | "INSUFFICIENT_CREDITS"
      | "INSUFFICIENT_CARGO"
      | "NO_SPACE",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type AnyDb = Tx | Db;

/** Everything both verbs need loaded (the shared engage preconditions). */
export interface TraderContext {
  config: TraderInteractionsConfig;
  market: MarketCatalog;
  contraband: ContrabandCatalog;
  factions: FactionConfig;
  shipCatalog: ShipCatalog;
}

/**
 * Deterministic per-NPC manifest seed (FNV-1a over the row id). A trader's
 * hold is a property of the trader, not of when you looked at it — the same
 * NPC quotes the same manifest to everyone until its TTL runs out.
 */
function manifestSeed(npcId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < npcId.length; i++) {
    hash ^= npcId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * `forUpdate` is required on any path that flips `npcs.alive` (open-items #8):
 * without the lock two robbers both read a live named merchant prince, both
 * looted him, and both filed a public NamedNpcRobbed. Read-only previews leave
 * it off — they take no lock and change nothing.
 */
async function loadTrader(db: AnyDb, player: PlayerRow, npcId: string, forUpdate = false) {
  const base = db.select().from(npcs).where(and(eq(npcs.id, npcId), eq(npcs.galaxyId, player.galaxyId)));
  const [npc] = await (forUpdate ? base.for("update") : base.limit(1));
  if (!npc || !npc.alive) throw new NpcTraderError("NO_SUCH_TARGET", "No such trader");
  if (npc.npcType !== "TRADER") throw new NpcTraderError("NOT_A_TRADER", "That ship is not a trader");
  if (npc.sectorNumber !== player.sectorNumber) throw new NpcTraderError("NOT_HERE", "Target is not in this sector");
  return npc;
}

async function regionOf(db: AnyDb, galaxyId: string, sectorNumber: number): Promise<Region> {
  const [sector] = await db
    .select({ region: sectors.region })
    .from(sectors)
    .where(and(eq(sectors.galaxyId, galaxyId), eq(sectors.number, sectorNumber)))
    .limit(1);
  return (sector?.region ?? "middle") as Region;
}

/** §4.1: the Guild band — THE one pricing function, on a non-faction "port". */
function traderPriceModifiers(player: PlayerRow, ctx: TraderContext) {
  const guildStanding = ((player.standing ?? {}) as Record<string, number>).guild ?? 0;
  // "npc_trader" is deliberately not a faction-priced archetype: an alignment
  // band belongs to ports with a flag over the door, not to a stranger in the
  // dark. Guild standing still travels with you.
  return portPriceModifiers({ alignment: player.alignment, guildStanding }, "npc_trader", ctx.factions, ctx.market.tuning);
}

async function transactionsWith(db: AnyDb, npcId: string, playerId: string): Promise<number> {
  const [row] = await db
    .select({ n: npcTradeLedger.transactions })
    .from(npcTradeLedger)
    .where(and(eq(npcTradeLedger.npcId, npcId), eq(npcTradeLedger.playerId, playerId)))
    .limit(1);
  return row?.n ?? 0;
}

export interface QuotedManifestRow extends TraderManifestRow {
  /** Unit price after the Guild band (what the till actually charges). */
  quotedBuy: number;
  quotedSell: number | null;
  volumePerUnit: number;
}

export interface TraderManifestReport {
  npcId: string;
  npcName: string;
  tier: number;
  named: boolean;
  rows: QuotedManifestRow[];
  transactionsUsed: number;
  transactionsRemaining: number;
  /** §5.1 preview — the odds the trader hands it over without a fight. */
  robYieldChance: number;
  /** The resolver's own preview, so the client never re-derives combat math. */
  winProbability: number;
}

/** Volume lookup that covers clean commodities AND contraband (which maps to one). */
function volumeLookup(ctx: TraderContext): Record<string, number> {
  return commodityVolumes(ctx.market, ctx.contraband);
}

function quoteManifest(
  rows: TraderManifestRow[],
  modifiers: { buy: number; sell: number },
  volumes: Record<string, number>
): QuotedManifestRow[] {
  return rows.map((row) => ({
    ...row,
    quotedBuy: Math.max(1, Math.ceil(row.buyUnitPrice * modifiers.buy)),
    quotedSell: row.sellUnitPrice === null ? null : Math.max(1, Math.floor(row.sellUnitPrice * modifiers.sell)),
    volumePerUnit: volumes[row.key] ?? 1,
  }));
}

async function buildRobParticipants(
  db: AnyDb,
  input: {
    player: PlayerRow;
    ship: typeof ships.$inferSelect;
    npc: typeof npcs.$inferSelect;
    region: Region;
    ctx: TraderContext;
    roles: RolesConfig;
    mercs: MercenariesConfig;
    cargo: Array<{ commodity: string; units: number; contraband: boolean }>;
  }
) {
  const shipClass =
    input.ctx.shipCatalog.classes.find((c) => c.key === input.ship.classKey) ?? input.ctx.shipCatalog.classes[0]!;
  const cargoMap: Record<string, number> = {};
  for (const lot of input.cargo) if (!lot.contraband) cargoMap[lot.commodity] = (cargoMap[lot.commodity] ?? 0) + lot.units;
  // ── §2.4 PVP FIREWALL ────────────────────────────────────────────────────
  // The retinue bonus is attached HERE and only here on this path, because
  // the opposing participant is provably an NPC (loadTrader rejects anything
  // else). No PvP or siege builder may copy this line.
  const retinueBonus = await retinueBonusFor(db, input.player.id, input.mercs);
  const attacker = buildPlayerParticipant({
    playerId: input.player.id,
    alignmentScore: input.player.alignment,
    xp: input.player.xp,
    region: input.region,
    shipClass,
    ship: input.ship,
    credits: input.player.credits,
    cargo: cargoMap,
    equippedBonuses: sumEquippedBonuses((input.player.equippedEventItems ?? []) as string[]),
    techUpgrades: normalizeTech(input.ship.upgrades).modules,
    roleCombatBonus: fighterCombatBonus(input.roles, input.player.stats as Record<string, number>),
    retinueBonus,
  });
  const defender = buildNpcParticipant({
    npcId: input.npc.id,
    npcType: input.npc.npcType,
    tier: input.npc.tier,
    region: input.region,
    stats: input.npc.stats as Record<string, number>,
  });
  return { attacker, defender, shipClass };
}

/** §4.1 free query: the trader's hold, quoted for this player, plus §5.1 odds. */
export async function traderManifest(
  db: Db,
  input: { playerId: string; npcId: string; ctx: TraderContext; roles: RolesConfig; mercs: MercenariesConfig }
): Promise<TraderManifestReport> {
  const [player] = await db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
  if (!player || player.leftAt) throw new NpcTraderError("NOT_IN_GALAXY", "Not in an active season");
  const npc = await loadTrader(db, player, input.npcId);
  const region = await regionOf(db, player.galaxyId, player.sectorNumber);
  const rows = rollTraderManifest({
    config: input.ctx.config,
    anchors: standardAnchors(input.ctx.market),
    contrabandRows: input.ctx.contraband.rows,
    tier: npc.tier,
    region,
    named: npc.named,
    rng: seededRng(manifestSeed(npc.id)),
  });
  const modifiers = traderPriceModifiers(player, input.ctx);
  const used = await transactionsWith(db, npc.id, player.id);

  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  let winProbability = 0;
  if (ship) {
    const cargo = await db.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
    const { attacker, defender } = await buildRobParticipants(db, {
      player,
      ship,
      npc,
      region,
      ctx: input.ctx,
      roles: input.roles,
      mercs: input.mercs,
      cargo,
    });
    winProbability = previewWinProbability(attacker, defender);
  }

  return {
    npcId: npc.id,
    npcName: npc.name,
    tier: npc.tier,
    named: npc.named,
    rows: quoteManifest(rows, modifiers, volumeLookup(input.ctx)),
    transactionsUsed: used,
    transactionsRemaining: Math.max(0, input.ctx.config.maxTransactionsPerNpc - used),
    robYieldChance: ship ? robYieldChance(winProbability, input.ctx.config) : 0,
    winProbability,
  };
}

export interface TraderTradeResult {
  player: PlayerRow;
  side: "buy" | "sell";
  commodity: string;
  units: number;
  unitPrice: number;
  total: number;
  contraband: boolean;
  xpGained: number;
  /** Sell side: Credit Booster bonus paid on top of a positive profit (0 otherwise). */
  boostBonus: number;
  transactionsRemaining: number;
}

/** §4 roadside deal — 1 turn per transaction, capped at 3 per trader. */
export async function tradeWithTrader(
  db: Db,
  input: {
    playerId: string;
    npcId: string;
    side: "buy" | "sell";
    commodity: string;
    units: number;
    ctx: TraderContext;
    progression: ProgressionConfig;
    xpMultiplier?: number;
    turnCost?: number;
    now?: Date;
  }
): Promise<TraderTradeResult> {
  const now = input.now ?? new Date();
  if (!Number.isInteger(input.units) || input.units < 1) throw new NpcTraderError("BAD_QUANTITY", "Units must be a positive integer");
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new NpcTraderError("NOT_IN_GALAXY", "Not in an active season");
    const npc = await loadTrader(tx, player, input.npcId);
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new NpcTraderError("NO_ACTIVE_SHIP", noShipMessage(player));

    const used = await transactionsWith(tx, npc.id, player.id);
    if (used >= input.ctx.config.maxTransactionsPerNpc) {
      throw new NpcTraderError("TXN_LIMIT", `This trader will only deal ${input.ctx.config.maxTransactionsPerNpc} times`);
    }

    const region = await regionOf(tx, player.galaxyId, player.sectorNumber);
    const manifest = rollTraderManifest({
      config: input.ctx.config,
      anchors: standardAnchors(input.ctx.market),
      contrabandRows: input.ctx.contraband.rows,
      tier: npc.tier,
      region,
      named: npc.named,
      rng: seededRng(manifestSeed(npc.id)),
    });
    const volumes = volumeLookup(input.ctx);
    const modifiers = traderPriceModifiers(player, input.ctx);
    const row = quoteManifest(manifest, modifiers, volumes).find((r) => r.key === input.commodity);
    if (!row) throw new NpcTraderError("UNKNOWN_GOODS", `The trader has no ${input.commodity}`);

    const cargo = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
    const usedVolume = cargo.reduce((sum, lot) => sum + lot.units * (volumes[lot.commodity] ?? 1), 0);
    const capacity = effectiveHoldsOf(input.ctx.shipCatalog.classes.find((c) => c.key === ship.classKey), ship);

    let unitPrice: number;
    let total: number;
    let boostBonus = 0;
    let profit: number | undefined;
    let costBasisKnown: boolean | undefined;
    if (input.side === "buy") {
      if (input.units > row.units) throw new NpcTraderError("NOT_STOCKED", `The trader only has ${row.units}`);
      unitPrice = row.quotedBuy;
      total = unitPrice * input.units;
      if (player.credits < total) throw new NpcTraderError("INSUFFICIENT_CREDITS", `Costs ${total} credits`);
      if (usedVolume + input.units * row.volumePerUnit > capacity) throw new NpcTraderError("NO_SPACE", "Not enough cargo space");
      if (tradeXpModeOf(input.progression) === "profit") {
        // #384: profit-mode trade XP reads the lot's cost basis on the sell,
        // so a roadside buy must carry what it cost (an unblended lot reads
        // avgCost 0 and the next sale would pay XP on its whole price).
        // Unpinned galaxies keep the legacy write untouched.
        const lot = cargo.find((l) => l.commodity === row.key && l.contraband === row.contraband);
        const avgCost = lot ? blendAvgCost(lot.units, lot.avgCost, input.units, total) : blendAvgCost(0, 0, input.units, total);
        await tx
          .insert(shipCargo)
          .values({ shipId: ship.id, commodity: row.key, units: input.units, contraband: row.contraband, avgCost })
          .onConflictDoUpdate({
            target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
            set: { units: dsql`${shipCargo.units} + ${input.units}`, avgCost },
          });
      } else {
        await tx
          .insert(shipCargo)
          .values({ shipId: ship.id, commodity: row.key, units: input.units, contraband: row.contraband })
          .onConflictDoUpdate({
            target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
            set: { units: dsql`${shipCargo.units} + ${input.units}` },
          });
      }
    } else {
      // §4.2: fences keep the sell-side monopoly — traders never buy product.
      if (row.quotedSell === null) throw new NpcTraderError("TRADER_WONT_BUY", "The trader will not touch that cargo");
      if (input.units > row.units) throw new NpcTraderError("NOT_STOCKED", `The trader only has room for ${row.units}`);
      const lot = cargo.find((l) => l.commodity === row.key && !l.contraband);
      if (!lot || lot.units < input.units) throw new NpcTraderError("INSUFFICIENT_CARGO", "You do not have that much to sell");
      unitPrice = row.quotedSell;
      total = unitPrice * input.units;
      // Credit Booster on PROFIT over the lot's cost basis (port-trade rule).
      profit = total - lot.avgCost * input.units;
      costBasisKnown = hasCostBasis(lot.avgCost);
      boostBonus = creditBoostBonus(profit, player.boosters, now);
      if (lot.units - input.units <= 0) {
        await tx
          .delete(shipCargo)
          .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, row.key), eq(shipCargo.contraband, false)));
      } else {
        await tx
          .update(shipCargo)
          .set({ units: dsql`${shipCargo.units} - ${input.units}` })
          .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, row.key), eq(shipCargo.contraband, false)));
      }
    }

    // §4.3 rewards — the ONE XP path, the same Guild leg a port trade pays,
    // and the trader role's driving stat.
    // #384: the galaxy's pinned trade-XP rule (volume = both legs on the deal
    // total, the live season; profit = sell leg only).
    const gain = applyXpGain(
      player,
      tradeLegXpBase(input.progression, {
        side: input.side,
        subtotal: total,
        ...(profit !== undefined ? { profit } : {}),
        ...(costBasisKnown !== undefined ? { costBasisKnown } : {}),
      }),
      "trade",
      input.progression,
      input.xpMultiplier ?? 1,
      now
    );
    await recordXpDaily(tx as never, {
      galaxyId: player.galaxyId,
      playerId: player.id,
      source: "trade",
      gained: gain.gained,
    });
    const stats = { ...(player.stats as Record<string, number>) };
    stats.tradesCompleted = (stats.tradesCompleted ?? 0) + 1;
    const standing = { ...((player.standing ?? {}) as Record<string, number>) };
    // Honest legs only: the Guild does not thank you for moving product.
    if (!row.contraband) standing.guild = (standing.guild ?? 0) + input.ctx.factions.standingRewards.guildTradeLeg;

    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.npcTrade, now);
    await breakCloak(tx, player.id); // dealing alongside a stranger drops the cloak
    const [updated] = await tx
      .update(players)
      .set({
        ...turnFields,
        // Credits move as a SQL delta — never a whole-row snapshot (v2.0.8).
        credits: input.side === "buy" ? dsql`${players.credits} - ${total}` : dsql`${players.credits} + ${total + boostBonus}`,
        xp: gain.xp,
        level: gain.level,
        stats,
        standing,
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, {
      galaxyId: player.galaxyId,
      category: input.side === "buy" ? "npc_trade_buy" : "npc_trade_sell",
      amount: input.side === "buy" ? total : total + boostBonus,
      now,
    });

    await tx
      .insert(npcTradeLedger)
      .values({ npcId: npc.id, playerId: player.id, transactions: 1, updatedAt: now })
      .onConflictDoUpdate({
        target: [npcTradeLedger.npcId, npcTradeLedger.playerId],
        set: { transactions: dsql`${npcTradeLedger.transactions} + 1`, updatedAt: now },
      });
    // Telemetry (#333): a deal answers this trader's hail (once — later deals no-op).
    await resolvePendingEncounter(tx, { playerId: player.id, npcId: npc.id, outcome: "traded", now });

    return {
      player: updated!,
      side: input.side,
      commodity: row.key,
      units: input.units,
      unitPrice,
      total,
      contraband: row.contraband,
      xpGained: gain.gained,
      boostBonus,
      // §4.3: no feed row at all — routine commerce is not a story.
      transactionsRemaining: Math.max(0, input.ctx.config.maxTransactionsPerNpc - (used + 1)),
    };
  });
}

export interface RobResult {
  player: PlayerRow;
  yielded: boolean;
  yieldChance: number;
  winProbability: number;
  /** null when they yielded — no shots fired. */
  combat: { winner: "attacker" | "defender"; seed: number; hullDamage: number; shipDestroyed: boolean } | null;
  lootCredits: number;
  lootCargo: Record<string, number>;
  contrabandLooted: { key: string; units: number } | null;
  consequences: {
    alignmentDelta: number;
    pirateStandingGain: number;
    guildStandingLoss: number;
    wanted: boolean;
    bountyAmount: number;
  };
  xpGained: number;
  mercsDeserted: boolean;
}

/**
 * §5 ROB — yield-or-resist, then the whole consequence ledger, in ONE
 * transaction.
 *
 * Deviation from §10 leg 4's "reuse combat.initiate": the fight is resolved
 * inline over the SAME domain primitives (resolveCombat + the hull spill +
 * the pod + settleCombatOutcome + the one XP path) rather than by calling
 * `initiateCombat`, because that helper opens its own transaction and mints
 * its own resolver loot — which would both split §8.5's single-transaction
 * invariant and pay §5.2's loot twice.
 */
export async function robTrader(
  db: Db,
  input: {
    playerId: string;
    npcId: string;
    ctx: TraderContext;
    roles: RolesConfig;
    mercs: MercenariesConfig;
    progression: ProgressionConfig;
    bounty: BountyConfig;
    npcTables: import("@bbs/domain").NpcTablesConfig;
    xpMultiplier?: number;
    seed?: number;
    turnCost?: number;
    now?: Date;
  }
): Promise<RobResult> {
  const now = input.now ?? new Date();
  const seed = input.seed ?? Math.floor(Math.random() * 2 ** 31);
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new NpcTraderError("NOT_IN_GALAXY", "Not in an active season");
    // Locked: this path despawns or kills the trader, so it must be the only
    // one settling this row (open-items #8).
    const npc = await loadTrader(tx, player, input.npcId, true);
    // §3 amendment: drawing a gun is an aggressive act — same gate, same code
    // as combat.initiate. (TRADE stays legal while immune; parley is not combat.)
    if (isPvpImmune(player.pvpImmuneUntil, now)) throw new NpcTraderError("IMMUNE", "You are under combat immunity");
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new NpcTraderError("NO_ACTIVE_SHIP", noShipMessage(player));

    const region = await regionOf(tx, player.galaxyId, player.sectorNumber);
    const cargo = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
    const { attacker, defender, shipClass } = await buildRobParticipants(tx, {
      player,
      ship,
      npc,
      region,
      ctx: input.ctx,
      roles: input.roles,
      mercs: input.mercs,
      cargo,
    });

    const rng = seededRng(seed);
    const winProbability = previewWinProbability(attacker, defender);
    const yieldChance = robYieldChance(winProbability, input.ctx.config);
    const yielded = rng() < yieldChance;

    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.npcRob, now);
    await breakCloak(tx, player.id);
    // Telemetry (#333): drawing on the trader answers its hail, win or lose.
    await resolvePendingEncounter(tx, { playerId: player.id, npcId: npc.id, outcome: "robbed", now });

    let combat: RobResult["combat"] = null;
    let won = yielded;
    let shipDestroyed = false;
    let hullDamage = 0;
    if (!yielded) {
      const result = resolveCombat(attacker, defender, { allowRetreat: false, rng });
      won = result.winner === "attacker";
      // Equipped bonuses sized the participant pool — they absorb first
      // (applyCombatLossesToRow), so a defensive item never inflates the hit.
      const spill = applyCombatLossesToRow(
        ship,
        sumEquippedBonuses((player.equippedEventItems ?? []) as string[]),
        result.effects.attrition.attacker,
        result.effects.damage.attacker
      );
      hullDamage = spill.hullLoss;
      shipDestroyed = spill.destroyed;
      if (!spill.destroyed) {
        await tx
          .update(ships)
          .set({ fighters: spill.fighters, shields: spill.shields, torps: spill.torps, hull: spill.hull })
          .where(eq(ships.id, ship.id));
        const maxHull = maxStatsFor(shipClass, normalizeTech(ship.upgrades)).hull;
        if (qualifiesVoidScarred(spill.hull, maxHull)) {
          const { grantInsignia } = await import("@bbs/jobs");
          await grantInsignia(tx as never, {
            galaxyId: player.galaxyId,
            playerId: player.id,
            key: "void_scarred",
            grantedBy: "kill",
          });
        }
      }
      if (!won && npcAttritionOf(input.npcTables).persistent) {
        const wounded = applyNpcAttrition(npc.stats as Record<string, number>, {
          fighters: result.effects.attrition.defender.fighters,
          torps: result.effects.attrition.defender.torpedoes,
          shields: result.effects.damage.defender,
        });
        if (wounded) await tx.update(npcs).set({ stats: wounded }).where(eq(npcs.id, npc.id));
      }
      await tx.insert(combatLogs).values({
        galaxyId: player.galaxyId,
        sectorNumber: player.sectorNumber,
        attackerPlayerId: player.id,
        defenderPlayerId: null,
        npcId: npc.id,
        kind: "pve",
        outcome: { seed, winner: result.winner, calculations: result.calculations, effects: result.effects, rob: true },
        occurredAt: now,
      });
      // allowRetreat:false against a non-player defender ⇒ never "escape".
      combat = { winner: won ? "attacker" : "defender", seed, hullDamage, shipDestroyed };
    }

    // ── §5.2 loot (yield or combat win) ────────────────────────────────────
    let lootCredits = 0;
    const lootCargo: Record<string, number> = {};
    let contrabandLooted: { key: string; units: number } | null = null;
    if (won) {
      lootCredits = npcLootCredits(input.npcTables, npc.npcType, npc.tier, rng);
      if (npc.named) lootCredits = Math.floor(lootCredits * input.ctx.config.namedMultiplier);
      lootCredits = boostCredits(lootCredits, player.boosters, now); // Credit Booster (NPC loot)
      if (!shipDestroyed) {
        const volumes = volumeLookup(input.ctx);
        const usedVolume = cargo.reduce((sum, lot) => sum + lot.units * (volumes[lot.commodity] ?? 1), 0);
        const capacity = effectiveHoldsOf(input.ctx.shipCatalog.classes.find((c) => c.key === ship.classKey), ship);
        let free = Math.max(0, capacity - usedVolume);

        const anchors = standardAnchors(input.ctx.market);
        const haul = rollRobCargo(input.ctx.config, npc.tier, Object.keys(anchors), rng, npc.named);
        if (haul) {
          const vol = volumes[haul.commodity] ?? 1;
          const take = Math.min(haul.units, Math.floor(free / vol));
          if (take > 0) {
            free -= take * vol;
            lootCargo[haul.commodity] = take;
            await tx
              .insert(shipCargo)
              .values({ shipId: ship.id, commodity: haul.commodity, units: take, contraband: false })
              .onConflictDoUpdate({
                target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
                set: { units: dsql`${shipCargo.units} + ${take}` },
              });
          }
        }
        // §5.2 contraband: robbery is how pirates source product.
        const carryRoll = rng();
        const traderConfig = input.ctx.config;
        const rows = [...input.ctx.contraband.rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const chance = traderConfig.contraband.carryChanceByRegion[region] ?? 0;
        if (chance > 0 && rows.length > 0 && carryRoll < chance) {
          const row = rows[Math.min(rows.length - 1, Math.floor(rng() * rows.length))]!;
          const span = Math.max(0, traderConfig.contraband.unitsMax - traderConfig.contraband.unitsMin);
          const wanted = traderConfig.contraband.unitsMin + Math.floor(rng() * (span + 1));
          const vol = volumes[row.key] ?? 1;
          const take = Math.min(wanted, Math.floor(free / vol));
          if (take > 0) {
            contrabandLooted = { key: row.key, units: take };
            await tx
              .insert(shipCargo)
              .values({ shipId: ship.id, commodity: row.key, units: take, contraband: true })
              .onConflictDoUpdate({
                target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
                set: { units: dsql`${shipCargo.units} + ${take}` },
              });
          }
        }
      }
      // Yield despawns the trader; a combat win kills it. Either way it's gone.
      await tx
        .update(npcs)
        .set({ alive: false, ...(yielded ? {} : { killedByPlayerId: player.id, killedAt: now }) })
        .where(eq(npcs.id, npc.id));
    }

    // ── §5.3 consequences — one transaction, whatever happened ─────────────
    const consequences = robConsequences(input.ctx.config, { tier: npc.tier, region, named: npc.named });
    const stats = { ...(player.stats as Record<string, number>) };
    const heat = await applyTraderRobberyHeat(tx, {
      robber: player,
      robberStats: stats,
      tier: npc.tier,
      increment: consequences.heatIncrement,
      config: input.bounty,
      now,
    });
    Object.assign(stats, heat.statsPatch);
    // Resolver wins count for the fighter role; a yield is no fight (#582).
    if (won && !yielded) countNpcWin(stats);

    const standing = { ...((player.standing ?? {}) as Record<string, number>) };
    standing.pirate = (standing.pirate ?? 0) + consequences.pirateStandingGain;
    standing.guild = Math.max(0, (standing.guild ?? 0) - consequences.guildStandingLoss);

    const gain = applyXpGain(player, won ? consequences.xp : 0, "combat", input.progression, input.xpMultiplier ?? 1, now);
    await recordXpDaily(tx as never, {
      galaxyId: player.galaxyId,
      playerId: player.id,
      source: "combat",
      gained: gain.gained,
    });

    // Immunity/deaths through THE settlement path (shared with combat.ts).
    const settlement = settleCombatOutcome({
      attacker: { alignment: player.alignment, stats, pvpImmuneUntil: player.pvpImmuneUntil },
      defender: null,
      winner: yielded ? "attacker" : combat!.winner,
      alignmentDelta: { attacker: 0, defender: 0 },
      defenderDestroyed: false,
      now,
    });

    const [updated] = await tx
      .update(players)
      .set({
        ...turnFields,
        ...(shipDestroyed ? { turns: 0 } : {}),
        credits: dsql`${players.credits} + ${lootCredits}`,
        // Alignment through the ONE clamped write path (factions §2).
        alignment: applyAlignmentDeed(settlement.attacker.alignment, consequences.alignmentDelta),
        xp: gain.xp,
        level: gain.level,
        stats: settlement.attacker.stats,
        standing,
        ...(settlement.attacker.pvpImmuneUntil ? { pvpImmuneUntil: settlement.attacker.pvpImmuneUntil } : {}),
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "npc_loot", amount: lootCredits, now });

    if (shipDestroyed) {
      await destroyShipAndEjectPod(tx, { player, shipId: ship.id, cause: "pve", now });
    }

    // §2.3 desert-on-loss: mercenaries follow winners.
    const mercsDeserted = !won && !yielded ? await desertOnLoss(tx, player, input.mercs) : false;

    // §5.3 feed: crowd robbery is silent; a merchant prince is galaxy news.
    if (won && npc.named) {
      await tx.insert(outboxEvents).values({
        galaxyId: player.galaxyId,
        playerId: null, // public
        eventType: "NamedNpcRobbed",
        payload: {
          npcId: npc.id,
          name: npc.name,
          title: npc.title,
          tier: npc.tier,
          robberPlayerId: player.id,
          robberHandle: player.handle,
          lootCredits,
          yielded,
        },
      });
    }

    return {
      player: updated!,
      yielded,
      yieldChance,
      winProbability,
      combat,
      lootCredits,
      lootCargo,
      contrabandLooted,
      consequences: {
        alignmentDelta: consequences.alignmentDelta,
        pirateStandingGain: consequences.pirateStandingGain,
        guildStandingLoss: consequences.guildStandingLoss,
        wanted: consequences.heatIncrement > 0,
        bountyAmount: heat.amount,
      },
      xpGained: gain.gained,
      mercsDeserted,
    };
  });
}
