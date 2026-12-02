/**
 * Planet repository — v1 planet/* port with the B3 decision (transfer is
 * CORP-INTERNAL ONLY) and the C3 policy toggles finally enforced: corp
 * members' storage access obeys `policies.storage.deposit/withdraw`, and
 * structure builds by non-owners obey `policies.planet.build` (plus the v1
 * Leader/Officer rule).
 *
 * Starbase vaults + the corp ship pool live in starbase.ts (item 23).
 */
import { and, eq, isNull, sql as dsql } from "drizzle-orm";
import { corps, deployables, galaxies, outboxEvents, planets, players, pooledShips, ports, portStock, sectorVisits, sectors, shipCargo, ships, type Db } from "@bbs/db";
import {
  blendAvgCost,
  colonizeXp,
  DEFAULT_CYCLE_INTERVAL_HOURS,
  depositProduction,
  structureBuildXp,
  TURN_COSTS,
  abilityValueOf,
  applyAlignmentDeed,
  applyDamageWithHullSpill,
  effectiveHoldsOf,
  exportDividend,
  garrisonCapFor,
  isPvpImmune,
  maxMinesLayable,
  canUseCorpStorage,
  canUseCorpGarrison,
  normalizeTech,
  planMineLay,
  planetDefenseConfig,
  layMinesLevelGate,
  planetArmoryConfig,
  planArmoryLoad,
  armoryTorpCapFor,
  armoryGarrisonReserve,
  maxStatsFor,
  type ArmoryLoadBlocker,
  tradingPostSalesConfig,
  planetProduction,
  planetRaidLoot,
  effectiveSectorCap,
  planetWalletSteal,
  populationCapFor,
  populationGrowth,
  resolvePlanetSiege,
  storageCapFor,
  storageUsed,
  structureCost,
  structureCostsThrough,
  legendUnlockFor,
  starbaseStructureLevel,
  structureLevelBlock,
  structureLevelCap,
  structureLevelGates,
  validatePlanetConfig,
  validatePlanetName,
  projectStructurePayback,
  projectTradingPostPayback,
  tradingPostAnchor,
  tradingPostRestockConfig,
  type CommodityUnitValues,
  type MarketCatalog,
  type StructurePayback,
  type TradingPostPayback,
  type MineLayBlocker,
  type OrdnanceCatalog,
  type PlanetConfig,
  type PlanetStructures,
  type ProgressionConfig,
  type ShipCatalog,
} from "@bbs/domain";
import { levelBlockReason } from "../util/gates.js";
import { applyXpGain, recordXpDaily } from "../util/xp.js";
import { getProgressionConfig, getXpMultiplier } from "./config.js";
import { TRADING_POST, tradingPostSaleUnitPrice } from "@bbs/jobs";
import type { PlayerRow, ShipRow } from "./players.js";
import { destroyShipAndEjectPod, noShipMessage, withDeath } from "./destruction.js";
import { spendTurns } from "./turns.js";
import { dispatchEventAction } from "./events.js";
import { OrdnanceError, assertDeployable } from "./ordnance.js";
import { autoLaunch, breakCloak } from "./items.js";
import { accessOf, corpMatePlayerIds, corpPoliciesOf, corpRoleOf, ownerCorpOf } from "./corpAccess.js";
import { aggressorImmunityViolation } from "./pvpGates.js";
import { recordCreditFlow } from "@bbs/jobs";

/** #378 — one extended structure level as the planet screen renders it. */
export interface StructureLevelGateView {
  level: number;
  /** Captain level it needs (already clamped to the season cap), or null. */
  minLevel: number | null;
  /** Legend rank it needs, or null. */
  minLegend: number | null;
  unlocked: boolean;
  blockedReason: string | null;
}

export class PlanetError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NO_SUCH_PLANET"
      | "NOT_HERE"
      | "ALREADY_OWNED"
      | "ALIGNMENT_GATE"
      | "INSUFFICIENT_CREDITS"
      | "NOT_YOURS"
      | "FORBIDDEN"
      | "MAXED"
      | "CITADEL_GATE"
      // #378 — structure levels 6–8 carry a captain gate (level / Legend).
      | "STRUCTURE_LEVEL_GATE"
      | "STORAGE_FULL"
      | "INSUFFICIENT_STORED"
      | "INSUFFICIENT_CARGO"
      | "NO_ACTIVE_SHIP"
      | "BAD_TARGET"
      | "STARBASE_RULES"
      | "NOTHING_READY"
      | "PVP_DISABLED"
      | "TRUCE"
      | "CORP_BLOCKED"
      | "IMMUNE"
      | "GARRISON_STANDS"
      | "BAD_NAME"
      // Planetary minelaying (planet-sector-defense spec §7).
      | "LAY_DISABLED"
      | "NO_BARRACKS"
      | "BAD_QUANTITY"
      | "INSUFFICIENT_GARRISON"
      | "NO_DEPLOY_ZONE"
      | "SECTOR_CAP"
      | "PLAYER_CAP"
      // Planet armory (#376).
      | "NOT_LANDED"
      | "NOTHING_TO_LOAD"
      | "BAYS_FULL",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type PlanetRow = typeof planets.$inferSelect;

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new PlanetError("NOT_IN_GALAXY", "Not in an active season");
  return row;
}

async function lockPlanet(tx: Tx, player: PlayerRow, planetId: string, colocated = true): Promise<PlanetRow> {
  const [planet] = await tx
    .select()
    .from(planets)
    .where(and(eq(planets.id, planetId), eq(planets.galaxyId, player.galaxyId)))
    .for("update");
  if (!planet) throw new PlanetError("NO_SUCH_PLANET", "No such planet");
  if (colocated && planet.sectorNumber !== player.sectorNumber) throw new PlanetError("NOT_HERE", "You must be at the planet");
  return planet;
}

export async function claimPlanet(
  db: Db,
  input: { playerId: string; planetId: string; config: PlanetConfig; now?: Date }
): Promise<{ player: PlayerRow; planet: PlanetRow }> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    if (planet.ownerPlayerId) throw new PlanetError("ALREADY_OWNED", "That planet is already claimed");

    const [sector] = await tx
      .select()
      .from(sectors)
      .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, planet.sectorNumber)))
      .limit(1);
    // v1 alignment gates: fed territory needs ≥ +100, pirate needs ≤ −100.
    if (sector?.territory === "federation" && player.alignment < config.claimAlignmentGate) {
      throw new PlanetError("ALIGNMENT_GATE", "The Federation does not grant deeds to the unaligned");
    }
    if (sector?.territory === "pirate" && player.alignment > -config.claimAlignmentGate) {
      throw new PlanetError("ALIGNMENT_GATE", "Pirate space does not welcome lawful settlers");
    }
    if (player.credits < config.claimCost) {
      throw new PlanetError("INSUFFICIENT_CREDITS", `Claiming costs ${config.claimCost} credits`);
    }

    const turnFields = await spendTurns(tx, player, config.claimTurnCost, now);
    // The v1 "collectible immediately" first batch — under auto-collect
    // (2026-09-22) it lands straight in storage like every later cycle.
    const firstBatch = depositProduction({ fuel: 0, organics: 0, equipment: 0 }, config.baseStorageCap, planetProduction(config, {
      structures: {},
      population: config.startPopulation,
      populationCap: config.basePopulationCap,
      region: sector?.region ?? "middle",
    }));
    const alignmentReward =
      sector?.territory === "federation" ? config.claimAlignmentReward : sector?.territory === "pirate" ? -config.claimAlignmentReward : 0;

    const [updatedPlanet] = await tx
      .update(planets)
      .set({
        ownerPlayerId: player.id,
        claimedAt: now,
        // Provenance (audit): claim is the one path that also stamps
        // claimed_at — transfer and capture move acquired_* only, so
        // claimed_at stays honestly "when it was first taken from the wild".
        acquiredAt: now,
        acquiredFromPlayerId: null,
        acquiredVia: "claim",
        truceUntil: new Date(now.getTime() + config.claimTruceHours * 3600_000),
        population: config.startPopulation,
        populationCap: config.basePopulationCap,
        storage: firstBatch.storage,
        // A fresh deed inherits NOTHING from a previous holder: the release
        // path clears these, but claim is the write that must be true on its
        // own (legacy rows released before the shared release existed).
        storageCost: {},
        isStarbase: false,
        vaultCredits: 0,
        vaultItems: {},
        storageCap: config.baseStorageCap,
        structures: {},
        garrison: 0,
        armoryTorps: 0,
        productionReady: false, // auto-collect: nothing is ever staged
        dailyOutput: firstBatch.deposited,
        nextTick: now,
      })
      .where(eq(planets.id, planet.id))
      .returning();
    // A starbase pool keyed to this planet belonged to the old holder's corp.
    await tx.delete(pooledShips).where(eq(pooledShips.planetId, planet.id));
    // planetsColonized counts claims from the wild only — capture/transfer
    // move deeds, they don't colonize. The season-awards planetsOwned
    // category and the profile card both read this key.
    const claimStats = { ...(player.stats as Record<string, number>) };
    claimStats.planetsColonized = (claimStats.planetsColonized ?? 0) + 1;
    const [updatedPlayer] = await tx
      .update(players)
      .set({
        ...turnFields,
        credits: player.credits - config.claimCost,
        alignment: applyAlignmentDeed(player.alignment, alignmentReward),
        stats: claimStats,
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "planet_claim", amount: config.claimCost, now });
    // PUBLIC galaxy story (feed.ts): playerId null = everyone's feed.
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: null,
      eventType: "PlanetClaimed",
      // playerId carried explicitly: this is the anchor event every downstream
      // ownership inference starts from, and a handle is neither stable
      // (renameCaptain) nor unique over time (the index is partial on leftAt).
      // NO sector (#338): a planet's location is its owner's secret. The
      // claimer's own copy of where it is lives on planets.mine.
      payload: { planetId: planet.id, planetName: planet.name, handle: player.handle, playerId: player.id },
    });
    await dispatchEventAction(tx, player, "planet_claimed", { location: planet.sectorNumber }, now);
    return { player: updatedPlayer!, planet: updatedPlanet! };
  });
}

