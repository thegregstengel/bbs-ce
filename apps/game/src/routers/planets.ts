/**
 * Planet router — claim / build / storage / collect / land / launch /
 * transfer (B3 corp-internal) / starbase. Production ticks run per 4h
 * (pg-boss S1.5; runPlanetProductionTick is the entry).
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import {
  getMarketCatalog,
  getMetaSocialConfig,
  getOrdnanceCatalog,
  getPlanetConfig,
  getProgressionConfig,
  getShipCatalog,
  getSmugglingConfig,
  getTurnCosts,
  ConfigError,
} from "../repos/config.js";
import { requireGate, requireLevel } from "../util/gates.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { csprngUniform } from "../util/rng.js";
import {
  PlanetError,
  attackPlanet,
  buildStarbase,
  buildStructure,
  capturePlanet,
  claimPlanet,
  colonizePlanet,
  collectProduction,
  getPlanetInfo,
  landOnPlanet,
  launchFromPlanet,
  layPlanetMines,
  loadPlanetArmory,
  renamePlanet,
  transferPlanet,
  transferStorage,
  type PlanetRow,
} from "../repos/planets.js";
import { TRADING_POST } from "@bbs/jobs";
import {
  commodityVolumes,
  garrisonCapFor,
  planetDefenseConfig,
  layMinesLevelGate,
  storageUsed,
  structureLevelCap,
  tradingPostRestockConfig,
  tradingPostSalesConfig,
  type PlanetStructures,
} from "@bbs/domain";

const PLANET_ERROR_CODES: Record<PlanetError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_SUCH_PLANET: "NOT_FOUND",
  NOT_HERE: "PRECONDITION_FAILED",
  ALREADY_OWNED: "CONFLICT",
  ALIGNMENT_GATE: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  NOT_YOURS: "FORBIDDEN",
  FORBIDDEN: "FORBIDDEN",
  MAXED: "PRECONDITION_FAILED",
  CITADEL_GATE: "PRECONDITION_FAILED",
  STRUCTURE_LEVEL_GATE: "PRECONDITION_FAILED",
  STORAGE_FULL: "PRECONDITION_FAILED",
  INSUFFICIENT_STORED: "PRECONDITION_FAILED",
  INSUFFICIENT_CARGO: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  BAD_TARGET: "PRECONDITION_FAILED",
  STARBASE_RULES: "PRECONDITION_FAILED",
  NOTHING_READY: "PRECONDITION_FAILED",
  PVP_DISABLED: "PRECONDITION_FAILED",
  TRUCE: "PRECONDITION_FAILED",
  CORP_BLOCKED: "PRECONDITION_FAILED",
  IMMUNE: "PRECONDITION_FAILED",
  GARRISON_STANDS: "PRECONDITION_FAILED",
  BAD_NAME: "BAD_REQUEST",
  LAY_DISABLED: "PRECONDITION_FAILED",
  NO_BARRACKS: "PRECONDITION_FAILED",
  BAD_QUANTITY: "BAD_REQUEST",
  INSUFFICIENT_GARRISON: "PRECONDITION_FAILED",
  NO_DEPLOY_ZONE: "PRECONDITION_FAILED",
  SECTOR_CAP: "PRECONDITION_FAILED",
  PLAYER_CAP: "PRECONDITION_FAILED",
  NOT_LANDED: "PRECONDITION_FAILED",
  NOTHING_TO_LOAD: "PRECONDITION_FAILED",
  BAYS_FULL: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof PlanetError) throw new TRPCError({ code: PLANET_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

const armoryView = z.object({
  torps: z.number(),
  torpCap: z.number(),
  torpsPerTick: z.number(),
  fightersPerTick: z.number(),
  garrisonReserve: z.number(),
  loadableFighters: z.number(),
  shipRoom: z.object({ fighters: z.number(), torps: z.number() }).nullable(),
  turnCost: z.number(),
  canLoad: z.boolean(),
  blockedReason: z.string().nullable(),
});

const planetView = z.object({
  id: z.string(),
  name: z.string(),
  sectorNumber: z.number(),
  ownerPlayerId: z.string().nullable(),
  population: z.number(),
  populationCap: z.number(),
  storage: z.record(z.string(), z.number()),
  storageCap: z.number(),
  structures: z.record(z.string(), z.number()),
  garrison: z.number(),
  isStarbase: z.boolean(),
  productionReady: z.boolean(),
});

/** #353: one build button's projection (domain StructurePayback). */
const structurePaybackView = z.object({
  structure: z.string(),
  toLevel: z.number(),
  cost: z.number(),
  kind: z.enum(["income", "capacity", "defense"]),
  deltaCreditsPerDay: z.number(),
  deltaDividendPerDay: z.number(),
  deltaUnitsPerDay: z.number(),
  /** null = never pays back at current output. */
  paybackDays: z.number().nullable(),
  fillDays: z.number(),
  extraStorage: z.number(),
  extraStorageDays: z.number(),
  note: z.string(),
});

