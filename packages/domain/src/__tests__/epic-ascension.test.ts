/**
 * Epic ascension: epics scale with the ladder (T6 at L85, T7 at Legend 5,
 * stats following the epic's line), plus the Writ/Cartographer overrides and
 * ascension stat math.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROGRESSION_CONFIG,
  DEFAULT_SHIP_CATALOG,
  EPIC_BASE_TIER,
  EPIC_HULLS,
  EPIC_RECOMMISSION_FEE,
  FED_TIER_SHIELDS,
  STARNAV_MAX_RANGE,
  abilityValueOf,
  buildPlayerParticipant,
  epicAscendedStats,
  epicFamilyOf,
  epicFamilyRows,
  epicNextTier,
  epicRowAt,
  epicTierFor,
  maxStatsFor,
  normalizeTech,
  previewWinProbability,
  scanRangeCap,
  starNavRange,
  storedCeilingsFor,
  validateShipCatalog,
  xpForLegendRank,
  xpForLevel,
  type ShipClassRow,
} from "../index.js";

const P = DEFAULT_PROGRESSION_CONFIG;
const byKey = Object.fromEntries(DEFAULT_SHIP_CATALOG.classes.map((c) => [c.key, c]));
const row = (key: string): ShipClassRow => byKey[key]!;

/** Each epic's line hulls at T6/T7 — the rows its ascended stats follow. */
const LINE: Record<string, [string, string]> = {
  fss_writ_of_the_council: ["frontier_vigil", "council_sentinel"],
  crimson_covenant: ["dread_harrower", "skullforge_ravager"],
  golden_ledger: ["imperial_freighter", "sovereign_argosy"],
  cartographers_dream: ["zenith_voyager", "eternity_odyssey"],
  phantom_manifest: ["ghost_galleon", "smugglers_paradise"],
  the_warrant: ["zenith_voyager", "eternity_odyssey"],
};

describe("epic families: T5 commission + generated T6/T7 rows", () => {
  it("every epic has exactly one row at T5, T6 and T7, all grant-only, family-keyed", () => {
    for (const commission of EPIC_HULLS) {
      const rows = epicFamilyRows(DEFAULT_SHIP_CATALOG, commission.key);
      expect(rows.map((r) => r.tier)).toEqual([5, 6, 7]);
      expect(rows[0]!.key).toBe(commission.key);
      expect(rows[0]!.epicFamily).toBeUndefined();
      for (const r of rows.slice(1)) {
        expect(r.epicFamily).toBe(commission.key);
        expect(epicFamilyOf(r)).toBe(commission.key);
        expect(r).toMatchObject({ cost: 0, xpRequired: 0, epic: true, name: commission.name, escape: commission.escape });
        // The signature rides along unchanged at every tier.
        expect(r.specialAbility).toEqual(commission.specialAbility);
      }
    }
  });

  it("ascended stats follow the line's T6/T7 (Ledger holds ×1.125, Writ on Federation shields)", () => {
    for (const commission of EPIC_HULLS) {
      const [t6, t7] = LINE[commission.key]!;
      for (const [tier, lineKey] of [[6, t6], [7, t7]] as const) {
        const epic = epicRowAt(DEFAULT_SHIP_CATALOG, commission.key, tier)!;
        const line = row(lineKey);
        expect(epic.tier).toBe(tier);
        const holds = commission.key === "golden_ledger" ? Math.round(line.baseStats.holds * 1.125) : line.baseStats.holds;
        expect(epic.baseStats).toEqual({ ...line.baseStats, holds, shields: epic.baseStats.shields });
        expect(epic.upgradeCaps).toEqual(line.upgradeCaps);
        expect(epic.baseCosts).toEqual(line.baseCosts);
        expect(epic.baseStats.shields).toBe(commission.faction === "Federation" ? FED_TIER_SHIELDS[tier - 1] : line.baseStats.shields);
      }
    }
  });

  it("Writ of the Council: 880 shields at T5 (the bug), 1,320 / 1,980 above", () => {
    expect(epicFamilyRows(DEFAULT_SHIP_CATALOG, "fss_writ_of_the_council").map((r) => r.baseStats.shields)).toEqual([880, 1_320, 1_980]);
  });

  it("Golden Ledger keeps its cargo identity at every tier: deepest holds at its tier + biggest % bonus", () => {
    const ledger = epicFamilyRows(DEFAULT_SHIP_CATALOG, "golden_ledger");
    expect(ledger.map((r) => r.baseStats.holds)).toEqual([360, 540, 810]);
    for (const l of ledger) {
      for (const c of DEFAULT_SHIP_CATALOG.classes) {
        if (epicFamilyOf(c) === "golden_ledger") continue;
        expect(abilityValueOf(l, "cargo_capacity_bonus")).toBeGreaterThan(abilityValueOf(c, "cargo_capacity_bonus"));
        if (c.tier === l.tier) expect(maxStatsFor(l, normalizeTech({})).holds).toBeGreaterThan(maxStatsFor(c, normalizeTech({})).holds);
      }
    }
  });

  it("the validator rejects an ascended row whose family is not an epic commission", () => {
    const bad = { ...row("golden_ledger_t6"), epicFamily: "federation_galleon" };
    const errors = validateShipCatalog({
      ...DEFAULT_SHIP_CATALOG,
      classes: [...DEFAULT_SHIP_CATALOG.classes.filter((c) => c.key !== "golden_ledger_t6"), bad],
    });
    expect(errors.some((e) => e.includes("golden_ledger_t6") && e.includes("epicFamily"))).toBe(true);
  });
});

