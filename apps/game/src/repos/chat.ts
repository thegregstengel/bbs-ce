/**
 * Galaxy posts (comms-hub v0.3 §3) + the ONE spam gate's shared input.
 * Free, level-gated, profanity/charset/link-gated, mention-resolving posts
 * into the Comms → Galaxy channel. Not outbox rows: chatter, not stories.
 */
import { and, eq, gt, inArray, isNull, lt, sql as dsql } from "drizzle-orm";
import { commsMentions, corpMembers, corpMessages, corps, galaxyMessages, hailMessages, playerBlocks, players, type Db } from "@bbs/db";
import {
  checkChatRate,
  containsLink,
  decorateHandle,
  mentionCandidates,
  resolveMentions,
  validatePostBody,
  GALAXY_POST_MIN_LENGTH,
  type ChatConfig,
  type HeldInsignia,
  type MentionTarget,
} from "@bbs/domain";
import { heldInsigniaFor } from "@bbs/jobs";
import { notifyGalaxyMessage } from "../live.js";
import { activeSilence } from "./moderation.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export class ChatError extends Error {
  constructor(
    public readonly code: "NOT_IN_GALAXY" | "CHAT_DISABLED" | "BAD_BODY" | "BELOW_LEVEL" | "SILENCED" | "CHAT_RATE_LIMITED" | "CHAT_FLOOD" | "TOO_MANY_MENTIONS",
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ChatError";
  }
}

/**
 * When this player's messages landed on ANY chat surface since `since` —
 * the input to the ONE spam gate (v0.3 §4): corp chat, Galaxy posts and
 * hails together. Switching channels never resets the gate.
 */
export async function recentChatTimestamps(tx: Tx | Db, playerId: string, since: Date): Promise<Date[]> {
  const [corp, galaxy, hail] = await Promise.all([
    tx.select({ at: corpMessages.createdAt }).from(corpMessages).where(and(eq(corpMessages.playerId, playerId), gt(corpMessages.createdAt, since))),
    tx.select({ at: galaxyMessages.createdAt }).from(galaxyMessages).where(and(eq(galaxyMessages.playerId, playerId), gt(galaxyMessages.createdAt, since))),
    tx.select({ at: hailMessages.createdAt }).from(hailMessages).where(and(eq(hailMessages.authorPlayerId, playerId), gt(hailMessages.createdAt, since))),
  ]);
  return [...corp, ...galaxy, ...hail].map((r: { at: Date }) => r.at);
}

export interface GalaxyPostView {
  id: number;
  playerId: string;
  handle: string;
  epithet: string | null;
  decoratedHandle: string;
  body: string;
  at: string;
  mentions: MentionTarget[];
  /** The viewer is a mentioned player, or a member of a mentioned corp. */
  mentionsMe: boolean;
}

function toView(
  row: typeof galaxyMessages.$inferSelect,
  insignia: HeldInsignia | null | undefined,
  mentions: MentionTarget[],
  mentionsMe: boolean
): GalaxyPostView {
  return {
    id: row.id,
    playerId: row.playerId,
    handle: row.handle,
    epithet: insignia?.epithet ?? null,
    decoratedHandle: decorateHandle(row.handle, insignia),
    body: row.body,
    at: row.createdAt.toISOString(),
    mentions,
    mentionsMe,
  };
}

/** The composer's rules, from the server: never mirrored on the client. */
export function postingRules(config: ChatConfig, player: { level: number }, silencedUntil: Date | null = null): {
  enabled: boolean;
  minLevel: number;
  maxLength: number;
  canPost: boolean;
  blockedReason: string | null;
  silencedUntil: string | null;
} {
  const enabled = config.enabled.galaxy;
  const belowLevel = player.level < config.minLevelToPost;
  return {
    enabled,
    minLevel: config.minLevelToPost,
    maxLength: config.maxLength.galaxy,
    canPost: enabled && !belowLevel && !silencedUntil,
    blockedReason: !enabled
      ? "Galaxy posts are closed this season"
      : silencedUntil
        ? `Silenced until ${silencedUntil.toISOString().slice(0, 16).replace("T", " ")} UTC`
        : belowLevel
          ? `Reach level ${config.minLevelToPost} to post to the galaxy`
          : null,
    silencedUntil: silencedUntil?.toISOString() ?? null,
  };
}

