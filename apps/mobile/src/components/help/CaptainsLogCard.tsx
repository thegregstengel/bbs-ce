// registry key: nav.captainsLog (3.0 E2) — THE reference Panel; collapsible `nav.captainsLog`.
import React, { useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { formatPace, paceSourceLabel } from '../../utils/firstHour';
import { COLORS, SPACING, SURFACE, TEXT } from '../../theme';
import { BoundedModalCard, Panel, PanelSection, Row } from '../ui';
import { UnlockLadderBody, useNextUnlocks } from './UnlockLadder';

/**
 * Captain's Log (#345) — "what is levelling FOR, and how far away is it?"
 *
 * The next three unlocks from THIS season's gate table, each with the XP
 * still to earn and a days-at-your-pace estimate; tap for the whole ladder.
 * Everything renders `progression.nextUnlocks` (one read, `useNextUnlocks`);
 * the full ladder in the modal is the SAME `UnlockLadderBody` the Captain
 * page shows (3.0 E6b) — one copy of the list.
 *
 * `refreshKey` (the player's XP) re-reads the log after anything that earns XP.
 *
 * 3.0 E2: the header folds (shared Collapsible); the body still taps through
 * to the ladder.
 */
export const CaptainsLogCard: React.FC<{ refreshKey: number }> = ({ refreshKey }) => {
  const { data, failed } = useNextUnlocks(refreshKey);
  const [ladderOpen, setLadderOpen] = useState(false);

  if (failed || !data) return null;

  // Progress WITHIN the current level (server-supplied bounds on the season curve).
  const span = data.nextLevelXp !== null ? Math.max(1, data.nextLevelXp - data.levelXp) : 1;
  const into = Math.max(0, data.xp - data.levelXp);
  const progress = data.nextLevelXp !== null ? Math.min(1, into / span) : 1;
  // #377 Legend section — server says when to show it (at/near the cap, or already a Legend).
  const legend = data.legend?.show ? data.legend : null;
  const legendNext = legend ? legend.unlocks.filter((u) => !u.unlocked).slice(0, 2) : [];
  const legendProgress = legend ? Math.min(1, legend.xpIntoRank / Math.max(1, legend.xpStep)) : 0;

  return (
    <>
      <Panel
        title="Captain's Log"
        emoji="📜"
        value={
          <Text style={styles.level}>
            Level {data.level}
            {data.maxLevel ? <Text style={styles.dim}> / {data.maxLevel}</Text> : null}
          </Text>
        }
        collapsible
        storageKey="nav.captainsLog"
        onPress={() => setLadderOpen(true)}
        accessibilityLabel="Captain's Log — open the full unlock ladder"
        footer={data.next.length > 0 ? `Estimates ${paceSourceLabel(data.pace)} · tap for the full ladder` : undefined}
      >
        {data.nextLevelXp !== null && (
          <>
            <View style={styles.barTrack}>
              <View style={[styles.barFill, { width: `${Math.round(progress * 100)}%` }]} />
            </View>
            <Text style={styles.dimSmall}>
              {into.toLocaleString()} / {span.toLocaleString()} XP to level {data.level + 1}
            </Text>
          </>
        )}
        {data.next.length === 0 ? (
          <Text style={styles.rowDetail}>Every unlock this season is yours. Fly well, captain.</Text>
        ) : (
          <>
            <PanelSection title="Next unlocks" />
            {data.next.map((step) => (
              <Row
                key={`${step.contentKind}:${step.contentKey}`}
                pill={`L${step.minLevel}`}
                title={step.title}
                detail={`${step.xpToGo.toLocaleString()} XP to go · ${formatPace(step.daysAtPace)}`}
              />
            ))}
          </>
        )}
        {legend && (
          <>
            <PanelSection title={`💠 ${legend.rank > 0 ? `Legend ${legend.rank}` : 'Legend ranks'} — every ${legend.xpStep.toLocaleString()} XP past the cap`} />
            {legend.rank > 0 && (
              <View style={styles.barTrack}>
                <View style={[styles.barFillLegend, { width: `${Math.round(legendProgress * 100)}%` }]} />
              </View>
            )}
            {legendNext.length === 0 ? (
              <Text style={styles.rowDetail}>Every Legend unlock is yours.</Text>
            ) : (
              legendNext.map((u) => (
                <Row
                  key={u.key}
                  pill={`LG${u.minLegend}`}
                  pillTone="purple"
                  title={u.title}
                  detail={`${u.xpToGo.toLocaleString()} XP to go · ${formatPace(u.daysAtPace)}`}
                />
              ))
            )}
          </>
        )}
      </Panel>

      <BoundedModalCard visible={ladderOpen} onClose={() => setLadderOpen(false)} title="UNLOCK LADDER" cardStyle={SURFACE.modal}>
        <UnlockLadderBody data={data} />
      </BoundedModalCard>
    </>
  );
};

const styles = StyleSheet.create({
  level: { ...TEXT.PANEL_VALUE },
  dim: { color: COLORS.TEXT_SECONDARY, fontWeight: '400' },
  dimSmall: { ...TEXT.DIM, marginTop: 2 },
  barTrack: { height: 6, backgroundColor: COLORS.BACKGROUND, borderRadius: 3, marginTop: SPACING.SM, overflow: 'hidden' },
  barFill: { height: 6, backgroundColor: COLORS.TEAL },
  barFillLegend: { height: 6, backgroundColor: COLORS.PURPLE },
  rowDetail: { ...TEXT.ROW_DETAIL },
});
