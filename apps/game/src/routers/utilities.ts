/**
 * Player utilities — the client's odds-and-ends drawer: push tokens,
 * notification prefs, search, public profiles, and the away summary.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, desc, eq, gt, ilike, inArray, isNull, lt, ne } from "drizzle-orm";
import { corps, events, outboxEvents, planets, playerEventProgress, players, sectors, streaks, users } from "@bbs/db";
import { planetProductionInfo } from "../repos/planets.js";
import {
  router,
  authedProcedure,
  NOTIFICATION_PREF_CATEGORIES,
  setNotificationPrefsInput,
  registerPushInput,
  unregisterPushInput,
  pushSettingsOutput,
  setPushSettingsInput,
} from "@bbs/contracts";
import {
  DEFAULT_CYCLE_INTERVAL_HOURS,
  RECAP_EVENT_TYPES,
  ROLE_BRANCHES,
  alignmentTier,
  bucketedCredits,
  derivePrestige,
  deriveRoles,
  factionSideOf,
  isPermanentInsignia,
  refillsBetween,
  turnStateUnder,
} from "@bbs/domain";
import { ROLLUP_KEYS, listInsignia } from "@bbs/jobs";
import { playerProcedure } from "./player.js";
import { getIdentityConfig, toIdentityWire } from "../repos/captainIdentity.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getPlanetConfig, getRolesConfig, getTurnCosts } from "../repos/config.js";
import { getPushSettings, registerPushToken, setPushSettings, unregisterPushToken } from "../repos/push.js";
import { buildAwayLines, loadAwayReceipts } from "../repos/awaySummary.js";

/** v1's away-summary horizon for "expiring soon" (gap #36). */
const EXPIRING_SOON_MS = 24 * 3_600_000;

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

/**
 * Archived lifetime totals + the season still being played. Pure and
 * read-only — see the call site for why this is a projection rather than a
 * write. Non-numeric keys (e.g. `awards`) pass through untouched.
 */
function lifetimeWithSeasonInFlight(
  archived: Record<string, unknown>,
  seasonStats: Record<string, number>,
  liquidCredits: number
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...archived };
  for (const key of ROLLUP_KEYS) {
    merged[key] = ((archived[key] as number) ?? 0) + (seasonStats[key] ?? 0);
  }
  merged.creditsEarned = ((archived.creditsEarned as number) ?? 0) + liquidCredits;
  // seasonsPlayed counts the one in progress, so a first-season captain is
  // not reported as having played none.
  merged.seasonsPlayed = ((archived.seasonsPlayed as number) ?? 0) + 1;
  return merged;
}

