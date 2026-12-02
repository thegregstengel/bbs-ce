import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useToast } from '../../contexts/ToastContext';
import {
  npcPirateSurrender,
  npcBribePirate,
  npcPirateJettisonDistraction,
  combatInitiate,
} from '../../../services/actions';
import { CombatRecapModal, CombatRecapData, buildRecapData } from '../combat/CombatRecapModal';
import { BoundedModalCard } from '../BoundedModalCard';
import { ACCENT, COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';

// Bribe costs mirror backend
const BRIBE_COST_BY_TIER: Record<number, number> = {
  1: 500,
  2: 1500,
  3: 4000,
  4: 10000,
  5: 25000,
};

interface PirateEncounterModalProps {
  visible: boolean;
  encounter: {
    npcId: string;
    name: string;
    tier: number;
    type: string;
    /** Optional (v2.0.3): old sector payloads lacked it — never assume it. */
    classKey?: string;
    alignment: string;
    autoAggressive?: boolean;
    stats: { fighters: number; shields: number; torpedoes: number };
  } | null;
  myShipStats?: {
    fighters: number;
    shields: number;
    torps: number;
    techUpgrades: any;
  } | null;
  onDismiss: () => void;
  onActionComplete: () => void;
}

/** One response in the forced-choice list: label + consequence hint, toned by meaning. */
const Choice: React.FC<{ label: string; hint: string; tone: 'info' | 'attention' | 'danger' | 'economy'; onPress: () => void }> = ({ label, hint, tone, onPress }) => {
  const filled = tone === 'danger';
  const colour = ACCENT[tone];
  return (
    <TouchableOpacity
      style={[styles.actionBtn, filled ? { backgroundColor: colour } : { borderWidth: 1, borderColor: colour }]}
      onPress={onPress}
      accessibilityRole="button"
    >
      <Text style={[styles.actionBtnText, filled ? { color: COLORS.TEXT_ON_PRIMARY } : { color: colour }]}>{label}</Text>
      <Text style={[styles.actionBtnHint, filled && { color: COLORS.TEXT_ON_PRIMARY }]}>{hint}</Text>
    </TouchableOpacity>
  );
};

export const PirateEncounterModal: React.FC<PirateEncounterModalProps> = ({
  visible,
  encounter,
  myShipStats,
  onDismiss,
  onActionComplete,
}) => {
  const { toast } = useToast();
  const [acting, setActing] = useState(false);
  const [recapData, setRecapData] = useState<CombatRecapData | null>(null);
  const [showRecap, setShowRecap] = useState(false);

  useEffect(() => {
    if (!visible) {
      setShowRecap(false);
      setRecapData(null);
      setActing(false);
    }
  }, [visible]);

  if (!encounter) return null;

  const bribeCost = BRIBE_COST_BY_TIER[encounter.tier] || BRIBE_COST_BY_TIER[1];
  const isAggressive = encounter.autoAggressive;

  const handleSurrender = async () => {
    setActing(true);
    try {
      const response = await npcPirateSurrender({ npcId: encounter.npcId });
      if (response.ok) {
        toast.error('Robbed!', response.data?.message || 'The pirate took your cargo.');
        onDismiss();
        onActionComplete();
      } else {
        toast.error('Error', response.message || 'Failed to surrender');
      }
    } catch (err) {
      toast.error('Error', 'Failed to surrender cargo');
    } finally {
      setActing(false);
    }
  };

  const handleBribe = async () => {
    setActing(true);
    try {
      const response = await npcBribePirate({ npcId: encounter.npcId });
      if (response.ok) {
        if (response.data?.success) {
          toast.success('Bribe Accepted', response.data.message);
          onDismiss();
          onActionComplete();
        } else if (response.data?.triggerCombat) {
          // Failed bribe — pirate takes bribe AND attacks
          toast.error('Bribe Rejected!', response.data.message || 'No honor among thieves — they attack!');
          // Initiate combat
          const combatResponse = await combatInitiate({ targetNPCId: encounter.npcId, allowRetreat: false });
          if (combatResponse.ok) {
            const recap = buildRecapData(combatResponse.data, 'Your Ship', encounter.name);
            setRecapData(recap);
            setShowRecap(true);
          } else {
            onDismiss();
            onActionComplete();
          }
        }
      } else {
        toast.error('Error', response.message || 'Failed to bribe');
      }
    } catch (err) {
      toast.error('Error', 'Failed to bribe pirate');
    } finally {
      setActing(false);
    }
  };

  const handleJettison = async () => {
    setActing(true);
    try {
      const response = await npcPirateJettisonDistraction({});
      if (response.ok) {
        toast.success('Escaped!', response.data?.message || 'Pirate grabbed the jettisoned cargo.');
        onDismiss();
        onActionComplete();
      } else {
        toast.error('Error', response.message || 'Failed to jettison');
      }
    } catch (err) {
      toast.error('Error', 'Failed to jettison cargo');
    } finally {
      setActing(false);
    }
  };

  const handleAttack = async () => {
    setActing(true);
    try {
      const response = await combatInitiate({ targetNPCId: encounter.npcId, allowRetreat: false });
      if (response.ok) {
        const recap = buildRecapData(response.data, 'Your Ship', encounter.name);
        setRecapData(recap);
        setShowRecap(true);
      } else {
        toast.error('Attack Failed', response.message || 'Failed to attack');
        onDismiss();
      }
    } catch (error: any) {
      toast.error('Combat Error', error.message || 'An error occurred');
      onDismiss();
    } finally {
      setActing(false);
    }
  };

  return (
    <>
      {/* A forced choice: no backdrop tap, no back button — the responses
          are the only way out. The whole body scrolls so every response
          stays reachable on short windows. */}
      <BoundedModalCard
        visible={visible && !showRecap}
        dismissable={false}
        animationType="slide"
        gutter={16}
        overlayColor={COLORS.SCRIM}
        cardStyle={styles.modal}
      >
        <View style={styles.header}>
          <Text style={styles.alertLabel}>
            {isAggressive ? 'PIRATE AMBUSH!' : 'PIRATE ENCOUNTER'}
          </Text>
          <View style={styles.typeBadge}>
            <Text style={styles.typeIcon}>☠️</Text>
            <Text style={styles.typeText}>{encounter.name} (T{encounter.tier})</Text>
          </View>
        </View>

        <Text style={styles.description}>
          {isAggressive
            ? "You've got a price on your head, spacer..."
            : "A pirate vessel is closing in on your position..."}
        </Text>

        <Text style={styles.subDescription}>
          {isAggressive
            ? "They're here for the bounty. Bribe or fight."
            : "They want your cargo. Choose how to respond."}
        </Text>

        {acting ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator color={COLORS.RED} size="large" />
            <Text style={styles.loadingText}>Processing...</Text>
          </View>
        ) : (
          <View style={styles.actionsContainer}>
            {/* Bounty hunters only get bribe + attack */}
            {isAggressive ? (
              <>
                <Choice tone="attention" label={`Bribe — ${bribeCost.toLocaleString()} cr`} hint="65% success. Fail: they keep credits AND attack" onPress={handleBribe} />
                <Choice tone="danger" label="Fight" hint="Win: pirate bounty increases. Lose: ship disabled" onPress={handleAttack} />
              </>
            ) : (
              <>
                <Choice tone="economy" label="Surrender Cargo" hint="They take ~30% of your cargo. No combat." onPress={handleSurrender} />
                <Choice tone="attention" label={`Bribe — ${bribeCost.toLocaleString()} cr`} hint="65% success. Fail: they keep credits AND attack" onPress={handleBribe} />
                <Choice tone="info" label="Jettison Cargo" hint="Dump ~25% as distraction. Keep the rest." onPress={handleJettison} />
                <Choice tone="danger" label="Fight" hint="If you win, a Pirate syndicate bounty will be issued" onPress={handleAttack} />
              </>
            )}
          </View>
        )}
      </BoundedModalCard>

      <CombatRecapModal
        visible={showRecap}
        data={recapData}
        onClose={() => {
          setShowRecap(false);
          setRecapData(null);
          onDismiss();
          onActionComplete();
        }}
      />
    </>
  );
};

