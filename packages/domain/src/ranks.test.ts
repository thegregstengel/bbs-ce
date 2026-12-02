import { describe, expect, it } from "vitest";
import {
  LEVEL_BADGES,
  RANK_TITLES,
  RANK_TRACKS,
  captainIdentity,
  milestoneBandGaps,
  milestoneLadder,
  nextMilestone,
  paragonProgress,
  paragonXpStepOf,
  rankTitleFor,
  rankTrackOf,
} from "./ranks.js";
import { DEFAULT_PROGRESSION_CONFIG, validateProgressionConfig, xpForLevel } from "./progression.js";
import { DEFAULT_FACTION_CONFIG } from "./factions.js";

describe("rank titles (#346)", () => {
  it("runs L1 → L100 on every track, one step per 5 levels, ascending", () => {
    expect(RANK_TITLES[0]!.minLevel).toBe(1);
    expect(RANK_TITLES[RANK_TITLES.length - 1]!.minLevel).toBe(100);
    for (let i = 1; i < RANK_TITLES.length; i++) {
      expect(RANK_TITLES[i]!.minLevel).toBe(i * 5);
    }
  });

  it("no track repeats a title, and every title is non-empty", () => {
    for (const track of RANK_TRACKS) {
      const names = RANK_TITLES.map((r) => r[track]);
      expect(new Set(names).size).toBe(names.length);
      expect(names.every((n) => n.trim().length > 0)).toBe(true);
    }
  });

  it("track follows the ±dockingHostileThreshold band (±300 shipped)", () => {
    const band = DEFAULT_FACTION_CONFIG.dockingHostileThreshold;
    expect(rankTrackOf(band)).toBe("lawful");
    expect(rankTrackOf(band - 1)).toBe("neutral");
    expect(rankTrackOf(0)).toBe("neutral");
    expect(rankTrackOf(-band + 1)).toBe("neutral");
    expect(rankTrackOf(-band)).toBe("outlaw");
    expect(rankTrackOf(400, { dockingHostileThreshold: 500 })).toBe("neutral");
  });

  it("the top outlaw is the Evil Scourge; levels past 100 keep the top title", () => {
    expect(rankTitleFor(100, "outlaw")).toBe("Evil Scourge");
    expect(rankTitleFor(250, "outlaw")).toBe("Evil Scourge");
    expect(rankTitleFor(1, "lawful")).toBe("Recruit");
    expect(rankTitleFor(4, "lawful")).toBe("Recruit");
    expect(rankTitleFor(5, "lawful")).toBe("Private");
    expect(rankTitleFor(0, "neutral")).toBe("Deckhand");
  });

  it("an alignment swing re-titles live (derived, never stored)", () => {
    const progression = DEFAULT_PROGRESSION_CONFIG;
    const lawful = captainIdentity({ level: 100, xp: 0, alignment: 800 }, { progression });
    const outlaw = captainIdentity({ level: 100, xp: 0, alignment: -800 }, { progression });
    expect(lawful.rankTitle).toBe("Shield of the Federation");
    expect(outlaw.rankTitle).toBe("Evil Scourge");
  });
});

describe("milestone density (#347)", () => {
  it("every 5-level band L1–100 carries a reward on every track — with the shipped gates", () => {
    for (const track of RANK_TRACKS) {
      expect(milestoneBandGaps(milestoneLadder(DEFAULT_PROGRESSION_CONFIG.gates, track))).toEqual([]);
    }
  });

  it("…and even with NO gates at all (titles + badges alone hold the density)", () => {
    for (const track of RANK_TRACKS) {
      expect(milestoneBandGaps(milestoneLadder([], track))).toEqual([]);
    }
  });

  it("the gap detector is honest", () => {
    expect(milestoneBandGaps([{ level: 3, kind: "badge", key: "x", label: "x" }], 10)).toEqual([6]);
  });

  it("the ladder READS gates — it never adds or moves one", () => {
    const before = JSON.stringify(DEFAULT_PROGRESSION_CONFIG.gates);
    const ladder = milestoneLadder(DEFAULT_PROGRESSION_CONFIG.gates, "neutral");
    expect(JSON.stringify(DEFAULT_PROGRESSION_CONFIG.gates)).toBe(before);
    const unlocks = ladder.filter((r) => r.kind === "unlock");
    expect(unlocks).toHaveLength(DEFAULT_PROGRESSION_CONFIG.gates.length);
  });

  it("next milestone is the next level up with all of its rewards", () => {
    const next = nextMilestone(79, DEFAULT_PROGRESSION_CONFIG.gates, "outlaw");
    expect(next?.level).toBe(80);
    expect(next?.rewards.map((r) => r.kind)).toEqual(["unlock", "title", "badge"]);
    expect(next?.rewards.find((r) => r.kind === "title")?.label).toBe("Reaver Lord");
    expect(nextMilestone(100, DEFAULT_PROGRESSION_CONFIG.gates, "outlaw")).toBeNull();
  });

  it("decade badges at L10…L100", () => {
    expect(LEVEL_BADGES.map((b) => b.level)).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  });
});

describe("Legend ranks (#348)", () => {
  const capXp = xpForLevel(100, DEFAULT_PROGRESSION_CONFIG.curve);

  it("nothing below or at the cap", () => {
    expect(paragonProgress(0, DEFAULT_PROGRESSION_CONFIG).rank).toBe(0);
    expect(paragonProgress(capXp, DEFAULT_PROGRESSION_CONFIG).rank).toBe(0);
    expect(paragonProgress(capXp + 99_999, DEFAULT_PROGRESSION_CONFIG)).toEqual({ rank: 0, xpIntoRank: 99_999, xpStep: 100_000 });
  });

  it("+1 per 100k past the cap, with a numbered badge", () => {
    expect(paragonProgress(capXp + 100_000, DEFAULT_PROGRESSION_CONFIG).rank).toBe(1);
    expect(paragonProgress(capXp + 1_250_000, DEFAULT_PROGRESSION_CONFIG)).toEqual({ rank: 12, xpIntoRank: 50_000, xpStep: 100_000 });
    const id = captainIdentity({ level: 100, xp: capXp + 300_000, alignment: 0 }, { progression: DEFAULT_PROGRESSION_CONFIG });
    expect(id.paragon.rank).toBe(3);
    expect(id.badges.at(-1)).toMatchObject({ key: "paragon:3", label: "Legend 3" });
    expect(id.badges.filter((b) => b.key.startsWith("level_"))).toHaveLength(10);
  });

  it("the step is a config knob; stored rows without it read 100,000", () => {
    const { paragonXpStep: _omit, ...legacy } = DEFAULT_PROGRESSION_CONFIG;
    expect(paragonXpStepOf(legacy)).toBe(100_000);
    expect(validateProgressionConfig(legacy)).toEqual([]);
    const fast = { ...DEFAULT_PROGRESSION_CONFIG, paragonXpStep: 10_000 };
    expect(paragonProgress(capXp + 25_000, fast).rank).toBe(2);
    expect(validateProgressionConfig({ ...DEFAULT_PROGRESSION_CONFIG, paragonXpStep: 0 })).toContain(
      "progression: paragonXpStep must be a positive integer"
    );
  });

  it("an uncapped curve has no Legend", () => {
    expect(paragonProgress(10_000_000, { curve: { divisor: 100, maxLevel: null } }).rank).toBe(0);
  });
});
