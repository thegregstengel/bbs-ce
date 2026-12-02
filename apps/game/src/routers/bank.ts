/**
 * Bank — S2 wallet↔vault transfers (v1 parity: safe storage, no fees, and
 * ONLY at a port that operates the `banking` service — v1 `depositV1`
 * "Banking services only available at ports or starports").
 *
 * The port gate is load-bearing, not flavor: PvP loot is capped at WALLET
 * credits while bank credits stay freely spendable on ships, planets and
 * corp dues. Without it a player zeroes their lootable wallet from deep
 * space with full spending power intact and credit robbery becomes
 * opt-out. Restored 2026-08-05 after the v1→v2 gap audit found it missing.
 *
 * Bonds (#382, bank spec §3): `bonds` / `bondQuote` read anywhere; `buyBond`
 * and `redeemBond` sit behind the same teller window as deposits. All four are
 * additive — a 2.6.0 client never calls them.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, eq, gte, sql } from "drizzle-orm";
import { players, type Db } from "@bbs/db";
import { router, playerState } from "@bbs/contracts";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getMarketCatalog, ConfigError } from "../repos/config.js";
import { getBankConfig } from "@bbs/jobs";
import { BondError, buyBond, listBonds, quoteBond, redeemBondEarly } from "../repos/bankBonds.js";
import { DockingError, assertDockedForMutation, assertDockedForQuery } from "../repos/docking.js";
import { PortServiceError, archetypesWithService, requireService } from "../repos/portServices.js";
import { dispatchEventAction } from "../repos/events.js";
import { breakCloak } from "../repos/items.js";

const amountInput = z.object({ amount: z.number().int().positive() });

const projection = z.object({ low: z.number(), high: z.number() });

const bondRow = z.object({
  id: z.string(),
  principal: z.number(),
  yieldCapBps: z.number(),
  status: z.string(),
  purchasedAt: z.string(),
  maturesAt: z.string(),
  settledAt: z.string().nullable(),
  yieldPaid: z.number(),
  principalReturned: z.number(),
  feePaid: z.number(),
  projected: projection.nullable(),
  earlyReturn: z.object({ fee: z.number(), returned: z.number() }).nullable(),
});

const bondsOutput = z.object({
  enabled: z.boolean(),
  termHours: z.number(),
  yieldCapBps: z.number(),
  minPrincipal: z.number(),
  maxPrincipalPerPlayer: z.number(),
  maxActivePerPlayer: z.number(),
  earlyRedemptionFeeBps: z.number(),
  pool: z.object({ balance: z.number(), outstandingPrincipal: z.number(), outstandingBonds: z.number() }),
  active: z.object({ count: z.number(), principal: z.number() }),
  bonds: z.array(bondRow),
});

const bondQuoteOutput = z.object({
  principal: z.number(),
  termHours: z.number(),
  yieldCapBps: z.number(),
  projected: projection,
  maturesAt: z.string(),
  block: z.string().nullable(),
  blockReason: z.string().nullable(),
});

function rethrowBond(err: unknown): never {
  if (err instanceof BondError) {
    throw new TRPCError({ code: err.code === "NO_SUCH_BOND" ? "NOT_FOUND" : "PRECONDITION_FAILED", message: err.message });
  }
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

const NO_BANK_HERE =
  "There's no bank here — banking requires a port with financial services in this sector. Until you reach one your credits ride in your wallet, where they can be looted.";

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

/**
 * The teller's window: the same two gates every other port service runs, in
 * the same order — capital docking/arrest (factions §4/§14) first, then the
 * catalog's `banking` service in this sector. Which archetypes bank is
 * catalog data, never a hardcoded key list.
 */
