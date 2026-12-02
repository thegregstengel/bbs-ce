/**
 * Hails (comms-hub v0.3 §2): direct text chat between two captains in the
 * same season. ONE thread per pair; `start` creates or finds it (L5 for the
 * starter, no text), `send` is thread-scoped. Blocks are silent: a blocked
 * captain's hails are stored but never listed, counted or delivered to the
 * blocker, and the blocker cannot hail them either.
 */
import { and, desc, eq, inArray, isNull, lt, ne, or, sql as dsql } from "drizzle-orm";
import { hailMessages, hails, playerBlocks, players, type Db } from "@bbs/db";
import { checkChatRate, containsLink, decorateHandle, validatePostBody, GALAXY_POST_MIN_LENGTH, type ChatConfig, type HeldInsignia } from "@bbs/domain";
import { heldInsigniaFor } from "@bbs/jobs";
import { notifyHailMessage } from "../live.js";
import { recentChatTimestamps } from "./chat.js";
import { activeSilence } from "./moderation.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export class HailError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "CHAT_DISABLED"
      | "BELOW_LEVEL"
      | "NO_SUCH_PLAYER"
      | "SELF"
      | "BLOCKED"
      | "NO_SUCH_HAIL"
      | "BAD_BODY"
      | "SILENCED"
      | "CHAT_RATE_LIMITED",
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "HailError";
  }
}

const pair = (a: string, b: string) => (a < b ? ([a, b] as const) : ([b, a] as const));

async function blockedEitherWay(db: Tx | Db, a: string, b: string): Promise<{ aBlocksB: boolean; bBlocksA: boolean }> {
  const rows = await db
    .select({ playerId: playerBlocks.playerId, blockedPlayerId: playerBlocks.blockedPlayerId })
    .from(playerBlocks)
    .where(or(and(eq(playerBlocks.playerId, a), eq(playerBlocks.blockedPlayerId, b)), and(eq(playerBlocks.playerId, b), eq(playerBlocks.blockedPlayerId, a))));
  return {
    aBlocksB: rows.some((r: { playerId: string }) => r.playerId === a),
    bBlocksA: rows.some((r: { playerId: string }) => r.playerId === b),
  };
}

/** Every player id `playerId` has blocked. Filters lists, live tails and Galaxy posts. */
export async function blockedIdsFor(db: Db, playerId: string): Promise<Set<string>> {
  const rows = await db.select({ id: playerBlocks.blockedPlayerId }).from(playerBlocks).where(eq(playerBlocks.playerId, playerId));
  return new Set(rows.map((r: { id: string }) => r.id));
}

export interface HailThreadView {
  hailId: number;
  other: { playerId: string; handle: string; epithet: string | null; decoratedHandle: string };
  lastMessageAt: string | null;
  preview: string | null;
  unread: number;
}

/**
 * Create-or-find the pair's thread. Level-gated for a NEW thread only
 * ("L5 to start a hail, no gate to reply"). Refuses self and a captain the
 * caller blocked; a captain who blocked the CALLER gets the thread silently
 * (they will never see it).
 */
export async function startHail(
  db: Db,
  input: { playerId: string; targetPlayerId: string; config: ChatConfig }
): Promise<{ hailId: number; created: boolean }> {
  if (!input.config.enabled.hails) throw new HailError("CHAT_DISABLED", "Hails are closed this season");
  if (input.playerId === input.targetPlayerId) throw new HailError("SELF", "You cannot hail yourself");
  return db.transaction(async (tx) => {
    const [me] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!me || me.leftAt) throw new HailError("NOT_IN_GALAXY", "Not in an active season");
    const [target] = await tx
      .select({ id: players.id, galaxyId: players.galaxyId, leftAt: players.leftAt })
      .from(players)
      .where(and(eq(players.id, input.targetPlayerId), eq(players.galaxyId, me.galaxyId)))
      .limit(1);
    if (!target || target.leftAt) throw new HailError("NO_SUCH_PLAYER", "No such captain in this galaxy");
    const blocks = await blockedEitherWay(tx, me.id, target.id);
    if (blocks.aBlocksB) throw new HailError("BLOCKED", "You have blocked this captain");
    const [a, b] = pair(me.id, target.id);
    const [existing] = await tx
      .select({ id: hails.id })
      .from(hails)
      .where(and(eq(hails.galaxyId, me.galaxyId), eq(hails.playerAId, a), eq(hails.playerBId, b)))
      .limit(1);
    if (existing) return { hailId: existing.id, created: false };
    if (me.level < input.config.minLevelToPost) {
      throw new HailError("BELOW_LEVEL", `Reach level ${input.config.minLevelToPost} to hail another captain`);
    }
    const [row] = await tx.insert(hails).values({ galaxyId: me.galaxyId, playerAId: a, playerBId: b }).returning({ id: hails.id });
    return { hailId: row!.id, created: true };
  });
}