describe("epic tier = the highest hull gate the OWNER clears", () => {
  const xpAt = (level: number) => Math.ceil(xpForLevel(level, P.curve));
  const legendXp = (rank: number) => Math.ceil(xpForLegendRank(rank, P)!);

  it("T5 below L85, T6 at L85, T7 at Legend 5 — the same gates the shipyard enforces", () => {
    expect(epicTierFor(P, 0)).toBe(EPIC_BASE_TIER);
    expect(epicTierFor(P, xpAt(84))).toBe(5);
    expect(epicTierFor(P, xpAt(85))).toBe(6);
    expect(epicTierFor(P, legendXp(4))).toBe(6);
    expect(epicTierFor(P, legendXp(5))).toBe(7);
  });

  it("says what unlocks the next tier, and nothing at the top", () => {
    expect(epicNextTier(P, xpAt(50))).toMatchObject({ tier: 6, unlock: "Level 85" });
    expect(epicNextTier(P, xpAt(90))).toMatchObject({ tier: 7, unlock: "Legend 5" });
    expect(epicNextTier(P, legendXp(5))).toBeNull();
  });

  it("epicRowAt never returns a row above the asked tier", () => {
    expect(epicRowAt(DEFAULT_SHIP_CATALOG, "the_warrant", 5)!.key).toBe("the_warrant");
    expect(epicRowAt(DEFAULT_SHIP_CATALOG, "the_warrant", 6)!.key).toBe("the_warrant_t6");
    expect(epicRowAt(DEFAULT_SHIP_CATALOG, "the_warrant", 7)!.key).toBe("the_warrant_t7");
    // A stored catalog missing the T7 row: the highest row below.
    const noT7 = { classes: DEFAULT_SHIP_CATALOG.classes.filter((c) => c.key !== "the_warrant_t7") };
    expect(epicRowAt(noT7, "the_warrant", 7)!.key).toBe("the_warrant_t6");
    expect(epicRowAt(DEFAULT_SHIP_CATALOG, "nope", 7)).toBeNull();
  });
});

describe("ascension stat math: rungs carry over by count, damage stays damage", () => {
  const t5 = row("crimson_covenant");
  const t6 = row("crimson_covenant_t6");

  it("a maxed T5 epic becomes a maxed T6 epic (every rung re-derived on the new base)", () => {
    const upgrades = { holdTier: 5, shieldTier: 5, fighterTier: 5, torpTier: 5 };
    const tech = normalizeTech(upgrades);
    const full = storedCeilingsFor(t5, tech);
    const after = epicAscendedStats(t5, t6, { ...full, upgrades });
    expect(after).toEqual(storedCeilingsFor(t6, tech));
  });

  it("a fresh T5 epic becomes the T6 base; carried damage is preserved, not refilled", () => {
    const fresh = epicAscendedStats(t5, t6, { ...t5.baseStats, upgrades: {} });
    expect(fresh).toEqual(t6.baseStats);
    const damaged = { ...t5.baseStats, shields: t5.baseStats.shields - 300, fighters: 10, upgrades: {} };
    const after = epicAscendedStats(t5, t6, damaged);
    expect(after.shields).toBe(t6.baseStats.shields - 300);
    expect(after.fighters).toBe(10 + (t6.baseStats.fighters - t5.baseStats.fighters));
    expect(after.holds).toBe(t6.baseStats.holds);
  });
});

describe("Writ of the Council + Cartographer's Dream fixes", () => {
  it("the Writ defends at +10% in the resolver (and still counters stealth)", () => {
    const participant = (shipClass: ShipClassRow) =>
      buildPlayerParticipant({
        playerId: shipClass.key,
        alignmentScore: 0,
        xp: 0,
        region: "middle",
        shipClass,
        ship: { fighters: 100, shields: 500, torps: 50, hull: 400 },
        credits: 0,
        cargo: {},
      });
    const attacker = participant(row("crimson_covenant"));
    // Same hull stats, ability stripped: the only difference is the Writ's edge.
    const writ = row("fss_writ_of_the_council");
    const plain = { ...writ, specialAbility: null };
    expect(previewWinProbability(attacker, participant(writ))).toBeLessThan(previewWinProbability(attacker, participant(plain)));
  });

  it("the Cartographer's sweep reaches 4 hops — so its +1 still counts at StarNav 4 and 5", () => {
    const dream = row("cartographers_dream");
    expect(scanRangeCap(dream)).toBe(4);
    expect(scanRangeCap(row("zenith_voyager"))).toBe(STARNAV_MAX_RANGE);
    expect(scanRangeCap(null)).toBe(3);
    // StarNav 5 + sensor_mastery (+1) = effective 6 → range 4, vs 3 for anyone else.
    expect(starNavRange(6, scanRangeCap(dream))).toBe(4);
    expect(starNavRange(5)).toBe(3);
    expect(starNavRange(3 + 1, scanRangeCap(dream))).toBe(4);
  });

  it("the re-commission fee is the decided 250k", () => {
    expect(EPIC_RECOMMISSION_FEE).toBe(250_000);
  });
});
