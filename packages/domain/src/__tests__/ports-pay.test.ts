/**
 * W2 "ports that pay and can be taken" (#358–#363): levy + upkeep books,
 * neutral regrowth (solo capture), scaled siege payouts + raze lock, the
 * solo hold slot, and fortification.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CAPTURE_CONFIG as C,
  corpHoldCap,
  fortifyQuote,
  garrisonSeed,
  heldPortTickNet,
  portLevyPerTick,
  razeLockedUntil,
  razeLoot,
  regrowGarrison,
  siegeWinSkim,
  validateCaptureConfig,
} from "../index.js";

/** Prod's median standard port (#335 snapshot). */
const STANDARD = 7_112_500;

describe("#358 held ports pay — levy in, upkeep out", () => {
  it("a standard port nets positive every tick (~+42k/day before tax)", () => {
    const books = heldPortTickNet(C, STANDARD);
    expect(books.levy).toBe(portLevyPerTick(C, STANDARD));
    expect(books.levy).toBe(14_225);
    expect(books.upkeep).toBe(7_112);
    expect(books.net * 6).toBeGreaterThan(40_000);
  });

  it("levy is zero when the knob is off, and never negative", () => {
    expect(portLevyPerTick({ ...C, levyFactor: 0 }, STANDARD)).toBe(0);
    expect(portLevyPerTick(C, -5)).toBe(0);
  });

  it("the upkeep floor still bites a tiny port", () => {
    expect(heldPortTickNet(C, 100_000).net).toBeLessThan(0);
  });
});

describe("#359 neutral garrisons regrow instead of reseeding", () => {
  it("regrows 10% of the seed per tick and stops at the seed", () => {
    expect(regrowGarrison(C, 0, 71, false)).toBe(8);
    expect(regrowGarrison(C, 68, 71, false)).toBe(71);
    expect(regrowGarrison(C, 71, 71, false)).toBe(71);
  });

  it("neutralRegrowthPerTick 1 is the old full reseed", () => {
    expect(regrowGarrison({ ...C, neutralRegrowthPerTick: 1 }, 0, 71, false)).toBe(71);
  });

  it("a solo captain grinds a seed-71 port to zero inside a day", () => {
    // Wins halve the garrison; one attack per hour (cooldown); regrowth at
    // each 4h boundary. Assume every attack wins — the timeline that matters
    // is whether regrowth can out-pace a 1h cadence.
    const seed = garrisonSeed(C, STANDARD);
    expect(seed).toBe(71);
    let garrison = seed;
    let hours = 0;
    while (garrison > 0 && hours < 24) {
      hours++;
      garrison = Math.floor(garrison * 0.5);
      if (hours % 4 === 0 && garrison > 0) garrison = regrowGarrison(C, garrison, seed, false);
    }
    expect(garrison).toBe(0);
    expect(hours).toBeLessThan(24);
  });
});

describe("#360 siege payouts scale; raze locks for 7 days", () => {
  it("win skim = max(2k, 0.05% stock), cap 10k", () => {
    expect(siegeWinSkim(C, 1_000_000)).toBe(2_000);
    expect(siegeWinSkim(C, STANDARD)).toBe(3_556);
    expect(siegeWinSkim(C, 100_000_000)).toBe(10_000);
  });

  it("raze = 10% of stock, cap 100k", () => {
    expect(razeLoot(C, 500_000)).toBe(50_000);
    expect(razeLoot(C, STANDARD)).toBe(100_000);
  });

  it("raze lock lasts razeLockDays", () => {
    const at = new Date("2026-10-01T00:00:00Z");
    expect(razeLockedUntil(C, at)?.toISOString()).toBe("2026-10-08T00:00:00.000Z");
    expect(razeLockedUntil(C, null)).toBeNull();
    expect(razeLockedUntil({ ...C, razeLockDays: 0 }, at)).toBeNull();
  });
});

describe("#361 a solo corp holds one port; the slot grows with members", () => {
  it("cap = max(1, 1 + floor(members/3))", () => {
    expect(corpHoldCap(C, 1)).toBe(1);
    expect(corpHoldCap(C, 3)).toBe(2);
    expect(corpHoldCap(C, 6)).toBe(3);
    // holdCapBase 0 = the v2.0 formula.
    expect(corpHoldCap({ ...C, holdCapBase: 0 }, 6)).toBe(2);
    expect(corpHoldCap({ ...C, holdCapBase: 0 }, 1)).toBe(1);
  });
});

describe("#363 fortification", () => {
  it("150/fighter, capped at 2× seed counting what's already there", () => {
    expect(fortifyQuote(C, { garrison: 71, seed: 71, requested: 10 })).toEqual({ fighters: 10, cost: 1_500, cap: 142 });
    expect(fortifyQuote(C, { garrison: 140, seed: 71, requested: 10 })).toEqual({ fighters: 2, cost: 300, cap: 142 });
    expect(fortifyQuote(C, { garrison: 142, seed: 71, requested: 10 }).fighters).toBe(0);
  });

  it("held regrowth never strips bought fighters", () => {
    expect(regrowGarrison(C, 120, 71, true)).toBe(120);
    expect(regrowGarrison(C, 60, 71, true)).toBe(68);
  });
});

describe("validator", () => {
  it("defaults validate; bad W2 knobs are caught", () => {
    expect(validateCaptureConfig(C)).toEqual([]);
    expect(validateCaptureConfig({ ...C, levyFactor: -1 }).length).toBeGreaterThan(0);
    expect(validateCaptureConfig({ ...C, levyFactor: 0.5 }).length).toBeGreaterThan(0);
    expect(validateCaptureConfig({ ...C, neutralRegrowthPerTick: 0 }).length).toBeGreaterThan(0);
    expect(validateCaptureConfig({ ...C, fortifyCapMultiple: 0.5 }).length).toBeGreaterThan(0);
    expect(validateCaptureConfig({ ...C, holdCapBase: 1.5 }).length).toBeGreaterThan(0);
  });
});
