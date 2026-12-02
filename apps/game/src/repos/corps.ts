/**
 * Corporation repository — v1 corps/* port with the C3 decisions
 * (see @bbs/domain corps.ts header). Every mutation locks the player row;
 * corp-membership mutations also lock the corp row so the member count and
 * cap checks serialize.
 *
 * v1 parity notes: approval AUTO-JOINS (#1076 — the old doc lies), leaders
 * must transfer before leaving unless alone (alone ⇒ dissolve, bank burns),
 * deposits come from the wallet only, and departing members take nothing.
 * Deviation: creation cost splits wallet-then-bank (v1 picked one source).
 */
import { aliasedTable, and, desc, eq, gt, inArray, lt, sql as dsql } from "drizzle-orm";
import {
  auditLog,
  corpInvites,
  corpLedger,
  corpMembers,
  corpMessages,
  corps,
  moderationReports,
  outboxEvents,
  players,
  ports,
  seasons,
  type Db,
  presenceSessions,
} from "@bbs/db";
import type { CorpRequestState } from "@bbs/contracts";
import { heldInsigniaFor } from "@bbs/jobs";
import { notifyCorpMessage } from "../live.js";
import { recentChatTimestamps } from "./chat.js";
import { activeSilence } from "./moderation.js";
import {
  containsProfanity,
  CORP_BANK_TX_MAX,
  CORP_BANK_TX_MIN,
  CORP_CREATION_COST,
  CORP_NAME_BOUNDS,
  DEFAULT_CORP_POLICIES,
  bannerAllowsMember,
  bannerFlipQuote,
  bannerRefusalMessage,
  bannerStatusFor,
  canKick,
  canWithdraw,
  corpMemberCap,
  corpSlug,
  hasPermission,
  normalizePolicies,
  toCorpAlignment,
  validateHandle,
  validateName,
  type CorpAlignment,
  type CorpAlignmentConfig,
  type CorpJoinPolicy,
  type CorpPolicies,
  type CorpRole,
  checkChatRate,
  containsLink,
  type ChatConfig,
  type HeldInsignia,
  decorateHandle,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { detachFromFleets } from "./fleet.js";
import { writeCorpLedger } from "./corpLedger.js";
import { recordCreditFlow } from "@bbs/jobs";

export { writeCorpLedger, type CorpLedgerEntryInput } from "./corpLedger.js";

/**
 * Corp alignment spec §3 — the resolved banner gate, passed in by the router
 * so this repo stays free of config I/O. `tolerance` is the factions spec's
 * ±300 hostility bucket unless the season deliberately diverged it, and
 * `config.enabled === false` makes every gate below inert (§11.11).
 */
export interface BannerGate {
  config: CorpAlignmentConfig;
  tolerance: number;
}

/** §3.2 hard gate — throws ALIGNMENT_BANNER when a record won't pass vetting. */
function assertBannerAllows(gate: BannerGate, banner: CorpAlignment, alignment: number): void {
  if (!gate.config.enabled) return;
  if (bannerAllowsMember(banner, alignment, gate.tolerance)) return;
  throw new CorpError("ALIGNMENT_BANNER", bannerRefusalMessage(banner));
}

/** The archetypes of every port this corp currently holds (§4.2 HOLD_CONFLICT input). */
async function heldArchetypes(tx: Tx, corpId: string): Promise<string[]> {
  const rows = await tx
    .select({ archetype: ports.archetype })
    .from(ports)
    .where(and(eq(ports.ownerCorpId, corpId), eq(ports.destroyed, false)));
  return rows.map((r) => r.archetype);
}

export class CorpError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "ALREADY_IN_CORP"
      | "NOT_IN_CORP"
      | "NO_SUCH_CORP"
      | "NAME_TAKEN"
      | "BAD_NAME"
      | "INSUFFICIENT_CREDITS"
      | "CORP_FULL"
      | "FORBIDDEN"
      | "NO_INVITE"
      | "NO_SUCH_MEMBER"
      | "LEADER_MUST_TRANSFER"
      | "BAD_AMOUNT"
      | "INSUFFICIENT_BANK"
      | "BAD_TARGET"
      | "BAD_MESSAGE"
      | "CHAT_RATE_LIMITED"
      | "CHAT_FLOOD"
      | "CHAT_DISABLED"
      | "SILENCED"
      | "REPORT_COOLDOWN"
      // Corp alignment spec §3.2 / §4.2 — the banner's own refusals.
      | "ALIGNMENT_BANNER"
      | "BANNER_DISABLED"
      | "SAME_BANNER"
      | "FLIP_COOLDOWN"
      | "HOLD_CONFLICT"
      | "CONFIRM_MISMATCH",
    message: string,
    /** Rides into error.data.details (contracts errorFormatter) — e.g. `{ retryAfterSeconds }`. */
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** 23505 anywhere in the cause chain (drizzle wraps the driver error). */
export function isUniqueViolation(err: unknown): boolean {
  for (let e = err; typeof e === "object" && e !== null; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: string }).code === "23505") return true;
  }
  return false;
}
export type CorpRow = typeof corps.$inferSelect;
export type CorpMemberRow = typeof corpMembers.$inferSelect;

async function lockPlayer(tx: Tx, playerId: string): Promise<PlayerRow> {
  const [row] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!row || row.leftAt) throw new CorpError("NOT_IN_GALAXY", "Not in an active season");
  return row;
}

async function lockCorp(tx: Tx, corpId: string): Promise<CorpRow> {
  const [row] = await tx.select().from(corps).where(eq(corps.id, corpId)).for("update");
  if (!row) throw new CorpError("NO_SUCH_CORP", "No such corporation");
  return row;
}

async function membership(tx: Tx | Db, corpId: string, playerId: string): Promise<CorpMemberRow | null> {
  const [row] = await tx
    .select()
    .from(corpMembers)
    .where(and(eq(corpMembers.corpId, corpId), eq(corpMembers.playerId, playerId)))
    .limit(1);
  return row ?? null;
}

async function requireRole(tx: Tx, corpId: string, playerId: string): Promise<CorpRole> {
  const row = await membership(tx, corpId, playerId);
  if (!row) throw new CorpError("NOT_IN_CORP", "You are not in this corporation");
  return row.role as CorpRole;
}

/** The handle a ledger row denormalizes for a target we only hold an id for. */
async function handleOf(tx: Tx, playerId: string): Promise<string | null> {
  const [row] = await tx.select({ handle: players.handle }).from(players).where(eq(players.id, playerId)).limit(1);
  return row?.handle ?? null;
}

async function memberCount(tx: Tx, corpId: string): Promise<number> {
  const [row] = await tx
    .select({ n: dsql<number>`count(*)::int` })
    .from(corpMembers)
    .where(eq(corpMembers.corpId, corpId));
  return row?.n ?? 0;
}

async function emit(tx: Tx, galaxyId: string, playerId: string | null, eventType: string, payload: object) {
  await tx.insert(outboxEvents).values({ galaxyId, playerId, eventType, payload });
}

/**
 * Corp-lane roster signal (playerId null + payload.corpId): the live router
 * hands it to every CURRENT member, so crewmates refresh their roster when
 * someone joins, leaves, is kicked or changes rank. The per-player notices
 * (CorpMemberJoined/Left/Kicked…) are private rows addressed to the affected
 * player only — without this, the rest of the crew never heard a thing.
 * Never a FEED_EVENT_TYPES member: roster churn is corp business.
 */
async function emitRosterChanged(
  tx: Tx,
  galaxyId: string,
  corpId: string,
  reason: string,
  detail: Record<string, unknown> = {}
) {
  await emit(tx, galaxyId, null, "CorpRosterChanged", { corpId, reason, ...detail });
}

