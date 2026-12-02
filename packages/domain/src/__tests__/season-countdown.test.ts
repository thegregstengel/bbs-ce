/**
 * Season-ending countdown selector (#44) — the PURE half of the warning
 * pass. Everything about "exactly once" and "never post nonsense" is
 * decided here; the tick just persists the answer.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SEASON_CONFIG, dueSeasonWarnings, validateSeasonConfig, type SeasonConfig } from "../season.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const END = new Date("2026-09-01T00:00:00Z");
const START = new Date("2026-08-01T00:00:00Z"); // a 31-day season

function at(msBeforeEnd: number, fired: string[] = []) {
  return dueSeasonWarnings({ startAt: START, endAt: END, now: new Date(END.getTime() - msBeforeEnd), fired });
}

describe("dueSeasonWarnings", () => {
  it("ships the v1 thresholds", () => {
    expect(DEFAULT_SEASON_CONFIG.warningThresholds.map((t) => t.key)).toEqual(["7d", "3d", "24h", "1h"]);
    expect(validateSeasonConfig(DEFAULT_SEASON_CONFIG)).toEqual([]);
  });

  it("validates the idle-reap knob: integer 0–90, 0 = off", () => {
    expect(DEFAULT_SEASON_CONFIG.idleReapDays).toBe(3);
    expect(validateSeasonConfig({ ...DEFAULT_SEASON_CONFIG, idleReapDays: 0 })).toEqual([]);
    expect(validateSeasonConfig({ ...DEFAULT_SEASON_CONFIG, idleReapDays: 90 })).toEqual([]);
    for (const bad of [-1, 91, 1.5, NaN]) {
      expect(validateSeasonConfig({ ...DEFAULT_SEASON_CONFIG, idleReapDays: bad })).toHaveLength(1);
    }
  });

  it("stays silent while the season is young", () => {
    expect(at(20 * DAY).announce).toBeNull();
    expect(at(7 * DAY + HOUR).announce).toBeNull();
  });

  it("fires each threshold exactly once as the clock runs down", () => {
    const fired: string[] = [];
    const announced: string[] = [];
    // A tick every hour for the last 8 days — the whole countdown, twice
    // over each threshold boundary.
    for (let h = 8 * 24; h >= 0; h--) {
      const decision = at(h * HOUR, fired);
      if (decision.announce) {
        announced.push(decision.announce.key);
        fired.push(decision.announce.key);
      }
      fired.push(...decision.suppress);
    }
    expect(announced).toEqual(["7d", "3d", "24h", "1h"]);
  });

  it("is idempotent: re-running the same instant after recording announces nothing", () => {
    const first = at(7 * DAY);
    expect(first.announce?.key).toBe("7d");
    expect(at(7 * DAY, ["7d"]).announce).toBeNull();
    // …and every later evaluation before the next threshold stays quiet.
    expect(at(5 * DAY, ["7d"]).announce).toBeNull();
  });

  it("a late sweep announces only the TIGHTEST crossed threshold and burns the stale ones", () => {
    // Nothing ran for a week; we wake up with 12 hours left.
    const decision = at(12 * HOUR);
    expect(decision.announce?.key).toBe("24h");
    expect(decision.suppress.sort()).toEqual(["3d", "7d"]);
  });

  it("never warns about more time than the season has: a 2-day season skips 7d and 3d", () => {
    const shortStart = new Date(END.getTime() - 2 * DAY);
    const decide = (msBeforeEnd: number, fired: string[] = []) =>
      dueSeasonWarnings({ startAt: shortStart, endAt: END, now: new Date(END.getTime() - msBeforeEnd), fired });
    // The instant it opens, 7d and 3d are already "crossed" — they must be
    // recorded silently, never announced.
    const opening = decide(2 * DAY);
    expect(opening.announce).toBeNull();
    expect(opening.suppress.sort()).toEqual(["3d", "7d"]);
    expect(decide(20 * HOUR, opening.suppress).announce?.key).toBe("24h");
    expect(decide(30 * 60_000, [...opening.suppress, "24h"]).announce?.key).toBe("1h");
  });

  it("posts nothing once the season is over — the countdown burns itself", () => {
    const decision = dueSeasonWarnings({ startAt: START, endAt: END, now: new Date(END.getTime() + HOUR), fired: [] });
    expect(decision.announce).toBeNull();
    expect(decision.suppress.sort()).toEqual(["1h", "24h", "3d", "7d"]);
  });

  it("honours a tightened config (short test seasons)", () => {
    const config: SeasonConfig = {
      warningThresholds: [
        { key: "2h", hoursBefore: 2, label: "2 hours" },
        { key: "10m", hoursBefore: 1 / 6, label: "10 minutes" },
      ],
    };
    expect(validateSeasonConfig(config)).toEqual([]);
    const decide = (ms: number, fired: string[] = []) =>
      dueSeasonWarnings({ startAt: START, endAt: END, now: new Date(END.getTime() - ms), fired, config });
    expect(decide(3 * HOUR).announce).toBeNull();
    expect(decide(90 * 60_000).announce?.key).toBe("2h");
    expect(decide(5 * 60_000, ["2h"]).announce?.key).toBe("10m");
  });

  it("no start date = no length guard (still exactly once)", () => {
    const decision = dueSeasonWarnings({ startAt: null, endAt: END, now: new Date(END.getTime() - 6 * DAY), fired: [] });
    expect(decision.announce?.key).toBe("7d");
  });

  it("rejects malformed config", () => {
    expect(validateSeasonConfig({ warningThresholds: [{ key: "", hoursBefore: 1, label: "x" }] })).toHaveLength(1);
    expect(validateSeasonConfig({ warningThresholds: [{ key: "a", hoursBefore: 0, label: "x" }] })).toHaveLength(1);
    expect(validateSeasonConfig({ warningThresholds: [{ key: "a", hoursBefore: 1, label: " " }] })).toHaveLength(1);
    expect(
      validateSeasonConfig({
        warningThresholds: [
          { key: "a", hoursBefore: 1, label: "x" },
          { key: "a", hoursBefore: 2, label: "y" },
        ],
      })
    ).toHaveLength(1);
  });
});
