import React, { createContext, useContext, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import { useAuth } from './AuthContext';
import { trpc } from '../../services/backend';
import { setProfileDirtyListener } from '../../services/trpc';
import { toLegacyInventory } from '../../services/screenData';
import { subscribeLiveEvents } from '../../services/live';
import { refreshCommsUnread } from '../../services/commsBadge';
import { playCutsceneGlobal } from './CutsceneContext';

interface PlayerProfile {
  playerId: string;
  displayName: string;
  galaxyId: string | null;
  credits: number;
  bankCredits: number;
  turnsRemaining: number;
  maxDaily: number;
  nextReset: string;
  /** Banked turns (#337) — server-provided regen shape; never mirrored client-side. */
  turnRegenMode?: 'reset' | 'accrue';
  /** Turns one cycle boundary pays (reset mode: the full tank). */
  turnsPerCycle?: number;
  level: number;
  xp: number;
  faction: string;
  alignmentScore: number;
  /**
   * W1b captain identity off player.me (server-derived, cosmetic): rank title
   * on the alignment track, badges, Legend, next milestone. Optional — a
   * server predating it just leaves the local ladder fallback in charge.
   */
  identity?: {
    rankTitle: string;
    rankTrack: 'lawful' | 'neutral' | 'outlaw';
    paragon: { rank: number; xpIntoRank: number; xpStep: number };
    badges: Array<{ key: string; label: string; icon: string; level: number }>;
    nextMilestone?: { level: number; rewards: Array<{ level: number; kind: string; key: string; label: string }> } | null;
  };
  corpId: string | null;
  corpRole: string | null;
  goodsCloakingDevices: number;
  cloakedUntil: string | null; // ISO timestamp — ship cloak expiry (issue #815)
  inventory: {
    fighters: number;
    workers: number;
    beacons: number;
    mines: number;
    limpets?: number;
    goodsCloakingDevices: number;
    shipCloakingDevices: number;
  };
  region?: string;
  /** The captain's sector number (pg: `enrollment.player.sectorNumber`) — the HeaderBar identity row. */
  sectorNumber?: number;
  ship?: {
    id: string;
    name: string;
    classKey: string;
    status: string;
    /**
     * 3.0 HeaderBar vitals (E5) — the same `enrollment.ship` numbers the Ship
     * tab reads; absent on legacy seasons (the bars hide).
     */
    shields?: number;
    maxShields?: number;
    hull?: number;
    maxHull?: number;
  };
  stats: {
    kills: number;
    deaths: number;
    planetsColonized: number;
    creditsEarned: number;
    distanceTraveled: number;
    missionsCompleted: number;
    goalsCompleted: number;
    bountiesCollected: number;
    totalBountyCreditsEarned: number;
    sectorsExplored: number;
    tradesCompleted: number;
    timePlayedMinutes: number;
    streakMilestonesHit: number;
    /** Sells over cost basis (#427) — the Getting Started "sell for a profit" step. */
    profitableSells: number;
    /**
     * #582 — the season win record by opponent. Optional: absent on legacy
     * seasons and on a server that predates the fields (read as 0).
     */
    pvpWins?: number;
    pvpLosses?: number;
    npcWins?: number;
  };
  streak?: {
    count: number;
    bestStreak: number;
  };
}

interface PlayerProfileContextType {
  playerProfile: PlayerProfile | null;
  loading: boolean;
  error: string | null;
  
  // Data refresh. `silent` skips the loading flag — for background re-syncs
  // (e.g. corp membership after a join) that must not blank dependent views.
  refreshProfile: (opts?: { silent?: boolean }) => Promise<void>;
  
  // Optimistic updates for immediate UI feedback
  updateCredits: (delta: number) => void;
  updateTurns: (delta: number) => void;
  updateXP: (delta: number) => void;
  updateStats: (statUpdates: Partial<PlayerProfile['stats']>) => void;
  
  // Reset optimistic updates when real data arrives
  resetOptimisticUpdates: () => void;
}

const PlayerProfileContext = createContext<PlayerProfileContextType | undefined>(undefined);

export const usePlayerProfile = () => {
  const context = useContext(PlayerProfileContext);
  if (context === undefined) {
    throw new Error('usePlayerProfile must be used within a PlayerProfileProvider');
  }
  return context;
};

interface PlayerProfileProviderProps {
  children: React.ReactNode;
}

export const PlayerProfileProvider: React.FC<PlayerProfileProviderProps> = ({ children }) => {
  const { user } = useAuth();
  const [playerProfile, setPlayerProfile] = useState<PlayerProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  
  // Last level seen by the live listener (level-up cut-scene detection)
  const prevLevelRef = useRef<number | null>(null);

  // Track optimistic updates to avoid overriding real data
  const [optimisticUpdates, setOptimisticUpdates] = useState<{
    credits: number;
    turnsRemaining: number;
    xp: number;
    stats: Partial<PlayerProfile['stats']>;
  }>({
    credits: 0,
    turnsRemaining: 0,
    xp: 0,
    stats: {}
  });

  // pg: player.me shaped to the legacy PlayerProfile the header consumes.
  const fetchPgProfile = useCallback(async (): Promise<PlayerProfile | null> => {
    const me: any = await trpc.player.me.query();
    if (!me?.enrollment) return null;
    // pg inventory keys → the legacy display names (fighters/workers cards).
    const inv: Record<string, number> = await trpc.items.mine.query().catch(() => ({} as Record<string, number>));
    const p = me.enrollment.player;
    const ship = me.enrollment.ship;
    return {
      // pg identity is the per-season PLAYER row id — everything the pg
      // backend returns (planet ownerId, corp rosters, leaderboards) speaks
      // player ids, never Firebase uids. Exposing the uid here broke every
      // ownership comparison (v2.0.7 #1: isPlanetOwner was always false).
      playerId: p.id,
      displayName: p.handle,
      galaxyId: p.galaxyId,
      credits: p.credits,
      bankCredits: p.bankCredits,
      turnsRemaining: p.turns,
      maxDaily: p.maxTurns,
      nextReset: p.nextTurnReset,
      turnRegenMode: p.turnRegenMode,
      turnsPerCycle: p.turnsPerCycle,
      level: p.level,
      xp: p.xp,
      // Server-derived side (factionSideOf w/ the galaxy's memberAlignment).
      faction: me.enrollment.factionSide === 'federation' ? 'Federation' : me.enrollment.factionSide === 'pirate' ? 'Pirate' : 'Neutral',
      alignmentScore: p.alignment,
      identity: me.enrollment.identity ?? undefined,
      corpId: p.corpId ?? null,
      corpRole: null,
      goodsCloakingDevices: inv.goods_cloaking_device ?? 0,
      // Ship cloak expiry rides player.me as of v2.0.7 (was hardcoded null,
      // which hid active cloaks from every consumer).
      cloakedUntil: p.cloakedUntil ?? null,
      // Deployables (beacons/mines/limpets) are inventory items again —
      // v1 buy-then-carry restored 2026-07-15; ONE mapping in screenData.
      inventory: toLegacyInventory(inv) as PlayerProfile['inventory'],
      region: undefined,
      sectorNumber: typeof p.sectorNumber === 'number' ? p.sectorNumber : undefined,
      ship: ship
        ? {
            id: ship.id,
            name: ship.name,
            classKey: ship.classKey,
            status: ship.disabled ? 'DISABLED' : 'ACTIVE',
            shields: ship.shields ?? undefined,
            maxShields: ship.maxStats?.shields ?? ship.shields ?? undefined,
            hull: ship.hull ?? undefined,
            maxHull: ship.maxStats?.hull ?? ship.hull ?? undefined,
          }
        : undefined,
      // Season stats now ride player.me (they were hardcoded zeros here,
      // which made the settings Player Stats card show K/D 0/0 while the
      // leaderboard public-profile modal showed the truth). Keys the wire
      // doesn't carry (nothing writes them server-side) stay 0.
      stats: {
        kills: p.seasonStats?.kills ?? 0,
        deaths: p.seasonStats?.deaths ?? 0,
        planetsColonized: p.seasonStats?.planetsColonized ?? 0,
        // Season-end projection only (liquid credits) — never a live stat.
        creditsEarned: 0,
        distanceTraveled: p.seasonStats?.distanceTraveled ?? 0,
        missionsCompleted: p.seasonStats?.missionsCompleted ?? 0,
        goalsCompleted: p.seasonStats?.goalsCompleted ?? 0,
        bountiesCollected: p.seasonStats?.bountiesCollected ?? 0,
        totalBountyCreditsEarned: p.seasonStats?.totalBountyCreditsEarned ?? 0,
        sectorsExplored: p.seasonStats?.sectorsExplored ?? 0,
        tradesCompleted: p.seasonStats?.tradesCompleted ?? 0,
        // Untrackable server-side; 0 → the card hides the Time Played row.
        timePlayedMinutes: 0,
        streakMilestonesHit: p.seasonStats?.streakMilestonesHit ?? 0,
        profitableSells: p.seasonStats?.profitableSells ?? 0,
        pvpWins: p.seasonStats?.pvpWins ?? 0,
        pvpLosses: p.seasonStats?.pvpLosses ?? 0,
        npcWins: p.seasonStats?.npcWins ?? 0,
      },
      streak: undefined,
    };
  }, [user?.uid]);

  // pg equivalent of a snapshot arriving: full profile set, level-up
  // detection, optimistic overlay reset — same semantics as the listener.
  const applyPgProfile = useCallback(async () => {
    try {
      const profile = await fetchPgProfile();
      if (!profile) {
        setPlayerProfile(null);
        return;
      }
      if (prevLevelRef.current !== null && profile.level > prevLevelRef.current) {
        void playCutsceneGlobal('level-up', { captionCtx: { level: String(profile.level) } });
      }
      prevLevelRef.current = profile.level;
      setPlayerProfile(prev => (prev ? { ...profile, region: prev.region, ship: profile.ship ?? prev.ship } : profile));
      setOptimisticUpdates({ credits: 0, turnsRemaining: 0, xp: 0, stats: {} });
      setError(null);
    } catch (err: any) {
      console.error('pg profile refresh failed:', err);
    }
  }, [fetchPgProfile]);

  // Keep the profile fresh: action-driven refetch, a slow poll and a
  // foreground refetch here; the WS live stream is armed in the next effect.
  useEffect(() => {
    if (!user?.uid) {
      setPlayerProfile(null);
      return;
    }

    prevLevelRef.current = null;
    void applyPgProfile();
    // Debounced refetch: a burst of dirty marks (warp hops, multi-lot
    // sale) coalesces into one trailing refetch.
    let pending: ReturnType<typeof setTimeout> | null = null;
    const refetchSoon = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        void applyPgProfile();
        // The same private row may be a dispatch: the Comms badge re-reads
        // the server count so the tab dot lights even while Comms is closed.
        void refreshCommsUnread();
      }, 400);
    };
    // The live.events stream is armed in its own effect below, keyed on
    // the enrolled player — the server rejects an unenrolled subscribe
    // (PRECONDITION_FAILED), which used to kill the channel for good after
    // a first-run join because this effect only re-ran per uid.
    // Action-driven pull: every successful mutation on the tRPC client
    // (move, trade, combat, …) marks the profile dirty — the same
    // debounced refetch, no per-call-site wiring. Covers players whose
    // WS never connects with zero visible lag after their own actions.
    setProfileDirtyListener(refetchSoon);
    // WS is the fast path, not the only path (launch-day report: a
    // WS-hostile network froze the header at join values while gameplay
    // proceeded over HTTP). Safety net: a slow poll plus a refetch when
    // the app returns to foreground — catches state changes done TO you
    // (combat losses, taxes) when the socket is down.
    const poll = setInterval(() => void applyPgProfile(), 60_000);
    const appState = AppState.addEventListener('change', (s) => {
      if (s === 'active') void applyPgProfile();
    });
    return () => {
      if (pending) clearTimeout(pending);
      setProfileDirtyListener(null);
      clearInterval(poll);
      appState.remove();
    };
  }, [user?.uid, applyPgProfile]);

  // pg live channel: (re)subscribe whenever the ENROLLMENT changes (first
  // join, season switch). Keyed on player + galaxy ids so an unenrolled
  // attempt is never made and a join re-arms the stream.
  const livePlayerId = playerProfile?.playerId ?? null;
  const liveGalaxyId = playerProfile?.galaxyId ?? null;
  useEffect(() => {
    if (!user?.uid || !livePlayerId) return;
    // My state changes ride the private channel; a burst (warp hops,
    // multi-lot sale) coalesces into one trailing refetch.
    let pending: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribeLiveEvents(
      (event) => {
        if (!event.private || pending) return;
        pending = setTimeout(() => {
          pending = null;
          void applyPgProfile();
        }, 400);
      },
      (err) => console.error('live profile stream error:', err),
      { galaxyId: liveGalaxyId }
    );
    return () => {
      if (pending) clearTimeout(pending);
      unsubscribe();
    };
  }, [user?.uid, livePlayerId, liveGalaxyId, applyPgProfile]);

  // Fetch full profile data (including ship and region info)
  const refreshProfile = useCallback(async (opts?: { silent?: boolean }) => {
    if (!user?.uid) return;
    // `opts` may be a press event when wired straight to onPress — only a
    // literal `silent: true` skips the loading flag.
    const silent = opts?.silent === true;
    if (!silent) setLoading(true);
    await applyPgProfile();
    if (!silent) setLoading(false);
  }, [user?.uid, applyPgProfile]);

  // Load initial full profile data
  useEffect(() => {
    if (user?.uid && !playerProfile) {
      refreshProfile();
    }
  }, [user?.uid, playerProfile, refreshProfile]);

  // Optimistic update functions for immediate UI feedback
  const updateCredits = useCallback((delta: number) => {
    setOptimisticUpdates(prev => ({
      ...prev,
      credits: prev.credits + delta
    }));
  }, []);

  const updateTurns = useCallback((delta: number) => {
    setOptimisticUpdates(prev => ({
      ...prev,
      turnsRemaining: prev.turnsRemaining + delta
    }));
  }, []);

  const updateXP = useCallback((delta: number) => {
    setOptimisticUpdates(prev => ({
      ...prev,
      xp: prev.xp + delta
    }));
  }, []);

  const updateStats = useCallback((statUpdates: Partial<PlayerProfile['stats']>) => {
    setOptimisticUpdates(prev => ({
      ...prev,
      stats: {
        ...prev.stats,
        ...Object.entries(statUpdates).reduce((acc, [key, value]) => {
          acc[key as keyof PlayerProfile['stats']] = 
            (prev.stats[key as keyof PlayerProfile['stats']] || 0) + (value || 0);
          return acc;
        }, {} as Partial<PlayerProfile['stats']>)
      }
    }));
  }, []);

  const resetOptimisticUpdates = useCallback(() => {
    setOptimisticUpdates({
      credits: 0,
      turnsRemaining: 0,
      xp: 0,
      stats: {}
    });
  }, []);

  // Memoize display profile to prevent new object on every render
  const displayProfile = useMemo(() => {
    if (!playerProfile) return null;
    return {
      ...playerProfile,
      credits: Math.max(0, playerProfile.credits + optimisticUpdates.credits),
      turnsRemaining: Math.max(0, playerProfile.turnsRemaining + optimisticUpdates.turnsRemaining),
      xp: Math.max(0, playerProfile.xp + optimisticUpdates.xp),
      stats: {
        ...playerProfile.stats,
        ...Object.entries(optimisticUpdates.stats).reduce((acc, [key, value]) => {
          const baseValue = playerProfile.stats[key as keyof PlayerProfile['stats']] || 0;
          acc[key as keyof PlayerProfile['stats']] = Math.max(0, baseValue + (value || 0));
          return acc;
        }, {} as PlayerProfile['stats'])
      }
    };
  }, [playerProfile, optimisticUpdates]);

  // Memoize context value to prevent cascading re-renders
  const value = useMemo<PlayerProfileContextType>(() => ({
    playerProfile: displayProfile,
    loading,
    error,
    refreshProfile,
    updateCredits,
    updateTurns,
    updateXP,
    updateStats,
    resetOptimisticUpdates,
  }), [displayProfile, loading, error, refreshProfile, updateCredits, updateTurns, updateXP, updateStats, resetOptimisticUpdates]);

  return (
    <PlayerProfileContext.Provider value={value}>
      {children}
    </PlayerProfileContext.Provider>
  );
};