async function threadFor(tx: Tx | Db, hailId: number, playerId: string) {
  const [row] = await tx
    .select()
    .from(hails)
    .where(and(eq(hails.id, hailId), or(eq(hails.playerAId, playerId), eq(hails.playerBId, playerId))))
    .limit(1);
  if (!row) throw new HailError("NO_SUCH_HAIL", "No such hail");
  return row;
}

export interface HailMessageView {
  id: number;
  hailId: number;
  authorPlayerId: string;
  handle: string;
  decoratedHandle: string;
  body: string;
  at: string;
}

function toMessageView(row: typeof hailMessages.$inferSelect, insignia?: HeldInsignia | null): HailMessageView {
  return {
    id: row.id,
    hailId: row.hailId,
    authorPlayerId: row.authorPlayerId,
    handle: row.handle,
    decoratedHandle: decorateHandle(row.handle, insignia),
    body: row.body,
    at: row.createdAt.toISOString(),
  };
}

/** Thread-scoped: the caller must be a participant. No level gate. The ONE spam gate counts it. */
export async function sendHail(
  db: Db,
  input: { playerId: string; hailId: number; body: string; denylist: string[]; config: ChatConfig; now?: Date }
): Promise<HailMessageView> {
  const now = input.now ?? new Date();
  const { config } = input;
  if (!config.enabled.hails) throw new HailError("CHAT_DISABLED", "Hails are closed this season");
  const valid = validatePostBody(input.body, input.denylist, { minLength: GALAXY_POST_MIN_LENGTH, maxLength: config.maxLength.hails });
  if (!valid.ok) throw new HailError("BAD_BODY", valid.reason);
  const body = valid.body;
  if (config.linkPolicy === "block" && containsLink(body)) throw new HailError("BAD_BODY", "Links aren't allowed in hails");

  const sent = await db.transaction(async (tx) => {
    const [me] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!me || me.leftAt) throw new HailError("NOT_IN_GALAXY", "Not in an active season");
    const thread = await threadFor(tx, input.hailId, me.id);
    const otherId = thread.playerAId === me.id ? thread.playerBId : thread.playerAId;
    const blocks = await blockedEitherWay(tx, me.id, otherId);
    if (blocks.aBlocksB) throw new HailError("BLOCKED", "You have blocked this captain");
    const silence = await activeSilence(tx, me.id, now);
    if (silence) throw new HailError("SILENCED", `You are silenced until ${silence.until.toISOString()}`, { until: silence.until.toISOString() });

    const recent = await recentChatTimestamps(tx, me.id, new Date(now.getTime() - config.sustained.windowSeconds * 1000));
    const rate = checkChatRate(recent, config, now);
    if (!rate.ok) {
      throw new HailError("CHAT_RATE_LIMITED", `Slow down — try again in ${rate.retryAfterSeconds}s`, { retryAfterSeconds: rate.retryAfterSeconds });
    }

    const [row] = await tx.insert(hailMessages).values({ hailId: thread.id, authorPlayerId: me.id, handle: me.handle, body, createdAt: now }).returning();
    // The sender has read their own message; the other side's marker is untouched.
    const mine = thread.playerAId === me.id ? { lastReadAId: row!.id } : { lastReadBId: row!.id };
    await tx.update(hails).set({ lastMessageAt: now, ...mine }).where(eq(hails.id, thread.id));
    const insignia = (await heldInsigniaFor(tx as unknown as Db, [me.id])).get(me.id) ?? null;
    return { view: toMessageView(row!, insignia), galaxyId: me.galaxyId, otherId, deliverToOther: !blocks.bBlocksA };
  });

  // Private lane, once per participant: the sender's other devices, and the
  // recipient unless they have blocked the sender (silent).
  const payload = { ...sent.view };
  await notifyHailMessage(db, { galaxyId: sent.galaxyId, playerId: input.playerId, payload });
  if (sent.deliverToOther) await notifyHailMessage(db, { galaxyId: sent.galaxyId, playerId: sent.otherId, payload });
  return sent.view;
}