// ---------------------------------------------------------------------------
// Corp ledger (gap #27) — v1's corps/{id}/logs, restored. The WRITER lives in
// ./corpLedger.js (fleet.ts writes to it too, and corps.ts already imports
// fleet.ts — exporting it from here would close an import cycle).
// ---------------------------------------------------------------------------

export interface CorpLedgerView {
  id: number;
  action: string;
  actorPlayerId: string | null;
  actorHandle: string | null;
  amount: number | null;
  targetPlayerId: string | null;
  targetHandle: string | null;
  detail: Record<string, unknown>;
  at: string;
}

/**
 * The corp's activity feed — MEMBERS ONLY. The ledger names who moved the
 * treasury and who was kicked by whom; that is the crew's business and
 * nobody else's, so a non-member (including a rival scouting the roster via
 * `corps.profile`) is refused outright rather than served a redacted view.
 * Keyset paging on `id` (newest first) — an append-only log never re-orders.
 */
export async function listCorpLedger(
  db: Db,
  viewer: PlayerRow,
  input: { corpId: string; limit?: number; cursor?: number }
): Promise<{ entries: CorpLedgerView[]; nextCursor: number | null }> {
  const member = await membership(db, input.corpId, viewer.id);
  if (!member) throw new CorpError("FORBIDDEN", "The corporation ledger is visible to its members only");

  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const rows = await db
    .select()
    .from(corpLedger)
    .where(
      input.cursor !== undefined
        ? and(eq(corpLedger.corpId, input.corpId), lt(corpLedger.id, input.cursor))
        : eq(corpLedger.corpId, input.corpId)
    )
    .orderBy(dsql`${corpLedger.id} desc`)
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  return {
    entries: page.map((r) => ({
      id: r.id,
      action: r.action,
      actorPlayerId: r.actorPlayerId,
      actorHandle: r.actorHandle,
      amount: r.amount,
      targetPlayerId: r.targetPlayerId,
      targetHandle: r.targetHandle,
      detail: (r.detail ?? {}) as Record<string, unknown>,
      at: r.createdAt.toISOString(),
    })),
    nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  };
}

/** Add a member row + sync the denormalized players.corpId (both or neither). */
async function addMember(tx: Tx, corp: CorpRow, playerId: string, role: CorpRole): Promise<void> {
  const count = await memberCount(tx, corp.id);
  if (count >= corp.memberCap) throw new CorpError("CORP_FULL", "Corporation is full");
  await tx.insert(corpMembers).values({ corpId: corp.id, playerId, role });
  await tx.update(players).set({ corpId: corp.id }).where(eq(players.id, playerId));
  // However they got in (open door, invite, approved request), any other
  // live invite/request between this player and this corp is now settled —
  // left pending, it would haunt corps.invites / the officers' request queue.
  const resolvedAt = new Date();
  const livePair = and(eq(corpInvites.corpId, corp.id), eq(corpInvites.playerId, playerId), eq(corpInvites.status, "pending"));
  await tx.update(corpInvites).set({ status: "accepted", resolvedAt }).where(and(livePair, eq(corpInvites.kind, "invite")));
  await tx.update(corpInvites).set({ status: "approved", resolvedAt }).where(and(livePair, eq(corpInvites.kind, "request")));
}

async function removeMember(tx: Tx, corpId: string, playerId: string): Promise<void> {
  await tx.delete(corpMembers).where(and(eq(corpMembers.corpId, corpId), eq(corpMembers.playerId, playerId)));
  await tx.update(players).set({ corpId: null }).where(eq(players.id, playerId));
  // Fleets are corp formations — membership never outlives the corp tie.
  await detachFromFleets(tx, playerId);
}

export async function createCorp(
  db: Db,
  input: { playerId: string; name: string; alignment?: CorpAlignment; joinPolicy?: CorpJoinPolicy; gate: BannerGate; denylist: string[] }
): Promise<{ corp: CorpRow; player: PlayerRow }> {
  // M11: corp names are the most visible UGC after handles — same screen.
  const valid = validateName(input.name, input.denylist, CORP_NAME_BOUNDS);
  if (!valid.ok) throw new CorpError("BAD_NAME", valid.reason);
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (player.corpId) throw new CorpError("ALREADY_IN_CORP", "Already in a corporation");
    if (player.credits + player.bankCredits < CORP_CREATION_COST) {
      throw new CorpError("INSUFFICIENT_CREDITS", `Founding a corporation costs ${CORP_CREATION_COST} credits`);
    }
    // §3.2: the founder must satisfy their OWN banner.
    assertBannerAllows(input.gate, input.alignment ?? "independent", player.alignment);

    const [season] = await tx.select().from(seasons).where(eq(seasons.galaxyId, player.galaxyId)).limit(1);
    const cap = corpMemberCap(season?.maxPlayers ?? 100);

    let corp: CorpRow;
    try {
      const [inserted] = await tx
        .insert(corps)
        .values({
          galaxyId: player.galaxyId,
          name: valid.handle,
          // Banner alignment — gameplay-live behind `corp_alignment.enabled`
          // (corp alignment spec). A corp founded WITH a banner still has
          // alignmentChangedAt NULL, so §9's free first flip is theirs too.
          alignment: input.alignment ?? "independent",
          legacyKey: corpSlug(valid.handle),
          leaderPlayerId: player.id,
          // IMMUTABLE founder record. transferLeadership overwrites
          // leaderPlayerId, and the corp_ledger 'corp_founded' row is both
          // prunable and cascade-deleted on dissolve — this column is the
          // only thing that keeps the founder attributable.
          foundedByPlayerId: player.id,
          joinPolicy: input.joinPolicy ?? "open",
          policies: DEFAULT_CORP_POLICIES,
          memberCap: cap,
        })
        .returning();
      corp = inserted!;
    } catch (err) {
      if (isUniqueViolation(err)) throw new CorpError("NAME_TAKEN", "Corporation name already taken");
      throw err;
    }

    await tx.insert(corpMembers).values({ corpId: corp.id, playerId: player.id, role: "leader" });
    const fromWallet = Math.min(player.credits, CORP_CREATION_COST);
    const [updated] = await tx
      .update(players)
      .set({
        corpId: corp.id,
        credits: player.credits - fromWallet,
        bankCredits: player.bankCredits - (CORP_CREATION_COST - fromWallet),
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "corp_creation", amount: CORP_CREATION_COST });
    await writeCorpLedger(tx, {
      corpId: corp.id,
      galaxyId: corp.galaxyId,
      action: "corp_founded",
      actorPlayerId: player.id,
      actorHandle: player.handle,
      // The founding fee comes out of the FOUNDER's pocket, never the (empty)
      // treasury — so it is detail, not a signed treasury movement.
      detail: { name: corp.name, cost: CORP_CREATION_COST, alignment: corp.alignment, joinPolicy: corp.joinPolicy },
    });
    await emit(tx, player.galaxyId, player.id, "CorpFounded", { corpId: corp.id, name: corp.name });
    return { corp, player: updated! };
  });
}

