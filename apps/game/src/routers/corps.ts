/**
 * Corp router — S1.3 C3 module. Formation, membership (open/request/invite),
 * management ladder, bank. Fleet combat and corp Starbase pooling arrive with
 * their legs; corp chat belongs to the meta-social spec.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Db } from "@bbs/db";
import {
  router,
  corpBankInput,
  corpBankOutput,
  corpCreateInput,
  corpDecisionInput,
  corpIdInput,
  corpInviteOutput,
  corpInvitesOutput,
  corpJoinOutput,
  corpLedgerInput,
  corpLedgerOutput,
  corpListOutput,
  corpProfileOutput,
  corpAlignment,
  corpRoleInput,
  corpSetAlignmentInput,
  corpSettingsInput,
  corpSummary,
  corpTargetInput,
  corpViewOutput,
  playerState,
} from "@bbs/contracts";
import {
  CORP_ALIGNMENTS,
  bannerAllowsMember,
  corpJoinTolerance,
  normalizePolicies,
  toCorpAlignment,
  type CorpPolicies,
  chatConfig,
} from "@bbs/domain";
import { playerProcedure, playerStateFor } from "./player.js";
import { getActiveEnrollment, type PlayerRow } from "../repos/players.js";
import { getCorpAlignmentConfig, getFactionConfig, getProgressionConfig } from "../repos/config.js";
import { requireGate } from "../util/gates.js";
import {
  CorpError,
  corpBank,
  createCorp,
  getCorpProfile,
  getMyCorp,
  getMyInvites,
  handleRequest,
  invitePlayer,
  joinCorp,
  kickMember,
  leaveCorp,
  listCorpLedger,
  listCorpMessages,
  listCorps,
  postCorpMessage,
  reportCorpMessage,
  setCorpAlignment,
  setCorpNotice,
  setCorpSettings,
  setRole,
  type BannerGate,
  type CorpRow,
  corpPresence,
} from "../repos/corps.js";
import { getMetaSocialConfig } from "../repos/config.js";
import { PRESENCE_TTL_MS } from "./live.js";
import { activeSilence } from "../repos/moderation.js";

const CORP_ERROR_CODES: Record<CorpError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  ALREADY_IN_CORP: "CONFLICT",
  NOT_IN_CORP: "PRECONDITION_FAILED",
  NO_SUCH_CORP: "NOT_FOUND",
  NAME_TAKEN: "CONFLICT",
  BAD_NAME: "BAD_REQUEST",
  INSUFFICIENT_CREDITS: "PRECONDITION_FAILED",
  CORP_FULL: "PRECONDITION_FAILED",
  FORBIDDEN: "FORBIDDEN",
  NO_INVITE: "PRECONDITION_FAILED",
  NO_SUCH_MEMBER: "NOT_FOUND",
  LEADER_MUST_TRANSFER: "PRECONDITION_FAILED",
  BAD_AMOUNT: "BAD_REQUEST",
  INSUFFICIENT_BANK: "PRECONDITION_FAILED",
  BAD_TARGET: "PRECONDITION_FAILED",
  BAD_MESSAGE: "BAD_REQUEST",
  CHAT_RATE_LIMITED: "CONFLICT",
  CHAT_FLOOD: "CONFLICT",
  CHAT_DISABLED: "PRECONDITION_FAILED",
  SILENCED: "FORBIDDEN",
  REPORT_COOLDOWN: "CONFLICT",
  // Corp alignment spec §3.2 / §4.2.
  ALIGNMENT_BANNER: "FORBIDDEN",
  BANNER_DISABLED: "PRECONDITION_FAILED",
  SAME_BANNER: "CONFLICT",
  FLIP_COOLDOWN: "CONFLICT",
  HOLD_CONFLICT: "PRECONDITION_FAILED",
  CONFIRM_MISMATCH: "BAD_REQUEST",
};

function rethrow(err: unknown): never {
  if (err instanceof CorpError) {
    // `cause.gameCode` rides into error.data (contracts errorFormatter) so
    // the client can branch on the REASON — the banner surfaces need to tell
    // a vetting refusal apart from a full roster without sniffing strings.
    throw new TRPCError({
      code: CORP_ERROR_CODES[err.code],
      message: err.message,
      cause: Object.assign(new Error(err.message), { gameCode: err.code, ...(err.details ? { details: err.details } : {}) }),
    });
  }
  throw err;
}

async function requirePlayer(db: Parameters<typeof getActiveEnrollment>[0], userId: string): Promise<PlayerRow> {
  const enrollment = await getActiveEnrollment(db, userId);
  if (!enrollment) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You must join a season first" });
  return enrollment.player;
}

function toSummary(corp: CorpRow) {
  return {
    id: corp.id,
    name: corp.name,
    alignment: toCorpAlignment(corp.alignment),
    joinPolicy: corp.joinPolicy,
    memberCap: corp.memberCap,
    bankCredits: corp.bankCredits,
    notice: corp.notice ?? null,
    alignmentChangedAt: corp.alignmentChangedAt?.toISOString() ?? null,
  };
}

/**
 * The resolved §3 banner gate. `joinTolerance` deliberately falls back to the
 * factions spec's `dockingHostileThreshold` — ONE ±300 number, three uses —
 * so an unseeded galaxy inherits the ceiling without a console paste.
 */
