/**
 * Player router — the auth-bootstrap module (S1.3 leg 1).
 * v1 `authBootstrap` + `seasonJoin` collapsed onto the users/players split:
 *  - bootstrap: idempotent account-profile creation (email-verify gate for
 *    password accounts, name rules from @bbs/domain).
 *  - me: account + live enrollment with lazy turn regeneration.
 *  - joinSeason: transactional enrollment seeding (starter ship, sector 0).
 * Disposable-email screening lives HERE (v1 ran it in a `beforeUserCreated`
 * blocking trigger; that project was deleted 2026-08-02 and prod Auth now
 * reports `blockingFunctions: {}`, so bootstrap is the one gate).
 * Known v1 deviations (deliberate): the per-uid bootstrap rate limiter waits
 * on a shared limiter primitive.
 */
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, sql as dsql } from "drizzle-orm";
import { gameLog, players, seasons, streaks, users, type Db } from "@bbs/db";
import { CLIENT_LABEL_MAX_CHARS, STREAK_ACTION_PATHS, advanceStreak, factionSideOf, isDisposableEmail, utcDay } from "@bbs/domain";
import {
  router,
  authedProcedure,
  bootstrapInput,
  bootstrapOutput,
  dismissBroadcastInput,
  dismissBroadcastOutput,
  playerBroadcastsOutput,
  joinSeasonInput,
  joinSeasonOutput,
  meOutput,
  normalizeUiLayout,
  playerSearchInput,
  playerSearchOutput,
  uiLayoutSchema,
  updateProfileInput,
  updateProfileOutput,
  type PlatformStatus,
  type PlayerState,
  type ShipState,
  type UserProfile,
} from "@bbs/contracts";
import {
  validateName,
  turnGrantPerCycle,
  type TurnCostsConfig,
  type TurnState,
  handleRenameConfig,
  renameAvailableAt,
  DEFAULT_HANDLE_RENAME_CONFIG,
  type HandleRenameConfig,
  type ShipCatalog,
} from "@bbs/domain";
import { getMetaSocialConfig } from "@bbs/jobs";
import { getUser, upsertUser, findActiveAccountBan, renameCaptain, RenameError, type UserRow } from "../repos/identity.js";
import { BroadcastError, dismissBroadcast, listActiveBroadcasts } from "../repos/broadcasts.js";
import { toShipDetail } from "../repos/ship.js";
import { getFactionConfig, getPlatformConfig, getPushConfig, getShipCatalog, getSignupConfig, getStreaksConfig } from "../repos/config.js";
import { turnStateFor } from "../repos/turns.js";
import { getIdentityConfig, toIdentityWire } from "../repos/captainIdentity.js";
import { assertServiceAvailable, maintenanceBlockFor } from "../repos/platform.js";
import { ascendEpicsForUser } from "../repos/epics.js";
import {
  getActiveEnrollment,
  joinSeason,
  resetTurnsIfDue,
  searchPlayerHandles,
  JoinError,
  type PlayerRow,
  type ShipRow,
} from "../repos/players.js";

/** Input keys → the game-log target they name (first match wins). */
const TARGET_KEYS: Array<[key: string, kind: string]> = [
  ["portId", "port"],
  ["planetId", "planet"],
  ["npcId", "npc"],
  ["corpId", "corp"],
  ["shipId", "ship"],
  ["targetPlayerId", "player"],
  ["messageId", "corp-message"],
  ["wormholeId", "wormhole"],
  ["seasonId", "season"],
  ["toSector", "sector"],
];

const LOG_DETAILS_MAX_CHARS = 2000;

/**
 * game_log stores WHAT happened, never what was SAID (2026-08-16 compliance
 * audit). The log exists for game-integrity forensics — actor, action,
 * target ids, amounts — and its rows deliberately survive account deletion
 * (see routers/account.ts), so user-authored message BODIES must never land
 * in `details`: chat, feedback, beacon text, MOTDs, sector notes, report
 * reasons, announcements.
 *
 * Denylist, not per-action allowlist: dozens of procedure input shapes
 * exist and every new module adds more — an allowlist would be a second
 * copy of every contract (one-copy doctrine says no). Free text instead
 * lives under a handful of conventional field names; any key on this list
 * is redacted wherever it appears, at any depth. Extend the list when a
 * new free-text input field name lands (the gamelog test pins the known
 * carriers).
 *
 * Deliberately NOT on the list: `name`/`displayName`/handles — identifiers
 * shown publicly on the object itself (ship/sector/corp names, captain
 * handles), which the forensics layer needs to follow renames.
 */
