import { describe, expect, it } from "vitest";
import {
  DEFAULT_BOUNTY_CONFIG,
  decayedFactionHeat,
  factionBountyAmount,
  factionHeatCount,
  factionHeatOutlook,
  factionShootsOnSight,
  factionWarrantAmount,
  heatCoolsToAt,
  mergeStoredBountyConfig,
  nextHeatDecayAt,
  offenceHeatPatch,
  settledHeatPatch,
  validateBountyConfig,
} from "../bounty.js";

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 9, 1);
const cfg = DEFAULT_BOUNTY_CONFIG;

describe("faction heat decay (half-life 72h)", () => {
  it("halves every 72h with no new offence: 405 → 203 → 101, down to 2 after ~22 days", () => {
    expect(cfg.heatHalfLifeHours).toBe(72);
    const stats = { pirateKills: 405, pirateHeatAt: T0 };
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", T0)).toBe(405);
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", T0 + 72 * H)).toBe(203); // 202.5 rounds up
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", T0 + 144 * H)).toBe(101);
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", T0 + 21 * DAY)).toBe(3); // 405 / 2^7
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", T0 + 23 * DAY)).toBe(2); // shoot-on-sight over
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", T0 + 30 * DAY)).toBe(0);
    // raw counters are never touched by decay
    expect(factionHeatCount(stats, "pirate_syndicate")).toBe(405);
  });

  it("rounds (never floors): an offence keeps its full weight for a while — heat 1 lasts one half-life", () => {
    const one = { pirateKills: 1, pirateHeatAt: T0 };
    expect(decayedFactionHeat(cfg, one, "pirate_syndicate", T0 + 1)).toBe(1);
    expect(decayedFactionHeat(cfg, one, "pirate_syndicate", T0 + 72 * H - 1)).toBe(1);
    expect(decayedFactionHeat(cfg, one, "pirate_syndicate", T0 + 72 * H + 1)).toBe(0);
    const five = { federationKills: 4, traderRobberies: 1, federationHeatAt: T0 }; // heat 5
    expect(decayedFactionHeat(cfg, five, "federation", T0 + 24 * H)).toBe(4); // 3.97
    expect(decayedFactionHeat(cfg, five, "federation", T0 + 72 * H)).toBe(3); // 2.5
  });

  it("is per faction: each board runs its own clock", () => {
    const stats = { federationKills: 8, federationHeatAt: T0, pirateKills: 8, pirateHeatAt: T0 + 72 * H };
    expect(decayedFactionHeat(cfg, stats, "federation", T0 + 72 * H)).toBe(4);
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", T0 + 72 * H)).toBe(8);
  });

  it("no timestamp or heatHalfLifeHours 0 = no decay (pre-#415 behaviour)", () => {
    expect(decayedFactionHeat(cfg, { pirateKills: 4 }, "pirate_syndicate", T0 + 99 * DAY)).toBe(4);
    const off = { ...cfg, heatHalfLifeHours: 0 };
    expect(decayedFactionHeat(off, { pirateKills: 4, pirateHeatAt: T0 }, "pirate_syndicate", T0 + 99 * DAY)).toBe(4);
    expect(nextHeatDecayAt(off, { pirateKills: 4, pirateHeatAt: T0 }, "pirate_syndicate", T0)).toBeNull();
  });

  it("next decay = the first ms heat drops by at least one; null at zero", () => {
    const stats = { pirateKills: 4, pirateHeatAt: T0 };
    // 4 → 3 when 4 × 0.5^(t/72h) < 3.5: t ≈ 13.9h.
    const next = nextHeatDecayAt(cfg, stats, "pirate_syndicate", T0 + H)!;
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", next - 1)).toBe(4);
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", next)).toBe(3);
    expect(Math.round((next - T0) / H)).toBe(14);
    const later = nextHeatDecayAt(cfg, stats, "pirate_syndicate", next)!;
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", later - 1)).toBe(3);
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", later)).toBe(2);
    expect(nextHeatDecayAt(cfg, stats, "pirate_syndicate", T0 + 60 * DAY)).toBeNull();
  });

  it("heatCoolsToAt finds when shoot-on-sight ends (heat ≤ threshold)", () => {
    const stats = { pirateKills: 405, pirateHeatAt: T0 };
    const ends = heatCoolsToAt(cfg, stats, "pirate_syndicate", cfg.shootOnSightHeat)!;
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", ends - 1)).toBe(3);
    expect(decayedFactionHeat(cfg, stats, "pirate_syndicate", ends)).toBe(2);
    // log2(405 / 2.5) × 72h ≈ 528.5h ≈ 22.0 days
    expect((ends - T0) / DAY).toBeGreaterThan(22);
    expect((ends - T0) / DAY).toBeLessThan(22.1);
  });

  it("a new offence resumes from the cooled heat and restarts the clock", () => {
    const before = { federationKills: 8, federationHeatAt: T0 };
    const now = T0 + 144 * H; // cooled 8 → 2
    const after = { ...before, ...offenceHeatPatch(cfg, before, "federation", now), federationKills: 9 };
    expect(after.federationKills).toBe(9); // raw counter keeps counting
    expect(factionHeatCount(after, "federation")).toBe(3); // 2 + this offence
    expect(decayedFactionHeat(cfg, after, "federation", now + H)).toBe(3); // fresh clock
    expect(decayedFactionHeat(cfg, after, "federation", now + 144 * H)).toBe(1);
  });

  it("an offence on cold heat counts as the first", () => {
    const before = { pirateKills: 9, pirateHeatAt: T0 };
    const now = T0 + 30 * DAY;
    const after = { ...before, ...offenceHeatPatch(cfg, before, "pirate_syndicate", now), pirateKills: 10 };
    expect(factionHeatCount(after, "pirate_syndicate")).toBe(1);
  });

  it("settling still clears the slate on top of decay", () => {
    const stats = { federationKills: 4, federationHeatAt: T0 };
    const settled = { ...stats, ...settledHeatPatch(stats, "federation") };
    expect(decayedFactionHeat(cfg, settled, "federation", T0)).toBe(0);
  });

  it("the warrant shrinks along the √ curve and reads 0 once heat is gone", () => {
    const stats = { federationKills: 4, federationHeatAt: T0 };
    const face = factionBountyAmount(cfg, 2, 4); // 500 × 2 × √4 = 2000
    expect(factionWarrantAmount(cfg, face, stats, "federation", T0)).toBe(face);
    // heat 4 → 1 after two half-lives: the same warrant a tier-2 first offence would carry
    expect(factionWarrantAmount(cfg, face, stats, "federation", T0 + 144 * H)).toBe(factionBountyAmount(cfg, 2, 1));
    expect(factionWarrantAmount(cfg, face, stats, "federation", T0 + 288 * H)).toBe(0);
    // no timestamp = no decay = face value
    expect(factionWarrantAmount(cfg, face, { federationKills: 4 }, "federation", T0 + 9 * DAY)).toBe(face);
  });

  it("shoot on sight only while heat is above the threshold", () => {
    const stats = { pirateKills: 6, pirateHeatAt: T0 };
    expect(cfg.shootOnSightHeat).toBe(2);
    expect(factionShootsOnSight(cfg, stats, "pirate_syndicate", T0)).toBe(true); // 6
    expect(factionShootsOnSight(cfg, stats, "pirate_syndicate", T0 + 72 * H)).toBe(true); // 3
    expect(factionShootsOnSight(cfg, stats, "pirate_syndicate", T0 + 144 * H)).toBe(false); // 1.5 → 2
  });

  it("the outlook reports decayed heat, the next step off it, the next drop and when shooting ends", () => {
    const stats = { federationKills: 16, federationHeatAt: T0 };
    const now = T0 + 73 * H;
    const o = factionHeatOutlook(cfg, stats, "federation", now);
    expect(o.heat).toBe(8); // 7.92
    expect(o.nextHeat).toBe(9);
    expect(o.nextAmountByTier[0]).toBe(factionBountyAmount(cfg, 1, 9));
    expect(o.halfLifeHours).toBe(72);
    expect(o.nextDecayAt).toBe(heatCoolsToAt(cfg, stats, "federation", 7));
    expect(o.shootOnSightEndsAt).toBe(heatCoolsToAt(cfg, stats, "federation", 2));
    expect(o.nextDecayAt!).toBeGreaterThan(now);
    // at/below the threshold there is no shoot-on-sight end to report
    expect(factionHeatOutlook(cfg, stats, "federation", T0 + 288 * H).shootOnSightEndsAt).toBeNull(); // heat 1
  });

  it("stored rows without the knobs merge to defaults and validate", () => {
    const stored = {
      postMin: 500,
      postMax: 100_000,
      postFeePct: 0.1,
      postExpiryDays: 7,
      autoBase: 500,
      autoTierMultipliers: [1, 2, 4, 8, 16],
      autoCap: 500_000,
    };
    const merged = mergeStoredBountyConfig(stored);
    expect(merged.heatHalfLifeHours).toBe(72);
    expect(validateBountyConfig(merged)).toEqual([]);
    expect(validateBountyConfig({ ...merged, heatHalfLifeHours: -1 })).not.toEqual([]);
    expect(validateBountyConfig({ ...merged, shootOnSightHeat: 1.5 })).not.toEqual([]);
  });
});
