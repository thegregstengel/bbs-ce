/** Luxury router (#380) — the big-ticket season sinks: storefront + purchase. */
import { TRPCError } from "@trpc/server";
import { router, luxuryBuyInput, luxuryBuyOutput, luxuryStorefrontOutput } from "@bbs/contracts";
import { DockingError } from "../repos/docking.js";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getLuxuryCatalog, getMarketCatalog, getProgressionConfig, ConfigError } from "../repos/config.js";
import { archetypesWithService } from "../repos/portServices.js";
import { LuxuryError, buyLuxury, luxuryStorefront, vendorArchetypesFor } from "../repos/luxury.js";

const LUXURY_ERROR_CODES: Record<LuxuryError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  UNKNOWN_ITEM: "BAD_REQUEST",
  CATALOG_CLOSED: "PRECONDITION_FAILED",
  NOT_SOLD_HERE: "PRECONDITION_FAILED",
  LEGEND_GATE: "PRECONDITION_FAILED", // same code requireLegend raises
  ALREADY_OWNED: "CONFLICT",
  NEEDS_MODULE: "PRECONDITION_FAILED",
  BAD_TARGET: "BAD_REQUEST",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
  if (err instanceof LuxuryError) throw new TRPCError({ code: LUXURY_ERROR_CODES[err.code], message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

async function contextFor(db: Parameters<typeof getLuxuryCatalog>[0], galaxyId: string) {
  const [catalog, market, progression] = await Promise.all([
    getLuxuryCatalog(db, galaxyId),
    getMarketCatalog(db, galaxyId),
    getProgressionConfig(db, galaxyId),
  ]);
  return { catalog, progression, vendors: vendorArchetypesFor(archetypesWithService(market, "blackmarket")) };
}

export const luxuryRouter = router({
  /** Every luxury item with its price, effect, where it's sold and why you can't buy it (if you can't). */
  catalog: playerProcedure.output(luxuryStorefrontOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return await luxuryStorefront(ctx.db, { player, ...(await contextFor(ctx.db, player.galaxyId)) });
    } catch (err) {
      rethrow(err);
    }
  }),

  buy: playerProcedure
    .input(luxuryBuyInput)
    .output(luxuryBuyOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await buyLuxury(ctx.db, {
          playerId: player.id,
          key: input.key,
          portId: input.portId,
          moduleKey: input.moduleKey,
          ...(await contextFor(ctx.db, player.galaxyId)),
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          key: result.key,
          cost: result.cost,
          expiresAt: result.expiresAt ? result.expiresAt.toISOString() : null,
          portId: result.portId,
          module: result.module,
        };
      } catch (err) {
        rethrow(err);
      }
    }),
});
