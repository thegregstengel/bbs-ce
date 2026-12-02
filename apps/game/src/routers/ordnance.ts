/**
 * Ordnance router — conflict spec §4. deploy / attack / list. Entry triggers
 * fire inside nav.move / nav.warp (see nav router's ordnance wiring).
 */
import { csprngUniform } from "../util/rng.js";
import { TRPCError } from "@trpc/server";
import {
  router,
  ordnanceAttackOutput,
  ordnanceAttackPreviewOutput,
  ordnanceDeployInput,
  ordnanceDeployOutput,
  ordnanceHeadroomOutput,
  ordnanceListOutput,
  ordnanceMineActionsOutput,
  ordnanceRecoverMinesInput,
  ordnanceRecoverMinesOutput,
  ordnanceSweepMinesInput,
  ordnanceSweepMinesOutput,
} from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getOrdnanceCatalog, getTurnCosts, ConfigError } from "../repos/config.js";
import { InsufficientTurnsError } from "../repos/turns.js";
import {
  OrdnanceError,
  attackOrdnance,
  deployOrdnance,
  listOrdnance,
  mineActions,
  ordnanceHeadroom,
  previewOrdnanceAttack,
  recoverMines,
  sweepMines,
} from "../repos/ordnance.js";

const ORDNANCE_ERROR_CODES: Record<OrdnanceError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  UNKNOWN_TYPE: "BAD_REQUEST",
  NO_DEPLOY_ZONE: "PRECONDITION_FAILED",
  SECTOR_CAP: "PRECONDITION_FAILED",
  PLAYER_CAP: "PRECONDITION_FAILED",
  INSUFFICIENT_INVENTORY: "PRECONDITION_FAILED",
  NOTHING_THERE: "PRECONDITION_FAILED",
  NO_ACTIVE_SHIP: "PRECONDITION_FAILED",
  IMMUNE: "PRECONDITION_FAILED",
  NOT_A_SWEEPER: "PRECONDITION_FAILED",
  NO_TORPEDOES: "PRECONDITION_FAILED",
};

function rethrow(err: unknown): never {
  if (err instanceof OrdnanceError) throw new TRPCError({ code: ORDNANCE_ERROR_CODES[err.code], message: err.message });
  if (err instanceof InsufficientTurnsError) throw new TRPCError({ code: "CONFLICT", message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

export const ordnanceRouter = router({
  deploy: playerProcedure
    .input(ordnanceDeployInput)
    .output(ordnanceDeployOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const catalog = await getOrdnanceCatalog(ctx.db, player.galaxyId);
        const result = await deployOrdnance(ctx.db, {
          playerId: player.id,
          kind: input.kind,
          quantity: input.quantity,
          catalog,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.ordnanceDeploy,
        });
        return { player: await playerStateFor(ctx.db, result.player), deployed: result.deployed, remaining: result.remaining };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * What an attack here would face and what the odds are, before the turn is
   * spent. Free and read-only — the confirm dialog quotes THIS.
   */
  attackPreview: playerProcedure.output(ordnanceAttackPreviewOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const [catalog, turnCosts] = await Promise.all([
        getOrdnanceCatalog(ctx.db, player.galaxyId),
        getTurnCosts(ctx.db, player.galaxyId),
      ]);
      return await previewOrdnanceAttack(ctx.db, { player, catalog, turnCost: turnCosts.costs.ordnanceAttack });
    } catch (err) {
      rethrow(err);
    }
  }),

  attack: playerProcedure.output(ordnanceAttackOutput).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const catalog = await getOrdnanceCatalog(ctx.db, player.galaxyId);
      const result = await attackOrdnance(ctx.db, {
        playerId: player.id,
        turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.ordnanceAttack,
        catalog,
        rng: csprngUniform,
      });
      return {
        player: await playerStateFor(ctx.db, result.player),
        won: result.won,
        destroyedUnits: result.destroyedUnits,
        winChance: result.winChance,
        shipDestroyed: result.shipDestroyed,
        losses: result.losses,
      };
    } catch (err) {
      rethrow(err);
    }
  }),

  /** Deploy room here, per kind — the numbers deploy enforces (caps are never mirrored client-side). */
  headroom: playerProcedure.output(ordnanceHeadroomOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const catalog = await getOrdnanceCatalog(ctx.db, player.galaxyId);
      return await ordnanceHeadroom(ctx.db, player, catalog);
    } catch (err) {
      rethrow(err);
    }
  }),

  /** #371 — the recover/sweep readout for the current sector (free, read-only). */
  mineActions: playerProcedure.output(ordnanceMineActionsOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      const [catalog, turnCosts] = await Promise.all([
        getOrdnanceCatalog(ctx.db, player.galaxyId),
        getTurnCosts(ctx.db, player.galaxyId),
      ]);
      return await mineActions(ctx.db, {
        player,
        catalog,
        recoverTurnCost: turnCosts.costs.ordnanceRecover,
        sweepTurnCost: turnCosts.costs.ordnanceSweep,
      });
    } catch (err) {
      rethrow(err);
    }
  }),

  /** #371 — scoop your own mines here back into inventory. */
  recoverMines: playerProcedure
    .input(ordnanceRecoverMinesInput)
    .output(ordnanceRecoverMinesOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await recoverMines(ctx.db, {
          playerId: player.id,
          quantity: input?.quantity,
          turnCost: (await getTurnCosts(ctx.db, player.galaxyId)).costs.ordnanceRecover,
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          recovered: result.recovered,
          aboard: result.aboard,
          leftInField: result.leftInField,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** #371 — Patrol-line T3+ hulls clear hostile mines at torpedoes per mine. */
  sweepMines: playerProcedure
    .input(ordnanceSweepMinesInput)
    .output(ordnanceSweepMinesOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const [catalog, turnCosts] = await Promise.all([
          getOrdnanceCatalog(ctx.db, player.galaxyId),
          getTurnCosts(ctx.db, player.galaxyId),
        ]);
        const result = await sweepMines(ctx.db, {
          playerId: player.id,
          catalog,
          quantity: input?.quantity,
          turnCost: turnCosts.costs.ordnanceSweep,
        });
        return {
          player: await playerStateFor(ctx.db, result.player),
          swept: result.swept,
          torpsSpent: result.torpsSpent,
          minesRemaining: result.minesRemaining,
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  list: playerProcedure.output(ordnanceListOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    // The catalog rides along so every row carries its decay rate and the
    // projection the daily job will actually produce (gap #40).
    const catalog = await getOrdnanceCatalog(ctx.db, player.galaxyId);
    const rows = await listOrdnance(ctx.db, player, catalog);
    return rows.map((r) => ({ ...r, expiresAt: r.expiresAt?.toISOString() ?? null }));
  }),
});
