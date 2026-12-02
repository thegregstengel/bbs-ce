import React, { useState, useCallback, useEffect } from 'react';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useCorporation } from '../../contexts/CorporationContext';
import { normalizeSelfProfile, PlayerStatsData } from '../../types/player-stats';
import { PlayerStatsDisplay } from '../player/PlayerStatsDisplay';
import { getLevelName, paragonLabel } from '../../utils/playerRanks';
import { Panel, useCollapsed } from '../ui';

// registry key: captain.stats (3.0 E6b) — collapsible `captain.stats`, open by default.
/**
 * Stats — the captain's own season + career stats (was Settings › "Player
 * Stats", `SelfProfileCard`; moved to the Captain page in 3.0 E6b). The
 * stats block builds from the profile context while the panel is open.
 */
export const StatsPanel: React.FC = () => {
  const { playerProfile } = usePlayerProfile();
  const { corporation } = useCorporation();
  const [collapsed] = useCollapsed('captain.stats', false);
  const [statsData, setStatsData] = useState<PlayerStatsData | null>(null);

  const buildStats = useCallback(() => {
    if (!playerProfile) return;

    // Build base stats from context
    const base = normalizeSelfProfile(playerProfile, playerProfile.streak ? {
      count: playerProfile.streak.count,
      bestStreak: playerProfile.streak.bestStreak,
    } : undefined, corporation?.name);

    setStatsData(base);
  }, [playerProfile, corporation?.name]);

  // Same semantics as the old tap-to-expand: the stats build when the
  // panel opens (and refresh while it stays open).
  useEffect(() => {
    if (!collapsed) buildStats();
  }, [collapsed, buildStats]);

  if (!playerProfile) return null;

  const level = playerProfile.level || 1;
  // Server-resolved track title (#346); the domain ladder is the fallback.
  const rankName = getLevelName(level, playerProfile.alignmentScore, playerProfile.identity?.rankTitle);
  const paragon = playerProfile.identity?.paragon.rank ?? 0;
  const kills = playerProfile.stats?.kills || 0;
  const deaths = playerProfile.stats?.deaths || 0;
  const kdRatio = deaths === 0 ? (kills > 0 ? kills.toFixed(1) : '0.0') : (kills / deaths).toFixed(1);
  const subtitle = [
    `${rankName} • Lv.${level}`,
    paragon > 0 ? `💠 ${paragonLabel(paragon)}` : null,
    playerProfile.faction,
    corporation?.name ?? null,
  ].filter(Boolean).join(' · ');

  return (
    <Panel
      title="Stats"
      emoji="📊"
      accent="info"
      subtitle={subtitle}
      value={`K/D ${kdRatio}`}
      collapsible
      storageKey="captain.stats"
    >
      {statsData ? <PlayerStatsDisplay stats={statsData} /> : null}
    </Panel>
  );
};
