import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { COLORS, TEXT } from '../../theme';
import { BottomSheet, Row } from '../ui';
import { HelpTip } from '../help/HelpTip';

/**
 * TurnInfoSheet (3.0 E5) — what the old HeaderBar spelled out inline: the
 * turn tank, when the next boundary pays and how much, the season clock and
 * the galaxy. Opened by tapping the Turns vital. Every number is a prop the
 * HeaderBar already computes from server values; nothing is re-derived here.
 */
export interface TurnInfoSheetProps {
  visible: boolean;
  onClose: () => void;
  turns: number;
  maxTurns?: number;
  /** "2h 14m" / "Refilling..." — the HeaderBar's 1s ticker. */
  countdown: string;
  countdownLabel: string;
  /** "+500 at 19:00" / "bank full" / null (reset mode). */
  nextGrantLabel: string | null;
  turnRegenMode?: 'reset' | 'accrue';
  seasonEnds?: { formatted: string; color: string } | null;
  galaxy?: { name: string; players: string } | null;
}

export const TurnInfoSheet: React.FC<TurnInfoSheetProps> = ({
  visible,
  onClose,
  turns,
  maxTurns,
  countdown,
  countdownLabel,
  nextGrantLabel,
  turnRegenMode,
  seasonEnds,
  galaxy,
}) => (
  <BottomSheet
    visible={visible}
    onClose={onClose}
    title="Turns"
    emoji="⏳"
    subtitle={turnRegenMode === 'accrue' ? 'Banked turns — unspent turns carry over up to the cap.' : 'The tank refills to full at every reset.'}
    maxHeightFraction={0.7}
    header={
      <View style={styles.tipRow}>
        <Text style={styles.tipText}>What are turns?</Text>
        <HelpTip term="Turns" />
      </View>
    }
  >
    <Row emoji="⏳" title="In the tank" value={maxTurns ? `${turns.toLocaleString()} / ${maxTurns.toLocaleString()}` : turns.toLocaleString()} />
    {countdown ? <Row emoji="⏱️" title={countdownLabel} value={countdown} /> : null}
    {nextGrantLabel ? <Row emoji="➕" title="Next grant" value={nextGrantLabel} /> : null}
    {seasonEnds?.formatted ? (
      <Row emoji="📜" title="Season ends" value={<Text style={[styles.seasonValue, { color: seasonEnds.color }]}>{seasonEnds.formatted}</Text>} />
    ) : null}
    {galaxy ? <Row emoji="🌌" title={galaxy.name} detail={galaxy.players} /> : null}
  </BottomSheet>
);

const styles = StyleSheet.create({
  tipRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 4 },
  tipText: { ...TEXT.DIM, color: COLORS.TEXT_SECONDARY },
  seasonValue: { ...TEXT.PANEL_VALUE },
});
