import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useToast } from '../../contexts/ToastContext';
import {
  npcFederationSubmitScan,
  npcFederationBribe,
  npcJettisonContraband,
  combatInitiate,
} from '../../../services/actions';
import { CombatRecapModal, CombatRecapData, buildRecapData } from '../combat/CombatRecapModal';
import { BoundedModalCard } from '../BoundedModalCard';
import { ACCENT, COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';

// Bribe costs mirror backend
const FED_BRIBE_COST_BY_TIER: Record<number, number> = {
  1: 500,
  2: 1500,
  3: 4000,
  4: 10000,
  5: 25000,
};

interface FederationScanModalProps {
  visible: boolean;
  encounter: {
    npcId: string;
    name: string;
    tier: number;
    type: string;
    /** Optional (v2.0.3): old sector payloads lacked it — never assume it. */
    classKey?: string;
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

export const FederationScanModal: React.FC<FederationScanModalProps> = ({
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

  const bribeCost = FED_BRIBE_COST_BY_TIER[encounter.tier] || FED_BRIBE_COST_BY_TIER[1];

  const handleScan = async () => {
    setActing(true);
    try {
      const response = await npcFederationSubmitScan({ npcId: encounter.npcId });
      if (response.ok) {
        if (response.data?.clean) {
          toast.success('Scan Clear', response.data.message);
        } else {
          toast.error('Contraband Seized!', response.data?.message || 'Items confiscated');
        }
        onDismiss();
        onActionComplete();
      } else {
        toast.error('Error', response.message || 'Scan failed');
      }
    } catch (err) {
      toast.error('Error', 'Failed to submit to scan');
    } finally {
      setActing(false);
    }
  };

  const handleBribe = async () => {
    setActing(true);
    try {
      const response = await npcFederationBribe({ npcId: encounter.npcId });
      if (response.ok) {
        if (response.data?.success) {
          toast.success('Bribe Accepted', response.data.message);
        } else {
          toast.error('Bribe Rejected!', response.data?.message || 'Bribe failed — scan conducted');
        }
        onDismiss();
        onActionComplete();
      } else {
        toast.error('Error', response.message || 'Failed to bribe');
      }
    } catch (err) {
      toast.error('Error', 'Failed to bribe patrol');
    } finally {
      setActing(false);
    }
  };

  const handleJettison = async () => {
    setActing(true);
    try {
      const response = await npcJettisonContraband({});
      if (response.ok) {
        toast.success('Contraband Jettisoned', response.data?.message || 'Contraband dumped into space');
        onDismiss();
        onActionComplete();
      } else {
        toast.error('Error', response.message || 'Failed to jettison');
      }
    } catch (err) {
      toast.error('Error', 'Failed to jettison contraband');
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
      {/* A forced choice: no backdrop tap, no back button — the four
          responses are the only way out. The whole body scrolls so every
          response stays reachable on short windows. */}
      <BoundedModalCard
        visible={visible && !showRecap}
        dismissable={false}
        animationType="slide"
        gutter={16}
        overlayColor={COLORS.SCRIM}
        cardStyle={styles.modal}
      >
        <View style={styles.header}>
          <Text style={styles.alertLabel}>FEDERATION PATROL</Text>
          <View style={styles.typeBadge}>
            <Text style={styles.typeIcon}>🛡️</Text>
            <Text style={styles.typeText}>{encounter.name}</Text>
          </View>
        </View>

        <Text style={styles.description}>
          You're being scanned by the Federation for contraband...
        </Text>

        <Text style={styles.subDescription}>
          Tier {encounter.tier} patrol vessel. Choose how to respond.
        </Text>

        {acting ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator color={COLORS.TEAL} size="large" />
            <Text style={styles.loadingText}>Processing...</Text>
          </View>
        ) : (
          <View style={styles.actionsContainer}>
            <Choice tone="info" label="Allow Scan" hint="If clean: alignment rises. If caught: contraband seized, alignment drops" onPress={handleScan} />
            <Choice tone="attention" label={`Bribe — ${bribeCost.toLocaleString()} cr`} hint="60% success. Fail: fined + scan anyway" onPress={handleBribe} />
            <Choice tone="economy" label="Jettison Contraband" hint="Dump all contraband. No scan, no penalty." onPress={handleJettison} />
            <Choice tone="danger" label="Attack" hint="If you win, a Federal bounty will be issued" onPress={handleAttack} />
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
  modal: { ...SURFACE.modal, maxWidth: 400, borderWidth: 1, borderColor: ACCENT.federation },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: SPACING.LG },
  alertLabel: { color: ACCENT.federation, fontSize: 12, fontWeight: '700', letterSpacing: 2 },
  typeBadge: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: ACCENT.federation, borderRadius: RADIUS.LG, paddingHorizontal: 10, paddingVertical: 4 },
  typeIcon: { fontSize: 16, marginRight: 6 },
  typeText: { color: ACCENT.federation, fontSize: 12, fontWeight: '600' },
  description: { ...TEXT.PAGE_TITLE, marginBottom: SPACING.SM },
  subDescription: { ...TEXT.ROW_DETAIL, fontSize: 14, marginBottom: SPACING.XL - 4 },
  loadingContainer: { alignItems: 'center', paddingVertical: 20 },
  loadingText: { ...TEXT.ROW_DETAIL, fontSize: 14, marginTop: SPACING.SM },
  actionsContainer: { gap: 10 },
  actionBtn: { borderRadius: RADIUS.MD, paddingVertical: 14, paddingHorizontal: SPACING.LG, alignItems: 'center' },
  actionBtnText: { fontSize: 16, fontWeight: '700' },
  actionBtnHint: { ...TEXT.DIM, marginTop: 4, textAlign: 'center' },
});
