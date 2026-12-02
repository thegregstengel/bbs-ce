/**
 * Ship destruction + escape pod — hull spec §5/§6. THE one destruction path:
 * hull hits 0 → ship + installed tech + cargo gone, ALL remaining turns wiped
 * to 0 (kept deliberately), wallet/bank/XP untouched (looting has already run
 * — order is load-bearing), then the pod places the player.
 *
 * Every damage surface calls through here: initiated combat, NPC ambushes,
 * fleet strikes (any member, either side), mine/defense entry triggers,
 * hazard arrivals, deliberate ordnance attacks, and siege defeats. v1
 * duplicated respawn in two places with divergent sector rules — that
 * divergence dies here.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { outboxEvents, planets, players, ships, type Db } from "@bbs/db";
import { COMBAT_CONFIG, STARTER_SHIP, STARTING_SECTOR, stackImmunityMs } from "@bbs/domain";
import type { PlayerRow } from "./players.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The death counter (2026-10-08). `stats.deaths` used to be written ONLY by
 * pvpSettlement, for a PvP defender destroyed by the attacker — so NPC
 * ambushes, PvE losses, mines, hazards, sieges and losing your own attack
 * never counted, and a level-100 captain with four lost hulls read 0 deaths.
 * The death now lives HERE, on the one destruction path, as a SQL increment
 * in the pod's own player update.
 *
 * Callers that write a `stats` SNAPSHOT (read before the fight) in a later
 * update of the same row would clobber that increment — they fold the death
 * into their snapshot with `withDeath`, so both writes land the same value.
 */
export function withDeath<T extends Record<string, number>>(stats: T, destroyed: boolean): T {
  return destroyed ? { ...stats, deaths: (stats.deaths ?? 0) + 1 } : stats;
}

const deathIncrement = sql`jsonb_set(coalesce(${players.stats}, '{}'::jsonb), '{deaths}', to_jsonb(coalesce((${players.stats}->>'deaths')::int, 0) + 1))`;

/** Marker prefix (hull spec §6): ship-requiring procedures embed this while a pod choice is pending. */
export const POD_CHOICE_PENDING = "POD_CHOICE_PENDING";

export function noShipMessage(player: Pick<PlayerRow, "podChoice">): string {
  return player.podChoice
    ? `${POD_CHOICE_PENDING}: your ship has been destroyed — choose your escape pod destination`
    : "No active ship";
}

/**
 * The message every hull-acquiring surface refuses with while a pod choice is
 * outstanding. See `podChoiceOutstanding`.
 */
export const POD_BLOCKS_HULL_MESSAGE =
  "Your escape pod is still adrift — choose a destination before taking another hull";

/**
 * True while the player owes an escape-pod destination (hull spec §6).
 *
 * A pending pod is meant to be a state with NO ship: the choice is the
 * respawn, and activating a hull is its output. Nothing enforced that, so a
 * destroyed captain could walk into the garage, switch to a reserve hull, and
 * only THEN cash the pod — turning the respawn into a free, turn-less
 * teleport to Sector 0 or their starbase at full strength. Die at any
 * non-Federation starport with a shipyard and it was a free cross-galaxy warp.
 *
 * It also broke the `ships_one_active` invariant: `choosePodDestination`
 * activates a garage ship unconditionally, so a captain who had already
 * re-armed hit the partial unique index and wedged with an unresolvable pod.
 *
 * Both die at the source — you cannot hold a hull and a pod at the same time.
 */
export function podChoiceOutstanding(player: Pick<PlayerRow, "podChoice">): boolean {
  return player.podChoice !== null && player.podChoice !== undefined;
}

/**
 * Deterministic garage order. `survivors[0]` off an unordered select is
 * whatever the heap hands back, so which hull a captain woke up in changed
 * between identical deaths. Oldest first — the hull you have had longest is
 * the one the pod finds.
 */
async function garageShips(tx: Tx, playerId: string) {
  return tx.select().from(ships).where(eq(ships.playerId, playerId)).orderBy(asc(ships.createdAt), asc(ships.id));
}

export interface DestructionOutcome {
  destroyed: true;
  /** Non-null ⇔ the player must choose (starbase + garage ships exist). */
  podChoice: { planetId: string; planetName: string; sectorNumber: number } | null;
  /** Where the player was placed (null while a choice is pending). */
  sectorNumber: number | null;
  starterGranted: boolean;
}

/**
 * Destroy `ship` and run the escape pod flow for its owner. Callers must have
 * the player row locked and must NOT have applied stat updates to the ship
 * (it is deleted here). Does NOT touch credits — looting happens before.
 *
 * Respawn protection (2026-08-04 ruling, playtest bug #5): ANY death — PvP,
 * fleet, NPC ambush, mines, hazards, siege — stamps the standard post-combat
 * immunity window, so nobody is re-ambushed on arrival with 0 turns. The
 * write STACKS (a purchased contract is never shortened) and the PvP callers
 * that also patch immunity in their own player update stack onto the same
 * value, so the two writes agree.
 */
