/** Items router — buy consumables, cloak, staff garrisons. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState, jettisonWorkersInput, jettisonWorkersOutput } from "@bbs/contracts";
import { ORDNANCE_ITEM_KEYS, isRetiredItem, isShipCloakItem, shipCloakHoursFor } from "@bbs/domain";
import { DockingError } from "../repos/docking.js";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getFactionConfig, getItemsCatalog, getMarketCatalog, getPlanetConfig, getTurnCosts, ConfigError } from "../repos/config.js";
import { ItemsError, activateCloak, buyItem, garrisonPlanet, inventoryOf, jettisonWorkers } from "../repos/items.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import { archetypesWithService } from "../repos/portServices.js";

const ITEMS_ERROR_CODES: Record<ItemsError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  UNKNOWN_ITEM: "BAD_REQUEST",
  NO_VENDOR: "PRECONDITION_FAILED",
  BAD_QUANTITY: "BAD_REQUEST",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  INSUFFICIENT_ITEMS: "PRECONDITION_FAILED",
  ALREADY_CLOAKED: "PRECONDITION_FAILED",
  NOT_YOURS: "FORBIDDEN",
  GARRISON_CAP: "PRECONDITION_FAILED",
  NOT_HERE: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  if (err instanceof ItemsError) throw new TRPCError({ code: ITEMS_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const itemsRouter = router({
  buy: playerProcedure
    .input(z.object({ key: z.string().min(1).max(48), quantity: z.number().int().positive() }))
    .output(z.object({ player: playerState, cost: z.number(), inventory: z.record(z.string(), z.number()) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, market] = await Promise.all([
          getItemsCatalog(ctx.db, player.galaxyId),
          getMarketCatalog(ctx.db, player.galaxyId),
        ]);
        const item = catalog.items.find((i) => i.key === input.key);
        const serviceArchetypes = item?.requiresService
          ? archetypesWithService(market, item.requiresService)
          : undefined;
        const result = await buyItem(ctx.db, {
          playerId: player.id,
          key: input.key,
          quantity: input.quantity,
          catalog,
          ...(serviceArchetypes ? { serviceArchetypes } : {}),
        });
        return { player: await playerStateFor(ctx.db, result.player), cost: result.cost, inventory: inventoryOf(result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Engage a ship cloak. #381: optional `itemKey` picks the tier device
   * (base 2h, 8h, 24h); old clients send no input and burn the base device.
   */
  cloak: playerProcedure
    .input(z.object({ itemKey: z.string().min(1).max(48).optional() }).optional())
    .output(z.object({ player: playerState, cloakedUntil: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getItemsCatalog(ctx.db, player.galaxyId);
        const result = await activateCloak(ctx.db, {
          playerId: player.id,
          catalog,
          ...(input?.itemKey ? { itemKey: input.itemKey } : {}),
        });
        return { player: await playerStateFor(ctx.db, result.player), cloakedUntil: result.cloakedUntil.toISOString() };
      } catch (err) {
        rethrow(err);
      }
    }),

  garrison: playerProcedure
    .input(z.object({ planetId: z.string().uuid(), quantity: z.number().int().positive(), direction: z.enum(["deploy", "withdraw"]) }))
    .output(z.object({ player: playerState, garrison: z.number(), inventory: z.record(z.string(), z.number()) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const planetConfig = await getPlanetConfig(ctx.db, player.galaxyId);
        const result = await garrisonPlanet(ctx.db, { playerId: player.id, ...input, planetConfig });
        return { player: await playerStateFor(ctx.db, result.player), garrison: result.garrison, inventory: inventoryOf(result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Vent Mining Workers into space — factions §2 deed (−10 alignment each by
   * default, `factions.jettisonWorkerAlignment`), the fast lever toward
   * Pirate. Turn cost rides `turn_costs.jettisonWorkers` (shipped 0, v1).
   */
  jettisonWorkers: playerProcedure
    .input(jettisonWorkersInput)
    .output(jettisonWorkersOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [factionConfig, turnCosts] = await Promise.all([
          getFactionConfig(ctx.db, player.galaxyId),
          getTurnCosts(ctx.db, player.galaxyId),
        ]);
        const result = await jettisonWorkers(ctx.db, {
          playerId: player.id,
          quantity: input.quantity,
          factionConfig,
          turnCost: turnCosts.costs.jettisonWorkers,
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          jettisoned: result.jettisoned,
          alignmentDelta: result.alignmentDelta,
          workersRemaining: result.workersRemaining,
          inventory: inventoryOf(result.player),
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  mine: playerProcedure.output(z.record(z.string(), z.number())).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    return inventoryOf(player);
  }),

  /** The live items catalog — THE price authority (deployables included). */
  catalog: playerProcedure
    .output(
      z.array(
        z.object({
          key: z.string(),
          name: z.string(),
          price: z.number(),
          maxPerTxn: z.number(),
          requiresService: z.string().nullable(),
          /**
           * The ordnance kind this item deploys as (null = not a deployable).
           * On the wire so the client's Supply shop and deploy control read
           * ONE authority instead of mirroring ORDNANCE_ITEM_KEYS.
           */
          ordnanceKind: z.string().nullable(),
          /**
           * #381: hours this device cloaks the ship (null = not a ship cloak).
           * The base device reports the season's shipCloakHours.
           */
          cloakHours: z.number().nullable().optional(),
        })
      )
    )
    .query(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getItemsCatalog(ctx.db, player.galaxyId);
        const kindByItem = new Map(Object.entries(ORDNANCE_ITEM_KEYS).map(([kind, itemKey]) => [itemKey, kind]));
        // Retired items are not listed: this query is what every client's
        // Supply shop renders, so dropping the row is what stops the sale on
        // builds that predate the retirement.
        return catalog.items.filter((item) => !isRetiredItem(item.key)).map((item) => ({
          ...item,
          ordnanceKind: kindByItem.get(item.key) ?? null,
          cloakHours: isShipCloakItem(item) ? shipCloakHoursFor(item, catalog) : null,
        }));
      } catch (err) {
        rethrow(err);
      }
    }),
});