const CONTENT_FIELD_KEYS = new Set([
  "body", // feedback.submit, feed.postAnnouncement
  "message", // corps.postMessage, navExtras.deployBeacon
  "notice", // corps.setNotice (MOTD)
  "note", // navExtras.setNote (private sector notes)
  "tag", // navExtras.setNote (private favorite-sector tag, #416)
  "reason", // corps.report / feed.report — player-typed report text
  "text",
  "memo",
  "comment",
  "subject",
]);

/**
 * Replace user-authored content fields with `[redacted len=N]`; pass
 * structural fields (ids, amounts, keys, flags) through untouched. Null
 * stays null — "note: null" (clear the note) is structure, not content.
 * Exported for the gamelog test.
 */
export function sanitizeGameLogDetails(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeGameLogDetails);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, v]) => {
        if (!CONTENT_FIELD_KEYS.has(key)) return [key, sanitizeGameLogDetails(v)];
        if (v === null || v === undefined) return [key, v];
        return [key, typeof v === "string" ? `[redacted len=${v.length}]` : "[redacted]"];
      })
    );
  }
  return value;
}

/** Streak days count these paths — THE one copy lives in @bbs/domain. */
const TURN_SPENDING_PATHS: ReadonlySet<string> = new Set(STREAK_ACTION_PATHS);

/** Streak touch (missions spec §4): at most one write per UTC day. */
async function touchStreak(db: Db, uid: string, now: Date): Promise<void> {
  try {
    const today = utcDay(now);
    const [row] = await db.select().from(streaks).where(eq(streaks.userId, uid)).limit(1);
    const state = {
      count: row?.current ?? 0,
      bestStreak: row?.longest ?? 0,
      lastActionDay: row?.lastActionDay ?? null,
      graceUsed: row?.graceUsed ?? false,
    };
    // The SAME config the read side (streaks.status/claim) evaluates with —
    // a season that retunes graceDays must not have the writer forgive a gap
    // the reader counts as lapsed (or vice versa).
    const next = advanceStreak(state, today, await getStreaksConfig(db));
    if (!next.changed) return;
    // A reset (count fell) also clears claimed milestones — a fresh streak
    // earns its rewards again.
    const milestonesClaimed = next.state.count < state.count ? [] : (row?.milestonesClaimed ?? []);
    await db
      .insert(streaks)
      .values({
        userId: uid,
        current: next.state.count,
        longest: next.state.bestStreak,
        lastActionDay: next.state.lastActionDay,
        graceUsed: next.state.graceUsed,
        milestonesClaimed,
      })
      .onConflictDoUpdate({
        target: streaks.userId,
        set: {
          current: next.state.count,
          longest: next.state.bestStreak,
          lastActionDay: next.state.lastActionDay,
          graceUsed: next.state.graceUsed,
          milestonesClaimed,
        },
      });
    // Iron Will (#342): the season award reads players.stats.longestStreak —
    // the longest the (account-level) streak ran while enrolled this season.
    // GREATEST makes it monotone, so a reset or a racing touch never lowers it.
    await db
      .update(players)
      .set({
        stats: dsql`jsonb_set(${players.stats}, '{longestStreak}', to_jsonb(greatest(coalesce((${players.stats}->>'longestStreak')::int, 0), ${next.state.count}::int)))`,
      })
      .where(and(eq(players.userId, uid), isNull(players.leftAt)));
  } catch {
    // Presence tracking must never fail the action it observed.
  }
}

/**
 * Game log: every successful player mutation → one game_log row. One code
 * path = total coverage; the console reads these per player/port/planet/
 * sector/corp, and season-end stats aggregate them. Logging failures never
 * fail the action. Details pass through sanitizeGameLogDetails first —
 * free-text content never lands in game_log.
 */
