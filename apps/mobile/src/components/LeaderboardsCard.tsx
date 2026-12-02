import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { getDominionBoardAnywhere, getLeaderboardScreenData, getSeasonLeaderboardAnywhere } from '../../services/screenData';
import { PlayerProfileModal } from './player/PlayerProfileModal';
import { CorpProfileModal, CorpLeaderboardData } from './corporations/CorpProfileModal';
import { getLevelName, formatNumber, paragonLabel } from '../utils/playerRanks';
import { COLORS, RADIUS, SPACING, TEXT } from '../theme';
import { EmptyState, LoadingState, Panel, Row, SegmentedTabs } from './ui';

/**
 * LeaderboardsCard (3.0 E5, registry key `comms.leaderboards`) — ONE Panel:
 * the season picker (when a season has ended) and the eight board chips on
 * SegmentedTabs, rows on THE Row, the captain's own row highlighted. Same
 * data paths (screens.leaderboard seed, per-board fetch, Dominion scope ×
 * window) and the same Player / Corp profile modals.
 */
interface LeaderboardEntryProps {
  rank: number;
  name: string;
  score: number;
  secondaryScore?: number;
  level?: number;
  faction?: string;
  factionTitle?: string;
  /** Legend rank past the level cap (#348); 0/absent hides it. */
  paragon?: number;
  shipName?: string;
  shipClass?: string;
  isCurrentPlayer?: boolean;
  category: string;
  playerId?: string;
  onPlayerPress?: (playerId: string) => void;
  corpData?: CorpLeaderboardData;
  onCorpPress?: (corpData: CorpLeaderboardData) => void;
  /** #386: 'seasonScore' when the overall board ranks the one season score. */
  scoreKind?: string;
  /** Dominion tab: which window `score` is ('season' → secondary is the recent window). */
  dominionWindow?: DominionWindow;
}

type DominionWindow = 'season' | 'recent';
type DominionScope = 'solo' | 'corps';
const isCorpBoard = (category: string) => category === 'corps' || category === 'dominion_corps';

const getRankIcon = (rank: number) => {
  if (rank === 1) return '🥇';
  if (rank === 2) return '🥈';
  if (rank === 3) return '🥉';
  return `#${rank}`;
};

const LeaderboardEntry: React.FC<LeaderboardEntryProps> = ({
  rank,
  name,
  score,
  secondaryScore,
  level,
  faction,
  factionTitle,
  paragon,
  shipName,
  shipClass,
  isCurrentPlayer = false,
  category,
  playerId,
  onPlayerPress,
  corpData,
  onCorpPress,
  scoreKind,
  dominionWindow,
}) => {
  const getScoreDisplay = () => {
    if (category === 'overall' && secondaryScore !== undefined) {
      const unit = scoreKind === 'seasonScore' ? 'pts' : 'XP';
      return `${formatNumber(score)} ${unit} | ${formatNumber(secondaryScore)} CR`;
    }
    if (category === 'dominion' || category === 'dominion_corps') {
      if (secondaryScore === undefined) return `${formatNumber(score)} pts`;
      const other = dominionWindow === 'recent' ? 'season' : '30d';
      return `${formatNumber(score)} pts | ${formatNumber(secondaryScore)} ${other}`;
    }
    if (category === 'most_wanted' && secondaryScore !== undefined) {
      return `${formatNumber(score)} cr | ${secondaryScore} bounties`;
    }
    if (category === 'bountyHunter' && secondaryScore !== undefined) {
      return `${formatNumber(score)} cr | ${secondaryScore} collected`;
    }
    return formatNumber(score);
  };

  // Prefer the server-resolved rank title on the captain's alignment track
  // (#346, rides the board as rankTitle → factionTitle); fall back to the
  // neutral track of the one domain ladder.
  const rankTitle = factionTitle || (level ? getLevelName(level) : null);
  const ship = shipName || shipClass;
  const detail = [
    rankTitle ? `${rankTitle} • Lv.${level}` : null,
    paragon && paragon > 0 ? `💠 ${paragonLabel(paragon)}` : null,
    faction || null,
  ].filter(Boolean).join(' · ');

  const isCorpEntry = isCorpBoard(category) && corpData && onCorpPress;
  const isPlayerEntry = !isCorpBoard(category) && playerId && onPlayerPress;
  const isTappable = !isCurrentPlayer && (isCorpEntry || isPlayerEntry);

  const handlePress = () => {
    if (isCorpEntry) {
      onCorpPress!(corpData!);
    } else if (isPlayerEntry) {
      onPlayerPress!(playerId!);
    }
  };

  return (
    <Row
      pill={getRankIcon(rank)}
      pillTone={rank <= 3 ? 'gold' : 'dim'}
      title={ship ? `${name}  ·  ${ship}` : name}
      detail={detail || undefined}
      value={<Text style={[styles.score, isCurrentPlayer && styles.scoreMine]}>{getScoreDisplay()}</Text>}
      onPress={isTappable ? handlePress : undefined}
      style={isCurrentPlayer ? styles.meRow : undefined}
      testID={isCurrentPlayer ? 'leaderboard-me' : undefined}
    />
  );
};

