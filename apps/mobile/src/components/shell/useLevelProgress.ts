import { useEffect, useState } from 'react';
import { trpc } from '../../../services/trpc';

/**
 * Progress WITHIN the current level for the HeaderBar XP bar (3.0 E5).
 *
 * The client holds no copy of the XP ladder: the bounds come from the same
 * `progression.nextUnlocks` the Captain's Log reads, re-read whenever the
 * captain's XP changes (one call per XP event, same cadence as that card).
 * On an older server or a blip it answers null and the bar shows XP alone.
 */
export interface LevelProgress {
  level: number;
  /** XP earned inside this level. */
  into: number;
  /** XP this level spans; null at the cap. */
  span: number | null;
  fraction: number;
}

export function useLevelProgress(xp: number | undefined, level: number | undefined): LevelProgress | null {
  const [progress, setProgress] = useState<LevelProgress | null>(null);
  useEffect(() => {
    if (xp === undefined) return;
    let cancelled = false;
    trpc.progression.nextUnlocks
      .query()
      .then((data) => {
        if (cancelled) return;
        const span = data.nextLevelXp !== null ? Math.max(1, data.nextLevelXp - data.levelXp) : null;
        const into = Math.max(0, data.xp - data.levelXp);
        setProgress({
          level: data.level,
          into,
          span,
          fraction: span === null ? 1 : Math.min(1, into / span),
        });
      })
      .catch(() => {
        if (!cancelled) setProgress(null);
      });
    return () => {
      cancelled = true;
    };
  }, [xp, level]);
  return progress;
}