async function writeGameLog(db: Db, uid: string, path: string, rawInput: unknown, client: string | null): Promise<void> {
  try {
    const input = (rawInput ?? {}) as Record<string, unknown>;
    let targetKind: string | null = null;
    let targetId: string | null = null;
    for (const [key, kind] of TARGET_KEYS) {
      if (input[key] !== undefined && input[key] !== null) {
        targetKind = kind;
        targetId = String(input[key]);
        break;
      }
    }
    // Post-action enrollment: sector reflects where the action LEFT the
    // player (a move logs its destination). Null pre-join / post-season.
    const [enrolled] = await db
      .select({ id: players.id, galaxyId: players.galaxyId, sectorNumber: players.sectorNumber })
      .from(players)
      .where(and(eq(players.userId, uid), isNull(players.leftAt)))
      .limit(1);
    let details = sanitizeGameLogDetails(input) as Record<string, unknown>;
    if (JSON.stringify(details).length > LOG_DETAILS_MAX_CHARS) details = { truncated: true };
    await db.insert(gameLog).values({
      userId: uid,
      galaxyId: enrolled?.galaxyId ?? null,
      playerId: enrolled?.id ?? null,
      sectorNumber: enrolled?.sectorNumber ?? null,
      action: path,
      targetKind,
      targetId,
      details,
      // #497: which build did this (already sanitized + capped by
      // resolveClientLabel at the edge). Null only for contexts that never
      // came through the HTTP/WS edge (tests, direct callers).
      client: client ? client.slice(0, CLIENT_LABEL_MAX_CHARS) : null,
    });
  } catch {
    // Never let the log write take down the action it describes.
  }
}

/**
 * Every gameplay procedure builds on this: verified user, no live account
 * ban, and the platform not walled off for maintenance. (v1's primary gate
 * was disabling the Firebase account, which left valid tokens usable until
 * expiry — the scout-flagged gap this closes.)
 * Successful mutations are game-logged (see writeGameLog).
 *
 * Maintenance (#16) is checked HERE, once, instead of v1's per-callable
 * `checkMaintenanceMode`. `player.me` and `player.bootstrap` stay open so
 * the client can render the operator's notice rather than fail blind — see
 * repos/platform.ts for why exactly those two.
 */
export const playerProcedure = authedProcedure.use(async ({ ctx, next, type, path, getRawInput }) => {
  await assertServiceAvailable(ctx.db, { path, uid: ctx.auth.uid });
  const ban = await findActiveAccountBan(ctx.db, ctx.auth.uid);
  if (ban) throw new TRPCError({ code: "FORBIDDEN", message: "This account is banned" });
  const result = await next();
  if (type === "mutation" && result.ok) {
    await writeGameLog(ctx.db, ctx.auth.uid, path, await getRawInput().catch(() => undefined), ctx.client ?? null);
    if (TURN_SPENDING_PATHS.has(path)) await touchStreak(ctx.db, ctx.auth.uid, new Date());
    // #383: an epic ascends on its owner's first action past the T6/T7 gate.
    // Best-effort — the mutation already succeeded; the next one retries.
    await ascendEpicsForUser(ctx.db, ctx.auth.uid).catch((err: unknown) => {
      console.error("epic ascension sweep failed", err);
    });
  }
  return result;
});

const JOIN_ERROR_CODES = {
  SEASON_NOT_FOUND: "NOT_FOUND",
  NOT_JOINABLE: "PRECONDITION_FAILED",
  SEASON_FULL: "PRECONDITION_FAILED",
  ALREADY_ACTIVE: "CONFLICT",
  ALREADY_PARTICIPATED: "CONFLICT",
  HANDLE_TAKEN: "CONFLICT",
} as const;

/** Rename blockers → tRPC codes (gap #35). */
const RENAME_ERROR_CODES = {
  DISABLED: "PRECONDITION_FAILED",
  INVALID: "BAD_REQUEST",
  PROFANITY: "BAD_REQUEST",
  UNCHANGED: "BAD_REQUEST",
  COOLDOWN: "PRECONDITION_FAILED",
  TAKEN: "CONFLICT",
  NO_ACCOUNT: "PRECONDITION_FAILED",
} as const satisfies Record<RenameError["code"], TRPCError["code"]>;