/**
 * Post to the galaxy. Gates in order — cheapest first, all before the row:
 * switch → body shape/profanity/links → (tx) level → the ONE spam gate →
 * galaxy flood cap → mentions resolved and capped → insert → fan-out rows.
 * Delivery is the synthetic public-lane envelope AFTER commit.
 */
export async function postGalaxyMessage(
  db: Db,
  input: { playerId: string; body: string; denylist: string[]; config: ChatConfig; now?: Date }
): Promise<GalaxyPostView> {
  const now = input.now ?? new Date();
  const { config } = input;
  if (!config.enabled.galaxy) throw new ChatError("CHAT_DISABLED", "Galaxy posts are closed this season");
  const valid = validatePostBody(input.body, input.denylist, { minLength: GALAXY_POST_MIN_LENGTH, maxLength: config.maxLength.galaxy });
  if (!valid.ok) throw new ChatError("BAD_BODY", valid.reason);
  const body = valid.body;
  if (config.linkPolicy === "block" && containsLink(body)) throw new ChatError("BAD_BODY", "Links aren't allowed in posts");

  const posted = await db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new ChatError("NOT_IN_GALAXY", "Not in an active season");
    if (player.level < config.minLevelToPost) {
      throw new ChatError("BELOW_LEVEL", `Reach level ${config.minLevelToPost} to post to the galaxy`);
    }
    const silence = await activeSilence(tx, player.id, now);
    if (silence) throw new ChatError("SILENCED", `You are silenced until ${silence.until.toISOString()}`, { until: silence.until.toISOString() });

    const recent = await recentChatTimestamps(tx, player.id, new Date(now.getTime() - config.sustained.windowSeconds * 1000));
    const rate = checkChatRate(recent, config, now);
    if (!rate.ok) {
      throw new ChatError("CHAT_RATE_LIMITED", `Slow down — try again in ${rate.retryAfterSeconds}s`, { retryAfterSeconds: rate.retryAfterSeconds });
    }

    const [minuteCount] = await tx
      .select({ n: dsql<number>`count(*)::int` })
      .from(galaxyMessages)
      .where(and(eq(galaxyMessages.galaxyId, player.galaxyId), gt(galaxyMessages.createdAt, new Date(now.getTime() - 60_000))));
    if ((minuteCount?.n ?? 0) >= config.floodPerMinute.galaxy) {
      throw new ChatError("CHAT_FLOOD", "The galaxy channel is flooded — try again in a minute");
    }

    // Mentions: one query per kind over every phrase an `@` could name.
    const phrases = [...new Set(mentionCandidates(body).flatMap((c) => c.phrases.map((p) => p.toLowerCase())))];
    const [knownPlayers, knownCorps] = phrases.length
      ? await Promise.all([
          tx
            .select({ id: players.id, handle: players.handle })
            .from(players)
            .where(and(eq(players.galaxyId, player.galaxyId), isNull(players.leftAt), inArray(dsql`lower(${players.handle})`, phrases))),
          tx
            .select({ id: corps.id, name: corps.name })
            .from(corps)
            .where(and(eq(corps.galaxyId, player.galaxyId), inArray(dsql`lower(${corps.name})`, phrases))),
        ])
      : [[], []];
    const mentions = resolveMentions(body, { players: knownPlayers, corps: knownCorps });
    if (mentions.length > config.maxMentionsPerPost) {
      throw new ChatError("TOO_MANY_MENTIONS", `A post can mention at most ${config.maxMentionsPerPost} captains or corporations`);
    }

    const [row] = await tx
      .insert(galaxyMessages)
      .values({ galaxyId: player.galaxyId, playerId: player.id, handle: player.handle, body, createdAt: now })
      .returning();

    // Fan-out: every mentioned player + every member of a mentioned corp, never the author.
    const targets = new Set<string>();
    for (const m of mentions) {
      if (m.kind === "player") targets.add(m.id);
      else {
        const members = await tx.select({ playerId: corpMembers.playerId }).from(corpMembers).where(eq(corpMembers.corpId, m.id));
        for (const mm of members) targets.add(mm.playerId);
      }
    }
    targets.delete(player.id);
    if (targets.size > 0) {
      await tx.insert(commsMentions).values([...targets].map((playerId) => ({ galaxyId: player.galaxyId, messageId: row!.id, playerId, createdAt: now })));
    }

    const insignia = (await heldInsigniaFor(tx as unknown as Db, [player.id])).get(player.id) ?? null;
    return { view: toView(row!, insignia, mentions, false), galaxyId: player.galaxyId, mentionedPlayerIds: [...targets] };
  });

  await notifyGalaxyMessage(db, {
    galaxyId: posted.galaxyId,
    payload: {
      messageId: posted.view.id,
      playerId: posted.view.playerId,
      handle: posted.view.handle,
      epithet: posted.view.epithet,
      decoratedHandle: posted.view.decoratedHandle,
      body: posted.view.body,
      at: posted.view.at,
      mentions: posted.view.mentions,
      mentionedPlayerIds: posted.mentionedPlayerIds,
    },
  });
  return posted.view;
}

