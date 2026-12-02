/**
 * Admin router — the S1.8 console's backend. Everything the console does
 * flows through here: config editing (S1.7 hot-reload underneath), World
 * Patches (S1.4 applyPass), galaxy/season inspection, the audit trail, and
 * platform health. Guardrail: EVERY mutation writes audit_log.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, or, sql as dsql } from "drizzle-orm";
import {
  adminBroadcasts,
  adminUsers,
  auditLog,
  bans,
  corpMessages,
  adminMail,
  deployables,
  feedback,
  feedPins,
  galaxies,
  dominionAccruals,
  gameLog,
  gameConfig,
  landmarks,
  moderationReports,
  npcs,
  outboxEvents,
  planets,
  players,
  ports,
  portStock,
  seasons,
  sectorLinks,
  sectors,
  stations,
  users,
  wormholes,
  xpDaily,
  type Db,
} from "@bbs/db";
import {
  router,
  authedProcedure,
  sendBroadcastInput,
  sendBroadcastOutput,
  BROADCAST_MAX_LIFETIME_DAYS,
  ADMIN_ROLES,
  adminRoleAtLeast,
  xpMultiplierValue,
  type AdminRole,
} from "@bbs/contracts";
import {
  FEED_EVENT_TYPES,
  MAINTENANCE_MESSAGE_MAX,
  MAX_PINNED_FEED_ITEMS,
  handleSearchPattern,
  redactSiteConfig,
  SIGN_UP_POLICIES,
  validateClientGateConfig,
  validateMaintenanceConfig,
  type ClientGateConfig,
  type MaintenanceConfig,
  type XpSource,
} from "@bbs/domain";
import {
  getMarketCatalog,
  getPlatformConfig,
  getProgressionConfig,
  getSeasonScoringConfig,
  setGameConfig,
  setGalaxyXpMultiplier,
  ConfigError,
  clearConfigCache,
  CLIENT_GATE_CONFIG_KEY,
  MAINTENANCE_CONFIG_KEY,
} from "../repos/config.js";
import { assertServiceAvailable } from "../repos/platform.js";
import { readCreditLedger } from "../repos/economyLedger.js";
import { dominionBoards, getSiteConfig, isSelfHosted, SITE_CONFIG_KEY } from "@bbs/jobs";
import { bankPoolSummary } from "../repos/bankBonds.js";
import { applyPass, passLedger, GenerationError, PATCH_ONLY_PASSES, STANDARD_PASS_SEQUENCE } from "../repos/generation.js";
import { appCheckWindowSummary, CLIENT_FAMILIES } from "../appcheck.js";
import { validateConfigForWrite } from "../util/configValidators.js";
import { notifyFeedItemsDeleted } from "../live.js";
import { chatActivity, hideMessage, listSilences, restoreMessage, revokeSilence, silencePlayer } from "../repos/moderation.js";
import { rethrowModeration } from "./moderation.js";
import { TURN_SPENDING_ACTIONS, computePacing } from "../util/pacing.js";
import { encounterOutcomes, firstSessionFunnel, investmentOutcomes, retentionCohorts } from "../repos/telemetryReports.js";
import { buildAdminAccountsRouter } from "./adminAccounts.js";

/**
 * Console access tiers (beta-exit S8, comms-hub v0.3 leg 1). The ladder is
 * `ADMIN_ROLES` in @bbs/contracts; the DB enum is the invariant.
 *
 * | Builder              | Role       | What it gates                                              |
 * |----------------------|------------|------------------------------------------------------------|
 * | `adminProcedure`     | viewer+    | every READ: lists, inspects, history, logs, health, audit  |
 * | `moderatorProcedure` | moderator+ | content moderation: reports, message/feed deletes, pins,   |
 * |                      |            | feedback replies, admin mail, sector-name clears           |
 * | `operatorProcedure`  | admin+     | game/platform operation: config, passes, seasons, sectors, |
 * |                      |            | events, broadcast, insignia, bans, resets, account deletes |
 * | `ownerProcedure`     | owner      | the roster itself (grant/revoke) and galaxy nuke           |
 *
 * Role checks run BEFORE input parsing (middleware order), so an under-ranked
 * caller gets FORBIDDEN, never a BAD_REQUEST that leaks the input shape. The
 * completeness test (`admin-roles.integration.test.ts`) walks every
 * `admin.*`/`seasons.*` mutation as a viewer and asserts exactly that.
 */
export const adminProcedure = authedProcedure.use(async ({ ctx, next, path }) => {
  const [admin] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.userId, ctx.auth.uid)).limit(1);
  if (!admin) throw new TRPCError({ code: "FORBIDDEN", message: "Admin access required" });
  // Maintenance mode (#16) applies to admins too when `allowAdmins` is false
  // — but NEVER to the maintenance/config/health surfaces themselves, so the
  // switch that lowers the wall is always reachable. See repos/platform.ts.
  await assertServiceAvailable(ctx.db, { path, uid: ctx.auth.uid, isAdminSurface: true });
  return next({ ctx: { ...ctx, admin: { role: admin.role as AdminRole } } });
});

function requireRole(min: AdminRole) {
  return adminProcedure.use(({ ctx, next }) => {
    if (!adminRoleAtLeast(ctx.admin.role, min)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `This action needs the ${min} role — your console role is ${ctx.admin.role}`,
      });
    }
    return next();
  });
}

export const moderatorProcedure = requireRole("moderator");
export const operatorProcedure = requireRole("admin");
export const ownerProcedure = requireRole("owner");

async function audit(
  db: Db,
  input: { actorUserId: string; action: string; targetKind: string; targetId: string; before?: unknown; after?: unknown }
): Promise<void> {
  await db.insert(auditLog).values({
    actorUserId: input.actorUserId,
    action: input.action,
    targetKind: input.targetKind,
    targetId: input.targetId,
    before: input.before ?? null,
    after: input.after ?? null,
  });
}

/**
 * Feed bulk-delete sizing. The batch is what one transaction holds; the
 * per-call cap is the backstop against a single request chewing through a
 * million rows (v1 capped at 250k for the same reason and let the caller
 * re-run while `capped` stayed true).
 */
const FEED_BULK_BATCH = 5_000;
const FEED_BULK_MAX_PER_CALL = 250_000;

/**
 * ONE filter builder for the feed list and the bulk delete — the preview a
 * console operator reads MUST select exactly what the delete removes, and
 * two hand-rolled condition lists is how that stops being true.
 */
function feedFilterConditions(input: {
  galaxyId?: string | undefined;
  eventType?: string | undefined;
  playerId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  publicOnly?: boolean | undefined;
}) {
  return [
    input.galaxyId ? eq(outboxEvents.galaxyId, input.galaxyId) : undefined,
    input.eventType ? eq(outboxEvents.eventType, input.eventType) : undefined,
    input.playerId ? eq(outboxEvents.playerId, input.playerId) : undefined,
    input.publicOnly ? isNull(outboxEvents.playerId) : undefined,
    input.from ? gte(outboxEvents.createdAt, new Date(input.from)) : undefined,
    input.to ? lte(outboxEvents.createdAt, new Date(input.to)) : undefined,
  ].filter(Boolean);
}

/**
 * What a console user is shown of a stored config value. One key holds
 * something not every console role should read: the `site` settings' invite
 * code (@bbs/domain site.ts). Roles below admin — who cannot change sign-up —
 * see that a code is set, not what it is. Every other key, and every value
 * for admin and owner, passes through untouched.
 */
function configValueFor(role: AdminRole, key: string, value: unknown): unknown {
  return key === SITE_CONFIG_KEY && !adminRoleAtLeast(role, "admin") ? redactSiteConfig(value) : value;
}

/**
 * What the audit log keeps of a config value. The audit trail is readable by
 * every console role, so the `site` invite code never goes into it: the row
 * records that the settings were written and whether a code was set.
 */
function configValueForAudit(key: string, value: unknown): unknown {
  return key === SITE_CONFIG_KEY ? redactSiteConfig(value) : value;
}

const configRow = z.object({
  scope: z.string(),
  key: z.string(),
  version: z.number(),
  value: z.unknown(),
  updatedBy: z.string(),
  updatedAt: z.string(),
  changeNote: z.string().nullable(),
});

