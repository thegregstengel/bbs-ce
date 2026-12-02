/**
 * A finished season's results — winners, totals, the frozen final board and
 * your own record. Lifted from the Feed tab's "Season Detail" modal when
 * Past Seasons folded into Leaderboards (comms-hub v0.3 §1.4): the season
 * chips select, this renders inline.
 *
 * 3.0 E5: a collapsible Panel (collapsed by default, `comms.pastSeason`)
 * carrying the winners + totals; the full final board and your season stats
 * open on a BoundedModalCard.
 */
import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';
import { BoundedModalCard, EmptyState, Panel, PanelSection, Row } from '../ui';

const WINNER_KEYS = [
  { key: 'credits', label: 'Richest Captain', emoji: '💰', unit: 'cr' },
  { key: 'xp', label: 'Most XP', emoji: '⭐', unit: 'xp' },
  { key: 'kills', label: 'Most Kills', emoji: '⚔️', unit: 'kills' },
  { key: 'deaths', label: 'Most Deaths', emoji: '💀', unit: 'deaths' },
  { key: 'planetsOwned', label: 'Most Planets', emoji: '🌍', unit: 'planets' },
  { key: 'missionsCompleted', label: 'Most Missions', emoji: '📋', unit: '' },
  { key: 'sectorsVisited', label: 'Most Sectors', emoji: '🗺️', unit: '' },
];

export const PastSeasonResults: React.FC<{ season: any; seasonPicker?: React.ReactNode }> = ({ season, seasonPicker }) => {
  const [detailOpen, setDetailOpen] = useState(false);
  const totals: Array<[string, string | number | undefined]> = [
    ['Total Players', season.totals?.players],
    ['Total Kills', season.totals?.totalKills],
    ['Planets Claimed', season.totals?.totalPlanetsOwned],
    ['Missions Completed', season.totals?.totalMissionsCompleted],
    ['Sectors Visited', season.totals?.totalSectorsVisited],
    ['Credits Earned', season.totals?.totalCreditsEarned?.toLocaleString()],
  ];

  return (
    <>
      <Panel
        title={season.seasonName}
        emoji="🏁"
        accent="legend"
        subtitle={`${season.durationDays} days · ${season.totals?.players ?? 0} captains`}
        collapsible
        storageKey="comms.pastSeason"
        defaultCollapsed
      >
        {seasonPicker}

        <PanelSection title="🏆 Winners" />
        {WINNER_KEYS.map(({ key, label, emoji, unit }) => {
          const w = season.winners?.[key];
          if (!w) return null;
          return <Row key={key} emoji={emoji} title={w.name} detail={label} value={`${(w.value || 0).toLocaleString()} ${unit}`.trim()} />;
        })}

        <PanelSection title="📊 Season Stats" />
        {totals.map(([label, val]) => (
          <Row key={label} title={label} value={`${val ?? '—'}`} />
        ))}

        <Row
          emoji="🥇"
          title="Final leaderboard & your record"
          detail={`${(season.leaderboard || []).length} captains ranked`}
          onPress={() => setDetailOpen(true)}
        />
      </Panel>

      <BoundedModalCard
        visible={detailOpen}
        onClose={() => setDetailOpen(false)}
        title={season.seasonName}
        closeLabel="Close season results"
        cardStyle={styles.card}
        footer={
          <TouchableOpacity style={styles.closeButton} onPress={() => setDetailOpen(false)} accessibilityRole="button" accessibilityLabel="Close">
            <Text style={styles.closeButtonText}>Close</Text>
          </TouchableOpacity>
        }
      >
        <PanelSection title="🥇 Final Leaderboard" />
        {(season.leaderboard || []).map((p: any) => (
          <Row key={p.playerId} pill={`#${p.rank}`} pillTone={p.rank <= 3 ? 'gold' : 'dim'} title={p.name} value={`${(p.credits || 0).toLocaleString()} cr`} />
        ))}
        {(season.leaderboard || []).length === 0 && <EmptyState text="No final board was recorded for this season." />}
      </BoundedModalCard>
    </>
  );
};

const styles = StyleSheet.create({
  card: { ...SURFACE.modal, borderLeftWidth: 3, borderLeftColor: COLORS.PURPLE },
  closeButton: {
    marginTop: SPACING.MD,
    backgroundColor: COLORS.SURFACE_RAISED,
    paddingVertical: 10,
    borderRadius: RADIUS.SM,
    alignItems: 'center',
  },
  closeButtonText: { ...TEXT.ROW_TITLE, color: COLORS.TEAL },
});
