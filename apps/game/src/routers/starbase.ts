/**
 * Starbase router — vaults (owner-only, in-sector) + corp ship pool
 * (walkthrough item 23). game_log rides the playerProcedure middleware.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, playerState } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getItemsCatalog, getShipCatalog, ConfigError } from "../repos/config.js";
import {
  StarbaseError,
  claimShipFromPool,
  donateShipToPool,
  getStarbaseInfo,
  vaultCreditTransfer,
  vaultItemTransfer,
} from "../repos/starbase.js";

const STARBASE_ERROR_CODES: Record<StarbaseError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_SUCH_PLANET: "NOT_FOUND",
  NOT_HERE: "PRECONDITION_FAILED",
  NO_STARBASE: "PRECONDITION_FAILED",
  NOT_YOURS: "FORBIDDEN",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  INSUFFICIENT_ITEMS: "PRECONDITION_FAILED",
  UNKNOWN_ITEM: "BAD_REQUEST",
  NOT_CORP_STARBASE: "PRECONDITION_FAILED",
  NOT_CORP_MEMBER: "FORBIDDEN",
  NO_SUCH_SHIP: "NOT_FOUND",
  SHIP_ACTIVE: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof StarbaseError) throw new TRPCError({ code: STARBASE_ERROR_CODES[err.code], message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

const planetIdInput = z.object({ planetId: z.string().uuid() });

/** Credits when itemKey is absent; item vault when present. One shape, no mirrors. */
const vaultTransferInput = planetIdInput.extend({
  amount: z.number().int().positive(),
  itemKey: z.string().min(1).max(48).optional(),
});

const vaultView = z.object({ credits: z.number(), items: z.record(z.string(), z.number()) });

const pooledShipView = z.object({
  id: z.string(),
  name: z.string(),
  classKey: z.string(),
  className: z.string(),
  tier: z.number(),
  holds: z.number(),
  shields: z.number(),
  fighters: z.number(),
  torps: z.number(),
  hull: z.number(),
  donorHandle: z.string(),
});

async function vaultMutation(
  ctx: { db: Parameters<typeof getActiveEnrollment>[0]; auth: { uid: string } },
  input: z.infer<typeof vaultTransferInput>,
  direction: "deposit" | "withdraw"
) {
  const player = await requirePlayer(ctx.db, ctx.auth.uid);
  try {
    if (input.itemKey) {
      const catalog = await getItemsCatalog(ctx.db, player.galaxyId);
      const r = await vaultItemTransfer(ctx.db, {
        playerId: player.id,
        planetId: input.planetId,
        itemKey: input.itemKey,
        quantity: input.amount,
        direction,
        catalog,
      });
      return {
        player: await playerStateFor(ctx.db, r.player),
        vault: { credits: null as number | null, items: r.vaultItems },
        inventory: { ...(r.player.inventory as Record<string, number>) },
      };
    }
    const r = await vaultCreditTransfer(ctx.db, {
      playerId: player.id,
      planetId: input.planetId,
      amount: input.amount,
      direction,
    });
    return {
      player: await playerStateFor(ctx.db, r.player),
      vault: { credits: r.vaultCredits, items: null as Record<string, number> | null },
      inventory: { ...(r.player.inventory as Record<string, number>) },
    };
  } catch (err) {
    rethrow(err);
  }
}

const vaultMutationOutput = z.object({
  player: playerState,
  vault: z.object({ credits: z.number().nullable(), items: z.record(z.string(), z.number()).nullable() }),
  inventory: z.record(z.string(), z.number()),
});

export const starbaseRouter = router({
  /** Starbase section read model: vault for the owner, pool for corp members. */
  info: playerProcedure
    .input(planetIdInput)
    .output(
      z.object({
        planetId: z.string(),
        isStarbase: z.boolean(),
        inSector: z.boolean(),
        isOwner: z.boolean(),
        corpStarbase: z.boolean(),
        vault: vaultView.nullable(),
        itemCatalog: z.array(z.object({ key: z.string(), name: z.string() })),
        pool: z.array(pooledShipView).nullable(),
      })
    )
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [itemsCatalog, shipCatalog] = await Promise.all([
          getItemsCatalog(ctx.db, player.galaxyId),
          getShipCatalog(ctx.db, player.galaxyId),
        ]);
        return await getStarbaseInfo(ctx.db, { playerId: player.id, planetId: input.planetId, itemsCatalog, shipCatalog });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Wallet→vault credits, or inventory→vault items when itemKey is given. */
  vaultDeposit: playerProcedure
    .input(vaultTransferInput)
    .output(vaultMutationOutput)
    .mutation(async ({ ctx, input }) => vaultMutation(ctx, input, "deposit")),

  /** Vault→wallet credits, or vault→inventory items when itemKey is given. */
  vaultWithdraw: playerProcedure
    .input(vaultTransferInput)
    .output(vaultMutationOutput)
    .mutation(async ({ ctx, input }) => vaultMutation(ctx, input, "withdraw")),

  /** Donate a non-active owned ship to the corp pool — CARGO IS DELETED. */
  donateShip: playerProcedure
    .input(planetIdInput.extend({ shipId: z.string().uuid() }))
    .output(z.object({ pooled: pooledShipView.pick({ id: true, name: true, classKey: true }) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const r = await donateShipToPool(ctx.db, { playerId: player.id, planetId: input.planetId, shipId: input.shipId });
        return { pooled: { id: r.pooled.id, name: r.pooled.name, classKey: r.pooled.classKey } };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Claim a pooled ship — arrives in your garage INACTIVE and empty. */
  claimShip: playerProcedure
    .input(planetIdInput.extend({ pooledShipId: z.string().uuid() }))
    .output(z.object({ ship: z.object({ id: z.string(), name: z.string(), classKey: z.string(), active: z.boolean() }) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const r = await claimShipFromPool(ctx.db, { playerId: player.id, planetId: input.planetId, pooledShipId: input.pooledShipId });
        return { ship: { id: r.ship.id, name: r.ship.name, classKey: r.ship.classKey, active: r.ship.active } };
      } catch (err) {
        rethrow(err);
      }
    }),
});
