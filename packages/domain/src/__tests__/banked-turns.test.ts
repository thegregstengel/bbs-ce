/**
 * Banked turns (#337) — the accrual math and the regime switch, pinned with
 * an injected clock. 12h cycles: boundaries at 00:00 / 12:00 UTC.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TURN_COSTS_CONFIG,
  calculateTurnState,
  migrateTurnTank,
  planTurnRegimeSwitch,
  startingTurnTank,
  turnGrantPerCycle,
  turnStateUnder,
  validateTurnCostsConfig,
  type TurnCostsConfig,
} from "../index.js";

const at = (iso: string) => new Date(iso);
const BANKED: TurnCostsConfig = {
  ...DEFAULT_TURN_COSTS_CONFIG,
  regenMode: "accrue",
  cycleLengthHours: 12,
  maxTurns: 1000,
  turnsPerCycle: 500,
};
const NOW = at("2030-03-14T15:00:00Z"); // inside the 12:00 block

describe("calculateTurnState — accrual", () => {
  it("0 elapsed boundaries: nothing changes, idempotent", () => {
    const s = calculateTurnState(at("2030-03-14T12:30:00Z"), 140, 1000, NOW, 12, 500);
    expect(s).toMatchObject({ shouldReset: false, remaining: 140, grants: 0 });
    expect(s.lastReset.toISOString()).toBe("2030-03-14T12:30:00.000Z");
  });

  it("1 elapsed boundary adds one grant", () => {
    const s = calculateTurnState(at("2030-03-14T11:00:00Z"), 140, 1000, NOW, 12, 500);
    expect(s).toMatchObject({ shouldReset: true, remaining: 640, grants: 1 });
    expect(s.lastReset).toBe(NOW);
    // Re-read with the materialized state: no second grant.
    const again = calculateTurnState(s.lastReset, s.remaining, 1000, at("2030-03-14T23:59:59Z"), 12, 500);
    expect(again).toMatchObject({ shouldReset: false, remaining: 640 });
  });

  it("3 elapsed boundaries add three grants, capped at the bank", () => {
    const s = calculateTurnState(at("2030-03-13T11:00:00Z"), 0, 1000, NOW, 12, 500);
    expect(s.grants).toBe(3);
    expect(s.remaining).toBe(1000);
    const small = calculateTurnState(at("2030-03-13T11:00:00Z"), 0, 1000, NOW, 12, 100);
    expect(small.remaining).toBe(300);
  });

  it("never exceeds the cap, never negative, across a sweep", () => {
    for (let turns = -5; turns <= 1000; turns += 37) {
      for (let back = 0; back <= 96; back += 5) {
        const last = new Date(NOW.getTime() - back * 3_600_000);
        const s = calculateTurnState(last, turns, 1000, NOW, 12, 500);
        expect(s.remaining).toBeGreaterThanOrEqual(0);
        expect(s.remaining).toBeLessThanOrEqual(Math.max(1000, turns));
        expect(s.nextGrant).toBeGreaterThanOrEqual(0);
        expect(s.remaining + s.nextGrant).toBeLessThanOrEqual(1000 + Math.max(0, turns - 1000));
      }
    }
  });

  it("default grant = the cap = the classic full reset", () => {
    const s = calculateTurnState(at("2030-03-14T07:00:00Z"), 3, 250, at("2030-03-14T08:30:00Z"), 4);
    expect(s.remaining).toBe(250);
  });

  it("nextGrant reports what the next boundary pays, 0 when full", () => {
    expect(calculateTurnState(at("2030-03-14T12:00:00Z"), 640, 1000, NOW, 12, 500).nextGrant).toBe(360);
    expect(calculateTurnState(at("2030-03-14T12:00:00Z"), 100, 1000, NOW, 12, 500).nextGrant).toBe(500);
    expect(calculateTurnState(at("2030-03-14T12:00:00Z"), 1000, 1000, NOW, 12, 500).nextGrant).toBe(0);
  });

  it("next reset is the next 12h UTC boundary", () => {
    expect(calculateTurnState(NOW, 0, 1000, NOW, 12, 500).nextReset.toISOString()).toBe("2030-03-15T00:00:00.000Z");
  });
});

describe("turn_costs regen knobs", () => {
  it("defaults keep the current behaviour (reset)", () => {
    expect(DEFAULT_TURN_COSTS_CONFIG.regenMode).toBe("reset");
    expect(validateTurnCostsConfig(DEFAULT_TURN_COSTS_CONFIG)).toEqual([]);
    expect(turnGrantPerCycle(DEFAULT_TURN_COSTS_CONFIG, 250)).toBe(250);
  });

  it("validates the banked shape and rejects bad knobs", () => {
    expect(validateTurnCostsConfig(BANKED)).toEqual([]);
    expect(validateTurnCostsConfig({ ...BANKED, regenMode: "bank" as never }).join()).toMatch(/regenMode/);
    expect(validateTurnCostsConfig({ ...BANKED, turnsPerCycle: 0 }).join()).toMatch(/turnsPerCycle/);
    expect(validateTurnCostsConfig({ ...BANKED, turnsPerCycle: 5000 }).join()).toMatch(/must not exceed maxTurns/);
    expect(validateTurnCostsConfig({ ...BANKED, maxTurns: 40_000 }).join()).toMatch(/maxTurns/);
    // In reset mode the grant is ignored — a small cap with the default grant is fine.
    expect(validateTurnCostsConfig({ ...DEFAULT_TURN_COSTS_CONFIG, maxTurns: 100 })).toEqual([]);
  });

  it("turnStateUnder routes accrue vs reset through one function", () => {
    const tank = { turns: 140, maxTurns: 1000, lastTurnReset: at("2030-03-14T11:00:00Z") };
    expect(turnStateUnder(BANKED, tank, NOW).remaining).toBe(640);
    expect(turnStateUnder({ ...BANKED, regenMode: "reset" }, tank, NOW).remaining).toBe(1000);
  });

  it("a new captain starts on one grant in accrue mode, a full tank in reset", () => {
    expect(startingTurnTank(BANKED)).toEqual({ turns: 500, maxTurns: 1000 });
    expect(startingTurnTank(DEFAULT_TURN_COSTS_CONFIG)).toEqual({ turns: 250, maxTurns: 250 });
  });
});

describe("regime switch", () => {
  const OLD = DEFAULT_TURN_COSTS_CONFIG; // reset, 4h, 250

  it("reset → reset and cost-only edits are no-ops", () => {
    expect(planTurnRegimeSwitch(OLD, { ...OLD, maxTurns: 300 })).toEqual({ kind: "none" });
    const costEdit: TurnCostsConfig = { ...BANKED, costs: { ...BANKED.costs, move: 2 } };
    expect(planTurnRegimeSwitch(BANKED, costEdit)).toEqual({ kind: "none" });
  });

  it("entering accrue: tank = max(owed, 500), cap 1000, clock restarts", () => {
    const plan = planTurnRegimeSwitch(OLD, BANKED);
    expect(plan).toEqual({ kind: "migrate", cap: 1000, floor: 500, entering: true });
    if (plan.kind !== "migrate") throw new Error("unreachable");
    const switchAt = at("2030-03-14T13:30:00Z"); // 4h grid: inside 12:00 block
    // Low tank, same 4h cycle → floored to 500.
    expect(migrateTurnTank(OLD, plan, { turns: 30, maxTurns: 250, lastTurnReset: at("2030-03-14T12:10:00Z") }, switchAt)).toEqual({
      turns: 500,
      maxTurns: 1000,
      lastTurnReset: switchAt,
    });
    // Stale clock: the pending 4h refill (250) is owed first — still < 500.
    expect(migrateTurnTank(OLD, plan, { turns: 0, maxTurns: 250, lastTurnReset: at("2030-03-13T00:00:00Z") }, switchAt).turns).toBe(500);
    // A legacy row with a bigger tank keeps it (max), clamped to the new cap.
    expect(migrateTurnTank(OLD, plan, { turns: 700, maxTurns: 800, lastTurnReset: switchAt }, switchAt).turns).toBe(700);
    expect(migrateTurnTank(OLD, plan, { turns: 1500, maxTurns: 1500, lastTurnReset: switchAt }, switchAt).turns).toBe(1000);
  });

  it("leaving accrue (rollback) clamps tanks to the reset cap; reshaping accrue re-baselines", () => {
    const back = planTurnRegimeSwitch(BANKED, OLD);
    expect(back).toEqual({ kind: "migrate", cap: 250, floor: 0, entering: false });
    if (back.kind !== "migrate") throw new Error("unreachable");
    expect(migrateTurnTank(BANKED, back, { turns: 900, maxTurns: 1000, lastTurnReset: NOW }, NOW).turns).toBe(250);
    const bigger = planTurnRegimeSwitch(BANKED, { ...BANKED, maxTurns: 1200 });
    expect(bigger).toEqual({ kind: "migrate", cap: 1200, floor: 0, entering: false });
  });
});