export const adminRouter = router({
  config: router({
    list: adminProcedure
      .input(z.object({ scope: z.string().optional() }).optional())
      .output(z.array(configRow))
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select()
          .from(gameConfig)
          .where(input?.scope ? and(eq(gameConfig.active, true), eq(gameConfig.scope, input.scope)) : eq(gameConfig.active, true))
          .orderBy(gameConfig.scope, gameConfig.key);
        return rows.map((r: typeof rows[number]) => ({
          scope: r.scope,
          key: r.key,
          version: r.version,
          value: configValueFor(ctx.admin.role, r.key, r.value),
          updatedBy: r.updatedBy,
          updatedAt: r.updatedAt.toISOString(),
          changeNote: r.changeNote,
        }));
      }),

    history: adminProcedure
      .input(z.object({ scope: z.string(), key: z.string() }))
      .output(z.array(configRow))
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select()
          .from(gameConfig)
          .where(and(eq(gameConfig.scope, input.scope), eq(gameConfig.key, input.key)))
          .orderBy(desc(gameConfig.version));
        return rows.map((r: typeof rows[number]) => ({
          scope: r.scope,
          key: r.key,
          version: r.version,
          value: configValueFor(ctx.admin.role, r.key, r.value),
          updatedBy: r.updatedBy,
          updatedAt: r.updatedAt.toISOString(),
          changeNote: r.changeNote,
        }));
      }),

    set: operatorProcedure
      .input(z.object({ scope: z.string().min(1), key: z.string().min(1), value: z.unknown(), changeNote: z.string().max(500).optional() }))
      // turnRegimeSwitch: a turn_costs write that enters/leaves/reshapes banked turns (#337)
      // migrates live captains in the same tx — the console shows how many.
      .output(z.object({ version: z.number(), turnRegimeSwitch: z.object({ galaxies: z.number(), players: z.number() }).optional() }))
      .mutation(async ({ ctx, input }) => {
        // Validate BEFORE the write. Config loaders throw ConfigError on an
        // invalid row and that throw reaches every gameplay request, so an
        // unvalidated paste here is an outage with a delayed fuse — it lands
        // fine and detonates on the next cache miss. Rejecting at the console
        // turns that into a red box in front of the person who can fix it.
        const configErrors = validateConfigForWrite(input.key, input.value);
        if (configErrors.length > 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: configErrors.join("\n") });
        }
        const [current] = await ctx.db
          .select()
          .from(gameConfig)
          .where(and(eq(gameConfig.scope, input.scope), eq(gameConfig.key, input.key), eq(gameConfig.active, true)))
          .limit(1);
        const result = await setGameConfig(ctx.db, {
          scope: input.scope,
          key: input.key,
          value: input.value,
          updatedBy: ctx.auth.uid,
          ...(input.changeNote ? { changeNote: input.changeNote } : {}),
        });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "config.set",
          targetKind: "game_config",
          targetId: `${input.scope}/${input.key}`,
          before: configValueForAudit(input.key, current?.value),
          after: configValueForAudit(input.key, input.value),
        });
        if (result.turnRegimeSwitch && result.turnRegimeSwitch.players > 0) {
          // The captains it moved are part of the write — on the record too.
          await audit(ctx.db, {
            actorUserId: ctx.auth.uid,
            action: "turns.regime_switch",
            targetKind: "game_config",
            targetId: `${input.scope}/${input.key}`,
            after: { version: result.version, ...result.turnRegimeSwitch },
          });
        }
        clearConfigCache();
        return result;
      }),
  }),

  // -------------------------------------------------------------------------
  // The BBS's own settings (self-hosted; plan §6.2): name, sysop contact,
  // message of the day, sign-up policy and invite code — the global `site`
  // config. There is no `site.set`: the settings are WRITTEN through
  // `admin.config.set` above (`scope: "global"`, `key: "site"`), the one
  // config write path — validated, versioned, audited and hot-reloaded like
  // every other key, with the invite code kept out of the audit row.
  //
  // This read exists because that path cannot give the setup wizard what it
  // needs: the settings IN EFFECT (the defaults, when no row is stored yet)
  // and the invite code. admin+ only — the same tier that may change sign-up.
  // The role gate runs first, as everywhere in this router; then, on the
  // hosted game, NOT_FOUND before anything else is read.
  // -------------------------------------------------------------------------
  site: router({
    get: operatorProcedure
      .output(
        z.object({
          name: z.string(),
          sysopContact: z.string(),
          motd: z.string(),
          signUp: z.enum(SIGN_UP_POLICIES),
          inviteCode: z.string(),
        })
      )
      .query(async ({ ctx }) => {
        if (!isSelfHosted()) throw new TRPCError({ code: "NOT_FOUND", message: "This server is not a self-hosted BBS." });
        const site = await getSiteConfig(ctx.db);
        // Field by field: what is stored may carry keys this build does not know.
        return { name: site.name, sysopContact: site.sysopContact, motd: site.motd, signUp: site.signUp, inviteCode: site.inviteCode };
      }),
  }),

  passes: router({
    /**
     * The standard sequence + patch-only fix passes (the console's pass
     * picker). Fix passes never run at generation — they exist to repair a
     * LIVE galaxy through the World Patches surface. galaxies.inspect keeps
     * reading STANDARD_PASS_SEQUENCE alone, so fix passes never show as
     * "missing" on a healthy galaxy.
     */
    catalog: adminProcedure
      .output(z.array(z.object({ pass: z.string(), version: z.string() })))
      .query(() => [...STANDARD_PASS_SEQUENCE, ...PATCH_ONLY_PASSES]),

    ledger: adminProcedure
      .input(z.object({ galaxyId: z.string() }))
      .output(
        z.array(
          z.object({
            pass: z.string(),
            version: z.string(),
            seed: z.string(),
            params: z.unknown(),
            status: z.string(),
            rowCounts: z.unknown(),
            appliedBy: z.string(),
            appliedAt: z.string(),
          })
        )
      )
      .query(async ({ ctx, input }) => {
        const rows = await passLedger(ctx.db, input.galaxyId);
        return rows.map((r) => ({
          pass: r.pass,
          version: r.version,
          seed: r.seed,
          params: r.params,
          status: r.status,
          rowCounts: r.rowCounts,
          appliedBy: r.appliedBy,
          appliedAt: r.appliedAt.toISOString(),
        }));
      }),

    /** World Patches: apply a content pass to a LIVE galaxy (M1 acceptance surface). */
    patch: operatorProcedure
      .input(
        z.object({
          galaxyId: z.string(),
          pass: z.string().min(1),
          version: z.string().min(1),
          params: z.record(z.string(), z.unknown()).default({}),
        })
      )
      .output(z.object({ rowCounts: z.record(z.string(), z.number()) }))
      .mutation(async ({ ctx, input }) => {
        try {
          const market = await getMarketCatalog(ctx.db, input.galaxyId);
          const result = await applyPass(ctx.db, input.galaxyId, input.pass, input.version, input.params, { market }, ctx.auth.uid);
          await audit(ctx.db, {
            actorUserId: ctx.auth.uid,
            action: "worldpatch.apply",
            targetKind: "galaxy",
            targetId: input.galaxyId,
            after: { pass: input.pass, version: input.version, params: input.params, rowCounts: result.rowCounts },
          });
          return result;
        } catch (err) {
          if (err instanceof GenerationError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
          if (err instanceof ConfigError) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
          throw err;
        }
      }),
  }),

  galaxies: router({
    list: adminProcedure
      .output(
        z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            status: z.string(),
            sectorCount: z.number(),
            seasonId: z.string().nullable(),
            seasonStatus: z.string().nullable(),
            seasonStartAt: z.string().nullable(),
            seasonEndAt: z.string().nullable(),
            activePlayers: z.number(),
          })
        )
      )
      .query(async ({ ctx }) => {
        const rows = await ctx.db
          .select({
            id: galaxies.id,
            name: galaxies.name,
            status: galaxies.status,
            sectorCount: galaxies.sectorCount,
            seasonId: seasons.id,
            seasonStatus: seasons.status,
            seasonStartAt: seasons.startAt,
            seasonEndAt: seasons.endAt,
            activePlayers: dsql<number>`(select count(*)::int from ${players} where ${players.galaxyId} = ${galaxies.id} and ${players.leftAt} is null)`,
          })
          .from(galaxies)
          .leftJoin(seasons, eq(seasons.galaxyId, galaxies.id))
          .orderBy(desc(galaxies.createdAt))
          .limit(100);
        return rows.map((r: (typeof rows)[number]) => ({
          ...r,
          seasonStartAt: r.seasonStartAt?.toISOString() ?? null,
          seasonEndAt: r.seasonEndAt?.toISOString() ?? null,
        }));
      }),

    inspect: adminProcedure
      .input(z.object({ galaxyId: z.string() }))
      .output(
        z.object({
          sectors: z.number(),
          ports: z.number(),
          planets: z.number(),
          claimedPlanets: z.number(),
          npcs: z.number(),
          activePlayers: z.number(),
          /** THE season XP dial as stored (absent key = 1x) - read-only for viewers. */
          xpMultiplier: z.number(),
          /** For the console's name-typed confirm on setXpMultiplier. */
          name: z.string().nullable(),
          /** The galaxy PvP switch as stored (null = no such galaxy) - read-only for viewers. */
          pvpEnabled: z.boolean().nullable(),
        })
      )
      .query(async ({ ctx, input }) => {
        const g = input.galaxyId;
        const count = async (q: Promise<Array<{ n: number }>>) => (await q)[0]?.n ?? 0;
        const [sectorsN, portsN, planetsN, claimedN, npcsN, playersN] = await Promise.all([
          count(ctx.db.select({ n: dsql<number>`count(*)::int` }).from(sectors).where(eq(sectors.galaxyId, g))),
          count(ctx.db.select({ n: dsql<number>`count(*)::int` }).from(ports).where(eq(ports.galaxyId, g))),
          count(ctx.db.select({ n: dsql<number>`count(*)::int` }).from(planets).where(eq(planets.galaxyId, g))),
          count(ctx.db.select({ n: dsql<number>`count(*)::int` }).from(planets).where(and(eq(planets.galaxyId, g), dsql`${planets.ownerPlayerId} is not null`))),
          count(ctx.db.select({ n: dsql<number>`count(*)::int` }).from(npcs).where(and(eq(npcs.galaxyId, g), eq(npcs.alive, true)))),
          count(ctx.db.select({ n: dsql<number>`count(*)::int` }).from(players).where(and(eq(players.galaxyId, g), isNull(players.leftAt)))),
        ]);
        // Uncached read on purpose: the console must show the stored truth,
        // not a game-process cache that may still be inside its TTL.
        const [galaxyRow] = await ctx.db.select({ name: galaxies.name, config: galaxies.config, pvpEnabled: galaxies.pvpEnabled }).from(galaxies).where(eq(galaxies.id, g)).limit(1);
        const rawMult = Number((galaxyRow?.config as { xpMultiplier?: unknown } | undefined)?.xpMultiplier);
        const xpMultiplier = Number.isFinite(rawMult) && rawMult >= 0 ? rawMult : 1;
        return { sectors: sectorsN, ports: portsN, planets: planetsN, claimedPlanets: claimedN, npcs: npcsN, activePlayers: playersN, xpMultiplier, name: galaxyRow?.name ?? null, pvpEnabled: galaxyRow?.pvpEnabled ?? null };
      }),

    /**
     * Dominion (#390/#391) — the console's view of both boards plus the
     * galaxy's season-scoring rules (preview vs counting). Read-only.
     */
    dominion: adminProcedure
      .input(z.object({ galaxyId: z.string(), limit: z.number().int().min(1).max(200).default(50) }))
      .output(
        z.object({
          rules: z.object({
            dominionCounts: z.boolean(),
            unifiedScore: z.boolean(),
            economyAwards: z.boolean(),
            recentWindowDays: z.number(),
            pointsPerPort: z.number(),
            pointsPerStructureLevel: z.number(),
            pointsPerStarbase: z.number(),
          }),
          lastBoundaryAt: z.string().nullable(),
          players: z.array(z.object({ playerId: z.string(), handle: z.string(), corpId: z.string().nullable(), season: z.number(), recent: z.number() })),
          corps: z.array(z.object({ corpId: z.string(), corpName: z.string(), season: z.number(), recent: z.number(), members: z.number() })),
        })
      )
      .query(async ({ ctx, input }) => {
        const scoring = await getSeasonScoringConfig(ctx.db, input.galaxyId);
        const boards = await dominionBoards(ctx.db, input.galaxyId, { recentWindowDays: scoring.dominion.recentWindowDays });
        const [last] = await ctx.db
          .select({ at: dsql<Date | null>`max(${dominionAccruals.boundaryAt})` })
          .from(dominionAccruals)
          .where(eq(dominionAccruals.galaxyId, input.galaxyId));
        const lastAt = last?.at ? new Date(last.at) : null;
        return {
          rules: {
            dominionCounts: scoring.dominionCounts,
            unifiedScore: scoring.unifiedScore,
            economyAwards: scoring.economyAwards,
            ...scoring.dominion,
          },
          lastBoundaryAt: lastAt ? lastAt.toISOString() : null,
          players: boards.players
            .sort((a, b) => b.season - a.season)
            .slice(0, input.limit)
            .map((p) => ({ playerId: p.playerId, handle: p.handle, corpId: p.corpId, season: p.season, recent: p.recent })),
          corps: boards.corps.sort((a, b) => b.season - a.season).slice(0, input.limit),
        };
      }),

    /**
     * THE season XP dial (#334) — galaxies.config.xpMultiplier, the ONLY
     * sanctioned mid-season pacing knob (2026-08-15 ruling). admin tier like
     * every other game-config write; name-typed confirm (the galaxy NAME)
     * because it re-prices every XP faucet for every player at once. Hot:
     * pg_notify('bbs_config') drops every instance's caches at commit.
     */
    setXpMultiplier: operatorProcedure
      .input(
        z.object({
          galaxyId: z.string().min(1),
          value: xpMultiplierValue,
          confirmName: z.string().max(200),
          reason: z.string().trim().max(500).optional(),
        })
      )
      .output(z.object({ ok: z.literal(true), before: z.number(), after: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const [galaxy] = await ctx.db.select({ name: galaxies.name }).from(galaxies).where(eq(galaxies.id, input.galaxyId)).limit(1);
        if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });
        if (input.confirmName !== galaxy.name) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Confirmation name does not match the galaxy name" });
        }
        const result = await setGalaxyXpMultiplier(ctx.db, { galaxyId: input.galaxyId, value: input.value });
        if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "galaxy.setXpMultiplier",
          targetKind: "galaxy",
          targetId: input.galaxyId,
          before: { name: galaxy.name, xpMultiplier: result.before },
          after: { name: galaxy.name, xpMultiplier: result.after, ...(input.reason ? { reason: input.reason } : {}) },
        });
        return { ok: true as const, before: result.before ?? 1, after: result.after };
      }),

    /**
     * THE PvP switch — galaxies.pvp_enabled, the flag `checkPvpGates`
     * (combat.initiate, fleet.strike) and the planet siege gate read inside
     * their own transaction, so a flip binds the very next attack with no
     * cache to wait out. Until this procedure the column could only be
     * changed with raw SQL and no audit row.
     *
     * admin tier, like setXpMultiplier and season create/end: it changes the
     * rules for every player in the galaxy, which is operation, not
     * moderation. NO name-typed confirm: nothing is destroyed and the reverse
     * call restores the exact prior state (same reasoning as
     * seasons.setEndAt) — the console asks "are you sure" instead.
     *
     * Idempotent: asking for the value already stored answers
     * `changed: false`, writes nothing and adds no audit row.
     */
    setPvpEnabled: operatorProcedure
      .input(
        z.object({
          galaxyId: z.string().min(1),
          enabled: z.boolean(),
          reason: z.string().trim().max(500).optional(),
        })
      )
      .output(z.object({ ok: z.literal(true), changed: z.boolean(), before: z.boolean(), after: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const [galaxy] = await ctx.db
          .select({ name: galaxies.name, pvpEnabled: galaxies.pvpEnabled })
          .from(galaxies)
          .where(eq(galaxies.id, input.galaxyId))
          .limit(1);
        if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });
        if (galaxy.pvpEnabled === input.enabled) {
          return { ok: true as const, changed: false, before: galaxy.pvpEnabled, after: galaxy.pvpEnabled };
        }
        // Conditional on the value we read: two operators flipping at once
        // produce ONE change and ONE audit row, not two rows claiming the
        // same before/after.
        const flipped = await ctx.db
          .update(galaxies)
          .set({ pvpEnabled: input.enabled })
          .where(and(eq(galaxies.id, input.galaxyId), eq(galaxies.pvpEnabled, galaxy.pvpEnabled)))
          .returning({ id: galaxies.id });
        if (flipped.length === 0) {
          return { ok: true as const, changed: false, before: input.enabled, after: input.enabled };
        }
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "galaxy.setPvpEnabled",
          targetKind: "galaxy",
          targetId: input.galaxyId,
          before: { name: galaxy.name, pvpEnabled: galaxy.pvpEnabled },
          after: { name: galaxy.name, pvpEnabled: input.enabled, ...(input.reason ? { reason: input.reason } : {}) },
        });
        return { ok: true as const, changed: true, before: galaxy.pvpEnabled, after: input.enabled };
      }),
  }),

  seasons: router({
    /**
     * Reschedule an active season's planned end. The worker's endDueSeasons
     * sweep runs the ceremony when endAt passes — extending a season is just
     * pushing that date out. Not destructive: no name-typed confirm.
     */
    setEndAt: operatorProcedure
      .input(z.object({ seasonId: z.string(), endAt: z.string().datetime() }))
      .output(z.object({ ok: z.literal(true), endAt: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const [season] = await ctx.db.select().from(seasons).where(eq(seasons.id, input.seasonId)).limit(1);
        if (!season) throw new TRPCError({ code: "NOT_FOUND", message: "No such season" });
        if (season.status !== "active") {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Season is ${season.status} — only active seasons can be rescheduled` });
        }
        const endAt = new Date(input.endAt);
        if (endAt.getTime() <= Date.now()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "endAt must be in the future (use End a season for an immediate end)" });
        }
        await ctx.db.update(seasons).set({ endAt }).where(eq(seasons.id, input.seasonId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "season.setEndAt",
          targetKind: "season",
          targetId: input.seasonId,
          before: { name: season.name, endAt: season.endAt?.toISOString() ?? null },
          after: { name: season.name, endAt: endAt.toISOString() },
        });
        return { ok: true as const, endAt: endAt.toISOString() };
      }),

    /**
     * DRY RUN (gap #21) — v1's pre-flight for the one action nothing undoes.
     * `season.end` settles corp banks, rolls every player up to lifetime,
     * dissolves corps, archives the galaxy and writes the ceremony; the only
     * guard on it was a name-typed confirm, which stops a MIS-CLICK but tells
     * an operator nothing about what is about to be swept.
     *
     * Reads only. Returns the blast radius, a check list, and `canProceed`
     * (false ⇔ at least one check FAILED — end would throw or do harm).
     */
    dryRunEnd: adminProcedure
      .input(z.object({ seasonId: z.string().optional(), galaxyId: z.string().optional() }))
      .query(async ({ ctx, input }) => {
        if (!input.seasonId && !input.galaxyId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Pass a seasonId or a galaxyId" });
        }
        const [season] = await ctx.db
          .select()
          .from(seasons)
          .where(input.seasonId ? eq(seasons.id, input.seasonId) : eq(seasons.galaxyId, input.galaxyId!))
          .orderBy(desc(seasons.createdAt))
          .limit(1);
        if (!season) throw new TRPCError({ code: "NOT_FOUND", message: "No such season" });
        const galaxyId = season.galaxyId;

        const checks: { name: string; status: "pass" | "warn" | "fail"; detail: string }[] = [];
        checks.push(
          season.status === "active"
            ? { name: "season status", status: "pass", detail: "active — the ceremony can run" }
            : { name: "season status", status: "fail", detail: `season is ${season.status}; end only runs on an active season` }
        );
        if (!galaxyId) {
          checks.push({ name: "galaxy", status: "fail", detail: "season has no galaxy — nothing to archive" });
        }

        const [galaxy] = galaxyId
          ? await ctx.db.select().from(galaxies).where(eq(galaxies.id, galaxyId)).limit(1)
          : [undefined];
        if (galaxyId) {
          checks.push(
            !galaxy
              ? { name: "galaxy", status: "fail", detail: `galaxy ${galaxyId} is missing` }
              : galaxy.status === "active"
                ? { name: "galaxy", status: "pass", detail: `${galaxy.name} (${galaxy.sectorCount} sectors) → archived` }
                : { name: "galaxy", status: "warn", detail: `galaxy is ${galaxy.status}, not active` }
          );
        }

        const count = async (q: Promise<{ n: number }[]>) => (await q)[0]?.n ?? 0;
        const zero = Promise.resolve([{ n: 0 }]);
        const [activePlayers, corpRows, planetsN, portsHeld, feedN, logN, summaryExists] = await Promise.all([
          galaxyId
            ? count(
                ctx.db
                  .select({ n: dsql<number>`count(*)::int` })
                  .from(players)
                  .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)))
              )
            : count(zero),
          galaxyId
            ? (async () => {
                const { corps } = await import("@bbs/db");
                return await ctx.db
                  .select({ id: corps.id, name: corps.name, bankCredits: corps.bankCredits })
                  .from(corps)
                  .where(eq(corps.galaxyId, galaxyId));
              })()
            : Promise.resolve([] as { id: string; name: string; bankCredits: number }[]),
          galaxyId
            ? count(
                ctx.db
                  .select({ n: dsql<number>`count(*)::int` })
                  .from(planets)
                  .where(and(eq(planets.galaxyId, galaxyId), isNotNull(planets.ownerPlayerId)))
              )
            : count(zero),
          galaxyId
            ? count(
                ctx.db
                  .select({ n: dsql<number>`count(*)::int` })
                  .from(ports)
                  .where(and(eq(ports.galaxyId, galaxyId), isNotNull(ports.ownerCorpId)))
              )
            : count(zero),
          galaxyId
            ? count(ctx.db.select({ n: dsql<number>`count(*)::int` }).from(outboxEvents).where(eq(outboxEvents.galaxyId, galaxyId)))
            : count(zero),
          galaxyId
            ? count(ctx.db.select({ n: dsql<number>`count(*)::int` }).from(gameLog).where(eq(gameLog.galaxyId, galaxyId)))
            : count(zero),
          (async () => {
            const { seasonSummaries } = await import("@bbs/db");
            const rows = await ctx.db.select({ id: seasonSummaries.seasonId }).from(seasonSummaries).where(eq(seasonSummaries.seasonId, season.id));
            return rows.length > 0;
          })(),
        ]);

        checks.push(
          activePlayers > 0
            ? { name: "captains", status: "pass", detail: `${activePlayers} active enrolment${activePlayers === 1 ? "" : "s"} roll up to lifetime stats` }
            : { name: "captains", status: "warn", detail: "nobody is enrolled — the ceremony will crown nobody" }
        );
        const bankTotal = corpRows.reduce((sum: number, c: { bankCredits: number }) => sum + c.bankCredits, 0);
        checks.push({
          name: "corp banks",
          status: bankTotal > 0 ? "warn" : "pass",
          detail:
            bankTotal > 0
              ? `${bankTotal.toLocaleString()} cr across ${corpRows.length} corp${corpRows.length === 1 ? "" : "s"} auto-distributes pro-rata to members`
              : `${corpRows.length} corp${corpRows.length === 1 ? "" : "s"} dissolve with empty banks`,
        });
        checks.push(
          summaryExists
            ? { name: "ceremony record", status: "fail", detail: "a season_summaries row already exists for this season" }
            : { name: "ceremony record", status: "pass", detail: "no summary yet — the ceremony will write one" }
        );
        const hoursUntilEnd = season.endAt ? (season.endAt.getTime() - Date.now()) / 3600_000 : null;
        checks.push(
          hoursUntilEnd === null
            ? { name: "planned end", status: "warn", detail: "open-ended season — ending it now is entirely manual" }
            : hoursUntilEnd > 0
              ? { name: "planned end", status: "warn", detail: `${Math.round(hoursUntilEnd)}h early — the planned end is ${season.endAt!.toISOString()}` }
              : { name: "planned end", status: "pass", detail: `planned end passed ${Math.abs(Math.round(hoursUntilEnd))}h ago` }
        );

        // Rough export weight, for the operator deciding whether to pull a
        // dataset first: players carry the fat rows (stats + standing +
        // inventory), the log is small-but-many.
        const estimatedExportSizeKB = Math.ceil((activePlayers * 2048 + logN * 200 + feedN * 300) / 1024);

        return {
          seasonId: season.id,
          seasonName: season.name,
          currentStatus: season.status,
          galaxyId,
          checks,
          impact: {
            activePlayers,
            corps: corpRows.length,
            corpBankCredits: bankTotal,
            ownedPlanets: planetsN,
            corpHeldPorts: portsHeld,
            feedEvents: feedN,
            logRows: logN,
            estimatedExportSizeKB,
          },
          timeline: {
            startAt: season.startAt?.toISOString() ?? null,
            plannedEndAt: season.endAt?.toISOString() ?? null,
            hoursUntilPlannedEnd: hoursUntilEnd === null ? null : Math.round(hoursUntilEnd),
          },
          canProceed: !checks.some((c) => c.status === "fail"),
        };
      }),

    /**
     * SEASON EXPORT (gap #21, owner-approved) — the downloadable per-season
     * dataset. v1 shipped a season's Firestore documents to Storage before it
     * deleted them; Postgres is the record now and the rows survive the
     * ceremony, so this is a QUERY that returns structured JSON the console
     * saves as a file. No GCS plumbing, deliberately: an operator who wants a
     * file gets one from the browser, and the archive of record stays the DB.
     *
     * Audited despite being a read — it is a bulk extraction of every
     * captain's numbers, and "who pulled the season dataset, when" is exactly
     * the sort of thing the audit trail exists to answer.
     */
    export: operatorProcedure
      .input(z.object({ seasonId: z.string().min(1) }))
      .query(async ({ ctx, input }) => {
        const [season] = await ctx.db.select().from(seasons).where(eq(seasons.id, input.seasonId)).limit(1);
        if (!season) throw new TRPCError({ code: "NOT_FOUND", message: "No such season" });
        const { corps, seasonSummaries } = await import("@bbs/db");
        const galaxyId = season.galaxyId;

        const [summaryRow] = await ctx.db.select().from(seasonSummaries).where(eq(seasonSummaries.seasonId, season.id)).limit(1);
        const playerRows = galaxyId
          ? await ctx.db
              .select({
                playerId: players.id,
                userId: players.userId,
                handle: players.handle,
                level: players.level,
                xp: players.xp,
                credits: players.credits,
                bankCredits: players.bankCredits,
                alignment: players.alignment,
                standing: players.standing,
                stats: players.stats,
                cosmetics: players.cosmetics,
                corpId: players.corpId,
                sectorNumber: players.sectorNumber,
                joinedAt: players.joinedAt,
                leftAt: players.leftAt,
              })
              .from(players)
              .where(eq(players.galaxyId, galaxyId))
              .orderBy(desc(players.xp))
          : [];
        const corpRows = galaxyId
          ? await ctx.db
              .select({
                id: corps.id,
                name: corps.name,
                alignment: corps.alignment,
                bankCredits: corps.bankCredits,
                leaderPlayerId: corps.leaderPlayerId,
              })
              .from(corps)
              .where(eq(corps.galaxyId, galaxyId))
          : [];
        const corpNameById = new Map(corpRows.map((c: (typeof corpRows)[number]) => [c.id, c.name]));

        const exportedAt = new Date();
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "season.export",
          targetKind: "season",
          targetId: season.id,
          after: { players: playerRows.length, corps: corpRows.length, exportedAt: exportedAt.toISOString() },
        });

        return {
          exportedAt: exportedAt.toISOString(),
          season: {
            id: season.id,
            name: season.name,
            galaxyId,
            status: season.status,
            startAt: season.startAt?.toISOString() ?? null,
            endAt: season.endAt?.toISOString() ?? null,
            maxPlayers: season.maxPlayers,
            createdBy: season.createdBy,
            createdAt: season.createdAt.toISOString(),
          },
          summary: summaryRow
            ? {
                headline: summaryRow.headline,
                categoryWinners: summaryRow.categoryWinners,
                topBoard: summaryRow.topBoard,
                war: summaryRow.war,
                playerCount: summaryRow.playerCount,
                endedAt: summaryRow.endedAt.toISOString(),
              }
            : null,
          totals: {
            players: playerRows.length,
            activePlayers: playerRows.filter((p: (typeof playerRows)[number]) => p.leftAt === null).length,
            corps: corpRows.length,
            credits: playerRows.reduce((sum: number, p: (typeof playerRows)[number]) => sum + p.credits + p.bankCredits, 0),
            xp: playerRows.reduce((sum: number, p: (typeof playerRows)[number]) => sum + p.xp, 0),
          },
          players: playerRows.map((p: (typeof playerRows)[number]) => ({
            ...p,
            corpName: p.corpId ? (corpNameById.get(p.corpId) ?? null) : null,
            joinedAt: p.joinedAt.toISOString(),
            leftAt: p.leftAt?.toISOString() ?? null,
          })),
          corps: corpRows,
        };
      }),
  }),

  /** Season ops: generation progress, stuck-generation resume, the NUKE. */
  worlds: router({
    /** Pass-by-pass progress — the wizard polls this while generating. */
    progress: adminProcedure
      .input(z.object({ galaxyId: z.string() }))
      .query(async ({ ctx, input }) => {
        const [galaxy] = await ctx.db
          .select({ status: galaxies.status, sectorCount: galaxies.sectorCount, name: galaxies.name })
          .from(galaxies)
          .where(eq(galaxies.id, input.galaxyId))
          .limit(1);
        if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });
        const ledger = await passLedger(ctx.db, input.galaxyId);
        const byPass = new Map(ledger.map((r) => [r.pass, r]));
        return {
          status: galaxy.status,
          name: galaxy.name,
          sectorCount: galaxy.sectorCount,
          passes: STANDARD_PASS_SEQUENCE.map((step) => {
            const row = byPass.get(step.pass);
            return {
              pass: step.pass,
              done: row?.status === "applied",
              rowCounts: (row?.rowCounts ?? null) as Record<string, number> | null,
              appliedAt: row?.appliedAt?.toISOString() ?? null,
            };
          }),
        };
      }),

    /** Re-run the passes the ledger is missing (a died create request leaves a clean prefix). */
    resume: operatorProcedure
      .input(z.object({ galaxyId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const { resumeGeneration } = await import("../repos/generation.js");
        const market = await getMarketCatalog(ctx.db, input.galaxyId);
        try {
          const result = await resumeGeneration(ctx.db, { galaxyId: input.galaxyId, market, createdBy: ctx.auth.uid });
          await audit(ctx.db, {
            actorUserId: ctx.auth.uid,
            action: "galaxy.resumeGeneration",
            targetKind: "galaxy",
            targetId: input.galaxyId,
            after: { ran: result.ran, status: result.status },
          });
          return result;
        } catch (err) {
          if (err instanceof GenerationError) throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
          throw err;
        }
      }),

    /**
     * NUKE — total removal, not archive. The galaxies cascade takes the
     * world + gameplay tables; the no-FK stragglers (outbox, beacons,
     * trading posts) and the season/summary rows go explicitly. Feedback
     * and lifetime awards survive by design (account-level). Console arms
     * this with a name-typed confirm.
     */
    nuke: ownerProcedure
      .input(z.object({ galaxyId: z.string(), confirmName: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const [galaxy] = await ctx.db.select().from(galaxies).where(eq(galaxies.id, input.galaxyId)).limit(1);
        if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });
        if (input.confirmName !== galaxy.name) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Confirmation name does not match the galaxy name" });
        }
        const [activePlayers] = await ctx.db
          .select({ n: dsql<number>`count(*)::int` })
          .from(players)
          .where(and(eq(players.galaxyId, input.galaxyId), isNull(players.leftAt)));
        await ctx.db.transaction(async (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => {
          const { navBeacons, tradingPosts, seasonSummaries } = await import("@bbs/db");
          await tx.delete(outboxEvents).where(eq(outboxEvents.galaxyId, input.galaxyId));
          await tx.delete(navBeacons).where(eq(navBeacons.galaxyId, input.galaxyId));
          await tx.delete(tradingPosts).where(eq(tradingPosts.galaxyId, input.galaxyId));
          await tx.delete(seasonSummaries).where(eq(seasonSummaries.galaxyId, input.galaxyId));
          await tx.delete(seasons).where(eq(seasons.galaxyId, input.galaxyId));
          await tx.delete(galaxies).where(eq(galaxies.id, input.galaxyId)); // cascades the rest
        });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "galaxy.nuke",
          targetKind: "galaxy",
          targetId: input.galaxyId,
          before: { name: galaxy.name, status: galaxy.status, sectorCount: galaxy.sectorCount, activePlayers: activePlayers?.n ?? 0 },
        });
        return { ok: true as const };
      }),
  }),

  /**
   * Sector inspector — see and manage everything in one sector. Reads are
   * raw rows; every mutation is targeted, validated against the sector's
   * galaxy, and audited (the S1.8 guardrail).
   */
  sectors: router({
    inspect: adminProcedure
      .input(z.object({ galaxyId: z.string(), sectorNumber: z.number().int().min(0) }))
      .query(async ({ ctx, input }) => {
        const { galaxyId, sectorNumber } = input;
        const [sector] = await ctx.db
          .select()
          .from(sectors)
          .where(and(eq(sectors.galaxyId, galaxyId), eq(sectors.number, sectorNumber)))
          .limit(1);
        if (!sector) throw new TRPCError({ code: "NOT_FOUND", message: `Sector ${sectorNumber} not found in ${galaxyId}` });

        const [links, sectorPorts, sectorPlanets, sectorNpcs, sectorDeployables, sectorStations, sectorLandmarks, holes, present] =
          await Promise.all([
            ctx.db.select().from(sectorLinks).where(and(eq(sectorLinks.galaxyId, galaxyId), eq(sectorLinks.fromSector, sectorNumber))),
            ctx.db.select().from(ports).where(and(eq(ports.galaxyId, galaxyId), eq(ports.sectorNumber, sectorNumber))),
            ctx.db.select().from(planets).where(and(eq(planets.galaxyId, galaxyId), eq(planets.sectorNumber, sectorNumber))),
            ctx.db.select().from(npcs).where(and(eq(npcs.galaxyId, galaxyId), eq(npcs.sectorNumber, sectorNumber), eq(npcs.alive, true))),
            ctx.db.select().from(deployables).where(and(eq(deployables.galaxyId, galaxyId), eq(deployables.sectorNumber, sectorNumber))),
            ctx.db.select().from(stations).where(and(eq(stations.galaxyId, galaxyId), eq(stations.sectorNumber, sectorNumber))),
            ctx.db.select().from(landmarks).where(and(eq(landmarks.galaxyId, galaxyId), eq(landmarks.sectorNumber, sectorNumber))),
            ctx.db
              .select()
              .from(wormholes)
              .where(and(eq(wormholes.galaxyId, galaxyId), dsql`(${wormholes.fromSector} = ${sectorNumber} or ${wormholes.toSector} = ${sectorNumber})`)),
            ctx.db
              .select({ id: players.id, handle: players.handle, level: players.level, credits: players.credits, turns: players.turns, corpId: players.corpId })
              .from(players)
              .where(and(eq(players.galaxyId, galaxyId), eq(players.sectorNumber, sectorNumber), isNull(players.leftAt))),
          ]);
        const stock = sectorPorts.length
          ? await ctx.db
              .select()
              .from(portStock)
              .where(inArray(portStock.portId, sectorPorts.map((p: (typeof sectorPorts)[number]) => p.id)))
          : [];
        return {
          sector: { number: sector.number, region: sector.region, territory: sector.territory, safeZone: sector.safeZone, gridX: sector.gridX, gridY: sector.gridY, playerName: sector.playerName },
          neighbors: links.map((l: (typeof links)[number]) => l.toSector),
          ports: sectorPorts.map((p: (typeof sectorPorts)[number]) => ({
            id: p.id,
            name: p.name,
            archetype: p.archetype,
            destroyed: p.destroyed,
            ownerCorpId: p.ownerCorpId,
            garrison: p.garrison,
            garrisonShields: p.garrisonShields,
            services: p.services,
            stock: stock
              .filter((s: (typeof stock)[number]) => s.portId === p.id)
              .map((s: (typeof stock)[number]) => ({ commodity: s.commodity, sells: s.sells, stock: s.stock, maxStock: s.maxStock, anchorBuy: s.anchorBuy, anchorSell: s.anchorSell })),
          })),
          planets: sectorPlanets.map((p: (typeof sectorPlanets)[number]) => ({
            id: p.id,
            name: p.name,
            planetType: p.planetType,
            ownerPlayerId: p.ownerPlayerId,
            population: p.population,
            garrison: p.garrison,
            isStarbase: p.isStarbase,
            structures: p.structures,
          })),
          npcs: sectorNpcs.map((n: (typeof sectorNpcs)[number]) => ({ id: n.id, name: n.name, npcType: n.npcType, tier: n.tier, stats: n.stats, bounty: n.bounty })),
          deployables: sectorDeployables.map((d: (typeof sectorDeployables)[number]) => ({ id: d.id, kind: d.kind, quantity: d.quantity, ownerPlayerId: d.ownerPlayerId, expiresAt: d.expiresAt?.toISOString() ?? null })),
          stations: sectorStations.map((s: (typeof sectorStations)[number]) => ({ id: s.id, stationType: s.stationType, level: s.level, shields: s.shields })),
          landmarks: sectorLandmarks.map((l: (typeof sectorLandmarks)[number]) => ({ id: l.id, name: l.name })),
          wormholes: holes.map((w: (typeof holes)[number]) => ({ id: w.id, fromSector: w.fromSector, toSector: w.toSector, bidirectional: w.bidirectional })),
          players: present,
        };
      }),

    updateSector: operatorProcedure
      .input(
        z.object({
          galaxyId: z.string(),
          sectorNumber: z.number().int().min(0),
          patch: z.object({ safeZone: z.boolean().optional(), territory: z.enum(["federation", "pirate", "unincorporated"]).optional() }),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db
          .select()
          .from(sectors)
          .where(and(eq(sectors.galaxyId, input.galaxyId), eq(sectors.number, input.sectorNumber)))
          .limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "Sector not found" });
        await ctx.db
          .update(sectors)
          .set(input.patch)
          .where(and(eq(sectors.galaxyId, input.galaxyId), eq(sectors.number, input.sectorNumber)));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "sector.update",
          targetKind: "sector",
          targetId: `${input.galaxyId}#${input.sectorNumber}`,
          before: { safeZone: before.safeZone, territory: before.territory },
          after: input.patch,
        });
        return { ok: true };
      }),

    /**
     * Season-insignia backstop: strip a player-bestowed sector name (the
     * cartographers_mark stays spent — the naming right was exercised).
     */
    clearSectorName: moderatorProcedure
      .input(z.object({ galaxyId: z.string(), sectorNumber: z.number().int().min(0) }))
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db
          .select()
          .from(sectors)
          .where(and(eq(sectors.galaxyId, input.galaxyId), eq(sectors.number, input.sectorNumber)))
          .limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "Sector not found" });
        if (!before.playerName) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Sector carries no player name" });
        await ctx.db
          .update(sectors)
          .set({ playerName: null, namedByPlayerId: null })
          .where(and(eq(sectors.galaxyId, input.galaxyId), eq(sectors.number, input.sectorNumber)));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "sector.clearName",
          targetKind: "sector",
          targetId: `${input.galaxyId}#${input.sectorNumber}`,
          before: { playerName: before.playerName, namedByPlayerId: before.namedByPlayerId },
          after: { playerName: null },
        });
        return { ok: true as const };
      }),

    updatePort: operatorProcedure
      .input(
        z.object({
          portId: z.string().uuid(),
          patch: z.object({
            name: z.string().min(1).max(64).optional(),
            destroyed: z.boolean().optional(),
            clearOwner: z.boolean().optional(),
            garrison: z.number().int().min(0).max(1_000_000).optional(),
            garrisonShields: z.number().int().min(0).max(1_000_000).optional(),
          }),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db.select().from(ports).where(eq(ports.id, input.portId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "Port not found" });
        const { clearOwner, ...rest } = input.patch;
        const set: Record<string, unknown> = { ...rest };
        if (clearOwner) {
          set.ownerCorpId = null;
          set.capturedAt = null;
          // The hold provenance goes with the hold (audit_log keeps the act).
          set.capturedByPlayerId = null;
          set.capturedByHandle = null;
          set.ownerCorpName = null;
        }
        // Restoring a destroyed port also clears its respawn timer.
        if (rest.destroyed === false) set.respawnAt = null;
        if (Object.keys(set).length === 0) return { ok: true };
        await ctx.db.update(ports).set(set).where(eq(ports.id, input.portId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "sector.port.update",
          targetKind: "port",
          targetId: input.portId,
          before: { name: before.name, destroyed: before.destroyed, ownerCorpId: before.ownerCorpId, garrison: before.garrison, garrisonShields: before.garrisonShields },
          after: set,
        });
        return { ok: true };
      }),

    setPortStock: operatorProcedure
      .input(z.object({ portId: z.string().uuid(), commodity: z.string().min(1).max(32), stock: z.number().int().min(0) }))
      .mutation(async ({ ctx, input }) => {
        const [row] = await ctx.db
          .select()
          .from(portStock)
          .where(and(eq(portStock.portId, input.portId), eq(portStock.commodity, input.commodity)))
          .limit(1);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "That port does not trade that commodity" });
        const next = Math.min(input.stock, row.maxStock);
        await ctx.db
          .update(portStock)
          .set({ stock: next })
          .where(and(eq(portStock.portId, input.portId), eq(portStock.commodity, input.commodity)));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "sector.port.setStock",
          targetKind: "port",
          targetId: input.portId,
          before: { commodity: input.commodity, stock: row.stock },
          after: { commodity: input.commodity, stock: next },
        });
        return { ok: true, stock: next };
      }),

    spawnNpc: operatorProcedure
      .input(
        z.object({
          galaxyId: z.string(),
          sectorNumber: z.number().int().min(0),
          npcType: z.enum(["PIRATE", "TRADER", "PATROL"]),
          tier: z.number().int().min(1).max(5),
          name: z.string().min(1).max(64).optional(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const [sector] = await ctx.db
          .select({ number: sectors.number })
          .from(sectors)
          .where(and(eq(sectors.galaxyId, input.galaxyId), eq(sectors.number, input.sectorNumber)))
          .limit(1);
        if (!sector) throw new TRPCError({ code: "NOT_FOUND", message: "Sector not found" });
        const t = input.tier;
        const [npc] = await ctx.db
          .insert(npcs)
          .values({
            galaxyId: input.galaxyId,
            sectorNumber: input.sectorNumber,
            npcType: input.npcType,
            tier: t,
            name: input.name ?? `${input.npcType.charAt(0)}${input.npcType.slice(1).toLowerCase()} T${t}`,
            // Same order of magnitude as npc_tables tiers — admin spawns are
            // for testing/eventing, not balance-critical.
            stats: { fighters: t * 60, shields: t * 60, torps: t * 6 },
          })
          .returning();
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "sector.npc.spawn",
          targetKind: "npc",
          targetId: npc!.id,
          after: { galaxyId: input.galaxyId, sectorNumber: input.sectorNumber, npcType: input.npcType, tier: t },
        });
        return { id: npc!.id, name: npc!.name };
      }),

    removeNpc: operatorProcedure
      .input(z.object({ npcId: z.string().uuid() }))
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db.select().from(npcs).where(eq(npcs.id, input.npcId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "NPC not found" });
        await ctx.db.delete(npcs).where(eq(npcs.id, input.npcId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "sector.npc.remove",
          targetKind: "npc",
          targetId: input.npcId,
          before: { name: before.name, npcType: before.npcType, tier: before.tier, sectorNumber: before.sectorNumber },
        });
        return { ok: true };
      }),

    clearDeployables: operatorProcedure
      .input(z.object({ galaxyId: z.string(), sectorNumber: z.number().int().min(0), kind: z.string().min(1).max(32).optional() }))
      .mutation(async ({ ctx, input }) => {
        const where = input.kind
          ? and(eq(deployables.galaxyId, input.galaxyId), eq(deployables.sectorNumber, input.sectorNumber), eq(deployables.kind, input.kind))
          : and(eq(deployables.galaxyId, input.galaxyId), eq(deployables.sectorNumber, input.sectorNumber));
        const removed = await ctx.db.delete(deployables).where(where).returning({ id: deployables.id, kind: deployables.kind, quantity: deployables.quantity });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "sector.deployables.clear",
          targetKind: "sector",
          targetId: `${input.galaxyId}#${input.sectorNumber}`,
          before: { removed: removed.length, kind: input.kind ?? "all" },
        });
        return { removed: removed.length };
      }),

    movePlayer: operatorProcedure
      .input(z.object({ playerId: z.string().uuid(), toSector: z.number().int().min(0) }))
      .mutation(async ({ ctx, input }) => {
        const [player] = await ctx.db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
        if (!player || player.leftAt) throw new TRPCError({ code: "NOT_FOUND", message: "Active player not found" });
        const [target] = await ctx.db
          .select({ number: sectors.number })
          .from(sectors)
          .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, input.toSector)))
          .limit(1);
        if (!target) throw new TRPCError({ code: "NOT_FOUND", message: `Sector ${input.toSector} does not exist in that galaxy` });
        await ctx.db.update(players).set({ sectorNumber: input.toSector }).where(eq(players.id, input.playerId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "sector.player.move",
          targetKind: "player",
          targetId: input.playerId,
          before: { sectorNumber: player.sectorNumber },
          after: { sectorNumber: input.toSector },
        });
        return { ok: true };
      }),
  }),

  /**
   * Game logs — the append-only record of every player mutation (written by
   * the playerProcedure middleware). Query by any dimension: player, target
   * (port/planet/corp/...), sector, action. `stats` aggregates per-player
   * action counts — the same substrate end-of-season stats build on.
   */
  logs: router({
    query: adminProcedure
      .input(
        z.object({
          galaxyId: z.string().optional(),
          playerId: z.string().uuid().optional(),
          userId: z.string().optional(),
          sectorNumber: z.number().int().min(0).optional(),
          targetKind: z.string().optional(),
          targetId: z.string().optional(),
          actionPrefix: z.string().max(64).optional(),
          /** #497: game_log.client prefix — `undeclared:`, `android/2.11`, `malformed:`, … */
          clientPrefix: z.string().max(96).optional(),
          beforeId: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(200).default(100),
        })
      )
      .query(async ({ ctx, input }) => {
        const conds = [
          input.galaxyId ? eq(gameLog.galaxyId, input.galaxyId) : undefined,
          input.playerId ? eq(gameLog.playerId, input.playerId) : undefined,
          input.userId ? eq(gameLog.userId, input.userId) : undefined,
          input.sectorNumber !== undefined ? eq(gameLog.sectorNumber, input.sectorNumber) : undefined,
          input.targetKind ? eq(gameLog.targetKind, input.targetKind) : undefined,
          input.targetId ? eq(gameLog.targetId, input.targetId) : undefined,
          input.actionPrefix ? dsql`${gameLog.action} like ${input.actionPrefix.replaceAll("%", "") + "%"}` : undefined,
          input.clientPrefix ? dsql`${gameLog.client} like ${input.clientPrefix.replaceAll("%", "") + "%"}` : undefined,
          input.beforeId ? dsql`${gameLog.id} < ${input.beforeId}` : undefined,
        ].filter(Boolean);
        const rows = await ctx.db
          .select({
            id: gameLog.id,
            at: gameLog.at,
            userId: gameLog.userId,
            playerId: gameLog.playerId,
            handle: players.handle,
            galaxyId: gameLog.galaxyId,
            sectorNumber: gameLog.sectorNumber,
            action: gameLog.action,
            targetKind: gameLog.targetKind,
            targetId: gameLog.targetId,
            details: gameLog.details,
            client: gameLog.client,
          })
          .from(gameLog)
          .leftJoin(players, eq(players.id, gameLog.playerId))
          .where(conds.length ? and(...(conds as [ReturnType<typeof eq>])) : undefined)
          .orderBy(desc(gameLog.id))
          .limit(input.limit);
        return rows.map((r: (typeof rows)[number]) => ({ ...r, at: r.at.toISOString() }));
      }),

    /** Action counts — per galaxy, optionally per player. End-game stats eat this. */
    stats: adminProcedure
      .input(z.object({ galaxyId: z.string(), playerId: z.string().uuid().optional() }))
      .query(async ({ ctx, input }) => {
        const conds = [eq(gameLog.galaxyId, input.galaxyId), input.playerId ? eq(gameLog.playerId, input.playerId) : undefined].filter(Boolean);
        const rows = await ctx.db
          .select({ action: gameLog.action, count: dsql<number>`count(*)::int` })
          .from(gameLog)
          .where(and(...(conds as [ReturnType<typeof eq>])))
          .groupBy(gameLog.action)
          .orderBy(desc(dsql`count(*)`));
        return rows;
      }),
  }),

  /**
   * Retention & outcomes (#333) — read-only season telemetry: who stays, which
   * systems get used at all, and what NPC contacts turn into. Viewer-readable
   * like every other report. Query bodies live in repos/telemetryReports.ts.
   */
  telemetry: router({
    retention: adminProcedure
      .input(z.object({ galaxyId: z.string() }))
      .query(({ ctx, input }) => retentionCohorts(ctx.db, input.galaxyId)),
    outcomes: adminProcedure
      .input(z.object({ galaxyId: z.string() }))
      .query(({ ctx, input }) => investmentOutcomes(ctx.db, input.galaxyId)),
    encounters: adminProcedure
      .input(z.object({ galaxyId: z.string(), days: z.number().int().min(1).max(90).default(14) }))
      .query(({ ctx, input }) => encounterOutcomes(ctx.db, input.galaxyId, input.days)),
    /**
     * First-session funnel (#427): join → first trade → profitable sell → L2
     * → L3 → came back another day, plus where the L1–3 quitters stopped.
     * `joinedSince` scopes it to a post-release cohort for the re-measure.
     */
    firstSession: adminProcedure
      .input(z.object({ galaxyId: z.string(), joinedSince: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish() }))
      .query(({ ctx, input }) => firstSessionFunnel(ctx.db, input.galaxyId, { joinedSince: input.joinedSince ?? null })),
  }),

  /** Player feedback: read what players wrote in-game, respond by mail. */
  feedback: router({
    list: adminProcedure
      .input(z.object({ status: z.enum(["new", "responded", "archived"]).default("new"), limit: z.number().int().min(1).max(200).default(50) }).optional())
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select()
          .from(feedback)
          .where(eq(feedback.status, input?.status ?? "new"))
          .orderBy(desc(feedback.createdAt))
          .limit(input?.limit ?? 50);
        return rows.map((f: (typeof rows)[number]) => ({
          id: f.id,
          userId: f.userId,
          handle: f.handle,
          galaxyId: f.galaxyId,
          body: f.body,
          platform: f.platform,
          appVersion: f.appVersion,
          status: f.status,
          respondedBy: f.respondedBy,
          at: f.createdAt.toISOString(),
        }));
      }),

    respond: moderatorProcedure
      .input(z.object({ feedbackId: z.string().uuid(), subject: z.string().trim().min(1).max(120).default("Re: your feedback"), body: z.string().trim().min(1).max(4000) }))
      .mutation(async ({ ctx, input }) => {
        const [item] = await ctx.db.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1);
        if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "Feedback not found" });
        await ctx.db.insert(adminMail).values({
          toUserId: item.userId,
          subject: input.subject,
          body: input.body,
          sentBy: ctx.auth.uid,
          feedbackId: item.id,
        });
        await ctx.db.update(feedback).set({ status: "responded", respondedBy: ctx.auth.uid, respondedAt: dsql`now()` }).where(eq(feedback.id, item.id));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "feedback.respond",
          targetKind: "feedback",
          targetId: item.id,
          after: { toUserId: item.userId, subject: input.subject },
        });
        return { ok: true as const };
      }),

    setStatus: moderatorProcedure
      .input(z.object({ feedbackId: z.string().uuid(), status: z.enum(["new", "responded", "archived"]) }))
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "Feedback not found" });
        await ctx.db.update(feedback).set({ status: input.status }).where(eq(feedback.id, input.feedbackId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "feedback.setStatus",
          targetKind: "feedback",
          targetId: input.feedbackId,
          before: { status: before.status },
          after: { status: input.status },
        });
        return { ok: true as const };
      }),
  }),

  /** Admin mail: message players (direct / galaxy / everyone) w/ read receipts. */
  mail: router({
    send: moderatorProcedure
      .input(
        z.object({
          subject: z.string().trim().min(1).max(120),
          body: z.string().trim().min(1).max(4000),
          /** Exactly one audience: a user, a galaxy's active players, or everyone. */
          toUserId: z.string().optional(),
          galaxyId: z.string().optional(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        let recipients: string[];
        if (input.toUserId) {
          recipients = [input.toUserId];
        } else if (input.galaxyId) {
          const rows = await ctx.db
            .select({ userId: players.userId })
            .from(players)
            .where(and(eq(players.galaxyId, input.galaxyId), isNull(players.leftAt)));
          recipients = rows.map((r: (typeof rows)[number]) => r.userId);
        } else {
          const { users } = await import("@bbs/db");
          const rows = await ctx.db.select({ id: users.id }).from(users);
          recipients = rows.map((r: (typeof rows)[number]) => r.id);
        }
        if (recipients.length === 0) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No recipients match that audience" });
        const broadcastKey = recipients.length > 1 ? crypto.randomUUID() : null;
        await ctx.db.insert(adminMail).values(
          recipients.map((toUserId) => ({ toUserId, subject: input.subject, body: input.body, sentBy: ctx.auth.uid, broadcastKey }))
        );
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "mail.send",
          targetKind: input.toUserId ? "user" : input.galaxyId ? "galaxy" : "all-users",
          targetId: input.toUserId ?? input.galaxyId ?? "*",
          after: { subject: input.subject, recipients: recipients.length, broadcastKey },
        });
        return { sent: recipients.length };
      }),

    /** Sent mail w/ read receipts — blasts collapse to one row w/ read counts. */
    sent: adminProcedure
      .input(z.object({ limit: z.number().int().min(1).max(200).default(50) }).optional())
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select({
            key: dsql<string>`coalesce(${adminMail.broadcastKey}::text, ${adminMail.id}::text)`,
            subject: dsql<string>`min(${adminMail.subject})`,
            body: dsql<string>`min(${adminMail.body})`,
            sentBy: dsql<string>`min(${adminMail.sentBy})`,
            at: dsql<string>`min(${adminMail.createdAt})::text`,
            recipients: dsql<number>`count(*)::int`,
            reads: dsql<number>`count(${adminMail.readAt})::int`,
            deletes: dsql<number>`count(${adminMail.deletedAt})::int`,
            feedbackReply: dsql<boolean>`bool_or(${adminMail.feedbackId} is not null)`,
          })
          .from(adminMail)
          .groupBy(dsql`coalesce(${adminMail.broadcastKey}::text, ${adminMail.id}::text)`)
          .orderBy(desc(dsql`min(${adminMail.createdAt})`))
          .limit(input?.limit ?? 50);
        return rows;
      }),
  }),

  /** Feed management: review/filter/delete feed posts + admin announcements. */
  feed: router({
    list: adminProcedure
      .input(
        z.object({
          galaxyId: z.string().optional(),
          eventType: z.string().optional(),
          /** Per-player lane (v1 parity): only this player's private rows. */
          playerId: z.string().uuid().optional(),
          /** Date window, inclusive at both ends (v1's startMs/endMs). */
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
          publicOnly: z.boolean().default(false),
          beforeId: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(200).default(100),
        })
      )
      .query(async ({ ctx, input }) => {
        // `beforeId` is PAGINATION, not a filter — the total must count the
        // whole match set or the bulk-delete preview would shrink with every
        // "older →" click.
        const filters = feedFilterConditions(input);
        const conds = [...filters, input.beforeId ? dsql`${outboxEvents.id} < ${input.beforeId}` : undefined].filter(Boolean);
        const [rows, [totals]] = await Promise.all([
          ctx.db
            .select()
            .from(outboxEvents)
            .where(conds.length ? and(...(conds as [ReturnType<typeof eq>])) : undefined)
            .orderBy(desc(outboxEvents.id))
            .limit(input.limit),
          ctx.db
            .select({ n: dsql<number>`count(*)::int` })
            .from(outboxEvents)
            .where(filters.length ? and(...(filters as [ReturnType<typeof eq>])) : undefined),
        ]);
        const pinnedIds = rows.length
          ? new Set(
              (
                await ctx.db
                  .select({ eventId: feedPins.eventId })
                  .from(feedPins)
                  .where(inArray(feedPins.eventId, rows.map((r: (typeof rows)[number]) => r.id)))
              ).map((p: { eventId: number }) => p.eventId)
            )
          : new Set<number>();
        return {
          total: totals?.n ?? 0,
          rows: rows.map((r: (typeof rows)[number]) => ({
            id: r.id,
            galaxyId: r.galaxyId,
            eventType: r.eventType,
            playerId: r.playerId,
            private: r.playerId !== null,
            pinned: pinnedIds.has(r.id),
            payload: r.payload,
            at: r.createdAt.toISOString(),
          })),
        };
      }),

    /**
     * BULK MODERATION (gap #20) — v1's filtered delete with a dry-run count,
     * on the outbox substrate. One spam burst is one call, not one click per
     * row.
     *
     * Two guards, both from v1 and both kept:
     *   • `dryRun` (the default) never deletes — it answers "how many?".
     *   • the real call needs `confirmGalaxyName` typed to match, and a
     *     filterless call (galaxy-wide wipe) additionally needs `confirmAll`.
     *
     * Deletes run in capped batches so one call can't hold a transaction
     * open over a million rows; `capped: true` means "call me again".
     * Pending moderation reports against a deleted announcement resolve in
     * the same transaction — a case must never point at a row that's gone.
     */
    deleteBulk: operatorProcedure
      .input(
        z.object({
          galaxyId: z.string(),
          eventType: z.string().optional(),
          playerId: z.string().uuid().optional(),
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
          publicOnly: z.boolean().default(false),
          dryRun: z.boolean().default(true),
          confirmGalaxyName: z.string().optional(),
          confirmAll: z.boolean().default(false),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const [galaxy] = await ctx.db.select().from(galaxies).where(eq(galaxies.id, input.galaxyId)).limit(1);
        if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });
        const filters = feedFilterConditions(input);
        const narrowed = !!(input.eventType || input.playerId || input.from || input.to || input.publicOnly);

        if (input.dryRun) {
          const [row] = await ctx.db
            .select({ n: dsql<number>`count(*)::int` })
            .from(outboxEvents)
            .where(and(...(filters as [ReturnType<typeof eq>])));
          return { dryRun: true as const, matchCount: row?.n ?? 0, deleted: 0, capped: false, reportsResolved: 0 };
        }

        if (input.confirmGalaxyName !== galaxy.name) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Confirmation name does not match the galaxy name" });
        }
        if (!narrowed && !input.confirmAll) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Refusing to delete an entire galaxy's feed without confirmAll",
          });
        }

        let deleted = 0;
        let reportsResolved = 0;
        let capped = false;
        const deletedIds: number[] = [];
        for (;;) {
          const batch = await ctx.db
            .select({ id: outboxEvents.id })
            .from(outboxEvents)
            .where(and(...(filters as [ReturnType<typeof eq>])))
            .orderBy(desc(outboxEvents.id))
            .limit(FEED_BULK_BATCH);
          if (batch.length === 0) break;
          const ids = batch.map((r: { id: number }) => r.id);
          const resolved = await ctx.db.transaction(async (tx: typeof ctx.db) => {
            const cases = await tx
              .update(moderationReports)
              .set({
                status: "resolved",
                resolution: "post removed in a bulk feed cleanup",
                resolvedBy: ctx.auth.uid,
                resolvedAt: new Date(),
              })
              .where(and(inArray(moderationReports.outboxEventId, ids), eq(moderationReports.status, "pending")))
              .returning({ id: moderationReports.id });
            await tx.delete(outboxEvents).where(inArray(outboxEvents.id, ids)); // feed_pins cascades
            return cases.length;
          });
          deleted += ids.length;
          reportsResolved += resolved;
          deletedIds.push(...ids);
          if (ids.length < FEED_BULK_BATCH) break;
          if (deleted >= FEED_BULK_MAX_PER_CALL) {
            capped = true;
            break;
          }
        }

        if (deletedIds.length > 0) await notifyFeedItemsDeleted(ctx.db, { galaxyId: input.galaxyId, eventIds: deletedIds });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "feed.deleteBulk",
          targetKind: "galaxy",
          targetId: input.galaxyId,
          before: {
            filter: {
              eventType: input.eventType ?? null,
              playerId: input.playerId ?? null,
              from: input.from ?? null,
              to: input.to ?? null,
              publicOnly: input.publicOnly,
              confirmAll: input.confirmAll,
            },
          },
          after: { deleted, reportsResolved, capped },
        });
        return { dryRun: false as const, matchCount: deleted, deleted, capped, reportsResolved };
      }),

    /** The pin board for one galaxy — at most MAX_PINNED_FEED_ITEMS rows. */
    pins: adminProcedure
      .input(z.object({ galaxyId: z.string() }))
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select({
            eventId: feedPins.eventId,
            pinnedBy: feedPins.pinnedBy,
            note: feedPins.note,
            pinnedAt: feedPins.pinnedAt,
            eventType: outboxEvents.eventType,
            payload: outboxEvents.payload,
            at: outboxEvents.createdAt,
          })
          .from(feedPins)
          .innerJoin(outboxEvents, eq(outboxEvents.id, feedPins.eventId))
          .where(eq(feedPins.galaxyId, input.galaxyId))
          .orderBy(desc(feedPins.pinnedAt));
        return {
          max: MAX_PINNED_FEED_ITEMS,
          pins: rows.map((r: (typeof rows)[number]) => ({
            ...r,
            pinnedAt: r.pinnedAt.toISOString(),
            at: r.at.toISOString(),
          })),
        };
      }),

    /**
     * Pin a post to the top of a galaxy's feed (gap #23).
     *
     * Two rules the client can't enforce and v1 learned the hard way:
     *   • PUBLIC rows only — pinning someone's private combat report would
     *     hold a notice at the top of a feed nobody else can see.
     *   • FEED_EVENT_TYPES only — the outbox is the engine bus, and pinning
     *     a PlayerMoved would pin something the feed never renders.
     */
    pin: moderatorProcedure
      .input(z.object({ eventId: z.number().int().positive(), note: z.string().trim().max(200).optional() }))
      .mutation(async ({ ctx, input }) => {
        const [event] = await ctx.db.select().from(outboxEvents).where(eq(outboxEvents.id, input.eventId)).limit(1);
        if (!event) throw new TRPCError({ code: "NOT_FOUND", message: "Feed post not found" });
        if (!event.galaxyId) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "That post belongs to no galaxy" });
        if (event.playerId !== null) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Private posts cannot be pinned — only the one player would see it" });
        }
        if (!(FEED_EVENT_TYPES as readonly string[]).includes(event.eventType)) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `${event.eventType} never renders in the feed — pinning it would show nothing` });
        }
        const galaxyId = event.galaxyId;
        const pinned = await ctx.db.transaction(async (tx: typeof ctx.db) => {
          const held = await tx.select({ eventId: feedPins.eventId }).from(feedPins).where(eq(feedPins.galaxyId, galaxyId));
          if (held.some((p: { eventId: number }) => p.eventId === input.eventId)) return { already: true as const, count: held.length };
          if (held.length >= MAX_PINNED_FEED_ITEMS) return { full: true as const, count: held.length };
          await tx.insert(feedPins).values({
            eventId: input.eventId,
            galaxyId,
            pinnedBy: ctx.auth.uid,
            ...(input.note ? { note: input.note } : {}),
          });
          return { ok: true as const, count: held.length + 1 };
        });
        if ("full" in pinned) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Only ${MAX_PINNED_FEED_ITEMS} posts can be pinned at once — unpin one first`,
          });
        }
        if ("already" in pinned) return { pinned: true as const, alreadyPinned: true, pinnedCount: pinned.count };
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "feed.pin",
          targetKind: "outbox_event",
          targetId: String(input.eventId),
          after: { galaxyId, eventType: event.eventType, note: input.note ?? null, pinnedCount: pinned.count },
        });
        return { pinned: true as const, alreadyPinned: false, pinnedCount: pinned.count };
      }),

    unpin: moderatorProcedure
      .input(z.object({ eventId: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db.select().from(feedPins).where(eq(feedPins.eventId, input.eventId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "That post is not pinned" });
        await ctx.db.delete(feedPins).where(eq(feedPins.eventId, input.eventId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "feed.unpin",
          targetKind: "outbox_event",
          targetId: String(input.eventId),
          before: { galaxyId: before.galaxyId, pinnedBy: before.pinnedBy, pinnedAt: before.pinnedAt.toISOString() },
        });
        return { unpinned: true as const };
      }),

    delete: moderatorProcedure
      .input(z.object({ eventId: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db.select().from(outboxEvents).where(eq(outboxEvents.id, input.eventId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "Feed post not found" });
        await ctx.db.delete(outboxEvents).where(eq(outboxEvents.id, input.eventId));
        await notifyFeedItemsDeleted(ctx.db, { galaxyId: before.galaxyId, eventIds: [input.eventId] });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "feed.delete",
          targetKind: "outbox_event",
          targetId: String(input.eventId),
          before: { eventType: before.eventType, galaxyId: before.galaxyId, payload: before.payload },
        });
        return { ok: true as const };
      }),

    post: operatorProcedure
      .input(z.object({ galaxyId: z.string(), title: z.string().trim().min(1).max(120), body: z.string().trim().max(1000).default("") }))
      .mutation(async ({ ctx, input }) => {
        const [row] = await ctx.db
          .insert(outboxEvents)
          .values({ galaxyId: input.galaxyId, eventType: "AdminAnnouncement", payload: { title: input.title, body: input.body } })
          .returning({ id: outboxEvents.id });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "feed.post",
          targetKind: "galaxy",
          targetId: input.galaxyId,
          after: { eventId: row!.id, title: input.title },
        });
        return { eventId: row!.id };
      }),

    // feed.versionUpdate is retired: version announcements live on the Broadcast
    // desk as toast broadcasts, composed via admin.broadcast.send. Historical
    // VersionUpdate events still render in feeds; nothing mints new ones.

    /**
     * Reported PLAYER announcements — the review surface for the report
     * button in the feed. One row per reported POST (not per report), with
     * the reporter count, the reasons, and the author, so the operator can
     * take the post down here and the account over on Bans.
     *
     * Rows are joined off the frozen snapshot, never the outbox payload:
     * the queue must still name the author after the post is deleted.
     */
    reportedAnnouncements: adminProcedure
      .input(
        z
          .object({
            status: z.enum(["pending", "resolved"]).default("pending"),
            galaxyId: z.string().optional(),
            limit: z.number().int().min(1).max(200).default(50),
          })
          .optional()
      )
      .query(async ({ ctx, input }) => {
        const status = input?.status ?? "pending";
        const conds = [
          eq(moderationReports.kind, "player_announcement"),
          eq(moderationReports.status, status),
          isNotNull(moderationReports.outboxEventId),
          input?.galaxyId ? eq(moderationReports.galaxyId, input.galaxyId) : undefined,
        ].filter(Boolean);
        const rows = await ctx.db
          .select()
          .from(moderationReports)
          .where(and(...(conds as [ReturnType<typeof eq>])))
          .orderBy(desc(moderationReports.id))
          .limit(1000);

        type Row = (typeof rows)[number];
        interface Grouped {
          eventId: number;
          galaxyId: string;
          authorPlayerId: string | null;
          authorHandle: string | null;
          body: string | null;
          postedAt: string | null;
          reportCount: number;
          reportIds: number[];
          reasons: { reportId: number; reason: string; at: string }[];
          lastReportedAt: string;
        }
        const byEvent = new Map<number, Grouped>();
        for (const r of rows as Row[]) {
          const snap = (r.snapshot ?? {}) as { handle?: string | null; playerId?: string | null; body?: string | null; at?: string | null };
          const eventId = r.outboxEventId!;
          const entry: Grouped = byEvent.get(eventId) ?? {
            eventId,
            galaxyId: r.galaxyId,
            authorPlayerId: snap.playerId ?? null,
            authorHandle: snap.handle ?? null,
            body: snap.body ?? null,
            postedAt: snap.at ?? null,
            reportCount: 0,
            reportIds: [],
            reasons: [],
            lastReportedAt: r.createdAt.toISOString(),
          };
          entry.reportCount += 1;
          entry.reportIds.push(r.id);
          entry.reasons.push({ reportId: r.id, reason: r.reason, at: r.createdAt.toISOString() });
          byEvent.set(eventId, entry);
        }

        const grouped = [...byEvent.values()].sort((a, b) => b.reportCount - a.reportCount || b.eventId - a.eventId);
        const page = grouped.slice(0, input?.limit ?? 50);
        // Is the post still up? A deleted announcement leaves the case open
        // but the row gone — the operator needs to see which it is.
        const live = page.length
          ? await ctx.db
              .select({ id: outboxEvents.id })
              .from(outboxEvents)
              .where(inArray(outboxEvents.id, page.map((p) => p.eventId)))
          : [];
        const liveIds = new Set(live.map((r: (typeof live)[number]) => r.id));
        return page.map((p) => ({ ...p, stillPosted: liveIds.has(p.eventId) }));
      }),

    /**
     * Take a player announcement down. Deletes the outbox row (so it leaves
     * every feed hydrate) and resolves the pending reports against it in the
     * same transaction — audited, with the body preserved in the audit
     * `before` so the record survives the deletion.
     */
    deleteAnnouncement: moderatorProcedure
      .input(z.object({ eventId: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }))
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db
          .select()
          .from(outboxEvents)
          .where(and(eq(outboxEvents.id, input.eventId), eq(outboxEvents.eventType, "PlayerAnnouncement")))
          .limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "No player announcement with that id" });
        const resolved = await ctx.db.transaction(async (tx: typeof ctx.db) => {
          await tx.delete(outboxEvents).where(eq(outboxEvents.id, input.eventId));
          const rows = await tx
            .update(moderationReports)
            .set({
              status: "resolved",
              resolution: `announcement deleted: ${input.reason}`,
              resolvedBy: ctx.auth.uid,
              resolvedAt: new Date(),
            })
            .where(and(eq(moderationReports.outboxEventId, input.eventId), eq(moderationReports.status, "pending")))
            .returning({ id: moderationReports.id });
          return rows.length;
        });
        await notifyFeedItemsDeleted(ctx.db, { galaxyId: before.galaxyId, eventIds: [input.eventId] });
        const payload = (before.payload ?? {}) as { playerId?: string; handle?: string; body?: string };
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "feed.announcement.delete",
          targetKind: "outbox_event",
          targetId: String(input.eventId),
          before: {
            galaxyId: before.galaxyId,
            authorPlayerId: payload.playerId ?? null,
            authorHandle: payload.handle ?? null,
            body: payload.body ?? null,
            at: before.createdAt.toISOString(),
          },
          after: { reason: input.reason, reportsResolved: resolved },
        });
        return { deleted: true as const, reportsResolved: resolved };
      }),
  }),

  /**
   * Broadcasts — the ONE channel that interrupts. The feed is quiet and mail
   * waits in Settings; a broadcast lands as a toast or a blocking modal on
   * every captain's next poll, for as long as it is live.
   *
   * Deliberately narrow by owner decision: an admin sends these and nothing
   * else does. There is no per-message toast flag on mail and no gameplay
   * event that can raise one.
   */
  broadcast: router({
    send: operatorProcedure
      .input(sendBroadcastInput)
      .output(sendBroadcastOutput)
      .mutation(async ({ ctx, input }) => {
        const now = new Date();
        if (input.expiresAt) {
          const expires = new Date(input.expiresAt);
          if (expires.getTime() <= now.getTime()) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Expiry must be in the future" });
          }
          if (expires.getTime() - now.getTime() > BROADCAST_MAX_LIFETIME_DAYS * 86_400_000) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Expiry must be within ${BROADCAST_MAX_LIFETIME_DAYS} days`,
            });
          }
        }
        // A URL with no label would render a button reading "Open Link" for a
        // destination nobody named; a label with no URL renders nothing.
        if (input.urlLabel && !input.url) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "A link label needs a link" });
        }

        let galaxyIds: string[];
        if (input.galaxyId) {
          galaxyIds = [input.galaxyId];
        } else {
          const rows = await ctx.db.select({ id: galaxies.id }).from(galaxies).where(eq(galaxies.status, "active"));
          galaxyIds = rows.map((r: (typeof rows)[number]) => r.id);
        }
        if (galaxyIds.length === 0) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No active galaxies" });

        // Fan-out guard: a broadcast reaches EVERY captain, so a double-fired
        // form (double click, retried request) must not double-interrupt
        // them. An identical live notice in the same galaxy is refused.
        const [dupe] = await ctx.db
          .select({ id: adminBroadcasts.id })
          .from(adminBroadcasts)
          .where(
            and(
              inArray(adminBroadcasts.galaxyId, galaxyIds),
              eq(adminBroadcasts.title, input.title),
              eq(adminBroadcasts.message, input.message),
              isNull(adminBroadcasts.revokedAt),
              or(isNull(adminBroadcasts.expiresAt), gt(adminBroadcasts.expiresAt, now))
            )
          )
          .limit(1);
        if (dupe) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "That broadcast is already live — revoke it first to re-send",
          });
        }

        const rows = await ctx.db
          .insert(adminBroadcasts)
          .values(
            galaxyIds.map((galaxyId) => ({
              galaxyId,
              title: input.title,
              message: input.message,
              style: input.style,
              priority: input.priority,
              url: input.url ?? null,
              urlLabel: input.urlLabel ?? null,
              expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
              createdBy: ctx.auth.uid,
            }))
          )
          .returning({ id: adminBroadcasts.id });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "broadcast.send",
          targetKind: input.galaxyId ? "galaxy" : "all-active-galaxies",
          targetId: input.galaxyId ?? "*",
          after: {
            broadcastIds: rows.map((r: (typeof rows)[number]) => r.id),
            title: input.title,
            style: input.style,
            priority: input.priority,
            expiresAt: input.expiresAt ?? null,
            galaxies: galaxyIds.length,
          },
        });
        return { sent: rows.length, galaxyIds };
      }),

    /** Recently sent, with acknowledgement counts — the "did it land" read. */
    recent: adminProcedure
      .input(z.object({ galaxyId: z.string().optional(), limit: z.number().int().min(1).max(100).default(25) }).optional())
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select({
            id: adminBroadcasts.id,
            galaxyId: adminBroadcasts.galaxyId,
            title: adminBroadcasts.title,
            message: adminBroadcasts.message,
            style: adminBroadcasts.style,
            priority: adminBroadcasts.priority,
            url: adminBroadcasts.url,
            urlLabel: adminBroadcasts.urlLabel,
            expiresAt: dsql<string | null>`${adminBroadcasts.expiresAt}::text`,
            revokedAt: dsql<string | null>`${adminBroadcasts.revokedAt}::text`,
            createdBy: adminBroadcasts.createdBy,
            at: dsql<string>`${adminBroadcasts.createdAt}::text`,
            // Fully qualified on purpose: drizzle renders a column ref in the
            // SELECT list unqualified, and `id` alone binds to the subquery's
            // own table (uuid = bigint).
            dismissals: dsql<number>`(
              select count(*)::int from admin_broadcast_dismissals d
              where d.broadcast_id = admin_broadcasts.id
            )`,
          })
          .from(adminBroadcasts)
          .where(input?.galaxyId ? eq(adminBroadcasts.galaxyId, input.galaxyId) : undefined)
          .orderBy(desc(adminBroadcasts.createdAt))
          .limit(input?.limit ?? 25);
        return rows;
      }),

    /** Pull one early. The record stays; delivery stops on the next poll. */
    revoke: operatorProcedure
      .input(z.object({ broadcastId: z.string().uuid() }))
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db
          .select({ id: adminBroadcasts.id, galaxyId: adminBroadcasts.galaxyId, title: adminBroadcasts.title, revokedAt: adminBroadcasts.revokedAt })
          .from(adminBroadcasts)
          .where(eq(adminBroadcasts.id, input.broadcastId))
          .limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "No such broadcast" });
        if (before.revokedAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Already revoked" });
        await ctx.db
          .update(adminBroadcasts)
          .set({ revokedAt: new Date(), revokedBy: ctx.auth.uid })
          .where(eq(adminBroadcasts.id, input.broadcastId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "broadcast.revoke",
          targetKind: "broadcast",
          targetId: input.broadcastId,
          before: { galaxyId: before.galaxyId, title: before.title },
        });
        return { revoked: true as const };
      }),
  }),

  /** The game's pulse: recent outbox events (console dashboard live tail). */
  events: router({
    /** GM desk (missions spec §3): validated template catalog. */
    templates: adminProcedure.query(async ({ ctx }) => {
      const { getEventTemplateCatalog } = await import("@bbs/jobs");
      return await getEventTemplateCatalog(ctx.db);
    }),

    /** Live board with participation counts. */
    board: adminProcedure
      .input(z.object({ galaxyId: z.string() }))
      .query(async ({ ctx, input }) => {
        const { events: eventsTable, playerEventProgress } = await import("@bbs/db");
        const rows = await ctx.db
          .select({
            id: eventsTable.id,
            cadence: eventsTable.cadence,
            status: eventsTable.status,
            tier: eventsTable.tier,
            title: eventsTable.title,
            faction: eventsTable.faction,
            startAt: eventsTable.startAt,
            endAt: eventsTable.endAt,
            rewards: eventsTable.rewards,
            enrolled: dsql<number>`(select count(*)::int from ${playerEventProgress} p where p.event_id = ${eventsTable.id})`,
            completed: dsql<number>`(select count(*)::int from ${playerEventProgress} p where p.event_id = ${eventsTable.id} and p.status in ('completed','claimed'))`,
            claimed: dsql<number>`(select count(*)::int from ${playerEventProgress} p where p.event_id = ${eventsTable.id} and p.status = 'claimed')`,
          })
          .from(eventsTable)
          .where(eq(eventsTable.galaxyId, input.galaxyId))
          .orderBy(desc(eventsTable.startAt))
          .limit(100);
        return rows.map((r: (typeof rows)[number]) => ({
          ...r,
          startAt: r.startAt?.toISOString() ?? null,
          endAt: r.endAt?.toISOString() ?? null,
        }));
      }),

    /**
     * One-click spin-up from a validated template. Overrides are bounded
     * (invariant 9: rewardScale 0.5–2, duration ≤ 14 days); objectives are
     * NEVER editable (invariant 2 — the "kill Peter" fix stays fixed).
     * Permanent-tier items require season cadence (invariant 5).
     */
    spinUp: operatorProcedure
      .input(
        z.object({
          galaxyId: z.string(),
          cadence: z.enum(["adhoc", "season"]),
          templateKey: z.string().min(1).max(64),
          title: z.string().trim().min(1).max(120).optional(),
          durationHours: z.number().int().min(1).max(336).default(24),
          startAt: z.string().datetime().optional(),
          rewardScale: z.number().min(0.5).max(2).default(1),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const { getEventTemplateCatalog } = await import("@bbs/jobs");
        const { events: eventsTable } = await import("@bbs/db");
        const { instantiateObjectives, templatePermanentItems } = await import("@bbs/domain");
        const [galaxy] = await ctx.db.select().from(galaxies).where(eq(galaxies.id, input.galaxyId)).limit(1);
        if (!galaxy || galaxy.status !== "active") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Galaxy is not active" });
        const catalog = await getEventTemplateCatalog(ctx.db);
        const template = catalog[input.cadence].find((t) => t.key === input.templateKey);
        if (!template) throw new TRPCError({ code: "NOT_FOUND", message: `No ${input.cadence} template '${input.templateKey}'` });
        if (input.cadence !== "season" && templatePermanentItems(template).length > 0) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Permanent-tier items are season-event exclusives" });
        }
        const now = new Date();
        const startAt = input.startAt ? new Date(input.startAt) : now;
        if (startAt.getTime() < now.getTime() - 60_000) throw new TRPCError({ code: "BAD_REQUEST", message: "startAt is in the past" });
        const endAt = new Date(startAt.getTime() + input.durationHours * 3600_000);
        const scale = input.rewardScale;
        const rewards = {
          ...template.rewards,
          credits: Math.floor(template.rewards.credits * scale),
          xp: Math.floor(template.rewards.xp * scale),
          turns: Math.floor(template.rewards.turns * scale),
        };
        const id = `${input.galaxyId}__${input.cadence}__${template.key}-${crypto.randomUUID().slice(0, 8)}`;
        await ctx.db.insert(eventsTable).values({
          id,
          galaxyId: input.galaxyId,
          cadence: input.cadence,
          status: startAt <= now ? "active" : "scheduled",
          tier: template.tier,
          title: input.title ?? template.title,
          description: template.description,
          faction: template.faction ?? null,
          minStanding: template.minStanding ?? null,
          minAlignment: template.minAlignment ?? null,
          objectives: instantiateObjectives(template),
          rewards,
          startAt,
          endAt,
        });
        // The galaxy hears about it (feed cross-post is automatic).
        await ctx.db.insert(outboxEvents).values({
          galaxyId: input.galaxyId,
          eventType: "AdminAnnouncement",
          payload: {
            title: startAt <= now ? `⚡ Event live: ${input.title ?? template.title}` : `📅 Event scheduled: ${input.title ?? template.title}`,
            body: template.description,
          },
        });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "events.spinUp",
          targetKind: "event",
          targetId: id,
          after: { galaxyId: input.galaxyId, cadence: input.cadence, templateKey: template.key, rewardScale: scale, startAt: startAt.toISOString(), endAt: endAt.toISOString() },
        });
        return { eventId: id, status: startAt <= now ? "active" : "scheduled" };
      }),

    /** Early end — progress freezes; completed progress stays claimable until archive GC (+48h). */
    end: operatorProcedure
      .input(z.object({ eventId: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        const { events: eventsTable } = await import("@bbs/db");
        const [before] = await ctx.db.select().from(eventsTable).where(eq(eventsTable.id, input.eventId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "No such event" });
        if (before.status !== "active" && before.status !== "scheduled") {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Event is already ${before.status}` });
        }
        await ctx.db.update(eventsTable).set({ status: "ended", endAt: new Date() }).where(eq(eventsTable.id, input.eventId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "events.end",
          targetKind: "event",
          targetId: input.eventId,
          before: { status: before.status, endAt: before.endAt?.toISOString() },
        });
        return { ok: true as const };
      }),

    /**
     * EXTEND (gap #22) — the missing other half of `end`. Without it, a live
     * event that needs more time has to be ended and re-spun, which throws
     * away every enrolment and every partial objective on the board.
     *
     * Hours are added to whichever is later: the current end or NOW. (Adding
     * to a lapsed endAt would "extend" an event into a window that has
     * already gone by.) An ENDED event whose new window reaches into the
     * future comes back to life — v1's behaviour, and the reason the
     * procedure exists: progress rows are still there, so reactivation is
     * exactly the recovery an operator wants.
     */
    extend: operatorProcedure
      .input(z.object({ eventId: z.string().min(1), hours: z.number().int().min(1).max(336) }))
      .mutation(async ({ ctx, input }) => {
        const { events: eventsTable } = await import("@bbs/db");
        const [before] = await ctx.db.select().from(eventsTable).where(eq(eventsTable.id, input.eventId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "No such event" });
        if (before.status === "archived") {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Archived events are gone — spin up a new one" });
        }
        const now = new Date();
        const base = before.endAt && before.endAt.getTime() > now.getTime() ? before.endAt : now;
        const endAt = new Date(base.getTime() + input.hours * 3600_000);
        // Reactivate an ended (or lapsed) event whose new window is live.
        const status =
          before.status === "ended" || before.status === "draft"
            ? "active"
            : before.status;
        await ctx.db.update(eventsTable).set({ endAt, status }).where(eq(eventsTable.id, input.eventId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "events.extend",
          targetKind: "event",
          targetId: input.eventId,
          before: { status: before.status, endAt: before.endAt?.toISOString() ?? null },
          after: { status, endAt: endAt.toISOString(), hours: input.hours },
        });
        return { ok: true as const, status, endAt: endAt.toISOString(), reactivated: status !== before.status };
      }),

    /**
     * DELETE (gap #22) — a mis-spun event could only be ENDED, which left it
     * on the board and in every enrolled player's progress forever. This
     * removes the row; player_event_progress cascades with it.
     *
     * Destructive, so it takes the name-typed confirm (the event TITLE) like
     * worlds.nuke. `end` remains the right tool for an event that ran: this
     * one is for the one that never should have.
     */
    delete: operatorProcedure
      .input(z.object({ eventId: z.string().min(1), confirmName: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const { events: eventsTable, playerEventProgress } = await import("@bbs/db");
        const [before] = await ctx.db.select().from(eventsTable).where(eq(eventsTable.id, input.eventId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "No such event" });
        if (input.confirmName !== before.title) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Confirmation name does not match the event title" });
        }
        const [progress] = await ctx.db
          .select({ n: dsql<number>`count(*)::int` })
          .from(playerEventProgress)
          .where(eq(playerEventProgress.eventId, input.eventId));
        await ctx.db.delete(eventsTable).where(eq(eventsTable.id, input.eventId)); // progress cascades
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "events.delete",
          targetKind: "event",
          targetId: input.eventId,
          before: {
            galaxyId: before.galaxyId,
            cadence: before.cadence,
            status: before.status,
            title: before.title,
            startAt: before.startAt?.toISOString() ?? null,
            endAt: before.endAt?.toISOString() ?? null,
          },
          after: { progressRowsDeleted: progress?.n ?? 0 },
        });
        return { deleted: true as const, progressRowsDeleted: progress?.n ?? 0 };
      }),

    recent: adminProcedure
      .input(z.object({ limit: z.number().int().min(1).max(200).default(50), galaxyId: z.string().optional() }).optional())
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select()
          .from(outboxEvents)
          .where(input?.galaxyId ? eq(outboxEvents.galaxyId, input.galaxyId) : undefined)
          .orderBy(desc(outboxEvents.id))
          .limit(input?.limit ?? 50);
        return rows.map((r: (typeof rows)[number]) => ({
          id: r.id,
          galaxyId: r.galaxyId,
          eventType: r.eventType,
          private: r.playerId !== null,
          payload: r.payload,
          at: r.createdAt.toISOString(),
        }));
      }),
  }),

  /**
   * Manual triggers (gap #18) — the world runs on a 4h pg-boss cron and a
   * daily 00:10 slate, with a Cloud Scheduler dead-man ping behind both. When
   * something is wrong RIGHT NOW the only manual path was an internal-ingress
   * POST to the worker; this is the console's version of that lever.
   *
   * THE BOUNDARY CLAIM IS NOT OVERRIDABLE. `claimTickBoundary` (v2.0.8) is
   * what makes ticks idempotent: pg-boss, the dead-man ping and Scheduler's
   * own retries all race for the same (galaxy, kind, boundary) row and
   * exactly one does the work. A "force" flag here would re-apply a boundary
   * that already paid wages, decayed ordnance, produced planets and regrown
   * shields — i.e. it would hand out a second tick's worth of the economy.
   * So a manual run takes the same claim as everyone else and reports
   * `alreadyClaimed` honestly instead of pretending it did something.
   */
  ops: router({
    runTick: operatorProcedure
      .input(
        z
          .object({
            /** Omit to tick every ACTIVE galaxy (what the cron does). */
            galaxyId: z.string().optional(),
            /** Also run the once-a-day extras (own claim: decay, standing, slate). */
            daily: z.boolean().default(false),
          })
          .optional()
      )
      .mutation(async ({ ctx, input }) => {
        const galaxyId = input?.galaxyId;
        const daily = input?.daily ?? false;
        if (galaxyId) {
          const [galaxy] = await ctx.db.select().from(galaxies).where(eq(galaxies.id, galaxyId)).limit(1);
          if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });
          if (galaxy.status !== "active") {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Galaxy is ${galaxy.status} — only active galaxies tick` });
          }
        }
        const { runGalaxyTick, generateDailyEvents, runEventLifecycle } = await import("@bbs/jobs");
        const config = await import("../repos/config.js");
        const db = ctx.db;
        const started = Date.now();
        const result = await runGalaxyTick(
          db,
          {
            market: (g) => config.getMarketCatalog(db, g),
            capture: (g) => config.getCaptureConfig(db, g),
            planet: (g) => config.getPlanetConfig(db, g),
            ordnance: (g) => config.getOrdnanceCatalog(db, g),
            ship: (g) => config.getShipCatalog(db, g),
            npc: (g) => config.getNpcTables(db, g),
            factions: (g) => config.getFactionConfig(db, g),
            corpAlignment: (g) => config.getCorpAlignmentConfig(db, g),
            mercenaries: (g) => config.getMercenariesConfig(db, g),
            progression: (g) => config.getProgressionConfig(db, g),
            events: async (g, when) => {
              await generateDailyEvents(db, g, when);
              await runEventLifecycle(db, g, when);
            },
          },
          { daily, ...(galaxyId ? { galaxyIds: [galaxyId] } : {}) }
        );
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "ops.runTick",
          targetKind: "galaxy",
          targetId: galaxyId ?? "*",
          after: { daily, ticked: result.galaxies, alreadyClaimed: result.skipped, ms: Date.now() - started },
        });
        return {
          ticked: result.galaxies,
          alreadyClaimed: result.skipped,
          daily,
          ms: Date.now() - started,
        };
      }),

    /**
     * Reseed the daily event slate (gap #18). Idempotent by construction:
     * ids are day-keyed, so re-running only fills gaps — a slate already up
     * reports `created: 0` and nobody's progress moves. Unlike the tick this
     * takes no boundary claim, because it CANNOT double-apply anything.
     */
    reseedDailyEvents: operatorProcedure
      .input(z.object({ galaxyId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const [galaxy] = await ctx.db.select().from(galaxies).where(eq(galaxies.id, input.galaxyId)).limit(1);
        if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });
        if (galaxy.status !== "active") {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Galaxy is ${galaxy.status} — only active galaxies run events` });
        }
        const { generateDailyEvents, runEventLifecycle } = await import("@bbs/jobs");
        const now = new Date();
        const { created } = await generateDailyEvents(ctx.db, input.galaxyId, now);
        await runEventLifecycle(ctx.db, input.galaxyId, now);
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "ops.reseedDailyEvents",
          targetKind: "galaxy",
          targetId: input.galaxyId,
          after: { created },
        });
        return { created };
      }),
  }),

  /**
   * Season insignia desk — the ONLY human distribution channel for the
   * GM-event-exclusive insignia (corsair_sigil, honored_arrival,
   * imperial_charter, cartographers_mark, hull_whisperer) AND the founder
   * tier (vanguardian): granting a `permanent` registry key also puts the
   * player's USER on the honor roll, so joinSeason re-mints it every season
   * forever; revoking strikes the roll and the season row both. Earn-only
   * doctrine: there is no
   * price field anywhere; grants/revokes are audited like every mutation.
   */
  insignia: router({
    /** The one-copy registry (keys, slots, labels, how-earned doc copy). */
    registry: adminProcedure.query(async () => {
      const { INSIGNIA_REGISTRY } = await import("@bbs/domain");
      return INSIGNIA_REGISTRY;
    }),

    /** A player's season insignia (console inspector). */
    list: adminProcedure
      .input(z.object({ playerId: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        const { listInsignia } = await import("@bbs/jobs");
        const rows = await listInsignia(ctx.db, input.playerId);
        return rows.map((r: (typeof rows)[number]) => ({
          key: r.insigniaKey,
          slot: r.slot,
          label: r.label,
          grantedBy: r.grantedBy,
          grantedAt: r.grantedAt.toISOString(),
          spentAt: r.spentAt?.toISOString() ?? null,
        }));
      }),

    grant: operatorProcedure
      .input(
        z.object({
          playerId: z.string().uuid(),
          key: z.string().min(1).max(64),
          /** Dynamic families (npc_bane) need a resolved label. */
          label: z.string().min(1).max(64).optional(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const [target] = await ctx.db
          .select({ id: players.id, userId: players.userId, galaxyId: players.galaxyId, handle: players.handle, leftAt: players.leftAt })
          .from(players)
          .where(eq(players.id, input.playerId))
          .limit(1);
        if (!target || target.leftAt) throw new TRPCError({ code: "NOT_FOUND", message: "No such active player" });
        const { grantInsignia, enrollPermanentInsignia, InsigniaError } = await import("@bbs/jobs");
        const { isPermanentInsignia } = await import("@bbs/domain");
        const permanent = isPermanentInsignia(input.key);
        let result: { granted: boolean; slot: string; label: string };
        try {
          result = await grantInsignia(ctx.db, {
            galaxyId: target.galaxyId,
            playerId: target.id,
            key: input.key,
            grantedBy: "admin",
            ...(input.label ? { label: input.label } : {}),
          });
          // Founder tier: the honor roll is what makes it survive the season.
          if (permanent) await enrollPermanentInsignia(ctx.db, { userId: target.userId, key: input.key });
        } catch (err) {
          if (err instanceof InsigniaError) throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
          throw err;
        }
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "insignia.grant",
          targetKind: "player",
          targetId: target.id,
          after: { key: input.key, label: result.label, slot: result.slot, granted: result.granted, handle: target.handle, permanent },
        });
        return { granted: result.granted, slot: result.slot, label: result.label, permanent };
      }),

    revoke: operatorProcedure
      .input(z.object({ playerId: z.string().uuid(), key: z.string().min(1).max(64) }))
      .mutation(async ({ ctx, input }) => {
        const { playerInsignia } = await import("@bbs/db");
        const [before] = await ctx.db
          .select()
          .from(playerInsignia)
          .where(and(eq(playerInsignia.playerId, input.playerId), eq(playerInsignia.insigniaKey, input.key)))
          .limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "Player does not hold that insignia" });
        const { revokeInsignia, revokePermanentInsignia } = await import("@bbs/jobs");
        const { isPermanentInsignia } = await import("@bbs/domain");
        await revokeInsignia(ctx.db, { playerId: input.playerId, key: input.key });
        // Founder tier: strike the user-level honor roll too, or the next
        // join would just re-mint what this revoke removed.
        const permanent = isPermanentInsignia(input.key);
        if (permanent) {
          const [target] = await ctx.db
            .select({ userId: players.userId })
            .from(players)
            .where(eq(players.id, input.playerId))
            .limit(1);
          if (target) await revokePermanentInsignia(ctx.db, { userId: target.userId, key: input.key });
        }
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "insignia.revoke",
          targetKind: "player",
          targetId: input.playerId,
          before: { key: before.insigniaKey, label: before.label, slot: before.slot, grantedBy: before.grantedBy, permanent },
        });
        return { revoked: true as const };
      }),
  }),

  /**
   * The player desk — support's whole surface, ported from v1's
   * adminGetSeasonPlayers / adminLookupPlayer / adminResetPlayer /
   * adminDeletePlayer (v1→v2 gap inventory #11–#15). Before this, "who is
   * playing", "what does this captain actually own", and every remedy short
   * of a ban meant hand-written SQL against prod.
   *
   * Reads are wide on purpose (one round trip answers "player says X is
   * broken"); the three writes are destructive, so each arms with the
   * name-typed confirm the console uses for a nuke and lands in audit_log.
   */
  players: router({
    /**
     * Cross-galaxy handle lookup — the "a player emailed us" entry point.
     * SUBSTRING via the ONE `handleSearchPattern` (gap #33): support tickets
     * quote a fragment ("something about smugglers"), never a prefix. The
     * select stays wide here because the console needs the operator columns,
     * but the MATCHING RULE is shared with `player.search`.
     */
    find: adminProcedure
      .input(z.object({ query: z.string().min(2).max(32) }))
      .query(async ({ ctx, input }) => {
        const pattern = handleSearchPattern(input.query);
        if (!pattern) return [];
        const rows = await ctx.db
          .select({
            id: players.id,
            userId: players.userId,
            handle: players.handle,
            galaxyId: players.galaxyId,
            level: players.level,
            credits: players.credits,
            bankCredits: players.bankCredits,
            turns: players.turns,
            sectorNumber: players.sectorNumber,
            leftAt: players.leftAt,
          })
          .from(players)
          .where(dsql`${players.handle} ilike ${pattern}`)
          .orderBy(desc(players.joinedAt))
          .limit(25);
        return rows.map((r: (typeof rows)[number]) => ({ ...r, active: r.leftAt === null, leftAt: r.leftAt?.toISOString() ?? null }));
      }),

    /**
     * SEASON ROSTER (gap #11) — the daily "who's playing / who's stuck / who
     * do I contact" list. Last activity comes from game_log's newest row for
     * the captain, read as `order by id desc limit 1` so it rides the
     * (galaxy_id, player_id, id) index instead of aggregating the partition.
     *
     * The cursor is a plain offset: an operator pages a few hundred rows at
     * most, and keyset pagination across seven sort orders would buy nothing
     * but bugs.
     */
    roster: adminProcedure
      .input(
        z.object({
          galaxyId: z.string(),
          limit: z.number().int().min(1).max(500).default(100),
          cursor: z.number().int().min(0).default(0),
          sort: z.enum(["joined", "lastActive", "idle", "credits", "level", "xp", "handle"]).default("joined"),
          /** Departed captains are hidden by default — the roster is who is HERE. */
          includeLeft: z.boolean().default(false),
        })
      )
      .query(async ({ ctx, input }) => {
        const { corps } = await import("@bbs/db");
        const [season] = await ctx.db
          .select()
          .from(seasons)
          .where(eq(seasons.galaxyId, input.galaxyId))
          .orderBy(desc(seasons.createdAt))
          .limit(1);
        const [galaxy] = await ctx.db
          .select({ id: galaxies.id, name: galaxies.name, status: galaxies.status, sectorCount: galaxies.sectorCount })
          .from(galaxies)
          .where(eq(galaxies.id, input.galaxyId))
          .limit(1);
        if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: "No such galaxy" });

        const lastActiveAt = dsql<Date | null>`(
          select gl.at from ${gameLog} gl
          where gl.galaxy_id = ${players.galaxyId} and gl.player_id = ${players.id}
          order by gl.id desc limit 1
        )`;
        const scope = input.includeLeft
          ? eq(players.galaxyId, input.galaxyId)
          : and(eq(players.galaxyId, input.galaxyId), isNull(players.leftAt));
        const order = {
          joined: desc(players.joinedAt),
          lastActive: dsql`${lastActiveAt} desc nulls last`,
          idle: dsql`${lastActiveAt} asc nulls first`,
          credits: dsql`(${players.credits} + ${players.bankCredits}) desc`,
          level: dsql`${players.level} desc, ${players.xp} desc`,
          xp: desc(players.xp),
          handle: dsql`lower(${players.handle}) asc`,
        }[input.sort];

        const rows = await ctx.db
          .select({
            id: players.id,
            userId: players.userId,
            handle: players.handle,
            level: players.level,
            xp: players.xp,
            credits: players.credits,
            bankCredits: players.bankCredits,
            alignment: players.alignment,
            turns: players.turns,
            maxTurns: players.maxTurns,
            sectorNumber: players.sectorNumber,
            stats: players.stats,
            corpId: players.corpId,
            corpName: corps.name,
            joinedAt: players.joinedAt,
            leftAt: players.leftAt,
            lastActiveAt,
          })
          .from(players)
          .leftJoin(corps, eq(corps.id, players.corpId))
          .where(scope)
          .orderBy(order)
          .limit(input.limit)
          .offset(input.cursor);

        const [active] = await ctx.db
          .select({ n: dsql<number>`count(*)::int` })
          .from(players)
          .where(and(eq(players.galaxyId, input.galaxyId), isNull(players.leftAt)));
        const [ever] = await ctx.db
          .select({ n: dsql<number>`count(*)::int` })
          .from(players)
          .where(eq(players.galaxyId, input.galaxyId));

        const endAt = season?.endAt ?? null;
        return {
          season: {
            id: season?.id ?? null,
            name: season?.name ?? galaxy.name,
            status: season?.status ?? null,
            galaxyId: galaxy.id,
            galaxyStatus: galaxy.status,
            sectorCount: galaxy.sectorCount,
            startAt: season?.startAt?.toISOString() ?? null,
            endAt: endAt?.toISOString() ?? null,
            daysRemaining: endAt ? Math.ceil((endAt.getTime() - Date.now()) / 86_400_000) : null,
            playerCount: active?.n ?? 0,
            everJoined: ever?.n ?? 0,
            maxPlayers: season?.maxPlayers ?? null,
          },
          players: rows.map((r: (typeof rows)[number]) => {
            const stats = (r.stats ?? {}) as Record<string, number>;
            return {
              id: r.id,
              userId: r.userId,
              handle: r.handle,
              level: r.level,
              xp: r.xp,
              credits: r.credits,
              bankCredits: r.bankCredits,
              alignment: r.alignment,
              kills: stats.kills ?? 0,
              deaths: stats.deaths ?? 0,
              tradesCompleted: stats.tradesCompleted ?? 0,
              turns: r.turns,
              maxTurns: r.maxTurns,
              sectorNumber: r.sectorNumber,
              corpId: r.corpId,
              corpName: r.corpName,
              joinedAt: r.joinedAt.toISOString(),
              leftAt: r.leftAt?.toISOString() ?? null,
              active: r.leftAt === null,
              lastActiveAt: r.lastActiveAt ? new Date(r.lastActiveAt).toISOString() : null,
            };
          }),
          nextCursor: rows.length === input.limit ? input.cursor + input.limit : null,
        };
      }),

    /**
     * DOSSIER (gap #12) — the full support view in ONE round trip: identity
     * (including the account email, which lives on `users`, not `players`),
     * season stats, every hull with its upgrades/drives and cargo, planet
     * holdings, head money in both directions, insignia, corp, ban status,
     * and lifetime rollups. v1's adminLookupPlayer, restored.
     */
    dossier: adminProcedure
      .input(z.object({ playerId: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        const { bounties, bountyClaims, corps, corpMembers, playerInsignia, shipCargo, ships } = await import("@bbs/db");
        const [player] = await ctx.db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
        if (!player) throw new TRPCError({ code: "NOT_FOUND", message: "No such player" });

        const now = new Date();
        const [
          [user],
          hulls,
          held,
          headMoney,
          posted,
          claims,
          insignia,
          [membership],
          liveBans,
          [lastAction],
        ] = await Promise.all([
          ctx.db.select().from(users).where(eq(users.id, player.userId)).limit(1),
          ctx.db.select().from(ships).where(eq(ships.playerId, player.id)).orderBy(desc(ships.active), ships.createdAt),
          ctx.db.select().from(planets).where(eq(planets.ownerPlayerId, player.id)).orderBy(planets.sectorNumber),
          ctx.db
            .select()
            .from(bounties)
            .where(and(eq(bounties.targetPlayerId, player.id), eq(bounties.status, "active")))
            .orderBy(desc(bounties.amount)),
          ctx.db
            .select()
            .from(bounties)
            .where(and(eq(bounties.postedByPlayerId, player.id), eq(bounties.status, "active")))
            .orderBy(desc(bounties.amount)),
          ctx.db
            .select()
            .from(bountyClaims)
            .where(and(eq(bountyClaims.hunterPlayerId, player.id), isNull(bountyClaims.redeemedAt))),
          ctx.db.select().from(playerInsignia).where(eq(playerInsignia.playerId, player.id)).orderBy(playerInsignia.grantedAt),
          player.corpId
            ? ctx.db
                .select({ corpId: corps.id, name: corps.name, alignment: corps.alignment, role: corpMembers.role })
                .from(corpMembers)
                .innerJoin(corps, eq(corps.id, corpMembers.corpId))
                .where(and(eq(corpMembers.playerId, player.id), eq(corpMembers.corpId, player.corpId)))
                .limit(1)
            : Promise.resolve([]),
          ctx.db
            .select()
            .from(bans)
            .where(
              and(
                eq(bans.scope, "account"),
                eq(bans.value, player.userId),
                isNull(bans.revokedAt),
                or(isNull(bans.expiresAt), gt(bans.expiresAt, now))
              )
            ),
          ctx.db
            .select({ action: gameLog.action, at: gameLog.at, sectorNumber: gameLog.sectorNumber })
            .from(gameLog)
            .where(and(eq(gameLog.galaxyId, player.galaxyId), eq(gameLog.playerId, player.id)))
            .orderBy(desc(gameLog.id))
            .limit(1),
        ]);

        const shipIds = hulls.map((s: (typeof hulls)[number]) => s.id);
        const cargo = shipIds.length ? await ctx.db.select().from(shipCargo).where(inArray(shipCargo.shipId, shipIds)) : [];
        // Name the other side of every bounty — a uuid names nobody.
        const otherIds = [
          ...headMoney.map((b: (typeof headMoney)[number]) => b.postedByPlayerId),
          ...posted.map((b: (typeof posted)[number]) => b.targetPlayerId),
        ].filter((id: string | null): id is string => !!id);
        const handles = new Map<string, string>();
        if (otherIds.length > 0) {
          const named = await ctx.db
            .select({ id: players.id, handle: players.handle })
            .from(players)
            .where(inArray(players.id, otherIds));
          for (const p of named as Array<{ id: string; handle: string }>) handles.set(p.id, p.handle);
        }

        const stats = (player.stats ?? {}) as Record<string, number>;
        return {
          account: {
            userId: player.userId,
            email: user?.email ?? null,
            displayName: user?.displayName ?? null,
            createdAt: user?.createdAt?.toISOString() ?? null,
            lastSeenAt: user?.lastSeenAt?.toISOString() ?? null,
            lastPlatform: user?.lastPlatform ?? null,
            lastAppVersion: user?.lastAppVersion ?? null,
            geo: [user?.lastGeoCity, user?.lastGeoRegion, user?.lastGeoCountry].filter(Boolean).join(", ") || null,
            lifetimeStats: (user?.lifetimeStats ?? {}) as Record<string, number>,
          },
          bans: liveBans.map((b: (typeof liveBans)[number]) => ({
            id: b.id,
            reason: b.reason,
            notes: b.notes,
            createdBy: b.createdBy,
            createdAt: b.createdAt.toISOString(),
            expiresAt: b.expiresAt?.toISOString() ?? null,
          })),
          player: {
            id: player.id,
            handle: player.handle,
            galaxyId: player.galaxyId,
            level: player.level,
            xp: player.xp,
            credits: player.credits,
            bankCredits: player.bankCredits,
            alignment: player.alignment,
            standing: player.standing,
            turns: player.turns,
            maxTurns: player.maxTurns,
            lastTurnReset: player.lastTurnReset.toISOString(),
            sectorNumber: player.sectorNumber,
            inventory: player.inventory,
            cosmetics: player.cosmetics,
            cloakedUntil: player.cloakedUntil?.toISOString() ?? null,
            pvpImmuneUntil: player.pvpImmuneUntil?.toISOString() ?? null,
            podChoice: player.podChoice,
            stats,
            joinedAt: player.joinedAt.toISOString(),
            leftAt: player.leftAt?.toISOString() ?? null,
            active: player.leftAt === null,
            lastAction: lastAction ? { action: lastAction.action, at: lastAction.at.toISOString(), sectorNumber: lastAction.sectorNumber } : null,
          },
          corp: membership ? { id: membership.corpId, name: membership.name, alignment: membership.alignment, role: membership.role } : null,
          ships: hulls.map((s: (typeof hulls)[number]) => ({
            id: s.id,
            classKey: s.classKey,
            name: s.name,
            active: s.active,
            holds: s.holds,
            shields: s.shields,
            fighters: s.fighters,
            torps: s.torps,
            hull: s.hull,
            /** Tech tiers, drives and modules all ride this one jsonb (repos/ship.ts). */
            upgrades: s.upgrades,
            equippedItems: s.equippedItems,
            purchasePrice: s.purchasePrice,
            landedOnPlanet: s.landedOnPlanet,
            createdAt: s.createdAt.toISOString(),
            cargo: cargo
              .filter((c: (typeof cargo)[number]) => c.shipId === s.id)
              .map((c: (typeof cargo)[number]) => ({ commodity: c.commodity, units: c.units, contraband: c.contraband, avgCost: c.avgCost })),
          })),
          planets: held.map((p: (typeof held)[number]) => ({
            id: p.id,
            name: p.name,
            sectorNumber: p.sectorNumber,
            planetType: p.planetType,
            isStarbase: p.isStarbase,
            population: p.population,
            garrison: p.garrison,
            structures: p.structures,
            storage: p.storage,
            vaultCredits: p.vaultCredits,
            claimedAt: p.claimedAt?.toISOString() ?? null,
          })),
          bounties: {
            onHead: headMoney.map((b: (typeof headMoney)[number]) => ({
              id: b.id,
              source: b.source,
              amount: b.amount,
              postedBy: b.postedByPlayerId ? (handles.get(b.postedByPlayerId) ?? b.postedByPlayerId) : null,
              createdAt: b.createdAt.toISOString(),
              expiresAt: b.expiresAt?.toISOString() ?? null,
            })),
            posted: posted.map((b: (typeof posted)[number]) => ({
              id: b.id,
              source: b.source,
              amount: b.amount,
              target: handles.get(b.targetPlayerId) ?? b.targetPlayerId,
              createdAt: b.createdAt.toISOString(),
              expiresAt: b.expiresAt?.toISOString() ?? null,
            })),
            unredeemedClaims: claims.map((c: (typeof claims)[number]) => ({
              id: c.id,
              faction: c.faction,
              amount: c.amount,
              sourceHandle: c.sourceHandle,
              createdAt: c.createdAt.toISOString(),
            })),
          },
          insignia: insignia.map((i: (typeof insignia)[number]) => ({
            key: i.insigniaKey,
            slot: i.slot,
            label: i.label,
            grantedBy: i.grantedBy,
            grantedAt: i.grantedAt.toISOString(),
            spentAt: i.spentAt?.toISOString() ?? null,
          })),
        };
      }),

    /**
     * FORCE-LEAVE (gap #13) — pull a wedged captain out of the season the
     * same way they would leave themselves (lifetime rollup, corp/fleet
     * detach, PlayerLeftSeason). The account keeps playing; only this
     * enrollment ends. Before this the only remedies were banning the
     * account or nuking the galaxy.
     *
     * `force` carries season-end semantics for a corp leader (the corp
     * dissolves) — without it a leader with members is refused, exactly as
     * a player-initiated leave is.
     */
    forceLeave: operatorProcedure
      .input(
        z.object({
          playerId: z.string().uuid(),
          reason: z.string().min(1).max(500),
          confirmName: z.string().max(64),
          force: z.boolean().default(false),
        })
      )
      .output(z.object({ ok: z.literal(true), handle: z.string(), galaxyId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const [player] = await ctx.db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
        if (!player) throw new TRPCError({ code: "NOT_FOUND", message: "No such player" });
        if (player.leftAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "That captain has already left the season" });
        if (input.confirmName !== player.handle) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Type "${player.handle}" to arm the force-leave` });
        }
        const { SeasonError, leaveSeason } = await import("../repos/seasons.js");
        try {
          await leaveSeason(ctx.db, { playerId: player.id, ...(input.force ? { force: true } : {}) });
        } catch (err) {
          if (err instanceof SeasonError) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                err.code === "LEADER_MUST_TRANSFER"
                  ? "That captain leads a corp with other members — transfer leadership, or re-run with force to dissolve it."
                  : err.message,
            });
          }
          throw err;
        }
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "player.forceLeave",
          targetKind: "player",
          targetId: player.id,
          before: {
            handle: player.handle,
            galaxyId: player.galaxyId,
            level: player.level,
            credits: player.credits,
            bankCredits: player.bankCredits,
            corpId: player.corpId,
            sectorNumber: player.sectorNumber,
          },
          after: { reason: input.reason, forced: input.force, leftAt: new Date().toISOString() },
        });
        return { ok: true as const, handle: player.handle, galaxyId: player.galaxyId };
      }),

    /**
     * RESET (gap #14) — re-seed a captain's season state in place (v1
     * adminResetPlayer). For a corrupted or exploit-tainted account, and for
     * un-banning someone whose ill-gotten state should not survive the
     * pardon. Lifetime stats are PRESERVED and deliberately not rolled up
     * from the wiped season counters: those are the tainted numbers.
     */
    reset: operatorProcedure
      .input(
        z.object({
          playerId: z.string().uuid(),
          reason: z.string().min(1).max(500),
          confirmName: z.string().max(64),
          force: z.boolean().default(false),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const [player] = await ctx.db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
        if (!player) throw new TRPCError({ code: "NOT_FOUND", message: "No such player" });
        if (player.leftAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "That captain is not in an active season" });
        if (input.confirmName !== player.handle) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Type "${player.handle}" to arm the reset` });
        }
        const { resetPlayerSeasonState } = await import("../repos/players.js");
        const { SeasonError } = await import("../repos/seasons.js");
        let result: Awaited<ReturnType<typeof resetPlayerSeasonState>>;
        try {
          result = await resetPlayerSeasonState(ctx.db, { playerId: player.id, ...(input.force ? { force: true } : {}) });
        } catch (err) {
          if (err instanceof SeasonError) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                err.code === "LEADER_MUST_TRANSFER"
                  ? "That captain leads a corp with other members — transfer leadership, or re-run with force to dissolve it."
                  : err.message,
            });
          }
          throw err;
        }
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "player.reset",
          targetKind: "player",
          targetId: player.id,
          before: {
            handle: player.handle,
            galaxyId: player.galaxyId,
            level: player.level,
            xp: player.xp,
            credits: player.credits,
            bankCredits: player.bankCredits,
            alignment: player.alignment,
            sectorNumber: player.sectorNumber,
            corpId: player.corpId,
            stats: player.stats,
          },
          after: { reason: input.reason, forced: input.force, wiped: result.summary },
        });
        return { ok: true as const, handle: player.handle, summary: result.summary };
      }),

    /**
     * ACCOUNT DELETION (gap #15) — the operator's copy of the self-serve
     * scrub, for a player who cannot log in and asks support to remove them.
     * Runs `purgeAccount` (repos/account.ts): the SAME leave-season → scrub
     * pg → delete Auth path account.deleteAccount uses, so the two can never
     * drift. Idempotent by construction — a retry re-scrubs harmlessly and a
     * missing Auth user is the desired end state.
     *
     * `players` rows survive anonymized (game history; the uid is an FK
     * target), which is also why the confirm is the CAPTAIN HANDLE: it
     * still names the target after the account itself is scrubbed.
     */
    deleteAccount: operatorProcedure
      .input(z.object({ playerId: z.string().uuid(), confirmName: z.string().max(64), reason: z.string().max(500).optional() }))
      .output(z.object({ deleted: z.literal(true), scrubbed: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const [player] = await ctx.db.select().from(players).where(eq(players.id, input.playerId)).limit(1);
        if (!player) throw new TRPCError({ code: "NOT_FOUND", message: "No such player" });
        if (input.confirmName !== player.handle) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Type "${player.handle}" to arm the deletion` });
        }
        if (player.userId === ctx.auth.uid) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Delete your own account from the game client, not the console" });
        }
        const { AccountPurgeError, purgeAccount } = await import("../repos/account.js");
        try {
          // force: an operator deleting an unreachable account cannot ask its
          // owner to hand over a corp first — season-end semantics apply.
          const { scrubbed } = await purgeAccount(ctx.db, {
            uid: player.userId,
            actorUserId: ctx.auth.uid,
            action: "player.deleteAccount",
            auditAfter: { playerId: player.id, handle: player.handle, galaxyId: player.galaxyId, reason: input.reason ?? null },
            force: true,
            ...(ctx.authAdmin ? { authAdmin: ctx.authAdmin } : {}),
          });
          return { deleted: true as const, scrubbed };
        } catch (err) {
          if (err instanceof AccountPurgeError) {
            // Refused before anything was touched: the last console admin.
            if (err.code === "LAST_ADMIN") throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
            // The pg scrub already committed in the AUTH_* cases — say so, so
            // the operator retries instead of assuming nothing happened.
            throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message, cause: err.reason });
          }
          throw err;
        }
      }),
  }),

  /**
   * Bans — the operator's enforcement surface (security review, 2026-08-04:
   * the `bans` table existed, the schema was right, the read path was wired,
   * and NOTHING wrote it but tests — so a ban meant hand-written SQL).
   *
   * Two halves already existed and are NOT duplicated here:
   *  - the READ path: `playerProcedure` (routers/player.ts) refuses every
   *    gameplay call while a live account ban exists, so an insert here
   *    ends the account's HTTP access on its very next request;
   *  - the LIVE path: the `bans` AFTER INSERT/UPDATE trigger (migration
   *    0044) NOTIFYs `bbs_revocations`, which apps/game/src/live.ts fans out
   *    to every WS subscriber on every instance. A ban written HERE rides
   *    that same trigger — this router never NOTIFYs by hand.
   *
   * Scope semantics come from the schema: account = Firebase uid, ip = CIDR,
   * device = device_key. Only account bans revoke a live stream (an ip
   * identifies a machine, not a session).
   */
  bans: router({
    list: adminProcedure
      .input(
        z
          .object({
            /** active = unrevoked AND unexpired (exactly what the read path enforces). */
            status: z.enum(["active", "inactive", "all"]).default("active"),
            scope: z.enum(["account", "ip", "device"]).optional(),
            /** Prefix search on the banned value (uid / CIDR / device key). */
            value: z.string().max(128).optional(),
            limit: z.number().int().min(1).max(200).default(50),
          })
          .optional()
      )
      .output(
        z.array(
          z.object({
            id: z.string(),
            scope: z.string(),
            value: z.string(),
            /** Account display name for account-scope rows — null for ip/device (and scrubbed accounts). */
            displayName: z.string().nullable(),
            reason: z.string(),
            notes: z.string().nullable(),
            createdBy: z.string(),
            createdAt: z.string(),
            expiresAt: z.string().nullable(),
            revokedAt: z.string().nullable(),
            revokedBy: z.string().nullable(),
            active: z.boolean(),
          })
        )
      )
      .query(async ({ ctx, input }) => {
        const now = new Date();
        const status = input?.status ?? "active";
        const live = and(isNull(bans.revokedAt), or(isNull(bans.expiresAt), gt(bans.expiresAt, now)));
        const filters = [
          status === "active" ? live : status === "inactive" ? or(isNotNull(bans.revokedAt), lte(bans.expiresAt, now)) : undefined,
          input?.scope ? eq(bans.scope, input.scope) : undefined,
          input?.value ? dsql`${bans.value} ilike ${input.value.replaceAll("%", "") + "%"}` : undefined,
        ].filter(Boolean);
        const rows = await ctx.db
          .select()
          .from(bans)
          .where(filters.length ? and(...(filters as [ReturnType<typeof eq>])) : undefined)
          .orderBy(desc(bans.createdAt))
          .limit(input?.limit ?? 50);
        // Console readability: an account ban is a uid, which names nobody.
        const uids = rows.filter((r: (typeof rows)[number]) => r.scope === "account").map((r: (typeof rows)[number]) => r.value);
        const names = new Map<string, string | null>();
        if (uids.length > 0) {
          const userRows = await ctx.db
            .select({ id: users.id, displayName: users.displayName })
            .from(users)
            .where(inArray(users.id, uids));
          for (const u of userRows as Array<{ id: string; displayName: string | null }>) names.set(u.id, u.displayName);
        }
        return rows.map((r: (typeof rows)[number]) => ({
          id: r.id,
          scope: r.scope,
          value: r.value,
          displayName: names.get(r.value) ?? null,
          reason: r.reason,
          notes: r.notes,
          createdBy: r.createdBy,
          createdAt: r.createdAt.toISOString(),
          expiresAt: r.expiresAt?.toISOString() ?? null,
          revokedAt: r.revokedAt?.toISOString() ?? null,
          revokedBy: r.revokedBy,
          active: r.revokedAt === null && (r.expiresAt === null || r.expiresAt.getTime() > now.getTime()),
        }));
      }),

    /**
     * Write the ban. Account bans name the player the way every other admin
     * procedure does (playerId uuid, insignia.grant style) or by raw uid for
     * accounts that never joined a season; ip/device bans name the machine.
     *
     * A PERMANENT ban (no expiresAt) is destructive by the S1.8 doctrine —
     * it ends an account with no clock on it — so it arms with a name-typed
     * confirm exactly like galaxies.nuke: `confirmName` must equal the
     * target's handle/display name (account) or the banned value (ip/device).
     * Temporary bans need no confirm; they lapse on their own.
     */
    ban: operatorProcedure
      .input(
        z
          .object({
            playerId: z.string().uuid().optional(),
            userId: z.string().min(1).max(128).optional(),
            scope: z.enum(["account", "ip", "device"]).default("account"),
            /** ip/device only: the CIDR or device key. Account scope resolves its own value. */
            value: z.string().min(1).max(128).optional(),
            reason: z.string().min(1).max(500),
            notes: z.string().max(1000).optional(),
            /** ISO instant; omitted = PERMANENT (and then confirmName is required). */
            expiresAt: z.string().datetime().optional(),
            confirmName: z.string().max(128).optional(),
          })
          .refine((v) => (v.scope === "account" ? (v.playerId ? 1 : 0) + (v.userId ? 1 : 0) === 1 : !!v.value), {
            message: "Account bans take exactly one of playerId or userId; ip/device bans take value",
          })
      )
      .output(
        z.object({
          banId: z.string(),
          scope: z.string(),
          value: z.string(),
          expiresAt: z.string().nullable(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        // Resolve WHAT is banned + the name the confirm has to match.
        let value: string;
        let label: string;
        let handle: string | null = null;
        let playerId: string | null = null;
        if (input.scope === "account") {
          if (input.playerId) {
            const [target] = await ctx.db
              .select({ id: players.id, userId: players.userId, handle: players.handle })
              .from(players)
              .where(eq(players.id, input.playerId))
              .limit(1);
            if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "No such player" });
            value = target.userId;
            handle = target.handle;
            playerId = target.id;
          } else {
            value = input.userId!;
          }
          const [user] = await ctx.db
            .select({ id: users.id, displayName: users.displayName })
            .from(users)
            .where(eq(users.id, value))
            .limit(1);
          // Refuse to ban a uid nobody has ever signed in as: a typo'd ban is
          // silent (it blocks nothing) and rots in the table forever.
          if (!user) throw new TRPCError({ code: "NOT_FOUND", message: "No such account" });
          label = handle ?? user.displayName ?? value;
          if (value === ctx.auth.uid) throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot ban yourself" });
        } else {
          value = input.value!;
          label = value;
        }

        const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
        if (expiresAt && expiresAt.getTime() <= Date.now()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "expiresAt must be in the future (omit it for a permanent ban)" });
        }
        if (!expiresAt && input.confirmName !== label) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Permanent bans are name-confirmed: type "${label}" to arm`,
          });
        }

        // One live ban per target: a second row would enforce nothing new and
        // would make revoke a game of whack-a-mole.
        const [existing] = await ctx.db
          .select({ id: bans.id })
          .from(bans)
          .where(
            and(
              eq(bans.scope, input.scope),
              eq(bans.value, value),
              isNull(bans.revokedAt),
              or(isNull(bans.expiresAt), gt(bans.expiresAt, new Date()))
            )
          )
          .limit(1);
        if (existing) throw new TRPCError({ code: "CONFLICT", message: "That target already has a live ban" });

        // The INSERT is the whole enforcement act: the read path refuses the
        // next HTTP call and the table trigger drops the live streams.
        const [row] = await ctx.db
          .insert(bans)
          .values({
            scope: input.scope,
            value,
            reason: input.reason,
            ...(input.notes ? { notes: input.notes } : {}),
            createdBy: ctx.auth.uid,
            expiresAt,
          })
          .returning();
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "ban.create",
          // Account bans are searchable by the uid they end; machine bans by value.
          targetKind: input.scope === "account" ? "user" : "ban",
          targetId: value,
          after: {
            banId: row!.id,
            scope: input.scope,
            value,
            reason: input.reason,
            notes: input.notes ?? null,
            expiresAt: expiresAt?.toISOString() ?? null,
            permanent: expiresAt === null,
            handle,
            playerId,
          },
        });
        return { banId: row!.id, scope: row!.scope, value: row!.value, expiresAt: expiresAt?.toISOString() ?? null };
      }),

    /**
     * Bulk ACCOUNT bans — cohort enforcement (2026-08-30, born from the 11
     * name.number@gmail signup bots). One paste of uids, one reason, one
     * audit row. Account scope only: machine bans are rare and careful.
     *
     * The S1.8 destructive-op doctrine translates: a single permanent ban is
     * NAME-confirmed; a permanent batch is COUNT-confirmed — `confirmCount`
     * must equal the number of uids actually submitted, so the operator has
     * typed exactly what they are destroying. Timed batches lapse on their
     * own and need no confirm, same as the single path.
     *
     * Per-uid failures skip-and-report instead of failing the batch: a
     * cohort paste with one typo should ban the other ten and SAY so.
     * Inserts share one transaction; the 0044 trigger fires per row, so live
     * streams drop exactly as they do for single bans.
     */
    banBulk: operatorProcedure
      .input(
        z.object({
          userIds: z.array(z.string().trim().min(1).max(128)).min(1).max(100),
          reason: z.string().min(1).max(500),
          notes: z.string().max(1000).optional(),
          /** ISO instant; omitted = PERMANENT (and then confirmCount is required). */
          expiresAt: z.string().datetime().optional(),
          confirmCount: z.number().int().optional(),
        })
      )
      .output(
        z.object({
          banned: z.array(z.object({ banId: z.string(), value: z.string(), displayName: z.string().nullable() })),
          skipped: z.array(z.object({ value: z.string(), reason: z.enum(["unknown_account", "already_banned", "self"]) })),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const userIds = [...new Set(input.userIds.map((u) => u.trim()))];
        const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
        if (expiresAt && expiresAt.getTime() <= Date.now()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "expiresAt must be in the future (omit it for permanent bans)" });
        }
        if (!expiresAt && input.confirmCount !== userIds.length) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Permanent bulk bans are count-confirmed: type ${userIds.length} to arm`,
          });
        }

        // Same footgun guards as the single path, resolved set-wise.
        const userRows = (await ctx.db
          .select({ id: users.id, displayName: users.displayName })
          .from(users)
          .where(inArray(users.id, userIds))) as Array<{ id: string; displayName: string | null }>;
        const known = new Map(userRows.map((u) => [u.id, u.displayName]));
        const liveRows = (await ctx.db
          .select({ value: bans.value })
          .from(bans)
          .where(
            and(
              eq(bans.scope, "account"),
              inArray(bans.value, userIds),
              isNull(bans.revokedAt),
              or(isNull(bans.expiresAt), gt(bans.expiresAt, new Date()))
            )
          )) as Array<{ value: string }>;
        const alreadyBanned = new Set(liveRows.map((r) => r.value));

        const skipped: Array<{ value: string; reason: "unknown_account" | "already_banned" | "self" }> = [];
        const toBan: string[] = [];
        for (const uid of userIds) {
          if (uid === ctx.auth.uid) skipped.push({ value: uid, reason: "self" });
          else if (!known.has(uid)) skipped.push({ value: uid, reason: "unknown_account" });
          else if (alreadyBanned.has(uid)) skipped.push({ value: uid, reason: "already_banned" });
          else toBan.push(uid);
        }

        const banned: Array<{ banId: string; value: string; displayName: string | null }> = [];
        if (toBan.length > 0) {
          // One multi-row INSERT = atomic; the 0044 trigger fires per row.
          const rows = await ctx.db
            .insert(bans)
            .values(
              toBan.map((value) => ({
                scope: "account",
                value,
                reason: input.reason,
                ...(input.notes ? { notes: input.notes } : {}),
                createdBy: ctx.auth.uid,
                expiresAt,
              }))
            )
            .returning({ id: bans.id, value: bans.value });
          for (const r of rows as Array<{ id: string; value: string }>) {
            banned.push({ banId: r.id, value: r.value, displayName: known.get(r.value) ?? null });
          }
          await audit(ctx.db, {
            actorUserId: ctx.auth.uid,
            action: "ban.createBulk",
            targetKind: "user",
            targetId: `${banned.length} accounts`,
            after: {
              reason: input.reason,
              notes: input.notes ?? null,
              expiresAt: expiresAt?.toISOString() ?? null,
              permanent: expiresAt === null,
              banned: banned.map((b) => ({ banId: b.banId, value: b.value })),
              skipped,
            },
          });
        }
        return { banned, skipped };
      }),

    /**
     * Lift a ban. Sets revoked_at/revoked_by — the same columns the read path
     * and the trigger check — so access returns on the account's next call.
     * (The trigger fires on this UPDATE too and correctly stays quiet: a
     * revoked row revokes nothing.)
     */
    revoke: operatorProcedure
      .input(z.object({ banId: z.string().uuid(), note: z.string().max(500).optional() }))
      .output(z.object({ revoked: z.literal(true) }))
      .mutation(async ({ ctx, input }) => {
        const [before] = await ctx.db.select().from(bans).where(eq(bans.id, input.banId)).limit(1);
        if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "No such ban" });
        if (before.revokedAt) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "That ban is already revoked" });
        await ctx.db
          .update(bans)
          .set({ revokedAt: new Date(), revokedBy: ctx.auth.uid })
          .where(eq(bans.id, input.banId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "ban.revoke",
          targetKind: before.scope === "account" ? "user" : "ban",
          targetId: before.value,
          before: {
            banId: before.id,
            scope: before.scope,
            value: before.value,
            reason: before.reason,
            createdBy: before.createdBy,
            expiresAt: before.expiresAt?.toISOString() ?? null,
          },
          after: { note: input.note ?? null },
        });
        return { revoked: true as const };
      }),
  }),

  /** Meta-social spec §1 moderation floor: the report queue + message delete. */
  social: router({
    reports: adminProcedure
      .input(z.object({ status: z.enum(["pending", "resolved"]).default("pending"), limit: z.number().int().min(1).max(200).default(50) }).optional())
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select()
          .from(moderationReports)
          .where(eq(moderationReports.status, input?.status ?? "pending"))
          .orderBy(desc(moderationReports.id))
          .limit(input?.limit ?? 50);
        return rows.map((r: (typeof rows)[number]) => ({
          id: r.id,
          galaxyId: r.galaxyId,
          kind: r.kind,
          corpMessageId: r.corpMessageId,
          galaxyMessageId: r.galaxyMessageId,
          hailMessageId: r.hailMessageId,
          snapshot: r.snapshot,
          reason: r.reason,
          status: r.status,
          createdAt: r.createdAt.toISOString(),
        }));
      }),

    resolveReport: moderatorProcedure
      .input(z.object({ reportId: z.number().int().positive(), resolution: z.string().min(1).max(500) }))
      .mutation(async ({ ctx, input }) => {
        const [row] = await ctx.db
          .update(moderationReports)
          .set({ status: "resolved", resolution: input.resolution, resolvedBy: ctx.auth.uid, resolvedAt: new Date() })
          .where(and(eq(moderationReports.id, input.reportId), eq(moderationReports.status, "pending")))
          .returning();
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "No pending report with that id" });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "social.report.resolve",
          targetKind: "moderation_report",
          targetId: String(input.reportId),
          after: { resolution: input.resolution },
        });
        return { resolved: true };
      }),

    /** Hide a Galaxy post or a hail message (S10): evidence stays, clients drop it live, pending reports resolve. */
    hideMessage: moderatorProcedure
      .input(z.object({ kind: z.enum(["galaxy_message", "hail_message"]), messageId: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }))
      .mutation(async ({ ctx, input }) => {
        try {
          const result = await hideMessage(ctx.db, { kind: input.kind, messageId: input.messageId, by: ctx.auth.uid, reason: input.reason });
          await audit(ctx.db, {
            actorUserId: ctx.auth.uid,
            action: "social.message.hide",
            targetKind: input.kind,
            targetId: String(input.messageId),
            before: result.snapshot,
            after: { reason: input.reason, reportsResolved: result.reportsResolved },
          });
          return { hidden: true as const, reportsResolved: result.reportsResolved };
        } catch (err) {
          rethrowModeration(err);
        }
      }),

    restoreMessage: moderatorProcedure
      .input(z.object({ kind: z.enum(["galaxy_message", "hail_message"]), messageId: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        try {
          await restoreMessage(ctx.db, { kind: input.kind, messageId: input.messageId });
          await audit(ctx.db, { actorUserId: ctx.auth.uid, action: "social.message.restore", targetKind: input.kind, targetId: String(input.messageId) });
          return { restored: true as const };
        } catch (err) {
          rethrowModeration(err);
        }
      }),

    /** Silence (S8): the player cannot post on ANY chat surface until `until`. 1h / 24h / 7d / season. */
    silence: moderatorProcedure
      .input(z.object({ playerId: z.string().uuid(), duration: z.enum(["1h", "24h", "7d", "season"]), reason: z.string().trim().min(1).max(500) }))
      .mutation(async ({ ctx, input }) => {
        try {
          const result = await silencePlayer(ctx.db, { playerId: input.playerId, duration: input.duration, reason: input.reason, by: ctx.auth.uid });
          await audit(ctx.db, {
            actorUserId: ctx.auth.uid,
            action: "social.silence",
            targetKind: "player",
            targetId: input.playerId,
            after: { silenceId: result.silenceId, until: result.until, duration: input.duration, reason: input.reason, handle: result.handle },
          });
          return result;
        } catch (err) {
          rethrowModeration(err);
        }
      }),

    revokeSilence: moderatorProcedure
      .input(z.object({ silenceId: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        try {
          const result = await revokeSilence(ctx.db, { silenceId: input.silenceId, by: ctx.auth.uid });
          await audit(ctx.db, { actorUserId: ctx.auth.uid, action: "social.silence.revoke", targetKind: "player", targetId: result.playerId, after: { silenceId: input.silenceId } });
          return { revoked: true as const };
        } catch (err) {
          rethrowModeration(err);
        }
      }),

    silences: adminProcedure.input(z.object({ galaxyId: z.string().optional() }).optional()).query(async ({ ctx, input }) => {
      return await listSilences(ctx.db, input?.galaxyId ? { galaxyId: input.galaxyId } : {});
    }),

    deleteCorpMessage: moderatorProcedure
      .input(z.object({ messageId: z.number().int().positive(), reason: z.string().min(1).max(500) }))
      .mutation(async ({ ctx, input }) => {
        const [message] = await ctx.db.select().from(corpMessages).where(eq(corpMessages.id, input.messageId)).limit(1);
        if (!message) throw new TRPCError({ code: "NOT_FOUND", message: "No such message" });
        await ctx.db.delete(corpMessages).where(eq(corpMessages.id, input.messageId));
        // Corp-lane event so connected members drop it from their view.
        await ctx.db.insert(outboxEvents).values({
          galaxyId: message.galaxyId,
          playerId: null,
          eventType: "CorpMessageDeleted",
          payload: { corpId: message.corpId, messageId: message.id },
        });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "social.message.delete",
          targetKind: "corp_message",
          targetId: String(input.messageId),
          before: { handle: message.handle, body: message.body },
          after: { reason: input.reason },
        });
        return { deleted: true };
      }),
  }),

  /**
   * Economy ledger (#332): credits minted (faucets) vs destroyed (sinks) per
   * UTC day for one galaxy — the measurement every tuning lever is tuned
   * against. Read-only, so every console role may see it.
   */
  economy: router({
    ledger: adminProcedure
      .input(z.object({ galaxyId: z.string().min(1), days: z.number().int().min(1).max(90).default(30) }))
      .output(
        z.object({
          galaxyId: z.string(),
          from: z.string(),
          to: z.string(),
          days: z.array(
            z.object({
              day: z.string(),
              faucets: z.number(),
              sinks: z.number(),
              net: z.number(),
              topFaucet: z.object({ category: z.string(), amount: z.number() }).nullable(),
              topSink: z.object({ category: z.string(), amount: z.number() }).nullable(),
            })
          ),
          totals: z.object({ faucets: z.number(), sinks: z.number(), net: z.number() }),
          categories: z.array(
            z.object({
              category: z.string(),
              label: z.string(),
              kind: z.enum(["faucet", "sink"]),
              amount: z.number(),
              entries: z.number(),
            })
          ),
        })
      )
      .query(({ ctx, input }) => readCreditLedger(ctx.db, input)),

    /**
     * #382: the galaxy's bond pool (sink-funded — the bank never mints) and
     * what it owes: outstanding principal and the most the outstanding bonds
     * could claim (Σ caps). Read-only.
     */
    bankPool: adminProcedure
      .input(z.object({ galaxyId: z.string().min(1) }))
      .output(
        z.object({
          balance: z.number(),
          totalIn: z.number(),
          totalPaid: z.number(),
          totalBurned: z.number(),
          outstandingPrincipal: z.number(),
          outstandingBonds: z.number(),
          outstandingYieldCap: z.number(),
          holders: z.number(),
        })
      )
      .query(({ ctx, input }) => bankPoolSummary(ctx.db, input.galaxyId)),
  }),

  audit: router({
    list: adminProcedure
      .input(z.object({ limit: z.number().int().min(1).max(200).default(50), action: z.string().optional() }).optional())
      .output(
        z.array(
          z.object({
            actorUserId: z.string(),
            action: z.string(),
            targetKind: z.string(),
            targetId: z.string(),
            createdAt: z.string(),
          })
        )
      )
      .query(async ({ ctx, input }) => {
        const rows = await ctx.db
          .select()
          .from(auditLog)
          .where(input?.action ? eq(auditLog.action, input.action) : undefined)
          .orderBy(desc(auditLog.occurredAt))
          .limit(input?.limit ?? 50);
        return rows.map((r: typeof rows[number]) => ({
          actorUserId: r.actorUserId,
          action: r.action,
          targetKind: r.targetKind,
          targetId: r.targetId,
          createdAt: r.occurredAt.toISOString(),
        }));
      }),
  }),

  health: adminProcedure
    .output(
      z.object({
        outboxBacklog: z.number(),
        oldestUnprocessedAgeSeconds: z.number().nullable(),
        activeGalaxies: z.number(),
        /** Chat pulse (v0.3 §7.1): 24 hourly buckets, oldest → newest — a spam wave shows here before the complaints. */
        chat: z.object({ messagesByHour: z.array(z.number()), reportsByHour: z.array(z.number()) }),
        // App Check soft-enforce readout (2026-08-05). THIS INSTANCE ONLY —
        // Cloud Run runs up to 5, and the counters are in-process, so this is
        // a smoke signal for the console. The go/no-go gate is the log-based
        // metric over `appcheck.observe` (see the enforcement runbook).
        appCheck: z.object({
          mode: z.enum(["enforcing", "soft"]),
          windowMinutes: z.number(),
          total: z.number(),
          verified: z.number(),
          missing: z.number(),
          invalid: z.number(),
          // Served unattested via the onboarding allowlist. Excluded from
          // verifiedRatio's denominator — enforcement can't 401 them.
          exempt: z.number(),
          verifiedRatio: z.number().nullable(),
          byFamily: z.array(
            z.object({
              family: z.enum(CLIENT_FAMILIES as unknown as [string, ...string[]]),
              total: z.number(),
              verified: z.number(),
              missing: z.number(),
              invalid: z.number(),
              exempt: z.number(),
              verifiedRatio: z.number().nullable(),
            })
          ),
        }),
      })
    )
    .query(async ({ ctx }) => {
      const [backlog] = await ctx.db
        .select({
          n: dsql<number>`count(*)::int`,
          oldest: dsql<string | null>`min(${outboxEvents.createdAt})`,
        })
        .from(outboxEvents)
        .where(isNull(outboxEvents.processedAt));
      const [active] = await ctx.db
        .select({ n: dsql<number>`count(*)::int` })
        .from(galaxies)
        .where(eq(galaxies.status, "active"));
      return {
        outboxBacklog: backlog?.n ?? 0,
        oldestUnprocessedAgeSeconds: backlog?.oldest ? Math.floor((Date.now() - new Date(backlog.oldest).getTime()) / 1000) : null,
        activeGalaxies: active?.n ?? 0,
        chat: await chatActivity(ctx.db),
        appCheck: appCheckWindowSummary(),
      };
    }),

  /**
   * Season pacing (#331) — the tuning readout over `xp_daily`: median/p90
   * XP/day by source, trade's share, per-captain rows with a projected max-
   * level date on the galaxy's OWN pinned curve, and casual/regular/hardcore
   * buckets. Read-only, so viewer+. Defaults to the newest active galaxy.
   */
  pacing: adminProcedure
    .input(
      z.object({
        galaxyId: z.string().optional(),
        windowDays: z.union([z.literal(7), z.literal(14), z.literal(30)]).default(7),
      })
    )
    .query(async ({ ctx, input }) => {
      const galaxyId =
        input.galaxyId ??
        (
          await ctx.db
            .select({ id: galaxies.id })
            .from(galaxies)
            .where(eq(galaxies.status, "active"))
            .orderBy(desc(galaxies.createdAt))
            .limit(1)
        )[0]?.id;
      if (!galaxyId) return null;
      const [galaxy] = await ctx.db
        .select({ id: galaxies.id, name: galaxies.name, status: galaxies.status, seasonEndAt: seasons.endAt })
        .from(galaxies)
        .leftJoin(seasons, eq(seasons.galaxyId, galaxies.id))
        .where(eq(galaxies.id, galaxyId))
        .orderBy(desc(seasons.createdAt))
        .limit(1);
      if (!galaxy) throw new TRPCError({ code: "NOT_FOUND", message: `No galaxy ${galaxyId}` });

      const now = new Date();
      const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const windowStart = new Date(today.getTime() - input.windowDays * 86_400_000);
      const isoDay = (d: Date) => d.toISOString().slice(0, 10);

      const [curve, roster, xpRows, actionRows] = await Promise.all([
        getProgressionConfig(ctx.db, galaxyId).then((c) => c.curve),
        ctx.db
          .select({
            playerId: players.id,
            handle: players.handle,
            level: players.level,
            xp: players.xp,
            joinedAt: players.joinedAt,
            leftAt: players.leftAt,
          })
          .from(players)
          .where(and(eq(players.galaxyId, galaxyId), or(isNull(players.leftAt), gte(players.leftAt, windowStart)))),
        ctx.db
          .select({ playerId: xpDaily.playerId, source: xpDaily.source, gained: dsql<number>`sum(${xpDaily.gained})::bigint` })
          .from(xpDaily)
          .where(and(eq(xpDaily.galaxyId, galaxyId), gte(xpDaily.day, isoDay(windowStart)), dsql`${xpDaily.day} < ${isoDay(today)}`))
          .groupBy(xpDaily.playerId, xpDaily.source),
        ctx.db
          .select({ playerId: gameLog.playerId, n: dsql<number>`count(*)::int` })
          .from(gameLog)
          .where(
            and(
              eq(gameLog.galaxyId, galaxyId),
              inArray(gameLog.action, [...TURN_SPENDING_ACTIONS]),
              gte(gameLog.at, windowStart),
              dsql`${gameLog.at} < ${today.toISOString()}`
            )
          )
          .groupBy(gameLog.playerId),
      ]);

      const gained = new Map<string, Partial<Record<XpSource, number>>>();
      for (const r of xpRows) {
        const m = gained.get(r.playerId) ?? {};
        m[r.source as XpSource] = Number(r.gained);
        gained.set(r.playerId, m);
      }
      const actions = new Map(actionRows.map((r: (typeof actionRows)[number]) => [r.playerId, r.n]));

      return {
        galaxy: { id: galaxy.id, name: galaxy.name, status: galaxy.status },
        ...computePacing({
          players: roster.map((p: (typeof roster)[number]) => ({
            ...p,
            gained: gained.get(p.playerId) ?? {},
            actions: actions.get(p.playerId) ?? 0,
          })),
          windowDays: input.windowDays,
          today,
          curve,
          seasonEndAt: galaxy.seasonEndAt,
        }),
      };
    }),

  // -------------------------------------------------------------------------
  // Platform safety rails (gap inventory #16 maintenance / #17 client gate).
  //
  // Both write through setGameConfig, so they inherit versioned history, the
  // pg_notify hot-reload, and the config audit trail — they are not a private
  // side channel. They are ALSO the one admin surface that stays reachable
  // while maintenance is up (repos/platform.ts): never wall yourself away
  // from the switch.
  // -------------------------------------------------------------------------
  platform: router({
    status: adminProcedure
      .output(
        z.object({
          maintenance: z.object({ enabled: z.boolean(), message: z.string(), allowAdmins: z.boolean() }),
          clientGate: z.object({ minVersion: z.string(), minVersionCode: z.number(), updateMessage: z.string() }),
        })
      )
      .query(async ({ ctx }) => getPlatformConfig(ctx.db)),

    setMaintenance: operatorProcedure
      .input(
        z.object({
          enabled: z.boolean(),
          message: z.string().trim().min(1).max(MAINTENANCE_MESSAGE_MAX),
          allowAdmins: z.boolean(),
        })
      )
      .output(z.object({ version: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const before = await getPlatformConfig(ctx.db);
        const value: MaintenanceConfig = { enabled: input.enabled, message: input.message, allowAdmins: input.allowAdmins };
        const errors = validateMaintenanceConfig(value);
        if (errors.length > 0) throw new TRPCError({ code: "BAD_REQUEST", message: errors.join("\n") });
        const result = await setGameConfig(ctx.db, {
          scope: "global",
          key: MAINTENANCE_CONFIG_KEY,
          value,
          updatedBy: ctx.auth.uid,
          changeNote: input.enabled ? "maintenance ON" : "maintenance OFF",
        });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "platform.setMaintenance",
          targetKind: "game_config",
          targetId: `global/${MAINTENANCE_CONFIG_KEY}`,
          before: before.maintenance,
          after: value,
        });
        clearConfigCache();
        return result;
      }),

    /**
     * ARM / DISARM the force-update gate. `minVersion: "0.0.0"` +
     * `minVersionCode: 0` is the shipped, inert state — that is also how you
     * disarm. See docs/runbooks/platform-safety-rails.md before raising it: this
     * is the one knob that can lock the entire field out of the game.
     */
    setClientGate: operatorProcedure
      .input(
        z.object({
          minVersion: z.string().trim().max(32),
          minVersionCode: z.number().int().min(0).max(1_000_000),
          updateMessage: z.string().max(MAINTENANCE_MESSAGE_MAX).default(""),
        })
      )
      .output(z.object({ version: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const before = await getPlatformConfig(ctx.db);
        const value: ClientGateConfig = {
          minVersion: input.minVersion,
          minVersionCode: input.minVersionCode,
          updateMessage: input.updateMessage,
        };
        // Reject at the door rather than storing a value the fail-open
        // normalizer would silently drop back to 0.0.0 — an operator who
        // typed "v2.1" deserves to be told, not quietly ignored.
        const errors = validateClientGateConfig(value);
        if (errors.length > 0) throw new TRPCError({ code: "BAD_REQUEST", message: errors.join("\n") });
        const result = await setGameConfig(ctx.db, {
          scope: "global",
          key: CLIENT_GATE_CONFIG_KEY,
          value,
          updatedBy: ctx.auth.uid,
          changeNote: `client gate → ${input.minVersion} / code ${input.minVersionCode}`,
        });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "platform.setClientGate",
          targetKind: "game_config",
          targetId: `global/${CLIENT_GATE_CONFIG_KEY}`,
          before: before.clientGate,
          after: value,
        });
        clearConfigCache();
        return result;
      }),
  }),

  // -------------------------------------------------------------------------
  // Admin roster (gap inventory #19). Nothing in the shipped code ever
  // inserted an `admin_users` row except tests and the ADMIN_BOOTSTRAP_UID
  // env seed in apps/game/src/index.ts — so first-admin and every later
  // grant/revoke were manual psql. This is the console path; the env seed
  // stays as the zero-console cold-start (they are complementary).
  // -------------------------------------------------------------------------
  admins: router({
    /** Who am I on the roster — the console shows the badge and greys out what the role can't do. */
    me: adminProcedure.output(z.object({ userId: z.string(), role: z.enum(ADMIN_ROLES) })).query(({ ctx }) => ({
      userId: ctx.auth.uid,
      role: ctx.admin.role,
    })),
    list: adminProcedure
      .output(
        z.array(
          z.object({
            userId: z.string(),
            role: z.string(),
            displayName: z.string().nullable(),
            email: z.string().nullable(),
            createdAt: z.string(),
            createdBy: z.string().nullable(),
            notes: z.string().nullable(),
          })
        )
      )
      .query(async ({ ctx }) => {
        const rows = await ctx.db
          .select({
            userId: adminUsers.userId,
            role: adminUsers.role,
            displayName: users.displayName,
            email: users.email,
            createdAt: adminUsers.createdAt,
            createdBy: adminUsers.createdBy,
            notes: adminUsers.notes,
          })
          .from(adminUsers)
          .leftJoin(users, eq(users.id, adminUsers.userId))
          .orderBy(adminUsers.createdAt);
        return rows.map((r: typeof rows[number]) => ({
          userId: r.userId,
          role: r.role as string,
          displayName: r.displayName,
          email: r.email,
          createdAt: r.createdAt.toISOString(),
          createdBy: r.createdBy,
          notes: r.notes,
        }));
      }),

    /**
     * Promote by Firebase uid OR by in-season player id (the id the roster
     * and dossier surfaces hand you — an operator should never have to go
     * find a uid). Idempotent: re-granting updates the role.
     */
    grant: ownerProcedure
      .input(
        z
          .object({
            userId: z.string().min(1).max(128).optional(),
            playerId: z.string().uuid().optional(),
            role: z.enum(ADMIN_ROLES).default("admin"),
            notes: z.string().max(500).optional(),
          })
          .refine((v) => !!v.userId !== !!v.playerId, { message: "Pass exactly one of userId or playerId" })
      )
      .output(z.object({ userId: z.string(), role: z.string(), created: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const userId = await resolveAdminTargetUserId(ctx.db, input);
        const [existing] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.userId, userId)).limit(1);
        await ctx.db
          .insert(adminUsers)
          .values({ userId, role: input.role, createdBy: ctx.auth.uid, ...(input.notes ? { notes: input.notes } : {}) })
          .onConflictDoUpdate({ target: adminUsers.userId, set: { role: input.role, notes: input.notes ?? null } });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "admins.grant",
          targetKind: "admin_user",
          targetId: userId,
          before: existing ? { role: existing.role } : null,
          after: { role: input.role, notes: input.notes ?? null },
        });
        return { userId, role: input.role, created: !existing };
      }),

    /**
     * Demote. Refuses to remove the LAST admin — an empty `admin_users` is a
     * locked console, and the only ways back are the env seed + a redeploy or
     * psql. (`bootstrapSelf` below exists for the case where that already
     * happened, but "don't get there" is cheaper.)
     */
    revoke: ownerProcedure
      .input(z.object({ userId: z.string().min(1).max(128) }))
      .output(z.object({ userId: z.string(), removed: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const [existing] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.userId, input.userId)).limit(1);
        if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "That user is not an admin" });
        const [adminCount] = await ctx.db.select({ n: dsql<number>`count(*)::int` }).from(adminUsers);
        const n = adminCount?.n ?? 0;
        if (n <= 1) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Cannot revoke the last admin — grant someone else first",
          });
        }
        await ctx.db.delete(adminUsers).where(eq(adminUsers.userId, input.userId));
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "admins.revoke",
          targetKind: "admin_user",
          targetId: input.userId,
          before: { role: existing.role, createdBy: existing.createdBy },
          after: null,
        });
        return { userId: input.userId, removed: true };
      }),

    /**
     * Is the roster empty? An UNAUTHENTICATED-adjacent probe (any signed-in
     * user may ask) so the console can offer the bootstrap button instead of
     * showing a bare FORBIDDEN wall on a fresh stack. It leaks one bit — and
     * that bit is only ever `true` on a stack with no admins at all, where
     * there is nothing yet to protect.
     */
    bootstrapAvailable: authedProcedure.output(z.object({ available: z.boolean() })).query(async ({ ctx }) => {
      // Never on a self-hosted server — see bootstrapSelf. Answered without a read.
      if (isSelfHosted()) return { available: false };
      const [adminCount] = await ctx.db.select({ n: dsql<number>`count(*)::int` }).from(adminUsers);
      return { available: (adminCount?.n ?? 0) === 0 };
    }),

    /**
     * FIRST-ADMIN SELF-PROMOTION — the v1 pattern from
     * `functions/src/migrations/fixAdminNotifications.ts:114-160`: allowed
     * ONLY while `admin_users` is completely empty. The instant the first row
     * exists this is a permanent FORBIDDEN, so it cannot be a privilege
     * escalation on a running stack.
     *
     * The table lock makes "empty" a real check rather than a hopeful one:
     * two simultaneous claimants cannot both win.
     *
     * REFUSED ON A SELF-HOSTED SERVER (SELF_HOSTED=1). The hosted game's
     * roster is never empty, so there "first caller wins" is only ever a way
     * back from an accident. A freshly installed BBS, though, starts with an
     * empty roster and may be reachable from the internet — the first
     * stranger to sign up could call this and own the server. There, the
     * first owner is made with the one-time setup code in the server log
     * (`setup.claim`), by the unattended variables, or from a shell on the
     * box (`bbs make-sysop`) — repos/setup.ts lists them. The refusal comes
     * before anything is read.
     */
    bootstrapSelf: authedProcedure
      .input(z.object({ confirm: z.literal("BOOTSTRAP") }))
      .output(z.object({ userId: z.string(), role: z.string() }))
      .mutation(async ({ ctx }) => {
        if (isSelfHosted()) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "On a self-hosted BBS the first owner is created with the setup code from the server log.",
          });
        }
        const [user] = await ctx.db.select().from(users).where(eq(users.id, ctx.auth.uid)).limit(1);
        // admin_users.user_id is FK'd to users.id — no profile, no promotion.
        if (!user) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Bootstrap your player profile first" });
        await ctx.db.transaction(async (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => {
          await tx.execute(dsql`lock table admin_users in exclusive mode`);
          const [adminCount] = await tx.select({ n: dsql<number>`count(*)::int` }).from(adminUsers);
          if ((adminCount?.n ?? 0) > 0) {
            throw new TRPCError({ code: "FORBIDDEN", message: "Admins already exist — ask one of them for a grant" });
          }
          await tx
            .insert(adminUsers)
            .values({ userId: ctx.auth.uid, role: "owner", createdBy: "self-bootstrap", notes: "first admin (empty roster)" });
        });
        await audit(ctx.db, {
          actorUserId: ctx.auth.uid,
          action: "admins.bootstrapSelf",
          targetKind: "admin_user",
          targetId: ctx.auth.uid,
          before: null,
          after: { role: "owner", reason: "empty roster" },
        });
        return { userId: ctx.auth.uid, role: "owner" };
      }),
  }),

  // -------------------------------------------------------------------------
  // Built-in accounts desk (self-hosted servers, AUTH_MODE=local): find an
  // account, issue a reset code, disable / enable, sign out everywhere. The
  // procedures, their role rules and their audit rows are in
  // ./adminAccounts.ts; on the hosted game they all answer PRECONDITION_FAILED.
  // -------------------------------------------------------------------------
  accounts: buildAdminAccountsRouter({ operatorProcedure, audit }),
});

/** uid | in-season player id → the uid an admin_users row can reference. */
async function resolveAdminTargetUserId(
  db: Db,
  input: { userId?: string | undefined; playerId?: string | undefined }
): Promise<string> {
  if (input.userId) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).limit(1);
    if (!user) {
      throw new TRPCError({ code: "NOT_FOUND", message: "No account with that uid — they must sign in once first" });
    }
    return user.id;
  }
  const [player] = await db.select({ userId: players.userId }).from(players).where(eq(players.id, input.playerId!)).limit(1);
  if (!player) throw new TRPCError({ code: "NOT_FOUND", message: "No player with that id" });
  return player.userId;
}
