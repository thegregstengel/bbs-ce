/**
 * Epic ships — "commissioned for the impossible" (2026-07-15). Six grant-only
 * reward hulls: catalog invariants (never stocked, cost 0), each NEW ability
 * type at its ONE consumption site, and the epic goal ladders (compound
 * requirements incl. the per-galaxy exploration fraction + zero-bust rule).
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EPIC_GOALS,
  DEFAULT_GOALS_CATALOG,
  DEFAULT_LIMPET_CONFIG,
  DEFAULT_SHIP_CATALOG,
  DEFAULT_SMUGGLING_CONFIG,
  EPIC_HULLS,
  abilityHoldBonus,
  abilityValueOf,
  canPurchaseShip,
  epicGoalStatus,
  epicFamilyOf,
  epicRequirementStatus,
  hiddenContrabandVolume,
  hullStockedAt,
  saleDetectionChance,
  saleDetected,
  limpetLatchExpiry,
  mapAbility,
  seesThroughCloaks,
  sensorScanBonus,
  validateGoalsCatalog,
  validateShipCatalog,
  wavesThroughPatrols,
  type EpicEvalContext,
  type ShipClassRow,
} from "../index.js";

const byKey = Object.fromEntries(DEFAULT_SHIP_CATALOG.classes.map((c) => [c.key, c]));
const epic = (key: string): ShipClassRow => byKey[key]!;

describe("epic hull catalog invariants", () => {
  it("ships the six epic hulls in the default catalog, all valid", () => {
    expect(EPIC_HULLS.map((h) => h.key)).toEqual([
      "fss_writ_of_the_council",
      "crimson_covenant",
      "golden_ledger",
      "cartographers_dream",
      "phantom_manifest",
      "the_warrant",
    ]);
    expect(validateShipCatalog(DEFAULT_SHIP_CATALOG)).toEqual([]);
  });

  it("epic hulls are NEVER stocked — not even by v1-shape whole-faction entries", () => {
    for (const hull of EPIC_HULLS) {
      for (const entry of Object.values(DEFAULT_SHIP_CATALOG.soldAt)) {
        expect(hullStockedAt(entry, hull)).toBe(false);
      }
      // v1 stored catalogs stock whole factions by string — still excluded.
      expect(hullStockedAt("Federation", hull)).toBe(false);
      expect(hullStockedAt("Pirate", hull)).toBe(false);
    }
    // Sanity: the guard is epic-specific (a regular fed patrol hull IS stocked).
    expect(hullStockedAt(DEFAULT_SHIP_CATALOG.soldAt.stardock!, byKey.sector_warden!)).toBe(true);
  });

  it("epic hulls cost 0, gate on nothing but the ladder, and are unbuyable", () => {
    for (const hull of EPIC_HULLS) {
      expect(hull.cost).toBe(0);
      expect(hull.xpRequired).toBe(0);
      expect(hull.epic).toBe(true);
      const gate = canPurchaseShip(hull, { xp: 10_000_000, faction: hull.faction }, true);
      expect(gate).toMatchObject({ ok: false, reason: "NOT_SOLD" });
    }
  });

  it("the validator REJECTS a priced or stocked epic hull", () => {
    const priced = { ...epic("golden_ledger"), cost: 250_000, xpRequired: 60_000 };
    const errors = validateShipCatalog({ ...DEFAULT_SHIP_CATALOG, classes: [...DEFAULT_SHIP_CATALOG.classes.filter((c) => c.key !== "golden_ledger"), priced] });
    expect(errors.some((e) => e.includes("golden_ledger") && e.includes("cost 0"))).toBe(true);
    expect(errors.some((e) => e.includes("golden_ledger") && e.includes("xpRequired 0"))).toBe(true);
  });

  it("The Golden Ledger has the biggest holds of any T5-class hull, and the biggest holds signature", () => {
    const ledger = epic("golden_ledger");
    for (const c of DEFAULT_SHIP_CATALOG.classes) {
      if (epicFamilyOf(c) === "golden_ledger") continue;
      // W3 #379: the T6/T7 super-capitals sit above every T5-class hull.
      expect(abilityValueOf(ledger, "cargo_capacity_bonus")).toBeGreaterThan(abilityValueOf(c, "cargo_capacity_bonus"));
      if (c.tier > 5) continue;
      expect(ledger.baseStats.holds).toBeGreaterThan(c.baseStats.holds);
    }
    expect(abilityHoldBonus(ledger)).toBe(Math.floor(360 * 0.2)); // 72 extra effective holds
  });
});

describe("epic ability wiring — one consumption site each", () => {
  it("council_writ: waves through patrols AND counts as the patrol sensor edge", () => {
    expect(wavesThroughPatrols(epic("fss_writ_of_the_council"))).toBe(true);
    expect(wavesThroughPatrols(byKey.sector_warden)).toBe(false); // sensor_edge alone is not a transponder
    expect(wavesThroughPatrols(null)).toBe(false);
    // Cloak reveal: +2 effective StarNav (#383), exactly the sensor_edge convention.
    expect(seesThroughCloaks(2, epic("fss_writ_of_the_council"))).toBe(true);
    expect(seesThroughCloaks(1, epic("fss_writ_of_the_council"))).toBe(false);
    // Resolver: the Writ counters stealth AND defends at +10% (#383).
    expect(mapAbility(epic("fss_writ_of_the_council").specialAbility)).toEqual({ type: "council_writ", value: 0.1 });
  });

  it("sensor_mastery: sees through cloaks at ANY StarNav + one deeper passive sweep — and nothing else", () => {
    const dream = epic("cartographers_dream");
    expect(seesThroughCloaks(0, dream)).toBe(true);
    expect(sensorScanBonus(dream)).toBe(1);
    expect(sensorScanBonus(byKey.sector_warden)).toBe(0);
    expect(sensorScanBonus(null)).toBe(0);
    // Deliberately NOT a combat stealth counter (wired narrowly).
    expect(mapAbility(dream.specialAbility)).toBeUndefined();
  });

  it("warrant_tracking: limpets latched from a Warrant planter never expire; everyone else gets the config window", () => {
    const at = new Date("2026-07-15T00:00:00Z");
    expect(limpetLatchExpiry(epic("the_warrant"), at, DEFAULT_LIMPET_CONFIG)).toBeNull();
    const normal = limpetLatchExpiry(byKey.frontier_scout, at, DEFAULT_LIMPET_CONFIG);
    expect(normal).toEqual(new Date(at.getTime() + DEFAULT_LIMPET_CONFIG.attachedExpiryHours * 3_600_000));
    expect(limpetLatchExpiry(null, at, DEFAULT_LIMPET_CONFIG)).not.toBeNull();
    expect(mapAbility(epic("the_warrant").specialAbility)).toBeUndefined();
  });

  it("phantom_manifest: 60% hidden compartments stack on the pirate smuggling-line allowance — beyond any catalog hull", () => {
    const phantom = epic("phantom_manifest");
    const holds = 320;
    const base = Math.floor(holds * DEFAULT_SMUGGLING_CONFIG.pirateHullCapacityPct);
    expect(hiddenContrabandVolume(phantom, holds, DEFAULT_SMUGGLING_CONFIG)).toBe(base + Math.floor(holds * 0.6));
    // Strictly above the deepest purchasable smuggler (marauder_fortune 0.25).
    expect(abilityValueOf(phantom, "hidden_compartments")).toBeGreaterThan(
      abilityValueOf(byKey.marauder_fortune, "hidden_compartments")
    );
  });

  it("hidden_compartments scale sale-time detection by (1 − value); the pirate-hull baseline and other hulls don't (ruling 2026-09-29)", () => {
    const phantom = epic("phantom_manifest");
    const cfg = DEFAULT_SMUGGLING_CONFIG;
    expect(saleDetectionChance(cfg, "fed_core", phantom)).toBeCloseTo(0.22 * 0.4);
    expect(saleDetectionChance(cfg, "fed_space", phantom)).toBeCloseTo(0.18 * 0.4);
    expect(saleDetectionChance(cfg, "fed_core", byKey.marauder_fortune)).toBeCloseTo(0.22 * 0.75);
    // No compartments → the uncounterable regional rate, pirate line included.
    expect(saleDetectionChance(cfg, "fed_core", byKey.shadow_runner)).toBe(0.22);
    expect(saleDetectionChance(cfg, "fed_core", epic("golden_ledger"))).toBe(0.22);
    expect(saleDetectionChance(cfg, "fed_core", null)).toBe(0.22);
    // The roll reads the same chance.
    expect(saleDetected(() => 0.1, cfg, "fed_core", phantom)).toBe(false);
    expect(saleDetected(() => 0.1, cfg, "fed_core", byKey.shadow_runner)).toBe(true);
    // Clamped: a mis-pasted value > 1 can't make detection negative.
    const overpasted = { specialAbility: { type: "hidden_compartments" as const, value: 1.5, description: "" } };
    expect(saleDetectionChance(cfg, "fed_core", overpasted)).toBe(0);
  });

  it("crimson_covenant: +25% raid loot (the existing raid_loot_bonus read path) and the pirate +10 escape convention", () => {
    const covenant = epic("crimson_covenant");
    expect(abilityValueOf(covenant, "raid_loot_bonus")).toBe(0.25);
    expect(covenant.escape).toBeCloseTo(byKey.pirate_juggernaut!.escape + 0.1); // raider T5 0.4 → 0.5
  });
});

describe("epic goal ladders", () => {
  const ctx = (over: Partial<EpicEvalContext> = {}): EpicEvalContext => ({
    stats: {},
    standing: {},
    sectorCount: 500,
    ...over,
  });

  it("the default catalog (with epic ladders) validates, and every ladder names a real epic hull", () => {
    expect(validateGoalsCatalog(DEFAULT_GOALS_CATALOG)).toEqual([]);
    for (const goal of DEFAULT_EPIC_GOALS) {
      const hull = byKey[goal.shipClassKey];
      expect(hull, `epic goal ${goal.id} names ${goal.shipClassKey}`).toBeDefined();
      expect(hull!.epic).toBe(true);
    }
  });

  it("exploration threshold computes per-galaxy: ceil(0.8 × sectorCount)", () => {
    const req = { kind: "exploredFraction" as const, fraction: 0.8, label: "Explore 80%" };
    expect(epicRequirementStatus(req, ctx({ sectorCount: 500, stats: { sectorsExplored: 399 } }))).toMatchObject({
      target: 400,
      current: 399,
      met: false,
    });
    expect(epicRequirementStatus(req, ctx({ sectorCount: 500, stats: { sectorsExplored: 400 } })).met).toBe(true);
    expect(epicRequirementStatus(req, ctx({ sectorCount: 501, stats: { sectorsExplored: 400 } }))).toMatchObject({
      target: 401, // ceil(400.8)
      met: false,
    });
    // Degenerate galaxies never divide by zero.
    expect(epicRequirementStatus(req, ctx({ sectorCount: 0, stats: { sectorsExplored: 1 } })).target).toBe(1);
  });

  it("the zero-bust condition: any recorded bust kills the Phantom Manifest ladder", () => {
    const smuggling = DEFAULT_EPIC_GOALS.find((g) => g.id === "epic-smuggling")!;
    const clean = epicGoalStatus(smuggling, ctx({ stats: { contrabandSold: 7_500 } }));
    expect(clean.completed).toBe(true);
    const busted = epicGoalStatus(smuggling, ctx({ stats: { contrabandSold: 999_999, contrabandBusts: 1 } }));
    expect(busted.completed).toBe(false);
    expect(busted.requirements.find((r) => r.target === 0)!.met).toBe(false);
  });

  it("compound requirements: ALL floors must hold at once (stats AND standing)", () => {
    const merchant = DEFAULT_EPIC_GOALS.find((g) => g.id === "epic-merchant-empire")!;
    expect(epicGoalStatus(merchant, ctx({ stats: { tradesCompleted: 4_000 }, standing: { guild: 2_999 } })).completed).toBe(false);
    expect(epicGoalStatus(merchant, ctx({ stats: { tradesCompleted: 4_000 }, standing: { guild: 3_000 } })).completed).toBe(true);
    const federation = DEFAULT_EPIC_GOALS.find((g) => g.id === "epic-federation-service")!;
    expect(
      epicGoalStatus(federation, ctx({ stats: { federationClaimsRedeemed: 50 }, standing: { federation: 2_500 } })).completed
    ).toBe(true);
    expect(
      epicGoalStatus(federation, ctx({ stats: { federationClaimsRedeemed: 49 }, standing: { federation: 9_999 } })).completed
    ).toBe(false);
  });

  it("the goals validator rejects malformed epic ladders", () => {
    const bad = {
      goals: DEFAULT_GOALS_CATALOG.goals,
      epicGoals: [
        { id: "trade-legs", title: "Dup", description: "", category: "trade" as const, shipClassKey: "golden_ledger", requirements: [{ kind: "stat" as const, stat: "x", min: 1, label: "x" }] },
        { id: "bad-fraction", title: "Bad", description: "", category: "exploration" as const, shipClassKey: "cartographers_dream", requirements: [{ kind: "exploredFraction" as const, fraction: 1.5, label: "x" }] },
        { id: "no-reqs", title: "Empty", description: "", category: "combat" as const, shipClassKey: "the_warrant", requirements: [] },
      ],
    };
    const errors = validateGoalsCatalog(bad);
    expect(errors.some((e) => e.includes("duplicate") && e.includes("trade-legs"))).toBe(true);
    expect(errors.some((e) => e.includes("bad-fraction"))).toBe(true);
    expect(errors.some((e) => e.includes("no-reqs"))).toBe(true);
  });
});
