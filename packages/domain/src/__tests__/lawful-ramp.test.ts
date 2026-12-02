/**
 * THE LAWFUL RAMP (v2.0.8). A law-abiding captain must have a real, repeatable
 * path to Federation membership. Before this suite the ramp was accidentally
 * zeroed on every leg at once: clean customs scans paid nothing, defensive
 * kills paid nothing, and no shipped mission template set an alignment reward
 * — leaving ~150 hand-fed scans as the only route to +300.
 *
 * These assertions are deliberately loose about the exact numbers (rebalance
 * freely) and strict about the ramp existing at all.
 */
import { describe, it, expect } from "vitest";
import {
  ADHOC_TEMPLATES,
  ALIGNMENT_REWARD_MAX,
  COMBAT_CONFIG,
  DAILY_TEMPLATES,
  DEFAULT_CAPTURE_CONFIG,
  DEFAULT_SMUGGLING_CONFIG,
  SEASON_TEMPLATES,
  cleanScanAlignment,
  portSiegeAlignmentDelta,
  resolveCombat,
  validateEventTemplates,
  type CombatParticipant,
  type Rng,
  type SmugglingConfig,
} from "../index.js";

function seededRng(seed: number): Rng {
  let s = seed >>> 0;
  const next = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  next();
  next();
  next();
  return next;
}

function participant(overrides: Partial<CombatParticipant> = {}): CombatParticipant {
  return {
    id: "p1",
    alignment: "neutral",
    xpTier: 2,
    region: "middle",
    fighters: 50,
    shields: 100,
    torpedoes: 10,
    hull: 100,
    role: {
      offense: 1.0,
      defense: 1.0,
      escapeRating: 0.4,
      basePower: 200,
      lootFactor: { credits: 0.25, cargo: 0.3 },
      creditCap: 20000,
    },
    isPlayer: true,
    ...overrides,
  };
}

const alignmentOf = (t: { rewards: { alignment?: number } }) => t.rewards.alignment ?? 0;

describe("lawful ramp", () => {
  it("dailies are THE ramp: an ungated lawful daily slate clears +300 inside a week", () => {
    const lawfulDaily = DAILY_TEMPLATES.filter((t) => !t.faction && alignmentOf(t) > 0);
    const perDay = lawfulDaily.reduce((sum, t) => sum + alignmentOf(t), 0);
    expect(lawfulDaily.length).toBeGreaterThanOrEqual(4);
    expect(perDay).toBeGreaterThan(0);
    // Federation membership is +500; the first meaningful gate is +300. Even a
    // player who only ever claims the ungated lawful dailies must get there in
    // a week of ordinary play.
    expect(perDay * 7).toBeGreaterThanOrEqual(300);
  });

  it("every slate carries alignment in both directions, inside the ±30 band", () => {
    for (const slate of [DAILY_TEMPLATES, SEASON_TEMPLATES, ADHOC_TEMPLATES]) {
      expect(validateEventTemplates(slate)).toEqual([]);
      const rewards = slate.map(alignmentOf);
      expect(rewards.some((a) => a > 0)).toBe(true);
      expect(rewards.some((a) => a < 0)).toBe(true);
      for (const a of rewards) expect(Math.abs(a)).toBeLessThanOrEqual(ALIGNMENT_REWARD_MAX);
    }
  });

  it("mission flavor matches the sign: pirate hunting pays lawful, contraband bleeds", () => {
    const byKey = Object.fromEntries([...DAILY_TEMPLATES, ...SEASON_TEMPLATES, ...ADHOC_TEMPLATES].map((t) => [t.key, t]));
    for (const key of ["hunt-pirates", "cull-raiders", "fed-patrol-sweep", "high-commands-charge", "invasion"]) {
      expect(alignmentOf(byKey[key]!)).toBeGreaterThan(0);
    }
    for (const key of ["black-ledger", "raid-traders", "syndicate-toll", "black-flag-council", "smugglers-moon"]) {
      expect(alignmentOf(byKey[key]!)).toBeLessThan(0);
    }
  });

  it("a clean customs scan pays — including on galaxies whose stored config predates the knob", () => {
    expect(cleanScanAlignment(DEFAULT_SMUGGLING_CONFIG)).toBeGreaterThan(0);
    const legacy = { ...DEFAULT_SMUGGLING_CONFIG } as SmugglingConfig;
    delete legacy.alignmentCleanScan;
    expect(cleanScanAlignment(legacy)).toBeGreaterThan(0);
    // The cooldown IS the anti-farm — it must stay a real gate.
    expect(DEFAULT_SMUGGLING_CONFIG.scanCooldownMinutes).toBeGreaterThanOrEqual(1);
  });

  it("beating off a PIRATE aggressor pays the defender — NPC ambushes included", () => {
    const pirateNpc = participant({ id: "npc", isPlayer: false, alignment: "pirate", fighters: 1 });
    const defender = participant({ id: "d", fighters: 5000 });
    for (let seed = 1; seed <= 50; seed++) {
      const r = resolveCombat(pirateNpc, defender, { allowRetreat: false, rng: seededRng(seed) });
      if (r.winner !== "defender") continue;
      expect(r.effects.alignment.defenderDelta).toBe(COMBAT_CONFIG.SELF_DEFENSE_ALIGNMENT);
      expect(r.effects.alignment.defenderDelta).toBeGreaterThan(0);
      // The aggressor is an NPC — attacker deltas stay untouched.
      expect(r.effects.alignment.attackerDelta).toBe(0);
      return;
    }
    throw new Error("defender never survived a 1-fighter pirate — fixture is wrong");
  });

  it("losing to a pirate still pays the defender nothing (the reward is for surviving)", () => {
    const pirateNpc = participant({ id: "npc", isPlayer: false, alignment: "pirate", fighters: 100000 });
    const defender = participant({ id: "d", fighters: 1, shields: 0, torpedoes: 0 });
    for (let seed = 1; seed <= 50; seed++) {
      const r = resolveCombat(pirateNpc, defender, { allowRetreat: false, rng: seededRng(seed) });
      if (r.winner !== "attacker") continue;
      expect(r.effects.alignment.defenderDelta).toBe(0);
      return;
    }
    throw new Error("defender never lost to a 100k-fighter pirate — fixture is wrong");
  });

  it("sieging a Federation port costs more than sieging a nobody (factions spec)", () => {
    const fed = portSiegeAlignmentDelta(DEFAULT_CAPTURE_CONFIG, "federation");
    const neutral = portSiegeAlignmentDelta(DEFAULT_CAPTURE_CONFIG, "trading_post");
    const underworld = portSiegeAlignmentDelta(DEFAULT_CAPTURE_CONFIG, "pirate");
    expect(fed).toBe(-25);
    expect(neutral).toBe(-10);
    expect(underworld).toBeGreaterThan(0);
    expect(fed).toBeLessThan(neutral);
    // Live galaxies whose stored capture config predates the knob still pay it.
    const legacy = { ...DEFAULT_CAPTURE_CONFIG };
    delete legacy.alignmentDeltaFederationPort;
    expect(portSiegeAlignmentDelta(legacy, "federation")).toBe(-25);
  });
});
