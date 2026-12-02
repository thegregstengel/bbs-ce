/**
 * #380 luxury catalog + #381 cloak tiers — the pure halves: catalog merge /
 * validation, the Legend gate adapter, the second-slot stacking, and the
 * cloak-tier expiry truth.
 */
import { describe, expect, it } from "vitest";
import {
  CREDIT_FLOW_CATEGORIES,
  DEFAULT_ITEMS_CATALOG,
  DEFAULT_LUXURY_CATALOG,
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_SHIP_CLOAK_HOURS,
  LUXURY_ITEM_KEYS,
  legendUnlockFor,
  luxuryMinLegend,
  SHIP_CLOAK_ITEM_KEY,
  SHIP_CLOAK_TIER_ITEMS,
  STARNAV_CLOAK_REVEAL_LEVEL,
  cloakExpiry,
  effectiveHoldsOf,
  isShipCloakItem,
  luxuryExpiry,
  luxuryLegendDenial,
  maxStatsFor,
  mergeStoredItemsCatalog,
  mergeStoredLuxuryCatalog,
  moduleCopies,
  normalizeTech,
  paragonXpStepOf,
  seesThroughCloaks,
  techHoldBonus,
  techShieldBonus,
  validateItemsCatalog,
  validateLuxuryCatalog,
  xpForLevel,
  type ItemsCatalog,
} from "../index.js";

describe("#380 luxury catalog config", () => {
  it("ships the default catalog: all four items, prices in band, module slot is the Legend-20 top item", () => {
    expect(validateLuxuryCatalog(DEFAULT_LUXURY_CATALOG)).toEqual([]);
    const { items } = DEFAULT_LUXURY_CATALOG;
    expect(Object.keys(items).sort()).toEqual([...LUXURY_ITEM_KEYS].sort());
    expect(items.full_hold_cloak).toMatchObject({ price: 25_000_000, vendor: "blackmarket", durationHours: 24, top: false });
    expect(items.forged_credentials).toMatchObject({ price: 50_000_000, vendor: "blackmarket", durationHours: 168, top: false });
    expect(items.module_slot).toMatchObject({ price: 100_000_000, vendor: "stardock", top: true });
    expect(items.hull_swap_bay).toMatchObject({ price: 40_000_000, vendor: "stardock", top: false });
    // The rank comes from the shared Legend unlock table (#377), not a luxury copy.
    expect(luxuryMinLegend(items.module_slot)).toBe(legendUnlockFor("luxury.top").minLegend);
    expect(luxuryMinLegend(items.module_slot)).toBe(20);
    expect(luxuryMinLegend(items.hull_swap_bay)).toBe(0);
  });

  it("defaults-fallback: no stored row and partial rows merge item-by-item", () => {
    expect(mergeStoredLuxuryCatalog(null)).toEqual(DEFAULT_LUXURY_CATALOG);
    const merged = mergeStoredLuxuryCatalog({ items: { full_hold_cloak: { price: 30_000_000 } } } as never);
    expect(merged.items.full_hold_cloak.price).toBe(30_000_000);
    expect(merged.items.full_hold_cloak.durationHours).toBe(24);
    expect(merged.items.module_slot).toEqual(DEFAULT_LUXURY_CATALOG.items.module_slot);
    expect(validateLuxuryCatalog(merged)).toEqual([]);
    expect(mergeStoredLuxuryCatalog({ enabled: false }).enabled).toBe(false);
  });

  it("rejects broken pastes", () => {
    const bad = mergeStoredLuxuryCatalog({ items: { module_slot: { price: 0 }, full_hold_cloak: { durationHours: 0 } } } as never);
    const errors = validateLuxuryCatalog(bad);
    expect(errors.some((e) => e.includes("module_slot"))).toBe(true);
    expect(errors.some((e) => e.includes("full_hold_cloak"))).toBe(true);
    expect(validateLuxuryCatalog(mergeStoredLuxuryCatalog({ items: { hull_swap_bay: { vendor: "tavern" } } } as never)).length).toBe(1);
  });

  it("every purchase is a credit SINK in the one ledger vocabulary", () => {
    expect(CREDIT_FLOW_CATEGORIES.luxury_purchase.kind).toBe("sink");
  });

  it("timed items expire durationHours after purchase", () => {
    const now = new Date("2026-11-04T00:00:00Z");
    expect(luxuryExpiry(DEFAULT_LUXURY_CATALOG.items.forged_credentials, now).toISOString()).toBe("2026-11-11T00:00:00.000Z");
  });
});

describe("#380 Legend gate — the shared luxury.top unlock (#377)", () => {
  const cfg = DEFAULT_PROGRESSION_CONFIG;
  const capXp = xpForLevel(cfg.curve.maxLevel!, cfg.curve);
  const step = paragonXpStepOf(cfg);

  it("open items never gate", () => {
    expect(luxuryLegendDenial(DEFAULT_LUXURY_CATALOG.items.full_hold_cloak, 0, cfg)).toBeNull();
  });

  it("the top item gates at Legend 20 exactly — and says where you stand", () => {
    const row = DEFAULT_LUXURY_CATALOG.items.module_slot;
    expect(luxuryLegendDenial(row, capXp + 19 * step, cfg)).toBe("Requires Legend 20 (you are Legend 19)");
    expect(luxuryLegendDenial(row, capXp + 20 * step, cfg)).toBeNull();
    expect(luxuryLegendDenial(row, 0, cfg)).toContain("Requires Legend 20");
  });
});