const styles = StyleSheet.create({
  modal: { ...SURFACE.modal, maxWidth: 400, borderWidth: 1, borderColor: ACCENT.danger },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: SPACING.LG },
  alertLabel: { color: ACCENT.danger, fontSize: 12, fontWeight: '700', letterSpacing: 2 },
  typeBadge: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: ACCENT.danger, borderRadius: RADIUS.LG, paddingHorizontal: 10, paddingVertical: 4 },
  typeIcon: { fontSize: 16, marginRight: 6 },
  typeText: { color: ACCENT.danger, fontSize: 12, fontWeight: '600' },
  description: { ...TEXT.PAGE_TITLE, marginBottom: SPACING.SM },
  subDescription: { ...TEXT.ROW_DETAIL, fontSize: 14, marginBottom: SPACING.XL - 4 },
  loadingContainer: { alignItems: 'center', paddingVertical: 20 },
  loadingText: { ...TEXT.ROW_DETAIL, fontSize: 14, marginTop: SPACING.SM },
  actionsContainer: { gap: 10 },
  actionBtn: { borderRadius: RADIUS.MD, paddingVertical: 14, paddingHorizontal: SPACING.LG, alignItems: 'center' },
  actionBtnText: { fontSize: 16, fontWeight: '700' },
  actionBtnHint: { ...TEXT.DIM, marginTop: 4, textAlign: 'center' },
});