export const LeaderboardsCard: React.FC<{ seasonPicker?: React.ReactNode }> = ({ seasonPicker }) => {
  const [activeCategory, setActiveCategory] = useState('overall');
  const [, setPlayerProfile] = useState<any>(null);
  const [leaderboards, setLeaderboards] = useState<Record<string, any[]>>({});
  const [loading, setLoading] = useState(false);
  const [seasonInfo, setSeasonInfo] = useState<any>(null);
  const [notInSeason, setNotInSeason] = useState(false);
  // #386: 'seasonScore' when this season's overall board ranks the one score.
  const [overallScoreKind, setOverallScoreKind] = useState<string>('xp');
  // #390/#391 Dominion tab: captains or corps, season total or last 30 days.
  const [dominionScope, setDominionScope] = useState<DominionScope>('solo');
  const [dominionWindow, setDominionWindow] = useState<DominionWindow>('season');
  const [dominionCounts, setDominionCounts] = useState<boolean | null>(null);
  const dominionKey = `dominion:${dominionScope}:${dominionWindow}`;

  const loadScreenData = async () => {
    try {
      const response = await getLeaderboardScreenData({ limit: 20 });

      if (response.ok && response.data) {
        const { player, season, leaderboard, notInSeason: noSeason } = response.data;

        if (player) setPlayerProfile(player);

        if (noSeason) {
          setNotInSeason(true);
          return;
        }

        // Season info — name and endDate at top level, matches formatSeasonCountdown
        if (season) setSeasonInfo(season);
        if (response.data.overallScoreKind) setOverallScoreKind(response.data.overallScoreKind);

        // Seed the overall leaderboard — apply same name mapping as loadLeaderboard
        if (leaderboard?.overall?.length > 0) {
          const mapped = leaderboard.overall.map((entry: any) => ({
            ...entry,
            name: entry.corpName || entry.displayName || "Unknown Captain",
            faction: entry.alignment || entry.faction,
            factionTitle: entry.factionTitle,
            paragon: entry.paragon,
            playerId: entry.playerId,
          }));
          setLeaderboards((prev) => ({ ...prev, overall: mapped }));
        }
      } else if (
        response.code === 'ERR_NO_SEASON' ||
        response.message?.includes('not in a season')
      ) {
        setNotInSeason(true);
      }
    } catch (err) {
      // Silently fail — leaderboard is non-critical
    }
  };

  useEffect(() => {
    loadScreenData();
  }, []);

  const categories = [
    { id: 'overall', label: 'Overall', emoji: '🏆' },
    { id: 'combat', label: 'Combat', emoji: '⚔️' },
    { id: 'missions', label: 'Missions', emoji: '📋' },
    // Gap #32 — v1's Achiever board, the one category that never got a v2
    // tab. Scores claimed goal-ladder tiers.
    { id: 'achiever', label: 'Achievers', emoji: '🎯' },
    { id: 'corps', label: 'Corps', emoji: '🏛️' },
    // #390/#391 — control the galaxy: held ports + developed planets + starbases, every 4h.
    { id: 'dominion', label: 'Dominion', emoji: '🌌' },
    { id: 'most_wanted', label: 'Most Wanted', emoji: '🎯' },
    { id: 'bountyHunter', label: 'Bounty Hunters', emoji: '🏴‍☠️' },
  ];

  // Load leaderboard data when category changes
  useEffect(() => {
    if (activeCategory === 'dominion') {
      loadDominion(dominionScope, dominionWindow);
    } else {
      loadLeaderboard(activeCategory);
    }
  }, [activeCategory, dominionScope, dominionWindow]);

  const loadDominion = async (scope: DominionScope, window: DominionWindow) => {
    const key = `dominion:${scope}:${window}`;
    if (leaderboards[key]) return;
    setLoading(true);
    try {
      const response = await getDominionBoardAnywhere({ scope, window, limit: 20 });
      if (response.ok && response.data) {
        setDominionCounts(!!response.data.dominionCounts);
        const entries = response.data.entries.map((entry: any) => ({
          ...entry,
          name: entry.corpName || entry.displayName,
        }));
        setLeaderboards((prev) => ({ ...prev, [key]: entries }));
      } else if (response.code === 'ERR_NO_SEASON') {
        setNotInSeason(true);
      }
    } catch {
      // non-critical — the tab shows its empty state
    } finally {
      setLoading(false);
    }
  };

  const loadLeaderboard = async (category: string) => {
    // Return cached data if already loaded
    if (leaderboards[category]) {
      return;
    }

    setLoading(true);
    try {
      // Server-authoritative, through the platform seam (pg tRPC or legacy callable).
      const response = await getSeasonLeaderboardAnywhere({ category, limit: 20 });

      if (response.ok && response.data) {
        const entries = response.data.entries.map((entry: any) => ({
          rank: entry.rank,
          name: entry.corpName || entry.displayName,
          score: entry.score,
          secondaryScore: entry.secondaryScore,
          level: entry.level,
          faction: entry.alignment || entry.faction,
          factionTitle: entry.factionTitle,
          paragon: entry.paragon,
          isCurrentPlayer: entry.isCurrentPlayer,
          playerId: entry.playerId,
          shipName: entry.shipName,
          shipClass: entry.shipClass,
          // Corp-specific fields for CorpProfileModal
          corpId: entry.corpId,
          corpName: entry.corpName,
          alignment: entry.alignment,
          memberCount: entry.memberCount,
          missions: entry.missions,
          xp: entry.xp,
          credits: entry.credits,
        }));

        setLeaderboards((prev) => ({
          ...prev,
          [category]: entries,
        }));
      } else {
        // Check if error is due to not being in a season
        if (response.code === 'ERR_NO_SEASON' || response.message?.includes('must be in a season')) {
          setNotInSeason(true);
        }
        // Don't use console.error - it triggers error screen
      }
    } catch (error) {
      // Network error or exception - silently fail
      setNotInSeason(true);
    } finally {
      setLoading(false);
    }
  };

  const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null);
  const [selectedCorpData, setSelectedCorpData] = useState<CorpLeaderboardData | null>(null);

  const isDominion = activeCategory === 'dominion';
  const currentLeaderboard = (isDominion ? leaderboards[dominionKey] : leaderboards[activeCategory]) || [];
  const entryCategory = isDominion && dominionScope === 'corps' ? 'dominion_corps' : activeCategory;

  const [seasonCountdown, setSeasonCountdown] = useState<string | null>(null);

  // Compute countdown from endDate
  const computeCountdown = (endDate: any): string | null => {
    try {
      let end: Date;
      if (endDate?.toDate) {
        end = endDate.toDate();
      } else if (endDate?._seconds) {
        end = new Date(endDate._seconds * 1000);
      } else {
        end = new Date(endDate);
      }

      const diffMs = end.getTime() - Date.now();
      if (diffMs <= 0) return 'Ended';

      const diffDays = Math.floor(diffMs / 86400000);
      const diffHours = Math.floor((diffMs % 86400000) / 3600000);
      const diffMins = Math.floor((diffMs % 3600000) / 60000);

      if (diffDays > 0) return `${diffDays}d ${diffHours}h`;
      if (diffHours > 0) return `${diffHours}h ${diffMins}m`;
      return `${diffMins}m`;
    } catch {
      return null;
    }
  };

  // Update countdown every minute; recalculate when seasonInfo changes
  useEffect(() => {
    if (!seasonInfo?.endDate) {
      setSeasonCountdown(null);
      return;
    }

    // Set immediately, then tick every 60s
    setSeasonCountdown(computeCountdown(seasonInfo.endDate));

    const timer = setInterval(() => {
      setSeasonCountdown(computeCountdown(seasonInfo.endDate));
    }, 60000);

    return () => clearInterval(timer);
  }, [seasonInfo?.endDate]);

  // Gap #30 — season context. dayNumber/totalDays are computed server-side
  // (domain seasonProgress); an open-ended season has no totalDays, so it
  // reads "Day 12" and stops there.
  const seasonLine = seasonInfo
    ? seasonInfo.dayNumber
      ? `Day ${seasonInfo.dayNumber}${seasonInfo.totalDays ? ` of ${seasonInfo.totalDays}` : ''}${seasonCountdown ? ` · ${seasonCountdown} left` : ''}`
      : seasonCountdown
        ? `${seasonCountdown} left`
        : undefined
    : undefined;

  const activeLabel = categories.find((c) => c.id === activeCategory)?.label ?? '';

  return (
    <>
      <Panel
        title="Leaderboards"
        panelKey="comms.leaderboards"
        emoji="🏆"
        accent="attention"
        subtitle={seasonInfo ? `${seasonInfo.name || 'Current Season'}${seasonLine ? ` · ${seasonLine}` : ''}` : undefined}
        value={`${currentLeaderboard.length || ''}`.trim() || undefined}
      >
        {seasonPicker}

        {/* Board chips */}
        <SegmentedTabs variant="chips" tabs={categories} active={activeCategory} onChange={setActiveCategory} style={styles.chips} />

        {isDominion && (
          <>
            <View style={styles.dominionRow}>
              <SegmentedTabs<DominionScope>
                variant="chips"
                tabs={[{ id: 'solo', label: 'Captains' }, { id: 'corps', label: 'Corps' }]}
                active={dominionScope}
                onChange={setDominionScope}
                style={styles.dominionChips}
              />
              <SegmentedTabs<DominionWindow>
                variant="chips"
                tabs={[{ id: 'season', label: 'Season' }, { id: 'recent', label: 'Last 30 days' }]}
                active={dominionWindow}
                onChange={setDominionWindow}
                style={styles.dominionChips}
              />
            </View>
            <Text style={styles.dominionNote}>
              Points every 4 hours for held ports, developed planets (by structure level) and starbases.
              {dominionCounts === false ? ' Preview — the Galactic Dominion award counts from next season.' : ''}
            </Text>
          </>
        )}

        <Text style={styles.listTitle}>{activeLabel} Rankings</Text>

        {loading ? (
          <LoadingState panels={2} />
        ) : notInSeason ? (
          <EmptyState text="Join a season to view leaderboards and compete with other players." />
        ) : currentLeaderboard.length === 0 ? (
          <EmptyState text="No rankings yet. Complete some activities to appear on the leaderboards." />
        ) : (
          currentLeaderboard.map((entry) => (
            <LeaderboardEntry
              key={entry.rank}
              rank={entry.rank}
              name={entry.name}
              score={entry.score}
              secondaryScore={entry.secondaryScore}
              level={entry.level}
              faction={entry.faction}
              factionTitle={entry.factionTitle}
              paragon={entry.paragon}
              shipName={entry.shipName}
              shipClass={entry.shipClass}
              isCurrentPlayer={entry.isCurrentPlayer}
              category={entryCategory}
              scoreKind={overallScoreKind}
              dominionWindow={dominionWindow}
              playerId={entry.playerId}
              onPlayerPress={setSelectedPlayerId}
              corpData={entry.corpId ? {
                corpId: entry.corpId,
                corpName: entry.corpName || entry.name,
                alignment: entry.alignment || '',
                memberCount: entry.memberCount || 0,
                score: entry.score,
                missions: entry.missions || 0,
                xp: entry.xp || 0,
                credits: entry.credits || 0,
                rank: entry.rank,
              } : undefined}
              onCorpPress={setSelectedCorpData}
            />
          ))
        )}
      </Panel>

      <PlayerProfileModal
        visible={!!selectedPlayerId}
        playerId={selectedPlayerId}
        onClose={() => setSelectedPlayerId(null)}
      />

      <CorpProfileModal
        visible={!!selectedCorpData}
        corpData={selectedCorpData}
        onClose={() => setSelectedCorpData(null)}
      />
    </>
  );
};

const styles = StyleSheet.create({
  chips: { marginBottom: SPACING.SM },
  dominionRow: { marginBottom: 2 },
  dominionChips: { marginBottom: 6 },
  dominionNote: { ...TEXT.ROW_DETAIL, marginBottom: 6 },
  listTitle: { ...TEXT.SECTION, marginTop: 4, marginBottom: 2, textTransform: 'uppercase', letterSpacing: 1 },
  score: { ...TEXT.PANEL_VALUE, color: COLORS.TEXT_PRIMARY, marginLeft: SPACING.SM, textAlign: 'right' },
  scoreMine: { color: COLORS.TEAL },
  meRow: { backgroundColor: COLORS.SURFACE_RAISED, borderRadius: RADIUS.SM, paddingHorizontal: 6, marginHorizontal: -6 },
});
