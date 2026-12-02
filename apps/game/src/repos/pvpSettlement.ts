/**
 * THE combat settlement path (2026-08-04 playtest bugs #1/#2/#4/#5).
 *
 * Solo `combat.initiate` and `fleet.strike` resolve the same fight and must
 * carry the same consequences: alignment moves, the kill/death counters, and
 * the post-combat immunity window. The live playtest found fleet strikes
 * writing none of it (murder with no alignment hit and no kill on the record)
 * and writing immunity RAW (a lost strike erased 1h46m of purchased defense
 * contract). Both sites now compute their player patches here.
 *
 * PURE by design and patch-shaped, not write-shaped: each caller already does
 * exactly ONE update per player row inside its transaction, and two writers on
 * one row in one tx clobber each other.
 */
import { applyAlignmentDeed, COMBAT_CONFIG, stackImmunityMs } from "@bbs/domain";

export interface CombatSide {
  alignment: number;
  stats: Record<string, number>;
  pvpImmuneUntil: Date | null;
}

export interface CombatSidePatch {
  alignment: number;
  stats: Record<string, number>;
  /** Present only when this side earned the post-combat window. */
  pvpImmuneUntil?: Date;
}

export interface CombatSettlement {
  attacker: CombatSidePatch;
  /** Null for PvE (no player on the other side). */
  defender: CombatSidePatch | null;
}

/**
 * THE NPC-win counter (#582). Every fight a captain wins against an NPC —
 * a player-initiated attack (combat.ts), an ambush or warp interruption the
 * captain beats off (npc.ts), a trader robbery that came to blows and won
 * (npcTraders.ts) — counts here, in the caller's ONE player update, so the
 * `kills` total and the `npcWins` record can never drift apart.
 *
 * `pvpWins` (settleCombatOutcome below) is PvP-only by design: it feeds the
 * Duelist/Gladiator lifetime titles. Before #582 nothing counted a PvE win as
 * a WIN — a captain with 200 pirate kills read "PvP Wins 0" and reasonably
 * concluded the counter was broken. Mutates and returns `stats`.
 */
export function countNpcWin(stats: Record<string, number>): Record<string, number> {
  stats.kills = (stats.kills ?? 0) + 1;
  stats.npcWins = (stats.npcWins ?? 0) + 1;
  return stats;
}

/**
 * Field patches for a resolved fight.
 *
 * - alignment: the resolver's deed deltas, both sides.
 * - kills: counted on a destroying PvP win, EITHER side — a defender who
 *   destroys the attacker is credited the kill too (PvE kills stay with the
 *   caller — combat.ts also counts NPC kills, which have no defender row).
 * - deaths: NOT here. Every destruction counts its death on the one
 *   destruction path (destruction.ts `destroyShipAndEjectPod` / `withDeath`)
 *   — this used to count only a destroyed PvP defender, so every other way to
 *   lose a hull read 0 deaths.
 * - immunity: whoever did not choose the fight gets the post-combat window,
 *   STACKED — never shortened (bug #2).
 *
 * WHO EARNS THE WINDOW (2026-08-07 ruling). The rule is "you did not ask for
 * this", not "you lost":
 *
 *   - Every PvP DEFENDER earns it, win or lose. Being attacked is the
 *     qualifying event. The old rule (`attackerWon || escaped`) paid the
 *     window to a losing AGGRESSOR but gave a successful defender nothing —
 *     verified in staging, where a captain who was attacked, won, and watched
 *     the attacker die ended on `pvp_immune_until: null`. That made a
 *     coordinated group able to feed one strong defender an endless stream of
 *     attackers, each of whom got a 2-minute shield between waves while the
 *     defender was never covered once.
 *   - An ATTACKER earns it only by losing — the shield is a breather after a
 *     fight went against you, not a reward for starting one. An attacker who
 *     escapes gets nothing; retreat is already the escape.
 *
 * Why paying a winning defender is safe now: since #213 immunity is also an
 * AGGRESSOR gate (pvpGates.aggressorImmunityViolation), so a covered captain
 * cannot swing from behind the cover. The window buys a turtle 2 minutes and
 * nothing else. Collusion (an ally tapping you to keep a rolling shield) buys
 * strictly less than the 4,000-credit, two-hour defense contract that is
 * already on sale, and costs the colluder turns and hull each time.
 */
export function settleCombatOutcome(input: {
  attacker: CombatSide;
  defender: CombatSide | null;
  winner: "attacker" | "defender" | "escape";
  alignmentDelta: { attacker: number; defender: number };
  defenderDestroyed: boolean;
  /** The attacker's ship (fleet: the leader's) died — the defender's kill. */
  attackerDestroyed?: boolean;
  now: Date;
}): CombatSettlement {
  const { attacker, defender, now } = input;
  const attackerWon = input.winner === "attacker";
  const escaped = input.winner === "escape";
  const immunity = (current: Date | null) => stackImmunityMs(current, now, COMBAT_CONFIG.PVP_IMMUNITY_DURATION_MS);

  const attackerStats = { ...attacker.stats };
  if (defender && attackerWon && input.defenderDestroyed) attackerStats.kills = (attackerStats.kills ?? 0) + 1;
  // PvP win/loss record (gap #39): kills only count a DESTRUCTION, so a
  // season of driving captains off never showed on the career block — and
  // the cross-season "Duelist"/"Gladiator" titles (LIFETIME_TITLES, stat
  // `pvpWins`) were unreachable because nothing had ever written the stat.
  // A decisive PvP outcome is a win for one side and a loss for the other;
  // an escape is neither.
  if (defender && !escaped) {
    if (attackerWon) attackerStats.pvpWins = (attackerStats.pvpWins ?? 0) + 1;
    else attackerStats.pvpLosses = (attackerStats.pvpLosses ?? 0) + 1;
  }
  // PvP only: losing to an NPC leaves you exposed until you actually die (the
  // destruction path stamps respawn protection — see destruction.ts).
  const attackerVulnerable = defender !== null && !escaped && !attackerWon;
  const attackerPatch: CombatSidePatch = {
    alignment: applyAlignmentDeed(attacker.alignment, input.alignmentDelta.attacker),
    stats: attackerStats,
    ...(attackerVulnerable ? { pvpImmuneUntil: immunity(attacker.pvpImmuneUntil) } : {}),
  };
  if (!defender) return { attacker: attackerPatch, defender: null };

  const defenderStats = { ...defender.stats };
  if (input.winner === "defender" && input.attackerDestroyed) defenderStats.kills = (defenderStats.kills ?? 0) + 1;
  if (!escaped) {
    if (attackerWon) defenderStats.pvpLosses = (defenderStats.pvpLosses ?? 0) + 1;
    else defenderStats.pvpWins = (defenderStats.pvpWins ?? 0) + 1;
  }
  // The defender never chose this fight — see the header ruling. Outcome does
  // not enter into it.
  const defenderVulnerable = true;
  return {
    attacker: attackerPatch,
    defender: {
      alignment: applyAlignmentDeed(defender.alignment, input.alignmentDelta.defender),
      stats: defenderStats,
      ...(defenderVulnerable ? { pvpImmuneUntil: immunity(defender.pvpImmuneUntil) } : {}),
    },
  };
}
