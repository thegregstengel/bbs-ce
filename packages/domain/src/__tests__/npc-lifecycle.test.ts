/**
 * NPC living-world lite — pure helpers (BFS pathing, rumor fuzz) and the
 * named_npcs@v2 generator pass. Everything deterministic under seeded RNG.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_NAMED_NPC_ROSTER,
  DEFAULT_NPC_LIFECYCLE,
  DEFAULT_NPC_TABLES,
  bfsBall,
  bfsNextHop,
  buildAdjacency,
  namedNpcPassV2,
  npcLifecycleOf,
  pickRumorSector,
  pickTraderDestination,
  seededRng,
  validateNamedNpcRoster,
  validateNpcTables,
  type GeneratedSector,
  type NpcTablesConfig,
  type Region,
} from "../index.js";

/** Line graph 0↔1↔2↔…↔n (bidirectional). */
function line(n: number) {
  const links: Array<{ fromSector: number; toSector: number }> = [];
  for (let i = 0; i < n; i++) links.push({ fromSector: i, toSector: i + 1 }, { fromSector: i + 1, toSector: i });
  return buildAdjacency(links);
}

describe("adjacency + BFS helpers", () => {
  it("buildAdjacency respects link direction (one-way stays one-way)", () => {
    const adjacency = buildAdjacency([{ fromSector: 1, toSector: 2 }]);
    expect(adjacency.get(1)).toEqual([2]);
    expect(adjacency.get(2)).toBeUndefined();
  });

  it("bfsBall maps depths and honors the node cap", () => {
    const ball = bfsBall(line(10), 0, 3, 1000);
    expect(ball.get(0)).toBe(0);
    expect(ball.get(3)).toBe(3);
    expect(ball.has(4)).toBe(false); // beyond maxDepth
    expect(bfsBall(line(10), 0, 10, 4).size).toBe(4); // node cap bites
  });

  it("bfsNextHop returns the first hop of a shortest path; null when unreachable", () => {
    expect(bfsNextHop(line(10), 2, 7, 1000)).toBe(3);
    expect(bfsNextHop(line(10), 7, 2, 1000)).toBe(6);
    expect(bfsNextHop(line(10), 3, 3, 1000)).toBeNull(); // already there
    const oneWay = buildAdjacency([{ fromSector: 5, toSector: 4 }]);
    expect(bfsNextHop(oneWay, 4, 5, 1000)).toBeNull(); // no path back
  });

  it("pickTraderDestination picks a port inside the hop band, null when none", () => {
    const lifecycle = { traderHopsMin: 3, traderHopsMax: 10, bfsMaxNodes: 1000 };
    // Ports at 1 (too close) and 5 (in band) — only 5 is eligible from 0.
    const dest = pickTraderDestination(line(12), 0, new Set([1, 5]), lifecycle, seededRng(7));
    expect(dest).toBe(5);
    expect(pickTraderDestination(line(12), 0, new Set([1]), lifecycle, seededRng(7))).toBeNull();
    expect(pickTraderDestination(line(12), 0, new Set(), lifecycle, seededRng(7))).toBeNull();
  });

  it("pickRumorSector fuzzes within the hop ball and never reports the exact sector", () => {
    const adjacency = line(20);
    const rng = seededRng(11);
    for (let i = 0; i < 50; i++) {
      const near = pickRumorSector(adjacency, 10, 2, rng);
      expect(near).not.toBe(10);
      expect(Math.abs(near - 10)).toBeLessThanOrEqual(2);
    }
    // Isolated sector: nothing else to blame — falls back to the exact one.
    expect(pickRumorSector(buildAdjacency([]), 3, 2, rng)).toBe(3);
  });
});

describe("npc_tables lifecycle config", () => {
  it("npcLifecycleOf merges stored partials over the shipped defaults", () => {
    const config = { ...DEFAULT_NPC_TABLES, lifecycle: { ttlMinutes: 60 } } as NpcTablesConfig;
    const merged = npcLifecycleOf(config);
    expect(merged.ttlMinutes).toBe(60);
    expect(merged.wanderChance).toBe(DEFAULT_NPC_LIFECYCLE.wanderChance);
    // Live rows predate the block entirely — defaults apply wholesale.
    const { lifecycle: _omit, ...legacy } = DEFAULT_NPC_TABLES;
    expect(npcLifecycleOf(legacy as NpcTablesConfig)).toEqual(DEFAULT_NPC_LIFECYCLE);
  });

  it("defaults validate; bad lifecycle knobs are caught", () => {
    expect(validateNpcTables(DEFAULT_NPC_TABLES)).toEqual([]);
    const broken = structuredClone(DEFAULT_NPC_TABLES);
    broken.lifecycle = { ttlMinutes: 0, wanderChance: 2, traderHopsMin: 5, traderHopsMax: 3 };
    const errors = validateNpcTables(broken);
    expect(errors.some((e) => e.includes("ttlMinutes"))).toBe(true);
    expect(errors.some((e) => e.includes("wanderChance"))).toBe(true);
    expect(errors.some((e) => e.includes("traderHops"))).toBe(true);
  });
});

