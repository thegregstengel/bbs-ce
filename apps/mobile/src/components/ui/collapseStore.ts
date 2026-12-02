import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Remembered collapse state for every `Collapsible` with a `storageKey`.
 *
 * In-memory map hydrated once from AsyncStorage. E8 (#514) installs the sink:
 * `setCollapseSink` lets the layout record own persistence for REGISTRY keys
 * (server wins) with no change at the call sites. The sink answers whether it
 * took the key; keys it declines (sub-folds like `nav.sector.note`, the
 * gallery, per-item `catalog.*` keys — and everything while signed out) keep
 * the AsyncStorage fallback.
 */
const STORAGE_KEY = 'ui.collapsed.v1';
const state = new Map<string, boolean>();
const listeners = new Set<() => void>();
let hydrated = false;
let sink: ((key: string, collapsed: boolean) => boolean) | null = null;

async function hydrate(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, boolean>;
      for (const [k, v] of Object.entries(parsed)) if (!state.has(k)) state.set(k, v);
      listeners.forEach((l) => l());
    }
  } catch {
    // Storage unavailable (private web tab, first run) — defaults apply.
  }
}

function persist(): void {
  const obj: Record<string, boolean> = {};
  state.forEach((v, k) => { obj[k] = v; });
  AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(obj)).catch(() => undefined);
}

export const collapseStore = {
  /** Current value, or `fallback` when never set. */
  get(key: string, fallback: boolean): boolean {
    void hydrate();
    return state.has(key) ? (state.get(key) as boolean) : fallback;
  },
  set(key: string, collapsed: boolean): void {
    state.set(key, collapsed);
    listeners.forEach((l) => l());
    if (sink && sink(key, collapsed)) return;
    persist();
  },
  /** Bulk load from the layout record (E8). Keys absent from `map` keep their value. */
  load(map: Record<string, boolean>): void {
    for (const [k, v] of Object.entries(map)) state.set(k, v);
    listeners.forEach((l) => l());
  },
  /** Forget everything — "Reset all panels". */
  reset(): void {
    state.clear();
    listeners.forEach((l) => l());
    AsyncStorage.removeItem(STORAGE_KEY).catch(() => undefined);
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => { listeners.delete(l); };
  },
  /** The layout record's hook: return true to own the key, false to leave it to AsyncStorage. */
  setCollapseSink(fn: ((key: string, collapsed: boolean) => boolean) | null): void {
    sink = fn;
  },
};
