/** Ship catalog + upgrade math — v1 parity goldens from the 2026-07-08 source scout. */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MARKET_CATALOG,
  DEFAULT_SHIP_CATALOG,
  FED_TIER_SHIELDS,
  NEUTRAL_LINE_DISCOUNT,
  canPurchaseShip,
  driveValue,
  quoteHullSwap,
  effectiveHoldsOf,
  maxStatsFor,
  nextUpgrade,
  normalizeTech,
  repairCost,
  tradeInValue,
  transferCargo,
  upgradeLadder,
  validateShipCatalog,
  type ShipClassRow,
} from "../index.js";

const catalog = DEFAULT_SHIP_CATALOG;
const byKey = Object.fromEntries(catalog.classes.map((c) => [c.key, c]));

describe("launch catalog", () => {
  it("validates clean: 63 purchasable (9 role lines × T1–T7) + starter + 6 grant-only epics × T5–T7 (#383)", () => {
    expect(validateShipCatalog(catalog)).toEqual([]);
    expect(catalog.classes).toHaveLength(82);
    expect(catalog.classes.filter((c) => c.cost > 0)).toHaveLength(63);
    expect(catalog.classes.filter((c) => c.epic)).toHaveLength(18);
    expect(catalog.classes.filter((c) => c.epic && c.epicFamily === undefined)).toHaveLength(6);
    // Three lines of 21: neutral spine, pirate, federation (epics ride outside the lines).
    expect(catalog.classes.filter((c) => c.cost > 0 && c.faction === null)).toHaveLength(21);
    expect(catalog.classes.filter((c) => c.faction === "Pirate" && !c.epic)).toHaveLength(21);
    expect(catalog.classes.filter((c) => c.faction === "Federation" && !c.epic)).toHaveLength(21);
  });

  it("W3 #379: T6 625k / ~480 trading holds and T7 1.5M / ~720 on EVERY line (neutral −10%)", () => {
    const purchasable = catalog.classes.filter((c) => c.cost > 0);
    for (const tier of [6, 7] as const) {
      const hulls = purchasable.filter((c) => c.tier === tier);
      expect(hulls).toHaveLength(9); // every role line
      const price = tier === 6 ? 625_000 : 1_500_000;
      for (const h of hulls) expect(h.cost, h.key).toBe(h.faction === null ? Math.round(price * (1 - NEUTRAL_LINE_DISCOUNT)) : price);
      // The trading-template lines (trading / smuggling / patrol) carry the headline holds.
      for (const h of hulls.filter((c) => ["trading", "smuggling", "patrol"].includes(c.role))) {
        expect(h.baseStats.holds, h.key).toBe(tier === 6 ? 480 : 720);
      }
    }
    // Every stat on every line strictly grows T5 → T6 → T7 (top hulls feel enormous).
    for (const [faction, role] of [...new Set(purchasable.map((c) => `${c.faction}|${c.role}`))].map((k) => k.split("|"))) {
      const line = purchasable.filter((c) => String(c.faction) === faction && c.role === role).sort((a, b) => a.tier - b.tier);
      for (let i = 5; i < 7; i++) {
        for (const stat of ["holds", "shields", "fighters", "torps", "hull"] as const) {
          expect(line[i]!.baseStats[stat], `${line[i]!.key}.${stat}`).toBeGreaterThan(line[i - 1]!.baseStats[stat]);
        }
      }
    }
  });

  it("regenerates v1's exact rows (spot checks across roles/tiers/factions)", () => {
    expect(byKey.nebula_merchant).toMatchObject({
      tier: 1, cost: 4_500, xpRequired: 0, // neutral spine −10% (#367)
      baseStats: { holds: 60, shields: 150, fighters: 13, torps: 7 },
      escape: 0.3,
      baseCosts: { holds: 50, shields: 100, fighters: 200, torps: 300 },
    });
    // xpRequired is no longer pinned here: it is DERIVED from the ship_tier
    // progression gates (2026-08-15) and moves with the season's curve.
    // `ladder-reachability.test.ts` owns that assertion — it checks the level
    // the XP buys, which is the number that actually has to stay put.
    expect(byKey.federation_battleship).toMatchObject({
      tier: 5, cost: 225_000, // neutral spine −10% (#367)
      baseStats: { holds: 110, shields: 800, fighters: 172, torps: 93 },
      escape: 0.3, // War T5 drops from 0.4 (v1 quirk kept)
      specialAbility: { type: "combat_bonus", value: 0.1 },
    });
    expect(byKey.pirate_dominion).toMatchObject({
      tier: 5, escape: 0.6,
      baseStats: { holds: 200, shields: 800, fighters: 114, torps: 61 },
      specialAbility: { type: "versatility_bonus", value: 0.05 },
    });
    expect(byKey.shadow_runner!.baseStats).toEqual(byKey.nebula_merchant!.baseStats); // pirate mirrors fed
    expect(byKey.starter_scout).toMatchObject({ cost: 0, baseStats: { holds: 20, shields: 15, fighters: 0, torps: 0 } });
  });
});