export async function joinCorp(
  db: Db,
  input: { playerId: string; corpId: string; gate: BannerGate }
): Promise<{ joined: boolean; requested: boolean; corp: CorpRow }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (player.corpId) throw new CorpError("ALREADY_IN_CORP", "Already in a corporation");
    const corp = await lockCorp(tx, input.corpId);
    if (corp.galaxyId !== player.galaxyId) throw new CorpError("NO_SUCH_CORP", "No such corporation in this galaxy");
    // §3.2: refused BEFORE a request is even filed — no point queueing a
    // player the banner can never accept.
    assertBannerAllows(input.gate, toCorpAlignment(corp.alignment), player.alignment);

    // A live invite is an officer's consent, whatever the door policy says.
    // It used to be honoured ONLY on invite-only corps: on a request-policy
    // corp, accepting an invite fell through to "file a request" and returned
    // joined:false — the invitee saw a success toast and stayed crewless
    // (player report 2026-09-29).
    const [invite] = await tx
      .select()
      .from(corpInvites)
      .where(
        and(
          eq(corpInvites.corpId, corp.id),
          eq(corpInvites.playerId, player.id),
          eq(corpInvites.kind, "invite"),
          eq(corpInvites.status, "pending")
        )
      )
      .limit(1);

    if (!invite && corp.joinPolicy === "invite") throw new CorpError("NO_INVITE", "This corporation is invite-only");

    if (!invite && corp.joinPolicy === "request") {
      const filed = await tx
        .insert(corpInvites)
        .values({ corpId: corp.id, playerId: player.id, kind: "request" })
        .onConflictDoNothing() // one live request (partial unique)
        .returning({ id: corpInvites.id });
      // Officers' request queue (corps.my pendingRequests) is live: without
      // this signal it only refreshed on a relog. No handle in the payload —
      // corps.my decides who may see the applicant (officers and up).
      if (filed.length > 0) await emitRosterChanged(tx, player.galaxyId, corp.id, "request_filed");
      return { joined: false, requested: true, corp };
    }

    // addMember settles the invite (accepted) and any live request (approved).
    await addMember(tx, corp, player.id, "member");
    await writeCorpLedger(tx, {
      corpId: corp.id,
      galaxyId: corp.galaxyId,
      action: "member_joined",
      actorPlayerId: player.id,
      actorHandle: player.handle,
      detail: { via: invite ? "invite" : "open" },
    });
    await emit(tx, player.galaxyId, player.id, "CorpMemberJoined", { corpId: corp.id });
    await emitRosterChanged(tx, player.galaxyId, corp.id, "member_joined", { playerId: player.id, handle: player.handle });
    return { joined: true, requested: false, corp };
  });
}

/**
 * #1076: an officer's approval IS the join — shared by handleRequest (the
 * Approve button) and invitePlayer (an invite sent to a player who already
 * asked: both sides have consented, so there is no third "accept" step).
 * The caller holds the corp + target locks and has re-tested the banner.
 * addMember settles the pending request as `approved`.
 */
async function approveInto(tx: Tx, corp: CorpRow, actor: PlayerRow, target: PlayerRow): Promise<void> {
  await addMember(tx, corp, target.id, "member");
  // One ledger row covers both — the approver is the actor and the new
  // member is the target.
  await writeCorpLedger(tx, {
    corpId: corp.id,
    galaxyId: corp.galaxyId,
    action: "request_approved",
    actorPlayerId: actor.id,
    actorHandle: actor.handle,
    targetPlayerId: target.id,
    targetHandle: target.handle,
  });
  await emit(tx, corp.galaxyId, target.id, "CorpMemberJoined", { corpId: corp.id, approvedBy: actor.id });
  await emitRosterChanged(tx, corp.galaxyId, corp.id, "member_joined", { playerId: target.id, handle: target.handle });
}

