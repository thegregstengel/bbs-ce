/**
 * Planetary minelaying — planet-sector-defense spec §7 (ACCEPTED 2026-08-04).
 * Pure-domain half: the conversion arithmetic, the local gates, the
 * optional-with-defaults config accessor, and the validator.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLANET_CONFIG,
  DEFAULT_PLANET_DEFENSE_CONFIG,
  TURN_COSTS,
  maxMinesLayable,
  planMineLay,
  planetDefenseConfig,
  resolvePlanetSiege,
  validatePlanetConfig,
  type PlanetConfig,
} from "../index.js";

const defense = DEFAULT_PLANET_DEFENSE_CONFIG;
const rich = { garrison: 10_000, barracksLevel: 5, spendableCredits: 10_000_000 };

describe("planet defense config (§7.3)", () => {
  it("ships the spec's numbers", () => {
    expect(defense).toMatchObject({
      layMinesEnabled: true,
      fightersPerMine: 6,
      mineLayCreditCost: 150,
      minBarracksLevel: 1,
      maxMinesPerLay: 20,
      layLevelGate: 8,
    });
    // §7.6.7: the turn cost is the progression catalog's, not a planet knob.
    expect(TURN_COSTS.planetLayMines).toBe(1);
    expect(defense).not.toHaveProperty("layTurnCost");
  });

  it("defaults in for a stored config that predates the block — no console paste", () => {
    // A live galaxy's planet_config has no `defense` key at all.
    expect(planetDefenseConfig({})).toEqual(defense);
    // A partial console paste layers over the defaults rather than replacing.
    expect(planetDefenseConfig({ defense: { fightersPerMine: 10 } })).toEqual({ ...defense, fightersPerMine: 10 });
    expect(planetDefenseConfig(DEFAULT_PLANET_CONFIG)).toEqual(defense);
  });

  it("validates through the accessor, so a defense-less config still loads", () => {
    const legacy: PlanetConfig = { ...DEFAULT_PLANET_CONFIG };
    delete (legacy as { defense?: unknown }).defense;
    expect(validatePlanetConfig(legacy)).toEqual([]);
  });

  it("rejects nonsense knobs", () => {
    const bad = (patch: Record<string, unknown>) =>
      validatePlanetConfig({ ...DEFAULT_PLANET_CONFIG, defense: { ...defense, ...patch } }).join("\n");
    expect(bad({ fightersPerMine: 0 })).toContain("defense.fightersPerMine");
    expect(bad({ fightersPerMine: 1.5 })).toContain("defense.fightersPerMine");
    expect(bad({ mineLayCreditCost: -1 })).toContain("defense.mineLayCreditCost");
    expect(bad({ maxMinesPerLay: 0 })).toContain("defense.maxMinesPerLay");
    expect(bad({ minBarracksLevel: 0 })).toContain("defense.minBarracksLevel");
    // structureMaxLevel is 5 — a barracks gate above it could never be met.
    expect(bad({ minBarracksLevel: 6 })).toContain("defense.minBarracksLevel");
    expect(bad({ layLevelGate: 0 })).toContain("defense.layLevelGate");
    // Zero credits is legal (a season may make minelaying garrison-only).
    expect(bad({ mineLayCreditCost: 0 })).toBe("");
  });
});

describe("planMineLay (§7.6.1 garrison conservation)", () => {
  it("converts at exactly fightersPerMine and mineLayCreditCost", () => {
    expect(planMineLay(rich, 3, defense)).toEqual({ mines: 3, fightersSpent: 18, credits: 450, errors: [] });
    expect(planMineLay(rich, 1, defense)).toMatchObject({ fightersSpent: 6, credits: 150 });
    expect(planMineLay(rich, 20, defense)).toMatchObject({ fightersSpent: 120, credits: 3_000 });
  });

  it("never plans a lay that would take the garrison below zero", () => {
    // 17 fighters funds 2 mines (12) but not 3 (18).
    expect(planMineLay({ ...rich, garrison: 17 }, 2, defense).errors).toEqual([]);
    expect(planMineLay({ ...rich, garrison: 17 }, 3, defense).errors).toContain("INSUFFICIENT_GARRISON");
    expect(planMineLay({ ...rich, garrison: 0 }, 1, defense).errors).toContain("INSUFFICIENT_GARRISON");
  });

  it("raises one specific blocker per gate", () => {
    expect(planMineLay(rich, 1, { ...defense, layMinesEnabled: false }).errors).toContain("DISABLED");
    expect(planMineLay({ ...rich, barracksLevel: 0 }, 1, defense).errors).toContain("NO_BARRACKS");
    expect(planMineLay(rich, 0, defense).errors).toContain("BAD_QUANTITY");
    expect(planMineLay(rich, -1, defense).errors).toContain("BAD_QUANTITY");
    expect(planMineLay(rich, 2.5, defense).errors).toContain("BAD_QUANTITY");
    expect(planMineLay(rich, 21, defense).errors).toContain("OVER_MAX_PER_LAY");
    expect(planMineLay({ ...rich, spendableCredits: 449 }, 3, defense).errors).toContain("INSUFFICIENT_CREDITS");
  });

  it("the wallet+bank pool funds the burn (spec §7.1 wallet-then-bank)", () => {
    expect(planMineLay({ ...rich, spendableCredits: 450 }, 3, defense).errors).toEqual([]);
  });
});

describe("maxMinesLayable — the client's quantity picker", () => {
  it("is the tightest of garrison, credits and the per-lay cap", () => {
    expect(maxMinesLayable({ garrison: 10_000, spendableCredits: 10_000_000 }, defense)).toBe(20); // maxMinesPerLay
    expect(maxMinesLayable({ garrison: 30, spendableCredits: 10_000_000 }, defense)).toBe(5); // 30/6
    expect(maxMinesLayable({ garrison: 10_000, spendableCredits: 600 }, defense)).toBe(4); // 600/150
    expect(maxMinesLayable({ garrison: 5, spendableCredits: 10_000_000 }, defense)).toBe(0);
    expect(maxMinesLayable({ garrison: -5, spendableCredits: -5 }, defense)).toBe(0);
  });

  it("is zero when the season switched the leg off", () => {
    expect(maxMinesLayable({ garrison: 10_000, spendableCredits: 10_000_000 }, { ...defense, layMinesEnabled: false })).toBe(0);
  });

  it("free mines are capped by garrison and the per-lay cap only", () => {
    const free = { ...defense, mineLayCreditCost: 0 };
    expect(maxMinesLayable({ garrison: 60, spendableCredits: 0 }, free)).toBe(10);
  });
});

describe("§7.6.6 siege coupling — mining the approaches weakens the planet", () => {
  it("the same attacker wins more easily against a garrison that funded mines", () => {
    const structures = { barracks: 3, shield: 2, citadel: 1 };
    const attacker = { fighters: 400, shields: 200, torps: 20, hull: 500, hasCombatAi: false };
    const rng = () => 0.5; // no jitter — the probability is the pure formula
    const before = resolvePlanetSiege(DEFAULT_PLANET_CONFIG, attacker, { garrison: 600, structures }, rng);
    // 10 mines cost 60 fighters out of the siege garrison, permanently.
    const plan = planMineLay({ garrison: 600, barracksLevel: 3, spendableCredits: 1_000_000 }, 10, defense);
    expect(plan.fightersSpent).toBe(60);
    const after = resolvePlanetSiege(
      DEFAULT_PLANET_CONFIG,
      attacker,
      { garrison: 600 - plan.fightersSpent, structures },
      rng
    );
    expect(after.winProbability).toBeGreaterThan(before.winProbability);
  });
});
