/**
 * Public game-metrics snapshot — THE wire shape bigbangsmugglers.com reads.
 *
 * Two documents, both written by the worker into the per-env public bucket
 * (`PUBLIC_STATS` in @bbs/shared) and fetched client-side by the static site:
 *
 *  - `season.json`  the HUD contract the site partial already consumes
 *                   (`data/site.yaml` in the site repo documents it): one
 *                   featured season, snake_case keys, `null` = "hide".
 *  - `stats.json`   the full document — every joinable season with its top
 *                   board, plus the most recent past-season ceremonies.
 *
 * Every object is `.strict()` and the publisher PARSES before it writes, so a
 * careless spread of a players row (playerId, userId, sectorNumber, exact
 * credits — the v2.0.8 leaderboard lesson) throws instead of leaking onto the
 * open web. Handles are the only player identity that crosses; credits are
 * bucketed via domain `bucketedCredits`.
 */
import { z } from "zod";

/** The site's status vocabulary (data/site.yaml `season.status`). */
export const PUBLIC_SEASON_STATUS = ["Active", "Ending soon", "Between seasons"] as const;
export type PublicSeasonStatus = (typeof PUBLIC_SEASON_STATUS)[number];

/** A planned end this close flips the readout to "Ending soon" (matches the 7d in-game countdown). */
export const PUBLIC_STATS_ENDING_SOON_DAYS = 7;
/** Top-N per season board. Ten: a marketing readout, not the in-game leaderboard. */
export const PUBLIC_STATS_LEADER_LIMIT = 10;
/** How many past-season ceremonies the full document carries. */
export const PUBLIC_STATS_PAST_LIMIT = 5;

export const publicLeaderRow = z
  .object({
    rank: z.number().int().min(1),
    handle: z.string().min(1),
    /** Null on past-season boards (the ceremony record does not keep it). */
    level: z.number().int().nullable(),
    xp: z.number().int().min(0),
    /** Bucketed to two significant figures — never the exact figure. */
    credits: z.number().int().min(0),
  })
  .strict();
export type PublicLeaderRow = z.infer<typeof publicLeaderRow>;

/** season.json — the site HUD contract. snake_case is the site's choice, kept verbatim. */
export const publicSeasonDoc = z
  .object({
    generatedAt: z.string().datetime(),
    status: z.enum(PUBLIC_SEASON_STATUS),
    name: z.string().nullable(),
    /** ISO instant of the planned end; null = open-ended or between seasons. */
    ends: z.string().datetime().nullable(),
    players: z.number().int().min(0).nullable(),
    player_cap: z.number().int().min(0).nullable(),
    sectors: z.number().int().min(0).nullable(),
  })
  .strict();
export type PublicSeasonDoc = z.infer<typeof publicSeasonDoc>;

export const publicSeasonEntry = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["Active", "Ending soon"]),
    startAt: z.string().datetime().nullable(),
    endAt: z.string().datetime().nullable(),
    /** Whole days until `endAt` (0 when overdue); null when open-ended. */
    daysLeft: z.number().int().min(0).nullable(),
    players: z.number().int().min(0),
    playerCap: z.number().int().min(0),
    sectors: z.number().int().min(0),
    pvpEnabled: z.boolean(),
    leaders: z.array(publicLeaderRow).max(PUBLIC_STATS_LEADER_LIMIT),
  })
  .strict();
export type PublicSeasonEntry = z.infer<typeof publicSeasonEntry>;

export const publicPastSeason = z
  .object({
    id: z.string(),
    name: z.string(),
    headline: z.string(),
    endedAt: z.string().datetime(),
    players: z.number().int().min(0),
    champion: publicLeaderRow.nullable(),
    topBoard: z.array(publicLeaderRow).max(PUBLIC_STATS_LEADER_LIMIT),
  })
  .strict();
export type PublicPastSeason = z.infer<typeof publicPastSeason>;

/** stats.json — everything the site may ever show. */
export const publicStatsDoc = z
  .object({
    generatedAt: z.string().datetime(),
    seasons: z.array(publicSeasonEntry),
    past: z.array(publicPastSeason).max(PUBLIC_STATS_PAST_LIMIT),
  })
  .strict();
export type PublicStatsDoc = z.infer<typeof publicStatsDoc>;