export async function buildStructure(
  db: Db,
  input: {
    playerId: string;
    planetId: string;
    structure: string;
    config: PlanetConfig;
    /** Target level after the build (#587). Omit / current+1 = legacy single step. */
    toLevel?: number;
    now?: Date;
  }
): Promise<{ player: PlayerRow; planet: PlanetRow; level: number; cost: number; xpGained: number }> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    // v1 rule: corp Leader/Officer may manage; C3 wires planet.build for members.
    await requirePlanetBuildRights(tx, planet, player);

    const structures = { ...(planet.structures as PlanetStructures) };
    const current = structures[input.structure] ?? 0;
    if (!config.structures[input.structure]) throw new PlanetError("NO_SUCH_PLANET", `Unknown structure ${input.structure}`);
    const levelCap = structureLevelCap(config);
    if (current >= levelCap) throw new PlanetError("MAXED", `${input.structure} is at maximum level`);
    if (
      input.structure === "citadel" &&
      ((structures.factory ?? 0) < config.citadelGateLevel || (structures.shield ?? 0) < config.citadelGateLevel)
    ) {
      throw new PlanetError("CITADEL_GATE", `Citadels need factory and shield at level ${config.citadelGateLevel}`);
    }
    const toLevel = input.toLevel ?? current + 1;
    if (!Number.isInteger(toLevel) || toLevel <= current) {
      throw new PlanetError("BAD_QUANTITY", `Target level must be above the current level (${current})`);
    }
    if (toLevel > levelCap) throw new PlanetError("MAXED", `${input.structure} caps at level ${levelCap}`);
    const [progression, xpMultiplier] = await Promise.all([
      getProgressionConfig(tx as never, player.galaxyId),
      getXpMultiplier(tx as never, player.galaxyId),
    ]);
    // #378: every level in the jump carries the BUILDER's captain gate
    // (L80 / L100 / Legend 10) — the one domain check, same text as the preview.
    for (let level = current + 1; level <= toLevel; level++) {
      const levelBlock = structureLevelBlock(config, level, player, progression);
      if (levelBlock) throw new PlanetError("STRUCTURE_LEVEL_GATE", levelBlock.reason);
    }
    const { steps, totalCost: cost } = structureCostsThrough(config, input.structure, current, toLevel);
    if (steps.length === 0) throw new PlanetError("BAD_QUANTITY", `Nothing to build toward level ${toLevel}`);
    if (player.credits < cost) {
      throw new PlanetError("INSUFFICIENT_CREDITS", `Levels ${current + 1}–${toLevel} cost ${cost} credits`);
    }

    structures[input.structure] = toLevel;
    const levelsBought = toLevel - current;
    const turnFields = await spendTurns(tx, player, config.structureTurnCost * levelsBought, now);
    // Progression `planets` source (2026-09-22): award per level reached in the
    // jump, through THE one award path (weight × season multiplier) + telemetry.
    let xpPlayer = player;
    let xpGained = 0;
    for (const step of steps) {
      const gain = applyXpGain(
        xpPlayer,
        structureBuildXp(config, input.structure, step.level),
        "planets",
        progression,
        xpMultiplier,
        now
      );
      xpGained += gain.gained;
      xpPlayer = { ...xpPlayer, xp: gain.xp, level: gain.level };
    }
    if (xpGained > 0) {
      await recordXpDaily(tx as never, { galaxyId: player.galaxyId, playerId: player.id, source: "planets", gained: xpGained, now });
    }
    const [updatedPlanet] = await tx
      .update(planets)
      .set({
        structures,
        storageCap: storageCapFor(config, structures),
        populationCap: populationCapFor(config, structures),
      })
      .where(eq(planets.id, planet.id))
      .returning();
    const [updatedPlayer] = await tx
      .update(players)
      .set({ ...turnFields, credits: player.credits - cost, xp: xpPlayer.xp, level: xpPlayer.level })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "planet_structure", amount: cost, now });
    // Mission objectives on planet_upgraded — one dispatch per level bought
    // so a jump still advances multi-count goals honestly.
    for (const step of steps) {
      await dispatchEventAction(tx, updatedPlayer!, "planet_upgraded", { location: planet.sectorNumber, amount: step.level }, now);
    }
    return { player: updatedPlayer!, planet: updatedPlanet!, level: toLevel, cost, xpGained };
  });
}

// ── Planetary minelaying (planet-sector-defense spec §7, ACCEPTED 2026-08-04) ──

/** The mines catalog row — planet-laid mines are ORDINARY mines (§7.6.2). */
function minesRowOf(catalog: OrdnanceCatalog) {
  const row = catalog.types.find((t) => t.key === "mines");
  if (!row) throw new PlanetError("LAY_DISABLED", "This galaxy's ordnance catalog has no mines");
  return row;
}

/**
 * The corp gate for acting on a member's planet — §7.4 reuses the existing
 * `policies.planet.build` key rather than inventing one, and keeps
 * buildStructure's v1 Leader/Officer rank bypass so the two planet-write
 * paths cannot drift apart.
 */
async function planetBuildBlock(tx: Tx | Db, planet: PlanetRow, player: PlayerRow): Promise<PlanetError | null> {
  const access = await accessOf(tx, planet, player);
  if (access.isOwner) return null;
  if (!access.isCorpMember) return new PlanetError("NOT_YOURS", "Not your planet");
  const role = await corpRoleOf(tx, access.corpId!, player.id);
  const rank = role === "leader" || role === "officer";
  const policies = await corpPoliciesOf(tx, access.corpId!);
  if (!rank && !policies.planet.build) return new PlanetError("FORBIDDEN", "The corp does not allow member construction");
  return null;
}

/** The write-path gate; getPlanetInfo's preview reads planetBuildBlock itself. */
async function requirePlanetBuildRights(tx: Tx, planet: PlanetRow, player: PlayerRow): Promise<void> {
  const block = await planetBuildBlock(tx, planet, player);
  if (block) throw block;
}

/** Sum of a kind already deployed in a sector / owned by one player. */
async function deployedQuantity(
  tx: Tx | Db,
  where: { galaxyId: string; kind: string; sectorNumber?: number; ownerPlayerId?: string }
): Promise<number> {
  const clauses = [eq(deployables.galaxyId, where.galaxyId), eq(deployables.kind, where.kind)];
  if (where.sectorNumber !== undefined) clauses.push(eq(deployables.sectorNumber, where.sectorNumber));
  if (where.ownerPlayerId !== undefined) clauses.push(eq(deployables.ownerPlayerId, where.ownerPlayerId));
  const [row] = await tx
    .select({ n: dsql<number>`coalesce(sum(${deployables.quantity}), 0)::int` })
    .from(deployables)
    .where(and(...clauses));
  return row?.n ?? 0;
}

/** First blocker wins, so the client always gets the actionable reason. */
function throwMineLayBlocker(
  blocker: MineLayBlocker,
  ctx: { mines: number; fightersSpent: number; credits: number; garrison: number; minBarracksLevel: number; maxMinesPerLay: number }
): never {
  switch (blocker) {
    case "DISABLED":
      throw new PlanetError("LAY_DISABLED", "Planetary minelaying is disabled this season");
    case "BAD_QUANTITY":
      throw new PlanetError("BAD_QUANTITY", "Lay at least one mine");
    case "OVER_MAX_PER_LAY":
      throw new PlanetError("BAD_QUANTITY", `At most ${ctx.maxMinesPerLay} mines per lay`);
    case "NO_BARRACKS":
      throw new PlanetError("NO_BARRACKS", `Minelaying needs a barracks at level ${ctx.minBarracksLevel} or better`);
    case "INSUFFICIENT_GARRISON":
      throw new PlanetError(
        "INSUFFICIENT_GARRISON",
        `${ctx.mines} mines cost ${ctx.fightersSpent} garrison fighters — the garrison is ${ctx.garrison}`
      );
    case "INSUFFICIENT_CREDITS":
      throw new PlanetError("INSUFFICIENT_CREDITS", `${ctx.mines} mines cost ${ctx.credits} credits`);
  }
}

/**
 * Convert garrison fighters into catalog mines in the planet's OWN sector
 * (spec §7.1). The rows written are `kind = "mines"` owned by the PLANET
 * OWNER and are indistinguishable from ship-laid mines to every reader — the
 * entry trigger (`applyEntryTriggers`, still the only entry-damage path),
 * `nav.scan`, `ordnance.attack` and the daily decay all pick them up with no
 * change at all. That is the whole reason §7 was built instead of §5.
 *
 * One-way by design: the fighters leave the siege garrison for good, so a
 * planet that mines its approaches defends measurably worse (§7.6.6).
 */
export async function layPlanetMines(
  db: Db,
  input: {
    playerId: string;
    planetId: string;
    mines: number;
    config: PlanetConfig;
    ordnance: OrdnanceCatalog;
    turnCost?: number;
    now?: Date;
  }
): Promise<{
  player: PlayerRow;
  planet: PlanetRow;
  mines: number;
  fightersSpent: number;
  creditsSpent: number;
  garrison: number;
  sectorMines: number;
}> {
  const now = input.now ?? new Date();
  const defense = planetDefenseConfig(input.config);
  const type = minesRowOf(input.ordnance);
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    if (!planet.ownerPlayerId) throw new PlanetError("NOT_YOURS", "Unclaimed planets have no garrison to spend");
    await requirePlanetBuildRights(tx, planet, player);

    const structures = planet.structures as PlanetStructures;
    const plan = planMineLay(
      {
        garrison: planet.garrison,
        barracksLevel: structures.barracks ?? 0,
        spendableCredits: player.credits + player.bankCredits,
      },
      input.mines,
      defense
    );
    if (plan.errors.length > 0) {
      throwMineLayBlocker(plan.errors[0]!, {
        mines: input.mines,
        fightersSpent: plan.fightersSpent,
        credits: plan.credits,
        garrison: planet.garrison,
        minBarracksLevel: defense.minBarracksLevel,
        maxMinesPerLay: defense.maxMinesPerLay,
      });
    }

    // No-deploy zones are absolute and unchanged (§7.6.4) — the SAME check
    // ship-laid mines pass, raising the same message.
    try {
      await assertDeployable(tx, player, input.ordnance);
    } catch (err) {
      if (err instanceof OrdnanceError) throw new PlanetError("NO_DEPLOY_ZONE", err.message);
      throw err;
    }

    // Catalog caps bind exactly as they do for bought mines (§7.6.3): planet
    // mines are NOT a separate pool. The player cap is the OWNER's, because
    // the rows are owned by the owner even when a corp-mate lays them.
    const ownerId = planet.ownerPlayerId;
    const sectorTotal = await deployedQuantity(tx, {
      galaxyId: planet.galaxyId,
      kind: "mines",
      sectorNumber: planet.sectorNumber,
    });
    // The rows belong to the planet's owner, who by definition owns a planet
    // in this sector — so the owned-planet bonus (ruling 2026-09-22) applies,
    // exactly as it does for that owner's bought-mine deploys here.
    const sectorCapHere = effectiveSectorCap(type, !!ownerId);
    if (sectorTotal + plan.mines > sectorCapHere) {
      throw new PlanetError("SECTOR_CAP", `Sector cap for ${type.name} is ${sectorCapHere}`);
    }
    const ownerTotal = await deployedQuantity(tx, { galaxyId: planet.galaxyId, kind: "mines", ownerPlayerId: ownerId });
    if (ownerTotal + plan.mines > type.playerCap) {
      throw new PlanetError("PLAYER_CAP", `The owner's cap for ${type.name} is ${type.playerCap}`);
    }

    // Turns first: spendTurns throws before anything is written.
    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.planetLayMines, now);
    await breakCloak(tx, player.id); // laying ordnance drops the cloak (v1 #815)

    const [existing] = await tx
      .select()
      .from(deployables)
      .where(
        and(
          eq(deployables.galaxyId, planet.galaxyId),
          eq(deployables.sectorNumber, planet.sectorNumber),
          eq(deployables.ownerPlayerId, ownerId),
          eq(deployables.kind, "mines")
        )
      )
      .limit(1);
    if (existing) {
      await tx
        .update(deployables)
        .set({ quantity: dsql`${deployables.quantity} + ${plan.mines}` })
        .where(eq(deployables.id, existing.id));
    } else {
      await tx.insert(deployables).values({
        galaxyId: planet.galaxyId,
        sectorNumber: planet.sectorNumber,
        ownerPlayerId: ownerId,
        kind: "mines",
        // Mines carry expiryHours null — they decay, they do not expire.
        quantity: plan.mines,
        expiresAt: null,
      });
    }

    // Garrison and credits move as SQL deltas under the row locks — never a
    // snapshot overwrite, so a concurrent tick's garrison regen is not lost.
    const [updatedPlanet] = await tx
      .update(planets)
      .set({ garrison: dsql`${planets.garrison} - ${plan.fightersSpent}` })
      .where(eq(planets.id, planet.id))
      .returning();
    const fromWallet = Math.min(player.credits, plan.credits);
    const fromBank = plan.credits - fromWallet;
    const [updatedPlayer] = await tx
      .update(players)
      .set({
        ...turnFields,
        credits: dsql`${players.credits} - ${fromWallet}`,
        bankCredits: dsql`${players.bankCredits} - ${fromBank}`,
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "planet_mines", amount: plan.credits, now });

    await tx.insert(outboxEvents).values({
      galaxyId: planet.galaxyId,
      playerId: player.id, // private lane — minelaying is never announced
      eventType: "PlanetMinesLaid",
      payload: {
        planetId: planet.id,
        planetName: planet.name,
        sectorNumber: planet.sectorNumber,
        mines: plan.mines,
        fightersSpent: plan.fightersSpent,
        credits: plan.credits,
        garrison: updatedPlanet!.garrison,
        // §7.6.8: the ACTOR is audited, never the owner.
        actorPlayerId: player.id,
        ownerPlayerId: ownerId,
      },
    });

    return {
      player: updatedPlayer!,
      planet: updatedPlanet!,
      mines: plan.mines,
      fightersSpent: plan.fightersSpent,
      creditsSpent: plan.credits,
      garrison: updatedPlanet!.garrison,
      sectorMines: sectorTotal + plan.mines,
    };
  });
}