async function requireBankingPort(db: Db, player: PlayerRow, opts: { arrestable?: boolean; surrender?: boolean } = {}): Promise<void> {
  try {
    // WITHDRAW is exempt from the arrest half, and that is not a loophole.
    //
    // The §14 seizure is WALLET-ONLY by design — the bank is deliberately
    // untouchable. But `bank.withdraw` was itself a docking mutation, so a
    // wanted captain whose wallet could not cover the warrant could not reach
    // their own money to settle it: docking refused, withdrawal refused,
    // payoff unaffordable. Every death respawns you at Sector 0 with 0 turns,
    // so dying with a Federation warrant larger than your wallet was a hard
    // freeze until the next turn reset — with no way out even then except
    // flying away on a starter hull.
    //
    // Letting a withdrawal through moves credits INTO the only pot the arrest
    // can take, which serves the mechanic rather than dodging it: the next
    // dock attempt arrests and seizes as normal.
    //
    // `surrender` (#581, withdraw only): a captain the capital refuses on
    // alignment may still reach the teller there while it holds a live
    // warrant on them — the wallet is the only pot the payoff draws from, so
    // without this a refused captain short on cash could never settle.
    if (opts.arrestable === false) await assertDockedForQuery(db, player, undefined, { allowSurrender: opts.surrender === true });
    else await assertDockedForMutation(db, { playerId: player.id });
    const market = await getMarketCatalog(db, player.galaxyId);
    await requireService(db, player, archetypesWithService(market, "banking"), "banking", NO_BANK_HERE);
  } catch (err) {
    if (err instanceof DockingError) throw new TRPCError({ code: "FORBIDDEN", message: err.message, cause: err });
    if (err instanceof PortServiceError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
    if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
    throw err;
  }
}

export const bankRouter = router({
  deposit: playerProcedure.input(amountInput).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    await requireBankingPort(ctx.db, player);
    // Guarded transfer: the WHERE carries the balance check, so concurrent
    // deposits can't drive credits negative. The tx exists to keep the
    // goals/events dispatch atomic with the transfer ("Made of Money").
    const updated = await ctx.db.transaction(async (tx: Parameters<Parameters<typeof ctx.db.transaction>[0]>[0]) => {
      // Banking is an action — it drops the cloak (v1 #815). Runs first so
      // the returned row reflects it; a refused transfer rolls it back.
      await breakCloak(tx as never, player.id);
      // ledger-exempt: wallet -> bank (transfer; the bank never mints).
      const [row] = await tx
        .update(players)
        .set({
          credits: sql`${players.credits} - ${input.amount}`,
          bankCredits: sql`${players.bankCredits} + ${input.amount}`,
        })
        .where(and(eq(players.id, player.id), gte(players.credits, input.amount)))
        .returning();
      if (!row) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `You only have ${player.credits} credits on hand` });
      }
      await dispatchEventAction(tx, player, "bank_deposit", { amount: input.amount });
      return row;
    });
    return { player: await playerStateFor(ctx.db, updated), bankBalance: updated.bankCredits };
  }),

  withdraw: playerProcedure.input(amountInput).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    await requireBankingPort(ctx.db, player, { arrestable: false, surrender: true });
    const updated = await ctx.db.transaction(async (tx: Parameters<Parameters<typeof ctx.db.transaction>[0]>[0]) => {
      // Banking is an action — it drops the cloak (v1 #815). Runs first so
      // the returned row reflects it; a refused transfer rolls it back.
      await breakCloak(tx as never, player.id);
      // ledger-exempt: bank -> wallet (transfer; the bank never mints).
      const [row] = await tx
        .update(players)
        .set({
          credits: sql`${players.credits} + ${input.amount}`,
          bankCredits: sql`${players.bankCredits} - ${input.amount}`,
        })
        .where(and(eq(players.id, player.id), gte(players.bankCredits, input.amount)))
        .returning();
      if (!row) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `You only have ${player.bankCredits} credits in the bank` });
      }
      await dispatchEventAction(tx, player, "bank_withdraw", { amount: input.amount });
      return row;
    });
    return { player: await playerStateFor(ctx.db, updated), bankBalance: updated.bankCredits };
  }),

  /** #382: the Bonds card — terms, the galaxy's pool, my bonds with projected yield ranges. */
  bonds: playerProcedure.output(bondsOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return await listBonds(ctx.db, { player, config: await getBankConfig(ctx.db, player.galaxyId) });
    } catch (err) {
      rethrowBond(err);
    }
  }),

  /** #382: projected yield range for a bond of `amount` credits, and why it can't be bought (if so). */
  bondQuote: playerProcedure
    .input(amountInput)
    .output(bondQuoteOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        return await quoteBond(ctx.db, { player, config: await getBankConfig(ctx.db, player.galaxyId), principal: input.amount });
      } catch (err) {
        rethrowBond(err);
      }
    }),

  /** #382: lock bank credits in a bond (at a banking port, like a deposit). */
  buyBond: playerProcedure
    .input(amountInput)
    .output(z.object({ player: playerState, bankBalance: z.number(), bondId: z.string(), maturesAt: z.string(), projected: projection }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      await requireBankingPort(ctx.db, player);
      try {
        const config = await getBankConfig(ctx.db, player.galaxyId);
        const result = await buyBond(ctx.db, { player, config, principal: input.amount });
        return {
          player: await playerStateFor(ctx.db, result.player),
          bankBalance: result.player.bankCredits,
          bondId: result.bondId,
          maturesAt: result.maturesAt,
          projected: result.projected,
        };
      } catch (err) {
        rethrowBond(err);
      }
    }),

  /** #382: cash a bond early — principal less the fee back to the bank, yield forfeited. */
  redeemBond: playerProcedure
    .input(z.object({ bondId: z.string().uuid() }))
    .output(z.object({ player: playerState, bankBalance: z.number(), returned: z.number(), fee: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      // Same exemption as withdraw: this moves credits toward the captain, never away from an arrest.
      await requireBankingPort(ctx.db, player, { arrestable: false });
      try {
        const config = await getBankConfig(ctx.db, player.galaxyId);
        const result = await redeemBondEarly(ctx.db, { player, config, bondId: input.bondId });
        return {
          player: await playerStateFor(ctx.db, result.player),
          bankBalance: result.player.bankCredits,
          returned: result.returned,
          fee: result.fee,
        };
      } catch (err) {
        rethrowBond(err);
      }
    }),
});