export async function destroyShipAndEjectPod(
  tx: Tx,
  input: { player: PlayerRow; shipId: string; cause: string; now?: Date }
): Promise<DestructionOutcome> {
  const { player, shipId } = input;
  const now = input.now ?? new Date();
  const pvpImmuneUntil = stackImmunityMs(player.pvpImmuneUntil, now, COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);
  // Death empties the WHOLE tank — banked turns included (#337) — and
  // restarts the regen clock at `now`. Without the clock stamp a defender
  // idle since an earlier boundary would get the grants they were still
  // "owed" back on their next request, i.e. death would not empty the bank.
  await tx.delete(ships).where(eq(ships.id, shipId)); // cargo + tech cascade

  const survivors = await garageShips(tx, player.id);
  const [starbase] = await tx
    .select({ id: planets.id, name: planets.name, sectorNumber: planets.sectorNumber })
    .from(planets)
    .where(and(eq(planets.galaxyId, player.galaxyId), eq(planets.ownerPlayerId, player.id), eq(planets.isStarbase, true)))
    .limit(1);

  let outcome: DestructionOutcome;
  if (starbase && survivors.length > 0) {
    // Choice branch: no active ship, pod choice pending (hull spec §6).
    const podChoice = { planetId: starbase.id, planetName: starbase.name, sectorNumber: starbase.sectorNumber };
    await tx.update(players).set({ turns: 0, lastTurnReset: now, podChoice, pvpImmuneUntil, stats: deathIncrement }).where(eq(players.id, player.id));
    outcome = { destroyed: true, podChoice, sectorNumber: null, starterGranted: false };
  } else {
    // Auto branch: Sector 0 immediately, first garage ship else free SS Starter.
    let starterGranted = false;
    if (survivors[0]) {
      await tx.update(ships).set({ active: true }).where(eq(ships.id, survivors[0].id));
    } else {
      await tx.insert(ships).values({ playerId: player.id, ...STARTER_SHIP, active: true, purchasePrice: 0 });
      starterGranted = true;
    }
    await tx
      .update(players)
      .set({ turns: 0, lastTurnReset: now, sectorNumber: STARTING_SECTOR, podChoice: null, pvpImmuneUntil, stats: deathIncrement })
      .where(eq(players.id, player.id));
    outcome = { destroyed: true, podChoice: null, sectorNumber: STARTING_SECTOR, starterGranted };
  }

  await tx.insert(outboxEvents).values({
    galaxyId: player.galaxyId,
    playerId: player.id,
    eventType: "ShipDestroyed",
    payload: {
      cause: input.cause,
      podChoicePending: outcome.podChoice !== null,
      sectorNumber: outcome.sectorNumber,
      starterGranted: outcome.starterGranted,
    },
  });
  return outcome;
}

export class PodError extends Error {
  constructor(
    public readonly code: "NOT_IN_GALAXY" | "NO_POD_CHOICE",
    message: string
  ) {
    super(message);
  }
}

/**
 * Resolve a pending pod choice (hull spec §6): place the player and activate
 * the first stored garage ship (free SS Starter if the garage emptied — that
 * grant forces Sector 0). The starbase destination is re-validated; a fallen
 * starbase degrades to Sector 0.
 */
export async function choosePodDestination(
  db: Db,
  input: { playerId: string; destination: "sector0" | "starbase"; now?: Date }
): Promise<{ player: PlayerRow; ship: typeof ships.$inferSelect; starterGranted: boolean }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new PodError("NOT_IN_GALAXY", "Not in an active season");
    const choice = player.podChoice as { planetId: string; planetName: string; sectorNumber: number } | null;
    if (!choice) throw new PodError("NO_POD_CHOICE", "No escape pod choice is pending");

    let sectorNumber = STARTING_SECTOR;
    if (input.destination === "starbase") {
      // Re-validate: the starbase must still exist, be the player's, and be a starbase.
      const [starbase] = await tx
        .select({ sectorNumber: planets.sectorNumber })
        .from(planets)
        .where(
          and(eq(planets.id, choice.planetId), eq(planets.ownerPlayerId, player.id), eq(planets.isStarbase, true))
        )
        .limit(1);
      if (starbase) sectorNumber = starbase.sectorNumber;
    }

    const survivors = await garageShips(tx, player.id);
    let ship: typeof ships.$inferSelect;
    let starterGranted = false;
    // An already-active hull wins. Blindly flipping `active: true` on
    // survivors[0] violated the `ships_one_active` partial unique index the
    // moment a captain held a live ship AND a pod — a 500 that left the pod
    // unresolvable and the player wedged. `podChoiceOutstanding` now stops
    // that state being reachable; this is the belt to that pair of braces,
    // and it is also what makes the write idempotent under a retry.
    const target = survivors.find((s) => s.active) ?? survivors[0];
    if (target) {
      if (target.active) {
        ship = target;
      } else {
        const [activated] = await tx.update(ships).set({ active: true }).where(eq(ships.id, target.id)).returning();
        ship = activated!;
      }
    } else {
      // Garage emptied while the pod drifted — free starter, Sector 0 only.
      sectorNumber = STARTING_SECTOR;
      const [granted] = await tx
        .insert(ships)
        .values({ playerId: player.id, ...STARTER_SHIP, active: true, purchasePrice: 0 })
        .returning();
      ship = granted!;
      starterGranted = true;
    }

    const [updated] = await tx
      .update(players)
      // Respawn protection is stamped at PLACEMENT too. The death stamp
      // (destroyShipAndEjectPod) starts the clock while the pod drifts; a
      // choice made after it lapsed used to land the captain unprotected
      // with 0 turns. Stacking never shortens a purchased contract.
      .set({
        sectorNumber,
        podChoice: null,
        pvpImmuneUntil: stackImmunityMs(player.pvpImmuneUntil, now, COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS),
      })
      .where(eq(players.id, player.id))
      .returning();
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "PodDestinationChosen",
      payload: { destination: input.destination, sectorNumber, starterGranted },
    });
    return { player: updated!, ship, starterGranted };
  });
}
