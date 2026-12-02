/**
 * Public stats builder — pure unit tests (no database).
 *
 * The one invariant that matters: NOTHING but handles and bucketed numbers
 * reaches the open web. The strict contracts do the enforcing; these tests
 * pin the mapping the site relies on.
 */
import { describe, expect, it } from "vitest";
import { buildPublicStats, type PublicStatsInput } from "@bbs/jobs";
import { publicSeasonDoc, publicStatsDoc } from "@bbs/contracts";

/** Column names that must never appear anywhere in either document. */
const FORBIDDEN_KEYS = ["playerId", "userId", "email", "sectorNumber", "bankCredits", "cloakedUntil", "standing", "alignment", "inventory", "corpId", "uid"];

function keysDeep(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysDeep(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysDeep(v, out);
    }
  }
  return out;
}

const NOW = new Date("2026-09-23T12:00:00Z");
const day = 86_400_000;

function season(over: Partial<PublicStatsInput["seasons"][number]> = {}): PublicStatsInput["seasons"][number] {
  return {
    id: "s3",
    name: "Season 3",
    startAt: new Date(NOW.getTime() - 10 * day),
    endAt: new Date(NOW.getTime() + 21 * day),
    maxPlayers: 250,
    sectorCount: 500,
    pvpEnabled: true,
    currentPlayers: 128,
    leaders: [
      { handle: "Ripley", level: 42, xp: 90_000, credits: 1_234_567, bankCredits: 10 },
      { handle: "Dallas", level: 30, xp: 50_000, credits: 999, bankCredits: 0 },
    ],
    ...over,
  };
}

describe("buildPublicStats", () => {
  it("maps the featured season onto the site HUD contract", () => {
    const { season: doc, stats } = buildPublicStats({ now: NOW, seasons: [season()], past: [] });
    expect(doc).toEqual({
      generatedAt: NOW.toISOString(),
      status: "Active",
      name: "Season 3",
      ends: new Date(NOW.getTime() + 21 * day).toISOString(),
      players: 128,
      player_cap: 250,
      sectors: 500,
    });
    expect(stats.seasons).toHaveLength(1);
    expect(stats.seasons[0]!.daysLeft).toBe(21);
    expect(stats.seasons[0]!.leaders).toEqual([
      { rank: 1, handle: "Ripley", level: 42, xp: 90_000, credits: 1_200_000 }, // bucketed: 1,234,577 → 1.2M
      { rank: 2, handle: "Dallas", level: 30, xp: 50_000, credits: 990 },
    ]);
  });

  it("reads Between seasons with every field null when nothing is joinable", () => {
    const { season: doc, stats } = buildPublicStats({ now: NOW, seasons: [], past: [] });
    expect(doc.status).toBe("Between seasons");
    expect(doc.name).toBeNull();
    expect(doc.ends).toBeNull();
    expect(doc.players).toBeNull();
    expect(stats.seasons).toEqual([]);
  });

  it("flips to Ending soon inside the 7-day window and never goes negative when overdue", () => {
    const soon = buildPublicStats({ now: NOW, seasons: [season({ endAt: new Date(NOW.getTime() + 3 * day) })], past: [] });
    expect(soon.season.status).toBe("Ending soon");
    expect(soon.stats.seasons[0]!.daysLeft).toBe(3);
    const overdue = buildPublicStats({ now: NOW, seasons: [season({ endAt: new Date(NOW.getTime() - day) })], past: [] });
    expect(overdue.season.status).toBe("Ending soon");
    expect(overdue.stats.seasons[0]!.daysLeft).toBe(0);
    const open = buildPublicStats({ now: NOW, seasons: [season({ endAt: null })], past: [] });
    expect(open.season.status).toBe("Active");
    expect(open.season.ends).toBeNull();
    expect(open.stats.seasons[0]!.daysLeft).toBeNull();
  });

  it("features the FIRST season (newest) and lists the rest", () => {
    const { season: doc, stats } = buildPublicStats({
      now: NOW,
      seasons: [season({ id: "new", name: "Newest" }), season({ id: "old", name: "Older" })],
      past: [],
    });
    expect(doc.name).toBe("Newest");
    expect(stats.seasons.map((s) => s.id)).toEqual(["new", "old"]);
  });

  it("re-projects the ceremony topBoard: playerIds dropped, credits bucketed, capped at 10", () => {
    const topBoard = Array.from({ length: 15 }, (_, i) => ({
      playerId: `uuid-${i}`,
      handle: `cap${i}`,
      score: 1000 - i,
      xp: 1000 - i,
      credits: 123_456 + i,
    }));
    const { stats } = buildPublicStats({
      now: NOW,
      seasons: [],
      past: [{ id: "s2", name: "Season 2", headline: "Ripley took the crown", endedAt: NOW, playerCount: 77, topBoard }],
    });
    expect(stats.past).toHaveLength(1);
    const p = stats.past[0]!;
    expect(p.champion).toEqual({ rank: 1, handle: "cap0", level: null, xp: 1000, credits: 120_000 });
    expect(p.topBoard).toHaveLength(10);
    expect(p.topBoard[9]!.rank).toBe(10);
    expect(keysDeep(stats).has("playerId")).toBe(false);
  });

  it("tolerates a malformed topBoard rather than failing the whole publish", () => {
    const { stats } = buildPublicStats({
      now: NOW,
      seasons: [],
      past: [{ id: "s1", name: "S1", headline: "h", endedAt: NOW, playerCount: 1, topBoard: { not: "an array" } }],
    });
    expect(stats.past[0]!.topBoard).toEqual([]);
    expect(stats.past[0]!.champion).toBeNull();
  });

  it("never carries a forbidden key and round-trips the strict contracts", () => {
    const docs = buildPublicStats({
      now: NOW,
      seasons: [season()],
      past: [{ id: "s2", name: "S2", headline: "h", endedAt: NOW, playerCount: 3, topBoard: [{ playerId: "x", handle: "a", score: 1, xp: 1, credits: 1 }] }],
    });
    for (const doc of [docs.season, docs.stats]) {
      const keys = keysDeep(doc);
      for (const k of FORBIDDEN_KEYS) expect(keys.has(k), `forbidden key ${k}`).toBe(false);
    }
    expect(() => publicSeasonDoc.parse(JSON.parse(JSON.stringify(docs.season)))).not.toThrow();
    expect(() => publicStatsDoc.parse(JSON.parse(JSON.stringify(docs.stats)))).not.toThrow();
    // The strict schema is the guard: a stray key is a throw, not a leak.
    expect(() => publicSeasonDoc.parse({ ...docs.season, playerId: "leak" })).toThrow();
  });
});