/** Newest first, hidden rows excluded, with `mentionsMe` resolved for the viewer. */
export async function listGalaxyMessages(
  db: Db,
  input: { galaxyId: string; viewerPlayerId: string; limit?: number; before?: number }
): Promise<{ messages: GalaxyPostView[]; nextBefore: number | null }> {
  const limit = Math.min(input.limit ?? 50, 100);
  // Blocks (v0.3 §5 S5): a captain I blocked is invisible on the Galaxy channel too.
  const rows = await db
    .select()
    .from(galaxyMessages)
    .where(
      and(
        eq(galaxyMessages.galaxyId, input.galaxyId),
        isNull(galaxyMessages.hiddenAt),
        input.before ? lt(galaxyMessages.id, input.before) : undefined,
        dsql`not exists (select 1 from ${playerBlocks} b where b.player_id = ${input.viewerPlayerId} and b.blocked_player_id = ${galaxyMessages.playerId})`
      )
    )
    .orderBy(dsql`${galaxyMessages.id} desc`)
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  if (page.length === 0) return { messages: [], nextBefore: null };
  const ids = page.map((r: { id: number }) => r.id);
  const [held, mine] = await Promise.all([
    heldInsigniaFor(db, [...new Set(page.map((r: { playerId: string }) => r.playerId))]),
    db
      .select({ messageId: commsMentions.messageId })
      .from(commsMentions)
      .where(and(eq(commsMentions.playerId, input.viewerPlayerId), inArray(commsMentions.messageId, ids))),
  ]);
  const mentionsMe = new Set(mine.map((m: { messageId: number }) => m.messageId));
  // Mention targets are re-derived from the body for rendering (highlight);
  // the fan-out rows are the badge truth. Cheap: no lookups, names only.
  return {
    messages: page.map((r: (typeof rows)[number]) => toView(r, held.get(r.playerId), mentionNamesOf(r.body), mentionsMe.has(r.id))),
    nextBefore: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  };
}

/** For highlighting only: every `@phrase` in the body, longest form, unresolved. */
function mentionNamesOf(body: string): MentionTarget[] {
  return mentionCandidates(body).map((c) => ({ kind: "player" as const, id: "", name: c.phrases[0]! }));
}

export async function unseenMentionCount(db: Db, playerId: string, cap: number): Promise<number> {
  const sub = db
    .select({ id: commsMentions.id })
    .from(commsMentions)
    .where(and(eq(commsMentions.playerId, playerId), isNull(commsMentions.seenAt)))
    .limit(cap + 1)
    .as("unseen");
  const [row] = await db.select({ n: dsql<number>`count(*)::int` }).from(sub);
  return row?.n ?? 0;
}

export async function markMentionsSeen(db: Db, playerId: string, now = new Date()): Promise<void> {
  await db.update(commsMentions).set({ seenAt: now }).where(and(eq(commsMentions.playerId, playerId), isNull(commsMentions.seenAt)));
}