export async function invitePlayer(
  db: Db,
  input: { playerId: string; targetPlayerId: string; gate: BannerGate }
): Promise<{ joined: boolean }> {
  return db.transaction(async (tx) => {
    const actor = await lockPlayer(tx, input.playerId);
    if (!actor.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const role = await requireRole(tx, actor.corpId, actor.id);
    if (!hasPermission(role, "invite")) throw new CorpError("FORBIDDEN", "Officers and leaders send invites");
    // Lock order matches handleRequest: actor → corp → target.
    const corp = await lockCorp(tx, actor.corpId);

    const [target] = await tx.select().from(players).where(eq(players.id, input.targetPlayerId)).for("update");
    if (!target || target.leftAt || target.galaxyId !== actor.galaxyId) {
      throw new CorpError("BAD_TARGET", "No such player in this galaxy");
    }
    if (target.corpId) throw new CorpError("BAD_TARGET", "That player is already in a corporation");
    // §3.2: an officer cannot invite past their own banner's ceiling.
    assertBannerAllows(input.gate, toCorpAlignment(corp.alignment), target.alignment);

    // The target already ASKED to join: an invite now is an approval, so it
    // joins them outright (#1076) instead of making them accept a second
    // time. (Player report 2026-09-29: request → officer invites → invitee
    // had to "accept the acceptance", and the accept then failed.)
    const [request] = await tx
      .select({ id: corpInvites.id })
      .from(corpInvites)
      .where(
        and(
          eq(corpInvites.corpId, corp.id),
          eq(corpInvites.playerId, target.id),
          eq(corpInvites.kind, "request"),
          eq(corpInvites.status, "pending")
        )
      )
      .limit(1);
    if (request && hasPermission(role, "handleRequest")) {
      await approveInto(tx, corp, actor, target);
      return { joined: true };
    }

    await tx
      .insert(corpInvites)
      .values({ corpId: actor.corpId, playerId: target.id, kind: "invite", createdBy: actor.id })
      .onConflictDoNothing();
    await writeCorpLedger(tx, {
      corpId: corp.id,
      galaxyId: corp.galaxyId,
      action: "invite_sent",
      actorPlayerId: actor.id,
      actorHandle: actor.handle,
      targetPlayerId: target.id,
      targetHandle: target.handle,
    });
    return { joined: false };
  });
}

export async function handleRequest(
  db: Db,
  input: { playerId: string; targetPlayerId: string; decision: "approve" | "reject"; gate: BannerGate }
): Promise<{ joined: boolean }> {
  const outcome = await db.transaction(async (tx): Promise<{ joined: boolean; stale: boolean }> => {
    const actor = await lockPlayer(tx, input.playerId);
    if (!actor.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const role = await requireRole(tx, actor.corpId, actor.id);
    if (!hasPermission(role, "handleRequest")) throw new CorpError("FORBIDDEN", "Officers and leaders handle requests");
    const corp = await lockCorp(tx, actor.corpId);

    const [request] = await tx
      .select()
      .from(corpInvites)
      .where(
        and(
          eq(corpInvites.corpId, corp.id),
          eq(corpInvites.playerId, input.targetPlayerId),
          eq(corpInvites.kind, "request"),
          eq(corpInvites.status, "pending")
        )
      )
      .limit(1);
    if (!request) throw new CorpError("NO_INVITE", "No pending request from that player");

    if (input.decision === "reject") {
      await tx.update(corpInvites).set({ status: "rejected", resolvedAt: new Date() }).where(eq(corpInvites.id, request.id));
      await writeCorpLedger(tx, {
        corpId: corp.id,
        galaxyId: corp.galaxyId,
        action: "request_rejected",
        actorPlayerId: actor.id,
        actorHandle: actor.handle,
        targetPlayerId: input.targetPlayerId,
        targetHandle: await handleOf(tx, input.targetPlayerId),
      });
      // Keeps every officer's request queue live, not just the decider's.
      await emitRosterChanged(tx, corp.galaxyId, corp.id, "request_rejected");
      // The applicant is NOT a member, so the corp-lane signal never reaches
      // them. A private corp-stamped row (playerId + payload.corpId) passes
      // live.ts as their own notice regardless of membership — the browse
      // list re-reads corps.list on it and "Pending" becomes "Declined"
      // while they watch. Never a feed type: being turned down is theirs.
      await emit(tx, corp.galaxyId, input.targetPlayerId, "CorpRequestRejected", { corpId: corp.id });
      return { joined: false, stale: false };
    }

    // #1076: approval performs the join (capacity-checked; target may have joined elsewhere).
    const [target] = await tx.select().from(players).where(eq(players.id, input.targetPlayerId)).for("update");
    if (!target || target.leftAt || target.corpId) {
      // Auto-reject the dead request and COMMIT it; the error is raised after
      // the transaction (see below) so it can't roll this write back.
      await tx.update(corpInvites).set({ status: "rejected", resolvedAt: new Date() }).where(eq(corpInvites.id, request.id));
      return { joined: false, stale: true };
    }
    // §3.2: the ceiling is re-tested at APPROVAL — a record can drift between
    // filing the request and an officer getting round to it.
    assertBannerAllows(input.gate, toCorpAlignment(corp.alignment), target.alignment);
    await approveInto(tx, corp, actor, target);
    return { joined: true, stale: false };
  });
  // Thrown only AFTER the commit, so the auto-rejection above sticks — a
  // throw inside the tx rolled it back and left the dead request pending.
  if (outcome.stale) throw new CorpError("BAD_TARGET", "That player can no longer join");
  return { joined: outcome.joined };
}

export async function leaveCorp(db: Db, input: { playerId: string }): Promise<{ dissolved: boolean }> {
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (!player.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const corp = await lockCorp(tx, player.corpId);
    const role = await requireRole(tx, corp.id, player.id);
    const count = await memberCount(tx, corp.id);

    if (role === "leader" && count > 1) {
      throw new CorpError("LEADER_MUST_TRANSFER", "Transfer leadership before leaving");
    }
    if (role === "leader" && count <= 1) {
      // Dissolve: corp row deletion cascades members + invites + LEDGER; the
      // bank burns (v1 parity). No ledger row — there is no corp left to read
      // it, and the cascade would drop it in this same transaction anyway.
      await tx.update(players).set({ corpId: null }).where(eq(players.id, player.id));
      await detachFromFleets(tx, player.id);
      await tx.delete(corps).where(eq(corps.id, corp.id));
      await recordCreditFlow(tx, { galaxyId: corp.galaxyId, category: "corp_dissolved", amount: corp.bankCredits });
      await emit(tx, player.galaxyId, player.id, "CorpDissolved", { corpId: corp.id, name: corp.name });
      return { dissolved: true };
    }
    await removeMember(tx, corp.id, player.id);
    await writeCorpLedger(tx, {
      corpId: corp.id,
      galaxyId: corp.galaxyId,
      action: "member_left",
      actorPlayerId: player.id,
      actorHandle: player.handle,
      detail: { role },
    });
    await emit(tx, player.galaxyId, player.id, "CorpMemberLeft", { corpId: corp.id });
    await emitRosterChanged(tx, player.galaxyId, corp.id, "member_left", { playerId: player.id, handle: player.handle });
    return { dissolved: false };
  });
}

export async function kickMember(db: Db, input: { playerId: string; targetPlayerId: string }): Promise<void> {
  return db.transaction(async (tx) => {
    const actor = await lockPlayer(tx, input.playerId);
    if (!actor.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const actorRole = await requireRole(tx, actor.corpId, actor.id);
    const targetMembership = await membership(tx, actor.corpId, input.targetPlayerId);
    if (!targetMembership) throw new CorpError("NO_SUCH_MEMBER", "Not a member of your corporation");
    if (!canKick(actorRole, targetMembership.role as CorpRole)) {
      throw new CorpError("FORBIDDEN", "You cannot kick that member");
    }
    await removeMember(tx, actor.corpId, input.targetPlayerId);
    await writeCorpLedger(tx, {
      corpId: actor.corpId,
      galaxyId: actor.galaxyId,
      action: "member_kicked",
      actorPlayerId: actor.id,
      actorHandle: actor.handle,
      targetPlayerId: input.targetPlayerId,
      targetHandle: await handleOf(tx, input.targetPlayerId),
      detail: { targetRole: targetMembership.role },
    });
    await emit(tx, actor.galaxyId, input.targetPlayerId, "CorpMemberKicked", { corpId: actor.corpId, by: actor.id });
    await emitRosterChanged(tx, actor.galaxyId, actor.corpId, "member_kicked", { playerId: input.targetPlayerId, by: actor.id });
  });
}

export async function setRole(
  db: Db,
  input: { playerId: string; targetPlayerId: string; action: "promote" | "demote" | "transferLeadership" }
): Promise<void> {
  return db.transaction(async (tx) => {
    const actor = await lockPlayer(tx, input.playerId);
    if (!actor.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const actorRole = await requireRole(tx, actor.corpId, actor.id);
    if (!hasPermission(actorRole, input.action)) throw new CorpError("FORBIDDEN", "Leader only");
    const target = await membership(tx, actor.corpId, input.targetPlayerId);
    if (!target) throw new CorpError("NO_SUCH_MEMBER", "Not a member of your corporation");
    const ledgerBase = {
      corpId: actor.corpId,
      galaxyId: actor.galaxyId,
      actorPlayerId: actor.id,
      actorHandle: actor.handle,
      targetPlayerId: target.playerId,
      targetHandle: await handleOf(tx, target.playerId),
    } as const;

    if (input.action === "promote") {
      if (target.role !== "member") throw new CorpError("BAD_TARGET", "Only members can be promoted");
      await tx
        .update(corpMembers)
        .set({ role: "officer" })
        .where(and(eq(corpMembers.corpId, actor.corpId), eq(corpMembers.playerId, target.playerId)));
      await writeCorpLedger(tx, { ...ledgerBase, action: "member_promoted", detail: { from: "member", to: "officer" } });
    } else if (input.action === "demote") {
      if (target.role !== "officer") throw new CorpError("BAD_TARGET", "Only officers can be demoted");
      await tx
        .update(corpMembers)
        .set({ role: "member" })
        .where(and(eq(corpMembers.corpId, actor.corpId), eq(corpMembers.playerId, target.playerId)));
      await writeCorpLedger(tx, { ...ledgerBase, action: "member_demoted", detail: { from: "officer", to: "member" } });
    } else {
      if (target.role !== "officer") throw new CorpError("BAD_TARGET", "Promote them to officer first");
      await tx
        .update(corpMembers)
        .set({ role: "leader" })
        .where(and(eq(corpMembers.corpId, actor.corpId), eq(corpMembers.playerId, target.playerId)));
      await tx
        .update(corpMembers)
        .set({ role: "officer" })
        .where(and(eq(corpMembers.corpId, actor.corpId), eq(corpMembers.playerId, actor.id)));
      await tx.update(corps).set({ leaderPlayerId: target.playerId }).where(eq(corps.id, actor.corpId));
      await writeCorpLedger(tx, {
        ...ledgerBase,
        action: "leadership_transferred",
        detail: { newLeader: ledgerBase.targetHandle, formerLeaderNowRole: "officer" },
      });
      await emit(tx, actor.galaxyId, target.playerId, "CorpLeadershipTransferred", { corpId: actor.corpId, from: actor.id });
    }
    await emitRosterChanged(tx, actor.galaxyId, actor.corpId, "role_changed", {
      playerId: target.playerId,
      action: input.action,
    });
  });
}

export async function setCorpSettings(
  db: Db,
  input: { playerId: string; joinPolicy?: CorpJoinPolicy; policies?: Partial<CorpPolicies> }
): Promise<CorpRow> {
  return db.transaction(async (tx) => {
    const actor = await lockPlayer(tx, input.playerId);
    if (!actor.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const role = await requireRole(tx, actor.corpId, actor.id);
    const corp = await lockCorp(tx, actor.corpId);

    const patch: Partial<typeof corps.$inferInsert> = {};
    if (input.joinPolicy !== undefined) {
      if (!hasPermission(role, "setJoinPolicy")) throw new CorpError("FORBIDDEN", "Leader only");
      patch.joinPolicy = input.joinPolicy;
    }
    if (input.policies !== undefined) {
      if (!hasPermission(role, "setPolicies")) throw new CorpError("FORBIDDEN", "Officers and leaders set policies");
      patch.policies = normalizePolicies({ ...normalizePolicies(corp.policies), ...input.policies });
    }
    const [updated] = await tx.update(corps).set(patch).where(eq(corps.id, corp.id)).returning();

    // v1 kept these as two separate management actions, and so does the
    // ledger: a call that changes both writes one row per facet, each with
    // its own before/after, so "who opened the treasury to members" reads as
    // its own line and never hides inside a join-policy edit.
    const base = {
      corpId: corp.id,
      galaxyId: corp.galaxyId,
      actorPlayerId: actor.id,
      actorHandle: actor.handle,
    } as const;
    if (patch.joinPolicy !== undefined && patch.joinPolicy !== corp.joinPolicy) {
      await writeCorpLedger(tx, {
        ...base,
        action: "join_policy_changed",
        detail: { from: corp.joinPolicy, to: patch.joinPolicy },
      });
    }
    if (patch.policies !== undefined) {
      await writeCorpLedger(tx, {
        ...base,
        action: "policies_updated",
        detail: { from: normalizePolicies(corp.policies), to: patch.policies, changed: input.policies },
      });
    }
    return updated!;
  });
}

/**
 * §4.1 — the leader-set banner flip. One actor, one audited mutation, a real
 * cost (bank-only, so it shows in the treasury and the cooldown caps the
 * bleed), and a cooldown longer than both the 24h capture truce and the 48h
 * drift grace so a flip can never be a same-siege tactical reaction (§7).
 *
 * Held ports are never auto-released — a silent release would hand a port to
 * a rival for free — so a conflicting hold BLOCKS the flip (§5.1).
 */
export async function setCorpAlignment(
  db: Db,
  input: {
    playerId: string;
    actorUserId: string;
    alignment: CorpAlignment;
    confirmName: string;
    gate: BannerGate;
    now?: Date;
  }
): Promise<{ corp: CorpRow; fee: number; outOfTolerance: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (!player.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const role = await requireRole(tx, player.corpId, player.id);
    if (!hasPermission(role, "setAlignment")) throw new CorpError("FORBIDDEN", "Only the leader sets the corporation's banner");
    const corp = await lockCorp(tx, player.corpId);

    if (!input.gate.config.enabled) {
      throw new CorpError("BANNER_DISABLED", "Corporation banners are cosmetic this season");
    }
    // House rule: destructive ops take a name-typed confirm, validated
    // server-side against the corp's own name (never client-asserted).
    if (input.confirmName.trim().toLowerCase() !== corp.name.trim().toLowerCase()) {
      throw new CorpError("CONFIRM_MISMATCH", `Type the corporation's name exactly (${corp.name}) to confirm`);
    }

    const quote = bannerFlipQuote(
      input.gate.config,
      {
        alignment: toCorpAlignment(corp.alignment),
        alignmentChangedAt: corp.alignmentChangedAt,
        bankCredits: corp.bankCredits,
        heldArchetypes: await heldArchetypes(tx, corp.id),
      },
      input.alignment,
      now
    );
    switch (quote.blockedBy) {
      case "SAME_BANNER":
        throw new CorpError("SAME_BANNER", "The corporation already flies that banner");
      case "FLIP_COOLDOWN":
        throw new CorpError(
          "FLIP_COOLDOWN",
          `The banner was changed too recently — the next change is available ${quote.cooldownUntil!.toISOString()}`
        );
      case "INSUFFICIENT_BANK":
        throw new CorpError("INSUFFICIENT_BANK", `Changing the banner costs ${quote.fee} credits from the corporation bank`);
      case "HOLD_CONFLICT":
        throw new CorpError(
          "HOLD_CONFLICT",
          `Release your ${quote.conflicts.join(", ")} holdings before raising that banner — no port is released automatically`
        );
      case "DISABLED":
        throw new CorpError("BANNER_DISABLED", "Corporation banners are cosmetic this season");
      default:
        break;
    }

    const [updated] = await tx
      .update(corps)
      .set({
        alignment: input.alignment,
        alignmentChangedAt: now,
        // Credit write as a SQL delta — never a read-modify-write.
        bankCredits: dsql`${corps.bankCredits} - ${quote.fee}`,
      })
      .where(eq(corps.id, corp.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: corp.galaxyId, category: "corp_banner_fee", amount: quote.fee, now });

    // §4.3: nobody is discharged AT the flip — the crew gets the full 48h to
    // decide whether to change their record or their corp. Members already
    // inside the new ceiling have any stale stamp cleared in the same write.
    const roster = await tx
      .select({ playerId: corpMembers.playerId, alignment: players.alignment, outOfBannerSince: corpMembers.outOfBannerSince })
      .from(corpMembers)
      .innerJoin(players, eq(players.id, corpMembers.playerId))
      .where(eq(corpMembers.corpId, corp.id));
    const nowOut = roster.filter((m) => !bannerAllowsMember(input.alignment, m.alignment, input.gate.tolerance));
    const nowIn = roster.filter(
      (m) => m.outOfBannerSince !== null && bannerAllowsMember(input.alignment, m.alignment, input.gate.tolerance)
    );
    const toStamp = nowOut.filter((m) => m.outOfBannerSince === null).map((m) => m.playerId);
    if (toStamp.length > 0) {
      await tx
        .update(corpMembers)
        .set({ outOfBannerSince: now })
        .where(and(eq(corpMembers.corpId, corp.id), inArray(corpMembers.playerId, toStamp)));
    }
    if (nowIn.length > 0) {
      await tx
        .update(corpMembers)
        .set({ outOfBannerSince: null })
        .where(and(eq(corpMembers.corpId, corp.id), inArray(corpMembers.playerId, nowIn.map((m) => m.playerId))));
    }

    // The flip is BOTH a governance act and (unless §9's free first change) a
    // treasury debit, so it is one ledger row carrying its own signed amount.
    await writeCorpLedger(tx, {
      corpId: corp.id,
      galaxyId: corp.galaxyId,
      action: "banner_changed",
      actorPlayerId: player.id,
      actorHandle: player.handle,
      amount: quote.fee > 0 ? -quote.fee : null,
      detail: { from: corp.alignment, to: input.alignment, free: quote.free, outOfTolerance: nowOut.length },
    });

    await tx.insert(auditLog).values({
      actorUserId: input.actorUserId,
      action: "corp.setAlignment",
      targetKind: "corp",
      targetId: corp.id,
      reason: `banner flip by ${player.handle}`,
      before: { alignment: corp.alignment, alignmentChangedAt: corp.alignmentChangedAt?.toISOString() ?? null },
      after: { alignment: input.alignment, alignmentChangedAt: now.toISOString(), fee: quote.fee, free: quote.free },
    });

    // §4.1 — a corp changing sides is GALAXY news, so this is a public row
    // (playerId null). The corp id rides as `bannerCorpId`: a `corpId` key
    // would trip live.ts's corp-lane restriction and confine the story to
    // the corp's own members (the PortCaptured lesson).
    await emit(tx, player.galaxyId, null, "CorpBannerChanged", {
      bannerCorpId: corp.id,
      corpName: corp.name,
      from: corp.alignment,
      to: input.alignment,
      fee: quote.fee,
      byHandle: player.handle,
      outOfTolerance: nowOut.length,
    });
    // Corp lane (payload.corpId) — never in FEED_EVENT_TYPES, so it reaches
    // members over the WS as a roster-refresh signal and nowhere else.
    await emit(tx, player.galaxyId, null, "CorpRosterChanged", {
      corpId: corp.id,
      reason: "banner_changed",
      alignment: input.alignment,
      outOfTolerance: nowOut.length,
    });

    return { corp: updated!, fee: quote.fee, outOfTolerance: nowOut.length };
  });
}

export async function corpBank(
  db: Db,
  input: { playerId: string; action: "deposit" | "withdraw"; amount: number }
): Promise<{ corp: CorpRow; player: PlayerRow }> {
  if (!Number.isInteger(input.amount) || input.amount < CORP_BANK_TX_MIN || input.amount > CORP_BANK_TX_MAX) {
    throw new CorpError("BAD_AMOUNT", `Amount must be an integer between ${CORP_BANK_TX_MIN} and ${CORP_BANK_TX_MAX}`);
  }
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (!player.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const corp = await lockCorp(tx, player.corpId);
    const role = await requireRole(tx, corp.id, player.id);

    if (input.action === "deposit") {
      if (player.credits < input.amount) throw new CorpError("INSUFFICIENT_CREDITS", "Not enough credits on hand");
      // ledger-exempt: wallet → corp bank is a transfer.
      const [updatedCorp] = await tx
        .update(corps)
        .set({ bankCredits: corp.bankCredits + input.amount })
        .where(eq(corps.id, corp.id))
        .returning();
      const [updatedPlayer] = await tx
        .update(players)
        .set({ credits: player.credits - input.amount })
        .where(eq(players.id, player.id))
        .returning();
      await writeCorpLedger(tx, {
        corpId: corp.id,
        galaxyId: corp.galaxyId,
        action: "bank_deposit",
        actorPlayerId: player.id,
        actorHandle: player.handle,
        amount: input.amount,
        detail: { role, balanceAfter: updatedCorp!.bankCredits },
      });
      await emitCorpBankChanged(tx, corp, player.handle, "deposit", updatedCorp!.bankCredits);
      return { corp: updatedCorp!, player: updatedPlayer! };
    }

    if (!canWithdraw(role, normalizePolicies(corp.policies))) {
      throw new CorpError("FORBIDDEN", "Members may not withdraw unless the bank policy allows");
    }
    if (corp.bankCredits < input.amount) throw new CorpError("INSUFFICIENT_BANK", "Corporation bank is short");
    // ledger-exempt: corp bank → wallet is a transfer.
    const [updatedCorp] = await tx
      .update(corps)
      .set({ bankCredits: corp.bankCredits - input.amount })
      .where(eq(corps.id, corp.id))
      .returning();
    const [updatedPlayer] = await tx
      .update(players)
      .set({ credits: player.credits + input.amount })
      .where(eq(players.id, player.id))
      .returning();
    // THE row this whole table exists for: who took how much, out of a
    // shared treasury, and when.
    await writeCorpLedger(tx, {
      corpId: corp.id,
      galaxyId: corp.galaxyId,
      action: "bank_withdraw",
      actorPlayerId: player.id,
      actorHandle: player.handle,
      amount: -input.amount,
      detail: { role, balanceAfter: updatedCorp!.bankCredits },
    });
    await emitCorpBankChanged(tx, corp, player.handle, "withdraw", updatedCorp!.bankCredits);
    return { corp: updatedCorp!, player: updatedPlayer! };
  });
}

/**
 * Corp-lane signal (playerId null + payload.corpId) so every member's open
 * corp view reloads the treasury. Without it the balance sat stale until an
 * unrelated corp event or an app restart (Discord report 2026-09-10: "the
 * cr left my wallet but corp account still shows zero").
 */
async function emitCorpBankChanged(
  tx: Tx,
  corp: CorpRow,
  by: string,
  action: "deposit" | "withdraw",
  balance: number
): Promise<void> {
  await emit(tx, corp.galaxyId, null, "CorpBankChanged", { corpId: corp.id, action, by, balance });
}

export interface CorpBannerView {
  enabled: boolean;
  joinTolerance: number;
  inTolerance: boolean;
  outOfBannerSince: Date | null;
  dischargeAt: Date | null;
  outOfToleranceCount: number;
  flip: {
    fee: number;
    free: boolean;
    cooldownUntil: Date | null;
    conflicts: { federation: string[]; pirate: string[] };
  };
}

export interface CorpView {
  corp: CorpRow;
  members: Array<{ playerId: string; handle: string; role: string; joinedAt: Date; outOfBannerSince: Date | null }>;
  pendingRequests: Array<{ playerId: string; handle: string }>;
  myRole: CorpRole;
  banner: CorpBannerView;
}

export async function getMyCorp(db: Db, player: PlayerRow, gate: BannerGate, now = new Date()): Promise<CorpView | null> {
  if (!player.corpId) return null;
  const [corp] = await db.select().from(corps).where(eq(corps.id, player.corpId)).limit(1);
  if (!corp) return null;
  const members = await db
    .select({
      playerId: corpMembers.playerId,
      handle: players.handle,
      role: corpMembers.role,
      joinedAt: corpMembers.joinedAt,
      outOfBannerSince: corpMembers.outOfBannerSince,
      alignment: players.alignment,
    })
    .from(corpMembers)
    .innerJoin(players, eq(players.id, corpMembers.playerId))
    .where(eq(corpMembers.corpId, corp.id));
  const me = members.find((m) => m.playerId === player.id);
  if (!me) return null;
  const canSee = me.role === "leader" || me.role === "officer";
  const pendingRequests = canSee
    ? await db
        .select({ playerId: corpInvites.playerId, handle: players.handle })
        .from(corpInvites)
        .innerJoin(players, eq(players.id, corpInvites.playerId))
        .where(and(eq(corpInvites.corpId, corp.id), eq(corpInvites.kind, "request"), eq(corpInvites.status, "pending")))
    : [];

  // Banner surfaces (spec §12): my own grace clock, the crew's out-of-
  // tolerance count, and the leader's flip economics — all read-only.
  const banner = toCorpAlignment(corp.alignment);
  const mine = bannerStatusFor(gate.config, me, banner, gate.tolerance);
  const held = gate.config.enabled
    ? (
        await db
          .select({ archetype: ports.archetype })
          .from(ports)
          .where(and(eq(ports.ownerCorpId, corp.id), eq(ports.destroyed, false)))
      ).map((r) => r.archetype)
    : [];
  const flipFor = (target: CorpAlignment) =>
    bannerFlipQuote(
      gate.config,
      { alignment: banner, alignmentChangedAt: corp.alignmentChangedAt, bankCredits: corp.bankCredits, heldArchetypes: held },
      target,
      now
    );
  const fed = flipFor("federation");
  const pir = flipFor("pirate");
  return {
    corp,
    members: members.map(({ alignment: _alignment, ...m }) => m),
    pendingRequests,
    myRole: me.role as CorpRole,
    banner: {
      enabled: gate.config.enabled,
      joinTolerance: gate.tolerance,
      inTolerance: mine.inTolerance,
      outOfBannerSince: mine.outOfBannerSince,
      dischargeAt: mine.dischargeAt,
      outOfToleranceCount: gate.config.enabled
        ? members.filter((m) => !bannerAllowsMember(banner, m.alignment, gate.tolerance)).length
        : 0,
      flip: {
        fee: fed.fee,
        free: fed.free,
        cooldownUntil: fed.cooldownUntil,
        conflicts: { federation: fed.conflicts, pirate: pir.conflicts },
      },
    },
  };
}

/** The invitee's inbox (v1 getInvitesV1 — served server-side). */
export async function getMyInvites(db: Db, player: PlayerRow) {
  // Already crewed: every invite is unusable (joinCorp refuses ALREADY_IN_CORP),
  // so the inbox is empty rather than a list of dead buttons. They stay
  // pending and resurface if the player leaves.
  if (player.corpId) return [];
  return db
    .select({ inviteId: corpInvites.id, corpId: corps.id, corpName: corps.name, invitedAt: corpInvites.createdAt })
    .from(corpInvites)
    .innerJoin(corps, eq(corps.id, corpInvites.corpId))
    .where(and(eq(corpInvites.playerId, player.id), eq(corpInvites.kind, "invite"), eq(corpInvites.status, "pending")));
}

// ---------------------------------------------------------------------------
// Corp chat (meta-social spec §1) — S2 leg 4b.
// ---------------------------------------------------------------------------

export interface CorpMessageView {
  id: number;
  playerId: string;
  handle: string;
  /** Season insignia (the skin is wherever other players read your name). */
  epithet: string | null;
  decoratedHandle: string;
  body: string;
  at: string;
}

function toMessageView(row: typeof corpMessages.$inferSelect, insignia?: HeldInsignia | null): CorpMessageView {
  return {
    id: row.id,
    playerId: row.playerId,
    handle: row.handle,
    epithet: insignia?.epithet ?? null,
    decoratedHandle: decorateHandle(row.handle, insignia),
    body: row.body,
    at: row.createdAt.toISOString(),
  };
}

export async function postCorpMessage(
  db: Db,
  input: { playerId: string; body: string; denylist: string[]; config: ChatConfig; now?: Date }
): Promise<CorpMessageView> {
  const now = input.now ?? new Date();
  const { config } = input;
  const body = input.body.trim();
  if (!config.enabled.corp) throw new CorpError("CHAT_DISABLED", "Corp chat is switched off this season");
  if (body.length === 0 || body.length > config.maxLength.corp) {
    throw new CorpError("BAD_MESSAGE", `Messages are 1–${config.maxLength.corp} characters`);
  }
  if (containsProfanity(body, input.denylist)) {
    throw new CorpError("BAD_MESSAGE", "Message contains blocked language");
  }
  if (config.linkPolicy === "block" && containsLink(body)) {
    throw new CorpError("BAD_MESSAGE", "Links aren't allowed in chat");
  }
  const posted = await db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (!player.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const silence = await activeSilence(tx, player.id, now);
    if (silence) throw new CorpError("SILENCED", `You are silenced until ${silence.until.toISOString()}`, { until: silence.until.toISOString() });

    // The ONE spam gate (v0.3 §4): per player, across surfaces, burst + sustained.
    const recent = await recentChatTimestamps(tx, player.id, new Date(now.getTime() - config.sustained.windowSeconds * 1000));
    const rate = checkChatRate(recent, config, now);
    if (!rate.ok) {
      throw new CorpError("CHAT_RATE_LIMITED", `Slow down — try again in ${rate.retryAfterSeconds}s`, {
        retryAfterSeconds: rate.retryAfterSeconds,
      });
    }

    // Second line: the channel's own per-minute ceiling.
    const [minuteCount] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(corpMessages)
      .where(and(eq(corpMessages.corpId, player.corpId), gt(corpMessages.createdAt, new Date(now.getTime() - 60_000))));
    if ((minuteCount?.n ?? 0) >= config.floodPerMinute.corp) {
      throw new CorpError("CHAT_FLOOD", "The corp channel is flooded — try again in a minute");
    }

    const [row] = await tx
      .insert(corpMessages)
      .values({ corpId: player.corpId, galaxyId: player.galaxyId, playerId: player.id, handle: player.handle, body, createdAt: now })
      .returning();
    const insignia = (await heldInsigniaFor(tx as unknown as Db, [player.id])).get(player.id) ?? null;
    const view = toMessageView(row!, insignia);
    const payload = {
      corpId: player.corpId,
      messageId: view.id,
      playerId: view.playerId,
      handle: view.handle,
      epithet: view.epithet,
      decoratedHandle: view.decoratedHandle,
      body,
      at: view.at,
    };
    // The outbox row stays (audit + away recap); delivery no longer waits for it.
    await emit(tx, player.galaxyId, null, "CorpMessagePosted", payload);
    return { view, galaxyId: player.galaxyId, payload };
  });
  // Instant delivery (v0.2 §2.3): the same synthetic envelope reactions use,
  // AFTER commit so a subscriber can never see a message that rolled back.
  // The dispatcher re-sends it ~2s later; clients dedupe on messageId.
  await notifyCorpMessage(db, { galaxyId: posted.galaxyId, payload: posted.payload });
  return posted.view;
}

/** Corp MOTD (spec §1: 500 chars, Leader/Officer; empty clears). */
export async function setCorpNotice(
  db: Db,
  input: { playerId: string; notice: string; denylist: string[]; config: ChatConfig }
): Promise<{ notice: string | null }> {
  const notice = input.notice.trim();
  const max = input.config.maxLength.corp;
  if (notice.length > max) throw new CorpError("BAD_MESSAGE", `Notices are up to ${max} characters`);
  if (notice && containsProfanity(notice, input.denylist)) throw new CorpError("BAD_MESSAGE", "Notice contains blocked language");
  if (notice && input.config.linkPolicy === "block" && containsLink(notice)) throw new CorpError("BAD_MESSAGE", "Links aren't allowed in the notice");
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (!player.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const role = await requireRole(tx, player.corpId, player.id);
    if (!hasPermission(role, "setNotice")) throw new CorpError("FORBIDDEN", "Leaders and Officers set the corp notice");
    const silence = await activeSilence(tx, player.id);
    if (silence) throw new CorpError("SILENCED", `You are silenced until ${silence.until.toISOString()}`, { until: silence.until.toISOString() });
    const stored = notice.length > 0 ? notice : null;
    await tx.update(corps).set({ notice: stored }).where(eq(corps.id, player.corpId));
    await writeCorpLedger(tx, {
      corpId: player.corpId,
      galaxyId: player.galaxyId,
      action: "notice_updated",
      actorPlayerId: player.id,
      actorHandle: player.handle,
      // v1 logged only the LENGTH; the body is already member-visible on the
      // corp card, so the ledger keeps the same shape and stays small.
      detail: { cleared: stored === null, length: stored?.length ?? 0 },
    });
    await emit(tx, player.galaxyId, null, "CorpNoticeUpdated", { corpId: player.corpId, notice: stored, by: player.handle });
    return { notice: stored };
  });
}

