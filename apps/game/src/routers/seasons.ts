/**
 * Season router — create/end (admin-gated via admin_users) + player leave.
 * The admin console (S1.8) grows richer surfaces on these same procedures.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router, authedProcedure } from "@bbs/contracts";
import { operatorProcedure } from "./admin.js";
import { playerProcedure } from "./player.js";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { players, seasonSummaries, seasons } from "@bbs/db";
import { seasonProgress } from "@bbs/domain";
import { getActiveEnrollment } from "../repos/players.js";
import { getMarketCatalog, ConfigError } from "../repos/config.js";
import { SeasonError, createSeason, endSeason, leaveSeason, previewSeasonRuleset } from "../repos/seasons.js";

const SEASON_ERROR_CODES: Record<SeasonError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_SUCH_SEASON: "NOT_FOUND",
  BAD_STATE: "PRECONDITION_FAILED",
  LEADER_MUST_TRANSFER: "PRECONDITION_FAILED",
  EXISTS: "CONFLICT",
};

function rethrow(err: unknown): never {
  if (err instanceof SeasonError) throw new TRPCError({ code: SEASON_ERROR_CODES[err.code], message: err.message });
  if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
  throw err;
}

/**
 * Live headcount for the season row being selected — RAW on purpose.
 *
 * Drizzle renders `${table.column}` UNQUALIFIED inside a select projection
 * (that is what makes `id` come back as `"id"` and not `"seasons"."id"`), so
 * the obvious templated correlated subquery compiled to
 * `where "galaxy_id" = "galaxy_id"` — always true. `season.list` shipped
 * that: every season in the browser advertised the total number of enrolled
 * players in the whole DATABASE as its own. Explicit aliases, no
 * interpolation, no parameters.
 */
const CURRENT_PLAYERS_SQL = sql<number>`(select count(*)::int from players sp where sp.galaxy_id = seasons.galaxy_id and sp.left_at is null)`;