/**
 * `renameAvailableAt` is server-computed (gap #35) so Settings can disable
 * the rename control with a real reason instead of mirroring the cooldown
 * knob. Callers that have no galaxy context (bootstrap) pass no config and
 * get the shipped defaults — the accessor's whole point.
 */
function toUserProfile(user: UserRow, config: HandleRenameConfig = DEFAULT_HANDLE_RENAME_CONFIG): UserProfile {
  return {
    id: user.id,
    displayName: user.displayName,
    createdAt: user.createdAt.toISOString(),
    renameAvailableAt: renameAvailableAt(user.displayNameChangedAt, config)?.toISOString() ?? null,
  };
}

/**
 * The season-stat pick riding `playerState` — every key has a real write
 * site in the stats jsonb (see the contracts schema comment). Untracked
 * keys stay OFF the wire rather than shipping perpetual zeros.
 */
function toSeasonStats(stats: PlayerRow["stats"]): PlayerState["seasonStats"] {
  const s = stats as Record<string, unknown>;
  return {
    sectorsExplored: Number(s?.sectorsExplored ?? 0),
    kills: Number(s?.kills ?? 0),
    deaths: Number(s?.deaths ?? 0),
    missionsCompleted: Number(s?.missionsCompleted ?? 0),
    goalsCompleted: Number(s?.goalsCompleted ?? 0),
    bountiesCollected: Number(s?.bountiesCollected ?? 0),
    totalBountyCreditsEarned: Number(s?.totalBountyCreditsEarned ?? 0),
    tradesCompleted: Number(s?.tradesCompleted ?? 0),
    planetsColonized: Number(s?.planetsColonized ?? 0),
    distanceTraveled: Number(s?.distanceTraveled ?? 0),
    streakMilestonesHit: Number(s?.streakMilestonesHit ?? 0),
    profitableSells: Number(s?.profitableSells ?? 0),
    // #582: the win record, split by opponent. pvpWins/pvpLosses come from
    // the settlement (pvpSettlement), npcWins from countNpcWin.
    pvpWins: Number(s?.pvpWins ?? 0),
    pvpLosses: Number(s?.pvpLosses ?? 0),
    npcWins: Number(s?.npcWins ?? 0),
  };
}

/**
 * THE wire shape of a player, with the turn tank read through the galaxy's
 * turn_costs (#337): `turns` is the tank AS OWED at `now` (a boundary the
 * row hasn't materialized yet is folded in — read-only), plus the regen
 * mode, per-cycle grant and the next refill, so no client mirrors the cycle
 * or the cap. Every procedure that echoes a player goes through here.
 */
export async function playerStateFor(db: unknown, player: PlayerRow, now = new Date()): Promise<PlayerState> {
  const { config, state } = await turnStateFor(db, player, now);
  return toPlayerState(player, config, state, now);
}

function toPlayerState(player: PlayerRow, turnCosts: TurnCostsConfig, tank: TurnState, now: Date): PlayerState {
  return {
    id: player.id,
    galaxyId: player.galaxyId,
    handle: player.handle,
    credits: player.credits,
    bankCredits: player.bankCredits,
    xp: player.xp,
    level: player.level,
    turns: tank.remaining,
    maxTurns: player.maxTurns,
    // Cycle length + regen regime are season config (turn_costs) — every
    // echo reads them, so a 12h banked season never reports a 4h boundary.
    nextTurnReset: tank.nextReset.toISOString(),
    turnRegenMode: turnCosts.regenMode,
    turnsPerCycle: turnGrantPerCycle(turnCosts, player.maxTurns),
    nextTurnGrant: tank.nextGrant,
    sectorNumber: player.sectorNumber,
    alignment: player.alignment,
    corpId: player.corpId,
    podChoice: (player.podChoice ?? null) as PlayerState["podChoice"],
    // Ship cloak expiry (v2.0.7): lapsed cloaks read as null — clients never
    // do the "is this instant still in the future" bookkeeping themselves.
    cloakedUntil: player.cloakedUntil && player.cloakedUntil > now ? player.cloakedUntil.toISOString() : null,
    pvpImmuneUntil: player.pvpImmuneUntil && player.pvpImmuneUntil > now ? player.pvpImmuneUntil.toISOString() : null,
    seasonStats: toSeasonStats(player.stats),
  };
}