/**
 * Armory rights (#376). Loading INTO a ship is a WITHDRAWAL from the planet,
 * so it obeys the #409 garrison rule: the owner always; a corpmate with rank
 * or under the corp's planet.build toggle; strangers never.
 */
async function armoryLoadBlock(
  tx: Tx | Db,
  planet: PlanetRow,
  player: PlayerRow,
): Promise<PlanetError | null> {
  if (!planet.ownerPlayerId)
    return new PlanetError("NOT_YOURS", "Unclaimed planets have no armory");
  const access = await accessOf(tx, planet, player);
  if (access.isOwner) return null;
  if (!access.isCorpMember) return new PlanetError("NOT_YOURS", "Not your planet");
  const [role, policies] = await Promise.all([
    corpRoleOf(tx, access.corpId!, player.id),
    corpPoliciesOf(tx, access.corpId!),
  ]);
  if (!canUseCorpGarrison(role, policies, "withdraw")) {
    return new PlanetError(
      "FORBIDDEN",
      "The corp policy doesn't let members draw from a corpmate's armory",
    );
  }
  return null;
}

/** Room left in a ship's fighter/torp bays (THE one max-stats path, purchased tiers included). */
function shipBayRoom(
  ship: Pick<ShipRow, "classKey" | "upgrades" | "fighters" | "torps">,
  catalog: ShipCatalog,
): { fighters: number; torps: number } {
  const shipClass = catalog.classes.find((c) => c.key === ship.classKey);
  if (!shipClass) return { fighters: 0, torps: 0 };
  const max = maxStatsFor(shipClass, normalizeTech(ship.upgrades));
  return {
    fighters: Math.max(0, max.fighters - ship.fighters),
    torps: Math.max(0, max.torps - ship.torps),
  };
}

const ARMORY_BLOCKER_MESSAGES: Record<
  ArmoryLoadBlocker,
  (ctx: { minBarracksLevel: number; reserve: number }) => [PlanetError["code"], string]
> = {
  NO_BARRACKS: (c) => [
    "NO_BARRACKS",
    `The armory needs a barracks at level ${c.minBarracksLevel} or better`,
  ],
  BAD_QUANTITY: () => ["BAD_QUANTITY", "Load at least one fighter or torpedo"],
  NOTHING_TO_LOAD: (c) => [
    "NOTHING_TO_LOAD",
    `Nothing to load — the armory is empty and the garrison keeps its ${c.reserve}-fighter reserve`,
  ],
  BAYS_FULL: () => ["BAYS_FULL", "Your fighter and torpedo bays are already full"],
};

/**
 * Load the planet armory (#376): fighters above the garrison reserve and
 * armory torpedoes move onto the caller's ACTIVE ship, which must be LANDED
 * on this planet. 1 turn (TURN_COSTS.planetLoadArmory). Quantities clamp to
 * what the planet can spare and what the bays hold, like restock. No credits
 * move — the barracks built these for free; that IS the feature.
 */
export async function loadPlanetArmory(
  db: Db,
  input: {
    playerId: string;
    planetId: string;
    fighters: number;
    torps: number;
    config: PlanetConfig;
    catalog: ShipCatalog;
    turnCost?: number;
    now?: Date;
  },
): Promise<{
  player: PlayerRow;
  planet: PlanetRow;
  ship: ShipRow;
  loaded: { fighters: number; torps: number };
}> {
  const now = input.now ?? new Date();
  const armory = planetArmoryConfig(input.config);
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    // Rights BEFORE location: a stranger learns nothing about where the planet
    // is (#338) — lockPlanet's NOT_HERE is never reached for them.
    const planet = await lockPlanet(tx, player, input.planetId, false);
    const block = await armoryLoadBlock(tx, planet, player);
    if (block) throw block;
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new PlanetError("NO_ACTIVE_SHIP", noShipMessage(player));
    if (ship.landedOnPlanet !== planet.id || planet.sectorNumber !== player.sectorNumber) {
      throw new PlanetError("NOT_LANDED", "Land on the planet to load from its armory");
    }

    const structures = planet.structures as PlanetStructures;
    const plan = planArmoryLoad(
      {
        garrison: planet.garrison,
        garrisonCap: garrisonCapFor(input.config, structures),
        armoryTorps: planet.armoryTorps,
        barracksLevel: structures.barracks ?? 0,
        shipRoom: shipBayRoom(ship, input.catalog),
      },
      { fighters: input.fighters, torps: input.torps },
      armory,
    );
    if (plan.errors.length > 0) {
      const [code, message] = ARMORY_BLOCKER_MESSAGES[plan.errors[0]!]({
        minBarracksLevel: armory.minBarracksLevel,
        reserve: plan.reserve,
      });
      throw new PlanetError(code, message);
    }

    // Turns first: spendTurns throws before anything is written.
    const turnFields = await spendTurns(
      tx,
      player,
      input.turnCost ?? TURN_COSTS.planetLoadArmory,
      now,
    );
    await breakCloak(tx, player.id); // any deliberate act drops the cloak (v1 #815)

    // SQL deltas under the row locks — a concurrent tick's production is never lost.
    const [updatedPlanet] = await tx
      .update(planets)
      .set({
        garrison: dsql`${planets.garrison} - ${plan.fighters}`,
        armoryTorps: dsql`${planets.armoryTorps} - ${plan.torps}`,
      })
      .where(eq(planets.id, planet.id))
      .returning();
    const [updatedShip] = await tx
      .update(ships)
      .set({
        fighters: dsql`${ships.fighters} + ${plan.fighters}`,
        torps: dsql`${ships.torps} + ${plan.torps}`,
      })
      .where(eq(ships.id, ship.id))
      .returning();
    const [updatedPlayer] = await tx
      .update(players)
      .set({ ...turnFields })
      .where(eq(players.id, player.id))
      .returning();

    await tx.insert(outboxEvents).values({
      galaxyId: planet.galaxyId,
      playerId: player.id, // private lane — never announced (#338: the payload names no sector)
      eventType: "PlanetArmoryLoaded",
      payload: {
        planetId: planet.id,
        planetName: planet.name,
        fighters: plan.fighters,
        torps: plan.torps,
        garrison: updatedPlanet!.garrison,
        armoryTorps: updatedPlanet!.armoryTorps,
        actorPlayerId: player.id,
        ownerPlayerId: planet.ownerPlayerId,
      },
    });
    return {
      player: updatedPlayer!,
      planet: updatedPlanet!,
      ship: updatedShip!,
      loaded: { fighters: plan.fighters, torps: plan.torps },
    };
  });
}

/** Deposit/withdraw between ship cargo and planet storage (0 turns, policy-gated for members). */
export async function transferStorage(
  db: Db,
  input: { playerId: string; planetId: string; commodity: string; units: number; direction: "deposit" | "withdraw"; volumes: Record<string, number>; shipCatalog: ShipCatalog }
): Promise<{ planet: PlanetRow; cargo: Array<{ commodity: string; units: number }> }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    const access = await accessOf(tx, planet, player);
    if (!access.isOwner && !access.isCorpMember) throw new PlanetError("NOT_YOURS", "Not your planet");
    if (access.isCorpMember) {
      const [role, policies] = await Promise.all([corpRoleOf(tx, access.corpId!, player.id), corpPoliciesOf(tx, access.corpId!)]);
      if (!canUseCorpStorage(role, policies, input.direction)) throw new PlanetError("FORBIDDEN", `The corp storage policy blocks member ${input.direction}s`);
    }

    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new PlanetError("NO_ACTIVE_SHIP", "No active ship");

    const storage = { ...(planet.storage as Record<string, number>) };
    // Cost basis travels WITH the goods. Without this a planet round trip
    // silently reset avgCost to 0 and every later sale reported pure profit.
    const storageCost = { ...(planet.storageCost as Record<string, number>) };
    const vol = input.volumes[input.commodity] ?? 1;

    if (input.direction === "deposit") {
      const lot = await tx
        .select()
        .from(shipCargo)
        .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.commodity), eq(shipCargo.contraband, false)))
        .limit(1);
      if (!lot[0] || lot[0].units < input.units) throw new PlanetError("INSUFFICIENT_CARGO", "Not enough cargo aboard");
      if (storageUsed(storage) + input.units * vol > planet.storageCap) {
        throw new PlanetError("STORAGE_FULL", "Planet storage cannot hold that");
      }
      const heldUnits = storage[input.commodity] ?? 0;
      storageCost[input.commodity] = blendAvgCost(
        heldUnits,
        storageCost[input.commodity] ?? 0,
        input.units,
        input.units * lot[0].avgCost
      );
      storage[input.commodity] = heldUnits + input.units;
      if (lot[0].units === input.units) {
        await tx.delete(shipCargo).where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.commodity), eq(shipCargo.contraband, false)));
      } else {
        await tx
          .update(shipCargo)
          .set({ units: lot[0].units - input.units })
          .where(and(eq(shipCargo.shipId, ship.id), eq(shipCargo.commodity, input.commodity), eq(shipCargo.contraband, false)));
      }
    } else {
      if ((storage[input.commodity] ?? 0) < input.units) throw new PlanetError("INSUFFICIENT_STORED", "Not that much in storage");
      const cargoRows = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
      const used = cargoRows.reduce((s, l) => s + l.units * (input.volumes[l.commodity] ?? 1), 0);
      // Effective capacity — one path (cargo_compressors bonus included).
      const capacity = effectiveHoldsOf(input.shipCatalog.classes.find((c) => c.key === ship.classKey), ship);
      if (used + input.units * vol > capacity) throw new PlanetError("INSUFFICIENT_CARGO", "Not enough cargo space");
      storage[input.commodity] = (storage[input.commodity] ?? 0) - input.units;
      const unitBasis = storageCost[input.commodity] ?? 0;
      const existingLot = cargoRows.find((l) => l.commodity === input.commodity && !l.contraband);
      const blended = existingLot
        ? blendAvgCost(existingLot.units, existingLot.avgCost, input.units, input.units * unitBasis)
        : unitBasis;
      await tx
        .insert(shipCargo)
        .values({ shipId: ship.id, commodity: input.commodity, units: input.units, contraband: false, avgCost: blended })
        .onConflictDoUpdate({
          target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
          set: { units: dsql`${shipCargo.units} + ${input.units}`, avgCost: blended },
        });
    }

    const [updatedPlanet] = await tx.update(planets).set({ storage, storageCost }).where(eq(planets.id, planet.id)).returning();
    const cargo = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
    return { planet: updatedPlanet!, cargo: cargo.map((l) => ({ commodity: l.commodity, units: l.units })) };
  });
}

