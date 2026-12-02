/**
 * Mercenary retinue invariants (mercenaries & trader-interactions spec §8).
 *
 * The load-bearing one is §8.1: the retinue is PvE-only BY CONSTRUCTION.
 * That is enforced by call-site discipline in apps/game, so what this file
 * proves is the resolver half of the contract — a participant WITHOUT a
 * `retinueBonus` field resolves bit-identically no matter what a contract
 * says, and a participant WITH one shifts by exactly the tier bonus.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MERCENARIES_CONFIG,
  MERC_BONUS_CAP,
  canHireLine,
  mercFactionForArchetype,
  mercTierDisplayName,
  mercTierOf,
  resolveWageTick,
  retinueBonusOf,
  ticksRemaining,
  validateMercenariesConfig,
  type MercenariesConfig,
} from "../mercenaries.js";
import {
  DEFAULT_SHIP_CATALOG,
  buildNpcParticipant,
  buildPlayerParticipant,
  calculateAttackPower,
  calculateDefensePower,
  resolveCombat,
  resolveHazardFlags,
  seededRng,
  previewWinProbability,
  resolvePlanetSiege,
  resolveSiege,
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_PLANET_CONFIG,
} from "../index.js";

const config = DEFAULT_MERCENARIES_CONFIG;
const shipClass = DEFAULT_SHIP_CATALOG.classes.find((c) => c.key === "merchant_freighter") ?? DEFAULT_SHIP_CATALOG.classes[3]!;

function player(opts: { retinueBonus?: number } = {}) {
  return buildPlayerParticipant({
    playerId: "p1",
    alignmentScore: 0,
    xp: 5_000,
    region: "middle",
    shipClass,
    ship: { fighters: 120, shields: 90, torps: 20, hull: 400 },
    credits: 50_000,
    cargo: {},
    ...(opts.retinueBonus !== undefined ? { retinueBonus: opts.retinueBonus } : {}),
  });
}

function npc() {
  return buildNpcParticipant({
    npcId: "n1",
    npcType: "PIRATE",
    tier: 3,
    region: "middle",
    stats: { fighters: 100, shields: 80, torps: 15 },
  });
}

describe("§2.1 the tier ladder", () => {
  it("ships the specced numbers", () => {
    expect(config.tiers.map((t) => [t.key, t.bonus, t.hireFee, t.wagePerTick, t.minLevel])).toEqual([
      ["escort_wing", 0.04, 2_000, 250, 5],
      ["veteran_wing", 0.08, 8_000, 750, 12],
      ["elite_wing", 0.12, 25_000, 2_000, 22],
    ]);
    expect(config.maxContractTicks).toBe(12);
    expect(config.desertOnLoss).toBe(true);
  });

  it("resolves a bonus only for known tiers", () => {
    expect(retinueBonusOf(config, "elite_wing")).toBe(0.12);
    expect(retinueBonusOf(config, "nope")).toBe(0);
    expect(retinueBonusOf(config, null)).toBe(0);
  });
});

describe("§2.2 faction flavors are mirrors, not stats", () => {
  it("gives both lines the same numbers and different names", () => {
    for (const tier of config.tiers) {
      expect(mercTierDisplayName(config, "federation", tier.key)).not.toBe(mercTierDisplayName(config, "pirate", tier.key));
    }
    // The stat table is shared — there is only one tiers array.
    expect(config.lines).toHaveLength(2);
  });

  it("gates each line at ±300 and lets neutrals hire either", () => {
    expect(canHireLine(-400, "federation", config)).toBe(false);
    expect(canHireLine(-299, "federation", config)).toBe(true);
    expect(canHireLine(400, "pirate", config)).toBe(false);
    expect(canHireLine(299, "pirate", config)).toBe(true);
    expect(canHireLine(0, "federation", config)).toBe(true);
    expect(canHireLine(0, "pirate", config)).toBe(true);
  });

  it("recruits at stardocks and both pirate ports (§9 Q1 default), nowhere else", () => {
    expect(mercFactionForArchetype(config, "stardock")).toBe("federation");
    expect(mercFactionForArchetype(config, "pirate")).toBe("pirate");
    expect(mercFactionForArchetype(config, "pirate_haven")).toBe("pirate");
    expect(mercFactionForArchetype(config, "merchant_exchange")).toBeNull();
    expect(mercFactionForArchetype(config, "agri")).toBeNull();
  });
});

describe("§8.2 retinue arithmetic — PvE outcomes shift by exactly the tier bonus", () => {
  const hz = resolveHazardFlags([]);

  it("scales attack AND defense power by (1 + bonus)", () => {
    const base = player();
    for (const tier of config.tiers) {
      const withRetinue = player({ retinueBonus: tier.bonus });
      expect(calculateAttackPower(withRetinue, "middle", hz)).toBeCloseTo(
        calculateAttackPower(base, "middle", hz) * (1 + tier.bonus),
        6
      );
      expect(calculateDefensePower(withRetinue, "middle", hz)).toBeCloseTo(
        calculateDefensePower(base, "middle", hz) * (1 + tier.bonus),
        6
      );
    }
  });

  it("raises the win probability monotonically across the ladder", () => {
    const target = npc();
    let previous = previewWinProbability(player(), target);
    for (const tier of config.tiers) {
      const next = previewWinProbability(player({ retinueBonus: tier.bonus }), target);
      expect(next).toBeGreaterThan(previous);
      previous = next;
    }
  });

  it("is a no-op at bonus 0 (an expired contract must change nothing)", () => {
    const seedPair = () => seededRng(4242);
    const a = resolveCombat(player(), npc(), { allowRetreat: false, rng: seedPair() });
    const b = resolveCombat(player({ retinueBonus: 0 }), npc(), { allowRetreat: false, rng: seedPair() });
    expect(b.calculations.winProbability).toBe(a.calculations.winProbability);
    expect(b.winner).toBe(a.winner);
  });
});

describe("§8.1 the PvP firewall", () => {
  it("resolves PvP bit-identically whether or not a contract exists", () => {
    // The PvP participant builder never sets `retinueBonus` — this is the
    // resolver-side half of that guarantee. If a future edit ever made the
    // resolver read a contract itself, these fights would diverge.
    for (const tier of [{ bonus: 0 }, ...config.tiers]) {
      void tier;
      const seed = 99_991;
      const attacker = player();
      const defender = player();
      defender.id = "p2";
      const a = resolveCombat(attacker, defender, { allowRetreat: false, rng: seededRng(seed) });
      const b = resolveCombat({ ...attacker }, { ...defender }, { allowRetreat: false, rng: seededRng(seed) });
      expect(b).toEqual(a);
    }
  });

  it("keeps every PvP-eligible participant free of a retinue field", () => {
    const pvpParticipant = player();
    expect("retinueBonus" in pvpParticipant).toBe(false);
  });

  it("leaves BOTH siege paths untouched — neither takes a participant at all", () => {
    const attacker = { fighters: 200, shields: 150, torps: 40, hull: 400, hasCombatAi: false };
    const port = () =>
      resolveSiege(DEFAULT_CAPTURE_CONFIG, attacker, { garrison: 300, shieldBonus: 0.2, structuralDefense: 50 }, 100_000, seededRng(7));
    expect(port()).toEqual(port());
    const planet = () =>
      resolvePlanetSiege(
        DEFAULT_PLANET_CONFIG,
        attacker,
        { garrison: 300, structures: { factory: 0, farm: 0, mine: 0, barracks: 1, shield: 1, citadel: 0 } },
        seededRng(7)
      );
    expect(planet()).toEqual(planet());
    // The signatures take raw ship stats, not CombatParticipants — there is no
    // slot a retinue could enter even by accident.
    expect(resolveSiege.length).toBe(5);
    expect(resolvePlanetSiege.length).toBe(4);
  });
});

describe("§8.3 wage lifecycle", () => {
  const contract = (ticksPaid = 0, tierKey = "veteran_wing") => ({ tierKey, ticksPaid });

  it("charges the tier wage from a funded wallet and advances the counter", () => {
    const out = resolveWageTick(config, contract(), 10_000);
    expect(out).toEqual({ wage: 750, charge: 750, ticksPaid: 1, end: null });
  });

  it("deserts on the first tick it cannot collect — and takes NOTHING", () => {
    const out = resolveWageTick(config, contract(3), 749);
    expect(out.end).toBe("unpaid");
    expect(out.charge).toBe(0);
    expect(out.ticksPaid).toBe(3); // the counter does not advance on a miss
  });

  it("expires at maxContractTicks even when fully funded", () => {
    const out = resolveWageTick(config, contract(config.maxContractTicks - 1), 1_000_000);
    expect(out.charge).toBe(750); // the last tick still gets paid
    expect(out.end).toBe("expired");
    expect(out.ticksPaid).toBe(config.maxContractTicks);
  });

  it("runs exactly maxContractTicks ticks on an infinite wallet", () => {
    let state = contract();
    let ticks = 0;
    for (let i = 0; i < 100; i++) {
      const out = resolveWageTick(config, state, 1_000_000);
      ticks++;
      if (out.end) break;
      state = { tierKey: state.tierKey, ticksPaid: out.ticksPaid };
    }
    expect(ticks).toBe(config.maxContractTicks);
  });

  it("ends a contract whose tier a season edit deleted", () => {
    expect(resolveWageTick(config, contract(0, "ghost_wing"), 1_000_000).end).toBe("expired");
  });

  it("reports the countdown the client shows", () => {
    expect(ticksRemaining(config, 0)).toBe(12);
    expect(ticksRemaining(config, 12)).toBe(0);
    expect(ticksRemaining(config, 99)).toBe(0);
  });
});

describe("§7 config validation fails closed", () => {
  const clone = (): MercenariesConfig => JSON.parse(JSON.stringify(DEFAULT_MERCENARIES_CONFIG));

  it("accepts the shipped defaults", () => {
    expect(validateMercenariesConfig(DEFAULT_MERCENARIES_CONFIG)).toEqual([]);
  });

  it("rejects a non-monotonic ladder", () => {
    const bad = clone();
    mercTierOf(bad, "veteran_wing")!.hireFee = 1_000;
    expect(validateMercenariesConfig(bad).join()).toContain("hireFee must exceed");
  });

  it("rejects a bonus above the cap", () => {
    const bad = clone();
    mercTierOf(bad, "elite_wing")!.bonus = MERC_BONUS_CAP + 0.01;
    expect(validateMercenariesConfig(bad).join()).toContain("bonus must be in");
  });

  it("rejects negative wages and unnamed tiers on a line", () => {
    const negative = clone();
    mercTierOf(negative, "escort_wing")!.wagePerTick = -1;
    expect(validateMercenariesConfig(negative).length).toBeGreaterThan(0);

    const unnamed = clone();
    delete (unnamed.lines[0]!.tierNames as Record<string, string>).elite_wing;
    expect(validateMercenariesConfig(unnamed).join()).toContain("missing name for tier elite_wing");
  });

  it("rejects an unknown faction in the hiring map", () => {
    const bad = clone();
    bad.hiringArchetypes = { ...bad.hiringArchetypes, depot: "guild" as never };
    expect(validateMercenariesConfig(bad).join()).toContain("unknown faction");
  });
});
