import { useEffect, useState } from 'react';
import { isSelfHosted } from '../../config/runtimeConfig';
import { fetchSetupPhase, type SetupPhase } from '../../services/setupStatus';

/** How often a page that is waiting asks again. */
const POLL_MS = 5_000;

/**
 * Where a self-hosted BBS is in its set-up (services/setupStatus.ts), or null
 * when there is nothing to say:
 *
 *   - on the hosted game and the Android app: always null, and NO request is
 *     made — `setup.status` does not exist there;
 *   - before the first answer, and whenever the server cannot be asked: null,
 *     so the normal screens show (as they did before this existed);
 *   - once the BBS is ready: null, and the asking stops.
 *
 * While the answer is `unclaimed`, `noSeason` or `building` it asks again
 * every few seconds, so a page left open carries on by itself when the sysop
 * finishes or the galaxy is built.
 */
export function useSetupPhase(): Exclude<SetupPhase, 'ready'> | null {
  const [phase, setPhase] = useState<SetupPhase | null>(null);

  useEffect(() => {
    if (!isSelfHosted()) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ask = () => {
      fetchSetupPhase()
        .then((next) => {
          if (!alive) return;
          setPhase(next);
          if (next !== 'ready') timer = setTimeout(ask, POLL_MS);
        })
        .catch(() => {
          if (!alive) return;
          // Could not ask: show the normal screens, and try again later.
          setPhase(null);
          timer = setTimeout(ask, POLL_MS);
        });
    };
    ask();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  return phase === null || phase === 'ready' ? null : phase;
}