describe("StarNav gate ladder validation", () => {
  const starnav = catalog.drives.starnav;
  it("rejects an xpGates ladder shorter than maxLevel", () => {
    const short = { ...catalog, drives: { ...catalog.drives, starnav: { ...starnav, xpGates: starnav.xpGates.slice(0, 3) } } };
    expect(validateShipCatalog(short)).toEqual([expect.stringContaining("drives.starnav.xpGates must carry a gate for every level")]);
  });
  it("rejects a ladderLevelGates ladder shorter than maxLevel", () => {
    const short = {
      ...catalog,
      drives: { ...catalog.drives, starnav: { ...starnav, ladderLevelGates: starnav.ladderLevelGates!.slice(0, 4) } },
    };
    expect(validateShipCatalog(short)).toEqual([
      expect.stringContaining("drives.starnav.ladderLevelGates must carry a gate for every level"),
    ]);
  });
  it("accepts a legacy catalog without ladderLevelGates", () => {
    const { ladderLevelGates: _l, ...legacy } = starnav;
    expect(validateShipCatalog({ ...catalog, drives: { ...catalog.drives, starnav: legacy } })).toEqual([]);
  });
});

describe("upgrade ladders (v1 #829 milestone system)", () => {
  it("holds ladder distributes floor remainder to early tiers and sums to floor(base×cap)", () => {
    const ladder = upgradeLadder(byKey.nebula_merchant!, "holds"); // base 60 × cap 1.0 = 60
    expect(ladder.map((t) => t.gain).reduce((a, b) => a + b)).toBe(60);
    expect(ladder.map((t) => t.cost)).toEqual([400, 800, 1500, 2500, 4000]); // 50 × [8,16,30,50,80] (#366)
  });

  it("combat rungs are flattened to [8,16,24,32,40] (#366)", () => {
    const ship = byKey.nebula_merchant!; // fighters baseCost 200
    expect(upgradeLadder(ship, "fighters").map((t) => t.cost)).toEqual([1600, 3200, 4800, 6400, 8000]);
  });

  it("#366: fully upgrading a hull never costs more than the hull three tiers up", () => {
    // The motivating bug: a maxed T1 cost 119k — more than a T4 hull. Now a
    // maxed Nebula Merchant is 81,200. Upgrading what you fly is a choice.
    const purchasable = catalog.classes.filter((c) => c.cost > 0);
    for (const c of purchasable) {
      const maxOut = (["holds", "shields", "fighters", "torps"] as const)
        .flatMap((stat) => upgradeLadder(c, stat))
        .reduce((a, t) => a + t.cost, 0);
      const target = purchasable.find((n) => n.faction === c.faction && n.role === c.role && n.tier === c.tier + 3);
      if (target) expect(maxOut, `${c.key} max-out vs ${target.key}`).toBeLessThan(target.cost);
    }
  });

  it("combat ladder cumulative-floors so tier 5 lands exactly on base×cap", () => {
    const ship = byKey.federation_battleship!; // fighters 172 × cap 2.0 = 344
    const ladder = upgradeLadder(ship, "fighters");
    expect(ladder.reduce((a, t) => a + t.gain, 0)).toBe(344);
    expect(ladder[0]).toMatchObject({ gain: Math.floor(344 * 0.3125), cost: 800 * 8 }); // 0.25/0.80 of total
  });

  it("quotes the next tier and returns null at max", () => {
    expect(nextUpgrade(byKey.nebula_merchant!, "holds", 0)?.tier).toBe(1);
    expect(nextUpgrade(byKey.nebula_merchant!, "holds", 5)).toBeNull();
  });
});

