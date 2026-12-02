/**
 * Seam mapping tests for the Wave 4 field-rot wiring (gaps #28–#39).
 *
 * Each of these fields shipped as a hardcoded `[]` / `null` / `0`, so the
 * point of every case here is the same: the seam now NAMES server data
 * instead of inventing an empty one. tRPC is mocked at services/backend —
 * nothing here talks to a backend.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const feedMock = vi.fn();
const leaderboardMock = vi.fn();
const shipMock = vi.fn();
const meMock = vi.fn();
const seasonCurrentMock = vi.fn();
const publicProfileMock = vi.fn();
const awaySummaryMock = vi.fn();
const factionsMeMock = vi.fn();
const eventsListMock = vi.fn();
const itemsMineMock = vi.fn();

vi.mock("../backend", () => ({
  isPg: () => true,
  trpc: {
    screens: {
      feed: { query: (...a: unknown[]) => feedMock(...a) },
      leaderboard: { query: (...a: unknown[]) => leaderboardMock(...a) },
      ship: { query: (...a: unknown[]) => shipMock(...a) },
    },
    player: { me: { query: (...a: unknown[]) => meMock(...a) } },
    season: { current: { query: (...a: unknown[]) => seasonCurrentMock(...a) } },
    utilities: {
      publicProfile: { query: (...a: unknown[]) => publicProfileMock(...a) },
      awaySummary: { query: (...a: unknown[]) => awaySummaryMock(...a) },
    },
    factions: { me: { query: (...a: unknown[]) => factionsMeMock(...a) } },
    events: { list: { query: (...a: unknown[]) => eventsListMock(...a) } },
    items: { mine: { query: (...a: unknown[]) => itemsMineMock(...a) } },
  },
}));

vi.mock("../../config/firebase", () => ({ auth: { currentUser: null } }));

const storage = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (k: string) => storage.get(k) ?? null,
    setItem: async (k: string, v: string) => void storage.set(k, v),
  },
}));

import {
  getFeedScreenData,
  getLeaderboardScreenData,
  getPlayerPublicProfileAnywhere,
  getShipScreenData,
} from "../screenData";
import { playerGetAwaySummary } from "../actions";

const ME = { enrollment: { player: { id: "p1", galaxyId: "g1", handle: "Me" } } };

beforeEach(() => {
  vi.clearAllMocks();
  storage.clear();
  meMock.mockResolvedValue(ME);
});

describe("gap #29 — 'Your Recent Highlights' is no longer a hardcoded []", () => {
  it("maps screens.feed.highlights through the SAME adapter as the stream", async () => {
    feedMock.mockResolvedValue({
      events: [{ id: 2, eventType: "PlayerJoined", private: false, pinned: false, payload: { handle: "X" }, at: "2026-08-05T00:00:00.000Z" }],
      highlights: [
        {
          id: 1,
          eventType: "CombatResolved",
          private: true,
          pinned: false,
          payload: { attackerHandle: "X", defenderHandle: "Me" },
          at: "2026-08-04T00:00:00.000Z",
          reactions: { fire: 2 },
          myReactions: ["fire"],
        },
      ],
    });
    const res = await getFeedScreenData();
    expect(res.data.recommendations).toHaveLength(1);
    const [rec] = res.data.recommendations;
    // A real FeedItem: severity/category/message all resolved, reactions
    // carried, so the card renders live chips rather than dead ones.
    expect(rec.id).toBe("1"); // toFeedItem stringifies ids for the list keys
    expect(rec.severity).toBe("critical");
    expect(rec.message).toBeTruthy();
    expect(rec.myReactions).toEqual(["fire"]);
  });

  it("an older client payload with no highlights key degrades to an empty reel, not a crash", async () => {
    feedMock.mockResolvedValue({ events: [] });
    const res = await getFeedScreenData();
    expect(res.data.recommendations).toEqual([]);
  });
});

describe("gap #30 — season context on the leaderboard", () => {
  it("shapes season.current onto the card's fields, endDate included", async () => {
    leaderboardMock.mockResolvedValue({ players: [{ playerId: "p1", handle: "Me", score: 10, level: 3 }], corps: [] });
    seasonCurrentMock.mockResolvedValue({
      seasonId: "s1",
      galaxyId: "g1",
      name: "Season One",
      status: "active",
      startAt: "2026-08-01T00:00:00.000Z",
      endAt: "2026-08-31T00:00:00.000Z",
      dayNumber: 12,
      totalDays: 30,
      msRemaining: 1_000,
      currentPlayers: 4,
      maxPlayers: 100,
    });
    const res = await getLeaderboardScreenData();
    expect(res.data.season).toMatchObject({
      name: "Season One",
      endDate: "2026-08-31T00:00:00.000Z",
      dayNumber: 12,
      totalDays: 30,
      currentPlayers: 4,
    });
    expect(res.data.leaderboard.overall[0]).toMatchObject({ rank: 1, displayName: "Me" });
  });

  it("a season lookup failure leaves the rankings intact", async () => {
    leaderboardMock.mockResolvedValue({ players: [], corps: [] });
    seasonCurrentMock.mockRejectedValue(new Error("boom"));
    const res = await getLeaderboardScreenData();
    expect(res.ok).toBe(true);
    expect(res.data.season).toBeNull();
  });
});

describe("gap #28 — the ship screen's Flight Log", () => {
  it("maps the sector view's recentVisits instead of shipping []", async () => {
    factionsMeMock.mockRejectedValue(new Error("n/a"));
    eventsListMock.mockResolvedValue({ events: [] });
    itemsMineMock.mockResolvedValue({});
    shipMock.mockResolvedValue({
      ships: [{ active: true, name: "Ship", classKey: "c", holds: 1, shields: 1, fighters: 1, torps: 1, hull: 1 }],
      cargo: [],
      cargoUsed: 0,
      cargoCapacity: 10,
      sector: {
        number: 7,
        galaxyId: "g1",
        recentVisits: [
          { number: 7, lastVisitedAt: "2026-08-05T00:00:00.000Z", visitCount: 3, region: "fed_core", territory: "federation" },
          { number: 4, lastVisitedAt: "2026-08-04T00:00:00.000Z", visitCount: 1, region: "outer", territory: "unincorporated" },
        ],
      },
      planets: [],
    });
    const res = await getShipScreenData();
    expect(res.data.recentSectors).toEqual([
      { sectorId: "7", galaxyId: "g1", lastVisited: "2026-08-05T00:00:00.000Z", visitCount: 3, sectorType: "fed_core", territory: "federation" },
      { sectorId: "4", galaxyId: "g1", lastVisited: "2026-08-04T00:00:00.000Z", visitCount: 1, sectorType: "outer", territory: "unincorporated" },
    ]);
  });
});

describe("cargo volumes — the server map crosses the seam, no client table", () => {
  it("passes screens.ship.cargoVolumes through untouched (contraband keys included)", async () => {
    factionsMeMock.mockRejectedValue(new Error("n/a"));
    eventsListMock.mockResolvedValue({ events: [] });
    itemsMineMock.mockResolvedValue({});
    shipMock.mockResolvedValue({
      ships: [{ active: true, name: "Ship", classKey: "c", holds: 1, shields: 1, fighters: 1, torps: 1, hull: 1 }],
      cargo: [],
      cargoUsed: 0,
      cargoCapacity: 10,
      cargoVolumes: { fuel: 1, organics: 1, equipment: 3, stolen_equipment: 3 },
      sector: { number: 7, galaxyId: "g1", recentVisits: [] },
      planets: [],
    });
    const res = await getShipScreenData();
    expect(res.data.cargoVolumes).toEqual({ fuel: 1, organics: 1, equipment: 3, stolen_equipment: 3 });
  });

  it("an older payload without the map degrades to {} (every key reads as volume 1 downstream)", async () => {
    factionsMeMock.mockRejectedValue(new Error("n/a"));
    eventsListMock.mockResolvedValue({ events: [] });
    itemsMineMock.mockResolvedValue({});
    shipMock.mockResolvedValue({
      ships: [{ active: true, name: "Ship", classKey: "c", holds: 1, shields: 1, fighters: 1, torps: 1, hull: 1 }],
      cargo: [],
      cargoUsed: 0,
      cargoCapacity: 10,
      sector: { number: 7, galaxyId: "g1", recentVisits: [] },
      planets: [],
    });
    const res = await getShipScreenData();
    expect(res.data.cargoVolumes).toEqual({});
  });
});

describe("gap #39 — public profile engagement + career block", () => {
  it("carries missions/goals/streak and the twelve lifetime fields across the seam", async () => {
    publicProfileMock.mockResolvedValue({
      handle: "Zeb",
      level: 9,
      side: "pirate",
      kills: 3,
      deaths: 1,
      missionsCompleted: 9,
      goalsCompleted: 4,
      bestStreak: 17,
      seasonsPlayed: 2,
      lifetimeStats: { kills: 40, pvpWins: 8, pvpLosses: 3, tradesCompleted: 250 },
      roles: [],
      insignia: [],
    });
    const res = await getPlayerPublicProfileAnywhere({ playerId: "p2" });
    expect(res.data).toMatchObject({
      faction: "Pirate",
      missionsCompleted: 9,
      goalsCompleted: 4,
      bestStreak: 17,
      seasonsPlayed: 2,
    });
    expect(res.data.lifetimeStats).toMatchObject({ pvpWins: 8, pvpLosses: 3 });
  });
});

describe("gap #36 — away summary turn tally + expiring missions", () => {
  it("takes the refill count and cap from the server and renders expiry warnings", async () => {
    const since = new Date(Date.now() - 25 * 3_600_000).toISOString();
    storage.set("bbs_pg_away_since", since);
    awaySummaryMock.mockResolvedValue({
      eventCounts: {},
      events: [],
      planetsReadyToCollect: [],
      turns: 40,
      maxTurns: 300,
      refillsWhileAway: 7,
      expiringMissions: [
        { id: "e1", title: "Daily Haul", type: "daily", unclaimedReward: true, expiresAt: "2026-08-05T09:00:00.000Z", hoursUntilExpiry: 3 },
      ],
    });
    const res = await playerGetAwaySummary();
    // An otherwise silent galaxy still shows the modal — an expiring reward
    // is the whole reason to interrupt someone on launch.
    expect(res.data.hasContent).toBe(true);
    expect(res.data.summary.turns).toEqual({ available: 40, max: 300, refillsWhileAway: 7, banked: null });
    expect(res.data.summary.expiringMissions.total).toBe(1);
    expect(res.data.summary.expiringMissions.items[0]).toMatchObject({
      id: "e1",
      title: "Daily Haul — reward unclaimed",
      hoursUntilExpiry: 3,
    });
  });

  it("#368: passes the server's passive lines through and lets them carry the modal", async () => {
    storage.set("bbs_pg_away_since", new Date(Date.now() - 25 * 3_600_000).toISOString());
    awaySummaryMock.mockResolvedValue({
      eventCounts: {},
      events: [],
      planetsReadyToCollect: [],
      planetsStorageFull: [{ id: "p1", name: "Kepler" }],
      turns: 500,
      maxTurns: 1000,
      refillsWhileAway: 2,
      turnsBanked: 500,
      expiringMissions: [],
      lines: [
        { key: "turns_banked", tone: "gain", amount: 500, text: "+500 turns banked (bank holds up to 1,000)" },
        { key: "planet_storage_full", tone: "warn", amount: null, text: "Storage FULL on Kepler — the dividend has stopped" },
        { key: "heat_cooled", tone: "bogus", amount: 3, text: "A future line" },
      ],
    });
    const res = await playerGetAwaySummary();
    expect(res.data.hasContent).toBe(true);
    expect(res.data.summary.turns.banked).toBe(500);
    expect(res.data.summary.lines.map((l: { text: string }) => l.text)).toEqual([
      "+500 turns banked (bank holds up to 1,000)",
      "Storage FULL on Kepler — the dividend has stopped",
      "A future line",
    ]);
    // An unknown tone degrades to info, never breaks the render.
    expect(res.data.summary.lines[2].tone).toBe("info");
    // The server worded storage-full as a line — no duplicate feed item.
    expect(res.data.summary.feed.items).toEqual([]);
  });

  it("stays quiet when nothing happened and nothing is lapsing", async () => {
    storage.set("bbs_pg_away_since", new Date(Date.now() - 25 * 3_600_000).toISOString());
    awaySummaryMock.mockResolvedValue({
      eventCounts: {},
      events: [],
      planetsReadyToCollect: [],
      turns: 40,
      maxTurns: 300,
      refillsWhileAway: 7,
      expiringMissions: [],
    });
    const res = await playerGetAwaySummary();
    expect(res.data.hasContent).toBe(false);
  });
});
