import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  emptyUiLayout,
  panelEntry,
  resolveTabLayout,
  type PanelKey,
  type ResolvedTabLayout,
  type UiLayout,
  type UiTab,
} from '@bbs/contracts/ui-layout';
import {
  bindUiLayoutUser,
  flushUiLayoutPush,
  getUiLayout,
  hydrateUiLayoutCache,
  loadUiLayoutFromServer,
  noteCustomizationGesture,
  setUiLayout,
  subscribeUiLayout,
} from '../../services/uiLayout';
import { collapseStore } from '../components/ui/collapseStore';
import * as ops from '../utils/uiLayoutOps';
import { useAuth } from './AuthContext';
import { useToast } from './ToastContext';

/**
 * UiLayoutContext (3.0 E8, #514) — React's view of the ONE panel layout in
 * services/uiLayout.ts, plus the editor's open/closed state so any surface
 * (the Display row, a long-pressed panel) can open it.
 *
 * What it owns:
 *   - account binding: cache first paint → `player.getUiLayout` (server wins);
 *     `player.bootstrap`'s `uiLayout` seeds the same store on first login;
 *   - the collapse sink: a fold on a REGISTRY key writes `collapsed` into the
 *     record (optimistic + debounced push); every layout change loads the
 *     resolved fold set back into the collapse store, so `Collapsible` keeps
 *     reading one memory. Non-registry keys keep their AsyncStorage fallback,
 *     and the sink is uninstalled on unmount (signed out = local only);
 *   - the one-shot tip the first time a player folds or long-presses a panel.
 *
 * Outside the provider (sign-in screens, tests) every hook resolves the
 * DEFAULT layout — never a blank tab.
 */
export interface UiLayoutContextValue {
  layout: UiLayout;
  setLayout: (next: UiLayout) => void;
  hidePanel: (key: PanelKey) => void;
  showPanel: (key: PanelKey) => void;
  movePanel: (key: PanelKey, direction: ops.MoveDirection, opts?: ops.MoveOptions) => void;
  setCollapsedDefault: (key: PanelKey, collapsed: boolean) => void;
  resetTab: (tab: UiTab) => void;
  /** THE empty record + a cleared collapse store (#514: no second code path). */
  resetAll: () => void;
  /** The Settings › Display › Customize panels editor. */
  editorOpen: boolean;
  editorTab: UiTab | null;
  openEditor: (tab?: UiTab | null) => void;
  closeEditor: () => void;
  /** A long-press happened — shows the one-time tip if it has never shown. */
  noteGesture: () => void;
}

const UiLayoutContext = createContext<UiLayoutContextValue | undefined>(undefined);
const EMPTY = emptyUiLayout();

export const HINT_TITLE = 'Tip';
export const HINT_MESSAGE =
  'Long-press any panel header to hide, move or fold it. Settings › Display › Customize panels has the full editor.';

