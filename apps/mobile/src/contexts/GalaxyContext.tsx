import React, { createContext, useContext, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { AppState, AppStateStatus } from 'react-native';
import { useAuth } from './AuthContext';
import { trpc } from '../../services/backend';

interface Galaxy {
  galaxyId: string;
  name: string;
  creatorName: string | null;
  visibility: 'public' | 'private';
  difficulty?: string; // Made flexible to support any difficulty values
  pvpEnabled: boolean;
  currentPlayers: number;
  maxPlayers: number;
  status: 'active' | 'full' | 'ending' | 'finalizing' | 'ended';
  description?: string;
  isDefault: boolean;
}

interface GalaxyContextType {
  currentGalaxy: Galaxy | null;
  galaxies: Galaxy[];
  loading: boolean;
  error: string | null;
  
  // Deprecated Actions (Use Enhanced Season System)
  refreshGalaxies: (params?: any) => Promise<void>; // Kept for backward compatibility
  joinGalaxy: (galaxyId: string, password?: string) => Promise<{ success: boolean; error?: string }>; // Legacy
  createGalaxy: (params: any) => Promise<{ success: boolean; galaxyId?: string; error?: string }>; // Deprecated
  leaveGalaxy: () => Promise<{ success: boolean; error?: string }>; // Legacy
  
  // UI State
  showGalaxySelection: boolean;
  setShowGalaxySelection: (show: boolean) => void;
  
  // Season end recap
  pendingRecapSeasonId: string | null;
  clearPendingRecap: () => void;

  // Manual Refresh
  refreshCurrentGalaxy: () => Promise<void>;

  // Nav refresh trigger — bump after warp/move so NavScreen reloads
  navRefreshKey: number;
  bumpNavRefresh: () => void;

  // Ship refresh trigger — bump after ship purchase so all screens reload ship data
  shipRefreshKey: number;
  bumpShipRefresh: () => void;
}

const GalaxyContext = createContext<GalaxyContextType | undefined>(undefined);

export const useGalaxy = () => {
  const context = useContext(GalaxyContext);
  if (context === undefined) {
    throw new Error('useGalaxy must be used within a GalaxyProvider');
  }
  return context;
};

interface GalaxyProviderProps {
  children: React.ReactNode;
}

export const GalaxyProvider: React.FC<GalaxyProviderProps> = ({ children }) => {
  const { user } = useAuth();
  const [currentGalaxy, setCurrentGalaxy] = useState<Galaxy | null>(null);
  const [galaxies, setGalaxies] = useState<Galaxy[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showGalaxySelection, setShowGalaxySelection] = useState(false);
  const [modalKey, setModalKey] = useState(0);
  const [pendingRecapSeasonId, setPendingRecapSeasonId] = useState<string | null>(null);
  const acknowledgedRecapRef = useRef<Set<string>>(new Set());
  const clearPendingRecap = React.useCallback(() => {
    if (pendingRecapSeasonId) {
      acknowledgedRecapRef.current.add(pendingRecapSeasonId);
    }
    setPendingRecapSeasonId(null);
  }, [pendingRecapSeasonId]);
  const [navRefreshKey, setNavRefreshKey] = useState(0);
  const bumpNavRefresh = React.useCallback(() => setNavRefreshKey(k => k + 1), []);

  const [shipRefreshKey, setShipRefreshKey] = useState(0);
  const bumpShipRefresh = React.useCallback(() => setShipRefreshKey(k => k + 1), []);

  // Last pg galaxy we were enrolled in — when the enrollment vanishes, a
  // ceremony summary for it means the season ended: show the recap once.
  const lastPgGalaxyRef = useRef<string | null>(null);

  // Memoized function to check current season (can be called manually)
  const checkCurrentSeason = React.useCallback(async () => {
    if (!user?.uid) {
      setCurrentGalaxy(null);
      setShowGalaxySelection(false);
      return;
    }
    
    // pg seasons: enrollment + season browse data replace the galaxy doc
    // listener entirely (live status updates arrive with a later leg).
    try {
      const me: any = await trpc.player.me.query();
      if (!me?.enrollment) {
        // Enrollment gone + a summary exists for where we were = season
        // ended while we played (meta-social §5 ceremony) — recap once.
        const lastGalaxy = lastPgGalaxyRef.current;
        if (lastGalaxy && !acknowledgedRecapRef.current.has(lastGalaxy)) {
          const summary: any = await trpc.season.summary.query({ seasonId: lastGalaxy }).catch(() => null);
          // `acknowledged` is the DURABLE per-season flag (#45) — the
          // in-memory set only covers this session.
          if (summary && !summary.acknowledged) setPendingRecapSeasonId(lastGalaxy);
        } else if (!lastGalaxy) {
          // Cold start: the season may have ended while we were away.
          // The server knows which ceremony this account still owes
          // itself, and the ack keeps it to exactly once.
          const pending: any = await trpc.season.pendingRecap.query().catch(() => null);
          if (pending?.seasonId && !acknowledgedRecapRef.current.has(pending.seasonId)) {
            setPendingRecapSeasonId(pending.seasonId);
          }
        }
        lastPgGalaxyRef.current = null;
        setCurrentGalaxy(null);
        // First-run join surface: a pg player with no enrollment has
        // nowhere else to join from (the tab shell renders empty), so
        // raise the season browser. App.tsx shows a pending recap first.
        setShowGalaxySelection(true);
        return;
      }
      const galaxyId = me.enrollment.player.galaxyId;
      lastPgGalaxyRef.current = galaxyId;
      const seasonRows: any[] = await trpc.season.list.query().catch(() => []);
      const season = seasonRows.find((s: any) => s.id === galaxyId);
      setCurrentGalaxy({
        galaxyId,
        name: season?.name ?? 'Galaxy',
        creatorName: null,
        visibility: 'public',
        difficulty: 'normal',
        pvpEnabled: season?.pvpEnabled ?? false,
        currentPlayers: season?.currentPlayers ?? 0,
        maxPlayers: season?.maxPlayers ?? 0,
        status: (season?.status as Galaxy['status']) ?? 'active',
        // No description: the server has none to serve, and the last value
        // here was an internal codename ("Next-generation galaxy").
        isDefault: false,
      });
      setShowGalaxySelection(false);
    } catch (err) {
      console.error('GalaxyContext: pg season check failed:', err);
    }
  }, [user?.uid]);

  // Listen to player's current season/galaxy using Enhanced Season System
  useEffect(() => {
    if (!user?.uid) {
      setCurrentGalaxy(null);
      setShowGalaxySelection(false);
      return;
    }

    // Initial check
    checkCurrentSeason();

    // Only poll when app is in foreground (60s interval)
    let refreshInterval: NodeJS.Timeout | null = null;

    const handleAppState = (state: AppStateStatus) => {
      if (state === 'active') {
        checkCurrentSeason();
        refreshInterval = setInterval(checkCurrentSeason, 60000);
      } else {
        if (refreshInterval) clearInterval(refreshInterval);
        refreshInterval = null;
      }
    };

    // Start polling if app is already active
    if (AppState.currentState === 'active') {
      refreshInterval = setInterval(checkCurrentSeason, 60000);
    }

    const subscription = AppState.addEventListener('change', handleAppState);

    return () => {
      subscription.remove();
      if (refreshInterval) clearInterval(refreshInterval);
    };
  }, [user?.uid, checkCurrentSeason]);

  // Deprecated function - kept for backward compatibility
  const refreshGalaxies = useCallback(async (params: any = {}) => {
    console.warn('refreshGalaxies is deprecated - use Enhanced Season System instead');
    setLoading(false);
    setGalaxies([]); // Return empty array
    return Promise.resolve();
  }, []);

  // Deprecated function - kept for backward compatibility  
  const joinGalaxy = useCallback(async (galaxyId: string, password?: string) => {
    console.warn('joinGalaxy is deprecated - use Enhanced Season System instead');
    return { success: false, error: 'Custom galaxy joining is deprecated. Please use the Enhanced Season System.' };
  }, []);

  // Deprecated function - kept for backward compatibility
  const createGalaxy = useCallback(async (params: any) => {
    console.warn('createGalaxy is deprecated - use Enhanced Season System instead');
    return { success: false, error: 'Custom galaxy creation is deprecated. Please use the Enhanced Season System.' };
  }, []);

  // Deprecated function - kept for backward compatibility
  const leaveGalaxy = useCallback(async () => {
    console.warn('leaveGalaxy is deprecated - use Enhanced Season System instead');
    return { success: false, error: 'Galaxy leaving is deprecated. Please use the Enhanced Season System.' };
  }, []);

  // Expose manual refresh function
  const refreshCurrentGalaxy = useCallback(async () => {
    console.log('GalaxyContext: Manual refresh triggered');
    await checkCurrentSeason();
  }, [checkCurrentSeason]);

  // Memoize context value to prevent unnecessary re-renders of consumers
  const value = useMemo<GalaxyContextType>(() => ({
    currentGalaxy,
    galaxies,
    loading,
    error,
    refreshGalaxies,
    joinGalaxy,
    createGalaxy,
    leaveGalaxy,
    showGalaxySelection,
    setShowGalaxySelection,
    pendingRecapSeasonId,
    clearPendingRecap,
    refreshCurrentGalaxy,
    navRefreshKey,
    bumpNavRefresh,
    shipRefreshKey,
    bumpShipRefresh,
  }), [currentGalaxy, galaxies, loading, error, refreshGalaxies, joinGalaxy, createGalaxy, leaveGalaxy, showGalaxySelection, pendingRecapSeasonId, clearPendingRecap, refreshCurrentGalaxy, navRefreshKey, bumpNavRefresh, shipRefreshKey, bumpShipRefresh]);

  return (
    <GalaxyContext.Provider value={value}>
      {children}
    </GalaxyContext.Provider>
  );
};