/**
 * LEGACY: collect staged production into storage (0 turns; equipment double
 * volume; scales to fit). Since auto-collect (ruling 2026-09-22) the tick
 * deposits every cycle straight into storage and never stages, so this only
 * ever finds work on a row staged before that deploy (productionReady=true)
 * — kept so older clients' Collect button fails honestly (NOTHING_READY)
 * instead of 404ing. Hauling is transferStorage, untouched.
 */
export async function collectProduction(
  db: Db,
  input: { playerId: string; planetId: string; config: PlanetConfig; now?: Date }
): Promise<{ planet: PlanetRow; collected: Record<string, number> }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    const access = await accessOf(tx, planet, player);
    if (!access.isOwner && !access.isCorpMember) throw new PlanetError("NOT_YOURS", "Not your planet");
    if (!planet.productionReady) throw new PlanetError("NOTHING_READY", "Production is still running");

    const [sector] = await tx
      .select({ region: sectors.region })
      .from(sectors)
      .where(and(eq(sectors.galaxyId, planet.galaxyId), eq(sectors.number, planet.sectorNumber)))
      .limit(1);
    const staged: Record<string, number> = Object.keys(planet.dailyOutput as object).length
      ? (planet.dailyOutput as Record<string, number>)
      : planetProduction(input.config, {
          structures: planet.structures as PlanetStructures,
          population: planet.population,
          populationCap: planet.populationCap,
          region: sector?.region ?? "middle",
        });

    const storage = { ...(planet.storage as Record<string, number>) };
    const free = planet.storageCap - storageUsed(storage);
    const stagedVolume = (staged.fuel ?? 0) + (staged.organics ?? 0) + (staged.equipment ?? 0) * 2;
    if (free <= 0) throw new PlanetError("STORAGE_FULL", "Planet storage is full");
    const ratio = stagedVolume > free ? free / stagedVolume : 1;
    const collected: Record<string, number> = {};
    for (const key of ["fuel", "organics", "equipment"]) {
      collected[key] = Math.floor((staged[key] ?? 0) * ratio);
      storage[key] = (storage[key] ?? 0) + collected[key]!;
    }

    const [updatedPlanet] = await tx
      .update(planets)
      // nextTick is the TICK's field, never collect's: stamping the next
      // boundary here meant a collect in the gap between a 4h boundary and
      // the tick reaching this planet pushed nextTick past that tick, which
      // then skipped the planet — a forfeited cycle. The per-galaxy boundary
      // claim (claimTickBoundary) is what dedupes production.
      .set({ storage, dailyOutput: {}, productionReady: false })
      .where(eq(planets.id, planet.id))
      .returning();
    return { planet: updatedPlanet!, collected };
  });
}

/**
 * Colonize (walkthrough item 24): transfer Mining Workers from the player's
 * inventory into the planet's population, 1-for-1. Owner or corp member,
 * in-sector, 0 turns. Deployment clamps at populationCap — the excess stays
 * in inventory (you never lose workers to a full habitat).
 */
export async function colonizePlanet(
  db: Db,
  input: { playerId: string; planetId: string; workers: number; config: PlanetConfig }
): Promise<{ player: PlayerRow; planet: PlanetRow; deployed: number }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    const access = await accessOf(tx, planet, player);
    if (!access.isOwner && !access.isCorpMember) throw new PlanetError("NOT_YOURS", "Not your planet");

    const inventory = { ...((player.inventory ?? {}) as Record<string, number>) };
    const aboard = inventory.mining_workers ?? 0;
    if (aboard < input.workers) {
      throw new PlanetError("INSUFFICIENT_CARGO", `Only ${aboard} mining workers aboard`);
    }
    const room = Math.max(0, planet.populationCap - planet.population);
    if (room === 0) throw new PlanetError("MAXED", "The habitat is at population capacity");
    const deployed = Math.min(input.workers, room); // excess stays in inventory

    inventory.mining_workers = aboard - deployed;
    const [updatedPlanet] = await tx
      .update(planets)
      .set({ population: planet.population + deployed })
      .where(eq(planets.id, planet.id))
      .returning();
    // Progression `planets` source: per worker actually deployed.
    const [progression, xpMultiplier] = await Promise.all([
      getProgressionConfig(tx as never, player.galaxyId),
      getXpMultiplier(tx as never, player.galaxyId),
    ]);
    const gain = applyXpGain(player, colonizeXp(input.config, deployed), "planets", progression, xpMultiplier);
    await recordXpDaily(tx as never, { galaxyId: player.galaxyId, playerId: player.id, source: "planets", gained: gain.gained });
    const [updatedPlayer] = await tx
      .update(players)
      .set({ inventory, xp: gain.xp, level: gain.level })
      .where(eq(players.id, player.id))
      .returning();
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PlanetColonized",
      payload: { planetId: planet.id, deployed, population: updatedPlanet!.population },
    });
    return { player: updatedPlayer!, planet: updatedPlanet!, deployed };
  });
}

/** B3: transfer is CORP-INTERNAL ONLY (v1 allowed anyone — deliberately narrowed). */
export async function transferPlanet(
  db: Db,
  input: { playerId: string; planetId: string; targetPlayerId: string }
): Promise<void> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId, false);
    if (planet.ownerPlayerId !== player.id) throw new PlanetError("NOT_YOURS", "Only the owner transfers a planet");
    if (!player.corpId) throw new PlanetError("BAD_TARGET", "Planet transfers are corp-internal (B3)");
    const [target] = await tx.select().from(players).where(eq(players.id, input.targetPlayerId)).limit(1);
    if (!target || target.leftAt || target.corpId !== player.corpId) {
      throw new PlanetError("BAD_TARGET", "Transfers stay inside your corporation");
    }
    const now = new Date();
    await tx
      .update(planets)
      // Provenance (audit): claimed_at is NOT re-stamped — it stays "first
      // claimed". acquired_* is what describes the current holder, so a
      // transferred planet stops reporting the original claimant's timestamp
      // beside the new owner.
      .set({ ownerPlayerId: target.id, acquiredAt: now, acquiredFromPlayerId: player.id, acquiredVia: "transfer" })
      .where(eq(planets.id, planet.id));
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PlanetTransferred",
      // Handles ride along with the ids: the ids are the record, the handles
      // are the snapshot of what each captain was called at transfer time
      // (handles are renameable and reusable — see planets.acquired_via).
      payload: { planetId: planet.id, to: target.id, from: player.id, fromHandle: player.handle, toHandle: target.handle },
    });
  });
}

/**
 * Rename a planet (v2.0.7 — the mobile ✎ finally has a backend). STRICTLY
 * owner-only (corp managers may NOT rename), co-located like every other
 * planet mutation, 0 turns. Validation is THE domain profanity/shape gate
 * (validatePlanetName — same machinery as sector naming, metaSocial
 * denylist injected). Deliberately no outbox event: a rename is the
 * owner's private housekeeping, nothing public to announce.
 */
export async function renamePlanet(
  db: Db,
  input: { playerId: string; planetId: string; name: string; denylist: string[] }
): Promise<{ planet: PlanetRow }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    if (planet.ownerPlayerId !== player.id) throw new PlanetError("NOT_YOURS", "Only the owner names a planet");
    const validation = validatePlanetName(input.name, input.denylist);
    if (!validation.ok) throw new PlanetError("BAD_NAME", validation.reason);
    const [updated] = await tx.update(planets).set({ name: validation.name }).where(eq(planets.id, planet.id)).returning();
    return { planet: updated! };
  });
}

export async function landOnPlanet(db: Db, input: { playerId: string; planetId: string }): Promise<void> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    const access = await accessOf(tx, planet, player);
    if (!access.isOwner && !access.isCorpMember) throw new PlanetError("NOT_YOURS", "You may only land on your own or corp planets");
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1);
    if (!ship) throw new PlanetError("NO_ACTIVE_SHIP", noShipMessage(player));
    await tx.update(ships).set({ landedOnPlanet: planet.id }).where(eq(ships.id, ship.id));
  });
}

export async function launchFromPlanet(db: Db, input: { playerId: string }): Promise<void> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    await tx
      .update(ships)
      .set({ landedOnPlanet: null })
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)));
  });
}

export async function buildStarbase(
  db: Db,
  input: { playerId: string; planetId: string; config: PlanetConfig; now?: Date }
): Promise<{ player: PlayerRow; planet: PlanetRow; xpGained: number }> {
  const { config } = input;
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    if (planet.ownerPlayerId !== player.id) throw new PlanetError("NOT_YOURS", "Only the owner builds a Starbase");
    if (planet.isStarbase) throw new PlanetError("STARBASE_RULES", "Already a Starbase");
    const structures = planet.structures as PlanetStructures;
    // #378: PINNED at the classic top (5) — levels 6–8 never raise the bar.
    const starbaseLevel = starbaseStructureLevel(config);
    for (const key of Object.keys(config.structures)) {
      if ((structures[key] ?? 0) < starbaseLevel) {
        throw new PlanetError("STARBASE_RULES", `Starbases need every structure at level ${starbaseLevel}`);
      }
    }
    const [existing] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(planets)
      .where(and(eq(planets.galaxyId, player.galaxyId), eq(planets.ownerPlayerId, player.id), eq(planets.isStarbase, true)));
    if ((existing?.n ?? 0) >= 1) throw new PlanetError("STARBASE_RULES", "One Starbase per player per galaxy");
    if (player.credits < config.starbaseCost) {
      throw new PlanetError("INSUFFICIENT_CREDITS", `Starbases cost ${config.starbaseCost} credits`);
    }

    // #585: same planets XP path as classic structure builds (weight `starbase`).
    const [progression, xpMultiplier] = await Promise.all([
      getProgressionConfig(tx as never, player.galaxyId),
      getXpMultiplier(tx as never, player.galaxyId),
    ]);
    const gain = applyXpGain(player, structureBuildXp(config, "starbase", 1), "planets", progression, xpMultiplier, now);
    await recordXpDaily(tx as never, { galaxyId: player.galaxyId, playerId: player.id, source: "planets", gained: gain.gained, now });

    const [updatedPlanet] = await tx.update(planets).set({ isStarbase: true }).where(eq(planets.id, planet.id)).returning();
    const [updatedPlayer] = await tx
      .update(players)
      .set({ credits: player.credits - config.starbaseCost, xp: gain.xp, level: gain.level })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "starbase_build", amount: config.starbaseCost, now });
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "StarbaseBuilt",
      payload: { planetId: planet.id },
    });
    return { player: updatedPlayer!, planet: updatedPlanet!, xpGained: gain.gained };
  });
}

/**
 * Read model for the mobile planet screen (dual-platform seam): ownership +
 * access, structures w/ next upgrade costs, garrison + cap, truce, territory
 * and claim gating, trading post + starbase presence, viewer landing state.
 * Garrison is exposed EXACTLY (v1 showed attackers the fighter count).
 */
