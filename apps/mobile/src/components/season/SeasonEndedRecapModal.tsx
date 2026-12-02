import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  Modal,
  TouchableOpacity,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import type { SeasonRecapData } from '../../../services/seamTypes';
import {
  getSeasonRecapAnywhere as getSeasonRecap,
  acknowledgeSeasonRecapAnywhere as acknowledgeSeasonRecap,
} from '../../../services/screenData';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { formatNumber } from '../../utils/playerRanks';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { ErrorState, LoadingState, Panel, PanelSection, Row, StatusBanner } from '../ui';

interface SeasonEndedRecapModalProps {
  seasonId: string;
  visible: boolean;
  onDismiss: () => void;
}

/**
 * SeasonEndedRecapModal — the end-of-season ceremony (3.0 E5): still a
 * full-screen, non-dismissable page, now built on the primitives: ONE Panel
 * per block (narrative · awards · legacy · winners · final board · your
 * stats · totals), the long lists collapsible, the Continue button pinned.
 * Same recap fetch + acknowledge as before.
 */
export const SeasonEndedRecapModal: React.FC<SeasonEndedRecapModalProps> = ({
  seasonId,
  visible,
  onDismiss,
}) => {
  const insets = useSafeAreaInsets();
  // Leaderboard rows carry pg PLAYER row ids, not Firebase uids — highlight
  // "me" off the same identity the rest of the client compares on.
  const { playerProfile } = usePlayerProfile();
  const [recap, setRecap] = useState<SeasonRecapData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible || !seasonId) return;

    let cancelled = false;
    setLoading(true);
    setError(null);

    getSeasonRecap(seasonId)
      .then((data) => {
        if (!cancelled) {
          setRecap(data);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err.message || 'Failed to load recap');
          setLoading(false);
        }
      });

    return () => { cancelled = true; };
  }, [visible, seasonId]);

  const handleDismiss = async () => {
    await acknowledgeSeasonRecap(seasonId);
    onDismiss();
  };

  const getRankIcon = (rank: number) => {
    if (rank === 1) return '🥇';
    if (rank === 2) return '🥈';
    if (rank === 3) return '🥉';
    return `#${rank}`;
  };

  const getWinnerLabel = (key: string): string => {
    const labels: Record<string, string> = {
      credits: 'Richest Captain',
      xp: 'Most Experienced',
      kills: 'Most Kills',
      deaths: 'Most Deaths',
      planetsOwned: 'Planet Baron',
      missionsCompleted: 'Mission Master',
      sectorsVisited: 'Explorer',
      achiever: 'Top Achiever',
      bountiesCollected: 'Bounty Hunter',
      longestStreak: 'Longest Streak',
    };
    return labels[key] || key;
  };

  const getWinnerIcon = (key: string): string => {
    const icons: Record<string, string> = {
      credits: '💰',
      xp: '⭐',
      kills: '⚔️',
      deaths: '💀',
      planetsOwned: '🌍',
      missionsCompleted: '📋',
      sectorsVisited: '🗺️',
      achiever: '🎯',
      bountiesCollected: '🏴‍☠️',
      longestStreak: '🔥',
    };
    return icons[key] || '🏆';
  };

  const renderPlayerStats = () => {
    if (!recap?.playerStats) return null;
    const stats = recap.playerStats;

    const statRows = [
      { label: 'Credits', value: formatNumber(stats.credits || 0) },
      { label: 'Level', value: `${stats.level || 1}` },
      { label: 'XP', value: formatNumber(stats.xp || 0) },
      { label: 'Combat Victories', value: `${stats.combatVictories || 0}` },
      { label: 'Combat Defeats', value: `${stats.combatDefeats || 0}` },
      { label: 'Trades Completed', value: `${stats.tradesCompleted || 0}` },
      { label: 'Sectors Explored', value: `${stats.sectorsExplored || 0}` },
      { label: 'Planets Owned', value: `${stats.planetsOwned || 0}` },
      { label: 'Missions Completed', value: `${stats.missionsCompleted || 0}` },
      { label: 'Goals Completed', value: `${stats.goalsCompleted || 0}` },
      { label: 'Bounties Collected', value: `${stats.bountiesCollected || 0}` },
      { label: 'Best Streak', value: `${stats.bestStreak || 0} days` },
    ];

    return (
      <Panel
        title="Your Final Stats"
        emoji="📊"
        accent="info"
        value={recap.playerRank ? `${getRankIcon(recap.playerRank)} #${recap.playerRank}` : undefined}
        collapsible
        storageKey="recap.finalStats"
      >
        {recap.playerRank && (recap.isWinner || recap.isTopThree) ? (
          <StatusBanner
            accent="attention"
            emoji="🏆"
            title={recap.isWinner ? 'SEASON WINNER!' : 'Top 3 finish!'}
            detail={`Final rank #${recap.playerRank}`}
          />
        ) : null}
        {statRows.map((row) => (
          <Row key={row.label} title={row.label} value={row.value} />
        ))}
      </Panel>
    );
  };

  const renderContent = () => {
    if (loading) {
      return (
        <View style={styles.stateWrap}>
          <Text style={styles.loadingText}>Loading season recap...</Text>
          <LoadingState panels={3} />
        </View>
      );
    }

    if (error || !recap) {
      return (
        <View style={styles.stateWrap}>
          <ErrorState message={error || 'No recap data available'} />
          <TouchableOpacity style={styles.dismissButton} onPress={handleDismiss} accessibilityRole="button" accessibilityLabel="Continue">
            <Text style={styles.dismissButtonText}>Continue</Text>
          </TouchableOpacity>
        </View>
      );
    }

    const summary = recap.summary;

    return (
      <>
        <ScrollView style={styles.scrollView} contentContainerStyle={styles.scrollContent}>
          {/* Header */}
          <View style={styles.header}>
            <Text style={styles.headerIcon}>🏆</Text>
            <Text style={styles.headerTitle}>Season Ended</Text>
            <Text style={styles.seasonName}>{recap.seasonName}</Text>
            {summary && (
              <Text style={styles.durationText}>
                {summary.durationDays} day{summary.durationDays !== 1 ? 's' : ''} of adventure
              </Text>
            )}
          </View>

          {/* Narrative wrap (#1254) — story-framed headline + beats */}
          {summary?.narrative && (
            <Panel title={summary.narrative.headline} subtitle={summary.narrative.subtitle} accent="info">
              {summary.narrative.factionOutcome ? (
                <Text style={styles.narrativeFaction}>{summary.narrative.factionOutcome}</Text>
              ) : null}
              {summary.narrative.beats?.map((beat, i) => (
                <Text key={i} style={styles.narrativeBeat}>{beat}</Text>
              ))}
            </Panel>
          )}

          {/* Your Awards (#1256) — persistent medals this player earned */}
          {recap.playerAwards && recap.playerAwards.length > 0 && (
            <Panel title="Your Awards" emoji="🎖️" accent="attention" value={recap.playerAwards.length}>
              {recap.playerAwards.map((award) => (
                <Row key={award.id} emoji={award.icon} title={award.label} />
              ))}
            </Panel>
          )}

          {/* Cosmetic prestige (#1255) — cross-season legacy the player carries
              forward. Purely a badge — the next season still starts fair. */}
          {recap.prestige && (
            <Panel
              title="Your Legacy"
              emoji={recap.prestige.tier.icon}
              accent="legend"
              value={recap.prestige.tier.name}
              footer={
                recap.prestige.nextTier
                  ? `${recap.prestige.nextTier.titlesToGo} more lifetime title${recap.prestige.nextTier.titlesToGo === 1 ? '' : 's'} to reach ${recap.prestige.nextTier.name}.`
                  : undefined
              }
            >
              <Row emoji={recap.prestige.tier.icon} title={`Prestige: ${recap.prestige.tier.name}`} />
              {recap.prestige.titles.length > 0 && (
                <Text style={styles.legacyTitles}>
                  {recap.prestige.titles.map((t) => `${t.icon} ${t.label}`).join('   ')}
                </Text>
              )}
            </Panel>
          )}

          {/* Category Winners */}
          {summary?.winners && Object.keys(summary.winners).length > 0 && (
            <Panel title="Category Winners" emoji="🏅" accent="attention" collapsible storageKey="recap.winners">
              {Object.entries(summary.winners).map(([key, winner]) => {
                if (!winner) return null;
                return (
                  <Row
                    key={key}
                    emoji={getWinnerIcon(key)}
                    title={winner.name}
                    detail={getWinnerLabel(key)}
                    value={formatNumber(winner.value)}
                  />
                );
              })}
            </Panel>
          )}

          {/* Leaderboard */}
          {summary?.leaderboard && summary.leaderboard.length > 0 && (
            <Panel title="Final Leaderboard" emoji="🥇" accent="info" value={summary.leaderboard.length} collapsible storageKey="recap.leaderboard">
              {summary.leaderboard.map((entry) => {
                const me = !!playerProfile?.playerId && entry.playerId === playerProfile.playerId;
                return (
                  <Row
                    key={entry.playerId}
                    pill={getRankIcon(entry.rank)}
                    pillTone={entry.rank <= 3 ? 'gold' : 'dim'}
                    title={entry.name}
                    value={`${formatNumber((entry as any).xp ?? 0)} XP`}
                    style={me ? styles.meRow : undefined}
                  />
                );
              })}
            </Panel>
          )}

          {/* Player's own stats */}
          {renderPlayerStats()}

          {/* Season totals */}
          {summary?.totals && (
            <Panel title="Season Totals" emoji="🌌" accent="economy">
              <PanelSection title="Across the whole galaxy" />
              <Row title="Players" value={`${summary.totals.players || 0}`} />
              <Row title="Kills" value={formatNumber(summary.totals.totalKills || 0)} />
              <Row title="Planets" value={formatNumber(summary.totals.totalPlanetsOwned || 0)} />
              <Row title="Credits" value={formatNumber(summary.totals.totalCreditsEarned || 0)} />
            </Panel>
          )}
        </ScrollView>

        {/* Pinned dismiss — the only way off the ceremony page. */}
        <View style={styles.footer}>
          <TouchableOpacity style={styles.dismissButton} onPress={handleDismiss} accessibilityRole="button" accessibilityLabel="Continue to Season Browser">
            <Ionicons name="rocket-outline" size={20} color={COLORS.TEXT_ON_PRIMARY} style={{ marginRight: SPACING.SM }} />
            <Text style={styles.dismissButtonText}>Continue to Season Browser</Text>
          </TouchableOpacity>
        </View>
      </>
    );
  };

  return (
    <Modal
      visible={visible}
      animationType="fade"
      transparent={false}
      onRequestClose={() => {}}
    >
      <View
        style={[
          styles.container,
          { paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right },
        ]}
      >
        {renderContent()}
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.BACKGROUND,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: SPACING.LG,
    paddingBottom: SPACING.XL,
  },
  stateWrap: {
    flex: 1,
    justifyContent: 'center',
    padding: SPACING.XL,
  },
  loadingText: {
    ...TEXT.ROW_DETAIL,
    fontSize: 16,
    textAlign: 'center',
    marginBottom: SPACING.LG,
  },
  header: {
    alignItems: 'center',
    paddingTop: 60,
    paddingBottom: SPACING.XL,
    marginBottom: SPACING.LG,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.BORDER,
  },
  headerIcon: {
    fontSize: 48,
    marginBottom: SPACING.SM,
  },
  headerTitle: {
    fontSize: 28,
    fontWeight: '700',
    color: COLORS.TEAL,
    marginBottom: 4,
  },
  seasonName: {
    ...TEXT.PAGE_TITLE,
  },
  durationText: {
    ...TEXT.SECTION,
    fontSize: 14,
    marginTop: 4,
  },
  narrativeFaction: {
    ...TEXT.ROW_TITLE,
    color: COLORS.GOLD,
    marginBottom: 10,
  },
  narrativeBeat: {
    ...TEXT.ROW_DETAIL,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: SPACING.SM,
  },
  legacyTitles: {
    ...TEXT.ROW_DETAIL,
    color: COLORS.GOLD,
    marginTop: SPACING.SM,
    lineHeight: 20,
  },
  meRow: {
    backgroundColor: COLORS.SURFACE_RAISED,
    borderRadius: RADIUS.SM,
    paddingHorizontal: 6,
  },
  footer: {
    padding: SPACING.LG,
    borderTopWidth: 1,
    borderTopColor: COLORS.BORDER,
  },
  dismissButton: {
    flexDirection: 'row',
    backgroundColor: COLORS.TEAL,
    borderRadius: RADIUS.LG,
    paddingVertical: SPACING.LG,
    paddingHorizontal: SPACING.XL,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dismissButtonText: {
    ...TEXT.BUTTON,
    fontSize: 16,
  },
});
