import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHIP_CATALOG,
  LEGACY_HULL_ECONOMY_CONFIG,
  NEXT_SEASON_HULL_ECONOMY_CONFIG,
  TIER_CREDIT_CAPS,
  buildPlayerParticipant,
  mergeStoredHullEconomyConfig,
  normalizeTech,
  pvpCreditCapFor,
  quoteHullSwap,
  rungCatalogValue,
  upgradeLadder,
  validateHullEconomyConfig,
} from "../index.js";

const classOf = (key: string) => DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === key)!;

describe("#395 PvP loot caps", () => {
  it("legacy (no stored rule) is the v1 table — T6/T7 clamp to T5's cap, bit-identical to roleFor", () => {
    for (let tier = 1; tier <= 7; tier++) {
      expect(pvpCreditCapFor(LEGACY_HULL_ECONOMY_CONFIG, tier)).toBe(TIER_CREDIT_CAPS[Math.min(tier, 5) - 1]);
      const shipClass = DEFAULT_SHIP_CATALOG.classes.find((c) => c.tier === tier && c.cost > 0 && !c.epic)!;
      const p = buildPlayerParticipant({
        playerId: "p",
        alignmentScore: 0,
        xp: 0,
        region: "middle",
        shipClass,
        ship: { fighters: 1, shields: 1, torps: 0, hull: 1 },
        credits: 0,
        cargo: {},
      });
      expect(p.role.creditCap).toBe(pvpCreditCapFor(LEGACY_HULL_ECONOMY_CONFIG, tier));
    }
  });

  it("next season: 10k … 500k across T1–T7, non-decreasing", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((t) => pvpCreditCapFor(NEXT_SEASON_HULL_ECONOMY_CONFIG, t))).toEqual([
      10_000, 30_000, 80_000, 150_000, 250_000, 375_000, 500_000,
    ]);
    expect(validateHullEconomyConfig(NEXT_SEASON_HULL_ECONOMY_CONFIG)).toEqual([]);
  });

  it("buildPlayerParticipant takes the pinned cap only when passed", () => {
    const p = buildPlayerParticipant({
      playerId: "p",
      alignmentScore: 0,
      xp: 0,
      region: "middle",
      shipClass: classOf("starter_scout"),
      ship: { fighters: 1, shields: 1, torps: 0, hull: 1 },
      credits: 0,
      cargo: {},
      pvpCreditCap: 10_000,
    });
    expect(p.role.creditCap).toBe(10_000);
  });

  it("validator: a partial row is legal; bad shapes are refused", () => {
    expect(validateHullEconomyConfig(mergeStoredHullEconomyConfig({}))).toEqual([]);
    expect(validateHullEconomyConfig(mergeStoredHullEconomyConfig({ tradeInRungRefundRate: 0.5 }))).toEqual([]);
    expect(validateHullEconomyConfig({ pvpCreditCapsByTier: [1, 2, 3] }).length).toBeGreaterThan(0);
    expect(validateHullEconomyConfig({ pvpCreditCapsByTier: [10, 9, 9, 9, 9, 9, 9] }).length).toBeGreaterThan(0);
    expect(validateHullEconomyConfig({ tradeInRungRefundRate: 1.5 }).length).toBeGreaterThan(0);
  });
});

describe("#396 rung refund in the hull-swap quote", () => {
  const old = { shipClass: classOf("tristar_hauler"), tech: normalizeTech({ holdTier: 2, shieldTier: 1 }) };
  const base = {
    catalog: DEFAULT_SHIP_CATALOG,
    newClass: classOf("vanguard_trader"),
    sticker: 100_000,
    serviceMultiplier: 1,
    old,
    cargoVolume: 0,
  };
  const value =
    upgradeLadder(old.shipClass, "holds")[0]!.cost + upgradeLadder(old.shipClass, "holds")[1]!.cost + upgradeLadder(old.shipClass, "shields")[0]!.cost;

  it("rungCatalogValue sums the undiscounted ladder prices of bought rungs", () => {
    expect(rungCatalogValue(old.shipClass, old.tech)).toBe(value);
    expect(rungCatalogValue(old.shipClass, normalizeTech({}))).toBe(0);
  });

  it("no rate (legacy): zero refund, netCost exactly as before", () => {
    const q = quoteHullSwap({ ...base, keepOldHull: false });
    expect(q).toMatchObject({ rungRefund: 0, rungRefundValue: 0 });
    expect(q.netCost).toBe(q.sticker - q.tradeInCredit + q.refitFee);
  });

  it("rate 0.5: traded in refunds half, kept refunds nothing (value still shown)", () => {
    const traded = quoteHullSwap({ ...base, keepOldHull: false, rungRefundRate: 0.5 });
    expect(traded.rungRefund).toBe(Math.floor(value * 0.5));
    expect(traded.netCost).toBe(traded.sticker - traded.tradeInCredit - traded.rungRefund + traded.refitFee);
    const kept = quoteHullSwap({ ...base, keepOldHull: true, rungRefundRate: 0.5 });
    expect(kept).toMatchObject({ rungRefund: 0, rungRefundValue: Math.floor(value * 0.5), netCost: 100_000 });
  });
});
