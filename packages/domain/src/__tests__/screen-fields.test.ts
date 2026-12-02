/**
 * Wave 4 field-rot helpers (gaps #28–#39) — the three PURE pieces the
 * leaderboard header, the away summary and the feed highlights reel are
 * built on.
 */
import { describe, expect, it } from "vitest";
import { FEED_EVENT_TYPES, FEED_HIGHLIGHT_EVENT_TYPES, feedSeverityFor, refillsBetween, seasonProgress } from "../index.js";

describe("seasonProgress (gap #30)", () => {
  const start = new Date("2026-08-01T00:00:00Z");
  const end = new Date("2026-08-31T00:00:00Z");

  it("counts day 1 from the first instant, not day 0", () => {
    expect(seasonProgress({ startAt: start, endAt: end, now: start }).dayNumber).toBe(1);
    expect(seasonProgress({ startAt: start, endAt: end, now: new Date("2026-08-01T23:59:00Z") }).dayNumber).toBe(1);
    expect(seasonProgress({ startAt: start, endAt: end, now: new Date("2026-08-02T00:01:00Z") }).dayNumber).toBe(2);
  });

  it("reports the planned length in whole days and never runs past it", () => {
    const mid = seasonProgress({ startAt: start, endAt: end, now: new Date("2026-08-12T06:00:00Z") });
    expect(mid).toMatchObject({ dayNumber: 12, totalDays: 30 });
    // Past the end the header must not read "Day 34 of 30".
    const over = seasonProgress({ startAt: start, endAt: end, now: new Date("2026-09-03T00:00:00Z") });
    expect(over.dayNumber).toBe(30);
    expect(over.msRemaining).toBe(0);
  });

  it("an off-hour start still rounds to the intended length", () => {
    const odd = seasonProgress({
      startAt: new Date("2026-08-01T14:03:00Z"),
      endAt: new Date("2026-08-31T14:03:00Z"),
      now: new Date("2026-08-12T00:00:00Z"),
    });
    expect(odd.totalDays).toBe(30);
  });

  it("open-ended seasons have no total and no remaining", () => {
    const open = seasonProgress({ startAt: start, endAt: null, now: new Date("2026-08-05T00:00:00Z") });
    expect(open).toMatchObject({ dayNumber: 5, totalDays: null, msRemaining: null });
    // No recorded start at all = day 1, never a negative or NaN day.
    expect(seasonProgress({ startAt: null, endAt: null, now: start }).dayNumber).toBe(1);
  });
});

describe("refillsBetween (gap #36)", () => {
  it("counts CYCLE BOUNDARIES, not elapsed windows", () => {
    // Two minutes that straddle 04:00 are one refill; the old client math
    // (elapsed / 4h) called this zero.
    expect(refillsBetween(new Date("2026-08-05T03:59:00Z"), new Date("2026-08-05T04:01:00Z"), 4)).toBe(1);
    // Nearly four hours entirely inside one cycle is no refill at all.
    expect(refillsBetween(new Date("2026-08-05T04:01:00Z"), new Date("2026-08-05T07:59:00Z"), 4)).toBe(0);
  });

  it("scales with the configured cycle length", () => {
    const since = new Date("2026-08-05T00:00:00Z");
    const now = new Date("2026-08-06T00:00:00Z");
    expect(refillsBetween(since, now, 4)).toBe(6);
    expect(refillsBetween(since, now, 6)).toBe(4);
    expect(refillsBetween(since, now, 24)).toBe(1);
  });

  it("never goes negative on clock skew", () => {
    expect(refillsBetween(new Date("2026-08-06T00:00:00Z"), new Date("2026-08-05T00:00:00Z"), 4)).toBe(0);
  });
});

describe("FEED_HIGHLIGHT_EVENT_TYPES (gap #29)", () => {
  it("is exactly the major/critical slice of the feed set — no hand-kept second list", () => {
    expect(FEED_HIGHLIGHT_EVENT_TYPES.length).toBeGreaterThan(0);
    for (const type of FEED_HIGHLIGHT_EVENT_TYPES) {
      expect(FEED_EVENT_TYPES).toContain(type as never);
      expect(["major", "critical"]).toContain(feedSeverityFor(type));
    }
    const missed = FEED_EVENT_TYPES.filter(
      (t) => ["major", "critical"].includes(feedSeverityFor(t)) && !FEED_HIGHLIGHT_EVENT_TYPES.includes(t)
    );
    expect(missed).toEqual([]);
  });

  it("leaves the ambient chatter out — a highlight is not 'someone joined'", () => {
    expect(FEED_HIGHLIGHT_EVENT_TYPES).not.toContain("PlayerJoined");
    expect(FEED_HIGHLIGHT_EVENT_TYPES).toContain("CombatResolved");
  });
});