describe("#380 second module slot — stat modules stack once more", () => {
  it("counts a second copy only for a FITTED eligible module", () => {
    expect(moduleCopies({ cargo_compressors: true }, "cargo_compressors", "cargo_compressors")).toBe(2);
    expect(moduleCopies({ cargo_compressors: true }, "cargo_compressors", null)).toBe(1);
    expect(moduleCopies({}, "cargo_compressors", "cargo_compressors")).toBe(0); // a slot is not a module
    expect(moduleCopies({ combat_ai: true }, "combat_ai", "combat_ai")).toBe(1); // combat math stays single
  });

  it("doubles the holds / shields bonus through the one maxStats + effective-holds path", () => {
    expect(techHoldBonus(20, { cargo_compressors: true }, "cargo_compressors")).toBe(8);
    expect(techShieldBonus(100, { shield_booster: true }, "shield_booster")).toBe(30);
    expect(techShieldBonus(100, { shield_booster: true }, "cargo_compressors")).toBe(15);

    const cls = DEFAULT_SHIP_CATALOG.classes.find((c) => c.baseStats.holds >= 20 && !c.specialAbility)!;
    const one = normalizeTech({ modules: { cargo_compressors: true } });
    const two = normalizeTech({ modules: { cargo_compressors: true }, extraModule: "cargo_compressors" });
    const bonus = Math.floor(cls.baseStats.holds * 0.2);
    expect(maxStatsFor(cls, two).holds - maxStatsFor(cls, one).holds).toBe(bonus);
    expect(
      effectiveHoldsOf(cls, { holds: cls.baseStats.holds, upgrades: two }) -
        effectiveHoldsOf(cls, { holds: cls.baseStats.holds, upgrades: one })
    ).toBe(bonus);
  });

  it("normalizeTech reads the slot and defaults it to null on old rows", () => {
    expect(normalizeTech({}).extraModule).toBeNull();
    expect(normalizeTech({ extraModule: "shield_booster" }).extraModule).toBe("shield_booster");
  });
});

describe("#381 ship-cloak duration tiers", () => {
  it("ships 2h / 2.5k plus 8h / 15k and 24h / 60k — all blackmarket", () => {
    const byKey = new Map(DEFAULT_ITEMS_CATALOG.items.map((i) => [i.key, i]));
    expect(byKey.get(SHIP_CLOAK_ITEM_KEY)).toMatchObject({ price: 2_500 });
    expect(DEFAULT_ITEMS_CATALOG.shipCloakHours).toBe(2);
    expect(byKey.get("ship_cloaking_device_8h")).toMatchObject({ price: 15_000, cloakHours: 8, requiresService: "blackmarket" });
    expect(byKey.get("ship_cloaking_device_24h")).toMatchObject({ price: 60_000, cloakHours: 24, requiresService: "blackmarket" });
    expect(validateItemsCatalog(DEFAULT_ITEMS_CATALOG)).toEqual([]);
  });

  it("one expiry truth: tier hours, else the season's shipCloakHours", () => {
    const now = new Date("2026-11-04T00:00:00Z");
    const tier8 = SHIP_CLOAK_TIER_ITEMS[0]!;
    expect(cloakExpiry(now, { shipCloakHours: 3 }, tier8).getTime() - now.getTime()).toBe(8 * 3600_000);
    expect(cloakExpiry(now, { shipCloakHours: 3 }).getTime() - now.getTime()).toBe(3 * 3600_000);
    expect(cloakExpiry(now, null).getTime() - now.getTime()).toBe(DEFAULT_SHIP_CLOAK_HOURS * 3600_000);
  });

  it("stored pre-#381 catalogs (prod) get the tiers appended; stored tiers win", () => {
    const stored: ItemsCatalog = {
      items: DEFAULT_ITEMS_CATALOG.items.filter((i) => !i.cloakHours),
      shipCloakHours: 2,
    };
    const merged = mergeStoredItemsCatalog(stored);
    expect(merged.items.filter((i) => i.cloakHours).map((i) => i.key)).toEqual(SHIP_CLOAK_TIER_ITEMS.map((t) => t.key));
    expect(validateItemsCatalog(merged)).toEqual([]);
    const tuned = mergeStoredItemsCatalog({ ...merged, items: merged.items.map((i) => (i.cloakHours === 8 ? { ...i, price: 20_000 } : i)) });
    expect(tuned.items.find((i) => i.cloakHours === 8)!.price).toBe(20_000);
    expect(tuned.items.length).toBe(merged.items.length);
    expect(validateItemsCatalog(mergeStoredItemsCatalog({ ...stored, items: [{ ...SHIP_CLOAK_TIER_ITEMS[0]!, cloakHours: 0 }] }))).not.toEqual([]);
  });

  it("isShipCloakItem: base + tiers only; StarNav 4 reveals every tier (cloak state is tier-blind)", () => {
    expect(isShipCloakItem({ key: SHIP_CLOAK_ITEM_KEY })).toBe(true);
    expect(isShipCloakItem(SHIP_CLOAK_TIER_ITEMS[1]!)).toBe(true);
    expect(isShipCloakItem({ key: "goods_cloaking_device" })).toBe(false);
    // The reveal reads StarNav only — no tier argument exists to dodge it.
    expect(seesThroughCloaks(STARNAV_CLOAK_REVEAL_LEVEL)).toBe(true);
    expect(seesThroughCloaks(STARNAV_CLOAK_REVEAL_LEVEL - 1)).toBe(false);
  });
});
