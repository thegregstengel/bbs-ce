/**
 * Chart source + store (3.0 E11 leg 2, starnav-spec v1.0 §3 / §7).
 *
 * `ChartSource` is the one seam the renderer reads through:
 *   - `trpcChartSource`  → `nav.chart` (leg 1), typed off AppRouter. A
 *     failure surfaces as the store's error (no fixture fallback).
 *   - `fixtureChartSource` → the deterministic synthetic chart (gallery, tests).
 *
 * `createChartStore(source)` holds the merged chart in memory: pages fold
 * through `mergeSectors` (never-downgrade, newer seenAt wins), `load()`
 * follows `nextCursor` to the end, `refresh()` passes the last `asOf` back
 * as `since` and merges the diff. `useChart(store)` is the React view.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { ChartEventInput, ChartInput, ChartOutput, ChartSector, ScannerOutput } from "@bbs/contracts/schemas";
import { mergeSectors } from "../src/utils/chart/merge";
import { fixtureChart } from "../src/utils/chart/fixture";
import { trpc } from "./trpc";

export interface ChartSource {
  readonly name: string;
  load(input: ChartInput): Promise<ChartOutput>;
}

/** The synthetic chart, aged against the real clock so the bands read right in the gallery. */
export const fixtureChartSource: ChartSource = {
  name: "fixture",
  async load() {
    return fixtureChart({ now: Date.now() });
  },
};

/** THE live source: `nav.chart`, typed straight off AppRouter (leg 1). */
export const trpcChartSource: ChartSource = {
  name: "nav.chart",
  load: (input) => trpc.nav.chart.query(input),
};

export type ChartStatus = "idle" | "loading" | "ready" | "error";

export interface ChartMeta {
  level: number;
  range: number;
  me: ChartOutput["me"];
  layersUnlocked: ChartOutput["layersUnlocked"];
  /** The cursor the next `refresh()` sends back as `since`. */
  asOf: string;
  /** The live sweep from the latest page that carried one. */
  sweep: ScannerOutput | undefined;
}

export interface ChartState {
  status: ChartStatus;
  error: string | null;
  meta: ChartMeta | null;
  /** The merged chart, by sector number (stable identity until a merge changes it). */
  byNumber: ReadonlyMap<number, ChartSector>;
  /** Same rows as an array, rebuilt only when a merge changed something. */
  sectors: ReadonlyArray<ChartSector>;
  /** Bumps on every change — a cheap memo key for the canvas. */
  version: number;
}

export interface ChartStore {
  getState(): ChartState;
  subscribe(listener: () => void): () => void;
  /** Full load: first page → status ready, then follow every cursor. Idempotent while in flight. */
  load(): Promise<void>;
  /** Diff since the last `asOf` (full load when nothing is loaded yet). */
  refresh(): Promise<void>;
  reset(): void;
  /**
   * Apply the captain's own sector_visits edit (★ / tag / note) locally: a
   * note edit bumps neither seen_at nor last_visited_at, so a `since`
   * refresh would never carry it (leg 1 note). No-op for an uncharted sector.
   */
  patchSector(number: number, patch: Partial<Pick<ChartSector, "favorite" | "favoriteTag" | "hasNote" | "name">>): void;
  readonly source: ChartSource;
}

const EMPTY: ChartState = {
  status: "idle",
  error: null,
  meta: null,
  byNumber: new Map(),
  sectors: [],
  version: 0,
};

export function createChartStore(source: ChartSource): ChartStore {
  let state: ChartState = EMPTY;
  const listeners = new Set<() => void>();
  let inflight: Promise<void> | null = null;
  const map = new Map<number, ChartSector>();

  const emit = (patch: Partial<ChartState>) => {
    state = { ...state, ...patch, version: state.version + 1 };
    for (const l of listeners) l();
  };

  const fold = (page: ChartOutput) => {
    const changed = mergeSectors(map, page.sectors);
    const meta: ChartMeta = {
      level: page.level,
      range: page.range,
      me: page.me,
      layersUnlocked: page.layersUnlocked,
      asOf: page.asOf,
      sweep: page.sweep ?? state.meta?.sweep,
    };
    emit({
      status: "ready",
      error: null,
      meta,
      ...(changed.length > 0 || state.sectors.length !== map.size ? { byNumber: new Map(map), sectors: [...map.values()] } : {}),
    });
  };

  const run = async (since: string | undefined) => {
    let cursor: string | undefined;
    do {
      const page = await source.load({ ...(since ? { since } : {}), ...(cursor ? { cursor } : {}) });
      fold(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  };

  const start = (since: string | undefined): Promise<void> => {
    if (inflight) return inflight;
    if (state.status !== "ready") emit({ status: "loading", error: null });
    inflight = run(since)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Chart load failed";
        emit({ status: state.meta ? "ready" : "error", error: message });
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  return {
    source,
    getState: () => state,
    subscribe(l) {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    load: () => start(undefined),
    refresh: () => start(state.meta?.asOf),
    patchSector(number, patch) {
      const row = map.get(number);
      if (!row) return;
      map.set(number, { ...row, ...patch });
      emit({ byNumber: new Map(map), sectors: [...map.values()] });
    },
    reset() {
      map.clear();
      state = { ...EMPTY, version: state.version + 1 };
      for (const l of listeners) l();
    },
  };
}

/**
 * §7 telemetry: `nav.chartEvent` — fire-and-forget, failures ignored (the
 * game_log row IS the measurement; a lost event never bothers the captain).
 */
export function sendChartEvent(input: ChartEventInput): void {
  try {
    void trpc.nav.chartEvent.mutate(input).catch(() => undefined);
  } catch {
    /* not signed in / no transport — telemetry never throws into the UI */
  }
}

let panelOpenSent = false;
/** The panel's "open" fires once per app session (the Nav tab re-mounts it often). */
export function sendPanelOpenOnce(): void {
  if (panelOpenSent) return;
  panelOpenSent = true;
  sendChartEvent({ event: "open", mode: "panel" });
}

/** THE store the Nav tab reads (nav.chart). */
export const chartStore: ChartStore = createChartStore(trpcChartSource);

/** The gallery's store — fixture only, never touches the network. */
export const fixtureChartStore: ChartStore = createChartStore(fixtureChartSource);

/** React view of a store; kicks the first load on mount. */
export function useChart(store: ChartStore = chartStore): ChartState {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  useEffect(() => {
    if (store.getState().status === "idle") void store.load();
  }, [store]);
  return state;
}
