/**
 * Progression router (#345) — the read side of the level spine for players.
 *
 * `nextUnlocks` is the Captain's Log: the season's gate table against the
 * caller's XP, with a pace estimate off their own `xp_daily`. The gate levels
 * live ONLY in the galaxy's `progression` config — clients render this
 * payload and never hold a copy of the table.
 */
import { TRPCError } from "@trpc/server";
import { router, nextUnlocksOutput } from "@bbs/contracts";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment } from "../repos/players.js";
import { nextUnlocksFor } from "../repos/firstHour.js";

export const progressionRouter = router({
  nextUnlocks: playerProcedure.output(nextUnlocksOutput).query(async ({ ctx }) => {
    const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
    if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
    return nextUnlocksFor(ctx.db, enrollment.player);
  }),
});