describe("purchase rules", () => {
  it("gates on XP, refuses the starter, and keeps faction locks dormant", () => {
    // Derived from the ship_tier ladder, not hardcoded: TIER_XP is generated
    // from the progression gates (2026-08-15), so pinning a literal here just
    // re-breaks every time the ladder is re-tuned per season.
    const t5Xp = byKey.federation_galleon!.xpRequired;
    expect(canPurchaseShip(byKey.federation_galleon!, { xp: t5Xp - 1, faction: null }).ok).toBe(false);
    expect(canPurchaseShip(byKey.federation_galleon!, { xp: t5Xp, faction: null }).ok).toBe(true);
    expect(canPurchaseShip(byKey.starter_scout!, { xp: 999_999, faction: null }).ok).toBe(false);
    // dormant: pirate hull purchasable by anyone until factions module flips the flag
    expect(canPurchaseShip(byKey.pirate_leviathan!, { xp: t5Xp, faction: "Federation" }).ok).toBe(true);
  });

  it("trade-in pays v1's 64%", () => {
    expect(tradeInValue(byKey.tristar_hauler!, catalog.resaleRate)).toBe(23_040); // 36k (neutral −10%, #367) × 0.64
  });
});

describe("cargo transfer on hull change (v1 #897)", () => {
  it("keeps everything when it fits, scales proportionally when it does not", () => {
    const lots = [
      { commodity: "fuel", units: 30, volumePerUnit: 1 },
      { commodity: "equipment", units: 10, volumePerUnit: 2 }, // total volume 50
    ];
    expect(transferCargo(lots, 60).lostUnits).toBe(0);
    const squeezed = transferCargo(lots, 25); // ratio 0.5
    expect(squeezed.kept).toEqual([
      { commodity: "fuel", units: 15 },
      { commodity: "equipment", units: 5 },
    ]);
    expect(squeezed.lostUnits).toBe(20);
  });
});

describe("soldAt and the shipyard port service (open item #10)", () => {
  // soldAt membership is the server's shipyard test (buy/sell/upgrade/drives/
  // hangar); the `shipyard` service is what the client draws and what restock
  // + limpet sweeps gate on. Two lists naming different ports = a shipyard
  // reachable only by hand-crafted API calls, or one the client shows that
  // the server refuses. They must name the SAME archetypes.
  it("names exactly the archetypes that run the shipyard service", () => {
    const shipyardArchetypes = DEFAULT_MARKET_CATALOG.archetypes
      .filter((a) => a.services.includes("shipyard"))
      .map((a) => a.key)
      .sort();
    expect(Object.keys(catalog.soldAt).sort()).toEqual(shipyardArchetypes);
    // The factions-spec §6 stocking rule.
    expect(shipyardArchetypes).toEqual(["merchant_exchange", "pirate_haven", "stardock"]);
  });

  it("still validates a stored catalog carrying the retired repair.perFighter/perTorp rates", () => {
    const stored = { ...catalog, repair: { ...catalog.repair, perFighter: 10, perTorp: 15 } };
    expect(validateShipCatalog(stored)).toEqual([]);
    expect(repairCost({ shields: 0, hull: 0 }, { shields: 150, hull: 80 }, stored.repair)).toBe(150 * 5 + 80 * 8);
  });
});

describe("port repair (v1 repairV1 + hull spec §7)", () => {
  it("bills shields + hull per missing unit with a 200 floor, and zero when whole", () => {
    const max = { shields: 150, hull: 80 };
    expect(repairCost({ shields: 150, hull: 80 }, max, catalog.repair)).toBe(0);
    expect(repairCost({ shields: 140, hull: 80 }, max, catalog.repair)).toBe(200); // 50 → floor
    expect(repairCost({ shields: 0, hull: 0 }, max, catalog.repair)).toBe(150 * 5 + 80 * 8);
  });

  // 2026-08-04 balance ruling: repair is damage control, not a resupply —
  // the catalog carries no munition repair rates at all (dropped 2026-10-08).
  it("never bills for missing fighters or torpedoes (restock's job)", () => {
    const max = { shields: 150, hull: 80 };
    expect(repairCost({ shields: 150, hull: 80 }, max, catalog.repair)).toBe(0);
  });

  it("hull is the priciest defensive point (8 > 5 per shield)", () => {
    expect(catalog.repair.perHull).toBeGreaterThan(catalog.repair.perShield);
  });
});

