import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * "Not again yet" for a form the server asked to slow down: after
 * `start(ms)` the form's button stays off until the time is up, so a player
 * leaning on Enter cannot hammer a rate limit (or an account's lockout).
 */
export function useCooldown(): { coolingDown: boolean; start: (ms: number) => void } {
  const [coolingDown, setCoolingDown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const start = useCallback((ms: number) => {
    if (ms <= 0) return;
    if (timer.current) clearTimeout(timer.current);
    setCoolingDown(true);
    timer.current = setTimeout(() => {
      timer.current = null;
      setCoolingDown(false);
    }, ms);
  }, []);

  return { coolingDown, start };
}