const planetPaybackView = z.object({
  cyclesPerDay: z.number(),
  unitValues: z.object({ fuel: z.number(), organics: z.number(), equipment: z.number() }),
  incomePerDay: z.object({ dividend: z.number(), storedValue: z.number(), total: z.number() }),
  storageLimited: z.boolean(),
  structures: z.record(z.string(), structurePaybackView),
  tradingPost: z
    .object({
      toLevel: z.number(),
      cost: z.number(),
      deltaUnitsPerDay: z.number(),
      deltaCreditsPerDay: z.number(),
      paybackDays: z.number().nullable(),
      note: z.string(),
    })
    .nullable(),
});

const planetInfoView = planetView.extend({
  truceUntil: z.string().nullable(),
  truceActive: z.boolean(),
  ownerHandle: z.string().nullable(),
  ownerCorpId: z.string().nullable(),
  ownerCorpName: z.string().nullable(),
  isOwner: z.boolean(),
  isCorpMember: z.boolean(),
  territory: z.string(),
  claimCost: z.number(),
  claimAlignmentReward: z.number(),
  claimBlockedReason: z.string().nullable(),
  nextUpgradeCosts: z.record(z.string(), z.number()),
  /**
   * #587 — per-structure ladder from the next level through the build cap,
   * with cumulative credit cost and THIS caller's gate on each step. Additive;
   * older clients keep using nextUpgradeCosts alone.
   */
  structureUpgradeLadders: z
    .record(
      z.string(),
      z.array(
        z.object({
          level: z.number(),
          cost: z.number(),
          cumulativeCost: z.number(),
          unlocked: z.boolean(),
          blockedReason: z.string().nullable(),
        })
      )
    )
    .optional(),
  garrisonCap: z.number(),
  viewerLandedHere: z.boolean(),
  attackable: z.boolean(),
  /** STAGED production awaiting collect — {} right after a collect. */
  dailyOutput: z.record(z.string(), z.number()),
  nextTick: z.string().nullable(),
  /**
   * Auto-collect (ruling 2026-09-22): the tick deposits each cycle straight
   * into storage. The rate, the free room and the overflow the next cycle
   * will drop — all server-computed, so the screen never mirrors the formula.
   */
  production: z.object({
    autoCollect: z.literal(true),
    perCycle: z.object({ fuel: z.number(), organics: z.number(), equipment: z.number() }),
    perCycleVolume: z.number(),
    cyclesPerDay: z.number(),
    exportCreditsPerCycle: z.number(),
    storageUsed: z.number(),
    storageFree: z.number(),
    overflowPerCycle: z.number(),
    overflowNote: z.string().nullable(),
  }),
  /** Trading post + season-insignia postTitle ("«name» — Imperial Charter"). */
  tradingPost: z
    .object({
      id: z.string(),
      level: z.number(),
      postTitle: z.string().nullable(),
      displayName: z.string(),
      /** Sale stock by commodity — buyers see this at the counter anyway. */
      stock: z.record(z.string(), z.number()),
      /** The till — owner's eyes only (null for everyone else). */
      accruedCredits: z.number().nullable(),
      /** #355: the same-sector port the shelf sells into at its live price (null = market-floor storefront). */
      localPort: z.object({ id: z.string(), name: z.string() }).nullable(),
    })
    .nullable(),
  /**
   * #353 "no investment without its payback on screen": per build button,
   * Δcredits/day and payback days at current output (owner/corp only; null
   * otherwise). Additive — 2.6.0/2.7.0 clients never read it.
   */
  payback: planetPaybackView.nullable().optional(),
  /**
   * Rob gating for THIS caller (jobs robTradingPost constants on the wire) —
   * the planet screen's "Rob the Till" control renders straight off it.
   */
  tradingPostRobRules: z.object({
    canRob: z.boolean(),
    blockedReason: z.string().nullable(),
    alignmentGate: z.number(),
    share: z.number(),
    alignmentDelta: z.number(),
  }),
  /** Config numbers the client must NEVER mirror (v2.0.7 #3/#4). */
  starbaseCost: z.number(),
  /**
   * The classic structure top (5) — UNCHANGED meaning for 2.6.0/2.7.0: their
   * build buttons stop here and their starbase check reads it, and the
   * starbase bar is pinned at it (#378). Levels above it: the two fields below.
   */
  structureMaxLevel: z.number(),
  /** #378 — the real build cap (8 with the shipped gates). Additive. */
  structureLevelCap: z.number().optional(),
  /** #378 — each level above structureMaxLevel with THIS caller's gate (L80 / L100 / Legend 10). Additive. */
  structureLevelGates: z
    .array(
      z.object({
        level: z.number(),
        minLevel: z.number().nullable(),
        minLegend: z.number().nullable(),
        unlocked: z.boolean(),
        blockedReason: z.string().nullable(),
      })
    )
    .optional(),
  /** What THIS caller may do with planet storage (#8 — corp policy honesty). */
  storagePolicy: z.object({ deposit: z.boolean(), withdraw: z.boolean() }),
  garrisonPolicy: z.object({ deploy: z.boolean(), withdraw: z.boolean() }),
  /** Trading post economics — the ONE copy (jobs TRADING_POST) on the wire. */
  tradingPostRules: z.object({
    buildCost: z.number(),
    upgradeCostPerLevel: z.number(),
    maxLevel: z.number(),
    unitsPerTickPerLevel: z.number(),
    priceFactor: z.number(),
    /**
     * Auto-restock (gap #41) — the shelves refill from planet storage on the
     * same 4h tick that sells. On the wire so the Trading Post tab can say so
     * instead of implying the manual Refill control is the only way to stock.
     */
    autoRestock: z.boolean(),
    restockUnitsPerLevelPerTick: z.number(),
    stockCapPerLevel: z.number(),
    /** #355: posts sell to a same-sector port at its live price (else the market floor × priceFactor). */
    localPortSales: z.boolean(),
    /** #356: share of the till banked to the owner every tick (the rest stays robbable). */
    tillAutoBankPct: z.number(),
  }),
  /**
   * Planetary minelaying (planet-sector-defense spec §7). Costs, caps, the
   * live sector count and the one blocking reason — so the Lay Mines control
   * renders honest disabled states without mirroring a single constant.
   */
  /**
   * Planet armory (#376) — barracks-built torps + loadable garrison fighters.
   * Owner and corpmates only (null for everyone else). Additive: older
   * clients ignore it.
   */
  armory: armoryView.nullable(),
  mineLayRules: z.object({
    enabled: z.boolean(),
    fightersPerMine: z.number(),
    creditCost: z.number(),
    maxPerLay: z.number(),
    minBarracksLevel: z.number(),
    sectorMines: z.number(),
    sectorCap: z.number(),
    ownerMines: z.number(),
    ownerCap: z.number(),
    maxLayable: z.number(),
    canLay: z.boolean(),
    blockedReason: z.string().nullable(),
  }),
});