/** A sector for each region so every roam band has a pool. */
function sectorsAcrossRegions(perRegion = 4): GeneratedSector[] {
  const regions: Region[] = ["fed_core", "fed_space", "inner", "middle", "outer", "outer_rim"];
  const out: GeneratedSector[] = [];
  let n = 0;
  for (const region of regions) {
    for (let i = 0; i < perRegion; i++) {
      out.push({
        number: n,
        gridX: n,
        gridY: 0,
        region,
        territory: region.startsWith("fed") ? "federation" : "unincorporated",
        safeZone: n === 0,
      });
      n++;
    }
  }
  return out;
}

describe("named_npcs@v2 pass", () => {
  it("the default roster is 5 pirates + 5 federation officers + 2 merchant princes and validates", () => {
    // The two TRADER rows are the §6 merchant princes (mercenaries &
    // trader-interactions spec) — robbable once, deep manifests, public news.
    expect(DEFAULT_NAMED_NPC_ROSTER).toHaveLength(12);
    expect(DEFAULT_NAMED_NPC_ROSTER.filter((s) => s.npcType === "PIRATE")).toHaveLength(5);
    expect(DEFAULT_NAMED_NPC_ROSTER.filter((s) => s.npcType === "PATROL")).toHaveLength(5);
    expect(DEFAULT_NAMED_NPC_ROSTER.filter((s) => s.npcType === "TRADER")).toHaveLength(2);
    expect(validateNamedNpcRoster(DEFAULT_NAMED_NPC_ROSTER)).toEqual([]);
  });

  it("places every roster NPC deterministically inside its roam band", () => {
    const sectors = sectorsAcrossRegions();
    const byNumber = new Map(sectors.map((s) => [s.number, s]));
    const a = namedNpcPassV2(1234, { roster: DEFAULT_NAMED_NPC_ROSTER }, sectors);
    const b = namedNpcPassV2(1234, { roster: DEFAULT_NAMED_NPC_ROSTER }, sectors);
    expect(a).toEqual(b); // same seed ⇒ byte-identical
    expect(a).toHaveLength(12);
    for (const npc of a) {
      const spec = DEFAULT_NAMED_NPC_ROSTER.find((s) => s.name === npc.name)!;
      expect(spec.roamRegions).toContain(byNumber.get(npc.sectorNumber)!.region); // in band
      expect(npc.behavior.roamRegions).toEqual(spec.roamRegions); // band rides the row
      expect(npc.title).toBe(spec.title);
      expect(npc.bounty).toBe(spec.bounty);
    }
    const c = namedNpcPassV2(9999, { roster: DEFAULT_NAMED_NPC_ROSTER }, sectors);
    expect(c.map((n) => n.sectorNumber)).not.toEqual(a.map((n) => n.sectorNumber)); // seed matters
  });

  it("maps roles to concrete knobs: stats profile, behavior flags, rumor frequency", () => {
    const out = namedNpcPassV2(42, { roster: DEFAULT_NAMED_NPC_ROSTER }, sectorsAcrossRegions());
    const vex = out.find((n) => n.name === "Redmaw Vex")!;
    expect(vex.tier).toBe(5);
    expect(vex.stats).toMatchObject({ fighters: 600, shields: 500, torps: 100 }); // pirate T5 baseline
    expect(vex.bounty).toBe(150_000);
    const hessa = out.find((n) => n.name === "Iron Hessa")!;
    expect((hessa.stats as { escape?: number }).escape).toBe(0.6); // high escape
    const kord = out.find((n) => n.name === "Blackline Kord")!;
    expect(kord.behavior.contrabandDrop).toEqual({ key: "stolen_equipment", units: 10 });
    const quill = out.find((n) => n.name === "Saber Quill")!;
    expect(quill.behavior.rumorFrequency).toBe(0.25); // hard to track
    const tally = out.find((n) => n.name === "Grim Tally")!;
    expect(tally.behavior.alwaysAmbush).toBe(true);
    const vale = out.find((n) => n.name === "Adm. Aster Vale")!;
    expect(vale.npcType).toBe("PATROL");
    expect(vale.stats).toMatchObject({ fighters: 750, shields: 700, torps: 125 }); // patrol T5 baseline
    expect(vale.bounty).toBe(0);
  });

  it("falls back to any non-safe sector when a roam band has no pool (tiny galaxies)", () => {
    const sectors: GeneratedSector[] = [
      { number: 0, gridX: 0, gridY: 0, region: "fed_core", territory: "federation", safeZone: true },
      { number: 1, gridX: 1, gridY: 0, region: "middle", territory: "unincorporated", safeZone: false },
    ];
    const out = namedNpcPassV2(7, { roster: DEFAULT_NAMED_NPC_ROSTER }, sectors);
    for (const npc of out) expect(npc.sectorNumber).toBe(1); // never the safe zone
  });

  it("validateNamedNpcRoster rejects bad regions, tiers and rumor frequencies", () => {
    expect(validateNamedNpcRoster([])).toEqual(["named_npcs roster: must be a non-empty array"]);
    const errors = validateNamedNpcRoster([
      {
        name: "Bad Bart",
        title: "the Broken",
        npcType: "PIRATE",
        tier: 9,
        roamRegions: ["LAWLESS" as Region],
        bounty: -1,
        behavior: { rumorFrequency: 3 },
      },
    ]);
    expect(errors.some((e) => e.includes("tier"))).toBe(true);
    expect(errors.some((e) => e.includes("unknown region LAWLESS"))).toBe(true);
    expect(errors.some((e) => e.includes("bounty"))).toBe(true);
    expect(errors.some((e) => e.includes("rumorFrequency"))).toBe(true);
  });
});