describe("factions §6 — the three-line catalog (golden mirror invariants)", () => {
  const purchasable = catalog.classes.filter((c) => c.cost > 0);
  const line = (faction: "Federation" | "Pirate" | null, role: string) =>
    purchasable.filter((c) => c.faction === faction && c.role === role).sort((a, b) => a.tier - b.tier);

  /** Federation role → its pirate counterpart (same stat archetype). */
  const MIRRORS: Array<[string, string]> = [
    ["patrol", "smuggling"],
    ["enforcer", "raider"],
    ["dreadnought", "corsair"],
  ];

  it("the neutral spine is faction-free and never locked", () => {
    for (const role of ["trading", "war", "balanced"]) {
      const hulls = line(null, role);
      expect(hulls).toHaveLength(7);
      for (const hull of hulls) {
        expect(hull.faction).toBeNull();
        expect(hull.factionLocked).toBe(false);
      }
    }
  });

  it("#367: every neutral hull sells 10% under the faction hulls of its tier", () => {
    for (const hull of purchasable.filter((c) => c.faction === null)) {
      const factionCosts = new Set(purchasable.filter((c) => c.faction !== null && c.tier === hull.tier).map((c) => c.cost));
      expect(factionCosts.size).toBe(1);
      expect(hull.cost).toBe(Math.round([...factionCosts][0]! * (1 - NEUTRAL_LINE_DISCOUNT)));
    }
  });

  it("each Federation hull mirrors its pirate counterpart — except +10% shields and the −10 escape convention", () => {
    for (const [fedRole, pirateRole] of MIRRORS) {
      const fed = line("Federation", fedRole);
      const pirate = line("Pirate", pirateRole);
      expect(fed).toHaveLength(7);
      expect(pirate).toHaveLength(7);
      for (let i = 0; i < 7; i++) {
        const f = fed[i]!;
        const p = pirate[i]!;
        // Everything mirrors EXCEPT shields, which carry the Federation +10%
        // (conflict spec §5, hull-differentiation proposal 2026-08-03).
        const { shields: fShields, ...fRest } = f.baseStats;
        const { shields: pShields, ...pRest } = p.baseStats;
        expect(fRest).toEqual(pRest);
        expect(fShields).toBe(FED_TIER_SHIELDS[i]); // = round5(pShields × 1.1)
        expect(fShields).toBe(Math.round((pShields * 1.1) / 5) * 5);
        expect(f.cost).toBe(p.cost);
        expect(f.xpRequired).toBe(p.xpRequired);
        expect(f.upgradeCaps).toEqual(p.upgradeCaps);
        expect(f.baseCosts).toEqual(p.baseCosts);
        // Pirate keeps +10 escape over the fed mirror (v1 convention preserved).
        expect(p.escape).toBeCloseTo(f.escape + 0.1);
        // T5 flagship abilities mirror in type + value; T3/T4 and T6/T7
        // carry each line's OWN signature ability and deliberately differ.
        if (f.tier === 5) {
          expect(f.specialAbility?.type ?? null).toBe(p.specialAbility?.type ?? null);
          expect(f.specialAbility?.value ?? null).toBe(p.specialAbility?.value ?? null);
        }
      }
    }
  });

  it("INVARIANT: no two purchasable hulls share an identical stat block", () => {
    // Hull-differentiation proposal §6: scope = the 63 purchasables (cost > 0
    // excludes the starter and the six epics, which may shadow line
    // templates). Deliberately blind to abilities — the invariant is that
    // the STAT BLOCK itself never duplicates.
    const seen = new Map<string, string>();
    for (const c of catalog.classes.filter((x) => x.cost > 0)) {
      const sig = JSON.stringify([
        c.baseStats.holds, c.baseStats.shields, c.baseStats.fighters,
        c.baseStats.torps, c.baseStats.hull, c.escape, c.cost,
      ]);
      expect(seen.get(sig), `${c.key} duplicates ${seen.get(sig)}`).toBeUndefined();
      seen.set(sig, c.key);
    }
    expect(seen.size).toBe(63); // 45 at launch + the 18 T6/T7 hulls (W3 #379)
  });

  it("faction lines lock at T3+ only (T1–2 sell to anyone on the right floor)", () => {
    for (const faction of ["Federation", "Pirate"] as const) {
      const hulls = purchasable.filter((c) => c.faction === faction);
      expect(hulls).toHaveLength(21);
      for (const hull of hulls) {
        expect(hull.factionLocked).toBe(hull.tier >= 3);
      }
    }
  });

  it("T3+ faction hulls reject wrong-side and neutral buyers server-side (canPurchaseShip)", () => {
    const fedT3 = line("Federation", "enforcer")[2]!;
    const rich = { xp: 10_000_000 };
    expect(canPurchaseShip(fedT3, { ...rich, faction: "Federation" }, true).ok).toBe(true);
    expect(canPurchaseShip(fedT3, { ...rich, faction: "Pirate" }, true).ok).toBe(false);
    expect(canPurchaseShip(fedT3, { ...rich, faction: null }, true).ok).toBe(false);
    // T1–2 faction hulls: anyone with the XP may buy.
    const fedT2 = line("Federation", "enforcer")[1]!;
    expect(canPurchaseShip(fedT2, { ...rich, faction: null }, true).ok).toBe(true);
    // Neutral spine: always open.
    const neutralT5 = line(null, "war")[4]!;
    expect(canPurchaseShip(neutralT5, { ...rich, faction: "Pirate" }, true).ok).toBe(true);
  });
});

