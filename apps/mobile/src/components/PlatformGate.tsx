import React, { useCallback, useEffect, useRef, useState } from 'react';
import Constants from 'expo-constants';
import { trpc } from '../../services/trpc';
import { ForceUpdateModal } from './ForceUpdateModal';
import { MaintenanceNotice } from './MaintenanceNotice';
import { shouldForceUpdate } from '../utils/versionCheck';

/**
 * The platform safety rails, client side (gap inventory #16 + #17).
 *
 * `player.me` publishes a small `platform` block — maintenance flag +
 * operator message, and the minimum client version. This component is the
 * ONE place that reads it and, when it must, replaces the entire app with a
 * blocking screen:
 *   - too old  → ForceUpdateModal (written and unit-tested since the port,
 *                imported by nothing until now)
 *   - walled   → MaintenanceNotice, showing the operator's own sentence
 *
 * IT FAILS OPEN, EVERYWHERE. A failed request, an absent `platform` block, a
 * malformed version — every one of those renders the children. The gate can
 * only ever close on a well-formed instruction from the server, because the
 * failure mode of the alternative is "nobody can play and nobody can fix it
 * from the client". `shouldForceUpdate` carries the same contract.
 *
 * It also re-polls, so lowering the wall reaches a player who left the app
 * open without them force-quitting it.
 */
const POLL_MS = 60_000;

interface PlatformState {
  maintenance: boolean;
  maintenanceMessage: string;
  minVersion: string;
  minVersionCode: number;
  updateMessage: string;
}

const currentVersion = Constants.expoConfig?.version ?? '';
const currentVersionCode =
  typeof Constants.expoConfig?.android?.versionCode === 'number' ? Constants.expoConfig.android.versionCode : null;

export const PlatformGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [platform, setPlatform] = useState<PlatformState | null>(null);
  const [checking, setChecking] = useState(false);
  const mounted = useRef(true);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      const me = (await trpc.player.me.query()) as { platform?: PlatformState };
      if (mounted.current) setPlatform(me?.platform ?? null);
    } catch {
      // Fail open: an unreachable or erroring server never gates a player.
      // (The app's own error handling already covers a real outage.)
    } finally {
      if (mounted.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void check();
    const id = setInterval(() => void check(), POLL_MS);
    return () => {
      mounted.current = false;
      clearInterval(id);
    };
  }, [check]);

  if (platform && shouldForceUpdate(platform, { version: currentVersion, versionCode: currentVersionCode })) {
    return (
      <ForceUpdateModal
        currentVersion={currentVersion || 'unknown'}
        minVersion={platform.minVersion}
        message={platform.updateMessage}
      />
    );
  }

  if (platform?.maintenance) {
    return <MaintenanceNotice message={platform.maintenanceMessage} onRetry={() => void check()} retrying={checking} />;
  }

  return <>{children}</>;
};