const REPORT_COOLDOWN_MS = 60_000;

/** Report a corp message (spec §1 moderation floor — v1 had no report path). */
export async function reportCorpMessage(
  db: Db,
  input: { playerId: string; messageId: number; reason: string; now?: Date }
): Promise<{ reportId: number }> {
  const now = input.now ?? new Date();
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 500) throw new CorpError("BAD_MESSAGE", "Reports need a reason (up to 500 characters)");
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, input.playerId);
    if (!player.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
    const [message] = await tx
      .select()
      .from(corpMessages)
      .where(and(eq(corpMessages.id, input.messageId), eq(corpMessages.corpId, player.corpId)))
      .limit(1);
    if (!message) throw new CorpError("NO_SUCH_MEMBER", "No such message in your corp channel");

    const [lastReport] = await tx
      .select({ createdAt: moderationReports.createdAt })
      .from(moderationReports)
      .where(eq(moderationReports.reporterPlayerId, player.id))
      .orderBy(dsql`${moderationReports.id} desc`)
      .limit(1);
    if (lastReport && now.getTime() - lastReport.createdAt.getTime() < REPORT_COOLDOWN_MS) {
      throw new CorpError("REPORT_COOLDOWN", "You just filed a report — give it a minute");
    }

    const [row] = await tx
      .insert(moderationReports)
      .values({
        galaxyId: player.galaxyId,
        reporterPlayerId: player.id,
        kind: "corp_message",
        corpMessageId: message.id,
        // Frozen evidence — retention/deletion can't erase what was reported.
        snapshot: { handle: message.handle, playerId: message.playerId, body: message.body, at: message.createdAt.toISOString() },
        reason,
        createdAt: now,
      })
      .returning();
    return { reportId: row!.id };
  });
}

