/**
 * Turn regen regimes (#337) — the glue between the `turn_costs` config and
 * the one regen function (`calculateTurnState`). Every repo that reads or
 * writes a tank goes through `turnStateUnder`, so "reset" vs "accrue" is
 * decided in exactly one place.
 *
 * The regime SWITCH is a deliberate per-galaxy config write, never a deploy
 * side effect: `planTurnRegimeSwitch` compares the effective config before
 * and after a write, and `migrateTurnTank` moves one captain across it.
 */
import type { TurnCostsConfig } from "./progression.js";
import { calculateTurnState, type TurnState } from "./turns.js";

export type TurnRegenKnobs = Pick<TurnCostsConfig, "regenMode" | "turnsPerCycle" | "maxTurns" | "cycleLengthHours">;

export interface TurnTank {
  turns: number;
  maxTurns: number;
  lastTurnReset: Date | null;
}

/**
 * Turns a boundary pays a captain whose cap is `playerMaxTurns`. "reset"
 * grants the whole cap (= a full refill); "accrue" grants `turnsPerCycle`.
 */
export function turnGrantPerCycle(config: Pick<TurnCostsConfig, "regenMode" | "turnsPerCycle">, playerMaxTurns: number): number {
  return config.regenMode === "accrue" ? config.turnsPerCycle : playerMaxTurns;
}

/**
 * A captain's tank as the config says it stands at `now`. The cap is the
 * player's own `maxTurns` column — the DB CHECK (turns <= max_turns) keeps
 * that honest, and the regime switch keeps the column in step with config.
 */
export function turnStateUnder(
  config: Pick<TurnCostsConfig, "regenMode" | "turnsPerCycle" | "cycleLengthHours">,
  tank: TurnTank,
  now: Date
): TurnState {
  return calculateTurnState(
    tank.lastTurnReset,
    tank.turns,
    tank.maxTurns,
    now,
    config.cycleLengthHours,
    turnGrantPerCycle(config, tank.maxTurns)
  );
}

export type TurnRegimeSwitch =
  | { kind: "none" }
  /** Move every live captain: cap := `cap`, tank := min(cap, max(owed, floor)), clock := now. */
  | { kind: "migrate"; cap: number; floor: number; entering: boolean };

/**
 * What a `turn_costs` write means for existing captains.
 *  - reset → reset: nothing (legacy doctrine: existing rows keep their cap).
 *  - reset → accrue: SWITCH DAY — cap follows config, tank = max(current, one grant).
 *  - accrue → accrue with a changed cap/grant/cycle: re-baseline (no floor).
 *  - accrue → reset (rollback): caps follow config, tanks clamp to the new cap.
 * An identical regen shape (a cost-only edit) is always a no-op.
 */
export function planTurnRegimeSwitch(before: TurnRegenKnobs, after: TurnRegenKnobs): TurnRegimeSwitch {
  if (before.regenMode !== "accrue" && after.regenMode !== "accrue") return { kind: "none" };
  const unchanged =
    before.regenMode === after.regenMode &&
    before.maxTurns === after.maxTurns &&
    before.turnsPerCycle === after.turnsPerCycle &&
    before.cycleLengthHours === after.cycleLengthHours;
  if (unchanged) return { kind: "none" };
  const entering = before.regenMode !== "accrue";
  return { kind: "migrate", cap: after.maxTurns, floor: entering ? after.turnsPerCycle : 0, entering };
}

/**
 * One captain across a switch. First materialize what the OLD regime already
 * owed them (a refill pending since the last boundary is theirs), then apply
 * the switch-day floor and the new cap. The clock restarts at `now`, so the
 * first grant under the new regime lands at the next boundary — no double
 * dip from a stale `lastTurnReset`.
 */
export function migrateTurnTank(
  before: TurnRegenKnobs,
  plan: Extract<TurnRegimeSwitch, { kind: "migrate" }>,
  tank: TurnTank,
  now: Date
): { turns: number; maxTurns: number; lastTurnReset: Date } {
  const owed = turnStateUnder(before, tank, now).remaining;
  return { turns: Math.max(0, Math.min(plan.cap, Math.max(owed, plan.floor))), maxTurns: plan.cap, lastTurnReset: now };
}

/**
 * The tank a captain starts a season with (join or season reset): a full
 * tank under "reset" (v1); ONE grant under "accrue" — the same floor the
 * switch-day rule gives existing captains, so nobody joins richer than the
 * roster that was already there.
 */
export function startingTurnTank(config: Pick<TurnCostsConfig, "regenMode" | "turnsPerCycle" | "maxTurns">): {
  turns: number;
  maxTurns: number;
} {
  return {
    turns: config.regenMode === "accrue" ? Math.min(config.turnsPerCycle, config.maxTurns) : config.maxTurns,
    maxTurns: config.maxTurns,
  };
}