/**
 * Everything the planet screen needs to render an honest Lay Mines control
 * (spec §7.7 step 4) — the client mirrors NO constants: costs, caps, the
 * live sector count and the single actionable reason all come from here.
 */
export interface MineLayRules {
  enabled: boolean;
  fightersPerMine: number;
  creditCost: number;
  maxPerLay: number;
  minBarracksLevel: number;
  /** Every mine in the planet's sector, whoever laid it — this is the cap. */
  sectorMines: number;
  sectorCap: number;
  /** The owner's galaxy-wide mine count and their catalog cap. */
  ownerMines: number;
  ownerCap: number;
  /** Most this caller could lay right now, all limits folded in (0 = none). */
  maxLayable: number;
  canLay: boolean;
  /** Null when canLay; otherwise the ONE thing blocking, in plain words. */
  blockedReason: string | null;
}

/**
 * The planet armory card (#376) — owner and corpmates only (null for anyone
 * else). Every number is server-computed; the client mirrors no constant.
 */
export interface ArmoryInfo {
  torps: number;
  torpCap: number;
  /** What one 4h tick adds at the current barracks level. */
  torpsPerTick: number;
  fightersPerTick: number;
  /** Garrison fighters a load never draws below (the standing defence). */
  garrisonReserve: number;
  /** Garrison fighters above the reserve — what a load could take. */
  loadableFighters: number;
  /** Free fighter/torp bay room on the caller's ship when it is landed HERE (null otherwise). */
  shipRoom: { fighters: number; torps: number } | null;
  turnCost: number;
  canLoad: boolean;
  /** Null when canLoad; otherwise the ONE thing blocking, in plain words. */
  blockedReason: string | null;
}

/**
 * Everything the planet screen needs to render an honest "Rob the Till"
 * control for a post that isn't yours (jobs robTradingPost is the authority
 * — these numbers ARE its constants, never a client mirror). The till amount
 * stays owner-only, so an empty till is discovered by trying: the attempt
 * costs nothing and returns "The till is empty".
 */
export interface TradingPostRobRules {
  canRob: boolean;
  /** Null when canRob; otherwise the ONE thing in the way. */
  blockedReason: string | null;
  /** Alignment at or below which stickups are allowed. */
  alignmentGate: number;
  /** Fraction of the accrued till a successful robbery takes. */
  share: number;
  /** Alignment shift the deed applies to the robber. */
  alignmentDelta: number;
}

/**
 * Auto-collect production readout (ruling 2026-09-22) — everything the
 * planet screen says about production comes from here, never a client
 * mirror: the per-cycle rate at the planet's CURRENT state, where it lands
 * (storage), and the overflow the next cycle will drop at the cap.
 */
export interface PlanetProductionInfo {
  autoCollect: true;
  perCycle: { fuel: number; organics: number; equipment: number };
  /** Storage volume one cycle needs (equipment counts double). */
  perCycleVolume: number;
  cyclesPerDay: number;
  exportCreditsPerCycle: number;
  storageUsed: number;
  storageFree: number;
  /** Volume of the NEXT cycle that will not fit and is dropped (0 = all fits). */
  overflowPerCycle: number;
  /** Null when everything fits; otherwise the one sentence the screen shows. */
  overflowNote: string | null;
}

export function planetProductionInfo(
  config: PlanetConfig,
  planet: Pick<PlanetRow, "structures" | "population" | "populationCap" | "storage" | "storageCap">,
  region: string
): PlanetProductionInfo {
  const perCycle = planetProduction(config, {
    structures: planet.structures as PlanetStructures,
    population: planet.population,
    populationCap: planet.populationCap,
    region: region as never,
  });
  const perCycleVolume = storageUsed(perCycle);
  const used = storageUsed(planet.storage as Record<string, number>);
  const storageFree = Math.max(0, planet.storageCap - used);
  const overflowPerCycle = Math.max(0, perCycleVolume - storageFree);
  const overflowNote =
    overflowPerCycle === 0
      ? null
      : storageFree === 0
        ? "Storage is full — each production cycle is lost (and pays no export dividend) until you haul goods out, sell through a trading post or build a warehouse."
        : `Storage is nearly full — the next cycle will drop ${overflowPerCycle} of ${perCycleVolume} units of output, and dropped units pay no export dividend.`;
  // #354: the dividend pays only on what will actually LAND next cycle.
  const nextDeposit = depositProduction(planet.storage as Record<string, number>, planet.storageCap, perCycle);
  return {
    autoCollect: true,
    perCycle,
    perCycleVolume,
    cyclesPerDay: 24 / DEFAULT_CYCLE_INTERVAL_HOURS,
    exportCreditsPerCycle: exportDividend(config, perCycle, nextDeposit.deposited),
    storageUsed: used,
    storageFree,
    overflowPerCycle,
    overflowNote,
  };
}

/**
 * #353: the payback on every build button — owner/corp eyes only. Every
 * number is what the tick would pay (domain payback.ts calls the tick's own
 * production + population functions; the post prices through the sale
 * pass's tradingPostSaleUnitPrice).
 */
export interface PlanetPayback {
  cyclesPerDay: number;
  /** Stored cargo is valued at the market floor (tradingPostAnchor) — the least it fetches. */
  unitValues: CommodityUnitValues;
  /** What the NEXT ticks pay at the planet's current state (a full warehouse lands nothing). */
  incomePerDay: { dividend: number; storedValue: number; total: number };
  /** Projections assume output lands; true when storage is full/overflowing right now. */
  storageLimited: boolean;
  /** Next level of each structure (absent at max level). */
  structures: Record<string, StructurePayback>;
  /** Build (toLevel 1) or upgrade of the trading post; null at max level. */
  tradingPost: TradingPostPayback | null;
}

export async function planetPaybackFor(
  db: Db,
  input: {
    config: PlanetConfig;
    market: MarketCatalog;
    planet: Pick<PlanetRow, "galaxyId" | "sectorNumber" | "structures" | "population" | "populationCap" | "storage" | "storageCap">;
    region: string;
    postLevel: number;
  }
): Promise<PlanetPayback> {
  const { config, market, planet } = input;
  const cyclesPerDay = 24 / DEFAULT_CYCLE_INTERVAL_HOURS;
  const commodities = ["fuel", "organics", "equipment"] as const;
  const unitValues = Object.fromEntries(commodities.map((c) => [c, tradingPostAnchor(market, c)])) as CommodityUnitValues;
  const state = {
    structures: planet.structures as PlanetStructures,
    population: planet.population,
    populationCap: planet.populationCap,
    region: input.region as never,
  };

  // Honest "now": exactly what the next tick deposits and pays.
  const perCycle = planetProduction(config, state);
  const landed = depositProduction(planet.storage as Record<string, number>, planet.storageCap, perCycle).deposited;
  const dividend = exportDividend(config, perCycle, landed);
  const storedValue = Math.floor(commodities.reduce((sum, c) => sum + landed[c] * unitValues[c], 0));
  const storageLimited = commodities.some((c) => landed[c] < perCycle[c]);

  const structures: Record<string, StructurePayback> = {};
  for (const key of Object.keys(config.structures)) {
    const projection = projectStructurePayback(config, state, key, unitValues, cyclesPerDay);
    if (projection) structures[key] = projection;
  }

  // The trading post sells at the sale pass's own price: the same-sector
  // port's live price (same pick as runTradingPostSales), else the storefront.
  let tradingPost: TradingPostPayback | null = null;
  if (input.postLevel < TRADING_POST.maxLevel) {
    const [port] = tradingPostSalesConfig(config).localPortSales
      ? await db
          .select({ id: ports.id, archetype: ports.archetype })
          .from(ports)
          .where(and(eq(ports.galaxyId, planet.galaxyId), eq(ports.sectorNumber, planet.sectorNumber), eq(ports.destroyed, false)))
          .orderBy(ports.id)
          .limit(1)
      : [];
    const archetype = port ? market.archetypes.find((a) => a.key === port.archetype) : undefined;
    const rows = port && archetype ? await db.select().from(portStock).where(eq(portStock.portId, port.id)) : [];
    const unitPrices = Object.fromEntries(
      commodities.map((c) => {
        const row = rows.find((r) => r.commodity === c);
        return [c, tradingPostSaleUnitPrice(market, c, row && archetype ? { row, archetype } : null)];
      })
    ) as CommodityUnitValues;
    const restock = tradingPostRestockConfig(config);
    // Units a post clears per tick: the sale budget, fed by auto-restock.
    const perLevel = restock.enabled
      ? Math.min(TRADING_POST.unitsPerTickPerLevel, restock.unitsPerLevelPerTick)
      : TRADING_POST.unitsPerTickPerLevel;
    const toLevel = input.postLevel + 1;
    tradingPost = projectTradingPostPayback({
      toLevel,
      cost: input.postLevel === 0 ? TRADING_POST.buildCost : TRADING_POST.upgradeCostPerLevel * input.postLevel,
      unitsPerTickNow: input.postLevel * perLevel,
      unitsPerTickAfter: toLevel * perLevel,
      perCycle,
      unitPrices,
      cyclesPerDay,
    });
  }

  return {
    cyclesPerDay,
    unitValues,
    incomePerDay: {
      dividend: Math.round(dividend * cyclesPerDay),
      storedValue: Math.round(storedValue * cyclesPerDay),
      total: Math.round((dividend + storedValue) * cyclesPerDay),
    },
    storageLimited,
    structures,
    tradingPost,
  };
}

