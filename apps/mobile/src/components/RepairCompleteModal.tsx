import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { BoundedModalCard } from './BoundedModalCard';

interface RepairResult {
  cost?: number;
  bankFee?: number;
  totalCost?: number;
  usedBank?: boolean;
  repairAmount?: { fighters?: number; shields?: number; torpedoes?: number; hull?: number };
  // port.repair shape (v2.0.7: real deltas from the wire, hull included)
  repaired?: { fighters?: number; shields?: number; torps?: number; hull?: number };
}

interface RepairCompleteModalProps {
  visible: boolean;
  result: RepairResult | null;
  onClose: () => void;
}

export const RepairCompleteModal: React.FC<RepairCompleteModalProps> = ({ visible, result, onClose }) => {
  if (!result) return null;

  // Normalise the two different response shapes
  const fighters = result.repairAmount?.fighters ?? result.repaired?.fighters ?? 0;
  const shields  = result.repairAmount?.shields  ?? result.repaired?.shields  ?? 0;
  const torps    = result.repairAmount?.torpedoes ?? result.repaired?.torps   ?? 0;
  const hull     = result.repairAmount?.hull      ?? result.repaired?.hull    ?? 0;

  const cost      = result.cost      ?? 0;
  const bankFee   = result.bankFee   ?? 0;
  const totalCost = result.totalCost ?? cost;
  const usedBank  = result.usedBank  ?? false;

  const nothingRepaired = fighters === 0 && shields === 0 && torps === 0 && hull === 0;

  return (
    <BoundedModalCard
      visible={visible}
      onClose={onClose}
      closeLabel="Close repair summary"
      overlayColor="rgba(0,0,0,0.75)"
      cardStyle={styles.card}
      footer={
        <TouchableOpacity style={styles.button} onPress={onClose}>
          <Text style={styles.buttonText}>OK</Text>
        </TouchableOpacity>
      }
    >
      <Text style={styles.title}>🔧 Repair Complete</Text>

      {nothingRepaired ? (
        <Text style={styles.subtitle}>Ship was already at full strength.</Text>
      ) : (
        <View style={styles.statsBlock}>
          <Text style={styles.sectionLabel}>RESTORED</Text>
          {shields   > 0 && <StatRow icon="🛡" label="Shields"   value={`+${shields}`}   />}
          {hull      > 0 && <StatRow icon="🔩" label="Hull"      value={`+${hull}`}      />}
          {fighters  > 0 && <StatRow icon="✈" label="Fighters"  value={`+${fighters}`}  />}
          {torps     > 0 && <StatRow icon="🚀" label="Torpedoes" value={`+${torps}`}     />}
        </View>
      )}

      <View style={styles.divider} />

      <View style={styles.costBlock}>
        <Text style={styles.sectionLabel}>COST</Text>
        {usedBank && bankFee > 0 ? (
          <>
            <CostRow label="Repair"         value={cost.toLocaleString()}      />
            <CostRow label="Bank fee (10%)" value={bankFee.toLocaleString()}   />
            <CostRow label="Total"          value={totalCost.toLocaleString()} bold />
          </>
        ) : (
          <CostRow label="Credits" value={cost.toLocaleString()} bold />
        )}
      </View>
    </BoundedModalCard>
  );
};

const StatRow = ({ icon, label, value }: { icon: string; label: string; value: string }) => (
  <View style={styles.row}>
    <Text style={styles.rowIcon}>{icon}</Text>
    <Text style={styles.rowLabel}>{label}</Text>
    <Text style={styles.rowValue}>{value}</Text>
  </View>
);

const CostRow = ({ label, value, bold }: { label: string; value: string; bold?: boolean }) => (
  <View style={styles.row}>
    <Text style={[styles.rowLabel, bold && styles.bold]}>{label}</Text>
    <Text style={[styles.rowValue, { color: '#fbbf24' }, bold && styles.bold]}>{value} cr</Text>
  </View>
);

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#0d1117',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#30363d',
    padding: 24,
    width: '100%',
    maxWidth: 380,
  },
  title: {
    color: '#64ffda',
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 16,
    letterSpacing: 1,
  },
  subtitle: {
    color: '#8892b0',
    fontSize: 14,
    textAlign: 'center',
    marginBottom: 12,
  },
  sectionLabel: {
    color: '#8892b0',
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 1.5,
    marginBottom: 8,
  },
  statsBlock: {
    marginBottom: 16,
  },
  costBlock: {
    marginBottom: 20,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 6,
  },
  rowIcon: {
    fontSize: 16,
    marginRight: 8,
    width: 24,
  },
  rowLabel: {
    color: '#ccd6f6',
    fontSize: 14,
    flex: 1,
  },
  rowValue: {
    color: '#64ffda',
    fontSize: 14,
    fontWeight: '600',
  },
  bold: {
    fontWeight: '700',
  },
  divider: {
    height: 1,
    backgroundColor: '#30363d',
    marginBottom: 16,
  },
  button: {
    backgroundColor: '#64ffda',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
  },
  buttonText: {
    color: '#0d1117',
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 1,
  },
});