const raidResult = z.object({
  player: playerState,
  won: z.boolean(),
  winProbability: z.number(),
  garrisonBefore: z.number(),
  garrison: z.number(),
  capturable: z.boolean(),
  loot: z.record(z.string(), z.number()),
  lootCredits: z.number(),
  /** Hull spec §3.3: siege losses spill to hull; hull 0 destroys (pod flow). */
  losses: z.object({ fighters: z.number(), shields: z.number(), hullDamage: z.number() }),
  shipDestroyed: z.boolean(),
});

function toView(planet: PlanetRow) {
  return {
    id: planet.id,
    name: planet.name,
    sectorNumber: planet.sectorNumber,
    ownerPlayerId: planet.ownerPlayerId,
    population: planet.population,
    populationCap: planet.populationCap,
    storage: planet.storage as Record<string, number>,
    storageCap: planet.storageCap,
    structures: planet.structures as Record<string, number>,
    garrison: planet.garrison,
    isStarbase: planet.isStarbase,
    productionReady: planet.productionReady,
  };
}

const planetIdInput = z.object({ planetId: z.string().uuid() });

export const planetsRouter = router({
  /** Planet detail for the client (dual-platform seam) — garrison shown EXACTLY (v1). */
  info: playerProcedure
    .input(planetIdInput)
    .output(planetInfoView)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, ordnance, progression, shipCatalog, turnCosts, market] = await Promise.all([
          getPlanetConfig(ctx.db, player.galaxyId),
          getOrdnanceCatalog(ctx.db, player.galaxyId),
          getProgressionConfig(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
          getTurnCosts(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
        ]);
        const r = await getPlanetInfo(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          config,
          ordnance,
          progression,
          shipCatalog,
          armoryTurnCost: turnCosts.costs.planetLoadArmory,
          market,
        });
        const restock = tradingPostRestockConfig(config);
        const tradingPostSales = tradingPostSalesConfig(config);
        return {
          ...toView(r.planet),
          truceUntil: r.planet.truceUntil ? r.planet.truceUntil.toISOString() : null,
          truceActive: r.truceActive,
          ownerHandle: r.ownerHandle,
          ownerCorpId: r.ownerCorpId,
          ownerCorpName: r.ownerCorpName,
          isOwner: r.isOwner,
          isCorpMember: r.isCorpMember,
          territory: r.territory,
          claimCost: config.claimCost,
          claimAlignmentReward: r.claimAlignmentReward,
          claimBlockedReason: r.claimBlockedReason,
          nextUpgradeCosts: r.nextUpgradeCosts,
          structureUpgradeLadders: r.structureUpgradeLadders,
          garrisonCap: r.garrisonCap,
          viewerLandedHere: r.viewerLandedHere,
          attackable: r.attackable,
          dailyOutput: r.planet.dailyOutput as Record<string, number>,
          nextTick: r.planet.nextTick ? r.planet.nextTick.toISOString() : null,
          production: r.production,
          tradingPost: r.tradingPost,
          payback: r.payback,
          tradingPostRobRules: r.robRules,
          starbaseCost: config.starbaseCost,
          structureMaxLevel: config.structureMaxLevel,
          structureLevelCap: structureLevelCap(config),
          structureLevelGates: r.structureLevelGates,
          storagePolicy: r.storagePolicy,
          garrisonPolicy: r.garrisonPolicy,
          tradingPostRules: {
            buildCost: TRADING_POST.buildCost,
            upgradeCostPerLevel: TRADING_POST.upgradeCostPerLevel,
            maxLevel: TRADING_POST.maxLevel,
            unitsPerTickPerLevel: TRADING_POST.unitsPerTickPerLevel,
            priceFactor: TRADING_POST.priceFactor,
            autoRestock: restock.enabled,
            restockUnitsPerLevelPerTick: restock.unitsPerLevelPerTick,
            stockCapPerLevel: restock.stockCapPerLevel,
            localPortSales: tradingPostSales.localPortSales,
            tillAutoBankPct: tradingPostSales.tillAutoBankPct,
          },
          mineLayRules: r.mineLayRules,
          armory: r.armory,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Owned-planet inventory (My Planets / Corp Planets cards). */
  mine: playerProcedure
    .input(z.object({ scope: z.enum(["player", "corp"]).default("player") }).optional())
    .output(
      z.array(
        planetView.extend({
          truceUntil: z.string().nullable(),
          garrisonCap: z.number(),
          storageUsed: z.number(),
          ownerHandle: z.string(),
          /**
           * #584 (additive): viewer has personally visited this planet's
           * sector. Corp Planets list tints explored vs unexplored from it;
           * older clients ignore the field.
           */
          visited: z.boolean(),
        })
      )
    )
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const scope = input?.scope ?? "player";
      if (scope === "corp" && !player.corpId) return [];
      const config = await getPlanetConfig(ctx.db, player.galaxyId);
      const { and, eq, inArray } = await import("drizzle-orm");
      const { planets, players, sectorVisits } = await import("@bbs/db");
      const rows =
        scope === "player"
          ? await ctx.db
              .select({ planet: planets, ownerHandle: players.handle })
              .from(planets)
              .innerJoin(players, eq(players.id, planets.ownerPlayerId))
              .where(and(eq(planets.galaxyId, player.galaxyId), eq(planets.ownerPlayerId, player.id)))
          : await ctx.db
              .select({ planet: planets, ownerHandle: players.handle })
              .from(planets)
              .innerJoin(players, eq(players.id, planets.ownerPlayerId))
              .where(
                and(
                  eq(planets.galaxyId, player.galaxyId),
                  inArray(
                    planets.ownerPlayerId,
                    ctx.db.select({ id: players.id }).from(players).where(eq(players.corpId, player.corpId!))
                  )
                )
              );
      type MineRow = { planet: PlanetRow; ownerHandle: string };
      const typed = rows as MineRow[];
      const sectorNums = [...new Set(typed.map((r) => r.planet.sectorNumber))];
      const visitedSet = new Set<number>();
      if (sectorNums.length > 0) {
        const visits = await ctx.db
          .select({ sectorNumber: sectorVisits.sectorNumber })
          .from(sectorVisits)
          .where(and(eq(sectorVisits.playerId, player.id), inArray(sectorVisits.sectorNumber, sectorNums)));
        for (const v of visits) visitedSet.add(v.sectorNumber);
      }
      return typed
        .sort((a: MineRow, b: MineRow) => a.planet.sectorNumber - b.planet.sectorNumber)
        .map((r: MineRow) => ({
          ...toView(r.planet),
          truceUntil: r.planet.truceUntil ? r.planet.truceUntil.toISOString() : null,
          garrisonCap: garrisonCapFor(config, r.planet.structures as PlanetStructures),
          storageUsed: storageUsed(r.planet.storage as Record<string, number>),
          ownerHandle: r.ownerHandle,
          visited: visitedSet.has(r.planet.sectorNumber),
        }));
    }),

  /** Raid an enemy planet (1 turn) — conflict siege math, hull-model losses. */
  attack: playerProcedure
    .input(planetIdInput)
    .output(raidResult)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "port_siege");
      try {
        const [config, market, shipCatalog, { contraband }] = await Promise.all([
          getPlanetConfig(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
          getSmugglingConfig(ctx.db, player.galaxyId),
        ]);
        const volumes = commodityVolumes(market, contraband);
        const result = await attackPlanet(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          config,
          volumes,
          shipCatalog,
          rng: csprngUniform,
        });
        return { ...result, player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Capture a garrison-0 enemy planet (1 turn) — everything transfers intact. */
  capture: playerProcedure
    .input(planetIdInput)
    .output(
      z.object({
        player: playerState,
        planet: planetView,
        previousOwnerId: z.string(),
        truceUntil: z.string(),
        launchedShips: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "port_siege");
      try {
        const config = await getPlanetConfig(ctx.db, player.galaxyId);
        const result = await capturePlanet(ctx.db, { playerId: player.id, planetId: input.planetId, config });
        return {
          player: await playerStateFor(ctx.db, result.player),
          planet: toView(result.planet),
          previousOwnerId: result.previousOwnerId,
          truceUntil: result.truceUntil.toISOString(),
          launchedShips: result.launchedShips,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  claim: playerProcedure
    .input(planetIdInput)
    .output(z.object({ player: playerState, planet: planetView }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "planet_claim");
      try {
        const config = await getPlanetConfig(ctx.db, player.galaxyId);
        const result = await claimPlanet(ctx.db, { playerId: player.id, planetId: input.planetId, config });
        return { player: await playerStateFor(ctx.db, result.player), planet: toView(result.planet) };
      } catch (err) {
        rethrow(err);
      }
    }),

  build: playerProcedure
    .input(
      planetIdInput.extend({
        structure: z.string().min(1).max(32),
        /** Target level after the build (#587). Omit = next level only (legacy). */
        toLevel: z.number().int().positive().optional(),
      })
    )
    .output(z.object({ player: playerState, planet: planetView, level: z.number(), cost: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "structure", input.structure);
      try {
        const config = await getPlanetConfig(ctx.db, player.galaxyId);
        const result = await buildStructure(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          structure: input.structure,
          config,
          ...(typeof input.toLevel === "number" ? { toLevel: input.toLevel } : {}),
        });
        return { player: await playerStateFor(ctx.db, result.player), planet: toView(result.planet), level: result.level, cost: result.cost };
      } catch (err) {
        rethrow(err);
      }
    }),

  storage: playerProcedure
    .input(
      planetIdInput.extend({
        commodity: z.string().min(1).max(32),
        units: z.number().int().positive(),
        direction: z.enum(["deposit", "withdraw"]),
      })
    )
    .output(z.object({ planet: planetView, cargo: z.array(z.object({ commodity: z.string(), units: z.number() })) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [market, shipCatalog, { contraband }] = await Promise.all([
          getMarketCatalog(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
          getSmugglingConfig(ctx.db, player.galaxyId),
        ]);
        const volumes = commodityVolumes(market, contraband);
        const result = await transferStorage(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          commodity: input.commodity,
          units: input.units,
          direction: input.direction,
          volumes,
          shipCatalog,
        });
        return { planet: toView(result.planet), cargo: result.cargo };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Colonize (item 24): deploy Mining Workers from inventory into the
   * population, 1-for-1, 0 turns. Clamped at populationCap — the excess
   * stays in inventory.
   */
  colonize: playerProcedure
    .input(planetIdInput.extend({ workers: z.number().int().positive().max(100_000) }))
    .output(z.object({ player: playerState, planet: planetView, deployed: z.number(), inventory: z.record(z.string(), z.number()) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getPlanetConfig(ctx.db, player.galaxyId);
        const result = await colonizePlanet(ctx.db, { playerId: player.id, planetId: input.planetId, workers: input.workers, config });
        return {
          player: await playerStateFor(ctx.db, result.player),
          planet: toView(result.planet),
          deployed: result.deployed,
          inventory: { ...((result.player.inventory ?? {}) as Record<string, number>) },
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  collect: playerProcedure
    .input(planetIdInput)
    .output(z.object({ planet: planetView, collected: z.record(z.string(), z.number()) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const config = await getPlanetConfig(ctx.db, player.galaxyId);
        const result = await collectProduction(ctx.db, { playerId: player.id, planetId: input.planetId, config });
        return { planet: toView(result.planet), collected: result.collected };
      } catch (err) {
        rethrow(err);
      }
    }),

  land: playerProcedure.input(planetIdInput).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      await landOnPlanet(ctx.db, { playerId: player.id, planetId: input.planetId });
      return { landed: true };
    } catch (err) {
      rethrow(err);
    }
  }),

  launch: playerProcedure.mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      await launchFromPlanet(ctx.db, { playerId: player.id });
      return { launched: true };
    } catch (err) {
      rethrow(err);
    }
  }),

  /**
   * Rename a planet (v2.0.7 — the mobile ✎ finally has a backend). STRICTLY
   * owner-only, co-located, 0 turns; validation is THE domain profanity/shape
   * gate with the metaSocial denylist (same approach as sector naming).
   * Nothing public is emitted — it's the owner's private housekeeping.
   */
  rename: playerProcedure
    .input(planetIdInput.extend({ name: z.string().min(1).max(64) }))
    .output(z.object({ id: z.string(), name: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const { profanityDenylist } = await getMetaSocialConfig(ctx.db, player.galaxyId);
        const result = await renamePlanet(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          name: input.name,
          denylist: profanityDenylist,
        });
        return { id: result.planet.id, name: result.planet.name };
      } catch (err) {
        rethrow(err);
      }
    }),

  transfer: playerProcedure
    .input(planetIdInput.extend({ targetPlayerId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        await transferPlanet(ctx.db, { playerId: player.id, planetId: input.planetId, targetPlayerId: input.targetPlayerId });
        return { transferred: true };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Planetary minelaying (planet-sector-defense spec §7) — convert garrison
   * fighters + credits into ORDINARY catalog mines in the planet's own
   * sector. No new engine path: the rows are `kind = "mines"`, so the
   * existing entry trigger, scan, ordnance.attack and decay all apply.
   * One-way — the fighters leave the siege garrison for good.
   */
  layMines: playerProcedure
    .input(planetIdInput.extend({ mines: z.number().int().positive().max(1000) }))
    .output(
      z.object({
        player: playerState,
        planet: planetView,
        mines: z.number(),
        fightersSpent: z.number(),
        creditsSpent: z.number(),
        garrison: z.number(),
        sectorMines: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, ordnance, progression, turnCosts] = await Promise.all([
          getPlanetConfig(ctx.db, player.galaxyId),
          getOrdnanceCatalog(ctx.db, player.galaxyId),
          getProgressionConfig(ctx.db, player.galaxyId),
          getTurnCosts(ctx.db, player.galaxyId),
        ]);
        // The gate lives on planet_config (§7.3) rather than `level_gates`:
        // a live galaxy's stored gates array has no row for it, and gateFor
        // fails OPEN at level 1 — this defaults in at 8 with no paste.
        // #385: seasons pinned from W4 on carry it in their gate table (L19); absent = this.
        requireLevel(progression, player.xp, layMinesLevelGate(planetDefenseConfig(config).layLevelGate, progression));
        const result = await layPlanetMines(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          mines: input.mines,
          config,
          ordnance,
          turnCost: turnCosts.costs.planetLayMines,
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          planet: toView(result.planet),
          mines: result.mines,
          fightersSpent: result.fightersSpent,
          creditsSpent: result.creditsSpent,
          garrison: result.garrison,
          sectorMines: result.sectorMines,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Planet armory (#376) — move barracks-built torpedoes and garrison
   * fighters above the reserve onto the caller's ship, landed HERE. Loading
   * is a withdrawal from the planet, so corpmates obey the #409 garrison
   * rule. Quantities clamp to what loads (restock's rule).
   */
  loadArmory: playerProcedure
    .input(
      planetIdInput.extend({
        fighters: z.number().int().min(0).max(100_000).default(0),
        torps: z.number().int().min(0).max(100_000).default(0),
      })
    )
    .output(
      z.object({
        player: playerState,
        planet: planetView,
        loaded: z.object({ fighters: z.number(), torps: z.number() }),
        ship: z.object({ fighters: z.number(), torps: z.number() }),
        garrison: z.number(),
        armoryTorps: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [config, catalog, turnCosts] = await Promise.all([
          getPlanetConfig(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
          getTurnCosts(ctx.db, player.galaxyId),
        ]);
        const result = await loadPlanetArmory(ctx.db, {
          playerId: player.id,
          planetId: input.planetId,
          fighters: input.fighters,
          torps: input.torps,
          config,
          catalog,
          turnCost: turnCosts.costs.planetLoadArmory,
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          planet: toView(result.planet),
          loaded: result.loaded,
          ship: { fighters: result.ship.fighters, torps: result.ship.torps },
          garrison: result.planet.garrison,
          armoryTorps: result.planet.armoryTorps,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  buildStarbase: playerProcedure
    .input(planetIdInput)
    .output(z.object({ player: playerState, planet: planetView }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "starbase_build");
      try {
        const config = await getPlanetConfig(ctx.db, player.galaxyId);
        const result = await buildStarbase(ctx.db, { playerId: player.id, planetId: input.planetId, config });
        return { player: await playerStateFor(ctx.db, result.player), planet: toView(result.planet) };
      } catch (err) {
        rethrow(err);
      }
    }),
});