export const UiLayoutProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const { toast } = useToast();
  const uid = user?.uid ?? null;
  const [layout, setLayoutState] = useState<UiLayout>(getUiLayout);
  const [editor, setEditor] = useState<{ open: boolean; tab: UiTab | null }>({ open: false, tab: null });

  // The toast object is rebuilt every ToastProvider render — read it through
  // a ref so the sink effect below installs once.
  const toastRef = useRef(toast);
  toastRef.current = toast;

  useEffect(() => subscribeUiLayout(setLayoutState), []);

  // Account binding: cache → server. A uid change (sign-out, second captain)
  // drops the in-memory record before anything of theirs can paint.
  useEffect(() => {
    bindUiLayoutUser(uid);
    setLayoutState(getUiLayout());
    if (!uid) return;
    let alive = true;
    void hydrateUiLayoutCache(uid).then(() => {
      if (alive) void loadUiLayoutFromServer();
    });
    return () => {
      alive = false;
    };
  }, [uid]);

  // Don't lose a pending write to a backgrounded app.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') flushUiLayoutPush();
    });
    return () => sub.remove();
  }, []);

  const hint = useCallback(() => {
    void noteCustomizationGesture().then((first) => {
      if (first) toastRef.current.info(HINT_TITLE, HINT_MESSAGE, { duration: 7000 });
    });
  }, []);

  // THE collapse sink: registry keys fold into the record; everything else
  // declines (returns false) and keeps the AsyncStorage memory.
  useEffect(() => {
    collapseStore.setCollapseSink((key, collapsed) => {
      const entry = panelEntry(key);
      if (!entry || !entry.collapsible) return false;
      setUiLayout(ops.setCollapsedDefault(getUiLayout(), key as PanelKey, collapsed));
      hint();
      return true;
    });
    return () => collapseStore.setCollapseSink(null);
  }, [hint]);

  // The record is the truth for every collapsible registry key.
  useEffect(() => {
    collapseStore.load(ops.collapsedMapFor(layout));
  }, [layout]);

  const value = useMemo<UiLayoutContextValue>(
    () => ({
      layout,
      setLayout: (next) => void setUiLayout(next),
      hidePanel: (key) => void setUiLayout(ops.hidePanel(getUiLayout(), key)),
      showPanel: (key) => void setUiLayout(ops.showPanel(getUiLayout(), key)),
      movePanel: (key, direction, opts) => void setUiLayout(ops.movePanel(getUiLayout(), key, direction, opts)),
      setCollapsedDefault: (key, collapsed) => void setUiLayout(ops.setCollapsedDefault(getUiLayout(), key, collapsed)),
      resetTab: (tab) => void setUiLayout(ops.resetTab(getUiLayout(), tab)),
      resetAll: () => {
        // Clear first; the layout change that follows reloads the registry
        // defaults into the store, and non-registry folds start fresh too.
        collapseStore.reset();
        setUiLayout(ops.resetAll());
      },
      editorOpen: editor.open,
      editorTab: editor.tab,
      openEditor: (tab) => setEditor({ open: true, tab: tab ?? null }),
      closeEditor: () => setEditor((e) => ({ ...e, open: false })),
      noteGesture: hint,
    }),
    [layout, editor, hint],
  );

  return <UiLayoutContext.Provider value={value}>{children}</UiLayoutContext.Provider>;
};

/** The context, or null outside the provider (Panel's sheet renders nothing then). */
export function useOptionalUiLayout(): UiLayoutContextValue | null {
  return useContext(UiLayoutContext) ?? null;
}

export function useUiLayout(): UiLayoutContextValue {
  const ctx = useContext(UiLayoutContext);
  if (!ctx) throw new Error('useUiLayout must be used within a UiLayoutProvider');
  return ctx;
}

/**
 * A tab's render plan: `visible` keys in the player's order (hidden ones
 * filtered out) + the set that starts folded. Defaults outside the provider
 * or for a record that fails validation.
 */
export function useTabLayout(tab: UiTab): ResolvedTabLayout {
  const ctx = useContext(UiLayoutContext);
  const layout = ctx?.layout ?? EMPTY;
  return useMemo(() => resolveTabLayout(layout, tab), [layout, tab]);
}

/** Whether one registry panel is switched on (a page with a single routed panel). */
export function usePanelVisible(key: PanelKey): boolean {
  const tab = panelEntry(key)?.tab ?? 'nav';
  const { visible } = useTabLayout(tab);
  return visible.includes(key);
}

export type PanelRenderers = Partial<Record<PanelKey, () => React.ReactNode>>;

/**
 * THE composer pattern (#514 step 2): a tab hands over `{ key: () => node }`
 * and the layout decides which keys render and in what order. A key with no
 * renderer (a page-level/structural key, or a panel another page owns) simply
 * renders nothing; a renderer keeps its own conditions (no port here → null).
 */
export const LayoutPanels: React.FC<{ tab: UiTab; renderers: PanelRenderers }> = ({ tab, renderers }) => {
  const { visible } = useTabLayout(tab);
  return (
    <>
      {visible.map((key) => {
        const render = renderers[key];
        return render ? <React.Fragment key={key}>{render()}</React.Fragment> : null;
      })}
    </>
  );
};
