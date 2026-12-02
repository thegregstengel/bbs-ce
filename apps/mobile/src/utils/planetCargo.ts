/**
 * Planet storage <-> ship cargo math for PlanetLandingScreen.
 *
 * Capacity is the server's EFFECTIVE holds (`screens.ship.cargoCapacity` =
 * effectiveHoldsOf: stored holds + cargo_compressors + the hull's
 * cargo_capacity_bonus signature). The raw `stats.holds` column is only a
 * fallback for payloads that predate the field. Reading `stats.holds` first
 * was the 2026-09-27 player report: withdrawals looked capped at bare holds.
 *
 * Per-unit hold volumes come off the SAME payload (`screens.ship.cargoVolumes`
 * = domain commodityVolumes(market, contraband), typed as contracts
 * CargoVolumes). The client carries no volume table of its own — the old
 * `{ fuel: 1, organics: 1, equipment: 2 }` mirror could only drift from the
 * galaxy's market config. Unknown keys read as 1, the server's own
 * used-holds fallback.
 */

/** Per-key hold volumes off the wire (contracts `CargoVolumes`). */
export type CargoVolumes = Record<string, number>;

/** Hold volume of one unit of `commodity` — the server's `?? 1` fallback for unknown keys. */
export function volumePerUnitOf(volumes: CargoVolumes | null | undefined, commodity: string): number {
  return volumes?.[commodity] ?? 1;
}

export function shipCargoCapacityOf(
  ship: { cargoCapacity?: number | null; stats?: { holds?: number | null } | null } | null | undefined
): number {
  return ship?.cargoCapacity || ship?.stats?.holds || 0;
}

/** Hold volume of an aggregated per-commodity manifest under the server's volume map. */
export function cargoVolumeOf(cargo: Record<string, number>, volumes: CargoVolumes | null | undefined): number {
  return Object.keys(cargo).reduce((sum, c) => sum + (cargo[c] ?? 0) * volumePerUnitOf(volumes, c), 0);
}

/** Most units of `commodity` a withdrawal can move: min(stored, free holds / volume). */
export function maxWithdrawable(input: {
  commodity: string;
  stored: number;
  capacity: number;
  used: number;
  volumes: CargoVolumes | null | undefined;
}): number {
  const fitting = Math.floor((input.capacity - input.used) / volumePerUnitOf(input.volumes, input.commodity));
  return Math.max(0, Math.min(Math.floor(input.stored), fitting));
}