/** My threads, most recent first, minus captains I have blocked. */
export async function listHails(db: Db, playerId: string): Promise<HailThreadView[]> {
  const blocked = await blockedIdsFor(db, playerId);
  const rows = await db
    .select()
    .from(hails)
    .where(or(eq(hails.playerAId, playerId), eq(hails.playerBId, playerId)))
    .orderBy(desc(hails.lastMessageAt), desc(hails.id));
  const mine = rows.filter((r: (typeof rows)[number]) => !blocked.has(r.playerAId === playerId ? r.playerBId : r.playerAId));
  if (mine.length === 0) return [];
  const otherIds = mine.map((r: (typeof rows)[number]) => (r.playerAId === playerId ? r.playerBId : r.playerAId));
  const [others, held, previews, unread] = await Promise.all([
    db.select({ id: players.id, handle: players.handle }).from(players).where(inArray(players.id, otherIds)),
    heldInsigniaFor(db, otherIds),
    db
      .select({ hailId: hailMessages.hailId, body: hailMessages.body })
      .from(hailMessages)
      .where(
        and(
          inArray(hailMessages.hailId, mine.map((r: (typeof rows)[number]) => r.id)),
          isNull(hailMessages.hiddenAt),
          dsql`${hailMessages.id} = (select max(id) from hail_messages m where m.hail_id = ${hailMessages.hailId} and m.hidden_at is null)`
        )
      ),
    db
      .select({ hailId: hailMessages.hailId, n: dsql<number>`count(*)::int` })
      .from(hailMessages)
      .innerJoin(hails, eq(hails.id, hailMessages.hailId))
      .where(
        and(
          inArray(hailMessages.hailId, mine.map((r: (typeof rows)[number]) => r.id)),
          ne(hailMessages.authorPlayerId, playerId),
          isNull(hailMessages.hiddenAt),
          dsql`${hailMessages.id} > case when ${hails.playerAId} = ${playerId} then ${hails.lastReadAId} else ${hails.lastReadBId} end`
        )
      )
      .groupBy(hailMessages.hailId),
  ]);
  const handleOf = new Map(others.map((o: { id: string; handle: string }) => [o.id, o.handle]));
  const previewOf = new Map(previews.map((p: { hailId: number; body: string }) => [p.hailId, p.body]));
  const unreadOf = new Map(unread.map((u: { hailId: number; n: number }) => [u.hailId, u.n]));
  return mine.map((r: (typeof rows)[number]) => {
    const otherId = r.playerAId === playerId ? r.playerBId : r.playerAId;
    const handle = handleOf.get(otherId) ?? "Unknown captain";
    const insignia = held.get(otherId);
    return {
      hailId: r.id,
      other: { playerId: otherId, handle, epithet: insignia?.epithet ?? null, decoratedHandle: decorateHandle(handle, insignia) },
      lastMessageAt: r.lastMessageAt?.toISOString() ?? null,
      preview: previewOf.get(r.id) ?? null,
      unread: unreadOf.get(r.id) ?? 0,
    };
  });
}

/** Sum of per-thread unread across threads I can see — the Comms chip. Bounded. */
export async function unreadHailCount(db: Db, playerId: string, cap: number): Promise<number> {
  const threads = await listHails(db, playerId);
  return Math.min(cap + 1, threads.reduce((n, t) => n + t.unread, 0));
}

