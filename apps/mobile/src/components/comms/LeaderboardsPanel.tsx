/**
 * Comms → Leaderboards (comms-hub v0.3 §1.4): the live boards, with a season
 * selector that swaps in any finished season's frozen results. Replaces the
 * old Past Seasons sub-tab and its detail modal.
 *
 * 3.0 E5: ONE Panel either way — the season chips (SegmentedTabs) ride
 * inside the LeaderboardsCard panel for the live season and inside the
 * PastSeasonResults panel for a finished one.
 */
import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { LeaderboardsCard } from '../LeaderboardsCard';
import { PastSeasonResults } from './PastSeasonResults';
import { getPastSeasonSummaries } from '../../../services/actions';
import { SPACING } from '../../theme';
import { SegmentedTabs } from '../ui';

export const LeaderboardsPanel: React.FC<{ visible: boolean }> = ({ visible }) => {
  const [pastSeasons, setPastSeasons] = useState<any[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<string>('current');

  useEffect(() => {
    if (!visible || loaded) return;
    let cancelled = false;
    (async () => {
      try {
        const res = (await getPastSeasonSummaries({})) as any;
        if (!cancelled && res?.ok) setPastSeasons(res.data?.summaries ?? []);
      } catch (err) {
        console.error('Failed to load past seasons:', err);
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, loaded]);

  const season = pastSeasons.find((s) => s.id === selected) ?? null;

  // Season selector: current first, then finished seasons newest-first.
  // Hidden entirely until a season has ended — no dead dropdown.
  const seasonPicker = pastSeasons.length > 0 ? (
    <SegmentedTabs
      variant="chips"
      tabs={[{ id: 'current', label: 'Current season', emoji: '📜' }, ...pastSeasons.map((s) => ({ id: String(s.id), label: s.seasonName || s.id }))]}
      active={selected}
      onChange={setSelected}
      style={styles.picker}
    />
  ) : null;

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
      {season ? <PastSeasonResults season={season} seasonPicker={seasonPicker} /> : <LeaderboardsCard seasonPicker={seasonPicker} />}
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { paddingHorizontal: SPACING.LG, paddingBottom: SPACING.XL },
  picker: { marginBottom: SPACING.SM },
});