function toShipState(ship: ShipRow, catalog: ShipCatalog): ShipState {
  const shipClass = catalog.classes.find((c) => c.key === ship.classKey);
  return {
    id: ship.id,
    classKey: ship.classKey,
    // Catalog display name + tier (v2.0.3) — clients never map classKey themselves.
    className: shipClass?.name ?? ship.classKey,
    tier: shipClass?.tier ?? 1,
    name: ship.name,
    active: ship.active,
    holds: ship.holds,
    shields: ship.shields,
    fighters: ship.fighters,
    torps: ship.torps,
    hull: ship.hull,
  };
}

/**
 * The wire shape of the platform rails. Built from fail-open config reads
 * (10s TTL + NOTIFY), so publishing it on every `me` is effectively free.
 */
async function platformStatusFor(db: Db, uid: string): Promise<PlatformStatus> {
  const { clientGate } = await getPlatformConfig(db);
  // Reported per-caller, not per-deployment: an admin let through by
  // `allowAdmins` must not be shown a blocking notice by their own client.
  const block = await maintenanceBlockFor(db, uid);
  // Push (#42/#43): the client asks for the OS notification permission and
  // registers a token ONLY when the sender is armed. That keeps the inert
  // ship honest end-to-end — nobody is prompted for a permission that would
  // do nothing — and makes arming a natural ramp rather than a step change.
  const push = await getPushConfig(db);
  return {
    maintenance: block.blocked,
    maintenanceMessage: block.message,
    minVersion: clientGate.minVersion,
    minVersionCode: clientGate.minVersionCode,
    updateMessage: clientGate.updateMessage,
    pushEnabled: push.enabled,
  };
}

