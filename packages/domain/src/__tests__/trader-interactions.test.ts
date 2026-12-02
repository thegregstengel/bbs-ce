/**
 * Trader NPC invariants (mercenaries & trader-interactions spec §8.6/§8.7/
 * §8.9/§8.10). The load-bearing one is "no price mirror": every trader price
 * must MOVE when the market catalog's `standard` anchors move.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRADER_INTERACTIONS_CONFIG,
  robConsequences,
  robYieldChance,
  robberyDrawsHeat,
  rollRobCargo,
  rollTraderManifest,
  traderBuyUnitPrice,
  traderCarryChance,
  traderContrabandUnitPrice,
  traderSellUnitPrice,
  traderTierOf,
  validateTraderInteractionsConfig,
  type TraderInteractionsConfig,
} from "../trader-interactions.js";
import { DEFAULT_CONTRABAND_CATALOG, contrabandBuyPrice } from "../smuggling.js";
import { DEFAULT_MARKET_CATALOG } from "../market-catalog-defaults.js";
import { standardAnchors } from "../market-catalog.js";
import { REGIONS, seededRng, type Region } from "../index.js";

const config = DEFAULT_TRADER_INTERACTIONS_CONFIG;
const anchors = standardAnchors(DEFAULT_MARKET_CATALOG);

describe("§4.1 pricing derives from the market catalog — no mirror", () => {
  it("quotes ×1.35 buy / ×0.65 sell off the `standard` anchor", () => {
    for (const [key, anchor] of Object.entries(anchors)) {
      expect(traderBuyUnitPrice(anchor.anchorBuy, config)).toBe(Math.round(anchor.anchorBuy * 1.35));
      expect(traderSellUnitPrice(anchor.anchorBuy, config)).toBe(Math.round(anchor.anchorBuy * 0.65));
      // Worse than the port on BOTH sides — you pay for skipping the docking.
      expect(traderBuyUnitPrice(anchor.anchorBuy, config)).toBeGreaterThan(anchor.anchorBuy);
      expect(traderSellUnitPrice(anchor.anchorBuy, config)).toBeLessThan(anchor.anchorBuy);
      void key;
    }
  });

  it("MOVES when the catalog moves (this is what kills the v1 20/30/50 mirror)", () => {
    const edited = structuredClone(DEFAULT_MARKET_CATALOG);
    const standard = edited.archetypes.find((a) => a.key === "standard")!;
    standard.commodities.fuel!.anchorBuy = 999;
    const moved = standardAnchors(edited);
    expect(traderBuyUnitPrice(moved.fuel!.anchorBuy, config)).toBe(Math.round(999 * 1.35));
    expect(traderBuyUnitPrice(moved.fuel!.anchorBuy, config)).not.toBe(
      traderBuyUnitPrice(anchors.fuel!.anchorBuy, config)
    );
  });

  it("prices contraband off the market-priced fence shelf × the trader premium (ruling 2026-09-22)", () => {
    for (const row of DEFAULT_CONTRABAND_CATALOG.rows) {
      const shelf = contrabandBuyPrice(anchors[row.mapsTo]!.anchorBuy, row);
      expect(traderContrabandUnitPrice(shelf, config)).toBe(Math.round(shelf * config.contraband.priceMultiplier));
      // A premium over the fence's shelf — a trader is never the cheaper source.
      expect(traderContrabandUnitPrice(shelf, config)).toBeGreaterThan(shelf);
    }
  });
});

describe("§4.1/§4.2 the manifest roll", () => {
  const roll = (region: Region, tier = 2, named = false, seed = 7) =>
    rollTraderManifest({
      config,
      anchors,
      contrabandRows: DEFAULT_CONTRABAND_CATALOG.rows,
      tier,
      region,
      named,
      rng: seededRng(seed),
    });

  it("§8.9 is seed-replayable end to end", () => {
    expect(roll("outer_rim")).toEqual(roll("outer_rim"));
  });

  it("carries every catalog commodity, capped by tier depth", () => {
    for (const tier of config.tiers) {
      const rows = roll("fed_core", tier.tier).filter((r) => !r.contraband);
      expect(rows.map((r) => r.key).sort()).toEqual(Object.keys(anchors).sort());
      for (const row of rows) {
        expect(row.units).toBeGreaterThan(0);
        expect(row.units).toBeLessThanOrEqual(tier.manifestUnits);
      }
    }
  });

  it("never carries contraband in fed_core and often does at the rim", () => {
    for (let seed = 0; seed < 60; seed++) {
      expect(roll("fed_core", 2, false, seed).some((r) => r.contraband)).toBe(false);
    }
    const rimHits = Array.from({ length: 200 }, (_, seed) => roll("outer_rim", 2, false, seed)).filter((rows) =>
      rows.some((r) => r.contraband)
    ).length;
    expect(rimHits).toBeGreaterThan(20); // 0.35 nominal — a wide, non-flaky band
    expect(rimHits).toBeLessThan(120);
  });

  it("§4.2 traders never buy contraband back (fences keep the sell-side monopoly)", () => {
    for (let seed = 0; seed < 60; seed++) {
      for (const row of roll("outer_rim", 3, false, seed)) {
        if (row.contraband) expect(row.sellUnitPrice).toBeNull();
        else expect(row.sellUnitPrice).toBeGreaterThan(0);
      }
    }
  });

  it("§6 named merchant princes carry ×namedMultiplier the depth", () => {
    const crowd = roll("middle", 3, false).find((r) => !r.contraband)!;
    const prince = roll("middle", 3, true).find((r) => !r.contraband)!;
    // Same RNG stream, ×5 depth — the flooring in the roll makes this exact
    // to within one unit, not to the credit.
    expect(prince.units / crowd.units).toBeCloseTo(config.namedMultiplier, 0);
    expect(prince.units).toBeGreaterThan(crowd.units * (config.namedMultiplier - 1));
  });

  it("clamps unlisted tiers to the nearest rung (T4/T5 princes)", () => {
    expect(traderTierOf(config, 5).tier).toBe(3);
    expect(traderTierOf(config, 0).tier).toBe(1);
  });

  it("grades the carry chance by region exactly as specced", () => {
    expect(REGIONS.map((r) => traderCarryChance(config, r))).toEqual([0, 0.05, 0.1, 0.2, 0.3, 0.35]);
  });
});

describe("§5.1 yield or resist", () => {
  it("is winProb − 0.15, clamped to [0.05, 0.90]", () => {
    expect(robYieldChance(0.5, config)).toBeCloseTo(0.35, 10);
    expect(robYieldChance(0.05, config)).toBe(0.05); // floor
    expect(robYieldChance(0.0, config)).toBe(0.05);
    expect(robYieldChance(0.95, config)).toBeCloseTo(0.8, 10);
    expect(robYieldChance(1.0, config)).toBeCloseTo(0.85, 10);
    expect(robYieldChance(2.0, config)).toBe(0.9); // ceiling
  });

  it("rises monotonically with the resolver's odds", () => {
    let prev = -1;
    for (let p = 0; p <= 1.0001; p += 0.05) {
      const chance = robYieldChance(p, config);
      expect(chance).toBeGreaterThanOrEqual(prev);
      prev = chance;
    }
  });
});

describe("§5.2/§5.3 loot and consequences", () => {
  it("rolls tier-banded cargo of ONE commodity, deterministically", () => {
    const keys = Object.keys(anchors);
    for (const tier of config.tiers) {
      for (let seed = 0; seed < 40; seed++) {
        const haul = rollRobCargo(config, tier.tier, keys, seededRng(seed))!;
        expect(keys).toContain(haul.commodity);
        expect(haul.units).toBeGreaterThanOrEqual(tier.lootUnits[0]);
        expect(haul.units).toBeLessThanOrEqual(tier.lootUnits[1]);
      }
    }
    expect(rollRobCargo(config, 2, [], seededRng(1))).toBeNull();
  });

  it("prices the whole §5.3 ledger off the tier", () => {
    const out = robConsequences(config, { tier: 3, region: "fed_space", named: false });
    expect(out).toEqual({
      alignmentDelta: -10,
      pirateStandingGain: 15,
      guildStandingLoss: 25,
      heatIncrement: 1,
      xp: 45,
    });
  });

  it("only draws Federation heat in the lanes — the deep is lawless", () => {
    expect(REGIONS.filter((r) => robberyDrawsHeat(config, r))).toEqual(["fed_core", "fed_space", "inner"]);
    expect(robConsequences(config, { tier: 1, region: "outer_rim", named: false }).heatIncrement).toBe(0);
    expect(robConsequences(config, { tier: 1, region: "outer_rim", named: true }).heatIncrement).toBe(0);
  });

  it("§6 doubles the heat for a merchant prince", () => {
    expect(robConsequences(config, { tier: 4, region: "inner", named: true }).heatIncrement).toBe(2);
    expect(robConsequences(config, { tier: 4, region: "inner", named: false }).heatIncrement).toBe(1);
  });
});

describe("§8.10 config validation fails closed", () => {
  const clone = (): TraderInteractionsConfig => structuredClone(DEFAULT_TRADER_INTERACTIONS_CONFIG);

  it("accepts the shipped defaults", () => {
    expect(validateTraderInteractionsConfig(DEFAULT_TRADER_INTERACTIONS_CONFIG)).toEqual([]);
  });

  it("rejects an unknown region key (the v1 killer)", () => {
    const bad = clone();
    (bad.contraband.carryChanceByRegion as Record<string, number>).deep_space = 0.5;
    expect(validateTraderInteractionsConfig(bad).join()).toContain("unknown region key deep_space");
  });

  it("rejects a missing region", () => {
    const bad = clone();
    delete (bad.contraband.carryChanceByRegion as Record<string, number>).middle;
    expect(validateTraderInteractionsConfig(bad).join()).toContain("missing region middle");
  });

  it("rejects out-of-range chances and an inverted markup", () => {
    const chance = clone();
    chance.contraband.carryChanceByRegion.outer = 1.5;
    expect(validateTraderInteractionsConfig(chance).join()).toContain("chance must be in [0,1]");

    const markup = clone();
    markup.buyMarkup = 0.9;
    expect(validateTraderInteractionsConfig(markup).join()).toContain("buyMarkup must be > 1");

    const discount = clone();
    discount.sellDiscount = 1.2;
    expect(validateTraderInteractionsConfig(discount).join()).toContain("sellDiscount must be in (0, 1)");
  });

  it("rejects a non-positive transaction cap and a positive alignment delta", () => {
    const cap = clone();
    cap.maxTransactionsPerNpc = 0;
    expect(validateTraderInteractionsConfig(cap).join()).toContain("maxTransactionsPerNpc");

    const paid = clone();
    paid.rob.alignmentDelta = 5;
    expect(validateTraderInteractionsConfig(paid).join()).toContain("piracy never pays alignment");
  });
});