export const seasonsRouter = router({
  /** Pre-join discovery: what's open to play (public to any authed account). */
  list: authedProcedure
    .output(
      z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          status: z.string(),
          currentPlayers: z.number(),
          maxPlayers: z.number(),
          sectorCount: z.number(),
          pvpEnabled: z.boolean(),
          /** Planned end (worker auto-ends past it) — null = open-ended. */
          endAt: z.string().nullable(),
        })
      )
    )
    .query(async ({ ctx }) => {
      const { eq } = await import("drizzle-orm");
      const { galaxies, seasons } = await import("@bbs/db");
      const rows = await ctx.db
        .select({
          id: seasons.id,
          name: seasons.name,
          status: seasons.status,
          maxPlayers: seasons.maxPlayers,
          sectorCount: galaxies.sectorCount,
          pvpEnabled: galaxies.pvpEnabled,
          endAt: seasons.endAt,
          currentPlayers: CURRENT_PLAYERS_SQL,
        })
        .from(seasons)
        .innerJoin(galaxies, eq(galaxies.id, seasons.galaxyId))
        .where(eq(seasons.status, "active"))
        // Deterministic discovery: newest season first (id tiebreak) — an
        // unordered LIMIT could silently drop a joinable season once the
        // active set grows past the cap.
        .orderBy(desc(seasons.createdAt), asc(seasons.id))
        .limit(50);
      return rows.map((r: (typeof rows)[number]) => ({ ...r, endAt: r.endAt?.toISOString() ?? null }));
    }),

  /**
   * The caller's OWN season, with the clock attached (gap #30).
   *
   * The leaderboard header has always had a season strip — it read a
   * `season` field the seam hardcoded to null, so it never rendered. The
   * pieces existed but nowhere together: `season.list` publishes only OPEN
   * seasons and carries no `startAt`, so it can answer neither "which
   * season am I in" (a full galaxy vanishes from the list) nor "day N of
   * M". This is the one keyed read that does, off the enrollment.
   */
  current: playerProcedure
    .output(
      z.object({
        seasonId: z.string(),
        galaxyId: z.string(),
        name: z.string(),
        status: z.string(),
        startAt: z.string().nullable(),
        endAt: z.string().nullable(),
        /** 1-based; 1 when the season has no recorded start. */
        dayNumber: z.number(),
        /** Planned length in days; null = open-ended (no endAt). */
        totalDays: z.number().nullable(),
        msRemaining: z.number().nullable(),
        currentPlayers: z.number(),
        maxPlayers: z.number(),
      })
      .nullable()
    )
    .query(async ({ ctx }) => {
      const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
      if (!enrollment) return null;
      const galaxyId = enrollment.player.galaxyId;
      const [row] = await ctx.db
        .select({
          seasonId: seasons.id,
          name: seasons.name,
          status: seasons.status,
          startAt: seasons.startAt,
          endAt: seasons.endAt,
          createdAt: seasons.createdAt,
          maxPlayers: seasons.maxPlayers,
          currentPlayers: CURRENT_PLAYERS_SQL,
        })
        .from(seasons)
        .where(eq(seasons.galaxyId, galaxyId))
        .limit(1);
      if (!row) return null;
      // `startAt` is stamped when the season opens; fall back to the row's
      // creation so a season created-then-opened still counts real days.
      const startAt = row.startAt ?? row.createdAt ?? null;
      const progress = seasonProgress({ startAt, endAt: row.endAt, now: new Date() });
      return {
        seasonId: row.seasonId,
        galaxyId,
        name: row.name,
        status: row.status,
        startAt: startAt?.toISOString() ?? null,
        endAt: row.endAt?.toISOString() ?? null,
        dayNumber: progress.dayNumber,
        totalDays: progress.totalDays,
        msRemaining: progress.msRemaining,
        currentPlayers: row.currentPlayers,
        maxPlayers: row.maxPlayers,
      };
    }),

  create: operatorProcedure
    .input(
      z.object({
        id: z.string().min(3).max(64).regex(/^[a-z0-9-]+$/),
        name: z.string().min(3).max(64),
        seed: z.string().min(1).max(128),
        sectorCount: z.number().int().min(20).max(65_536),
        maxPlayers: z.number().int().min(2).max(10_000),
        /** Planned length; the worker auto-ends past endAt. Omit = open-ended. */
        durationDays: z.number().int().min(1).max(365).optional(),
        /**
         * #388: operator override of the measured ladder divisor (the
         * console shows the computed one first). Omit = measured/fallback.
         * Still validated — the cap must be reachable inside the season.
         */
        ladderDivisor: z.number().positive().max(1_000_000).optional(),
        /**
         * The galaxy's PvP switch at birth. Omit = on (the column default).
         * Changeable later through admin.galaxies.setPvpEnabled.
         */
        pvpEnabled: z.boolean().optional(),
      })
    )
    .output(z.object({ seasonId: z.string(), deferred: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      try {
        const market = await getMarketCatalog(ctx.db, input.id); // global rows resolve for any galaxy id
        return await createSeason(ctx.db, { adminUserId: ctx.auth.uid, market, ...input });
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * W4 — what a season created NOW would pin (#384/#385/#387/#388): the
   * ladder solved from the previous season's measured XP/turn × turns/day
   * (divisor + the day the median captain reaches the cap), and the
   * next-season rules. Read-only; the console shows it before creating.
   */
  rulesetPreview: operatorProcedure
    .input(
      z.object({
        id: z.string().max(64).optional(),
        durationDays: z.number().int().min(1).max(365).optional(),
        ladderDivisor: z.number().positive().max(1_000_000).optional(),
      })
    )
    .query(async ({ ctx, input }) =>
      previewSeasonRuleset(ctx.db, {
        ...(input.id ? { seasonId: input.id } : {}),
        durationDays: input.durationDays ?? null,
        divisorOverride: input.ladderDivisor ?? null,
      })
    ),

  end: operatorProcedure
    .input(z.object({ seasonId: z.string().min(1).max(64) }))
    .output(
      z.object({
        standings: z.array(
          z.object({ playerId: z.string(), handle: z.string(), score: z.number(), xp: z.number(), credits: z.number() })
        ),
      })
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await endSeason(ctx.db, { adminUserId: ctx.auth.uid, seasonId: input.seasonId });
      } catch (err) {
        rethrow(err);
      }
    }),

  leave: playerProcedure.mutation(async ({ ctx }) => {
    const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
    if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Not in a season" });
    try {
      await leaveSeason(ctx.db, { playerId: enrollment.player.id });
      return { left: true };
    } catch (err) {
      rethrow(err);
    }
  }),

  /**
   * The ceremony record (meta-social spec §5) — the client's season recap.
   *
   * `acknowledged` is the caller's own per-season "already seen" bit
   * (players.recapAckedAt): the recap modal is a full-screen takeover, so
   * the client must be able to tell a fresh ceremony from one this account
   * already dismissed — on any device, after any reinstall.
   */
  summary: authedProcedure.input(z.object({ seasonId: z.string().min(1) })).query(async ({ ctx, input }) => {
    const [row] = await ctx.db.select().from(seasonSummaries).where(eq(seasonSummaries.seasonId, input.seasonId)).limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "No summary for that season" });
    const [enrollment] = await ctx.db
      .select({ recapAckedAt: players.recapAckedAt })
      .from(players)
      .where(and(eq(players.userId, ctx.auth.uid), eq(players.galaxyId, row.galaxyId)))
      .limit(1);
    return { ...row, endedAt: row.endedAt.toISOString(), acknowledged: !!enrollment?.recapAckedAt };
  }),

  /**
   * The season ceremony this account still owes itself, if any: the most
   * recently ENDED season it played and has not acknowledged. This is what
   * makes the persisted flag worth having — a player whose season ended
   * while they were away gets the recap on next launch (v1 parity) instead
   * of only when the ending happens to land mid-session.
   */
  pendingRecap: authedProcedure
    .output(z.object({ seasonId: z.string(), name: z.string() }).nullable())
    .query(async ({ ctx }) => {
      const [row] = await ctx.db
        .select({ seasonId: seasonSummaries.seasonId, name: seasonSummaries.name })
        .from(players)
        .innerJoin(seasonSummaries, eq(seasonSummaries.galaxyId, players.galaxyId))
        .where(and(eq(players.userId, ctx.auth.uid), isNull(players.recapAckedAt)))
        .orderBy(desc(seasonSummaries.endedAt))
        .limit(1);
      return row ?? null;
    }),

  /**
   * Dismiss THIS season's recap (v1 parity — #45 shipped as a literal
   * no-op). The flag lives on the season-scoped enrollment row, which
   * survives season end, so acknowledging one season never suppresses the
   * next one's ceremony. Idempotent: the first dismissal stamps the time.
   */
  acknowledgeRecap: authedProcedure
    .input(z.object({ seasonId: z.string().min(1).max(64) }))
    .output(z.object({ acknowledged: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const [season] = await ctx.db.select({ galaxyId: seasons.galaxyId }).from(seasons).where(eq(seasons.id, input.seasonId)).limit(1);
      // Season id and galaxy id are 1:1, but a season row may pre-date its
      // galaxy — fall back to the id so an early ack still lands.
      const galaxyId = season?.galaxyId ?? input.seasonId;
      const updated = await ctx.db
        .update(players)
        .set({ recapAckedAt: new Date() })
        .where(and(eq(players.userId, ctx.auth.uid), eq(players.galaxyId, galaxyId), isNull(players.recapAckedAt)))
        .returning({ id: players.id });
      if (updated.length > 0) return { acknowledged: true };
      // No row updated = either already acked, or this account never played
      // that season (nothing to remember, and nothing to fail over).
      const [existing] = await ctx.db
        .select({ recapAckedAt: players.recapAckedAt })
        .from(players)
        .where(and(eq(players.userId, ctx.auth.uid), eq(players.galaxyId, galaxyId)))
        .limit(1);
      return { acknowledged: !!existing?.recapAckedAt };
    }),

  /** Browsable Past Seasons (spec §5), newest first. */
  past: authedProcedure
    .input(z.object({ limit: z.number().int().positive().max(50).optional() }).optional())
    .query(async ({ ctx, input }) => {
      const { seasons: seasonsTable } = await import("@bbs/db");
      const { eq: eqOp } = await import("drizzle-orm");
      const rows = await ctx.db
        .select({
          seasonId: seasonSummaries.seasonId,
          name: seasonSummaries.name,
          headline: seasonSummaries.headline,
          playerCount: seasonSummaries.playerCount,
          endedAt: seasonSummaries.endedAt,
          categoryWinners: seasonSummaries.categoryWinners,
          topBoard: seasonSummaries.topBoard,
          war: seasonSummaries.war,
          startAt: seasonsTable.startAt,
        })
        .from(seasonSummaries)
        .leftJoin(seasonsTable, eqOp(seasonsTable.id, seasonSummaries.seasonId))
        .orderBy(desc(seasonSummaries.endedAt))
        .limit(input?.limit ?? 20);
      return rows.map((r: (typeof rows)[number]) => ({
        ...r,
        endedAt: r.endedAt.toISOString(),
        startAt: r.startAt?.toISOString() ?? null,
        durationDays: r.startAt ? Math.max(1, Math.round((r.endedAt.getTime() - r.startAt.getTime()) / 86_400_000)) : null,
      }));
    }),
});
