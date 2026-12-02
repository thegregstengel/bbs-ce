/**
 * THE PvP gate set (conflict spec §2) — one implementation, both attack paths.
 *
 * `combat.initiate` and `fleet.strike` reach the same game action, and every
 * time a gate lived on only one of them the other became the exploit: the
 * fleet path shipped without a self-target guard (striking yourself minted
 * credits into the corp bank), without the `pvpEnabled` kill switch, without
 * landing protection, and without cloak handling. Gates live here now; a new
 * gate added here covers both callers by construction.
 *
 * TARGET immunity stays with each caller — those carry different error codes
 * and player-facing messages per surface.
 *
 * AGGRESSOR immunity used to be per-caller too, and that is precisely why it
 * kept going missing. `combat.initiate` blocked an immune attacker;
 * `fleet.strike` did not, and a 4,000-credit defense contract bought two hours
 * of one-way invulnerable murder until it was patched on 2026-08-04. A
 * playtest then found the identical hole on SIX more surfaces — ordnance
 * deploy and attack, limpets, port capture, planet attack, and both robberies
 * — because "each caller keeps its own line" makes the safe thing opt-IN.
 *
 * `aggressorImmunityViolation` lives here so it is opt-OUT instead: a new
 * hostile surface that calls `checkPvpGates` gets it for free, and one that
 * does not is visibly missing a line the reviewer can look for.
 */
import { and, eq } from "drizzle-orm";
import { galaxies, planets, players, sectors, type Db } from "@bbs/db";
import { isCloaked, isPvpImmune, seesThroughCloaks, type ShipCatalog } from "@bbs/domain";
import { normalizeTech } from "./ship.js";
import type { PlayerRow } from "./players.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type PvpGate =
  | "SELF_TARGET"
  | "SAFE_TERRITORY"
  | "PVP_DISABLED"
  | "NOT_HERE"
  | "SAME_CORP"
  | "TARGET_PROTECTED"
  | "AGGRESSOR_IMMUNE";

export interface PvpGateViolation {
  gate: PvpGate;
  message: string;
}

/**
 * Returns the first violated gate, or null when the strike may proceed.
 * Callers map the violation onto their own error type.
 */
export async function checkPvpGates(
  tx: Tx,
  input: {
    attacker: PlayerRow;
    /** The attacking hull — its StarNav decides whether a cloak is seen through. */
    attackerShip: { classKey: string; upgrades: unknown };
    target: PlayerRow;
    targetShip: { landedOnPlanet: string | null };
    sector: { territory: string | null; safeZone: boolean } | undefined;
    shipCatalog: ShipCatalog;
    now: Date;
  }
): Promise<PvpGateViolation | null> {
  const { attacker, target, sector, now } = input;

  if (target.id === attacker.id) return { gate: "SELF_TARGET", message: "You cannot attack yourself" };

  // Aggressor immunity, inherited by every caller of this function.
  const immune = aggressorImmunityViolation(attacker, now);
  if (immune) return immune;

  if (sector?.territory === "federation" || sector?.safeZone) {
    return { gate: "SAFE_TERRITORY", message: "Federation space is protected" }; // hard block, overrides the flag
  }

  const [galaxy] = await tx
    .select({ pvpEnabled: galaxies.pvpEnabled })
    .from(galaxies)
    .where(eq(galaxies.id, attacker.galaxyId));
  if (!galaxy?.pvpEnabled) return { gate: "PVP_DISABLED", message: "PvP is disabled in this galaxy" };

  if (target.galaxyId !== attacker.galaxyId || target.sectorNumber !== attacker.sectorNumber) {
    return { gate: "NOT_HERE", message: "Target is not in this sector" };
  }

  // Cloaked targets read as absent (v1 reuses the sector-mismatch message so
  // the cloak itself is never leaked) — StarNav 4+ sees through, and the
  // patrol line's sensor_edge counts as +1 effective StarNav.
  if (isCloaked(target.cloakedUntil, now)) {
    const starNav = normalizeTech(input.attackerShip.upgrades).starNav.level;
    const attackerClass = input.shipCatalog.classes.find((c) => c.key === input.attackerShip.classKey);
    if (!seesThroughCloaks(starNav, attackerClass)) return { gate: "NOT_HERE", message: "Target is not in this sector" };
  }

  if (attacker.corpId && attacker.corpId === target.corpId) {
    return { gate: "SAME_CORP", message: "You cannot attack a corp-mate" };
  }

  // Landing protection (#1006): parked on an own/corp planet = untouchable
  // until the planet falls.
  if (input.targetShip.landedOnPlanet) {
    const [refuge] = await tx
      .select({ ownerPlayerId: planets.ownerPlayerId })
      .from(planets)
      .where(eq(planets.id, input.targetShip.landedOnPlanet))
      .limit(1);
    if (refuge?.ownerPlayerId) {
      const [refugeOwner] = await tx
        .select({ corpId: players.corpId })
        .from(players)
        .where(eq(players.id, refuge.ownerPlayerId))
        .limit(1);
      const protectedByOwnership =
        refuge.ownerPlayerId === target.id || (!!refugeOwner?.corpId && refugeOwner.corpId === target.corpId);
      if (protectedByOwnership) {
        return { gate: "TARGET_PROTECTED", message: "Target is landed on a planet — defeat the planet first" };
      }
    }
  }

  return null;
}

/** The acting player's sector row (territory + safe-zone flags) — both paths read it. */
export async function loadCombatSector(tx: Tx, galaxyId: string, sectorNumber: number) {
  const [sector] = await tx
    .select()
    .from(sectors)
    .where(and(eq(sectors.galaxyId, galaxyId), eq(sectors.number, sectorNumber)))
    .limit(1);
  return sector;
}

/**
 * THE aggressor-immunity check. Being untouchable and being able to act
 * hostilely are mutually exclusive — you cannot buy a shield and swing from
 * behind it.
 *
 * Deliberately covers indirect aggression too. Laying mines is not a strike,
 * but a mine laid under immunity kills captains who cannot retaliate against
 * the person who laid it, which is the same asymmetry with a delay attached.
 * Robbery is included for the same reason: the victim has no answer.
 *
 * Returns a violation rather than throwing, so each surface maps it onto its
 * own error type and message.
 */
export function aggressorImmunityViolation(
  actor: Pick<PlayerRow, "pvpImmuneUntil">,
  now: Date
): PvpGateViolation | null {
  return isPvpImmune(actor.pvpImmuneUntil, now)
    ? {
        gate: "AGGRESSOR_IMMUNE",
        message: "You are under immunity — you cannot act against others while protected",
      }
    : null;
}
