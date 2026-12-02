/**
 * Season insignia repository — THE grant/revoke/read paths for the earn-only,
 * season-scoped flex layer (2026-07-15). One copy, shared by every grant
 * site: goals.claimTier (gold epithets), named-NPC kill settlement (the
 * Bane), combat resolution (Void-Scarred), the events desk (claimEvent),
 * and the admin console. Never a purchase path — by design there is no
 * credits parameter anywhere in this file.
 *
 * Rows live in player_insignia (galaxy cascade — they burn with the season).
 * Uniqueness is (playerId, insigniaKey): grants are idempotent by
 * construction (onConflictDoNothing), so double-fired claims can't mint twice.
 */
import { and, desc, eq, gte, inArray, isNull, notExists } from "drizzle-orm";
import { playerInsignia, players, userAwards, type Db } from "@bbs/db";
import {
  LEGEND_INSIGNIA_KEY,
  PERMANENT_INSIGNIA_KEYS,
  insigniaDefFor,
  legendUnlockFor,
  minWholeXpForLegendRank,
  type ProgressionConfig,
  type HeldInsignia,
  type InsigniaGrantSource,
} from "@bbs/domain";

/** In-transaction handle (the seasonEnd.ts convention). */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface InsigniaGrantInput {
  galaxyId: string;
  playerId: string;
  /** Registry key, or a dynamic mint ("npc_bane:<npcId>" — pass `label` too). */
  key: string;
  grantedBy: InsigniaGrantSource;
  /** Resolved label for dynamic mints; static keys default to the registry label. */
  label?: string;
}

export class InsigniaError extends Error {
  constructor(
    public readonly code: "UNKNOWN_INSIGNIA" | "LABEL_REQUIRED",
    message: string
  ) {
    super(message);
  }
}

/**
 * Grant an insignia (idempotent). Returns whether a NEW row was minted —
 * a repeat grant is a no-op, never an error (claims may legitimately race).
 */
export async function grantInsignia(
  db: Db | Tx,
  input: InsigniaGrantInput
): Promise<{ granted: boolean; slot: string; label: string }> {
  const def = insigniaDefFor(input.key);
  if (!def) throw new InsigniaError("UNKNOWN_INSIGNIA", `No such insignia: ${input.key}`);
  const label = input.label ?? (def.dynamic ? undefined : def.label);
  if (!label) throw new InsigniaError("LABEL_REQUIRED", `Dynamic insignia ${def.key} needs a resolved label`);
  const inserted = await db
    .insert(playerInsignia)
    .values({
      galaxyId: input.galaxyId,
      playerId: input.playerId,
      insigniaKey: input.key,
      slot: def.slot,
      label,
      grantedBy: input.grantedBy,
    })
    .onConflictDoNothing()
    .returning({ id: playerInsignia.id });
  return { granted: inserted.length > 0, slot: def.slot, label };
}

/**
 * #377 Legend 40 — mint the Ascendant epithet for every captain in the
 * galaxy whose season XP has reached `cosmetic.legend40`. Runs on the world
 * tick (idempotent: the (player, key) unique index + onConflictDoNothing, and
 * the query already skips holders). Returns how many were newly minted.
 * Legend is season XP, so the insignia burns with the galaxy like every
 * other earned insignia.
 */
export async function runLegendInsigniaSweep(
  db: Db,
  galaxyId: string,
  progression: Pick<ProgressionConfig, "curve" | "paragonXpStep">
): Promise<number> {
  // Whole XP, never the exact threshold: a season's curve can put that
  // between two integers, and a fractional bound is not a valid bigint
  // parameter — the query fails and takes the whole tick with it.
  const threshold = minWholeXpForLegendRank(legendUnlockFor("cosmetic.legend40").minLegend, progression);
  if (threshold === null) return 0; // uncapped curve — no Legend ranks
  const due = await db
    .select({ id: players.id })
    .from(players)
    .where(
      and(
        eq(players.galaxyId, galaxyId),
        gte(players.xp, threshold),
        notExists(
          db
            .select({ id: playerInsignia.id })
            .from(playerInsignia)
            .where(and(eq(playerInsignia.playerId, players.id), eq(playerInsignia.insigniaKey, LEGEND_INSIGNIA_KEY)))
        )
      )
    );
  let minted = 0;
  for (const p of due) {
    const r = await grantInsignia(db, { galaxyId, playerId: p.id, key: LEGEND_INSIGNIA_KEY, grantedBy: "legend" });
    if (r.granted) minted++;
  }
  return minted;
}