export async function hailThread(
  db: Db,
  input: { playerId: string; hailId: number; limit?: number; before?: number }
): Promise<{ messages: HailMessageView[]; nextBefore: number | null; other: HailThreadView["other"] }> {
  const thread = await threadFor(db, input.hailId, input.playerId);
  const otherId = thread.playerAId === input.playerId ? thread.playerBId : thread.playerAId;
  const blocked = await blockedIdsFor(db, input.playerId);
  if (blocked.has(otherId)) throw new HailError("NO_SUCH_HAIL", "No such hail");
  const limit = Math.min(input.limit ?? 50, 100);
  const rows = await db
    .select()
    .from(hailMessages)
    .where(and(eq(hailMessages.hailId, thread.id), isNull(hailMessages.hiddenAt), input.before ? lt(hailMessages.id, input.before) : undefined))
    .orderBy(desc(hailMessages.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const [other] = await db.select({ handle: players.handle }).from(players).where(eq(players.id, otherId)).limit(1);
  const held = await heldInsigniaFor(db, [input.playerId, otherId]);
  const otherHandle = other?.handle ?? "Unknown captain";
  return {
    messages: page.map((r: (typeof rows)[number]) => toMessageView(r, held.get(r.authorPlayerId))),
    nextBefore: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    other: { playerId: otherId, handle: otherHandle, epithet: held.get(otherId)?.epithet ?? null, decoratedHandle: decorateHandle(otherHandle, held.get(otherId)) },
  };
}

/** "I have read up to this id" on MY side of the thread. Monotonic. */
export async function markHailRead(db: Db, input: { playerId: string; hailId: number; lastSeenId: number }): Promise<void> {
  const thread = await threadFor(db, input.hailId, input.playerId);
  const col = thread.playerAId === input.playerId ? hails.lastReadAId : hails.lastReadBId;
  await db.update(hails).set(thread.playerAId === input.playerId ? { lastReadAId: dsql`greatest(${col}, ${input.lastSeenId})` } : { lastReadBId: dsql`greatest(${col}, ${input.lastSeenId})` }).where(eq(hails.id, thread.id));
}

/** Handle-prefix search over the galaxy: handle + insignia only, never online state. Excludes me and my blocks. */
export async function searchCaptains(
  db: Db,
  input: { playerId: string; galaxyId: string; q: string; limit?: number }
): Promise<Array<{ playerId: string; handle: string; epithet: string | null; decoratedHandle: string }>> {
  const q = input.q.trim().toLowerCase().replace(/[%_]/g, "");
  if (q.length < 2) return [];
  const blocked = await blockedIdsFor(db, input.playerId);
  const rows = await db
    .select({ id: players.id, handle: players.handle })
    .from(players)
    .where(and(eq(players.galaxyId, input.galaxyId), isNull(players.leftAt), ne(players.id, input.playerId), dsql`lower(${players.handle}) like ${q + "%"}`))
    .orderBy(players.handle)
    .limit(Math.min(input.limit ?? 10, 25) + blocked.size);
  const visible = rows.filter((r: { id: string }) => !blocked.has(r.id)).slice(0, Math.min(input.limit ?? 10, 25));
  const held = await heldInsigniaFor(db, visible.map((r: { id: string }) => r.id));
  return visible.map((r: { id: string; handle: string }) => ({
    playerId: r.id,
    handle: r.handle,
    epithet: held.get(r.id)?.epithet ?? null,
    decoratedHandle: decorateHandle(r.handle, held.get(r.id)),
  }));
}

export async function blockCaptain(db: Db, input: { playerId: string; blockedPlayerId: string; galaxyId: string }): Promise<void> {
  if (input.playerId === input.blockedPlayerId) throw new HailError("SELF", "You cannot block yourself");
  const [target] = await db.select({ id: players.id }).from(players).where(and(eq(players.id, input.blockedPlayerId), eq(players.galaxyId, input.galaxyId))).limit(1);
  if (!target) throw new HailError("NO_SUCH_PLAYER", "No such captain in this galaxy");
  await db.insert(playerBlocks).values({ playerId: input.playerId, blockedPlayerId: input.blockedPlayerId }).onConflictDoNothing();
}

export async function unblockCaptain(db: Db, input: { playerId: string; blockedPlayerId: string }): Promise<void> {
  await db.delete(playerBlocks).where(and(eq(playerBlocks.playerId, input.playerId), eq(playerBlocks.blockedPlayerId, input.blockedPlayerId)));
}

export async function listBlocks(db: Db, playerId: string): Promise<Array<{ playerId: string; handle: string }>> {
  const rows = await db
    .select({ playerId: playerBlocks.blockedPlayerId, handle: players.handle })
    .from(playerBlocks)
    .innerJoin(players, eq(players.id, playerBlocks.blockedPlayerId))
    .where(eq(playerBlocks.playerId, playerId))
    .orderBy(players.handle);
  return rows;
}
