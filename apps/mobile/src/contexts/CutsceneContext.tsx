import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ImageSourcePropType } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { CutsceneOverlay } from '../components/CutsceneOverlay';
import { CUTSCENES, CutsceneKey, CutsceneScene } from '../constants/cutscenes';

/**
 * Cut-scene orchestration (spec: docs/specs/cutscene-overlay-system--v1.1--2026-06-13.md)
 *
 * `playCutscene(key, opts)` resolves when the scene dismisses. Latency masking:
 * the scene stays up until max(minDurationMs, awaitFn settle). If awaitFn
 * rejects the scene dismisses immediately and the error is rethrown so the
 * caller's existing error path runs. With "Cinematic transitions" off,
 * playCutscene still awaits awaitFn but shows nothing.
 */

const STORAGE_KEY = '@bbs_cinematic_transitions';
/** Safety net: never hold the overlay hostage to a hung masked call */
const MAX_AWAIT_MS = 8000;

interface PlayCutsceneOpts {
  /** Values fed to the scene's caption builder, e.g. { name: 'Vega Prime' } */
  captionCtx?: Record<string, string>;
  /** Service call masked by the scene; scene dismisses at max(minDurationMs, settle) */
  awaitFn?: () => Promise<unknown>;
}

interface CutsceneContextValue {
  playCutscene: (key: CutsceneKey, opts?: PlayCutsceneOpts) => Promise<void>;
  cutscenesEnabled: boolean;
  setCutscenesEnabled: (enabled: boolean) => void;
}

const CutsceneContext = createContext<CutsceneContextValue | null>(null);

/**
 * Module-level escape hatch for call sites that can't use the hook — code
 * above/outside the provider (PlayerProfileContext, App-level season recap)
 * or non-component utils (missionNotifications). No-ops before the provider
 * mounts. Same contract as playCutscene.
 */
let globalPlayCutscene: CutsceneContextValue['playCutscene'] | null = null;
export const playCutsceneGlobal = (key: CutsceneKey, opts?: PlayCutsceneOpts): Promise<void> =>
  globalPlayCutscene ? globalPlayCutscene(key, opts) : Promise.resolve();

interface ActiveScene {
  scene: CutsceneScene;
  caption?: string;
  image: ImageSourcePropType;
}

export const CutsceneProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [activeScene, setActiveScene] = useState<ActiveScene | null>(null);
  const [dismissing, setDismissing] = useState(false);
  const [showSpinner, setShowSpinner] = useState(false);
  const [cutscenesEnabled, setCutscenesEnabledState] = useState(true);

  const enabledRef = useRef(true);
  const playingRef = useRef(false);
  const awaitPendingRef = useRef(false);
  const tapRef = useRef<(() => void) | null>(null);
  const dismissResolveRef = useRef<(() => void) | null>(null);

  // Load persisted preference (default ON)
  useEffect(() => {
    AsyncStorage.getItem(STORAGE_KEY)
      .then(value => {
        if (value === 'false') {
          enabledRef.current = false;
          setCutscenesEnabledState(false);
        }
      })
      .catch(() => {});
  }, []);

  const setCutscenesEnabled = useCallback((enabled: boolean) => {
    enabledRef.current = enabled;
    setCutscenesEnabledState(enabled);
    AsyncStorage.setItem(STORAGE_KEY, String(enabled)).catch(() => {});
  }, []);

  const cleanup = useCallback(() => {
    playingRef.current = false;
    awaitPendingRef.current = false;
    tapRef.current = null;
    dismissResolveRef.current = null;
    setActiveScene(null);
    setDismissing(false);
    setShowSpinner(false);
  }, []);

  const playCutscene = useCallback(
    async (key: CutsceneKey, opts?: PlayCutsceneOpts) => {
      const scene: CutsceneScene | undefined = CUTSCENES[key];
      const awaitFn = opts?.awaitFn;

      // Disabled, unknown scene, or a scene already playing → no visuals, but
      // still await the masked call so caller flow (incl. errors) is unchanged
      if (!scene || !enabledRef.current || playingRef.current) {
        if (awaitFn) await awaitFn();
        return;
      }

      playingRef.current = true;
      const caption =
        typeof scene.caption === 'function' ? scene.caption(opts?.captionCtx ?? {}) : scene.caption;
      // Per-variant image override (e.g. per-store interior for 'enter-store')
      const variant = opts?.captionCtx?.variant;
      const image =
        variant && scene.images?.[variant] ? scene.images[variant] : scene.image;

      let resolveSkip: () => void = () => {};
      const skipPromise = new Promise<void>(resolve => {
        resolveSkip = resolve;
      });
      const minPromise = new Promise<void>(resolve => setTimeout(resolve, scene.minDurationMs));

      awaitPendingRef.current = !!awaitFn;
      tapRef.current = () => {
        if (!scene.skippable) return;
        // Can't skip past a still-pending masked call — show the spinner instead
        if (awaitPendingRef.current) setShowSpinner(true);
        resolveSkip();
      };

      setShowSpinner(false);
      setDismissing(false);
      setActiveScene({ scene, caption, image });

      const awaitPromise: Promise<void> = awaitFn
        ? (async () => {
            try {
              const masked = awaitFn();
              // If the safety-net timeout wins the race, a later rejection of
              // the masked call would otherwise surface as an unhandled
              // rejection — pre-attach a no-op handler. (Race rejections
              // before the timeout still propagate normally.)
              masked.catch(() => {});
              await Promise.race([
                masked,
                new Promise<void>(resolve => setTimeout(resolve, MAX_AWAIT_MS)),
              ]);
            } finally {
              awaitPendingRef.current = false;
            }
          })()
        : Promise.resolve();

      try {
        // Dismiss at max(minDurationMs, awaitFn settle); tap-to-skip bypasses
        // the remaining floor but never a pending masked call
        await Promise.all([awaitPromise, Promise.race([minPromise, skipPromise])]);
      } catch (err) {
        // Masked call failed — hard-dismiss immediately and rethrow so the
        // caller's existing error handling runs
        cleanup();
        throw err;
      }

      // Graceful fade-out, then clear
      await new Promise<void>(resolve => {
        dismissResolveRef.current = resolve;
        setDismissing(true);
      });
      cleanup();
    },
    [cleanup]
  );

  // Register the module-level escape hatch (see playCutsceneGlobal above)
  useEffect(() => {
    globalPlayCutscene = playCutscene;
    return () => {
      globalPlayCutscene = null;
    };
  }, [playCutscene]);

  const handleTap = useCallback(() => {
    tapRef.current?.();
  }, []);

  const handleDismissed = useCallback(() => {
    dismissResolveRef.current?.();
  }, []);

  return (
    <CutsceneContext.Provider value={{ playCutscene, cutscenesEnabled, setCutscenesEnabled }}>
      {children}
      {activeScene && (
        <CutsceneOverlay
          image={activeScene.image}
          caption={activeScene.caption}
          animation={activeScene.scene.animation}
          durationHintMs={activeScene.scene.minDurationMs}
          dismissing={dismissing}
          showSpinner={showSpinner}
          onTap={handleTap}
          onDismissed={handleDismissed}
        />
      )}
    </CutsceneContext.Provider>
  );
};

export const useCutscene = (): CutsceneContextValue => {
  const context = useContext(CutsceneContext);
  if (!context) {
    throw new Error('useCutscene must be used within a CutsceneProvider');
  }
  return context;
};