/** Revoke (admin backstop). Returns whether a row existed. */
export async function revokeInsignia(db: Db, input: { playerId: string; key: string }): Promise<boolean> {
  const deleted = await db
    .delete(playerInsignia)
    .where(and(eq(playerInsignia.playerId, input.playerId), eq(playerInsignia.insigniaKey, input.key)))
    .returning({ id: playerInsignia.id });
  return deleted.length > 0;
}

/** A player's full insignia list (profile modal / console). */
export async function listInsignia(db: Db, playerId: string) {
  return db
    .select()
    .from(playerInsignia)
    .where(eq(playerInsignia.playerId, playerId))
    .orderBy(desc(playerInsignia.grantedAt));
}

/**
 * The decorate slots (shipPrefix + epithet) for a set of players in one
 * query — render paths (presence, sector view, combat recaps) call this and
 * feed the result to domain decorateHandle/decorateShipName. Latest grant
 * wins per slot (a captain with three Banes flies the newest).
 */
export async function heldInsigniaFor(db: Db, playerIds: string[]): Promise<Map<string, HeldInsignia>> {
  const held = new Map<string, HeldInsignia>();
  if (playerIds.length === 0) return held;
  const rows = await db
    .select({
      playerId: playerInsignia.playerId,
      slot: playerInsignia.slot,
      label: playerInsignia.label,
    })
    .from(playerInsignia)
    .where(and(inArray(playerInsignia.playerId, playerIds), inArray(playerInsignia.slot, ["shipPrefix", "epithet"])))
    .orderBy(playerInsignia.grantedAt); // ascending: later rows overwrite = latest wins
  for (const row of rows) {
    const entry = held.get(row.playerId) ?? {};
    if (row.slot === "shipPrefix") entry.shipPrefix = row.label;
    if (row.slot === "epithet") entry.epithet = row.label;
    held.set(row.playerId, entry);
  }
  return held;
}

// ---------------------------------------------------------------------------
// Founder tier (permanent insignia) — the user-level honor roll. The roll is
// user_awards (cross-season, survives every galaxy cascade); the season-facing
// row is still a plain player_insignia mint, so every render path — presence
// decoration, profile, console inspector — works untouched. Re-minting happens
// wherever a fresh season state is seeded: joinSeason and resetPlayerSeasonState.
// ---------------------------------------------------------------------------

/** Put a user on the honor roll (idempotent). The key must be a permanent def. */
export async function enrollPermanentInsignia(db: Db, input: { userId: string; key: string }): Promise<{ enrolled: boolean }> {
  const def = insigniaDefFor(input.key);
  if (!def?.permanent) throw new InsigniaError("UNKNOWN_INSIGNIA", `Not a permanent insignia: ${input.key}`);
  const inserted = await db
    .insert(userAwards)
    .values({ userId: input.userId, awardId: input.key })
    .onConflictDoNothing()
    .returning({ awardId: userAwards.awardId });
  return { enrolled: inserted.length > 0 };
}

/** Strike a user from the honor roll (the current season's row is the caller's revoke). */
export async function revokePermanentInsignia(db: Db, input: { userId: string; key: string }): Promise<boolean> {
  const deleted = await db
    .delete(userAwards)
    .where(and(eq(userAwards.userId, input.userId), eq(userAwards.awardId, input.key)))
    .returning({ awardId: userAwards.awardId });
  return deleted.length > 0;
}

/**
 * Mint the user's permanent insignia into a freshly seeded season state
 * (join / admin reset — both call inside their transaction). Idempotent
 * like every grant.
 */
export async function mintPermanentInsignia(db: Db | Tx, input: { userId: string; playerId: string; galaxyId: string }): Promise<void> {
  if (PERMANENT_INSIGNIA_KEYS.length === 0) return;
  const roll = await db
    .select({ awardId: userAwards.awardId })
    .from(userAwards)
    .where(and(eq(userAwards.userId, input.userId), inArray(userAwards.awardId, PERMANENT_INSIGNIA_KEYS)));
  for (const row of roll) {
    await grantInsignia(db, { galaxyId: input.galaxyId, playerId: input.playerId, key: row.awardId, grantedBy: "admin" });
  }
}

/**
 * The player's UNSPENT spendable insignia row (cartographers_mark), locked
 * FOR UPDATE — sector naming consumes exactly one.
 */
export async function lockUnspentInsignia(db: Db, playerId: string, key: string) {
  const [row] = await db
    .select()
    .from(playerInsignia)
    .where(and(eq(playerInsignia.playerId, playerId), eq(playerInsignia.insigniaKey, key), isNull(playerInsignia.spentAt)))
    .for("update");
  return row ?? null;
}
