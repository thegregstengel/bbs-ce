/**
 * Daily mission slate: 6 of the 15 daily templates per day, rotating;
 * daily credits scale 1x at L1-20, 2x at L21-50, 3x at L51+.
 */
import { describe, expect, it } from "vitest";
import { DAILY_SLATE_SIZE, DAILY_TEMPLATES, dailySlate, missionRewardMultiplier } from "../index.js";

const day = (offset: number): string => new Date(Date.UTC(2026, 9, 7) + offset * 86_400_000).toISOString().slice(0, 10);

describe("daily mission slate (#365)", () => {
  it("runs exactly 6 distinct templates a day, always including one easy mission (first-hour checklist)", () => {
    for (const galaxy of ["astraprime-1", "magellanic", "test-galaxy"]) {
      for (let d = 0; d < 60; d++) {
        const slate = dailySlate(DAILY_TEMPLATES, galaxy, day(d));
        expect(slate).toHaveLength(DAILY_SLATE_SIZE);
        expect(new Set(slate.map((t) => t.key)).size).toBe(DAILY_SLATE_SIZE);
        expect(slate.filter((t) => t.tier === "easy")).toHaveLength(1);
      }
    }
  });

  it("is deterministic per (galaxy, day) and keeps catalog order", () => {
    const a = dailySlate(DAILY_TEMPLATES, "astraprime-1", day(3)).map((t) => t.key);
    expect(dailySlate(DAILY_TEMPLATES, "astraprime-1", day(3)).map((t) => t.key)).toEqual(a);
    const order = DAILY_TEMPLATES.map((t) => t.key);
    expect([...a].sort((x, y) => order.indexOf(x) - order.indexOf(y))).toEqual(a);
  });

  it("rotates: every template runs, evenly — each non-easy template exactly 5 days in every 13", () => {
    const counts = new Map<string, number>();
    for (let d = 0; d < 13; d++) {
      for (const t of dailySlate(DAILY_TEMPLATES, "astraprime-1", day(d))) counts.set(t.key, (counts.get(t.key) ?? 0) + 1);
    }
    for (const t of DAILY_TEMPLATES.filter((x) => x.tier !== "easy")) expect(counts.get(t.key), t.key).toBe(5);
    for (const t of DAILY_TEMPLATES.filter((x) => x.tier === "easy")) expect(counts.get(t.key) ?? 0).toBeGreaterThanOrEqual(6);
  });

  it("consecutive days differ", () => {
    for (let d = 0; d < 20; d++) {
      const today = dailySlate(DAILY_TEMPLATES, "astraprime-1", day(d)).map((t) => t.key).join();
      const tomorrow = dailySlate(DAILY_TEMPLATES, "astraprime-1", day(d + 1)).map((t) => t.key).join();
      expect(tomorrow).not.toBe(today);
    }
  });

  it("a catalog no bigger than the slate runs whole", () => {
    expect(dailySlate(DAILY_TEMPLATES.slice(0, 4), "g", day(0))).toHaveLength(4);
  });
});

describe("daily mission credit bands (#365)", () => {
  it("×1 at L1–20, ×2 at L21–50, ×3 at L51+", () => {
    expect([1, 20, 21, 50, 51, 100].map(missionRewardMultiplier)).toEqual([1, 1, 2, 2, 3, 3]);
  });
});
