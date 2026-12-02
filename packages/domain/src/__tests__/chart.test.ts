/** STARNAV 2002 chart rules (starnav-spec v1.0 §3.1 never-downgrade, §4 layers). */
import { describe, expect, it } from "vitest";
import {
  CHART_DETAILS,
  CHART_DETAIL_RANK,
  CHART_LAYERS,
  CHART_LAYER_MIN_LEVEL,
  CHART_LAYER_TITLES,
  layersForLevel,
  mergeChartRow,
  SECTOR_CONTROL_STATES,
  sectorControlState,
  type ChartDetail,
  type SectorControlInput,
  type SectorControlState,
  type ChartRow,
  type ChartSighting,
} from "../chart.js";

const T0 = "2026-10-20T10:00:00.000Z";
const T1 = "2026-10-20T11:00:00.000Z";
const T2 = "2026-10-20T12:00:00.000Z";

const fullSighting = (seenAt = T0): ChartSighting => ({
  detail: "full",
  seenAt,
  region: "middle",
  territory: "unincorporated",
  gridX: 4,
  gridY: -2,
  links: [12, 7],
  poi: { ports: 1, tradingPosts: 0, planets: 2, landmarks: 0 },
  live: { players: 3, npcs: 1, hostileNpcs: 1, seenAt },
});

