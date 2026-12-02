import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import type { NPCEncounterData } from '../../../services/seamTypes';
import { useToast } from '../../contexts/ToastContext';
import { combatInitiate, combatConfirmNPC } from '../../../services/actions';
import { CombatRecapModal, CombatRecapData, buildRecapData } from '../combat/CombatRecapModal';
import { BoundedModalCard } from '../BoundedModalCard';
import { TierBadge, npcClassLabel } from './TierBadge';
import { ACCENT, COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';

interface NPCEncounterModalProps {
  visible: boolean;
  encounter: NPCEncounterData | null;
  preResolvedCombat?: any | null;
  onDismiss: () => void;
  onCombatResult: (result: any) => void;
}

const NPC_TYPE_ICONS: Record<string, string> = {
  PIRATE: '☠️',
  TRADER: '🚛',
  PATROL: '🛡️',
};

const NPC_TYPE_LABELS: Record<string, string> = {
  PIRATE: 'Pirate',
  TRADER: 'Trader',
  PATROL: 'Federation Patrol',
};

/** Alignment → the accent that MEANS it (theme.ACCENT). */
const ALIGNMENT_COLORS: Record<string, string> = {
  pirate: ACCENT.danger,
  federation: ACCENT.federation,
  neutral: ACCENT.attention,
};

/** Odds label — the resolver's win probability, banded. */
export function oddsBand(winProb: number): { text: string; color: string } {
  if (winProb >= 0.75) return { text: 'Heavily Favored', color: COLORS.GREEN };
  if (winProb >= 0.60) return { text: 'Favored', color: COLORS.SUCCESS };
  if (winProb >= 0.45) return { text: 'Even Odds', color: COLORS.GOLD };
  if (winProb >= 0.30) return { text: 'Risky', color: COLORS.WARNING };
  return { text: 'Dangerous', color: COLORS.RED };
}

export const NPCEncounterModal: React.FC<NPCEncounterModalProps> = ({
  visible,
  encounter,
  preResolvedCombat,
  onDismiss,
  onCombatResult,
}) => {
  const { toast } = useToast();
  const [attacking, setAttacking] = useState(false);
  const [recapData, setRecapData] = useState<CombatRecapData | null>(null);
  const [showRecap, setShowRecap] = useState(false);
  const [ambushAutoShown, setAmbushAutoShown] = useState(false);

  // Auto-show recap for ambush encounters — combat is already resolved server-side
  React.useEffect(() => {
    if (visible && encounter?.autoAggressive && preResolvedCombat && !ambushAutoShown) {
      const recap = buildRecapData(preResolvedCombat, 'Your Ship', encounter.name);
      setRecapData(recap);
      setShowRecap(true);
      setAmbushAutoShown(true);
    }
    if (!visible) {
      setAmbushAutoShown(false);
      setShowRecap(false);
      setRecapData(null);
      setAttacking(false);
    }
  }, [visible, encounter, preResolvedCombat, ambushAutoShown]);

  if (!encounter) return null;

  const typeIcon = NPC_TYPE_ICONS[encounter.type] || '👾';
  const typeLabel = NPC_TYPE_LABELS[encounter.type] || encounter.type;
  const alignmentColor = ALIGNMENT_COLORS[encounter.alignment] || COLORS.TEXT_SECONDARY;
  // Title bar colour by MEANING: an ambush is danger; a contact takes the NPC's side.
  const accentColor = encounter.autoAggressive ? ACCENT.danger : alignmentColor;

  // Odds + powers come ONLY from the server's resolver (the ambush recap on
  // npcEncounterReport, or a resolved combat) — no client copy of the combat
  // formula. When the wire carries none (a pending contact), the row hides.
  const calcs = preResolvedCombat?.calculations ?? {};
  const winProb: number | null = typeof calcs.winProbability === 'number' ? calcs.winProbability : null;
  const myPower: number | null = typeof calcs.attackerPower === 'number' ? Math.round(calcs.attackerPower) : null;
  const npcPower: number | null = typeof calcs.defenderPower === 'number' ? Math.round(calcs.defenderPower) : null;
  const winPct = winProb != null ? Math.round(winProb * 100) : 0;
  const oddsLabel = winProb == null ? null : oddsBand(winProb);
  // Stat bars only when real NPC stats arrived (the encounter report carries
  // none for pending contacts — zeros would read as a harmless ship).
  const hasNpcStats = encounter.stats.fighters + encounter.stats.shields + encounter.stats.torpedoes > 0;

  const handleAttack = async () => {
    // If combat was pre-resolved inline in navMove, commit effects then show recap
    if (preResolvedCombat) {
      // For non-aggressive encounters, the pre-resolved result was deferred —
      // commit it now BEFORE showing recap so effects actually apply.
      if (!encounter.autoAggressive) {
        setAttacking(true);
        try {
          await combatConfirmNPC();
        } catch (err) {
          console.error('combatConfirmNPC failed:', err);
          toast.error('Combat Error', 'Failed to apply combat results. Try moving again.');
          onDismiss();
          setAttacking(false);
          return;
        }
        setAttacking(false);
      }
      const recap = buildRecapData(preResolvedCombat, 'Your Ship', encounter.name);
      setRecapData(recap);
      setShowRecap(true);
      return;
    }

    // Fallback: call combatInitiate (auto-aggressive NPCs or missing pre-resolved result)
    setAttacking(true);
    try {
      const result = await combatInitiate({
        targetNPCId: encounter.npcId,
        allowRetreat: true,
      });

      if (result.ok) {
        const data = result.data;
        const recap = buildRecapData(data, 'Your Ship', encounter.name);
        setRecapData(recap);
        setShowRecap(true);
        onCombatResult(data);
      } else {
        toast.error('Combat Failed', result.message || 'Failed to initiate combat');
        onDismiss();
      }
    } catch (error: any) {
      toast.error('Combat Error', error.message || 'An error occurred during combat');
      onDismiss();
    } finally {
      setAttacking(false);
    }
  };

  const handleFlee = () => {
    onDismiss();
  };

  const renderStatBar = (label: string, value: number, max: number, color: string) => {
    const pct = Math.min(100, (value / max) * 100);
    return (
      <View style={styles.statRow}>
        <Text style={styles.statLabel}>{label}</Text>
        <View style={styles.statBarContainer}>
          <View style={[styles.statBarFill, { width: `${pct}%`, backgroundColor: color }]} />
        </View>
        <Text style={styles.statValue}>{value}</Text>
      </View>
    );
  };

  // An ambush is a forced fight: no backdrop tap, no back button. A regular
  // contact dismisses as a flee (free, no penalty) — except mid-attack, when
  // the Flee button is disabled too.
  const canFlee = !encounter.autoAggressive && !attacking;

  return (
    <>
    <BoundedModalCard
      visible={visible}
      animationType="slide"
      gutter={16}
      overlayColor={COLORS.SCRIM}
      cardStyle={[styles.modal, { borderColor: accentColor }]}
      closeLabel="Flee"
      {...(canFlee ? { onClose: handleFlee } : { dismissable: false })}
      footer={
        <View>
          <View style={styles.actions}>
            <TouchableOpacity
              style={[styles.attackButton, attacking && styles.disabledButton]}
              onPress={handleAttack}
              disabled={attacking}
              accessibilityRole="button"
            >
              {attacking ? (
                <ActivityIndicator color={COLORS.TEXT_ON_PRIMARY} size="small" />
              ) : (
                <Text style={styles.attackButtonText}>Attack</Text>
              )}
            </TouchableOpacity>

            {!encounter.autoAggressive && (
              <TouchableOpacity
                style={[styles.fleeButton, attacking && styles.disabledButton]}
                onPress={handleFlee}
                disabled={attacking}
                accessibilityRole="button"
              >
                <Text style={styles.fleeButtonText}>Flee</Text>
              </TouchableOpacity>
            )}
          </View>

          {!encounter.autoAggressive && (
            <Text style={styles.fleeHint}>Fleeing costs no turns and has no penalty</Text>
          )}
        </View>
      }
    >
      <View style={styles.header}>
        <Text style={[styles.encounterLabel, { color: accentColor }]}>
          {encounter.autoAggressive ? '⚠️ AMBUSH!' : 'NPC ENCOUNTER'}
        </Text>
        <View style={[styles.typeBadge, { borderColor: alignmentColor }]}>
          <Text style={styles.typeIcon}>{typeIcon}</Text>
          <Text style={[styles.typeText, { color: alignmentColor }]}>{typeLabel}</Text>
        </View>
      </View>

      <Text style={styles.npcName}>{encounter.name}</Text>
      {/* Tier on its own chip, FIRST (#580) — it used to be the clipped tail of this line. */}
      <View style={styles.classRow}>
        <TierBadge tier={encounter.tier} style={styles.classTier} />
        {encounter.classKey ? <Text style={styles.shipClass}>{npcClassLabel(encounter.classKey)}</Text> : null}
      </View>

      {hasNpcStats && (
        <View style={styles.statsContainer}>
          {renderStatBar('Fighters', encounter.stats.fighters, 500, COLORS.RED)}
          {renderStatBar('Shields', encounter.stats.shields, 600, COLORS.BLUE)}
          {renderStatBar('Torpedoes', encounter.stats.torpedoes, 90, COLORS.GOLD)}
        </View>
      )}

      {oddsLabel && myPower != null && npcPower != null && (
        <View style={styles.powerCompare}>
          <View style={styles.powerCompareCol}>
            <Text style={styles.powerCompareHeader}>YOU</Text>
            <Text style={[styles.powerCompareValue, { color: myPower > npcPower ? COLORS.TEAL : COLORS.TEXT_PRIMARY }]}>{myPower}</Text>
            <Text style={styles.powerCompareLabel}>power</Text>
          </View>
          <View style={styles.powerCompareCenter}>
            <Text style={[styles.oddsLabel, { color: oddsLabel.color }]}>{oddsLabel.text}</Text>
            <Text style={styles.oddsSubLabel}>{winPct}% win chance</Text>
          </View>
          <View style={styles.powerCompareCol}>
            <Text style={styles.powerCompareHeader}>THEM</Text>
            <Text style={[styles.powerCompareValue, { color: npcPower > myPower ? COLORS.RED : COLORS.TEXT_PRIMARY }]}>{npcPower}</Text>
            <Text style={styles.powerCompareLabel}>power</Text>
          </View>
        </View>
      )}

      {encounter.autoAggressive && (
        <Text style={styles.ambushWarning}>Ambushed — you cannot flee!</Text>
      )}
    </BoundedModalCard>

    <CombatRecapModal
      visible={showRecap}
      data={recapData}
      onClose={() => {
        setShowRecap(false);
        setRecapData(null);
        onCombatResult(recapData);
      }}
    />
    </>
  );
};

const styles = StyleSheet.create({
  modal: { ...SURFACE.modal, maxWidth: 400, borderWidth: 1 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: SPACING.LG },
  encounterLabel: { ...TEXT.MODAL_LABEL, fontSize: 12, fontWeight: '700', letterSpacing: 2 },
  typeBadge: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: RADIUS.LG, paddingHorizontal: 10, paddingVertical: 4 },
  typeIcon: { fontSize: 16, marginRight: 6 },
  typeText: { fontSize: 12, fontWeight: '600' },
  npcName: { ...TEXT.PAGE_TITLE, fontSize: 24, marginBottom: SPACING.XS },
  classRow: { flexDirection: 'row', alignItems: 'center', marginBottom: SPACING.XL - 4 },
  classTier: { marginRight: SPACING.SM, alignSelf: 'center' },
  shipClass: { ...TEXT.ROW_DETAIL, fontSize: 14, flexShrink: 1, minWidth: 0 },
  statsContainer: { marginBottom: SPACING.LG },
  statRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  statLabel: { ...TEXT.ROW_DETAIL, fontSize: 13, width: 80 },
  statBarContainer: { flex: 1, height: 8, backgroundColor: COLORS.BORDER, borderRadius: 4, marginHorizontal: SPACING.SM, overflow: 'hidden' },
  statBarFill: { height: '100%', borderRadius: 4 },
  statValue: { ...TEXT.ROW_TITLE, width: 40, textAlign: 'right' },
  powerCompare: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.MD,
    padding: SPACING.MD,
    marginBottom: SPACING.MD,
  },
  powerCompareCol: { flex: 1, alignItems: 'center' },
  powerCompareHeader: { ...TEXT.DIM, fontSize: 10, fontWeight: '700', letterSpacing: 1, marginBottom: 2 },
  powerCompareValue: { fontSize: 22, fontWeight: '800' },
  powerCompareLabel: { ...TEXT.DIM, fontSize: 10, marginTop: 2 },
  powerCompareCenter: { flex: 1.2, alignItems: 'center' },
  oddsLabel: { fontSize: 12, fontWeight: '700', textAlign: 'center' },
  oddsSubLabel: { ...TEXT.DIM, fontSize: 10, marginTop: 2 },
  actions: { flexDirection: 'row', gap: SPACING.MD, marginBottom: SPACING.MD },
  attackButton: { flex: 1, backgroundColor: COLORS.RED, borderRadius: RADIUS.MD, paddingVertical: 14, alignItems: 'center' },
  attackButtonText: { ...TEXT.BUTTON, fontSize: 16 },
  fleeButton: { flex: 1, borderRadius: RADIUS.MD, paddingVertical: 14, alignItems: 'center', borderWidth: 1, borderColor: COLORS.TEAL },
  fleeButtonText: { color: COLORS.TEAL, fontSize: 16, fontWeight: '700' },
  disabledButton: { opacity: 0.5 },
  fleeHint: { ...TEXT.ROW_DETAIL, textAlign: 'center', fontStyle: 'italic' },
  ambushWarning: { color: COLORS.RED, fontSize: 14, fontWeight: '700', textAlign: 'center', marginBottom: SPACING.MD },
});
