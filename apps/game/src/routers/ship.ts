/**
 * Ship router — S1.3 leg 4. Shipyard catalog/buy/sell/switch, stat upgrades,
 * drive installs (the purchase half of nav's deferred warp), rename, repair.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  router,
  buyShipInput,
  buyShipOutput,
  driveInput,
  driveOutput,
  garageOutput,
  renameShipInput,
  renameShipOutput,
  repairOutput,
  restockShipInput,
  restockShipOutput,
  sellShipOutput,
  shipDetail,
  shipIdInput,
  switchShipInput,
  switchShipOutput,
  shipyardCatalogOutput,
  sweepLimpetsOutput,
  techhubCatalogOutput,
  upgradeShipInput,
  upgradeShipOutput,
} from "@bbs/contracts";
import { commodityVolumes, techhubWithSeasonGates } from "@bbs/domain";
import { DockingError } from "../repos/docking.js";
// ONE derivation of "which archetypes operate service X" — the expression was
// hand-inlined at a dozen call sites.
import { archetypesWithService } from "../repos/portServices.js";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getLimpetConfig, getMarketCatalog, getProgressionConfig, getShipCatalog, getSmugglingConfig, getTechhubCatalog, ConfigError } from "../repos/config.js";
import { LimpetError, sweepLimpets } from "../repos/limpets.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { requireGate, requireHullTier } from "../util/gates.js";
import {
  ShipError,
  installTechModule,
  buyShip,
  installOrUpgradeDrive,
  listShips,
  renameShip,
  repairAtPort,
  restockShip,
  sellShip,
  shipyardCatalog,
  switchShip,
  techhubCatalogFor,
  toShipDetail,
  upgradeShipStat,
} from "../repos/ship.js";

const SHIP_ERROR_CODES: Record<ShipError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NO_SHIPYARD: "PRECONDITION_FAILED",
  UNKNOWN_CLASS: "BAD_REQUEST",
  NOT_SOLD_HERE: "PRECONDITION_FAILED",
  PURCHASE_GATE: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  NO_SUCH_SHIP: "NOT_FOUND",
  SHIP_ACTIVE: "PRECONDITION_FAILED",
  LAST_SHIP: "PRECONDITION_FAILED",
  MAXED: "PRECONDITION_FAILED",
  ALREADY_INSTALLED: "PRECONDITION_FAILED",
  DRIVE_GATE: "PRECONDITION_FAILED",
  NO_REPAIR: "PRECONDITION_FAILED",
  POD_PENDING: "PRECONDITION_FAILED",
  CARGO_WONT_FIT: "PRECONDITION_FAILED",
  BAD_NAME: "BAD_REQUEST",
};

function rethrow(err: unknown): never {
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  if (err instanceof ShipError) throw new TRPCError({ code: SHIP_ERROR_CODES[err.code], message: err.message });
  // v1 parity: exhausted turns surface as CONFLICT with the reset countdown
  // (repair charges turn_costs.repair when a season configures it above 0).
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

const LIMPET_ERROR_CODES: Record<LimpetError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  LIMPET_CAP: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  INSUFFICIENT_INVENTORY: "PRECONDITION_FAILED",
  NO_SUCH_LIMPET: "NOT_FOUND",
  NO_SHIPYARD: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  IMMUNE: "PRECONDITION_FAILED",
};

function rethrowLimpet(err: unknown): never {
  if (err instanceof LimpetError) throw new TRPCError({ code: LIMPET_ERROR_CODES[err.code], message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const shipRouter = router({
  /** Hulls on offer at the current sector's shipyard, purchase gates evaluated. */
  shipyard: playerProcedure.output(shipyardCatalogOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const [catalog, market, { contraband }] = await Promise.all([
        getShipCatalog(ctx.db, player.galaxyId),
        getMarketCatalog(ctx.db, player.galaxyId),
        getSmugglingConfig(ctx.db, player.galaxyId),
      ]);
      // Cargo volume aboard feeds the hull-swap quotes (#349) — the same
      // volumes buy uses, so the quote's "fits" is the purchase's.
      return await shipyardCatalog(ctx.db, player, catalog, commodityVolumes(market, contraband));
    } catch (err) {
      rethrow(err);
    }
  }),

  garage: playerProcedure.output(garageOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const catalog = await getShipCatalog(ctx.db, player.galaxyId);
      const ships = await listShips(ctx.db, player.id);
      return { ships: ships.map((s) => toShipDetail(s, catalog)) };
    } catch (err) {
      rethrow(err);
    }
  }),

  buy: playerProcedure
    .input(buyShipInput)
    .output(buyShipOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, market, progression, { contraband }] = await Promise.all([
          getShipCatalog(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
          getProgressionConfig(ctx.db, player.galaxyId),
          getSmugglingConfig(ctx.db, player.galaxyId),
        ]);
        const wanted = catalog.classes.find((c: (typeof catalog.classes)[number]) => c.key === input.classKey);
        if (wanted) requireHullTier(progression, player.xp, wanted.tier);
        // Contraband lots surviving the hull swap count at their real volume.
        const volumes = commodityVolumes(market, contraband);
        const result = await buyShip(ctx.db, {
          playerId: player.id,
          classKey: input.classKey,
          ...(input.name !== undefined ? { name: input.name } : {}),
          // Omitted by pre-#349 clients → the legacy purchase (see buyShipInput).
          ...(input.keepOldHull !== undefined ? { keepOldHull: input.keepOldHull } : {}),
          catalog,
          volumes,
        });
        return {
          ship: toShipDetail(result.ship, catalog),
          player: await playerStateFor(ctx.db, result.player),
          cargoLostUnits: result.cargoLostUnits,
          ...(result.swap ? { swap: result.swap } : {}),
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  sellShip: playerProcedure
    .input(shipIdInput)
    .output(sellShipOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getShipCatalog(ctx.db, player.galaxyId);
        const result = await sellShip(ctx.db, { playerId: player.id, shipId: input.shipId, catalog });
        return { creditsReceived: result.creditsReceived, player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  switch: playerProcedure
    .input(switchShipInput)
    .output(switchShipOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getShipCatalog(ctx.db, player.galaxyId);
        // #380 hull-swap bay: volumes only matter when cargo moves.
        let volumes: Record<string, number> | undefined;
        if (input.moveCargo) {
          const [market, { contraband }] = await Promise.all([
            getMarketCatalog(ctx.db, player.galaxyId),
            getSmugglingConfig(ctx.db, player.galaxyId),
          ]);
          volumes = commodityVolumes(market, contraband);
        }
        const { ship, cargoMovedUnits } = await switchShip(ctx.db, {
          playerId: player.id,
          shipId: input.shipId,
          catalog,
          ...(input.moveCargo ? { moveCargo: true, volumes: volumes ?? {} } : {}),
        });
        return { ...toShipDetail(ship, catalog), ...(cargoMovedUnits !== undefined ? { cargoMovedUnits } : {}) };
      } catch (err) {
        rethrow(err);
      }
    }),

  upgrade: playerProcedure
    .input(upgradeShipInput)
    .output(upgradeShipOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getShipCatalog(ctx.db, player.galaxyId);
        const result = await upgradeShipStat(ctx.db, {
          playerId: player.id,
          stat: input.stat,
          catalog,
          ...(typeof input.toTier === "number" ? { toTier: input.toTier } : {}),
        });
        return {
          ship: toShipDetail(result.ship, catalog),
          player: await playerStateFor(ctx.db, result.player),
          tier: result.tier,
          gain: result.gain,
          cost: result.cost,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  installDrive: playerProcedure
    .input(driveInput)
    .output(driveOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getShipCatalog(ctx.db, player.galaxyId);
        const progression = await getProgressionConfig(ctx.db, player.galaxyId);
        if (input.drive === "tesseract") {
          requireGate(progression, player.xp, "upgrade", "tesseract");
        }
        const result = await installOrUpgradeDrive(ctx.db, {
          playerId: player.id,
          drive: input.drive,
          catalog,
          curve: progression.curve,
          ...(typeof input.toLevel === "number" ? { toLevel: input.toLevel } : {}),
        });
        return { ship: toShipDetail(result.ship, catalog), player: await playerStateFor(ctx.db, result.player), cost: result.cost, level: result.level };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Tech hub storefront — catalog rows with server-evaluated gates. */
  techhub: playerProcedure.output(techhubCatalogOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const [techhub, market, progression] = await Promise.all([
        getTechhubCatalog(ctx.db, player.galaxyId),
        getMarketCatalog(ctx.db, player.galaxyId),
        getProgressionConfig(ctx.db, player.galaxyId),
      ]);
      const techhubArchetypes = market.archetypes
        .filter((a) => a.services.includes("upgrade") || a.services.includes("research"))
        .map((a) => a.key);
      // #385: a pinned season's module gates override the catalog's (absent = catalog levels).
      return await techhubCatalogFor(ctx.db, { player, catalog: techhubWithSeasonGates(techhub, progression), curve: progression.curve, techhubArchetypes });
    } catch (err) {
      rethrow(err);
    }
  }),

  installModule: playerProcedure
    .input(z.object({ moduleKey: z.string().min(1).max(48) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, techhub, market, progression] = await Promise.all([
          getShipCatalog(ctx.db, player.galaxyId),
          getTechhubCatalog(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
          getProgressionConfig(ctx.db, player.galaxyId),
        ]);
        const techhubArchetypes = market.archetypes
          .filter((a) => a.services.includes("upgrade") || a.services.includes("research"))
          .map((a) => a.key);
        const result = await installTechModule(ctx.db, {
          playerId: player.id,
          moduleKey: input.moduleKey,
          catalog: techhubWithSeasonGates(techhub, progression),
          curve: progression.curve,
          techhubArchetypes,
        });
        return { ship: toShipDetail(result.ship, catalog), player: await playerStateFor(ctx.db, result.player), cost: result.cost };
      } catch (err) {
        rethrow(err);
      }
    }),

  rename: playerProcedure
    .input(renameShipInput)
    .output(renameShipOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getShipCatalog(ctx.db, player.galaxyId);
        const result = await renameShip(ctx.db, { playerId: player.id, name: input.name, catalog });
        return { ship: toShipDetail(result.ship, catalog), player: await playerStateFor(ctx.db, result.player), cost: result.cost };
      } catch (err) {
        rethrow(err);
      }
    }),

  repair: playerProcedure.output(repairOutput).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const [catalog, market] = await Promise.all([
        getShipCatalog(ctx.db, player.galaxyId),
        getMarketCatalog(ctx.db, player.galaxyId),
      ]);
      const repairArchetypes = archetypesWithService(market, "repair");
      const result = await repairAtPort(ctx.db, { playerId: player.id, catalog, repairArchetypes });
      return { ship: toShipDetail(result.ship, catalog), player: await playerStateFor(ctx.db, result.player), cost: result.cost, repaired: result.repaired };
    } catch (err) {
      rethrow(err);
    }
  }),

  /**
   * Restock bays (item 20): buy fighters/torpedoes where the shipyard service
   * operates. Wallet-only; quantities clamp to the maxStatsFor ceilings.
   */
  restock: playerProcedure
    .input(restockShipInput)
    .output(restockShipOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, market] = await Promise.all([
          getShipCatalog(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
        ]);
        const shipyardArchetypes = archetypesWithService(market, "shipyard");
        const result = await restockShip(ctx.db, {
          playerId: player.id,
          fighters: input.fighters,
          torps: input.torps,
          catalog,
          shipyardArchetypes,
        });
        return {
          ship: toShipDetail(result.ship, catalog),
          player: await playerStateFor(ctx.db, result.player),
          bought: result.bought,
          cost: result.cost,
          prices: { perFighter: catalog.restock.perFighter, perTorp: catalog.restock.perTorp },
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Limpet detection sweep (yard service, design 2026-07-14): flat config fee
   * charged EVEN IF CLEAN; scrubs every attached tracker from the active ship
   * and reveals each planter's handle + the sector where it was planted.
   */
  sweepLimpets: playerProcedure.output(sweepLimpetsOutput).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const [config, market] = await Promise.all([
        getLimpetConfig(ctx.db, player.galaxyId),
        getMarketCatalog(ctx.db, player.galaxyId),
      ]);
      const shipyardArchetypes = archetypesWithService(market, "shipyard");
      const result = await sweepLimpets(ctx.db, { playerId: player.id, config, shipyardArchetypes });
      return { player: await playerStateFor(ctx.db, result.player), cost: result.cost, swept: result.swept };
    } catch (err) {
      rethrowLimpet(err);
    }
  }),
});
