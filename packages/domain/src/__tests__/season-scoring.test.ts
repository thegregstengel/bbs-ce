/**
 * Season scoring (#386/#389/#390/#391/#392) — pure rules: Dominion accrual,
 * the one season score, the countdown slot, and the ceremony's pinned-rules
 * gate (a ceremony without rules compiles exactly the classic award set).
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEASON_SCORING_CONFIG,
  NEXT_SEASON_SCORING_RULES,
  dominionLead,
  dominionPointsFor,
  dominionPortCreditee,
  dominionStorySlot,
  mergeStoredSeasonScoringConfig,
  seasonScore,
  structureLevelsOf,
  validateSeasonScoringConfig,
} from "../season-scoring.js";
import { compileSeasonCeremony, type CeremonyPlayer } from "../prestige.js";

const W = DEFAULT_SEASON_SCORING_CONFIG.dominion;
const DAY = 86_400_000;

describe("season_scoring config", () => {
  it("ships with every next-season rule OFF (an unpinned galaxy is classic) and validates", () => {
    expect(DEFAULT_SEASON_SCORING_CONFIG).toMatchObject({ dominionCounts: false, unifiedScore: false, economyAwards: false });
    expect(validateSeasonScoringConfig(DEFAULT_SEASON_SCORING_CONFIG)).toEqual([]);
    expect(validateSeasonScoringConfig({ ...DEFAULT_SEASON_SCORING_CONFIG, ...NEXT_SEASON_SCORING_RULES })).toEqual([]);
  });

  it("merges a partial stored row field-by-field (dominion included)", () => {
    const merged = mergeStoredSeasonScoringConfig({ dominion: { pointsPerPort: 7 } as never, dominionCounts: true });
    expect(merged.dominion).toEqual({ ...W, pointsPerPort: 7 });
    expect(merged.dominionCounts).toBe(true);
    expect(merged.unifiedScore).toBe(false);
  });

  it("rejects broken knobs", () => {
    expect(validateSeasonScoringConfig(mergeStoredSeasonScoringConfig({ dominion: { recentWindowDays: 0 } as never }))).not.toEqual([]);
    expect(validateSeasonScoringConfig(mergeStoredSeasonScoringConfig({ dominion: { pointsPerPort: -1 } as never }))).not.toEqual([]);
    expect(validateSeasonScoringConfig(mergeStoredSeasonScoringConfig({ unifiedScore: "yes" as never }))).not.toEqual([]);
  });
});

describe("Dominion accrual", () => {
  it("weights ports, structure levels and starbases; a bare rock scores 0", () => {
    expect(dominionPointsFor({ ports: 0, planets: 3, structureLevels: 0, starbases: 0 }, W)).toBe(0);
    expect(dominionPointsFor({ ports: 2, planets: 1, structureLevels: 10, starbases: 1 }, W)).toBe(
      2 * W.pointsPerPort + 10 * W.pointsPerStructureLevel + W.pointsPerStarbase
    );
  });

  it("sums structure levels, ignoring junk", () => {
    expect(structureLevelsOf({ factory: 8, habitat: 3, bogus: "x", neg: -2 })).toBe(11);
    expect(structureLevelsOf(null)).toBe(0);
  });

  it("credits a port to the capturer while a member, else the leader, else nobody", () => {
    const members = new Set(["a", "b"]);
    expect(dominionPortCreditee({ capturedByPlayerId: "b", leaderPlayerId: "a", members })).toBe("b");
    expect(dominionPortCreditee({ capturedByPlayerId: "gone", leaderPlayerId: "a", members })).toBe("a");
    expect(dominionPortCreditee({ capturedByPlayerId: null, leaderPlayerId: "x", members })).toBeNull();
  });
});

describe("#386 the one season score", () => {
  it("is the legacy podium formula exactly when Dominion is 0", () => {
    const legacy = (xp: number, net: number, kills: number) => xp * 10 + Math.floor(net / 1000) + kills * 500;
    for (const [xp, net, kills] of [
      [0, 0, 0],
      [12_345, 9_999, 3],
      [2_988_251, 200_732_500, 248],
    ] as const) {
      expect(seasonScore({ xp, netWorth: net, kills, dominion: 0 })).toBe(legacy(xp, net, kills));
    }
    expect(seasonScore({ xp: 1, netWorth: 0, kills: 0, dominion: 42 })).toBe(52);
  });
});

describe("#392 countdown slot + lead", () => {
  const endAt = new Date("2027-02-14T00:00:00Z");
  it("one slot per remaining day inside the window, none outside", () => {
    expect(dominionStorySlot({ endAt, now: new Date(endAt.getTime() - 8 * DAY), countdownStoryDays: 7 })).toBeNull();
    expect(dominionStorySlot({ endAt, now: new Date(endAt.getTime() - 6.5 * DAY), countdownStoryDays: 7 })).toEqual({ key: "dominion_7", daysLeft: 7 });
    expect(dominionStorySlot({ endAt, now: new Date(endAt.getTime() - HOURS(3)), countdownStoryDays: 7 })).toEqual({ key: "dominion_1", daysLeft: 1 });
    expect(dominionStorySlot({ endAt, now: new Date(endAt.getTime() + 1), countdownStoryDays: 7 })).toBeNull();
    expect(dominionStorySlot({ endAt, now: new Date(endAt.getTime() - DAY), countdownStoryDays: 0 })).toBeNull();
  });

  it("names the leader and the margin; nobody scored = null", () => {
    expect(dominionLead([{ id: "x", name: "X", points: 0 }])).toBeNull();
    expect(dominionLead([
      { id: "a", name: "A", points: 900 },
      { id: "b", name: "B", points: 1_000 },
    ])).toMatchObject({ leader: { id: "b" }, runnerUp: { id: "a" }, margin: 100 });
    expect(dominionLead([{ id: "a", name: "A", points: 5 }])).toMatchObject({ runnerUp: null, margin: 5 });
  });
});

function HOURS(n: number) {
  return n * 3_600_000;
}

describe("ceremony: the next-season awards ride ONLY the pinned rules", () => {
  const players: CeremonyPlayer[] = [
    { playerId: "p1", handle: "Lord", corpId: "c1", xp: 50_000, credits: 1_000, bankCredits: 0, stats: {}, dominion: 9_000, legendRank: 0 },
    { playerId: "p2", handle: "Wing", corpId: "c1", xp: 20_000, credits: 1_000, bankCredits: 0, stats: { planetExportBanked: 777 }, dominion: 100 },
    { playerId: "p3", handle: "Sage", corpId: "c2", xp: 400_000, credits: 1_000, bankCredits: 0, stats: {}, dominion: 5_000, legendRank: 3 },
  ];
  const standings = players.map((p) => ({ playerId: p.playerId, handle: p.handle, score: p.xp, xp: p.xp, credits: p.credits }));
  const NEW = ["dominion", "dominion_corp", "legend_leader", "protection_racket", "colonist"];

  it("without rules: the classic set only (bit-identical to before)", () => {
    const classic = compileSeasonCeremony({ seasonName: "S", players, standings, warWinner: null });
    expect(classic.categoryWinners.map((w) => w.category).filter((c) => NEW.includes(c))).toEqual([]);
  });

  it("with rules: Galactic Dominion (solo + corp), Legend Leader, Protection Racket, Colonist", () => {
    const c = compileSeasonCeremony({
      seasonName: "S",
      players,
      standings,
      warWinner: null,
      rules: { dominionCounts: true, economyAwards: true, levyByCorp: new Map([["c2", 50], ["c1", 10]]) },
    });
    const by = (cat: string) => c.categoryWinners.find((w) => w.category === cat);
    expect(by("dominion")).toMatchObject({ playerId: "p1", value: 9_000, label: "Galactic Dominion" });
    expect(by("dominion_corp")).toMatchObject({ value: 9_100 }); // c1 = 9,000 + 100 > c2 = 5,000
    expect(c.medals.get("p2")!.map((m) => m.category)).toContain("dominion_corp"); // every member
    expect(by("legend_leader")).toMatchObject({ playerId: "p3", value: 3, label: "Legend Leader" });
    expect(by("protection_racket")).toMatchObject({ playerId: "p3", value: 50 });
    expect(by("colonist")).toMatchObject({ playerId: "p2", value: 777 });
  });

  it("nobody past L100 / no levy / no exports → those awards go unawarded", () => {
    const flat = players.map((p) => ({ ...p, legendRank: 0, stats: {} }));
    const c = compileSeasonCeremony({ seasonName: "S", players: flat, standings, warWinner: null, rules: { economyAwards: true } });
    expect(c.categoryWinners.filter((w) => ["legend_leader", "protection_racket", "colonist"].includes(w.category))).toEqual([]);
  });
});
