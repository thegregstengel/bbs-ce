/**
 * Moderation floor for the chat surfaces (comms-hub v0.3 §5, leg 6):
 * reports on Galaxy posts and hails (S6), auto-hide at the reporter
 * threshold (S7), silence with expiry (S8), hide/restore with live removal
 * (S10). Corp chat keeps its delete path (repos/corps.ts). Every staff
 * action is audited by the router (S12).
 */
import { and, count, desc, eq, gt, isNull } from "drizzle-orm";
import { chatSilences, commsMentions, corpMessages, galaxyMessages, hailMessages, hails, moderationReports, players, type Db } from "@bbs/db";
import type { ChatConfig } from "@bbs/domain";
import { notifyGalaxyMessageHidden, notifyHailMessageHidden } from "../live.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type ModeratedKind = "galaxy_message" | "hail_message";

export class ModerationError extends Error {
  constructor(
    public readonly code: "NOT_IN_GALAXY" | "NO_SUCH_MESSAGE" | "OWN_POST" | "ALREADY_REPORTED" | "REPORT_COOLDOWN" | "BAD_REASON" | "NO_SUCH_PLAYER",
    message: string
  ) {
    super(message);
    this.name = "ModerationError";
  }
}

const REPORT_COOLDOWN_MS = 60_000;

/** The silence in force for a player right now, or null. Checked inside every chat write tx. */
export async function activeSilence(db: Tx | Db, playerId: string, now = new Date()): Promise<{ id: number; until: Date; reason: string } | null> {
  const [row] = await db
    .select({ id: chatSilences.id, until: chatSilences.until, reason: chatSilences.reason })
    .from(chatSilences)
    .where(and(eq(chatSilences.playerId, playerId), isNull(chatSilences.revokedAt), gt(chatSilences.until, now)))
    .orderBy(desc(chatSilences.until))
    .limit(1);
  return row ?? null;
}

interface Target {
  galaxyId: string;
  authorPlayerId: string;
  handle: string;
  body: string;
  at: Date;
  hiddenAt: Date | null;
  hailId: number | null;
  participants?: string[];
}

async function loadTarget(tx: Tx | Db, kind: ModeratedKind, messageId: number): Promise<Target | null> {
  if (kind === "galaxy_message") {
    const [m] = await tx.select().from(galaxyMessages).where(eq(galaxyMessages.id, messageId)).limit(1);
    return m ? { galaxyId: m.galaxyId, authorPlayerId: m.playerId, handle: m.handle, body: m.body, at: m.createdAt, hiddenAt: m.hiddenAt, hailId: null } : null;
  }
  const [m] = await tx
    .select({
      hailId: hailMessages.hailId,
      authorPlayerId: hailMessages.authorPlayerId,
      handle: hailMessages.handle,
      body: hailMessages.body,
      createdAt: hailMessages.createdAt,
      hiddenAt: hailMessages.hiddenAt,
      galaxyId: hails.galaxyId,
      a: hails.playerAId,
      b: hails.playerBId,
    })
    .from(hailMessages)
    .innerJoin(hails, eq(hails.id, hailMessages.hailId))
    .where(eq(hailMessages.id, messageId))
    .limit(1);
  return m ? { galaxyId: m.galaxyId, authorPlayerId: m.authorPlayerId, handle: m.handle, body: m.body, at: m.createdAt, hiddenAt: m.hiddenAt, hailId: m.hailId, participants: [m.a, m.b] } : null;
}

/**
 * Report a post or a hail message: same galaxy (a hail: a participant),
 * not your own, one per reporter per message (DB unique), 60s reporter
 * cooldown across kinds, frozen snapshot. Then S7: `reportAutoHideThreshold`
 * DISTINCT reporters hides the row pending review and fans the removal.
 */