/** The channel's recent history (newest first) — member-only. */
/**
 * The channel's history, newest first, one page at a time. `before` = the
 * oldest id the client already holds (pull-up to load older). `nextBefore`
 * is null when the page came up short — the channel's beginning.
 */
export async function listCorpMessages(
  db: Db,
  player: PlayerRow,
  opts: { limit?: number; before?: number } = {}
): Promise<{ messages: CorpMessageView[]; nextBefore: number | null }> {
  if (!player.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
  const member = await membership(db, player.corpId, player.id);
  if (!member) throw new CorpError("NOT_IN_CORP", "You are not in this corporation");
  const limit = Math.min(opts.limit ?? 50, 100);
  const rows = await db
    .select()
    .from(corpMessages)
    .where(and(eq(corpMessages.corpId, player.corpId), opts.before ? lt(corpMessages.id, opts.before) : undefined))
    .orderBy(dsql`${corpMessages.id} desc`)
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const held = await heldInsigniaFor(db, [...new Set(page.map((r: { playerId: string }) => r.playerId))]);
  return {
    messages: page.map((r: (typeof rows)[number]) => toMessageView(r, held.get(r.playerId))),
    nextBefore: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  };
}

/**
 * "3 of 12 online" + who (v0.2 §2.3): crewmates with a live presence
 * session. Members only, and only for the caller's own corp — a corp's
 * online roster is corp business, never a rival's targeting list.
 */
export async function corpPresence(
  db: Db,
  player: PlayerRow,
  ttlMs: number,
  now = new Date()
): Promise<{ total: number; online: number; onlinePlayerIds: string[] }> {
  if (!player.corpId) throw new CorpError("NOT_IN_CORP", "You are not in a corporation");
  const member = await membership(db, player.corpId, player.id);
  if (!member) throw new CorpError("NOT_IN_CORP", "You are not in this corporation");
  const rows = await db
    .select({ playerId: corpMembers.playerId, lastSeenAt: presenceSessions.lastSeenAt })
    .from(corpMembers)
    .leftJoin(presenceSessions, eq(presenceSessions.playerId, corpMembers.playerId))
    .where(eq(corpMembers.corpId, player.corpId));
  const freshAfter = now.getTime() - ttlMs;
  const onlinePlayerIds = rows
    .filter((r: { lastSeenAt: Date | null }) => r.lastSeenAt && r.lastSeenAt.getTime() > freshAfter)
    .map((r: { playerId: string }) => r.playerId);
  return { total: rows.length, online: onlinePlayerIds.length, onlinePlayerIds };
}

/**
 * Foreign-corp profile (gap #26 — v1's `corpsGetInfo({ corpId })` read-through).
 *
 * The PUBLIC face of a corporation: who they are, how big, who leads, who is
 * aboard, since when, and whether they are taking recruits. Deliberately
 * absent — and this list is the contract, not an oversight:
 *
 *   - `bankCredits`    a rival must not be able to price a raid
 *   - `policies`       internal governance is nobody else's business
 *   - `notice`         the MOTD is an operations channel, not a shopfront
 *   - the ledger       members-only by construction (see listCorpLedger)
 *   - pendingRequests  who applied where is the applicant's business
 *
 * Same galaxy only. Members get the richer `corps.my` view instead; this one
 * is identical for members and strangers so there is no read-through to leak.
 */
export interface CorpProfileView {
  id: string;
  name: string;
  alignment: CorpAlignment;
  joinPolicy: string;
  memberCap: number;
  memberCount: number;
  hasOpenings: boolean;
  foundedAt: Date;
  leader: { playerId: string; handle: string } | null;
  members: Array<{ playerId: string; handle: string; role: string; joinedAt: Date }>;
  /** True when the viewer is aboard — the client hides "Join" and shows "Your corporation". */
  viewerIsMember: boolean;
}

export async function getCorpProfile(db: Db, viewer: PlayerRow, corpId: string): Promise<CorpProfileView> {
  const [corp] = await db.select().from(corps).where(eq(corps.id, corpId)).limit(1);
  if (!corp || corp.galaxyId !== viewer.galaxyId) throw new CorpError("NO_SUCH_CORP", "No such corporation in this galaxy");

  const members = await db
    .select({
      playerId: corpMembers.playerId,
      handle: players.handle,
      role: corpMembers.role,
      joinedAt: corpMembers.joinedAt,
    })
    .from(corpMembers)
    .innerJoin(players, eq(players.id, corpMembers.playerId))
    .where(eq(corpMembers.corpId, corp.id));

  const roleRank: Record<string, number> = { leader: 0, officer: 1, member: 2 };
  members.sort((a, b) => (roleRank[a.role] ?? 2) - (roleRank[b.role] ?? 2) || a.handle.localeCompare(b.handle));
  const leader = members.find((m) => m.playerId === corp.leaderPlayerId) ?? members.find((m) => m.role === "leader") ?? null;

  return {
    id: corp.id,
    name: corp.name,
    alignment: toCorpAlignment(corp.alignment),
    joinPolicy: corp.joinPolicy,
    memberCap: corp.memberCap,
    memberCount: members.length,
    hasOpenings: members.length < corp.memberCap,
    foundedAt: corp.createdAt,
    leader: leader ? { playerId: leader.playerId, handle: leader.handle } : null,
    members,
    viewerIsMember: members.some((m) => m.playerId === viewer.id),
  };
}

/** Browsable corp directory for the galaxy. */
/**
 * The browse list. `myRequest` is the viewer's own join request at each corp
 * — the status of their MOST RECENT `request` row: pending → "pending",
 * rejected → "rejected", anything else (none, or approved and since left)
 * → null. Rejected rows are kept, not deleted (handleRequest marks them),
 * and a re-filed request is a newer pending row, so "latest row" is the
 * truth either way. The client used to keep "Pending" on the device, so a
 * rejection was never felt and "Check Status" silently re-filed.
 */
export async function listCorps(db: Db, galaxyId: string, viewerPlayerId: string) {
  // A real query builder, not a sql`` fragment: inside a select-list
  // fragment drizzle strips table qualifiers, and corp_invites has its own
  // `id`, so `corp_id = id` would compare against the invite row itself.
  const myReq = aliasedTable(corpInvites, "my_req");
  const latestRequest = db
    .select({ status: myReq.status })
    .from(myReq)
    .where(and(eq(myReq.corpId, corps.id), eq(myReq.playerId, viewerPlayerId), eq(myReq.kind, "request")))
    .orderBy(desc(myReq.createdAt))
    .limit(1);
  const rows = await db
    .select({
      id: corps.id,
      name: corps.name,
      alignment: corps.alignment,
      joinPolicy: corps.joinPolicy,
      memberCap: corps.memberCap,
      memberCount: dsql<number>`(select count(*)::int from ${corpMembers} where ${corpMembers.corpId} = ${corps.id})`,
      // Browse-table enrichment (v2.0.7): treasury + leader handle.
      bankCredits: corps.bankCredits,
      leaderName: dsql<string>`coalesce((select ${players.handle} from ${players} where ${players.id} = ${corps.leaderPlayerId}), '')`,
      latestRequestStatus: dsql<string | null>`(${latestRequest})`,
    })
    .from(corps)
    .where(eq(corps.galaxyId, galaxyId));
  return rows.map(({ latestRequestStatus, ...row }) => ({
    ...row,
    myRequest: toRequestState(latestRequestStatus),
  }));
}

function toRequestState(status: string | null): CorpRequestState {
  if (status === "pending") return "pending";
  if (status === "rejected") return "rejected";
  return null;
}
