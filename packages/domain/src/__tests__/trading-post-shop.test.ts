/**
 * Trading-post shop pricing — the guard that lets a post undercut ports
 * WITHOUT becoming a credit printer.
 *
 * The invariant that matters: buying a unit at a post and immediately
 * selling it to a port in the SAME sector must always lose money, at every
 * market state and every player modifier. Anything less and the pair is a
 * zero-travel, zero-turn loop.
 */
import { describe, it, expect } from "vitest";
import {
  DEFAULT_TRADING_POST_SHOP_CONFIG,
  tradingPostShopConfig,
  tradingPostUnitPrice,
  validatePlanetConfig,
  DEFAULT_PLANET_CONFIG,
} from "../planets.js";
import { sellPrice, buyPrice, DEFAULT_MARKET_TUNING } from "../market.js";
import { tradingPostAnchor } from "../market-catalog.js";
import { DEFAULT_MARKET_CATALOG } from "../market-catalog-defaults.js";

const config = DEFAULT_TRADING_POST_SHOP_CONFIG;

describe("tradingPostUnitPrice", () => {
  it("uses the anchor factor when no port shares the sector", () => {
    expect(tradingPostUnitPrice({ anchorBuy: 100, bestLocalPortSellPrice: null, config })).toBe(90);
  });

  it("floors above a co-located port's payout, so the flip always loses", () => {
    // Port at baseline pays 90 for this good.
    expect(tradingPostUnitPrice({ anchorBuy: 100, bestLocalPortSellPrice: 90, config })).toBe(92);
  });

  it("rises with a starving local port instead of handing it over cheap", () => {
    // Drained port pays 115 and charges 128 — the post must clear 115.
    expect(tradingPostUnitPrice({ anchorBuy: 100, bestLocalPortSellPrice: 115, config })).toBe(118);
  });

  it("never returns less than one credit", () => {
    expect(tradingPostUnitPrice({ anchorBuy: 0, bestLocalPortSellPrice: null, config })).toBe(1);
  });
});

describe("THE invariant: no same-sector flip, at any market state", () => {
  const anchors = [1, 7, 25, 100, 640, 5_000];
  const maxStock = 1_000;
  const baseline = 500;

  it("post price always exceeds what a co-located port pays, across the whole stock curve", () => {
    for (const anchor of anchors) {
      for (let stock = 0; stock <= maxStock; stock += 50) {
        // Best case FOR THE PLAYER: sell multiplier can never exceed 1
        // (portPriceModifiers returns 1, or 1/alignmentBuy < 1 when hostile),
        // and zero selling pressure.
        const portPays = sellPrice(anchor, stock, baseline, maxStock, 0, DEFAULT_MARKET_TUNING);
        const postCharges = tradingPostUnitPrice({ anchorBuy: anchor, bestLocalPortSellPrice: portPays, config });
        expect(postCharges).toBeGreaterThan(portPays);
      }
    }
  });

  it("undercuts the co-located port whenever that port is at or below baseline stock", () => {
    // The point of the feature. Scarce→baseline is the normal case and the
    // one a buyer cares about: the post is the cheaper shelf.
    for (const anchor of [100, 640, 5_000]) {
      for (let stock = 0; stock <= baseline; stock += 50) {
        const portPays = sellPrice(anchor, stock, baseline, maxStock, 0, DEFAULT_MARKET_TUNING);
        const portCharges = buyPrice(anchor, stock, baseline, maxStock, 0, DEFAULT_MARKET_TUNING);
        const postCharges = tradingPostUnitPrice({ anchorBuy: anchor, bestLocalPortSellPrice: portPays, config });
        expect(postCharges).toBeLessThan(portCharges);
      }
    }
  });

  it("lets a GLUTTED port beat the post on price — which is correct, not a bug", () => {
    // A port drowning in a commodity dumps it below the post's anchor-based
    // rate. The post is a fixed-rate shelf, not a price-matching one; if it
    // chased a glut down it would be selling under what that same port pays,
    // which is the flip again. Being second-cheapest here is the safe answer.
    const glutted = maxStock;
    const portPays = sellPrice(100, glutted, baseline, maxStock, 0, DEFAULT_MARKET_TUNING);
    const portCharges = buyPrice(100, glutted, baseline, maxStock, 0, DEFAULT_MARKET_TUNING);
    const postCharges = tradingPostUnitPrice({ anchorBuy: 100, bestLocalPortSellPrice: portPays, config });
    expect(portCharges).toBeLessThan(postCharges);
    expect(postCharges).toBeGreaterThan(portPays); // the invariant still holds
  });

  it("a negative margin would break it — which is why the validator rejects one", () => {
    const bad = { ...config, localFloorMargin: -0.5 };
    const portPays = sellPrice(100, 0, baseline, maxStock, 0, DEFAULT_MARKET_TUNING);
    expect(tradingPostUnitPrice({ anchorBuy: 100, bestLocalPortSellPrice: portPays, config: bad })).toBeLessThan(portPays);
    expect(validatePlanetConfig({ ...DEFAULT_PLANET_CONFIG, tradingPostShop: bad })).toContain(
      "planet_config: tradingPostShop.localFloorMargin must be a number >= 0"
    );
  });
});

