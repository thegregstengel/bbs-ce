/**
 * Federation tow on turn renewal (#601 / Lucifer): Paragons at alignment ≥
 * `fedTowAlignment` who sit in Federation territory are relocated when a
 * cycle boundary materializes. Pure predicates + destination pick — I/O and
 * BFS live in the game repo.
 *
 * This does NOT open Fed PvP (`SAFE_TERRITORY` stays). Only the tow.
 */
import type { FactionConfig } from "./factions.js";

export type FedTowTerritory = "federation" | "pirate" | "unincorporated";

/** True when a renewal materialization should relocate this captain. */
export function shouldFedTow(
  input: { alignment: number; territory: FedTowTerritory | string },
  config: Pick<FactionConfig, "fedTowAlignment">
): boolean {
  return input.alignment >= config.fedTowAlignment && input.territory === "federation";
}

/**
 * Prefer an adjacent non-federation sector (lowest number for stability).
 * Returns null when every neighbor is still Fed (caller may BFS further).
 */
export function pickAdjacentFedTowDestination(
  neighbors: ReadonlyArray<{ number: number; territory: FedTowTerritory | string }>
): number | null {
  const candidates = neighbors
    .filter((n) => n.territory !== "federation")
    .map((n) => n.number)
    .sort((a, b) => a - b);
  return candidates[0] ?? null;
}
