/**
 * Signature abilities per hull line (T3+): each ability type tested at its
 * consumption site: resolver (defense_bonus, sensor_edge, retreat_chance_bonus),
 * sieges (siege_bonus, raid_loot_bonus), customs (hidden_compartments), cloak
 * catalog→resolver mapping.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_PLANET_CONFIG,
  DEFAULT_SMUGGLING_CONFIG,
  DEFAULT_SHIP_CATALOG,
  calculateAttackPower,
  calculateDefensePower,
  calculateRetreatChance,
  hiddenContrabandVolume,
  mapAbility,
  pirateHullHiddenVolume,
  planetRaidLoot,
  planetWalletSteal,
  razeLoot,
  resolveCombat,
  resolveHazardFlags,
  resolvePlanetSiege,
  resolveSiege,
  seededRng,
  seesThroughCloaks,
  type CombatParticipant,
  type ShipClassRow,
} from "../index.js";

const byKey = Object.fromEntries(DEFAULT_SHIP_CATALOG.classes.map((c) => [c.key, c]));
const NO_HAZARDS = resolveHazardFlags([]);

function participant(overrides: Partial<CombatParticipant> = {}): CombatParticipant {
  return {
    id: "p1",
    alignment: "neutral",
    xpTier: 3,
    region: "middle",
    fighters: 50,
    shields: 300,
    torpedoes: 20,
    hull: 200,
    role: { offense: 1, defense: 1, escapeRating: 0.4, basePower: 300, lootFactor: { credits: 0.25, cargo: 0.3 }, creditCap: 40_000 },
    isPlayer: true,
    ...overrides,
  };
}

describe("mapAbility — catalog vocabulary → resolver vocabulary", () => {
  it("maps the resolver-wired types through (incl. the new ones)", () => {
    expect(mapAbility({ type: "combat_bonus", value: 0.04, description: "" })).toEqual({ type: "combat_bonus", value: 0.04 });
    expect(mapAbility({ type: "cargo_bonus", value: 0.15, description: "" })).toEqual({ type: "cargo_loot_bonus", value: 0.15 });
    expect(mapAbility({ type: "versatility_bonus", value: 0.02, description: "" })).toEqual({ type: "versatility_bonus", value: 0.02 });
    expect(mapAbility({ type: "retreat_chance_bonus", value: 0.05, description: "" })).toEqual({ type: "retreat_chance_bonus", value: 0.05 });
    expect(mapAbility({ type: "defense_bonus", value: 0.04, description: "" })).toEqual({ type: "defense_bonus", value: 0.04 });
    expect(mapAbility({ type: "sensor_edge", value: 1, description: "" })).toEqual({ type: "sensor_edge", value: 1 });
  });

  it("keeps non-combat abilities out of the resolver (consumed elsewhere)", () => {
    expect(mapAbility({ type: "cargo_capacity_bonus", value: 0.05, description: "" })).toBeUndefined();
    expect(mapAbility({ type: "hidden_compartments", value: 0.15, description: "" })).toBeUndefined();
    expect(mapAbility({ type: "raid_loot_bonus", value: 0.1, description: "" })).toBeUndefined();
    expect(mapAbility({ type: "siege_bonus", value: 0.08, description: "" })).toBeUndefined();
    expect(mapAbility(null)).toBeUndefined();
  });
});

describe("defense_bonus (dreadnought line) — resolver defense side only", () => {
  it("multiplies defense power when defending, never attack power", () => {
    const plain = participant();
    const armored = participant({ specialAbility: { type: "defense_bonus", value: 0.07 } });
    expect(calculateDefensePower(armored, "middle", NO_HAZARDS)).toBeCloseTo(
      calculateDefensePower(plain, "middle", NO_HAZARDS) * 1.07
    );
    expect(calculateAttackPower(armored, "middle", NO_HAZARDS)).toBeCloseTo(
      calculateAttackPower(plain, "middle", NO_HAZARDS)
    );
  });
});

describe("retreat_chance_bonus (corsair line) — additive on the defender", () => {
  it("raises the defender's retreat chance by exactly the ability value", () => {
    const attacker = participant({ id: "a" });
    const plain = participant({ id: "d" });
    const slippery = participant({ id: "d", specialAbility: { type: "retreat_chance_bonus", value: 0.08 } });
    const base = calculateRetreatChance(attacker, plain, "middle", NO_HAZARDS);
    expect(calculateRetreatChance(attacker, slippery, "middle", NO_HAZARDS)).toBeCloseTo(base + 0.08);
  });
});

describe("sensor_edge (patrol line) — counts as advanced_sensors vs stealth", () => {
  it("negates the stealth first strike exactly like advanced_sensors", () => {
    const stealthAttacker = participant({ id: "a", techUpgrades: { stealth_plating: true } });
    const blind = participant({ id: "d" });
    const sensors = participant({ id: "d", techUpgrades: { advanced_sensors: true } });
    const edged = participant({ id: "d", specialAbility: { type: "sensor_edge", value: 1 } });
    // Same seed → same drizzle draws; only the stealth counter differs.
    const winProb = (defender: CombatParticipant) =>
      resolveCombat(stealthAttacker, defender, { allowRetreat: false, rng: seededRng(7) }).calculations.winProbability;
    expect(winProb(edged)).toBeCloseTo(winProb(sensors));
    expect(winProb(edged)).toBeLessThan(winProb(blind));
  });

  it("grants its VALUE in effective StarNav for cloak reveal ONLY (seesThroughCloaks)", () => {
    const patrol = byKey.sector_warden!; // T3 patrol — sensor_edge 1
    const guardian = byKey.starlane_guardian!; // T4 patrol — sensor_edge 2
    const freighter = byKey.tristar_hauler!; // T3 trading — no edge
    expect(seesThroughCloaks(4, freighter)).toBe(true); // v1 rule intact
    expect(seesThroughCloaks(3, freighter)).toBe(false);
    expect(seesThroughCloaks(3, patrol)).toBe(true); // StarNav 3 + edge 1 reveals
    expect(seesThroughCloaks(2, patrol)).toBe(false); // edge is +1, not a bypass
    // T4 scaling (hull-differentiation proposal §3): edge 2 → StarNav 2+.
    expect(seesThroughCloaks(2, guardian)).toBe(true);
    expect(seesThroughCloaks(1, guardian)).toBe(false); // edge 2 is +2, not a bypass
    expect(seesThroughCloaks(3, null)).toBe(false);
  });
});

describe("siege_bonus (enforcer line) — attacker power in port/planet sieges", () => {
  const attacker = { fighters: 100, shields: 200, torps: 20, hull: 200, hasCombatAi: false };

  it("raises port-siege win probability (resolveSiege)", () => {
    const defense = { garrison: 400, shieldBonus: 0.5, structuralDefense: 0 };
    const base = resolveSiege(DEFAULT_CAPTURE_CONFIG, attacker, defense, 100_000, seededRng(3));
    const boosted = resolveSiege(DEFAULT_CAPTURE_CONFIG, { ...attacker, siegeBonus: 0.12 }, defense, 100_000, seededRng(3));
    // Same seed: power ratio shift is the only difference.
    expect(boosted.winProbability).toBeGreaterThan(base.winProbability);
  });

  it("raises planet-siege win probability (resolvePlanetSiege)", () => {
    const defense = { garrison: 400, structures: { shieldGenerators: 1, defenseCitadels: 1, farms: 0, mines: 0, factories: 0, research: 0 } };
    const base = resolvePlanetSiege(DEFAULT_PLANET_CONFIG, attacker, defense, seededRng(3));
    const boosted = resolvePlanetSiege(DEFAULT_PLANET_CONFIG, { ...attacker, siegeBonus: 0.12 }, defense, seededRng(3));
    expect(boosted.winProbability).toBeGreaterThan(base.winProbability);
  });
});

describe("raid_loot_bonus (raider line) — siege/raid loot paths", () => {
  it("fattens the port-siege win skim, still capped", () => {
    const attacker = { fighters: 100_000, shields: 5_000, torps: 500, hull: 500, hasCombatAi: false };
    const defense = { garrison: 1, shieldBonus: 0, structuralDefense: 0 };
    const base = resolveSiege(DEFAULT_CAPTURE_CONFIG, attacker, defense, 10_000_000, seededRng(1));
    const boosted = resolveSiege(DEFAULT_CAPTURE_CONFIG, { ...attacker, lootBonus: 0.15 }, defense, 10_000_000, seededRng(1));
    expect(base.won && boosted.won).toBe(true);
    expect(base.skim).toBe(5_000); // 10M × 0.0005
    expect(boosted.skim).toBe(5_750); // ×1.15
    // The cap still rules.
    const capped = resolveSiege(DEFAULT_CAPTURE_CONFIG, { ...attacker, lootBonus: 0.15 }, defense, 100_000_000, seededRng(1));
    expect(capped.skim).toBe(DEFAULT_CAPTURE_CONFIG.winSkimCap);
  });

  it("fattens raze loot, still capped (razeLoot)", () => {
    expect(razeLoot(DEFAULT_CAPTURE_CONFIG, 100_000)).toBe(10_000);
    expect(razeLoot(DEFAULT_CAPTURE_CONFIG, 100_000, 0.15)).toBe(11_500);
    expect(razeLoot(DEFAULT_CAPTURE_CONFIG, 10_000_000, 0.15)).toBe(DEFAULT_CAPTURE_CONFIG.razeLootCap);
  });

  it("fattens planet raid storage loot, clamped to what is stored", () => {
    const volumes = { fuel: 1 };
    // lootStoragePct 0.25: 1000 × 0.25 = 250; ×1.15 = 287 (floored).
    expect(planetRaidLoot(DEFAULT_PLANET_CONFIG, { fuel: 1000 }, 10_000, volumes)).toEqual({ fuel: 250 });
    expect(planetRaidLoot(DEFAULT_PLANET_CONFIG, { fuel: 1000 }, 10_000, volumes, 0.15)).toEqual({ fuel: 287 });
    // Free holds still cap the take.
    expect(planetRaidLoot(DEFAULT_PLANET_CONFIG, { fuel: 1000 }, 100, volumes, 0.15)).toEqual({ fuel: 100 });
    // Never more than what is stored, whatever the bonus.
    expect(planetRaidLoot({ ...DEFAULT_PLANET_CONFIG, siege: { ...DEFAULT_PLANET_CONFIG.siege, lootStoragePct: 0.9 } }, { fuel: 10 }, 10_000, volumes, 0.5)).toEqual({ fuel: 10 });
  });

  it("fattens the wallet steal, still capped", () => {
    const pct = DEFAULT_PLANET_CONFIG.siege.lootWalletPct;
    const cap = DEFAULT_PLANET_CONFIG.siege.lootWalletCap;
    expect(planetWalletSteal(DEFAULT_PLANET_CONFIG, 10_000)).toBe(Math.floor(10_000 * pct));
    expect(planetWalletSteal(DEFAULT_PLANET_CONFIG, 10_000, 0.15)).toBe(Math.floor(10_000 * pct * 1.15));
    expect(planetWalletSteal(DEFAULT_PLANET_CONFIG, 100_000_000, 0.15)).toBe(cap);
  });
});

describe("hidden_compartments (smuggling line) — customs-invisible volume", () => {
  const config = DEFAULT_SMUGGLING_CONFIG;
  const holds = 200;

  it("pirate-line hulls keep the spec §5 baseline; the ability stacks ON TOP", () => {
    const t2 = byKey.black_market_hauler!; // pirate smuggling T2 — baseline only
    const t3 = byKey.plunder_barge!; // +15% compartments
    const t4 = byKey.marauder_fortune!; // +25% compartments
    const baseline = pirateHullHiddenVolume("smuggling", holds, config); // 200 × 0.25 = 50
    expect(baseline).toBe(50);
    expect(hiddenContrabandVolume(t2, holds, config)).toBe(50);
    expect(hiddenContrabandVolume(t3, holds, config)).toBe(50 + 30); // + floor(200 × 0.15)
    expect(hiddenContrabandVolume(t4, holds, config)).toBe(50 + 50); // + floor(200 × 0.25)
  });

  it("non-pirate hulls hide nothing without the ability; a null class hides nothing", () => {
    expect(hiddenContrabandVolume(byKey.tristar_hauler!, holds, config)).toBe(0);
    expect(hiddenContrabandVolume(null, holds, config)).toBe(0);
    // Hypothetical: compartments on a non-pirate hull still work (ability-driven).
    const custom: Pick<ShipClassRow, "role" | "specialAbility"> = {
      role: "trading",
      specialAbility: { type: "hidden_compartments", value: 0.15, description: "" },
    };
    expect(hiddenContrabandVolume(custom, holds, config)).toBe(30);
  });
});

describe("T3/T4 combat abilities feed the resolver via the catalog rows", () => {
  it("battle_cruiser's +4% combat_bonus lands on attack power", () => {
    const ability = mapAbility(byKey.battle_cruiser!.specialAbility);
    const plain = participant();
    const cruiser = participant(ability ? { specialAbility: ability } : {});
    expect(calculateAttackPower(cruiser, "middle", NO_HAZARDS)).toBeCloseTo(
      calculateAttackPower(plain, "middle", NO_HAZARDS) * 1.04
    );
  });

  it("vanguard_ranger's +2% versatility lands on BOTH sides", () => {
    const ability = mapAbility(byKey.vanguard_ranger!.specialAbility);
    const plain = participant();
    const ranger = participant(ability ? { specialAbility: ability } : {});
    expect(calculateAttackPower(ranger, "middle", NO_HAZARDS)).toBeCloseTo(calculateAttackPower(plain, "middle", NO_HAZARDS) * 1.02);
    expect(calculateDefensePower(ranger, "middle", NO_HAZARDS)).toBeCloseTo(calculateDefensePower(plain, "middle", NO_HAZARDS) * 1.02);
  });
});