export async function getPlanetInfo(
  db: Db,
  input: {
    playerId: string;
    planetId: string;
    config: PlanetConfig;
    ordnance: OrdnanceCatalog;
    progression: ProgressionConfig;
    /** #376 armory card: bay room for a landed ship + the load turn cost. Optional for older callers. */
    shipCatalog?: ShipCatalog;
    armoryTurnCost?: number;
    /** #353: pass the market catalog to get `payback` (owner/corp only). */
    market?: MarketCatalog;
  }
): Promise<{
  /** #353 build-button payback — null for strangers, unowned planets, or no market passed. */
  payback: PlanetPayback | null;
  mineLayRules: MineLayRules;
  /** #376 — owner/corp only; null for everyone else. */
  armory: ArmoryInfo | null;
  planet: PlanetRow;
  /** Trading post + season-insignia postTitle rendering (null = no post). */
  tradingPost: {
    id: string;
    level: number;
    postTitle: string | null;
    displayName: string;
    /** Sale stock by commodity (public — buyers see it at the counter). */
    stock: Record<string, number>;
    /** The till — owner's eyes only (null for everyone else). */
    accruedCredits: number | null;
    /**
     * #355: the same-sector port the post sells its shelf to at the live
     * price (null = no port here → storefront/market-floor path).
     */
    localPort: { id: string; name: string } | null;
  } | null;
  /** Whether THIS caller may rob the post's till, and the one reason if not. */
  robRules: TradingPostRobRules;
  /** What THIS caller may do with planet storage (v2.0.7 #8 — corp policy honesty). */
  storagePolicy: { deposit: boolean; withdraw: boolean };
  /** Garrison rights for THIS caller (#409) — the seam shows only live controls. */
  garrisonPolicy: { deploy: boolean; withdraw: boolean };
  ownerHandle: string | null;
  ownerCorpId: string | null;
  ownerCorpName: string | null;
  isOwner: boolean;
  isCorpMember: boolean;
  territory: string;
  claimAlignmentReward: number;
  claimBlockedReason: string | null;
  nextUpgradeCosts: Record<string, number>;
  /** #587 — next→cap ladder with cumulative cost + gate per structure. */
  structureUpgradeLadders: Record<
    string,
    Array<{ level: number; cost: number; cumulativeCost: number; unlocked: boolean; blockedReason: string | null }>
  >;
  /** #378 — levels above the classic cap, with THIS caller's gate state. */
  structureLevelGates: StructureLevelGateView[];
  garrisonCap: number;
  viewerLandedHere: boolean;
  attackable: boolean;
  truceActive: boolean;
  production: PlanetProductionInfo;
}> {
  const { config } = input;
  const [player] = await db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
  if (!player || player.leftAt) throw new PlanetError("NOT_IN_GALAXY", "Not in an active season");
  const [planet] = await db
    .select()
    .from(planets)
    .where(and(eq(planets.id, input.planetId), eq(planets.galaxyId, player.galaxyId)))
    .limit(1);
  if (!planet) throw new PlanetError("NO_SUCH_PLANET", "No such planet");

  const access = await accessOf(db, planet, player);
  // Hidden planet locations (#338): the detail carries the sector, and a
  // public story carries the planetId — so a stranger who never FOUND the
  // planet gets the same answer as a planet that doesn't exist. Owner and
  // corp see their own; anyone who has been in the sector (sector_visits —
  // every arrival writes it) already knows where it is.
  if (!access.isOwner && !access.isCorpMember && planet.sectorNumber !== player.sectorNumber) {
    const [visit] = await db
      .select({ n: sectorVisits.sectorNumber })
      .from(sectorVisits)
      .where(and(eq(sectorVisits.playerId, player.id), eq(sectorVisits.sectorNumber, planet.sectorNumber)))
      .limit(1);
    if (!visit) throw new PlanetError("NO_SUCH_PLANET", "No such planet");
  }
  let ownerHandle: string | null = null;
  let ownerCorpName: string | null = null;
  if (planet.ownerPlayerId) {
    const [owner] = await db
      .select({ handle: players.handle })
      .from(players)
      .where(eq(players.id, planet.ownerPlayerId))
      .limit(1);
    ownerHandle = owner?.handle ?? null;
    if (access.corpId) {
      const [corp] = await db.select({ name: corps.name }).from(corps).where(eq(corps.id, access.corpId)).limit(1);
      ownerCorpName = corp?.name ?? null;
    }
  }

  const [sector] = await db
    .select({ territory: sectors.territory, region: sectors.region })
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, planet.sectorNumber)))
    .limit(1);
  const territory = sector?.territory ?? "unincorporated";
  const claimAlignmentReward =
    territory === "federation" ? config.claimAlignmentReward : territory === "pirate" ? -config.claimAlignmentReward : 0;
  let claimBlockedReason: string | null = null;
  if (!planet.ownerPlayerId) {
    if (territory === "federation" && player.alignment < config.claimAlignmentGate) {
      claimBlockedReason = `Federation deeds require alignment ≥ +${config.claimAlignmentGate}`;
    } else if (territory === "pirate" && player.alignment > -config.claimAlignmentGate) {
      claimBlockedReason = `Pirate space deeds require alignment ≤ −${config.claimAlignmentGate}`;
    }
  }

  const structures = planet.structures as PlanetStructures;
  const nextUpgradeCosts: Record<string, number> = {};
  const structureUpgradeLadders: Record<
    string,
    Array<{ level: number; cost: number; cumulativeCost: number; unlocked: boolean; blockedReason: string | null }>
  > = {};
  const levelCap = structureLevelCap(config);
  for (const key of Object.keys(config.structures)) {
    const level = structures[key] ?? 0;
    if (level < levelCap) nextUpgradeCosts[key] = structureCost(config, key, level + 1);
    // #587 — full jump ladder (next → cap) with cumulative cost + gate state.
    const ladder: Array<{
      level: number;
      cost: number;
      cumulativeCost: number;
      unlocked: boolean;
      blockedReason: string | null;
    }> = [];
    let cumulative = 0;
    for (let target = level + 1; target <= levelCap; target++) {
      const cost = structureCost(config, key, target);
      cumulative += cost;
      const block = structureLevelBlock(config, target, player, input.progression);
      ladder.push({
        level: target,
        cost,
        cumulativeCost: cumulative,
        unlocked: block === null,
        blockedReason: block?.reason ?? null,
      });
    }
    structureUpgradeLadders[key] = ladder;
  }
  // #378: every level above the classic cap with THIS caller's gate state —
  // the build buttons render the exact reason the write path would raise.
  const structureLevelGateViews: StructureLevelGateView[] = [];
  for (let level = config.structureMaxLevel + 1; level <= levelCap; level++) {
    const gate = structureLevelGates(config)[String(level)] ?? {};
    const block = structureLevelBlock(config, level, player, input.progression);
    const cap = input.progression.curve.maxLevel;
    structureLevelGateViews.push({
      level,
      minLevel: gate.minLevel === undefined ? null : cap === null ? gate.minLevel : Math.min(gate.minLevel, cap),
      minLegend: gate.legendUnlock ? legendUnlockFor(gate.legendUnlock).minLegend : null,
      unlocked: block === null,
      blockedReason: block?.reason ?? null,
    });
  }

  const [viewerShip] = await db
    .select({
      landedOnPlanet: ships.landedOnPlanet,
      classKey: ships.classKey,
      upgrades: ships.upgrades,
      fighters: ships.fighters,
      torps: ships.torps,
    })
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);

  // Trading post presence + season-insignia postTitle: an imperial_charter
  // holder's post renders under charter — "«name» — Imperial Charter".
  const { tradingPosts, playerInsignia } = await import("@bbs/db");
  const [post] = await db
    .select({ id: tradingPosts.id, level: tradingPosts.level, stock: tradingPosts.stock, accruedCredits: tradingPosts.accruedCredits })
    .from(tradingPosts)
    .where(eq(tradingPosts.planetId, planet.id))
    .limit(1);
  let tradingPost: {
    id: string;
    level: number;
    postTitle: string | null;
    displayName: string;
    stock: Record<string, number>;
    accruedCredits: number | null;
    localPort: { id: string; name: string } | null;
  } | null = null;
  if (post) {
    // #355: the same pick as runTradingPostSales (live port, lowest id).
    const [localPort] = tradingPostSalesConfig(config).localPortSales
      ? await db
          .select({ id: ports.id, name: ports.name })
          .from(ports)
          .where(and(eq(ports.galaxyId, planet.galaxyId), eq(ports.sectorNumber, planet.sectorNumber), eq(ports.destroyed, false)))
          .orderBy(ports.id)
          .limit(1)
      : [];
    const titles = planet.ownerPlayerId
      ? await db
          .select({ label: playerInsignia.label })
          .from(playerInsignia)
          .where(and(eq(playerInsignia.playerId, planet.ownerPlayerId), eq(playerInsignia.slot, "postTitle")))
          .limit(1)
      : [];
    const postTitle = titles[0]?.label ?? null;
    const baseName = `${planet.name} Trading Post`;
    tradingPost = {
      id: post.id,
      level: post.level,
      postTitle,
      displayName: postTitle ? `${baseName} — ${postTitle}` : baseName,
      stock: (post.stock ?? {}) as Record<string, number>,
      accruedCredits: access.isOwner ? post.accruedCredits : null,
      localPort: localPort ?? null,
    };
  }

  // Rob gating (jobs robTradingPost) — computed here so the button renders a
  // real reason instead of tapping into a raw PRECONDITION_FAILED.
  let robBlockedReason: string | null = null;
  if (!post) robBlockedReason = "No trading post here";
  else if (!planet.ownerPlayerId || planet.ownerPlayerId === player.id) robBlockedReason = "Robbing yourself launders nothing";
  else if (planet.sectorNumber !== player.sectorNumber) robBlockedReason = "You must be in the planet's sector";
  else if (player.alignment > TRADING_POST.robAlignmentGate) {
    robBlockedReason = `Stickups need alignment ${TRADING_POST.robAlignmentGate} or lower (you are ${player.alignment})`;
  }
  const robRules: TradingPostRobRules = {
    canRob: robBlockedReason === null,
    blockedReason: robBlockedReason,
    alignmentGate: TRADING_POST.robAlignmentGate,
    share: TRADING_POST.robShare,
    alignmentDelta: TRADING_POST.robAlignDelta,
  };

  // Storage policy for THIS caller (#8): the owner always may; corp members
  // obey the C3 toggles unless they hold rank (#408); strangers never. The
  // seam disables buttons honestly instead of surfacing a raw FORBIDDEN on tap.
  let storagePolicy = { deposit: access.isOwner, withdraw: access.isOwner };
  let garrisonPolicy = { deploy: access.isOwner, withdraw: access.isOwner };
  if (access.isCorpMember) {
    const [role, policies] = await Promise.all([corpRoleOf(db, access.corpId!, player.id), corpPoliciesOf(db, access.corpId!)]);
    storagePolicy = { deposit: canUseCorpStorage(role, policies, "deposit"), withdraw: canUseCorpStorage(role, policies, "withdraw") };
    garrisonPolicy = { deploy: canUseCorpGarrison(role, policies, "deploy"), withdraw: canUseCorpGarrison(role, policies, "withdraw") };
  }

  // Lay Mines availability (§7): every disabled state the client shows is
  // computed here so the seam never guesses and never mirrors a constant.
  const defense = planetDefenseConfig(config);
  const minesRow = input.ordnance.types.find((t) => t.key === "mines");
  const sectorMines = await deployedQuantity(db, {
    galaxyId: planet.galaxyId,
    kind: "mines",
    sectorNumber: planet.sectorNumber,
  });
  const ownerMines = planet.ownerPlayerId
    ? await deployedQuantity(db, { galaxyId: planet.galaxyId, kind: "mines", ownerPlayerId: planet.ownerPlayerId })
    : 0;
  const sectorCap = minesRow ? effectiveSectorCap(minesRow, !!planet.ownerPlayerId) : 0;
  const ownerCap = minesRow?.playerCap ?? 0;
  // THE write-path rights check (owner, or corp leader/officer, or a member
  // under policies.planet.build) — never a second copy of the rule.
  const buildBlock = await planetBuildBlock(db, planet, player);
  // The level gate the router enforces on layMines (planet_config §7.3).
  // #385: a pinned season's gate table owns this level (absent = planet_config's).
  const levelBlock = levelBlockReason(input.progression, player.xp, layMinesLevelGate(defense.layLevelGate, input.progression));
  const barracksLevel = structures.barracks ?? 0;
  const affordable = maxMinesLayable(
    { garrison: planet.garrison, spendableCredits: player.credits + player.bankCredits },
    defense
  );
  const maxLayable = Math.max(0, Math.min(affordable, sectorCap - sectorMines, ownerCap - ownerMines));
  let blockedReason: string | null = null;
  if (!defense.layMinesEnabled || !minesRow) blockedReason = "Planetary minelaying is disabled this season";
  else if (levelBlock) blockedReason = levelBlock;
  else if (!planet.ownerPlayerId) blockedReason = "Claim the planet first";
  else if (buildBlock) blockedReason = buildBlock.message;
  else if (barracksLevel < defense.minBarracksLevel) {
    blockedReason = `Needs a barracks at level ${defense.minBarracksLevel} or better`;
  } else if (sectorMines >= sectorCap) blockedReason = `This sector is at its ${sectorCap}-mine cap`;
  else if (ownerMines >= ownerCap) blockedReason = `The owner is at their ${ownerCap}-mine cap`;
  else if (planet.garrison < defense.fightersPerMine) {
    blockedReason = `A mine costs ${defense.fightersPerMine} garrison fighters`;
  } else if (player.credits + player.bankCredits < defense.mineLayCreditCost) {
    blockedReason = `A mine costs ${defense.mineLayCreditCost} credits`;
  } else if (maxLayable < 1) blockedReason = "No mines can be laid here right now";
  const mineLayRules: MineLayRules = {
    enabled: defense.layMinesEnabled,
    fightersPerMine: defense.fightersPerMine,
    creditCost: defense.mineLayCreditCost,
    maxPerLay: defense.maxMinesPerLay,
    minBarracksLevel: defense.minBarracksLevel,
    sectorMines,
    sectorCap,
    ownerMines,
    ownerCap,
    maxLayable: blockedReason ? 0 : maxLayable,
    canLay: blockedReason === null,
    blockedReason,
  };

  // Armory card (#376) — owner and corp only; strangers get null (the
  // planet's stockpile is the deed holder's business, never a scouting aid).
  let armory: ArmoryInfo | null = null;
  if (planet.ownerPlayerId && (access.isOwner || access.isCorpMember)) {
    const armoryCfg = planetArmoryConfig(config);
    const garrisonCap = garrisonCapFor(config, structures);
    const garrisonReserve = armoryGarrisonReserve(config, garrisonCap);
    const landedHere = viewerShip?.landedOnPlanet === planet.id;
    const shipRoom =
      landedHere && viewerShip && input.shipCatalog
        ? shipBayRoom(viewerShip, input.shipCatalog)
        : null;
    const rights = await armoryLoadBlock(db, planet, player);
    const plan = planArmoryLoad(
      {
        garrison: planet.garrison,
        garrisonCap,
        armoryTorps: planet.armoryTorps,
        barracksLevel,
        shipRoom: shipRoom ?? { fighters: 0, torps: 0 },
      },
      { fighters: Number.MAX_SAFE_INTEGER, torps: Number.MAX_SAFE_INTEGER },
      armoryCfg,
    );
    let armoryBlocked: string | null = null;
    if (rights) armoryBlocked = rights.message;
    else if (barracksLevel < armoryCfg.minBarracksLevel) {
      armoryBlocked = `The armory needs a barracks at level ${armoryCfg.minBarracksLevel} or better`;
    } else if (!landedHere) armoryBlocked = "Land on the planet to load from its armory";
    else if (plan.errors.length > 0) {
      armoryBlocked = ARMORY_BLOCKER_MESSAGES[plan.errors[0]!]({
        minBarracksLevel: armoryCfg.minBarracksLevel,
        reserve: plan.reserve,
      })[1];
    }
    armory = {
      torps: planet.armoryTorps,
      torpCap: armoryTorpCapFor(config, structures),
      torpsPerTick: barracksLevel * armoryCfg.torpsPerBarracksLevel,
      fightersPerTick: barracksLevel * config.fightersPerBarracksLevel,
      garrisonReserve,
      loadableFighters: plan.available.fighters,
      shipRoom,
      turnCost: input.armoryTurnCost ?? TURN_COSTS.planetLoadArmory,
      canLoad: armoryBlocked === null,
      blockedReason: armoryBlocked,
    };
  }


  const now = new Date();
  const truceActive = !!planet.truceUntil && planet.truceUntil > now;
  // isCorpMember enforces the corp-on-corp block: corpmates never see hostile actions.
  const hostile = !!planet.ownerPlayerId && !access.isOwner && !access.isCorpMember;
  const payback =
    input.market && planet.ownerPlayerId && (access.isOwner || access.isCorpMember)
      ? await planetPaybackFor(db, {
          config,
          market: input.market,
          planet,
          region: sector?.region ?? "middle",
          postLevel: post?.level ?? 0,
        })
      : null;
  return {
    payback,
    mineLayRules,
    armory,
    planet,
    tradingPost,
    robRules,
    storagePolicy,
    garrisonPolicy,
    ownerHandle,
    ownerCorpId: access.corpId,
    ownerCorpName,
    isOwner: access.isOwner,
    isCorpMember: access.isCorpMember,
    territory,
    claimAlignmentReward,
    claimBlockedReason,
    nextUpgradeCosts,
    structureUpgradeLadders,
    structureLevelGates: structureLevelGateViews,
    garrisonCap: garrisonCapFor(config, structures),
    viewerLandedHere: viewerShip?.landedOnPlanet === planet.id,
    attackable: hostile && !truceActive && planet.sectorNumber === player.sectorNumber,
    truceActive,
    production: planetProductionInfo(config, planet, sector?.region ?? "middle"),
  };
}