export const utilitiesRouter = router({
  /**
   * Register an FCM token (gap #42/#43). One row per device in `push_tokens`,
   * capped, deduped, and carrying the platform tag the sender needs to build
   * the right FCM message shape.
   *
   * ── NO CLIENT CALLS THIS. DELIBERATE, 2026-08-15. ──────────────────────────
   *
   * The Expo client's registration half (`apps/mobile/src/utils/
   * pushNotifications.ts` + its `.web.ts` stub, hooked from `App.tsx` on
   * sign-in) was DELETED to keep half-built scaffolding out of the beta exit.
   * Everything below the seam was kept and is inert without a caller:
   * these two procedures, `apps/game/src/repos/push.ts`, the pure decision
   * layer `packages/domain/src/push.ts`, the sender `packages/jobs/src/push.ts`
   * (wired as an outbox sink in `apps/worker/src/index.ts`), the `push_tokens`
   * / `push_sends` tables, the deprecated `users.fcm_tokens` column, and the
   * `worker-fcm-sender` IAM binding. `push_tokens` simply stays empty, so
   * `decidePush` has nobody to send to and the sink no-ops.
   *
   * TO RE-WIRE (future release), in this order:
   *   1. Restore the two client files + the `App.tsx` effect from git history
   *      (`git log --diff-filter=D -- apps/mobile/src/utils/pushNotifications.ts`).
   *   2. Restore the `@react-native-firebase/messaging` dependency in
   *      `apps/mobile/package.json` AND its entry in the `plugins` array of
   *      `apps/mobile/app.config.ts` — the plugin is what injects the FCM
   *      services and the Android POST_NOTIFICATIONS permission at prebuild.
   *      This changes the built manifest, so it needs a real store release.
   *   3. Ship that build, THEN arm the sender with a `push` config write
   *      (`DEFAULT_PUSH_CONFIG.enabled` is false). Order matters: the client
   *      is server-gated on `player.me`'s `platform.pushEnabled`, so arming
   *      first prompts nobody and shipping first prompts nobody either — the
   *      token base fills in as players open the app.
   *   4. Full procedure and go/no-go: `docs/runbooks/push-notifications-2026-08-05.md`.
   *
   * The Settings quiet-hours / notification-category UI was intentionally left
   * in place: it edits server-side preferences (including the `pushEnabled`
   * master switch `decidePush` reads), not registration.
   */
  registerPush: authedProcedure.input(registerPushInput).mutation(async ({ ctx, input }) => {
    const [user] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, ctx.auth.uid)).limit(1);
    if (!user) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Bootstrap first" });
    const { count } = await registerPushToken(ctx.db, {
      userId: ctx.auth.uid,
      token: input.token,
      platform: input.platform,
      appVersion: input.appVersion,
    });
    return { registered: true, count };
  }),

  unregisterPush: authedProcedure.input(unregisterPushInput).mutation(async ({ ctx, input }) => {
    await unregisterPushToken(ctx.db, { userId: ctx.auth.uid, token: input.token });
    return { removed: true };
  }),

  /**
   * Quiet hours — the non-boolean half of the push preferences. Separate
   * from `notificationPrefs` because that surface is a flat boolean record
   * on the wire and stays that way.
   */
  pushSettings: authedProcedure.output(pushSettingsOutput).query(async ({ ctx }) => {
    return getPushSettings(ctx.db, ctx.auth.uid);
  }),

  setPushSettings: authedProcedure.input(setPushSettingsInput).output(pushSettingsOutput).mutation(async ({ ctx, input }) => {
    const [user] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, ctx.auth.uid)).limit(1);
    if (!user) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Bootstrap first" });
    return setPushSettings(ctx.db, ctx.auth.uid, input);
  }),

  notificationPrefs: authedProcedure.query(async ({ ctx }) => {
    const [user] = await ctx.db.select().from(users).where(eq(users.id, ctx.auth.uid)).limit(1);
    const stored = (user?.notificationPrefs ?? {}) as Record<string, boolean>;
    return Object.fromEntries(NOTIFICATION_PREF_CATEGORIES.map((c) => [c, stored[c] ?? true]));
  }),

  setNotificationPrefs: authedProcedure
    .input(setNotificationPrefsInput)
    .mutation(async ({ ctx, input }) => {
      const [user] = await ctx.db.select().from(users).where(eq(users.id, ctx.auth.uid)).limit(1);
      if (!user) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Bootstrap first" });
      const prefs = { ...((user.notificationPrefs ?? {}) as Record<string, boolean>), ...input };
      await ctx.db.update(users).set({ notificationPrefs: prefs }).where(eq(users.id, ctx.auth.uid));
      return Object.fromEntries(NOTIFICATION_PREF_CATEGORIES.map((c) => [c, prefs[c] ?? true]));
    }),

  /**
   * DEPRECATED alias of `player.search` (gap #33). It kept its own hand-rolled
   * prefix `ilike` that disagreed with `player.search` on min length, self
   * exclusion, ordering and limit — two "divergent search procedures" for one
   * question. It now delegates to the ONE repo call and only keeps its
   * historic `{ players }` envelope, so nothing on the wire moves. It has no
   * client caller in either app; prefer `player.search`.
   */
  search: playerProcedure
    .input(z.object({ query: z.string().min(2).max(32) }))
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const { searchPlayerHandles } = await import("../repos/players.js");
      const rows = await searchPlayerHandles(ctx.db, {
        query: input.query,
        limit: 20,
        galaxyId: player.galaxyId,
        excludePlayerId: player.id,
      });
      return { players: rows };
    }),

  /** Public profile — display-only, prestige-decorated (the doctrine holds). */
  publicProfile: playerProcedure
    .input(z.object({ playerId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const viewer = await requirePlayer(ctx.db, ctx.auth.uid);
      const [target] = await ctx.db
        .select()
        .from(players)
        .where(and(eq(players.id, input.playerId), eq(players.galaxyId, viewer.galaxyId), isNull(players.leftAt)));
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "No such captain" });
      const [account] = await ctx.db.select().from(users).where(eq(users.id, target.userId)).limit(1);
      // Lifetime = ARCHIVED totals PLUS the season currently in flight.
      //
      // `users.lifetime_stats` is only written by rollupAndLeave at SEASON
      // END, so on a fresh-start production running its first season the
      // career block was twelve zeros for every captain — and
      // `derivePrestige` therefore returned "Drifter" for everyone,
      // including level 50s. The flagship profile block read as broken to
      // 100% of players.
      //
      // This is a read-time PROJECTION, not a write: nothing is persisted
      // here, so the season-end rollup still adds each season exactly once
      // and cannot double-count. Same ROLLUP_KEYS list drives both, so the
      // two can't drift.
      const lifetime = lifetimeWithSeasonInFlight(
        (account?.lifetimeStats ?? {}) as Record<string, unknown>,
        target.stats as Record<string, number>,
        target.credits + target.bankCredits
      );
      const awards = Array.isArray(lifetime.awards) ? (lifetime.awards as unknown[]) : [];
      // W1b identity: rank title on the alignment track + badges + Legend.
      const identity = toIdentityWire(target, await getIdentityConfig(ctx.db, target.galaxyId));
      const prestige = derivePrestige(lifetime as Record<string, number>, awards.length, target.level, identity.rankTrack);
      const [corp] = target.corpId
        ? await ctx.db.select({ name: corps.name }).from(corps).where(eq(corps.id, target.corpId)).limit(1)
        : [null];
      const stats = target.stats as Record<string, number>;
      // Derived roles (meta-social spec §6): SEASON-scoped, display-only here
      // — the perks apply at their own consumption sites, never via profile.
      const roleTiers = deriveRoles(stats, await getRolesConfig(ctx.db, target.galaxyId));
      // Season insignia (earn-only flex): THIS season's earnings — they burn
      // with the galaxy, unlike the cross-season prestige titles above.
      const insigniaRows = await listInsignia(ctx.db, target.id);
      // Streaks are ACCOUNT-level (they survive the season), so the record
      // hangs off the target's user row, not the enrollment.
      const [streakRow] = await ctx.db
        .select({ longest: streaks.longest })
        .from(streaks)
        .where(eq(streaks.userId, target.userId))
        .limit(1);
      return {
        handle: target.handle,
        level: target.level,
        // Same meaning as ever — the captain's level rank name — now read
        // off the one L1–100 ladder on their alignment track (#346).
        levelRank: prestige.levelRank,
        // Additive (W1b): the full identity — rankTitle === levelRank.
        rankTitle: identity.rankTitle,
        rankTrack: identity.rankTrack,
        paragon: identity.paragon.rank,
        milestoneBadges: identity.badges,
        side: factionSideOf(target.alignment),
        alignmentTier: alignmentTier(target.alignment),
        corpName: corp?.name ?? null,
        prestigeTier: { name: prestige.tier.name, icon: prestige.tier.icon },
        titles: prestige.titles.map((t) => t.name),
        roles: ROLE_BRANCHES.map((branch) => ({ branch, tier: roleTiers[branch] })).filter((r) => r.tier > 0),
        insignia: insigniaRows.map((row: (typeof insigniaRows)[number]) => ({
          key: row.insigniaKey,
          slot: row.slot,
          label: row.label,
          grantedAt: row.grantedAt.toISOString(),
          /** Founder tier — carried across seasons; clients gild it. */
          permanent: isPermanentInsignia(row.insigniaKey),
        })),
        kills: stats.kills ?? 0,
        deaths: stats.deaths ?? 0,
        // #582 (additive): this season's win record by opponent — `kills`
        // alone never said whether a captain's fights were PvP or PvE.
        pvpWins: stats.pvpWins ?? 0,
        npcWins: stats.npcWins ?? 0,
        seasonsPlayed: Number(lifetime.seasonsPlayed ?? 0),
        // Engagement (gap #39): the profile card has always drawn a
        // Missions / Goals / Best Streak row and this procedure never sent
        // the three numbers, so every captain in the galaxy read 0 · 0 · 0.
        missionsCompleted: stats.missionsCompleted ?? 0,
        goalsCompleted: stats.goalsCompleted ?? 0,
        bestStreak: streakRow?.longest ?? 0,
        /**
         * v1's twelve-field career block (gap #39) — the cross-season totals
         * users.lifetimeStats has been accumulating all along with no reader.
         * Aggregate and non-economic-per-season, which is what made it safe
         * for a public profile in v1 and keeps it safe here.
         */
        lifetimeStats: {
          kills: Number(lifetime.kills ?? 0),
          deaths: Number(lifetime.deaths ?? 0),
          // #494: creditsEarned folds in LIVE liquid wealth (credits + bank),
          // a pollable targeting signal — the same leak v2.0.8 closed on the
          // boards. Your own profile keeps the exact figure; anyone else's is
          // bucketed through the ONE board helper (two significant figures,
          // floored — a 2-sig-fig prestige threshold still reads the same).
          creditsEarned:
            viewer.id === target.id
              ? Number(lifetime.creditsEarned ?? 0)
              : bucketedCredits(Number(lifetime.creditsEarned ?? 0)),
          missionsCompleted: Number(lifetime.missionsCompleted ?? 0),
          goalsCompleted: Number(lifetime.goalsCompleted ?? 0),
          bountiesCollected: Number(lifetime.bountiesCollected ?? 0),
          pvpWins: Number(lifetime.pvpWins ?? 0),
          pvpLosses: Number(lifetime.pvpLosses ?? 0),
          npcWins: Number(lifetime.npcWins ?? 0), // #582 (additive)
          federationKills: Number(lifetime.federationKills ?? 0),
          pirateKills: Number(lifetime.pirateKills ?? 0),
          tradesCompleted: Number(lifetime.tradesCompleted ?? 0),
          sectorsExplored: Number(lifetime.sectorsExplored ?? 0),
        },
      };
    }),

  /** What happened while you were away: your private channel + your empire's state. */
  awaySummary: playerProcedure
    .input(z.object({ since: z.string().datetime() }))
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const since = new Date(input.since);
      const eventRows = await ctx.db
        .select()
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.galaxyId, player.galaxyId),
            eq(outboxEvents.playerId, player.id),
            gt(outboxEvents.createdAt, since),
            // The outbox is the ENGINE bus — the recap tells the story types
            // only (feed set + private away-relevant events), never raw
            // TradeExecuted/PlayerMoved noise.
            inArray(outboxEvents.eventType, [...RECAP_EVENT_TYPES])
          )
        )
        .orderBy(desc(outboxEvents.id))
        .limit(100);
      const now = new Date();
      const soonest = new Date(now.getTime() + EXPIRING_SOON_MS);
      const [owned, expiring, turnCosts, planetConfig, away] = await Promise.all([
        // Auto-collect (ruling 2026-09-22): nothing is ever "ready to
        // collect" — the actionable signal is a planet whose storage is full,
        // so each cycle's output is being lost until the owner hauls it out.
        ctx.db
          .select({
            id: planets.id,
            name: planets.name,
            structures: planets.structures,
            population: planets.population,
            populationCap: planets.populationCap,
            storage: planets.storage,
            storageCap: planets.storageCap,
            region: sectors.region,
          })
          .from(planets)
          .leftJoin(sectors, and(eq(sectors.galaxyId, planets.galaxyId), eq(sectors.number, planets.sectorNumber)))
          .where(and(eq(planets.galaxyId, player.galaxyId), eq(planets.ownerPlayerId, player.id))),
        // Expiring-mission warnings (gap #36): v1's away summary led with
        // "these lapse in N hours" and v2 shipped `expiringMissions: {total:
        // 0, items: []}` behind a comment claiming pg events don't expire
        // per-player. They do — `events.endAt` is the deadline, and an
        // enrolled row that is `completed` but unclaimed is the expensive
        // one: the work is done and the reward evaporates with the event.
        ctx.db
          .select({
            id: events.id,
            title: events.title,
            cadence: events.cadence,
            endAt: events.endAt,
            status: playerEventProgress.status,
          })
          .from(playerEventProgress)
          .innerJoin(events, eq(events.id, playerEventProgress.eventId))
          .where(
            and(
              eq(playerEventProgress.playerId, player.id),
              inArray(playerEventProgress.status, ["active", "completed"]),
              eq(events.galaxyId, player.galaxyId),
              eq(events.status, "active"),
              gt(events.endAt, now),
              lt(events.endAt, soonest)
            )
          )
          .orderBy(events.endAt)
          .limit(20),
        getTurnCosts(ctx.db, player.galaxyId).catch(() => null),
        getPlanetConfig(ctx.db, player.galaxyId),
        // #368: the private receipts the ticks/regen wrote (one grouped read).
        loadAwayReceipts(ctx.db, player, since),
      ]);
      type OwnedPlanet = Parameters<typeof planetProductionInfo>[1] & { id: string; name: string; region: string | null };
      const storageFull = (owned as OwnedPlanet[])
        .filter((p) => planetProductionInfo(planetConfig, p, p.region ?? "middle").overflowPerCycle > 0)
        .map((p) => ({ id: p.id, name: p.name }));
      const expiringWire = expiring.map((e: (typeof expiring)[number]) => ({
        id: e.id,
        title: e.title,
        type: e.cadence,
        /** Already earned, not yet claimed — the reward dies with the event. */
        unclaimedReward: e.status === "completed",
        expiresAt: e.endAt!.toISOString(),
        hoursUntilExpiry: Math.max(0, Math.round((e.endAt!.getTime() - now.getTime()) / 3_600_000)),
      }));
      // #368: what the passive systems did while you were gone — every line
      // is a receipt the game wrote, worded server-side so a new source needs
      // no app release (repos/awaySummary.ts is the extension point).
      const lines = await buildAwayLines({
        db: ctx.db,
        player,
        since,
        now,
        receipts: away.receipts,
        intelCounts: away.intelCounts,
        turnCosts,
        storageFull,
        expiring: expiringWire,
      });
      const counts: Record<string, number> = {};
      for (const e of eventRows as Array<{ eventType: string }>) counts[e.eventType] = (counts[e.eventType] ?? 0) + 1;
      return {
        since: input.since,
        eventCounts: counts,
        events: eventRows.slice(0, 25).map((e: (typeof eventRows)[number]) => ({ eventType: e.eventType, payload: e.payload, at: e.createdAt.toISOString() })),
        // Kept for app builds before 2026-09-22 — always empty under auto-collect.
        planetsReadyToCollect: [] as Array<{ id: string; name: string }>,
        planetsStorageFull: storageFull,
        // The tank AS OWED (#337: under banked turns a returning captain's
        // row still holds the pre-absence count until their next write).
        turns: turnCosts ? turnStateUnder(turnCosts, player, now).remaining : player.turns,
        // The turn-refill tally (gap #36) belongs server-side: the client was
        // dividing the away window by a hard-coded 4h and pairing it with a
        // hard-coded max of 250, both of which are `turn_costs` config. It
        // counts CYCLE BOUNDARIES, so leaving at 03:59 and returning at 04:01
        // is the one refill it actually was.
        maxTurns: player.maxTurns,
        refillsWhileAway: refillsBetween(since, now, turnCosts?.cycleLengthHours ?? DEFAULT_CYCLE_INTERVAL_HOURS),
        expiringMissions: expiringWire,
        /** #368 — turns credited while away (receipts + still owed). */
        turnsBanked: lines.find((l) => l.key === "turns_banked")?.amount ?? 0,
        /** #368 — ready-to-render passive lines, in display order. */
        lines,
      };
    }),
});
