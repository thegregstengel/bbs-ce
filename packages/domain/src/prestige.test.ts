import { describe, expect, it } from "vitest";
import { LIFETIME_TITLES, PRESTIGE_TIERS, derivePrestige, compileSeasonCeremony } from "./prestige.js";

describe("prestige derivation (meta-social spec §5)", () => {
  it("fresh account = Drifter/Recruit with zero titles", () => {
    const p = derivePrestige({}, 0, 1);
    expect(p.titles).toEqual([]);
    expect(p.tier.key).toBe("drifter");
    expect(p.levelRank).toBe("Deckhand"); // neutral track, L1
  });

  it("titles gate on inclusive thresholds and tiers on title counts (Mythic at 15)", () => {
    const maxed = Object.fromEntries(LIFETIME_TITLES.map((t) => [t.stat, t.threshold]));
    const p = derivePrestige(maxed, 15, 100, "outlaw");
    expect(p.titles).toHaveLength(LIFETIME_TITLES.length);
    expect(p.tier.key).toBe("mythic");
    expect(p.levelRank).toBe("Evil Scourge");

    const six = derivePrestige({ kills: 500, creditsEarned: 10_000_000, sectorsExplored: 1_000 }, 0, 20);
    // deadeye+centurion+gunner + millionaire+multimillionaire + wayfarer = 6 titles → Veteran
    expect(six.titles).toHaveLength(6);
    expect(six.tier.key).toBe("veteran");
  });

  it("the ladder is monotonic: every tier requires strictly more titles than the last", () => {
    for (let i = 1; i < PRESTIGE_TIERS.length; i++) {
      expect(PRESTIGE_TIERS[i]!.titlesRequired).toBeGreaterThan(PRESTIGE_TIERS[i - 1]!.titlesRequired);
    }
  });
});

describe("log-derived ceremony categories (missions follow-up)", () => {
  const base = { corpId: null, xp: 0, credits: 0, bankCredits: 0, stats: {} };
  it("awards Wayfarer's Crown / Market Mover / Siege Engine from logStats; zero-value tops go unawarded", () => {
    const ceremony = compileSeasonCeremony({
      seasonName: "Log Season",
      players: [
        { ...base, playerId: "p1", handle: "Rover", logStats: { travels: 400, trades: 10, sieges: 0 } },
        { ...base, playerId: "p2", handle: "Trader", logStats: { travels: 50, trades: 300, sieges: 0 } },
        { ...base, playerId: "p3", handle: "Homebody" }, // no logs at all — fine
      ],
      standings: [
        { playerId: "p1", handle: "Rover", score: 3, xp: 3, credits: 0 },
        { playerId: "p2", handle: "Trader", score: 2, xp: 2, credits: 0 },
        { playerId: "p3", handle: "Homebody", score: 1, xp: 1, credits: 0 },
      ],
      warWinner: null,
    });
    const byCategory = new Map(ceremony.categoryWinners.map((w) => [w.category, w]));
    expect(byCategory.get("log_travels")?.handle).toBe("Rover");
    expect(byCategory.get("log_travels")?.value).toBe(400);
    expect(byCategory.get("log_trades")?.handle).toBe("Trader");
    // Nobody sieged — the category goes unawarded (zero-top rule).
    expect(byCategory.has("log_sieges")).toBe(false);
  });
});