describe("signature abilities per hull line (T3+, 2026-07-15)", () => {
  const abilityOf = (key: string) => byKey[key]?.specialAbility ?? null;

  it("every line carries its signature at T3 (modest) and T4 (stronger)", () => {
    // Neutral spine.
    expect(abilityOf("tristar_hauler")).toMatchObject({ type: "cargo_capacity_bonus", value: 0.05 });
    expect(abilityOf("vanguard_trader")).toMatchObject({ type: "cargo_capacity_bonus", value: 0.08 });
    expect(abilityOf("battle_cruiser")).toMatchObject({ type: "combat_bonus", value: 0.04 });
    expect(abilityOf("enforcer_dreadnought")).toMatchObject({ type: "combat_bonus", value: 0.07 });
    expect(abilityOf("vanguard_ranger")).toMatchObject({ type: "versatility_bonus", value: 0.02 });
    expect(abilityOf("horizon_cruiser")).toMatchObject({ type: "versatility_bonus", value: 0.03 });
    // Pirate line.
    expect(abilityOf("plunder_barge")).toMatchObject({ type: "hidden_compartments", value: 0.15 });
    expect(abilityOf("marauder_fortune")).toMatchObject({ type: "hidden_compartments", value: 0.25 });
    expect(abilityOf("warlord")).toMatchObject({ type: "raid_loot_bonus", value: 0.1 });
    expect(abilityOf("blood_talon")).toMatchObject({ type: "raid_loot_bonus", value: 0.15 });
    expect(abilityOf("blackheart")).toMatchObject({ type: "retreat_chance_bonus", value: 0.05 });
    expect(abilityOf("crimson_eclipse")).toMatchObject({ type: "retreat_chance_bonus", value: 0.08 });
    // Federation line.
    expect(abilityOf("sector_warden")).toMatchObject({ type: "sensor_edge" });
    expect(abilityOf("starlane_guardian")).toMatchObject({ type: "sensor_edge" });
    expect(abilityOf("iron_justicar")).toMatchObject({ type: "siege_bonus", value: 0.08 });
    expect(abilityOf("star_marshal")).toMatchObject({ type: "siege_bonus", value: 0.12 });
    expect(abilityOf("nova_paladin")).toMatchObject({ type: "defense_bonus", value: 0.04 });
    expect(abilityOf("astral_citadel")).toMatchObject({ type: "defense_bonus", value: 0.07 });
    // Every purchasable T3/T4/T6/T7 hull carries one; T1/T2 never do.
    for (const c of catalog.classes.filter((x) => x.cost > 0)) {
      if (c.tier >= 3 && c.tier !== 5) expect(c.specialAbility, c.key).not.toBeNull();
      if (c.tier <= 2) expect(c.specialAbility, c.key).toBeNull();
    }
  });

  it("W3 #379: T6/T7 keep each line's OWN signature and climb past its T4", () => {
    const purchasable = catalog.classes.filter((c) => c.cost > 0);
    for (const t4 of purchasable.filter((c) => c.tier === 4)) {
      const sameLine = purchasable.filter((c) => c.faction === t4.faction && c.role === t4.role);
      const t6 = sameLine.find((c) => c.tier === 6)!;
      const t7 = sameLine.find((c) => c.tier === 7)!;
      expect(t6.specialAbility!.type, t6.key).toBe(t4.specialAbility!.type);
      expect(t7.specialAbility!.type, t7.key).toBe(t4.specialAbility!.type);
      expect(t6.specialAbility!.value, t6.key).toBeGreaterThan(t4.specialAbility!.value);
      expect(t7.specialAbility!.value, t7.key).toBeGreaterThan(t6.specialAbility!.value);
    }
  });

  it("GOLDEN: the T5 flagships keep their v1 abilities (galleon quirk retired 2026-08-03)", () => {
    // Hull-differentiation proposal §4: the trading ladder completes
    // monotonically 5% → 8% → 10% (Golden Ledger epic stays ahead at 20%).
    expect(abilityOf("federation_galleon")).toMatchObject({ type: "cargo_capacity_bonus", value: 0.1 });
    expect(abilityOf("federation_battleship")).toMatchObject({ type: "combat_bonus", value: 0.1 });
    expect(abilityOf("federation_odyssey")).toMatchObject({ type: "versatility_bonus", value: 0.05 });
    expect(abilityOf("pirate_leviathan")).toMatchObject({ type: "cargo_bonus", value: 0.15 });
    expect(abilityOf("pirate_juggernaut")).toMatchObject({ type: "combat_bonus", value: 0.1 });
    expect(abilityOf("pirate_dominion")).toMatchObject({ type: "versatility_bonus", value: 0.05 });
    expect(abilityOf("federation_aegis")).toMatchObject({ type: "cargo_bonus", value: 0.15 });
    expect(abilityOf("federation_bastion")).toMatchObject({ type: "combat_bonus", value: 0.1 });
    expect(abilityOf("federation_sovereign")).toMatchObject({ type: "versatility_bonus", value: 0.05 });
  });

  it("validator rejects abilities below T3, out-of-range values, and blank descriptions", () => {
    const base = byKey.tristar_hauler!;
    const mutate = (patch: Partial<ShipClassRow>): string[] =>
      validateShipCatalog({ ...catalog, classes: catalog.classes.map((c) => (c.key === base.key ? { ...c, ...patch } : c)) });
    expect(mutate({ tier: 2, specialAbility: { type: "combat_bonus", value: 0.05, description: "x" } }).join()).toContain("sub-tier-3");
    expect(mutate({ specialAbility: { type: "combat_bonus", value: 0, description: "x" } }).join()).toContain("value must be in (0, 1]");
    expect(mutate({ specialAbility: { type: "combat_bonus", value: 1.5, description: "x" } }).join()).toContain("value must be in (0, 1]");
    expect(mutate({ specialAbility: { type: "combat_bonus", value: 0.05, description: "" } }).join()).toContain("description");
    // Level-valued abilities (sensor_edge & co) take small positive integers.
    expect(mutate({ specialAbility: { type: "sensor_edge", value: 2, description: "x" } })).toEqual([]);
    expect(mutate({ specialAbility: { type: "sensor_edge", value: 0.5, description: "x" } }).join()).toContain("integer in [1, 5]");
    expect(mutate({ specialAbility: { type: "sensor_edge", value: 6, description: "x" } }).join()).toContain("integer in [1, 5]");
  });

  it("cargo_capacity_bonus rides the ONE effective-holds path and stacks with cargo_compressors", () => {
    const hauler = byKey.tristar_hauler!; // base holds 140, +5%
    const bare = normalizeTech({});
    // maxStatsFor: base + floor(0.05 × 140) = 147.
    expect(maxStatsFor(hauler, bare).holds).toBe(147);
    // Stacks with cargo_compressors (+20% of base = 28): 140 + 28 + 7.
    const compressed = normalizeTech({ modules: { cargo_compressors: true } });
    expect(maxStatsFor(hauler, compressed).holds).toBe(175);
    // effectiveHoldsOf: stored holds carry tier gains; both bonuses add on top.
    expect(effectiveHoldsOf(hauler, { holds: 140, upgrades: {} })).toBe(147);
    expect(effectiveHoldsOf(hauler, { holds: 140, upgrades: { modules: { cargo_compressors: true } } })).toBe(175);
    // T4 is stronger: vanguard_trader base 210, +8% → floor(16.8) = 16.
    expect(effectiveHoldsOf(byKey.vanguard_trader!, { holds: 210, upgrades: {} })).toBe(226);
    // T5 completes the ladder: federation_galleon base 320, +10% → 352
    // (proposal §4 — sits between T4's 8% and the Golden Ledger's 20%).
    expect(effectiveHoldsOf(byKey.federation_galleon!, { holds: 320, upgrades: {} })).toBe(352);
    // No ability, no bonus (T2 hull unchanged).
    expect(effectiveHoldsOf(byKey.corestar_freighter!, { holds: 90, upgrades: {} })).toBe(90);
  });
});

