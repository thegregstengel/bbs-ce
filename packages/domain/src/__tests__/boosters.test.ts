/**
 * Reward boosters (bug 2026-09-29: "+25% XP / credits for 4h do nothing").
 * THE read path + write shape, and the awardXp multiplier slot they feed.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROGRESSION_CONFIG,
  EVENT_ITEM_REGISTRY,
  activateBooster,
  awardXp,
  boostCredits,
  boosterMultiplier,
  creditBoostBonus,
  isBoosterActive,
} from "../index.js";

const T0 = new Date("2026-09-29T12:00:00.000Z");
const hours = (h: number) => new Date(T0.getTime() + h * 3_600_000);
const effectOf = (id: string) => {
  const item = EVENT_ITEM_REGISTRY.find((i) => i.id === id)!;
  if (item.effect.kind !== "booster") throw new Error(`${id} is not a booster`);
  return item.effect;
};

describe("activateBooster → boosterMultiplier (write shape = read shape)", () => {
  it("the shipped items activate +25% for 4h, live strictly before expiry", () => {
    const b = activateBooster({}, effectOf("booster_xp"), T0);
    expect(b.xp).toEqual({ pct: 0.25, expiresAt: "2026-09-29T16:00:00.000Z" });
    expect(boosterMultiplier(b, "xp", T0)).toBe(1.25);
    expect(boosterMultiplier(b, "xp", hours(3.99))).toBe(1.25);
    expect(boosterMultiplier(b, "xp", hours(4))).toBe(1); // expired at the boundary
    expect(isBoosterActive(b, "xp", hours(5))).toBe(false);
  });

  it("stats are independent: an XP booster never boosts credits and vice versa", () => {
    const b = activateBooster({}, effectOf("booster_xp"), T0);
    expect(boosterMultiplier(b, "credit", T0)).toBe(1);
    const both = activateBooster(b, effectOf("booster_credit"), T0);
    expect(boosterMultiplier(both, "xp", T0)).toBe(1.25);
    expect(boosterMultiplier(both, "credit", T0)).toBe(1.25);
  });

  it("re-activation refreshes the window from now (no stacking)", () => {
    const first = activateBooster({}, effectOf("booster_credit"), T0);
    const again = activateBooster(first, effectOf("booster_credit"), hours(3));
    expect(boosterMultiplier(again, "credit", hours(6))).toBe(1.25);
    expect(boosterMultiplier(again, "credit", hours(7))).toBe(1);
  });

  it("absent, null, malformed or expired rows read as ×1 (never throw)", () => {
    for (const junk of [undefined, null, "x", 3, {}, { xp: null }, { xp: { pct: "0.25", expiresAt: hours(1).toISOString() } }, { xp: { pct: 0.25, expiresAt: "not a date" } }, { xp: { pct: -1, expiresAt: hours(1).toISOString() } }]) {
      expect(boosterMultiplier(junk, "xp", T0)).toBe(1);
    }
  });

  it("the jsonb round trip (ISO string) reads the same as the in-memory row", () => {
    const b = JSON.parse(JSON.stringify(activateBooster({}, effectOf("booster_credit"), T0)));
    expect(boosterMultiplier(b, "credit", hours(1))).toBe(1.25);
  });
});

describe("credit booster math", () => {
  const live = activateBooster({}, effectOf("booster_credit"), T0);
  it("bonus = floor(earned × pct); boostCredits = earned + bonus", () => {
    expect(creditBoostBonus(10_000, live, T0)).toBe(2_500);
    expect(creditBoostBonus(1_003, live, T0)).toBe(250); // floored
    expect(boostCredits(6_000, live, T0)).toBe(7_500);
  });
  it("a loss or zero is never boosted; inactive pays no bonus", () => {
    expect(creditBoostBonus(-5_000, live, T0)).toBe(0);
    expect(creditBoostBonus(0, live, T0)).toBe(0);
    expect(boostCredits(-5_000, live, T0)).toBe(-5_000);
    expect(creditBoostBonus(10_000, live, hours(5))).toBe(0);
    expect(creditBoostBonus(10_000, {}, T0)).toBe(0);
  });
});

describe("awardXp carries the booster (the one XP path)", () => {
  const cfg = DEFAULT_PROGRESSION_CONFIG;
  it("default slot is ×1 — every existing caller is unchanged", () => {
    expect(awardXp(100, "trade", cfg, 1)).toBe(100);
  });
  it("×1.25 with a live XP booster, composed with the season dial, floored once", () => {
    const b = activateBooster({}, effectOf("booster_xp"), T0);
    expect(awardXp(100, "trade", cfg, 1, boosterMultiplier(b, "xp", T0))).toBe(125);
    expect(awardXp(100, "combat", cfg, 2, boosterMultiplier(b, "xp", T0))).toBe(250);
    expect(awardXp(7, "exploration", cfg, 1, boosterMultiplier(b, "xp", T0))).toBe(8); // floor(8.75)
    expect(awardXp(100, "trade", cfg, 1, boosterMultiplier(b, "xp", hours(4)))).toBe(100); // expired
  });
});