describe("THE anchor: laundering port-bought cargo through a post must lose", () => {
  const catalog = DEFAULT_MARKET_CATALOG;

  it("never anchors on a buy-only row — those are premiums, not sale prices", () => {
    for (const commodity of catalog.commodities) {
      const anchor = tradingPostAnchor(catalog, commodity.key);
      const sellers = catalog.archetypes.filter((a) => a.commodities[commodity.key]?.sells);
      expect(sellers.length, `${commodity.key} has no seller`).toBeGreaterThan(0);
      // It is the cheapest SELLER, and strictly below the global max, which is
      // always a `sells:false` premium (agri equipment 850, mining organics 240).
      const globalMax = Math.max(...catalog.archetypes.map((a) => a.commodities[commodity.key]?.anchorBuy ?? 0));
      const cheapestSeller = Math.min(...sellers.map((a) => a.commodities[commodity.key]!.anchorBuy));
      // The market FLOOR: cheapest seller, swung all the way down.
      expect(anchor).toBe(Math.floor(cheapestSeller * (1 - DEFAULT_MARKET_TUNING.swingMax)));
      expect(anchor).toBeLessThan(globalMax);
    }
  });

  it("the NPC sale price is below the cheapest price the good can be BOUGHT anywhere", () => {
    // This is the whole guarantee. Buy at the cheapest port in the galaxy,
    // deposit to a planet, refill a post, let the tick sell it — and you have
    // lost money on every unit. Before the fix the post paid 765 for equipment
    // that the blackmarket sells at 300.
    const { priceFactor } = DEFAULT_TRADING_POST_SHOP_CONFIG;
    for (const commodity of catalog.commodities) {
      const anchor = tradingPostAnchor(catalog, commodity.key);
      const npcPaysPerUnit = Math.floor(anchor * priceFactor);

      // Cheapest acquisition anywhere: a seller at baseline stock charges its
      // own anchor (stockDeviation 0 ⇒ buyPrice === anchorBuy).
      const cheapestBuy = Math.min(
        ...catalog.archetypes
          .filter((a) => a.commodities[commodity.key]?.sells)
          .map((a) => buyPrice(a.commodities[commodity.key]!.anchorBuy, 500, 500, 1000, 0, DEFAULT_MARKET_TUNING))
      );

      expect(npcPaysPerUnit, `${commodity.key}: post mints above the cheapest market price`).toBeLessThan(cheapestBuy);
    }
  });

  it("a scarce port cannot be undercut into an arbitrage either", () => {
    // Even at maximum scarcity a seller charges more than the post pays,
    // because scarcity only pushes the buy price UP.
    const { priceFactor } = DEFAULT_TRADING_POST_SHOP_CONFIG;
    for (const commodity of catalog.commodities) {
      const npcPays = Math.floor(tradingPostAnchor(catalog, commodity.key) * priceFactor);
      for (const a of catalog.archetypes.filter((x) => x.commodities[commodity.key]?.sells)) {
        const anchorBuy = a.commodities[commodity.key]!.anchorBuy;
        for (const stock of [0, 250, 500, 1000]) {
          expect(npcPays).toBeLessThan(buyPrice(anchorBuy, stock, 500, 1000, 0, DEFAULT_MARKET_TUNING));
        }
      }
    }
  });

  it("returns 0 for a commodity nothing sells, so callers refuse rather than invent a price", () => {
    expect(tradingPostAnchor({ archetypes: [] }, "fuel")).toBe(0);
    expect(tradingPostAnchor(catalog, "not_a_commodity")).toBe(0);
  });
});

describe("config accessor", () => {
  it("defaults in for a live galaxy whose planet_config predates the block", () => {
    expect(tradingPostShopConfig({})).toEqual(DEFAULT_TRADING_POST_SHOP_CONFIG);
  });

  it("layers a partial console paste over the defaults", () => {
    expect(tradingPostShopConfig({ tradingPostShop: { priceFactor: 0.8 } })).toEqual({
      ...DEFAULT_TRADING_POST_SHOP_CONFIG,
      priceFactor: 0.8,
    });
  });

  it("accepts the shipped defaults", () => {
    expect(validatePlanetConfig(DEFAULT_PLANET_CONFIG)).toEqual([]);
  });
});