async function bannerGate(db: Db, galaxyId: string): Promise<BannerGate> {
  const [config, factions] = await Promise.all([getCorpAlignmentConfig(db, galaxyId), getFactionConfig(db, galaxyId)]);
  return { config, tolerance: corpJoinTolerance(config, factions) };
}

export const corpsRouter = router({
  create: playerProcedure
    .input(corpCreateInput)
    .output(z.object({ corp: corpSummary, player: playerState }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      requireGate(await getProgressionConfig(ctx.db, player.galaxyId), player.xp, "action", "corp_create");
      try {
        const result = await createCorp(ctx.db, {
          playerId: player.id,
          name: input.name,
          gate: await bannerGate(ctx.db, player.galaxyId),
          denylist: (await getMetaSocialConfig(ctx.db, player.galaxyId)).profanityDenylist,
          ...(input.alignment !== undefined ? { alignment: input.alignment } : {}),
          ...(input.joinPolicy !== undefined ? { joinPolicy: input.joinPolicy } : {}),
        });
        return { corp: toSummary(result.corp), player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  join: playerProcedure
    .input(corpIdInput)
    .output(corpJoinOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await joinCorp(ctx.db, {
          playerId: player.id,
          corpId: input.corpId,
          gate: await bannerGate(ctx.db, player.galaxyId),
        });
        return { joined: result.joined, requested: result.requested, corp: toSummary(result.corp) };
      } catch (err) {
        rethrow(err);
      }
    }),

  leave: playerProcedure.output(z.object({ dissolved: z.boolean() })).mutation(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return await leaveCorp(ctx.db, { playerId: player.id });
    } catch (err) {
      rethrow(err);
    }
  }),

  invite: playerProcedure
    .input(corpTargetInput)
    .output(corpInviteOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const { joined } = await invitePlayer(ctx.db, {
          playerId: player.id,
          targetPlayerId: input.targetPlayerId,
          gate: await bannerGate(ctx.db, player.galaxyId),
        });
        // Inviting a player who already asked IS the approval — they are in.
        return { sent: !joined, joined };
      } catch (err) {
        rethrow(err);
      }
    }),

  handleRequest: playerProcedure
    .input(corpDecisionInput)
    .output(z.object({ joined: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        return await handleRequest(ctx.db, {
          playerId: player.id,
          targetPlayerId: input.targetPlayerId,
          decision: input.decision,
          gate: await bannerGate(ctx.db, player.galaxyId),
        });
      } catch (err) {
        rethrow(err);
      }
    }),

  kick: playerProcedure.input(corpTargetInput).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      await kickMember(ctx.db, { playerId: player.id, targetPlayerId: input.targetPlayerId });
      return { kicked: true };
    } catch (err) {
      rethrow(err);
    }
  }),

  setRole: playerProcedure.input(corpRoleInput).mutation(async ({ ctx, input }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      await setRole(ctx.db, { playerId: player.id, targetPlayerId: input.targetPlayerId, action: input.action });
      return { done: true };
    } catch (err) {
      rethrow(err);
    }
  }),

  settings: playerProcedure
    .input(corpSettingsInput)
    .output(corpSummary)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const corp = await setCorpSettings(ctx.db, {
          playerId: player.id,
          ...(input.joinPolicy !== undefined ? { joinPolicy: input.joinPolicy } : {}),
          ...(input.policies !== undefined ? { policies: input.policies as Partial<CorpPolicies> } : {}),
        });
        return toSummary(corp);
      } catch (err) {
        rethrow(err);
      }
    }),

  bank: playerProcedure
    .input(corpBankInput)
    .output(corpBankOutput)
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await corpBank(ctx.db, { playerId: player.id, action: input.action, amount: input.amount });
        return { corp: toSummary(result.corp), player: await playerStateFor(ctx.db, result.player) };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Corp alignment spec §4.1 — the leader-set banner flip: bank-only fee,
   * 7-day cooldown, blocked by a conflicting port hold, name-typed confirm,
   * audit row + public feed story. Every rule lives in the repo/domain; this
   * only resolves the config.
   */
  setAlignment: playerProcedure
    .input(corpSetAlignmentInput)
    .output(z.object({ corp: corpSummary, fee: z.number(), outOfTolerance: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const result = await setCorpAlignment(ctx.db, {
          playerId: player.id,
          actorUserId: ctx.auth.uid,
          alignment: input.alignment,
          confirmName: input.confirmName,
          gate: await bannerGate(ctx.db, player.galaxyId),
        });
        return { corp: toSummary(result.corp), fee: result.fee, outOfTolerance: result.outOfTolerance };
      } catch (err) {
        rethrow(err);
      }
    }),

  my: playerProcedure.output(corpViewOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    const view = await getMyCorp(ctx.db, player, await bannerGate(ctx.db, player.galaxyId));
    if (!view) return null;
    return {
      corp: toSummary(view.corp),
      myRole: view.myRole,
      members: view.members.map((m) => ({
        ...m,
        joinedAt: m.joinedAt.toISOString(),
        outOfBannerSince: m.outOfBannerSince?.toISOString() ?? null,
      })),
      pendingRequests: view.pendingRequests,
      policies: normalizePolicies(view.corp.policies),
      bannerStatus: {
        enabled: view.banner.enabled,
        joinTolerance: view.banner.joinTolerance,
        inTolerance: view.banner.inTolerance,
        outOfBannerSince: view.banner.outOfBannerSince?.toISOString() ?? null,
        dischargeAt: view.banner.dischargeAt?.toISOString() ?? null,
        outOfToleranceCount: view.banner.outOfToleranceCount,
        flip: {
          fee: view.banner.flip.fee,
          free: view.banner.flip.free,
          cooldownUntil: view.banner.flip.cooldownUntil?.toISOString() ?? null,
          conflicts: view.banner.flip.conflicts,
        },
      },
    };
  }),

  /**
   * The banner rules in force, for players who are NOT in a corp — the
   * create form and the browse list need the ceiling to warn before a
   * refusal, and the client must never carry its own copy of ±300.
   */
  bannerRules: playerProcedure
    .output(
      z.object({
        enabled: z.boolean(),
        joinTolerance: z.number(),
        myAlignment: z.number(),
        /** Which banners THIS record may fly — evaluated here so the client never re-implements §3.1. */
        allowedBanners: z.array(corpAlignment),
      })
    )
    .query(async ({ ctx }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      const gate = await bannerGate(ctx.db, player.galaxyId);
      return {
        enabled: gate.config.enabled,
        joinTolerance: gate.tolerance,
        myAlignment: player.alignment,
        allowedBanners: CORP_ALIGNMENTS.filter(
          (b) => !gate.config.enabled || bannerAllowsMember(b, player.alignment, gate.tolerance)
        ),
      };
    }),

  invites: playerProcedure.output(corpInvitesOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    const invites = await getMyInvites(ctx.db, player);
    return invites.map((i) => ({ ...i, invitedAt: i.invitedAt.toISOString() }));
  }),

  list: playerProcedure.output(corpListOutput).query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    const rows = await listCorps(ctx.db, player.galaxyId, player.id);
    return rows.map((row) => ({ ...row, alignment: toCorpAlignment(row.alignment) }));
  }),

  /**
   * Gap #26 — the foreign-corp read-through v1 had and v2 lost. Public face
   * only: roster, size, leadership, founded date. Treasury, policies, notice,
   * ledger and pending requests are all withheld (see getCorpProfile).
   */
  profile: playerProcedure
    .input(corpIdInput)
    .output(corpProfileOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const p = await getCorpProfile(ctx.db, player, input.corpId);
        return {
          ...p,
          foundedAt: p.foundedAt.toISOString(),
          members: p.members.map((m) => ({ ...m, joinedAt: m.joinedAt.toISOString() })),
        };
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * Gap #27 — the corp ledger. MEMBERS ONLY: it names who moved the shared
   * treasury and who was kicked by whom. Newest first, keyset-paged on `id`.
   */
  ledger: playerProcedure
    .input(corpLedgerInput)
    .output(corpLedgerOutput)
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        return await listCorpLedger(ctx.db, player, {
          corpId: input.corpId,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Corp chat (meta-social spec §1): post to the channel; the outbox fans the delta live. */
  postMessage: playerProcedure
    .input(z.object({ message: z.string().min(1).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const meta = await getMetaSocialConfig(ctx.db, player.galaxyId);
        return await postCorpMessage(ctx.db, {
          playerId: player.id,
          body: input.message,
          denylist: meta.profanityDenylist,
          config: chatConfig(meta),
        });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Corp MOTD (spec §1: Leader/Officer, 500 chars, empty clears). */
  setNotice: playerProcedure
    .input(z.object({ notice: z.string().max(500) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const meta = await getMetaSocialConfig(ctx.db, player.galaxyId);
        return await setCorpNotice(ctx.db, { playerId: player.id, notice: input.notice, denylist: meta.profanityDenylist, config: chatConfig(meta) });
      } catch (err) {
        rethrow(err);
      }
    }),

  /** Report a corp message to the moderation queue (spec §1). */
  report: playerProcedure
    .input(z.object({ messageId: z.number().int().positive(), reason: z.string().min(1).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        return await reportCorpMessage(ctx.db, { playerId: player.id, messageId: input.messageId, reason: input.reason });
      } catch (err) {
        rethrow(err);
      }
    }),

  /**
   * The channel's history (newest first), one page at a time; `before` pulls
   * older. The first page also carries what the composer needs — the body
   * ceiling and the switch — so the client never mirrors a rule.
   */
  messages: playerProcedure
    .input(z.object({ limit: z.number().int().positive().max(100).optional(), before: z.number().int().positive().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const player = await requirePlayer(ctx.db, ctx.auth.uid);
      try {
        const chat = chatConfig(await getMetaSocialConfig(ctx.db, player.galaxyId));
        const page = await listCorpMessages(ctx.db, player, {
          ...(input?.limit !== undefined ? { limit: input.limit } : {}),
          ...(input?.before !== undefined ? { before: input.before } : {}),
        });
        const silence = await activeSilence(ctx.db, player.id);
        return { ...page, maxLength: chat.maxLength.corp, enabled: chat.enabled.corp, silencedUntil: silence?.until.toISOString() ?? null };
      } catch (err) {
        rethrow(err);
      }
    }),

  /** "3 of 12 online" for the Corp channel header + the online dot per byline. */
  presence: playerProcedure.query(async ({ ctx }) => {
    const player = await requirePlayer(ctx.db, ctx.auth.uid);
    try {
      return await corpPresence(ctx.db, player, PRESENCE_TTL_MS);
    } catch (err) {
      rethrow(err);
    }
  }),
});
