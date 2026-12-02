/**
 * The first hour (#345 / #427): the Captain's Log ladder, the pace estimate,
 * and the guided first trade run.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROGRESSION_CONFIG,
  LEVEL_GATE_DESCRIPTIONS,
  bfsPath,
  buildAdjacency,
  describeGate,
  planTradeRoute,
  unlockLadder,
  xpForLevel,
  xpPaceFromHistory,
  type RoutePort,
} from "../index.js";

describe("Captain's Log ladder", () => {
  it("every shipped gate has real copy (no fallback text on the launch ladder)", () => {
    for (const g of DEFAULT_PROGRESSION_CONFIG.gates) {
      expect(LEVEL_GATE_DESCRIPTIONS[`${g.contentKind}:${g.contentKey}`], `${g.contentKind}:${g.contentKey}`).toBeDefined();
    }
  });

  it("a gate a season adds without copy still renders", () => {
    expect(describeGate({ contentKind: "action", contentKey: "warp_gate_build" }).title).toBe("Warp gate build");
  });

  it("orders by level, prices XP off THIS season's curve, and projects days at the pace", () => {
    const config = DEFAULT_PROGRESSION_CONFIG;
    const ladder = unlockLadder(config, 0, 1_000);
    expect(ladder.map((s) => s.minLevel)).toEqual([...ladder.map((s) => s.minLevel)].sort((a, b) => a - b));
    const first = ladder[0]!;
    expect(first.minLevel).toBe(5);
    expect(first.xpRequired).toBe(xpForLevel(5, config.curve));
    expect(first.xpToGo).toBe(first.xpRequired);
    expect(first.daysAtPace).toBeCloseTo(first.xpRequired / 1_000);
    expect(ladder.every((s) => !s.unlocked)).toBe(true);
  });

  it("marks cleared gates unlocked with nothing to go", () => {
    const xp = xpForLevel(9, DEFAULT_PROGRESSION_CONFIG.curve);
    const ladder = unlockLadder(DEFAULT_PROGRESSION_CONFIG, xp, 500);
    for (const s of ladder) {
      expect(s.unlocked).toBe(s.minLevel <= 9);
      if (s.unlocked) expect(s.xpToGo).toBe(0);
    }
  });

  it("a zero pace never divides by zero", () => {
    expect(unlockLadder(DEFAULT_PROGRESSION_CONFIG, 0, 0)[0]!.daysAtPace).toBeNull();
  });
});

describe("XP pace", () => {
  const now = new Date("2026-10-07T15:00:00Z");

  it("a captain who joined today gets the season's reference rate", () => {
    const pace = xpPaceFromHistory({
      daily: [{ day: "2026-10-07", gained: 200 }],
      joinedAt: new Date("2026-10-07T14:40:00Z"),
      now,
      referenceXpPerDay: 4_500,
    });
    expect(pace).toEqual({ xpPerDay: 4_500, source: "reference", daysMeasured: 0 });
  });

  it("averages FULL days since joining, ignoring today and pre-join days", () => {
    const pace = xpPaceFromHistory({
      daily: [
        { day: "2026-10-05", gained: 3_000 },
        { day: "2026-10-06", gained: 1_000 },
        { day: "2026-10-07", gained: 9_999 }, // today — in progress
      ],
      joinedAt: new Date("2026-10-05T20:00:00Z"),
      now,
      referenceXpPerDay: 4_500,
    });
    expect(pace).toEqual({ xpPerDay: 2_000, source: "recent", daysMeasured: 2 });
  });

  it("caps the window at seven days", () => {
    const daily = Array.from({ length: 20 }, (_, i) => ({
      day: new Date(Date.UTC(2026, 8, 18 + i)).toISOString().slice(0, 10),
      gained: 700,
    }));
    const pace = xpPaceFromHistory({ daily, joinedAt: new Date("2026-09-01T00:00:00Z"), now, referenceXpPerDay: 4_500 });
    expect(pace.daysMeasured).toBe(7);
    expect(pace.xpPerDay).toBe(700);
  });

  it("an idle week falls back to the reference rate rather than 'never'", () => {
    const pace = xpPaceFromHistory({ daily: [], joinedAt: new Date("2026-09-01T00:00:00Z"), now, referenceXpPerDay: 4_500 });
    expect(pace.source).toBe("reference");
  });
});

describe("guided first trade run", () => {
  // 0 ↔ 1 ↔ 2 ↔ 3 (a line), both directions.
  const adjacency = buildAdjacency(
    [
      [0, 1],
      [1, 2],
      [2, 3],
    ].flatMap(([a, b]) => [
      { fromSector: a!, toSector: b! },
      { fromSector: b!, toSector: a! },
    ])
  );
  const port = (id: string, sector: number, quotes: RoutePort["quotes"]): RoutePort => ({
    portId: id,
    name: id,
    archetype: "standard",
    sectorNumber: sector,
    taxRate: 0.05,
    feePct: 0.01,
    quotes,
  });
  const ports = [
    port("dock", 0, [
      { commodity: "fuel", sells: true, stock: 10_000, buyPrice: 125, sellPrice: 112 },
      { commodity: "organics", sells: true, stock: 10_000, buyPrice: 150, sellPrice: 135 },
    ]),
    port("agri", 2, [
      { commodity: "fuel", sells: false, stock: 100, buyPrice: 160, sellPrice: 150 },
      { commodity: "organics", sells: true, stock: 10_000, buyPrice: 75, sellPrice: 67 },
    ]),
    port("fed", 3, [
      { commodity: "fuel", sells: true, stock: 10_000, buyPrice: 150, sellPrice: 135 },
      { commodity: "organics", sells: true, stock: 10_000, buyPrice: 170, sellPrice: 153 },
    ]),
  ];

  it("bfsPath walks the line and excludes the start", () => {
    expect(bfsPath(adjacency, 0, 3)).toEqual([1, 2, 3]);
    expect(bfsPath(adjacency, 2, 2)).toEqual([]);
    expect(bfsPath(adjacency, 0, 99)).toBeNull();
  });

  it("with empty holds: the best profit-per-turn buy → sell run, sized to holds and credits", () => {
    const hint = planTradeRoute({ adjacency, from: 0, ports, freeVolume: 20, credits: 5_000, volumes: {}, cargo: [] });
    expect(hint?.kind).toBe("buy");
    if (hint?.kind !== "buy") return;
    // Organics at the agri port (75) → the fed port (153) beats anything from the dock.
    expect(hint.commodity).toBe("organics");
    expect(hint.buy.portId).toBe("agri");
    expect(hint.sell.portId).toBe("fed");
    expect(hint.pathToBuy).toEqual([1, 2]);
    expect(hint.pathToSell).toEqual([3]);
    expect(hint.units).toBe(20);
    // Reported the way the sale reports it: against the rounded per-unit basis.
    expect(Math.abs(hint.estProfit - (hint.estProceeds - hint.estCost))).toBeLessThanOrEqual(hint.units);
    expect(hint.estProfit).toBeGreaterThan(0);
  });

  it("never plans a buy the captain cannot afford", () => {
    const hint = planTradeRoute({ adjacency, from: 0, ports, freeVolume: 20, credits: 400, volumes: {}, cargo: [] });
    if (hint?.kind !== "buy") throw new Error("expected a buy plan");
    expect(hint.estCost).toBeLessThanOrEqual(400);
  });

  it("carrying cargo: where to sell it at a profit over its cost basis, per turn spent", () => {
    const hint = planTradeRoute({
      adjacency,
      from: 0,
      ports,
      freeVolume: 0,
      credits: 0,
      volumes: {},
      cargo: [{ commodity: "organics", units: 20, avgCost: 80 }],
    });
    expect(hint?.kind).toBe("sell");
    if (hint?.kind !== "sell") return;
    // The dock pays less than the fed port, but right here: +938 in one turn
    // beats +1,277 over four.
    expect(hint.sell.portId).toBe("dock");
    expect(hint.path).toEqual([]);
    expect(hint.estProfit).toBe(938);
  });

  it("returns null when nothing in reach turns a profit", () => {
    const flat = [port("a", 0, [{ commodity: "fuel", sells: true, stock: 100, buyPrice: 100, sellPrice: 90 }]), port("b", 1, [{ commodity: "fuel", sells: true, stock: 100, buyPrice: 100, sellPrice: 90 }])];
    expect(planTradeRoute({ adjacency, from: 0, ports: flat, freeVolume: 20, credits: 5_000, volumes: {}, cargo: [] })).toBeNull();
  });
});
