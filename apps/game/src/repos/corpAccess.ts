/**
 * Corp access to a member's planet — one copy, shared by the planet repo and
 * the garrison write path in items.ts (which planets.ts imports, so these
 * can't live in planets.ts without a cycle).
 */
import { and, eq, isNull } from "drizzle-orm";
import { corpMembers, corps, players, type Db, type planets } from "@bbs/db";
import { normalizePolicies, type CorpPolicies, type CorpRole } from "@bbs/domain";
import type { PlayerRow } from "./players.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type PlanetLike = Pick<typeof planets.$inferSelect, "ownerPlayerId">;

/** Owner's corp id (affiliation derives from the owner row — no denormalized corpId). */
export async function ownerCorpOf(tx: Tx | Db, planet: PlanetLike): Promise<string | null> {
  if (!planet.ownerPlayerId) return null;
  const [owner] = await tx.select({ corpId: players.corpId }).from(players).where(eq(players.id, planet.ownerPlayerId)).limit(1);
  return owner?.corpId ?? null;
}

/**
 * Active corp members excluding the given player ids (the principal who
 * already got a private notice, plus anyone else who must not double-receive).
 * Used to fan mine/raid field reports to corp mates (#614).
 */
export async function corpMatePlayerIds(
  tx: Tx | Db,
  corpId: string,
  excludePlayerIds: readonly string[] = []
): Promise<string[]> {
  const exclude = new Set(excludePlayerIds);
  const rows = await tx
    .select({ playerId: corpMembers.playerId })
    .from(corpMembers)
    .innerJoin(players, eq(players.id, corpMembers.playerId))
    .where(and(eq(corpMembers.corpId, corpId), isNull(players.leftAt)));
  return rows.map((r) => r.playerId).filter((id) => !exclude.has(id));
}

/** owner | corp-member (with which relationship) | stranger. */
export async function accessOf(
  tx: Tx | Db,
  planet: PlanetLike,
  player: PlayerRow
): Promise<{ isOwner: boolean; isCorpMember: boolean; corpId: string | null }> {
  const isOwner = planet.ownerPlayerId === player.id;
  const corpId = await ownerCorpOf(tx, planet);
  const isCorpMember = !isOwner && !!corpId && corpId === player.corpId;
  return { isOwner, isCorpMember, corpId };
}

/** The caller's role in the owner's corp (null = not a member row). */
export async function corpRoleOf(tx: Tx | Db, corpId: string, playerId: string): Promise<CorpRole | null> {
  const [membership] = await tx
    .select({ role: corpMembers.role })
    .from(corpMembers)
    .where(and(eq(corpMembers.corpId, corpId), eq(corpMembers.playerId, playerId)))
    .limit(1);
  return (membership?.role as CorpRole | undefined) ?? null;
}

export async function corpPoliciesOf(tx: Tx | Db, corpId: string): Promise<CorpPolicies> {
  const [corp] = await tx.select({ policies: corps.policies }).from(corps).where(eq(corps.id, corpId)).limit(1);
  return normalizePolicies(corp?.policies);
}