// ── Planet siege & capture (walkthrough item 22; v1 planetAttackV1/captureV1) ──

/**
 * Shared hostile-action gates: PvP galaxy, owned planet that is not yours,
 * corp-on-corp blocked (matching corp-safe ordnance rules), no truce (claim
 * truce and post-capture truce both live in planets.truceUntil), attacker not
 * PvP-immune.
 *
 * OWNER immunity is deliberately NOT a gate here — 2026-08-07 ruling. A
 * playtest raided (and captured) the starbase of a captain holding a live
 * two-hour window and asked whether immunity should have covered it. It
 * should not:
 *
 *  - Planets already have their OWN protection timer. `planets.truceUntil`
 *    carries both the claim truce and the post-capture truce, and it is what
 *    the siege gates read. Territory protection is a planet-level concept the
 *    design gave its own clock; `players.pvpImmuneUntil` is a personal
 *    combat shield with a 2-minute default. Wiring the personal clock into
 *    territory would give one 4,000-credit contract the power to freeze every
 *    planet, starbase and vault its holder owns for two hours — an asset park,
 *    bought, that no attacker can answer.
 *  - Immunity is stamped by every death (destruction.ts). A defender who dies
 *    somewhere else would make their whole territory untouchable for the
 *    respawn window, which turns dying into a defensive move.
 *
 * What immunity DOES cover is the person, and a raid reaches through to the
 * owner's WALLET (`planetWalletSteal`). That skim is skipped for an immune
 * owner — see attackPlanet. Structures, storage and the garrison stay fair
 * game because they are territory, not the captain.
 */
async function requireHostileGates(tx: Tx, player: PlayerRow, planet: PlanetRow, now: Date): Promise<void> {
  const [galaxy] = await tx
    .select({ pvpEnabled: galaxies.pvpEnabled })
    .from(galaxies)
    .where(eq(galaxies.id, player.galaxyId))
    .limit(1);
  if (!galaxy?.pvpEnabled) throw new PlanetError("PVP_DISABLED", "PvP is disabled in this galaxy");
  if (!planet.ownerPlayerId) throw new PlanetError("BAD_TARGET", "Unclaimed planets are claimed, not besieged");
  if (planet.ownerPlayerId === player.id) throw new PlanetError("BAD_TARGET", "You cannot besiege your own planet");
  const ownerCorp = await ownerCorpOf(tx, planet);
  if (ownerCorp && ownerCorp === player.corpId) {
    throw new PlanetError("CORP_BLOCKED", "That planet belongs to your own corporation");
  }
  if (planet.truceUntil && planet.truceUntil > now) {
    throw new PlanetError("TRUCE", "This planet is under truce and cannot be attacked");
  }
  // THE aggressor-immunity check (pvpGates.ts) — this used to be a private
  // copy of the same comparison, which is exactly the shape that let the rule
  // go missing on six surfaces before #213.
  const immune = aggressorImmunityViolation(player, now);
  if (immune) throw new PlanetError("IMMUNE", "You are under post-combat immunity");
}

/**
 * Raid an enemy planet (1 turn). Siege math is the v1 formulas page kept in
 * domain (resolvePlanetSiege). WIN: steal lootStoragePct of each stored
 * commodity (free-holds-capped through the ONE effective-holds path),
 * lootWalletPct of the owner's WALLET capped (never the bank), garrison
 * halved. LOSS: hull-model-native catastrophe — ALL fighters, shields
 * stripped, overflow spills to hull ×1.5; hull 0 fires the escape-pod flow
 * (#115); garrison −20%. No alignment deltas — siege alignment awaits the
 * factions module.
 */