export const playerRouter = router({
  bootstrap: playerProcedure
    .input(bootstrapInput)
    .output(bootstrapOutput)
    .mutation(async ({ ctx, input }) => {
      // v1 gate: password-provider accounts must verify email first; OAuth passes.
      if (ctx.auth.signInProvider === "password" && !ctx.auth.emailVerified) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Email verification required before account activation" });
      }
      // M11: the FIRST name is screened like a rename — charset, length, and
      // the shared denylist. An un-enrolled account reads the global row.
      const valid = validateName(input.displayName, (await getMetaSocialConfig(ctx.db, "")).profanityDenylist);
      if (!valid.ok) throw new TRPCError({ code: "BAD_REQUEST", message: valid.reason });

      // Disposable-email screen (v1 `validateNewUser`). NEW signups only:
      // the existence check runs ONLY on a blocked domain, so an account
      // created before the list grew keeps working — we gate the door, we
      // don't evict tenants.
      if (ctx.auth.email && isDisposableEmail(ctx.auth.email, await getSignupConfig(ctx.db))) {
        const existing = await getUser(ctx.db, ctx.auth.uid);
        if (!existing) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "That email provider isn't supported — disposable and throwaway addresses can't be used to sign up. Please use a permanent email address.",
          });
        }
      }

      const { user, created } = await upsertUser(ctx.db, {
        id: ctx.auth.uid,
        email: ctx.auth.email,
        displayName: valid.handle,
      });
      return {
        created,
        user: toUserProfile(user),
        warnings: created ? [] : ["Player profile already existed"],
        // 3.0 E7 (additive): the panel layout rides the startup call.
        uiLayout: normalizeUiLayout(user.uiLayout),
      };
    }),

  /**
   * The startup call — and, as of the safety-rails wave, the carrier for the
   * maintenance notice and the client version gate (#16/#17). It is one of
   * the two procedures that survive maintenance mode precisely so it can
   * deliver that news; see repos/platform.ts.
   */
  me: playerProcedure.output(meOutput).query(async ({ ctx }) => {
    const platform = await platformStatusFor(ctx.db, ctx.auth.uid);
    const user = await getUser(ctx.db, ctx.auth.uid);
    if (!user) return { user: null, enrollment: null, platform };

    const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
    if (!enrollment) return { user: toUserProfile(user), enrollment: null, platform };

    const player = await resetTurnsIfDue(ctx.db, enrollment.player);
    // Ship rides as shipDetail: tech + server-computed effective maxima, so
    // clients never recompute module bonuses (or miss installed modules).
    const catalog = enrollment.ship ? await getShipCatalog(ctx.db, player.galaxyId) : null;
    const identityConfig = await getIdentityConfig(ctx.db, player.galaxyId);
    return {
      user: toUserProfile(user, handleRenameConfig(await getMetaSocialConfig(ctx.db, player.galaxyId))),
      enrollment: {
        player: await playerStateFor(ctx.db, player),
        ship: enrollment.ship && catalog ? toShipDetail(enrollment.ship, catalog) : null,
        factionSide: factionSideOf(player.alignment, await getFactionConfig(ctx.db, player.galaxyId)),
        // W1b identity (additive): rank title, badges, Legend, next milestone.
        identity: toIdentityWire(player, identityConfig, { withNextMilestone: true }),
      },
      platform,
    };
  }),

  joinSeason: playerProcedure
    .input(joinSeasonInput)
    .output(joinSeasonOutput)
    .mutation(async ({ ctx, input }) => {
      const user = await getUser(ctx.db, ctx.auth.uid);
      if (!user) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Bootstrap your profile before joining a season" });
      }
      // M11: the season handle is screened against the GALAXY's denylist
      // (seasons are galaxy-scoped; an unknown season falls to the global row
      // and joinSeason below reports the real error).
      const [season] = await ctx.db.select({ galaxyId: seasons.galaxyId }).from(seasons).where(eq(seasons.id, input.seasonId)).limit(1);
      const valid = validateName(
        input.handle ?? user.displayName ?? "",
        (await getMetaSocialConfig(ctx.db, season?.galaxyId ?? "")).profanityDenylist
      );
      if (!valid.ok) throw new TRPCError({ code: "BAD_REQUEST", message: valid.reason });

      try {
        const { player, ship } = await joinSeason(ctx.db, {
          userId: ctx.auth.uid,
          seasonId: input.seasonId,
          handle: valid.handle,
        });
        return {
          player: await playerStateFor(ctx.db, player),
          ship: toShipState(ship, await getShipCatalog(ctx.db, player.galaxyId)),
        };
      } catch (err) {
        if (err instanceof JoinError) throw new TRPCError({ code: JOIN_ERROR_CODES[err.code], message: err.message });
        // Unique-index race (23505): a concurrent join won — surface as the conflict it is.
        if (isPgUniqueViolation(err)) {
          throw new TRPCError({ code: "CONFLICT", message: "That name or enrollment was just taken — try again" });
        }
        throw err;
      }
    }),

  /**
   * Captain rename (Settings → Edit Profile) — gap #35.
   *
   * It used to write ONLY `users.display_name`, which no game screen reads,
   * so a rename visibly did nothing. It now renames the visible handle too,
   * behind v1's two restored guards (profanity off the ONE `meta_social`
   * denylist, and a cooldown). See `renameCaptain` for the full audit of what
   * is deliberately NOT rewritten.
   */
  updateProfile: playerProcedure
    .input(updateProfileInput)
    .output(updateProfileOutput)
    .mutation(async ({ ctx, input }) => {
      // Config is galaxy-scoped; an un-enrolled account renames under the
      // global row, which is exactly what the accessor resolves.
      const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
      const meta = await getMetaSocialConfig(ctx.db, enrollment?.player.galaxyId ?? "");
      const config = handleRenameConfig(meta);
      try {
        const result = await renameCaptain(ctx.db, {
          userId: ctx.auth.uid,
          requested: input.displayName,
          denylist: meta.profanityDenylist,
          config,
        });
        return { user: toUserProfile(result.user, config), handle: result.player?.handle ?? null };
      } catch (err) {
        if (err instanceof RenameError) throw new TRPCError({ code: RENAME_ERROR_CODES[err.code], message: err.message });
        // The handle unique index is the last word under a race (as on join).
        if (isPgUniqueViolation(err)) {
          throw new TRPCError({ code: "CONFLICT", message: "That name is already taken in your galaxy" });
        }
        throw err;
      }
    }),

  /**
   * 3.0 customization (#513, decision D3) — the account's panel layout,
   * normalized against THE registry in @bbs/contracts/ui-layout on the way
   * out, so a stale or hand-edited row renders the defaults instead of
   * breaking a tab. `authedProcedure`, not `playerProcedure`: the record is
   * account-level and must work before (and between) seasons, and a cosmetic
   * read has no business in game_log. A missing account row reads as the
   * defaults too.
   */
  getUiLayout: authedProcedure.output(uiLayoutSchema).query(async ({ ctx }) => {
    const [row] = await ctx.db.select({ uiLayout: users.uiLayout }).from(users).where(eq(users.id, ctx.auth.uid)).limit(1);
    return normalizeUiLayout(row?.uiLayout);
  }),

  /**
   * Full replace. The payload is normalized FIRST (unknown keys dropped,
   * pinned/locked keys can't hide, order completed to a permutation, fields
   * equal to their defaults omitted) and the NORMALIZED record is what gets
   * stored and returned — so "Reset all" is `{ v: 1, tabs: {} }` and
   * "Reset tab" is the same record without that tab's key; there is no
   * second code path. No audit_log, no game_log (player-owned cosmetic).
   * Rate limit: the per-uid `default` bucket (ratelimit.ts, 240/min) — a
   * single keyed row write needs nothing tighter.
   */
  setUiLayout: authedProcedure
    .input(uiLayoutSchema)
    .output(uiLayoutSchema)
    .mutation(async ({ ctx, input }) => {
      const layout = normalizeUiLayout(input);
      const updated = await ctx.db.update(users).set({ uiLayout: layout }).where(eq(users.id, ctx.auth.uid)).returning({ id: users.id });
      if (updated.length === 0) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Bootstrap your profile before customizing the layout" });
      }
      return layout;
    }),

  /**
   * THE captain search (gap #33) — galaxy-scoped, SUBSTRING, self excluded.
   * `utilities.search` is a deprecated alias over the same repo call; the two
   * used to be hand-rolled prefix queries that disagreed on every knob.
   */
  search: playerProcedure
    .input(playerSearchInput)
    .output(playerSearchOutput)
    .query(async ({ ctx, input }) => {
      const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
      if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
      return await searchPlayerHandles(ctx.db, {
        query: input.query,
        limit: 10,
        galaxyId: enrollment.player.galaxyId,
        excludePlayerId: enrollment.player.id,
      });
    }),

  /**
   * Live admin broadcasts for my galaxy that I haven't acknowledged — the
   * read side of the ONE interrupt channel (mobile NotificationContext polls
   * this at its existing 60s cadence). Un-enrolled callers get an empty list
   * rather than an error: the client polls from the moment it has a galaxy
   * id, and a between-seasons captain has nothing to be interrupted about.
   */
  broadcasts: playerProcedure.output(playerBroadcastsOutput).query(async ({ ctx }) => {
    const enrollment = await getActiveEnrollment(ctx.db, ctx.auth.uid);
    if (!enrollment) return [];
    return await listActiveBroadcasts(ctx.db, {
      galaxyId: enrollment.player.galaxyId,
      userId: ctx.auth.uid,
    });
  }),

  /**
   * Acknowledge one — the modal's OK button and the toast's dismiss. Per
   * ACCOUNT, so a notice stays gone across reinstalls and devices (the
   * client's in-memory shown-ids set can only dedupe one session).
   */
  dismissBroadcast: playerProcedure
    .input(dismissBroadcastInput)
    .output(dismissBroadcastOutput)
    .mutation(async ({ ctx, input }) => {
      try {
        await dismissBroadcast(ctx.db, { broadcastId: input.broadcastId, userId: ctx.auth.uid });
      } catch (err) {
        if (err instanceof BroadcastError) throw new TRPCError({ code: "NOT_FOUND", message: err.message });
        throw err;
      }
      return { dismissed: true as const };
    }),
});

function isPgUniqueViolation(err: unknown): boolean {
  // 23505 anywhere in the cause chain — drizzle wraps the driver error.
  for (let e = err; typeof e === "object" && e !== null; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: string }).code === "23505") return true;
  }
  return false;
}