export async function reportMessage(
  db: Db,
  input: { playerId: string; kind: ModeratedKind; messageId: number; reason: string; config: ChatConfig; now?: Date }
): Promise<{ reportId: number; reportCount: number; autoHidden: boolean }> {
  const now = input.now ?? new Date();
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 500) throw new ModerationError("BAD_REASON", "Reports need a reason (up to 500 characters)");
  const result = await db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new ModerationError("NOT_IN_GALAXY", "Not in an active season");
    const target = await loadTarget(tx, input.kind, input.messageId);
    if (!target || target.galaxyId !== player.galaxyId) throw new ModerationError("NO_SUCH_MESSAGE", "No such message in this galaxy");
    if (target.participants && !target.participants.includes(player.id)) throw new ModerationError("NO_SUCH_MESSAGE", "No such message");
    if (target.authorPlayerId === player.id) throw new ModerationError("OWN_POST", "You cannot report your own message");
    const idCol = input.kind === "galaxy_message" ? moderationReports.galaxyMessageId : moderationReports.hailMessageId;
    const [mine] = await tx
      .select({ id: moderationReports.id })
      .from(moderationReports)
      .where(and(eq(idCol, input.messageId), eq(moderationReports.reporterPlayerId, player.id)))
      .limit(1);
    if (mine) throw new ModerationError("ALREADY_REPORTED", "You already reported this message");
    const [last] = await tx
      .select({ createdAt: moderationReports.createdAt })
      .from(moderationReports)
      .where(eq(moderationReports.reporterPlayerId, player.id))
      .orderBy(desc(moderationReports.id))
      .limit(1);
    if (last && now.getTime() - last.createdAt.getTime() < REPORT_COOLDOWN_MS) {
      throw new ModerationError("REPORT_COOLDOWN", "You just filed a report — give it a minute");
    }
    const [row] = await tx
      .insert(moderationReports)
      .values({
        galaxyId: player.galaxyId,
        reporterPlayerId: player.id,
        kind: input.kind,
        ...(input.kind === "galaxy_message" ? { galaxyMessageId: input.messageId } : { hailMessageId: input.messageId }),
        snapshot: { handle: target.handle, playerId: target.authorPlayerId, body: target.body, at: target.at.toISOString(), ...(target.hailId ? { hailId: target.hailId } : {}) },
        reason,
        createdAt: now,
      })
      .returning({ id: moderationReports.id });
    const [n] = await tx.select({ n: count() }).from(moderationReports).where(eq(idCol, input.messageId));
    const reportCount = Number(n?.n ?? 0);
    let autoHidden = false;
    if (!target.hiddenAt && reportCount >= input.config.reportAutoHideThreshold) {
      await hideInTx(tx, input.kind, input.messageId, "auto", `hidden automatically: ${reportCount} reports`, now);
      autoHidden = true;
    }
    return { reportId: row!.id, reportCount, autoHidden, target };
  });
  if (result.autoHidden) await fanOutHidden(db, input.kind, input.messageId, result.target);
  return { reportId: result.reportId, reportCount: result.reportCount, autoHidden: result.autoHidden };
}

async function hideInTx(tx: Tx, kind: ModeratedKind, messageId: number, by: string, resolution: string, now: Date): Promise<number> {
  if (kind === "galaxy_message") {
    await tx.update(galaxyMessages).set({ hiddenAt: now, hiddenBy: by }).where(and(eq(galaxyMessages.id, messageId), isNull(galaxyMessages.hiddenAt)));
    // A hidden post badges nobody: its mention rows go with it.
    await tx.delete(commsMentions).where(eq(commsMentions.messageId, messageId));
  } else {
    await tx.update(hailMessages).set({ hiddenAt: now, hiddenBy: by }).where(and(eq(hailMessages.id, messageId), isNull(hailMessages.hiddenAt)));
  }
  const idCol = kind === "galaxy_message" ? moderationReports.galaxyMessageId : moderationReports.hailMessageId;
  const resolved = await tx
    .update(moderationReports)
    .set({ status: "resolved", resolution, resolvedBy: by, resolvedAt: now })
    .where(and(eq(idCol, messageId), eq(moderationReports.status, "pending")))
    .returning({ id: moderationReports.id });
  return resolved.length;
}

async function fanOutHidden(db: Db, kind: ModeratedKind, messageId: number, target: Target) {
  if (kind === "galaxy_message") await notifyGalaxyMessageHidden(db, { galaxyId: target.galaxyId, messageId });
  else if (target.hailId) await notifyHailMessageHidden(db, { galaxyId: target.galaxyId, playerIds: target.participants ?? [], hailId: target.hailId, messageId });
}

/** Staff hide (S10): the row stays for evidence, never renders again, pending reports resolve, clients drop it live. */
export async function hideMessage(
  db: Db,
  input: { kind: ModeratedKind; messageId: number; by: string; reason: string; now?: Date }
): Promise<{ hidden: true; reportsResolved: number; snapshot: { handle: string; playerId: string; body: string; at: string } }> {
  const now = input.now ?? new Date();
  const result = await db.transaction(async (tx) => {
    const target = await loadTarget(tx, input.kind, input.messageId);
    if (!target) throw new ModerationError("NO_SUCH_MESSAGE", "No such message");
    const reportsResolved = await hideInTx(tx, input.kind, input.messageId, input.by, `hidden: ${input.reason}`, now);
    return { target, reportsResolved };
  });
  await fanOutHidden(db, input.kind, input.messageId, result.target);
  const t = result.target;
  return { hidden: true, reportsResolved: result.reportsResolved, snapshot: { handle: t.handle, playerId: t.authorPlayerId, body: t.body, at: t.at.toISOString() } };
}