export async function attackPlanet(
  db: Db,
  input: {
    playerId: string;
    planetId: string;
    config: PlanetConfig;
    volumes: Record<string, number>;
    shipCatalog: ShipCatalog;
    rng: () => number;
    now?: Date;
  }
): Promise<{
  player: PlayerRow;
  won: boolean;
  winProbability: number;
  garrisonBefore: number;
  garrison: number;
  capturable: boolean;
  loot: Record<string, number>;
  lootCredits: number;
  losses: { fighters: number; shields: number; hullDamage: number };
  shipDestroyed: boolean;
}> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    // Lock order is player → planet everywhere an owner mutates their own
    // planet (build/storage/collect lock the OWNER row first). The raid's
    // wallet skim writes the owner row, so taking the owner lock AFTER the
    // planet lock inverted that order — a deadlock against any concurrent
    // owner-side write. Peek the owner, lock them, THEN lock the planet and
    // re-check the deed did not move in between.
    const [peek] = await tx
      .select({ ownerPlayerId: planets.ownerPlayerId })
      .from(planets)
      .where(and(eq(planets.id, input.planetId), eq(planets.galaxyId, player.galaxyId)))
      .limit(1);
    const lockedOwnerId = peek?.ownerPlayerId && peek.ownerPlayerId !== player.id ? peek.ownerPlayerId : null;
    const [owner] = lockedOwnerId ? await tx.select().from(players).where(eq(players.id, lockedOwnerId)).for("update") : [];
    const planet = await lockPlanet(tx, player, input.planetId);
    if (lockedOwnerId && planet.ownerPlayerId !== lockedOwnerId) {
      throw new PlanetError("BAD_TARGET", "That planet just changed hands — look again");
    }
    await requireHostileGates(tx, player, planet, now);

    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new PlanetError("NO_ACTIVE_SHIP", noShipMessage(player));

    const turnFields = await spendTurns(tx, player, config.siege.attackTurnCost, now);
    await breakCloak(tx, player.id); // a raid is a hostile act — the cloak drops (v1 #815)
    await autoLaunch(tx, player.id); // ...and so does the landing shield (#407)
    const structures = planet.structures as PlanetStructures;
    // Signature abilities: enforcer siege_bonus (power), raider raid_loot_bonus (loot).
    const attackerClass = input.shipCatalog.classes.find((c) => c.key === ship.classKey);
    const lootBonus = abilityValueOf(attackerClass, "raid_loot_bonus");
    const siege = resolvePlanetSiege(
      config,
      {
        fighters: ship.fighters,
        shields: ship.shields,
        torps: ship.torps,
        hull: ship.hull,
        hasCombatAi: !!normalizeTech(ship.upgrades).modules["combat_ai"],
        siegeBonus: abilityValueOf(attackerClass, "siege_bonus"),
      },
      { garrison: planet.garrison, structures },
      input.rng
    );

    let loot: Record<string, number> = {};
    let lootCredits = 0;
    let shipDestroyed = false;
    let losses: { fighters: number; shields: number; hullDamage: number };

    if (siege.won) {
      // Loot: 25% of each stored commodity, capped by free holds (one
      // effective-holds path — cargo_compressors included), then the wallet skim.
      const cargoRows = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
      const used = cargoRows.reduce((s, l) => s + l.units * (input.volumes[l.commodity] ?? 1), 0);
      const capacity = effectiveHoldsOf(
        input.shipCatalog.classes.find((c) => c.key === ship.classKey),
        ship
      );
      const storage = { ...(planet.storage as Record<string, number>) };
      loot = planetRaidLoot(config, storage, capacity - used, input.volumes, lootBonus);
      for (const [commodity, units] of Object.entries(loot)) {
        storage[commodity] = (storage[commodity] ?? 0) - units;
        await tx
          .insert(shipCargo)
          .values({ shipId: ship.id, commodity, units, contraband: false })
          .onConflictDoUpdate({
            target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
            set: { units: dsql`${shipCargo.units} + ${units}` },
          });
      }
      // The wallet skim reaches past the territory and into the OWNER — the
      // same personal purse a PvP kill loots, and the one thing a raid can
      // take from a captain who is not even present. A live immunity window
      // is exactly the state in which nobody may take that (a playtest lifted
      // 5,000cr per raid off an immune captain). Territory stays attackable —
      // see requireHostileGates for why the two are separated.
      const ownerImmune = isPvpImmune(owner?.pvpImmuneUntil ?? null, now);
      lootCredits = ownerImmune ? 0 : planetWalletSteal(config, owner?.credits ?? 0, lootBonus);
      if (lootCredits > 0 && owner) {
        // ledger-exempt: the raid skims the owner's wallet into the raider's (transfer).
        await tx
          .update(players)
          .set({ credits: dsql`${players.credits} - ${lootCredits}` })
          .where(eq(players.id, owner.id));
      }
      await tx.update(planets).set({ storage, garrison: siege.garrisonAfter }).where(eq(planets.id, planet.id));

      // Win attrition (v1 parity) — damage ≤ shields today, so it cannot
      // spill, but it runs the one primitive anyway (hull spec §3: one damage
      // pipeline) and therefore has to honour the primitive's ONE destruction
      // verdict. Writing `hull: spill.hull` blind was two config knobs away
      // from persisting a hull-0 row with no destruction, no pod and no
      // delete — the state the hull spec deleted. Same shape as the loss
      // branch below, capture.ts, ordnance.ts and combat.ts.
      const spill = applyDamageWithHullSpill({ shields: ship.shields, hull: ship.hull }, siege.attackerLosses.damage);
      losses = { fighters: siege.attackerLosses.fighters, shields: spill.shieldLoss, hullDamage: spill.hullLoss };
      if (spill.destroyed) {
        // `loot` still reports what came out of the planet's storage, but the
        // cargo rows written above cascade away with the hull — a captain who
        // dies in the act carries home only the credits (the wallet survives
        // destruction by design; see destruction.ts).
        shipDestroyed = true;
        await destroyShipAndEjectPod(tx, { player, shipId: ship.id, cause: "planet_siege" });
      } else {
        await tx
          .update(ships)
          .set({ fighters: Math.max(0, ship.fighters - siege.attackerLosses.fighters), shields: spill.shields, hull: spill.hull })
          .where(eq(ships.id, ship.id));
      }
    } else {
      await tx.update(planets).set({ garrison: siege.garrisonAfter }).where(eq(planets.id, planet.id));
      const spill = applyDamageWithHullSpill({ shields: ship.shields, hull: ship.hull }, siege.attackerLosses.damage);
      losses = { fighters: siege.attackerLosses.fighters, shields: spill.shieldLoss, hullDamage: spill.hullLoss };
      if (spill.destroyed) {
        shipDestroyed = true;
        await destroyShipAndEjectPod(tx, { player, shipId: ship.id, cause: "planet_siege" });
      } else {
        await tx
          .update(ships)
          .set({ fighters: 0, shields: spill.shields, hull: spill.hull })
          .where(eq(ships.id, ship.id));
      }
    }

    // The pod counted the death; this snapshot write lands after it (destruction.ts).
    const stats = withDeath({ ...(player.stats as Record<string, number>) }, shipDestroyed);
    stats.planetAttacks = (stats.planetAttacks ?? 0) + 1;
    if (siege.won) stats.planetRaids = (stats.planetRaids ?? 0) + 1;
    // ledger-exempt: the raider receives the owner's wallet skim (transfer).
    const [updated] = await tx
      .update(players)
      .set({
        ...turnFields,
        ...(shipDestroyed ? { turns: 0 } : {}),
        credits: player.credits + lootCredits,
        stats,
      })
      .where(eq(players.id, player.id))
      .returning();

    // Private raid reports both sides; public only on the capture-relevant
    // moment (garrison breached to 0). Defender + corp-mate copies name the
    // attacker (#614) — handles are renameable, so id AND handle ride together.
    const capturable = siege.garrisonAfter === 0;
    const reportPayload = {
      planetId: planet.id,
      planetName: planet.name,
      sectorNumber: planet.sectorNumber,
      won: siege.won,
      loot,
      lootCredits,
      losses,
      shipDestroyed,
      garrisonBefore: siege.garrisonBefore,
      garrisonAfter: siege.garrisonAfter,
    };
    const defenderPayload = {
      ...reportPayload,
      role: "defender" as const,
      attackerId: player.id,
      attackerHandle: player.handle,
    };
    const mateRows: Array<{ galaxyId: string; playerId: string; eventType: string; payload: Record<string, unknown> }> = [];
    const ownerCorpId = owner?.corpId ?? null;
    if (ownerCorpId && planet.ownerPlayerId) {
      const mates = await corpMatePlayerIds(tx, ownerCorpId, [planet.ownerPlayerId, player.id]);
      for (const mateId of mates) {
        mateRows.push({
          galaxyId: player.galaxyId,
          playerId: mateId,
          eventType: "PlanetRaidReport",
          payload: { ...reportPayload, role: "corp", attackerId: player.id, attackerHandle: player.handle },
        });
      }
    }
    await tx.insert(outboxEvents).values([
      { galaxyId: player.galaxyId, playerId: player.id, eventType: "PlanetRaidReport", payload: { ...reportPayload, role: "attacker" } },
      {
        galaxyId: player.galaxyId,
        playerId: planet.ownerPlayerId!,
        eventType: "PlanetRaidReport",
        payload: defenderPayload,
      },
      ...mateRows,
      ...(capturable && siege.won
        ? [
            {
              galaxyId: player.galaxyId,
              playerId: null,
              eventType: "PlanetSiegeBreached",
              payload: { planetId: planet.id, planetName: planet.name }, // no sector (#338)
            },
          ]
        : []),
    ]);

    return {
      player: updated!,
      won: siege.won,
      winProbability: siege.winProbability,
      garrisonBefore: siege.garrisonBefore,
      garrison: siege.garrisonAfter,
      capturable,
      loot,
      lootCredits,
      losses,
      shipDestroyed,
    };
  });
}

/**
 * Capture a garrison-0 enemy planet (1 turn, same hostile gates). Transfers
 * EVERYTHING intact — structures, storage, population, trading post
 * (ownership derives from the planet row), starbase (may push the captor
 * over the one-starbase BUILD cap — allowed, the cap gates building only;
 * v1 #1082 semantics), starbase vaults (vault_credits/vault_items ride the
 * planet row — item 23) and the corp ship pool (pooled_ships key to the
 * planet; a corpless captor holds it orphaned but intact — claimable once a
 * corp forms around the new owner). Landed ships of the old owner/corp are launched into
 * the sector (they lose planet protection). Starts the capture truce.
 */
export async function capturePlanet(
  db: Db,
  input: { playerId: string; planetId: string; config: PlanetConfig; now?: Date }
): Promise<{ player: PlayerRow; planet: PlanetRow; previousOwnerId: string; truceUntil: Date; launchedShips: number }> {
  const now = input.now ?? new Date();
  const { config } = input;
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    const planet = await lockPlanet(tx, player, input.planetId);
    await requireHostileGates(tx, player, planet, now);
    if (planet.garrison > 0) {
      throw new PlanetError("GARRISON_STANDS", `The garrison still stands (${planet.garrison} fighters) — raid it to zero first`);
    }

    const previousOwnerId = planet.ownerPlayerId!;
    const turnFields = await spendTurns(tx, player, config.siege.captureTurnCost, now);
    await breakCloak(tx, player.id); // seizing a planet is a hostile act — the cloak drops
    await autoLaunch(tx, player.id); // ...and so does the landing shield (#407)

    // Old owner/corp ships parked behind the (now fallen) planet lose their
    // protection — launch them into the sector. New-owner-corp ships stay.
    const landed = await tx
      .select({ shipId: ships.id, ownerId: players.id, ownerCorpId: players.corpId })
      .from(ships)
      .innerJoin(players, eq(players.id, ships.playerId))
      .where(eq(ships.landedOnPlanet, planet.id));
    let launchedShips = 0;
    for (const row of landed) {
      const friendly = row.ownerId === player.id || (!!player.corpId && row.ownerCorpId === player.corpId);
      if (friendly) continue;
      await tx.update(ships).set({ landedOnPlanet: null }).where(eq(ships.id, row.shipId));
      launchedShips += 1;
    }

    const truceUntil = new Date(now.getTime() + config.siege.captureTruceHours * 3600_000);
    const [updatedPlanet] = await tx
      .update(planets)
      // Provenance (audit): same rule as transfer — claimed_at is left alone,
      // acquired_* names the captor, the dispossessed owner and the method.
      .set({ ownerPlayerId: player.id, truceUntil, acquiredAt: now, acquiredFromPlayerId: previousOwnerId, acquiredVia: "capture" })
      .where(eq(planets.id, planet.id))
      .returning();

    const stats = { ...(player.stats as Record<string, number>) };
    stats.planetCaptures = (stats.planetCaptures ?? 0) + 1;
    const [updatedPlayer] = await tx
      .update(players)
      .set({ ...turnFields, stats })
      .where(eq(players.id, player.id))
      .returning();

    // Feed story enrichment: handles, not ids — describeEvent renders these.
    const [prevOwner] = await tx.select({ handle: players.handle }).from(players).where(eq(players.id, previousOwnerId));
    await tx.insert(outboxEvents).values([
      // Public feed — capture is a capture-relevant moment.
      {
        galaxyId: player.galaxyId,
        playerId: null,
        eventType: "PlanetCaptured",
        // NO sector (#338) — capture is the worst moment to publish one.
        // The dispossessed owner's private PlanetLost keeps it.
        payload: {
          planetId: planet.id,
          planetName: planet.name,
          fromPlayerId: previousOwnerId,
          toPlayerId: player.id,
          capturedByHandle: player.handle,
          fromHandle: prevOwner?.handle ?? null,
        },
      },
      // Private report to the dispossessed owner.
      {
        galaxyId: player.galaxyId,
        playerId: previousOwnerId,
        eventType: "PlanetLost",
        payload: {
          planetId: planet.id,
          planetName: planet.name,
          sectorNumber: planet.sectorNumber,
          capturedBy: player.id,
          capturedByHandle: player.handle,
        },
      },
    ]);

    return { player: updatedPlayer!, planet: updatedPlanet!, previousOwnerId, truceUntil, launchedShips };
  });
}

// runPlanetProductionTick moved to @bbs/jobs; re-exported for tests.
export { runPlanetProductionTick } from "@bbs/jobs";
