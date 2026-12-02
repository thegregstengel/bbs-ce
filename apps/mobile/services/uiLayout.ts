/**
 * uiLayout — ONE in-memory panel layout for the app (3.0 E8, #514), over the
 * E7 record (`users.ui_layout`, `player.getUiLayout` / `setUiLayout`, and the
 * `uiLayout` field on `player.bootstrap`).
 *
 * Sources, in order of authority:
 *   1. the server — `applyServerUiLayout` (bootstrap payload or getUiLayout)
 *      ALWAYS wins over the cache; the cache is for offline + first paint;
 *   2. the AsyncStorage cache `ui.layout.v1` — `{ uid, layout }`, used only
 *      for the same account (a second captain on one device never sees the
 *      first one's layout);
 *   3. the empty record = the defaults (never a blank tab: anything that fails
 *      `normalizeUiLayout` IS the empty record).
 *
 * Writes (`setUiLayout`) are optimistic: normalize, publish, cache, then push
 * to the server after ~500 ms of quiet. Last write wins — a newer local edit
 * supersedes an in-flight push's result, and a failed push leaves the record
 * dirty so the next change retries it. While dirty, a server copy is ignored
 * (our pending write is the newer truth).
 *
 * React reads this through contexts/UiLayoutContext; this module is kept
 * React-free so the collapse store (components/ui) can call it too.
 */
import { emptyUiLayout, normalizeUiLayout, type UiLayout } from '@bbs/contracts/ui-layout';
import { trpc } from './backend';

export const UI_LAYOUT_CACHE_KEY = 'ui.layout.v1';
const HINT_KEY = 'ui.layout.hint.v1';
const PUSH_DEBOUNCE_MS = 500;

// AsyncStorage is loaded lazily (same pattern as actions.ts): this module is
// reached from screenData.ts, whose node-env tests must never pull in
// react-native at import time.
const storage = async () => (await import('@react-native-async-storage/async-storage')).default;

type Listener = (layout: UiLayout) => void;

let layout: UiLayout = emptyUiLayout();
let activeUid: string | null = null;
/** A server copy landed this session (bootstrap or getUiLayout) — the cache must not paint over it. */
let serverSeen = false;
let dirty = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pushing = false;
let pushQueued = false;
const listeners = new Set<Listener>();

function publish(): void {
  listeners.forEach((l) => l(layout));
}

function cache(): void {
  if (!activeUid) return;
  const payload = JSON.stringify({ uid: activeUid, layout });
  storage()
    .then((s) => s.setItem(UI_LAYOUT_CACHE_KEY, payload))
    .catch(() => undefined);
}

export function getUiLayout(): UiLayout {
  return layout;
}

export function subscribeUiLayout(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Bind the store to an account. The FIRST bind of a session keeps whatever
 * `player.bootstrap` already seeded (it ran for this same sign-in, before the
 * provider mounted) and writes it to the cache under the uid. A LATER bind to
 * a different uid (sign-out, second captain on one device) drops the
 * in-memory record so nothing leaks; the cache then re-hydrates for the new
 * uid (if it has one) and the server read follows.
 */
export function bindUiLayoutUser(uid: string | null): void {
  if (uid === activeUid) return;
  const firstBind = activeUid === null;
  activeUid = uid;
  if (firstBind && uid) {
    if (serverSeen) cache();
    return;
  }
  serverSeen = false;
  dirty = false;
  pushQueued = false;
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  layout = emptyUiLayout();
  publish();
}

/** First paint from the cache — only when it belongs to this uid and nothing newer has landed. */
export async function hydrateUiLayoutCache(uid: string): Promise<void> {
  try {
    const raw = await (await storage()).getItem(UI_LAYOUT_CACHE_KEY);
    if (!raw || activeUid !== uid || dirty || serverSeen) return;
    const parsed = JSON.parse(raw) as { uid?: string; layout?: unknown };
    if (parsed?.uid !== uid) return;
    layout = normalizeUiLayout(parsed.layout);
    publish();
  } catch {
    // Storage unavailable (private web tab, first run) — defaults apply.
  }
}

/** Server copy in hand (bootstrap payload or getUiLayout): server wins, unless a local edit is pending. */
export function applyServerUiLayout(raw: unknown): void {
  serverSeen = true;
  if (dirty) return;
  layout = normalizeUiLayout(raw);
  publish();
  cache();
}

/** Pull the account record. Failure (offline, pre-bootstrap) keeps whatever we have. */
export async function loadUiLayoutFromServer(): Promise<void> {
  try {
    const remote = await trpc.player.getUiLayout.query();
    applyServerUiLayout(remote);
  } catch {
    // Keep the cache / defaults; the next write re-syncs.
  }
}

async function push(): Promise<void> {
  if (pushing) {
    pushQueued = true;
    return;
  }
  pushing = true;
  const snapshot = layout;
  try {
    await trpc.player.setUiLayout.mutate(snapshot);
    // A newer local edit scheduled its own push; only a clean round-trip clears dirty.
    if (layout === snapshot) dirty = false;
  } catch {
    // Still dirty — retried by the next setUiLayout.
  } finally {
    pushing = false;
    if (pushQueued) {
      pushQueued = false;
      schedulePush();
    }
  }
}

function schedulePush(): void {
  dirty = true;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void push();
  }, PUSH_DEBOUNCE_MS);
}

/** Optimistic write: normalize → publish → cache → debounced server push. Returns the normalized record. */
export function setUiLayout(next: unknown): UiLayout {
  layout = normalizeUiLayout(next);
  publish();
  cache();
  schedulePush();
  return layout;
}

/** Send any pending write now (app going to background). */
export function flushUiLayoutPush(): void {
  if (!dirty) return;
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  void push();
}

// ── The one-shot hint (#514 step 5) ──────────────────────────────────────────

let hintShown: boolean | null = null;

/**
 * Records the first customization gesture (a fold or a long-press). Resolves
 * true exactly once per install — the caller shows the tip then. Never throws.
 */
export async function noteCustomizationGesture(): Promise<boolean> {
  if (hintShown === true) return false;
  try {
    const s = await storage();
    if (hintShown === null) hintShown = (await s.getItem(HINT_KEY)) === '1';
    if (hintShown) return false;
    hintShown = true;
    await s.setItem(HINT_KEY, '1');
    return true;
  } catch {
    hintShown = true; // storage unavailable: show at most once per session
    return true;
  }
}

/** Test seam: forget the install's hint flag + layout state. */
export function __resetUiLayoutForTests(): void {
  layout = emptyUiLayout();
  activeUid = null;
  serverSeen = false;
  dirty = false;
  pushing = false;
  pushQueued = false;
  hintShown = null;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = null;
  listeners.clear();
}