export async function restoreMessage(db: Db, input: { kind: ModeratedKind; messageId: number }): Promise<{ restored: true }> {
  const rows =
    input.kind === "galaxy_message"
      ? await db.update(galaxyMessages).set({ hiddenAt: null, hiddenBy: null }).where(eq(galaxyMessages.id, input.messageId)).returning({ id: galaxyMessages.id })
      : await db.update(hailMessages).set({ hiddenAt: null, hiddenBy: null }).where(eq(hailMessages.id, input.messageId)).returning({ id: hailMessages.id });
  if (rows.length === 0) throw new ModerationError("NO_SUCH_MESSAGE", "No such message");
  return { restored: true };
}

export const SILENCE_DURATIONS = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000, season: 400 * 86_400_000 } as const;
export type SilenceDuration = keyof typeof SILENCE_DURATIONS;

export async function silencePlayer(
  db: Db,
  input: { playerId: string; duration: SilenceDuration; reason: string; by: string; now?: Date }
): Promise<{ silenceId: number; until: string; handle: string; galaxyId: string }> {
  const now = input.now ?? new Date();
  const [player] = await db.select({ id: players.id, galaxyId: players.galaxyId, handle: players.handle }).from(players).where(eq(players.id, input.playerId)).limit(1);
  if (!player) throw new ModerationError("NO_SUCH_PLAYER", "No such player");
  const until = new Date(now.getTime() + SILENCE_DURATIONS[input.duration]);
  const [row] = await db
    .insert(chatSilences)
    .values({ playerId: player.id, galaxyId: player.galaxyId, until, reason: input.reason, createdBy: input.by, createdAt: now })
    .returning({ id: chatSilences.id });
  return { silenceId: row!.id, until: until.toISOString(), handle: player.handle, galaxyId: player.galaxyId };
}

export async function revokeSilence(db: Db, input: { silenceId: number; by: string; now?: Date }): Promise<{ revoked: true; playerId: string }> {
  const [row] = await db
    .update(chatSilences)
    .set({ revokedAt: input.now ?? new Date(), revokedBy: input.by })
    .where(and(eq(chatSilences.id, input.silenceId), isNull(chatSilences.revokedAt)))
    .returning({ playerId: chatSilences.playerId });
  if (!row) throw new ModerationError("NO_SUCH_MESSAGE", "No active silence with that id");
  return { revoked: true, playerId: row.playerId };
}

export async function listSilences(db: Db, input: { galaxyId?: string; now?: Date } = {}) {
  const now = input.now ?? new Date();
  const rows = await db
    .select({
      id: chatSilences.id,
      playerId: chatSilences.playerId,
      handle: players.handle,
      galaxyId: chatSilences.galaxyId,
      until: chatSilences.until,
      reason: chatSilences.reason,
      createdBy: chatSilences.createdBy,
      createdAt: chatSilences.createdAt,
    })
    .from(chatSilences)
    .innerJoin(players, eq(players.id, chatSilences.playerId))
    .where(and(isNull(chatSilences.revokedAt), gt(chatSilences.until, now), input.galaxyId ? eq(chatSilences.galaxyId, input.galaxyId) : undefined))
    .orderBy(desc(chatSilences.until));
  return rows.map((r: (typeof rows)[number]) => ({ ...r, until: r.until.toISOString(), createdAt: r.createdAt.toISOString() }));
}

/** 24 hourly buckets (oldest → newest) of chat messages across the three surfaces, and of reports. The dashboard sparkline. */
export async function chatActivity(db: Db, now = new Date()): Promise<{ messagesByHour: number[]; reportsByHour: number[] }> {
  const since = new Date(now.getTime() - 24 * 3_600_000);
  const bucket = (at: Date) => Math.min(23, Math.max(0, Math.floor((at.getTime() - since.getTime()) / 3_600_000)));
  const messagesByHour = new Array<number>(24).fill(0);
  const reportsByHour = new Array<number>(24).fill(0);
  const [c, g, h, r] = await Promise.all([
    db.select({ at: corpMessages.createdAt }).from(corpMessages).where(gt(corpMessages.createdAt, since)),
    db.select({ at: galaxyMessages.createdAt }).from(galaxyMessages).where(gt(galaxyMessages.createdAt, since)),
    db.select({ at: hailMessages.createdAt }).from(hailMessages).where(gt(hailMessages.createdAt, since)),
    db.select({ at: moderationReports.createdAt }).from(moderationReports).where(gt(moderationReports.createdAt, since)),
  ]);
  for (const row of [...c, ...g, ...h] as Array<{ at: Date }>) messagesByHour[bucket(row.at)]!++;
  for (const row of r as Array<{ at: Date }>) reportsByHour[bucket(row.at)]!++;
  return { messagesByHour, reportsByHour };
}