/** Deterministic LCG so the property walk is reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("CHART_LAYER_TITLES (§4 Shipyard names)", () => {
  it("names every layer, non-empty, exactly once", () => {
    expect(Object.keys(CHART_LAYER_TITLES).sort()).toEqual([...CHART_LAYERS].sort());
    for (const layer of CHART_LAYERS) expect(CHART_LAYER_TITLES[layer].length).toBeGreaterThan(0);
    expect(CHART_LAYER_TITLES.hazards).toBe("Hazards");
    expect(CHART_LAYER_TITLES.ports).toBe("Ports & prices");
  });
});

describe("layersForLevel (§4)", () => {
  it("level 0 draws the chart + trail; every level adds exactly its layer; 5+ unlocks everything", () => {
    expect(layersForLevel(0)).toEqual(["chart", "trail"]);
    expect(layersForLevel(1)).toEqual(["chart", "trail", "sweep"]);
    expect(layersForLevel(2)).toEqual(["chart", "trail", "sweep", "hazards"]);
    expect(layersForLevel(3)).toEqual(["chart", "trail", "sweep", "hazards", "ports"]);
    expect(layersForLevel(4)).toEqual(["chart", "trail", "sweep", "hazards", "ports", "contacts"]);
    expect(layersForLevel(5)).toEqual([...CHART_LAYERS]);
    // sensor_mastery can push the effective level past the table's top row.
    expect(layersForLevel(6)).toEqual([...CHART_LAYERS]);
  });

  it("is cumulative and monotone; fractions floor; garbage reads as level 0", () => {
    for (let level = 0; level < 8; level++) {
      const here = layersForLevel(level);
      const next = layersForLevel(level + 1);
      for (const layer of here) expect(next).toContain(layer);
      // Order is the table's order, never re-sorted.
      expect(here).toEqual(CHART_LAYERS.filter((l) => here.includes(l)));
    }
    expect(layersForLevel(2.9)).toEqual(layersForLevel(2));
    expect(layersForLevel(-3)).toEqual(layersForLevel(0));
    expect(layersForLevel(Number.NaN)).toEqual(layersForLevel(0));
    expect(layersForLevel(Number.POSITIVE_INFINITY)).toEqual(layersForLevel(0));
  });

  it("each layer appears first at exactly its table level", () => {
    for (const layer of CHART_LAYERS) {
      const min = CHART_LAYER_MIN_LEVEL[layer];
      expect(layersForLevel(min)).toContain(layer);
      if (min > 0) expect(layersForLevel(min - 1)).not.toContain(layer);
    }
  });
});

describe("mergeChartRow (§3.1 never-downgrade)", () => {
  it("rank ladder: ghost < empty < poi < full = scan", () => {
    expect(CHART_DETAIL_RANK.ghost).toBeLessThan(CHART_DETAIL_RANK.empty);
    expect(CHART_DETAIL_RANK.empty).toBeLessThan(CHART_DETAIL_RANK.poi);
    expect(CHART_DETAIL_RANK.poi).toBeLessThan(CHART_DETAIL_RANK.full);
    expect(CHART_DETAIL_RANK.full).toBe(CHART_DETAIL_RANK.scan);
  });

  it("a later empty sweep over a full sighting keeps full, its facts AND its timestamp", () => {
    const full = mergeChartRow(null, fullSighting(T0));
    const after = mergeChartRow(full, { detail: "empty", seenAt: T1, region: "middle", gridX: 4, gridY: -2 });
    expect(after.detail).toBe("full");
    expect(after.seenAt).toBe(T0);
    expect(after.poi).toEqual(full.poi);
    expect(after.live).toEqual(full.live);
  });

  it("a poi tier over full refreshes the POI counts but not the dated facts or seenAt", () => {
    const full = mergeChartRow(null, fullSighting(T0));
    const after = mergeChartRow(full, {
      detail: "poi",
      seenAt: T1,
      poi: { ports: 0, tradingPosts: 0, planets: 2, landmarks: 0 },
      // A poi sighting cannot carry contacts — if a caller passes them anyway, they are ignored.
      live: { players: 99, npcs: 99, hostileNpcs: 99, seenAt: T1 },
      deployables: [{ kind: "mine", quantity: 5 }],
    });
    expect(after.detail).toBe("full");
    expect(after.seenAt).toBe(T0);
    expect(after.poi).toEqual({ ports: 0, tradingPosts: 0, planets: 2, landmarks: 0 });
    expect(after.live).toEqual(full.live);
    expect(after.deployables).toEqual([]);
  });

  it("a full or scan result refreshes the dated facts and seenAt; full and scan are peers", () => {
    const full = mergeChartRow(null, fullSighting(T0));
    const scanned = mergeChartRow(full, {
      detail: "scan",
      seenAt: T1,
      live: { players: 0, npcs: 0, hostileNpcs: 0, seenAt: T1 },
      hazards: ["asteroid_field"],
      deployables: [{ kind: "mine", quantity: 3 }],
    });
    expect(scanned.detail).toBe("scan");
    expect(scanned.seenAt).toBe(T1);
    expect(scanned.live).toEqual({ players: 0, npcs: 0, hostileNpcs: 0, seenAt: T1 });
    expect(scanned.hazards).toEqual(["asteroid_field"]);
    expect(scanned.deployables).toEqual([{ kind: "mine", quantity: 3 }]);
    // POI untouched: the scan said nothing about it.
    expect(scanned.poi).toEqual(full.poi);

    const resweep = mergeChartRow(scanned, fullSighting(T2));
    expect(resweep.detail).toBe("full");
    expect(resweep.seenAt).toBe(T2);
    expect(resweep.live).toEqual(fullSighting(T2).live);
    // The sweep carries no hazards or deployables: the scan's stay.
    expect(resweep.hazards).toEqual(["asteroid_field"]);
    expect(resweep.deployables).toEqual([{ kind: "mine", quantity: 3 }]);
  });

  it("POI counts merge per field: a null count keeps what was remembered", () => {
    const full = mergeChartRow(null, fullSighting(T0));
    const scanned = mergeChartRow(full, { detail: "scan", seenAt: T1, poi: { ports: 0, tradingPosts: null, planets: 2, landmarks: 1 } });
    expect(scanned.poi).toEqual({ ports: 0, tradingPosts: 0, planets: 2, landmarks: 1 });
    expect(mergeChartRow(null, { detail: "poi", seenAt: T0, poi: { ports: 1, tradingPosts: null, planets: null, landmarks: null } }).poi).toEqual({
      ports: 1,
      tradingPosts: null,
      planets: null,
      landmarks: null,
    });
  });

  it("a scan reporting [] is a real observation (swept clean), undefined is silence", () => {
    const mined = mergeChartRow(null, { detail: "scan", seenAt: T0, deployables: [{ kind: "mine", quantity: 3 }], hazards: ["ion_storm"] });
    const silent = mergeChartRow(mined, { detail: "scan", seenAt: T1 });
    expect(silent.deployables).toEqual([{ kind: "mine", quantity: 3 }]);
    expect(silent.hazards).toEqual(["ion_storm"]);
    const clean = mergeChartRow(mined, { detail: "scan", seenAt: T1, deployables: [], hazards: [] });
    expect(clean.deployables).toEqual([]);
    expect(clean.hazards).toEqual([]);
  });

  it("static facts fill once and are then kept; links accumulate sorted and deduped", () => {
    const ghost = mergeChartRow(null, { detail: "ghost", seenAt: T0 });
    expect(ghost).toMatchObject({ detail: "ghost", region: null, gridX: null, gridY: null, links: [], poi: null, live: null });
    const empty = mergeChartRow(ghost, { detail: "empty", seenAt: T1, region: "rim", gridX: 1, gridY: 1, links: [9, 3] });
    expect(empty).toMatchObject({ detail: "empty", seenAt: T1, region: "rim", gridX: 1, gridY: 1, links: [3, 9] });
    const again = mergeChartRow(empty, { detail: "empty", seenAt: T2, region: "DIFFERENT", gridX: 50, links: [3, 1] });
    expect(again).toMatchObject({ region: "rim", gridX: 1, links: [1, 3, 9] });
    // Territory arrives later and fills.
    expect(mergeChartRow(again, { detail: "empty", seenAt: T2, territory: "pirate" }).territory).toBe("pirate");
  });

  it("ghost over anything better changes nothing; ghost over ghost refreshes the timestamp only", () => {
    const full = mergeChartRow(null, fullSighting(T0));
    expect(mergeChartRow(full, { detail: "ghost", seenAt: T2 })).toEqual(full);
    const ghost = mergeChartRow(null, { detail: "ghost", seenAt: T0 });
    expect(mergeChartRow(ghost, { detail: "ghost", seenAt: T1 })).toEqual({ ...ghost, seenAt: T1 });
  });

  it("seenAt never runs backwards, even for an equal-rank sighting stamped earlier", () => {
    const full = mergeChartRow(null, fullSighting(T1));
    expect(mergeChartRow(full, fullSighting(T0)).seenAt).toBe(T1);
  });

  it("price memory merges per port and per commodity (leg 5 contract)", () => {
    const a = mergeChartRow(null, { detail: "poi", seenAt: T0, prices: { p1: { ore: { buy: 10, sell: 8, at: T0 } } } });
    const b = mergeChartRow(a, { detail: "empty", seenAt: T1, prices: { p1: { gas: { buy: 5, sell: null, at: T1 } }, p2: { ore: { buy: 1, sell: 1, at: T1 } } } });
    expect(b.prices).toEqual({
      p1: { ore: { buy: 10, sell: 8, at: T0 }, gas: { buy: 5, sell: null, at: T1 } },
      p2: { ore: { buy: 1, sell: 1, at: T1 } },
    });
    // Silence keeps them.
    expect(mergeChartRow(b, { detail: "full", seenAt: T2 }).prices).toEqual(b.prices);
  });

  it("price memory merges per side: a one-sided quote keeps the other side; an older stamp never overwrites (leg 5)", () => {
    const sheet = mergeChartRow(null, { detail: "empty", seenAt: T0, prices: { p1: { ore: { buy: 10, sell: 8, at: T0 } } } });
    expect(sheet.pricesAt).toBe(T0);
    // A buy-side lot quote at T1: buy refreshes, the remembered sell stays.
    const bought = mergeChartRow(sheet, { detail: "empty", seenAt: T1, prices: { p1: { ore: { buy: 12, at: T1 } } } });
    expect(bought.prices).toEqual({ p1: { ore: { buy: 12, sell: 8, at: T1 } } });
    expect(bought.pricesAt).toBe(T1);
    // A stale write (stamped T0) changes nothing, pricesAt included.
    const stale = mergeChartRow(bought, { detail: "empty", seenAt: T0, prices: { p1: { ore: { buy: 1, sell: 1, at: T0 } } } });
    expect(stale.prices).toEqual(bought.prices);
    expect(stale.pricesAt).toBe(T1);
    // A price write never moves the resolution or its timestamp on a richer row.
    const full = mergeChartRow(null, fullSighting(T0));
    expect(full.pricesAt).toBeNull();
    const priced = mergeChartRow(full, { detail: "empty", seenAt: T2, prices: { p1: { ore: { buy: 3, sell: null, at: T2 } } } });
    expect(priced).toMatchObject({ detail: "full", seenAt: T0, pricesAt: T2 });
    // Silence keeps pricesAt.
    expect(mergeChartRow(priced, fullSighting(T2)).pricesAt).toBe(T2);
  });

  it("is pure: neither argument is mutated", () => {
    const existing = mergeChartRow(null, fullSighting(T0));
    const frozenExisting = JSON.parse(JSON.stringify(existing)) as ChartRow;
    const incoming: ChartSighting = { detail: "scan", seenAt: T1, links: [1], hazards: ["x"], deployables: [{ kind: "mine", quantity: 1 }], prices: { p: { ore: { buy: 1, sell: 1, at: T1 } } } };
    const frozenIncoming = JSON.parse(JSON.stringify(incoming)) as ChartSighting;
    const out = mergeChartRow(existing, incoming);
    expect(existing).toEqual(frozenExisting);
    expect(incoming).toEqual(frozenIncoming);
    out.links.push(999);
    out.hazards.push("mutated");
    out.deployables[0]!.quantity = 42;
    expect(existing.links).not.toContain(999);
    expect(incoming.hazards).toEqual(["x"]);
    expect(incoming.deployables![0]!.quantity).toBe(1);
  });

  it("property: over any random sighting sequence the rank and seenAt never decrease and static facts never flip", () => {
    const next = rng(20261020);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
    // Plain checks inside the walk (vitest matchers are slow at this volume);
    // the first violation names the step.
    const check = (ok: boolean, what: string, walk: number, step: number) => {
      if (!ok) throw new Error(`${what} violated at walk ${walk} step ${step}`);
    };
    for (let walk = 0; walk < 150; walk++) {
      let row: ChartRow | null = null;
      let firstRegion: string | null = null;
      for (let step = 0; step < 25; step++) {
        const detail: ChartDetail = pick(CHART_DETAILS);
        const seenAt = new Date(Date.parse(T0) + Math.floor(next() * 1e8)).toISOString();
        const sighting: ChartSighting = {
          detail,
          seenAt,
          ...(next() < 0.5 ? { region: pick(["a", "b", "c"]) } : {}),
          ...(next() < 0.5 ? { links: [Math.floor(next() * 20), Math.floor(next() * 20)] } : {}),
          ...(next() < 0.4 ? { poi: { ports: 1, tradingPosts: null, planets: 0, landmarks: 0 } } : {}),
          ...(next() < 0.4 ? { live: { players: step, npcs: 0, hostileNpcs: 0, seenAt } } : {}),
        };
        const before = row;
        row = mergeChartRow(row, sighting);
        if (before) {
          check(CHART_DETAIL_RANK[row.detail] >= CHART_DETAIL_RANK[before.detail], "rank monotone", walk, step);
          check(Date.parse(row.seenAt) >= Date.parse(before.seenAt), "seenAt monotone", walk, step);
          check(before.links.every((l) => row!.links.includes(l)), "links accumulate", walk, step);
          if (before.live && CHART_DETAIL_RANK[sighting.detail] < CHART_DETAIL_RANK.full) {
            check(row.live === before.live, "live untouched below full rank", walk, step);
          }
        }
        if (row.region && !firstRegion) firstRegion = row.region;
        if (firstRegion) check(row.region === firstRegion, "static region never flips", walk, step);
        const sorted = [...new Set(row.links)].sort((x, y) => x - y);
        check(row.links.length === sorted.length && row.links.every((l, i) => l === sorted[i]), "links sorted + deduped", walk, step);
      }
    }
    expect(true).toBe(true);
  });
});

describe("control (enemy as last seen) — merge rule", () => {
  const ctl = (enemyPlanets: number, enemyPorts: number, at: string) => ({ enemyPlanets, enemyPorts, at });

  it("is never invented: ghost / empty sightings carrying it are ignored; a fresh row starts null", () => {
    expect(mergeChartRow(null, fullSighting()).control).toBeNull();
    expect(mergeChartRow(null, { detail: "ghost", seenAt: T0, control: ctl(1, 0, T0) }).control).toBeNull();
    expect(mergeChartRow(null, { detail: "empty", seenAt: T0, control: ctl(1, 0, T0) }).control).toBeNull();
    for (const detail of ["poi", "full", "scan"] as const) {
      expect(mergeChartRow(null, { detail, seenAt: T0, control: ctl(2, 1, T0) }).control).toEqual(ctl(2, 1, T0));
    }
  });

  it("a newer control replaces an older one; an older one never overwrites; silence and empty sweeps keep it", () => {
    const seen = mergeChartRow(null, { ...fullSighting(T0), control: ctl(2, 1, T0) });
    // A poi sweep over a full row: rank stays full, but the dated control refreshes.
    const later = mergeChartRow(seen, { detail: "poi", seenAt: T1, control: ctl(0, 0, T1) });
    expect(later).toMatchObject({ detail: "full", seenAt: T0, control: ctl(0, 0, T1) });
    // Stale (stamped earlier) is ignored.
    expect(mergeChartRow(later, { detail: "scan", seenAt: T2, control: ctl(5, 5, T0) }).control).toEqual(ctl(0, 0, T1));
    // An empty sweep (even one wrongly carrying control) and a silent full keep it.
    expect(mergeChartRow(seen, { detail: "empty", seenAt: T2, control: ctl(9, 9, T2) }).control).toEqual(ctl(2, 1, T0));
    expect(mergeChartRow(seen, { detail: "empty", seenAt: T2 }).control).toEqual(ctl(2, 1, T0));
    expect(mergeChartRow(seen, fullSighting(T2)).control).toEqual(ctl(2, 1, T0));
    // Explicit null on the sighting means "said nothing" — never clears.
    expect(mergeChartRow(seen, { detail: "full", seenAt: T2, control: null }).control).toEqual(ctl(2, 1, T0));
  });
});

describe("sectorControlState — THE control colouring rule", () => {
  const base: SectorControlInput = { detail: "empty", visited: false };
  const cases: Array<[string, SectorControlInput, SectorControlState]> = [
    ["ghost, not visited", { ...base, detail: "ghost" }, "unexplored"],
    ["empty sweep, not visited", base, "unexplored"],
    ["empty sweep, not visited — even with stray marks", { ...base, myDeployables: 3, enemyControl: { planets: 1, ports: 0 } }, "unexplored"],
    ["visited, nothing held", { ...base, visited: true }, "explored"],
    ["poi, not visited", { ...base, detail: "poi" }, "explored"],
    ["full", { ...base, detail: "full" }, "explored"],
    ["scan", { ...base, detail: "scan" }, "explored"],
    ["enemy control all zero", { ...base, detail: "poi", enemyControl: { planets: 0, ports: 0, at: "x" } }, "explored"],
    ["owned planet", { ...base, visited: true, ownedPlanets: 1 }, "mine"],
    ["corp planet", { ...base, detail: "full", corpPlanets: 2 }, "mine"],
    ["port held", { ...base, visited: true, portsHeld: 1 }, "mine"],
    ["corp port held", { ...base, visited: true, corpPortsHeld: 1 }, "mine"],
    ["own deployables", { ...base, detail: "scan", myDeployables: 5 }, "mine"],
    ["enemy planet", { ...base, detail: "poi", enemyControl: { planets: 1, ports: 0 } }, "enemy"],
    ["enemy port", { ...base, visited: true, enemyControl: { planets: 0, ports: 1 } }, "enemy"],
    ["mine + enemy", { ...base, visited: true, ownedPlanets: 1, enemyControl: { planets: 1, ports: 0 } }, "contested"],
    ["deployables + enemy port", { ...base, detail: "full", myDeployables: 1, enemyControl: { planets: 0, ports: 2 } }, "contested"],
    ["null / negative fields read as 0", { ...base, visited: true, ownedPlanets: null, portsHeld: -1, enemyControl: null }, "explored"],
  ];
  it.each(cases)("%s → %s", (_name, input, expected) => {
    expect(sectorControlState(input)).toBe(expected);
  });
  it("every state is reachable and the vocabulary is closed", () => {
    expect(new Set(cases.map((c) => c[2]))).toEqual(new Set(SECTOR_CONTROL_STATES));
  });
});
