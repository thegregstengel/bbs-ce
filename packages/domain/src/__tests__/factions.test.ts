/**
 * Factions spec v1.0 §7 golden tests — the domain half: clamp property,
 * §4 price bands at exact thresholds, the discount curve, docking gates,
 * rank ladders, decay math, standing rewards/losses, PvP classification
 * buckets (#1064), and config validation.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FACTION_CONFIG,
  alignmentPricedFactionOf,
  applyAlignmentDeed,
  capitalFactionOf,
  clampAlignment,
  decayStanding,
  dockingDeniedBy,
  factionBenefit,
  factionServiceMultiplier,
  factionSideOf,
  guildBuyMultiplier,
  npcKillStanding,
  npcKillStandingLoss,
  portPriceModifiers,
  standingRank,
  validateFactionConfig,
  type FactionConfig,
} from "../factions.js";
import { minBuyMultiplier } from "../market.js";
import { playerAlignmentFaction } from "../combat/participants.js";

describe("§7.1 alignment clamps ±1000 at the single write path", () => {
  // 10k deeds × 3 assertions runs ~5s on a loaded box — give it headroom
  // (flaked at the 5s default whenever the suite ran fully parallel).
  it("property: any random deed sequence stays in [-1000, 1000]", { timeout: 15_000 }, () => {
    let seed = 42;
    const rng = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let run = 0; run < 50; run++) {
      let alignment = Math.floor((rng() - 0.5) * 2000);
      for (let i = 0; i < 200; i++) {
        alignment = applyAlignmentDeed(alignment, Math.floor((rng() - 0.5) * 600));
        expect(alignment).toBeGreaterThanOrEqual(-1000);
        expect(alignment).toBeLessThanOrEqual(1000);
        expect(Number.isInteger(alignment)).toBe(true);
      }
    }
    expect(clampAlignment(1234)).toBe(1000);
    expect(clampAlignment(-99999)).toBe(-1000);
  });
});

describe("§7.2 PvP classification by player alignment buckets (±300), never hull (#1064)", () => {
  it("buckets at exactly ±300", () => {
    expect(playerAlignmentFaction(300)).toBe("federation");
    expect(playerAlignmentFaction(299)).toBe("neutral");
    expect(playerAlignmentFaction(-299)).toBe("neutral");
    expect(playerAlignmentFaction(-300)).toBe("pirate");
    expect(playerAlignmentFaction(0)).toBe("neutral");
  });

  it("membership stays a separate, wider gate (±500)", () => {
    expect(factionSideOf(499)).toBe("neutral");
    expect(factionSideOf(500)).toBe("federation");
    expect(factionSideOf(-500)).toBe("pirate");
  });
});

describe("§4 pricing — the ONE modifier path", () => {
  const at = (alignment: number, guildStanding: number, archetype: string) =>
    portPriceModifiers({ alignment, guildStanding }, archetype);

  it("alignment band scales linearly up to the round-trip floor; hostile to +50% buys at faction ports", () => {
    // v2.0.8: the discount side lands on minBuyMultiplier — a combined buy
    // multiplier under the market's sellFactor inverted the spread into a
    // same-port credit printer (see price-band-invariant.test.ts).
    const floor = minBuyMultiplier(1);
    expect(at(1000, 0, "federation").buy).toBeCloseTo(floor);
    expect(at(500, 0, "federation").buy).toBeCloseTo(floor);
    expect(at(0, 0, "federation").buy).toBe(1);
    expect(at(-1000, 0, "federation").buy).toBeCloseTo(1.5);
    // Pirate ports mirror.
    expect(at(-1000, 0, "pirate").buy).toBeCloseTo(floor);
    expect(at(1000, 0, "pirate_haven").buy).toBeCloseTo(1.5);
    expect(at(1000, 0, "stardock").buy).toBeCloseTo(floor);
    // The band is still real and still linear where it fits: a −200 pirate
    // buys cheaper at a pirate port than a neutral, and −400 cheaper still.
    expect(at(-200, 0, "pirate").buy).toBeCloseTo(0.96);
    expect(at(-200, 0, "pirate").buy).toBeLessThan(at(0, 0, "pirate").buy);
    expect(at(-400, 0, "pirate").buy).toBeLessThan(at(-200, 0, "pirate").buy);
  });

  it("hostile SELLS are penalized by the inverse; friendly sells are NEVER boosted (round-trip-loses doctrine)", () => {
    expect(at(-1000, 0, "federation").sell).toBeCloseTo(1 / 1.5);
    expect(at(1000, 0, "federation").sell).toBe(1); // no friendly sell bonus — no money printer
    expect(at(0, 0, "federation").sell).toBe(1);
  });

  it("merchant_exchange, blackmarket, and neutral archetypes are NEVER alignment-priced", () => {
    for (const archetype of ["merchant_exchange", "blackmarket", "standard", "agri", "tech"]) {
      const m = at(1000, 0, archetype);
      expect(m.alignmentBuy).toBe(1);
      expect(m.sell).toBe(1);
      expect(m.portFaction).toBe("neutral");
    }
    expect(alignmentPricedFactionOf("federation")).toBe("federation");
    expect(alignmentPricedFactionOf("pirate_haven")).toBe("pirate");
    expect(alignmentPricedFactionOf("blackmarket")).toBe("neutral");
  });

  it("guild band applies at EVERY port, buy-side only, saturating at ±10%", () => {
    expect(guildBuyMultiplier(0)).toBe(1);
    expect(guildBuyMultiplier(500)).toBeCloseTo(0.95);
    expect(guildBuyMultiplier(1_000)).toBeCloseTo(0.9);
    expect(guildBuyMultiplier(50_000)).toBeCloseTo(0.9); // saturates
    expect(at(0, 500, "standard").buy).toBeCloseTo(0.95);
    expect(at(0, 1_000, "standard").buy).toBeCloseTo(minBuyMultiplier(1)); // clamped at the floor
    expect(at(0, 1_000, "standard").sell).toBe(1);
  });

  it("bands stack multiplicatively on buys, and the reported parts multiply out to the total", () => {
    const m = at(1000, 1_000, "federation");
    // 0.8 × 0.9 = 0.72 would sit UNDER the 0.9 sellFactor — that was the printer.
    expect(m.buy).toBeCloseTo(minBuyMultiplier(1));
    expect(m.alignmentBuy * m.guildBuy).toBeCloseTo(m.buy, 10);
    // Both parts shrink in proportion, so the quote sheet's banner stays honest.
    expect(m.alignmentBuy).toBeLessThan(m.guildBuy);
    const unclamped = at(300, 0, "federation");
    expect(unclamped.buy).toBeCloseTo(0.94);
    expect(unclamped.alignmentBuy * unclamped.guildBuy).toBeCloseTo(unclamped.buy, 10);
  });
});

describe("§7.4 service discount curve — exact thresholds", () => {
  it("2/3/4/5% at |align| 500/600/750/900, own-faction ports only", () => {
    expect(factionServiceMultiplier(499, "federation")).toBe(1);
    expect(factionServiceMultiplier(500, "federation")).toBeCloseTo(0.98);
    expect(factionServiceMultiplier(600, "federation")).toBeCloseTo(0.97);
    expect(factionServiceMultiplier(749, "federation")).toBeCloseTo(0.97);
    expect(factionServiceMultiplier(750, "federation")).toBeCloseTo(0.96);
    expect(factionServiceMultiplier(900, "federation")).toBeCloseTo(0.95);
    expect(factionServiceMultiplier(1000, "federation")).toBeCloseTo(0.95);
    // Wrong side / neutral port: full price.
    expect(factionServiceMultiplier(900, "pirate")).toBe(1);
    expect(factionServiceMultiplier(-900, "federation")).toBe(1);
    expect(factionServiceMultiplier(900, "neutral")).toBe(1);
    expect(factionServiceMultiplier(-900, "pirate")).toBeCloseTo(0.95);
  });

  it("factionBenefit is the ONE curve (combat bonus + service discount share it)", () => {
    expect(factionBenefit(899)).toBeCloseTo(0.04);
    expect(factionBenefit(-900)).toBeCloseTo(0.05);
  });
});

describe("§4 docking gates — both capitals + the open exchange", () => {
  it("stardock denies < −300; pirate haven denies > +300; boundary values dock", () => {
    expect(dockingDeniedBy(-301, "stardock")).toBe("federation");
    expect(dockingDeniedBy(-300, "stardock")).toBeNull();
    expect(dockingDeniedBy(1000, "stardock")).toBeNull();
    expect(dockingDeniedBy(301, "pirate_haven")).toBe("pirate");
    expect(dockingDeniedBy(300, "pirate_haven")).toBeNull();
    expect(dockingDeniedBy(-1000, "pirate_haven")).toBeNull();
  });

  it("merchant_exchange and ordinary ports are open to ALL alignments", () => {
    for (const archetype of ["merchant_exchange", "standard", "federation", "pirate", "blackmarket"]) {
      expect(dockingDeniedBy(1000, archetype)).toBeNull();
      expect(dockingDeniedBy(-1000, archetype)).toBeNull();
    }
    expect(capitalFactionOf("merchant_exchange")).toBeNull();
    expect(capitalFactionOf("stardock")).toBe("federation");
    expect(capitalFactionOf("pirate_haven")).toBe("pirate");
  });
});

describe("§3 standing — ranks, decay, rewards/losses", () => {
  it("rank thresholds at 0/1k/2.5k/5k/10k, per-faction names", () => {
    expect(standingRank("federation", 0)).toBe("Cadet");
    expect(standingRank("federation", 999)).toBe("Cadet");
    expect(standingRank("federation", 1_000)).toBe("Lieutenant");
    expect(standingRank("federation", 2_500)).toBe("Commander");
    expect(standingRank("federation", 5_000)).toBe("Captain");
    expect(standingRank("federation", 9_999)).toBe("Captain");
    expect(standingRank("federation", 10_000)).toBe("Admiral");
    expect(standingRank("pirate", 10_000)).toBe("Pirate Lord");
    expect(standingRank("guild", 0)).toBe("Peddler");
    expect(standingRank("guild", 10_000)).toBe("Magnate");
  });

  it("decay is 1%/day (config knob), floors at 0, and drops ranks when crossed", () => {
    expect(decayStanding(1_000)).toBe(990);
    expect(standingRank("federation", decayStanding(1_000))).toBe("Cadet"); // rank drops
    expect(decayStanding(0)).toBe(0);
    expect(decayStanding(1)).toBe(0); // floor
    const fast: FactionConfig = { ...DEFAULT_FACTION_CONFIG, standingDecayPerDay: 0.5 };
    expect(decayStanding(1_000, fast)).toBe(500);
  });

  it("NPC kill standing: +15×tier to the enemy, −15×tier from the victim's faction (config knobs)", () => {
    expect(npcKillStanding(3)).toBe(45);
    expect(npcKillStanding(0)).toBe(15); // tier floors at 1
    expect(npcKillStandingLoss(3)).toBe(45);
    const custom: FactionConfig = {
      ...DEFAULT_FACTION_CONFIG,
      standingRewards: { ...DEFAULT_FACTION_CONFIG.standingRewards, npcKillPerTier: 20 },
      standingLosses: { ...DEFAULT_FACTION_CONFIG.standingLosses, npcKillPerTier: 10 },
    };
    expect(npcKillStanding(2, custom)).toBe(40);
    expect(npcKillStandingLoss(2, custom)).toBe(20);
  });
});

describe("config validation", () => {
  it("shipped defaults validate clean", () => {
    expect(validateFactionConfig(DEFAULT_FACTION_CONFIG)).toEqual([]);
  });

  it("rejects malformed ladders, bands, and thresholds", () => {
    const bad = (patch: Partial<FactionConfig>) => validateFactionConfig({ ...DEFAULT_FACTION_CONFIG, ...patch });
    expect(bad({ standingDecayPerDay: 1 })).not.toEqual([]);
    expect(bad({ pricing: { friendlyMaxDiscount: 1, hostileMaxMarkup: 0.5 } })).not.toEqual([]);
    expect(bad({ dockingHostileThreshold: 0 })).not.toEqual([]);
    expect(bad({ ranks: { thresholds: [0, 100, 50], names: DEFAULT_FACTION_CONFIG.ranks.names } })).not.toEqual([]);
    expect(
      bad({ ranks: { thresholds: [0, 1_000], names: DEFAULT_FACTION_CONFIG.ranks.names } })
    ).not.toEqual([]); // names length mismatch
    expect(bad({ eliteAlignment: 400 })).not.toEqual([]);
  });

  it("jettisonWorkerAlignment: v1 −10 default, integer in [−1000, 0]", () => {
    const bad = (patch: Partial<FactionConfig>) => validateFactionConfig({ ...DEFAULT_FACTION_CONFIG, ...patch });
    expect(DEFAULT_FACTION_CONFIG.jettisonWorkerAlignment).toBe(-10);
    expect(bad({ jettisonWorkerAlignment: 0 })).toEqual([]); // season may disable the lever
    expect(bad({ jettisonWorkerAlignment: 5 })).not.toEqual([]); // it is a PIRATE lever
    expect(bad({ jettisonWorkerAlignment: -2.5 })).not.toEqual([]);
    expect(bad({ jettisonWorkerAlignment: -1001 })).not.toEqual([]);
    expect(bad({ jettisonWorkerAlignment: undefined as unknown as number })).not.toEqual([]);
  });

  it("fedTowAlignment: default 1000, integer in [1, 1000] (#601)", () => {
    const bad = (patch: Partial<FactionConfig>) => validateFactionConfig({ ...DEFAULT_FACTION_CONFIG, ...patch });
    expect(DEFAULT_FACTION_CONFIG.fedTowAlignment).toBe(1000);
    expect(bad({ fedTowAlignment: 1 })).toEqual([]);
    expect(bad({ fedTowAlignment: 1000 })).toEqual([]);
    expect(bad({ fedTowAlignment: 0 })).not.toEqual([]);
    expect(bad({ fedTowAlignment: 1001 })).not.toEqual([]);
    expect(bad({ fedTowAlignment: 500.5 })).not.toEqual([]);
  });
});
