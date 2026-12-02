/** Goals & streaks domain math — missions spec §4 / invariant 6. */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_GOALS_CATALOG,
  DEFAULT_STREAKS_CONFIG,
  advanceStreak,
  replaySeasonLongestStreak,
  currentStreak,
  goalProgressDelta,
  validateGoalsCatalog,
  validateStreaksConfig,
  type StreakState,
} from "../goals.js";

const fresh: StreakState = { count: 0, bestStreak: 0, lastActionDay: null, graceUsed: false };

describe("advanceStreak", () => {
  it("first action starts the streak; same-day repeats are no-ops", () => {
    const d1 = advanceStreak(fresh, "2026-07-10");
    expect(d1.changed).toBe(true);
    expect(d1.state).toEqual({ count: 1, bestStreak: 1, lastActionDay: "2026-07-10", graceUsed: false });
    const again = advanceStreak(d1.state, "2026-07-10");
    expect(again.changed).toBe(false);
  });

  it("consecutive days increment and clear the grace flag", () => {
    let s: StreakState = { count: 3, bestStreak: 5, lastActionDay: "2026-07-10", graceUsed: true };
    const next = advanceStreak(s, "2026-07-11");
    expect(next.state.count).toBe(4);
    expect(next.state.graceUsed).toBe(false);
    expect(next.state.bestStreak).toBe(5); // not surpassed yet
  });

  it("one missed day is forgiven exactly once (v1 grace)", () => {
    const s: StreakState = { count: 5, bestStreak: 5, lastActionDay: "2026-07-10", graceUsed: false };
    const graced = advanceStreak(s, "2026-07-12"); // skipped the 11th
    expect(graced.state.count).toBe(6);
    expect(graced.state.graceUsed).toBe(true);
    const broken = advanceStreak(graced.state, "2026-07-14"); // skipped again — no grace left
    expect(broken.state.count).toBe(1);
    expect(broken.state.graceUsed).toBe(false);
    expect(broken.state.bestStreak).toBe(6);
  });

  it("a gap beyond grace resets to 1; clock skew never regresses", () => {
    const s: StreakState = { count: 9, bestStreak: 9, lastActionDay: "2026-07-10", graceUsed: false };
    expect(advanceStreak(s, "2026-07-15").state.count).toBe(1);
    expect(advanceStreak(s, "2026-07-09").changed).toBe(false);
  });

  it("month boundaries count as consecutive", () => {
    const s: StreakState = { count: 2, bestStreak: 2, lastActionDay: "2026-07-31", graceUsed: false };
    expect(advanceStreak(s, "2026-08-01").state.count).toBe(3);
  });
});

describe("currentStreak (the read-side lapse)", () => {
  it("never invents a day: acting today or yesterday leaves the count alone", () => {
    const actedToday: StreakState = { count: 4, bestStreak: 9, lastActionDay: "2026-07-10", graceUsed: false };
    expect(currentStreak(actedToday, "2026-07-10")).toEqual({ state: actedToday, lapsed: false });

    // Acted yesterday — today is still open, so the streak stands at 4 (NOT 5).
    const actedYesterday = currentStreak(actedToday, "2026-07-11");
    expect(actedYesterday.lapsed).toBe(false);
    expect(actedYesterday.state.count).toBe(4);
  });

  it("holds a streak that grace can still cover, and drops one it can't", () => {
    const unspent: StreakState = { count: 6, bestStreak: 6, lastActionDay: "2026-07-10", graceUsed: false };
    // Missed the 11th; grace is unspent, so the 12th can still save it.
    expect(currentStreak(unspent, "2026-07-12").lapsed).toBe(false);
    // Missed the 11th AND the 12th — one grace day cannot cover two.
    expect(currentStreak(unspent, "2026-07-13").lapsed).toBe(true);

    const spent: StreakState = { ...unspent, graceUsed: true };
    expect(currentStreak(spent, "2026-07-12").lapsed).toBe(true);
  });

  it("a lapse reads as zero but keeps the personal best", () => {
    const s: StreakState = { count: 9, bestStreak: 12, lastActionDay: "2026-07-10", graceUsed: true };
    const lapsed = currentStreak(s, "2026-07-20");
    expect(lapsed).toEqual({
      state: { count: 0, bestStreak: 12, lastActionDay: "2026-07-10", graceUsed: false },
      lapsed: true,
    });
  });

  it("clock skew and never-played rows are inert", () => {
    const s: StreakState = { count: 3, bestStreak: 3, lastActionDay: "2026-07-10", graceUsed: false };
    expect(currentStreak(s, "2026-07-08").lapsed).toBe(false);
    expect(currentStreak(fresh, "2026-07-10")).toEqual({ state: fresh, lapsed: false });
  });

  it("INVARIANT: lapsed is exactly when an action today would restart at 1", () => {
    const days = ["2026-07-10", "2026-07-11", "2026-07-12", "2026-07-13", "2026-07-14", "2026-07-20"];
    for (const graceUsed of [false, true]) {
      for (const graceDays of [0, 1, 2]) {
        const config = { ...DEFAULT_STREAKS_CONFIG, graceDays };
        for (const today of days) {
          const s: StreakState = { count: 7, bestStreak: 7, lastActionDay: "2026-07-10", graceUsed };
          const read = currentStreak(s, today, config);
          const write = advanceStreak(s, today, config);
          const restarts = write.changed && write.state.count === 1;
          expect(read.lapsed).toBe(restarts);
        }
      }
    }
  });
});