describe("hull swap quote (#349 trade-in + #350 drive refit)", () => {
  const tech = (u: object) => normalizeTech(u);
  const quote = (over: Partial<Parameters<typeof quoteHullSwap>[0]> = {}) =>
    quoteHullSwap({
      catalog,
      newClass: byKey.vanguard_trader!,
      sticker: 100_000,
      serviceMultiplier: 1,
      old: { shipClass: byKey.tristar_hauler!, tech: tech({}) },
      cargoVolume: 0,
      keepOldHull: false,
      ...over,
    });

  it("drive value = every step of the shared price ladder", () => {
    expect(driveValue(catalog.drives, "warp", 1)).toBe(15_000);
    expect(driveValue(catalog.drives, "warp", 3)).toBe(15_000 + 30_000 + 45_000);
    expect(driveValue(catalog.drives, "starnav", 5)).toBe(100_000 + 200_000 + 300_000 + 400_000 + 500_000);
    expect(driveValue(catalog.drives, "tesseract", 1)).toBe(10_000_000);
  });

  it("T3 → T4 trades in at 64% (100k − 64% of the 36k neutral T3)", () => {
    expect(quote()).toMatchObject({ tradeInCredit: 23_040, netCost: 76_960, oldHullKept: false, keptReason: null, blocked: null });
    expect(quote({ keepOldHull: true })).toMatchObject({
      tradeInCredit: 0,
      tradeInValue: 23_040,
      netCost: 100_000,
      keptReason: "requested",
    });
  });

  it("never scraps a worthless hull (starter / epic); no old hull = sticker price", () => {
    expect(quote({ old: { shipClass: byKey.starter_scout!, tech: tech({}) } })).toMatchObject({
      oldHullKept: true,
      keptReason: "no_trade_in_value",
      netCost: 100_000,
    });
    expect(quote({ old: null })).toMatchObject({ hasOldHull: false, oldHullKept: false, tradeInCredit: 0, netCost: 100_000 });
  });

  it("refit = 10% × value × service multiplier; an unmountable drive keeps the old hull", () => {
    const old = {
      shipClass: byKey.tristar_hauler!,
      tech: tech({ warpDrive: { installed: true, level: 2 }, starNav: { installed: true, level: 1 } }),
    };
    expect(quote({ old }).refitFee).toBe(14_500);
    expect(quote({ old, serviceMultiplier: 0.9 }).refitFee).toBe(Math.round(4_500 * 0.9) + Math.round(10_000 * 0.9));
    const down = quote({ old, newClass: byKey.nebula_merchant!, sticker: 5_000 });
    expect(down).toMatchObject({ oldHullKept: true, keptReason: "drive_wont_fit", tradeInCredit: 0, refitFee: 10_000 });
    expect(down.drives.find((d) => d.drive === "warp")).toMatchObject({ transfers: false, fee: 0 });
    // The rate is config-as-data on the catalog.
    expect(quote({ old, catalog: { ...catalog, driveRefitRate: 0.2 } }).refitFee).toBe(29_000);
  });

  it("cargo that won't fit blocks a trade-in but not a keep", () => {
    expect(quote({ newClass: byKey.nebula_merchant!, cargoVolume: 61 }).blocked).toMatch(/keep your old hull/);
    expect(quote({ newClass: byKey.nebula_merchant!, cargoVolume: 61, keepOldHull: true }).blocked).toBeNull();
    expect(quote({ newClass: byKey.nebula_merchant!, cargoVolume: 60 }).blocked).toBeNull();
  });
});