describe("catalog validation", () => {
  it("defaults validate clean", () => {
    expect(validateStreaksConfig(DEFAULT_STREAKS_CONFIG)).toEqual([]);
    expect(validateGoalsCatalog(DEFAULT_GOALS_CATALOG)).toEqual([]);
  });

  it("rejects out-of-order tiers, bad thresholds, unknown actions", () => {
    const bad = {
      goals: [
        {
          id: "x",
          title: "X",
          description: "",
          category: "trade" as const,
          actionType: "not_a_thing" as never,
          target: { kind: "any" as const },
          tiers: [
            { name: "Silver" as const, threshold: 10, rewards: { credits: 1, xp: 1 } },
            { name: "Bronze" as const, threshold: 5, rewards: { credits: 1, xp: 1 } },
          ],
        },
      ],
    };
    expect(validateGoalsCatalog(bad).length).toBeGreaterThan(0);
  });
});

describe("goalProgressDelta", () => {
  const goal = DEFAULT_GOALS_CATALOG.goals.find((g) => g.id === "pirate-scourge")!;
  it("matches action + target and counts by unit or amount", () => {
    expect(goalProgressDelta(goal, "npc_defeated", { metadata: { npcType: "PIRATE" } })).toBe(1);
    expect(goalProgressDelta(goal, "npc_defeated", { metadata: { npcType: "TRADER" } })).toBe(0);
    expect(goalProgressDelta(goal, "trade_complete", {})).toBe(0);
    const banker = DEFAULT_GOALS_CATALOG.goals.find((g) => g.id === "banker")!;
    expect(goalProgressDelta(banker, "bank_deposit", { amount: 12_500 })).toBe(12_500);
  });
});

describe("replaySeasonLongestStreak (#342 Iron Will back-fill)", () => {
  it("counts the running account streak, but only from the season join day", () => {
    const days = ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"];
    expect(replaySeasonLongestStreak(days, "2026-09-03")).toBe(4); // entered the season at 3
    expect(replaySeasonLongestStreak(days, "2026-09-05")).toBe(0); // nothing in-season
  });

  it("matches advanceStreak step by step (grace, resets, duplicates, order)", () => {
    const days = ["2026-09-10", "2026-09-01", "2026-09-02", "2026-09-02", "2026-09-04", "2026-09-05", "2026-09-09"];
    let state: StreakState = fresh;
    let best = 0;
    for (const d of [...new Set(days)].sort()) {
      state = advanceStreak(state, d, DEFAULT_STREAKS_CONFIG).state;
      best = Math.max(best, state.count);
    }
    expect(replaySeasonLongestStreak(days, "2026-09-01")).toBe(best);
    // 1,2 · grace-skip 3 → 4,5 = 4 · gap of 3 days resets → 9,10 = 2
    expect(replaySeasonLongestStreak(days, "2026-09-01", { ...DEFAULT_STREAKS_CONFIG, graceDays: 1 })).toBe(4);
    expect(replaySeasonLongestStreak(days, "2026-09-01", { ...DEFAULT_STREAKS_CONFIG, graceDays: 0 })).toBe(2);
  });
});
