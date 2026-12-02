import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { COLORS, RADIUS, SPACING, TEXT } from '../theme';

interface ReputationProgressProps {
  faction: 'Federation' | 'Pirate' | 'Neutral';
  reputation: number;
  status: string;
}

/**
 * Faction reputation ladder — rendered inside the Ship › Stats › Standing
 * panel (3.0 E3): rank bar + the rank chips. Thresholds unchanged.
 */
export const ReputationProgress: React.FC<ReputationProgressProps> = ({
  faction,
  reputation,
  status,
}) => {
  // Reputation thresholds for different ranks
  const getThresholds = () => {
    if (faction === 'Federation') {
      return [
        { name: 'Cadet', min: 0, max: 1000 },
        { name: 'Lieutenant', min: 1000, max: 2500 },
        { name: 'Commander', min: 2500, max: 5000 },
        { name: 'Captain', min: 5000, max: 10000 },
        { name: 'Admiral', min: 10000, max: 15000 },
      ];
    } else if (faction === 'Pirate') {
      return [
        { name: 'Crew', min: 0, max: 1000 },
        { name: 'Quartermaster', min: 1000, max: 2500 },
        { name: 'First Mate', min: 2500, max: 5000 },
        { name: 'Captain', min: 5000, max: 10000 },
        { name: 'Pirate Lord', min: 10000, max: 15000 },
      ];
    }
    return [];
  };

  const getCurrentTier = () => {
    const thresholds = getThresholds();
    for (let i = 0; i < thresholds.length; i++) {
      const tier = thresholds[i];
      if (reputation >= tier.min && reputation < tier.max) {
        return {
          current: tier,
          next: thresholds[i + 1] || null,
          progress: (reputation - tier.min) / (tier.max - tier.min),
        };
      }
    }
    // Max tier
    if (thresholds.length > 0) {
      const maxTier = thresholds[thresholds.length - 1];
      return {
        current: maxTier,
        next: null,
        progress: 1,
      };
    }
    return null;
  };

  const color = faction === 'Federation' ? COLORS.TEAL : faction === 'Pirate' ? COLORS.RED : COLORS.TEXT_SECONDARY;

  if (faction === 'Neutral') {
    return (
      <View style={styles.container}>
        <Text style={styles.neutralText}>
          Neutral players do not have faction reputation ranks.
          Choose a side to start earning reputation!
        </Text>
      </View>
    );
  }

  const tierInfo = getCurrentTier();
  if (!tierInfo) return null;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={[styles.faction, { color }]}>{faction}</Text>
        <Text style={styles.status}>{status}</Text>
      </View>

      <View style={styles.progressSection}>
        <Text style={styles.reputation}>{reputation.toLocaleString()} REP</Text>

        {tierInfo.next && (
          <>
            <View style={styles.progressBar}>
              <View
                style={[
                  styles.progressFill,
                  {
                    width: `${Math.max(0, Math.min(100, tierInfo.progress * 100))}%`,
                    backgroundColor: color,
                  },
                ]}
              />
            </View>
            <Text style={styles.progressText}>
              {Math.round(tierInfo.progress * 100)}% to {tierInfo.next.name}
            </Text>
            <Text style={styles.progressNeeded}>
              {(tierInfo.next.min - reputation).toLocaleString()} REP needed
            </Text>
          </>
        )}

        {!tierInfo.next && (
          <Text style={[styles.maxRank, { color }]}>Maximum Rank Achieved!</Text>
        )}
      </View>

      <View style={styles.ranksSection}>
        <Text style={styles.ranksTitle}>Reputation Ranks</Text>
        <View style={styles.ranksList}>
          {getThresholds().map((tier) => (
            <View
              key={tier.name}
              style={[
                styles.rankItem,
                reputation >= tier.min && styles.rankItemActive,
                tierInfo.current.name === tier.name && styles.rankItemCurrent,
              ]}
            >
              <Text
                style={[
                  styles.rankName,
                  reputation >= tier.min && { color },
                  tierInfo.current.name === tier.name && styles.rankNameCurrent,
                ]}
              >
                {tier.name}
              </Text>
              <Text style={styles.rankReq}>{tier.min.toLocaleString()}+</Text>
            </View>
          ))}
        </View>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { paddingVertical: SPACING.SM },
  neutralText: { ...TEXT.ROW_DETAIL, textAlign: 'center', fontStyle: 'italic' },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: SPACING.SM },
  faction: { fontSize: 15, fontWeight: '700' },
  status: { ...TEXT.ROW_TITLE },
  progressSection: { marginBottom: SPACING.MD },
  reputation: { color: COLORS.TEXT_PRIMARY, fontSize: 17, fontWeight: '700', marginBottom: 6 },
  progressBar: { height: 6, backgroundColor: COLORS.BORDER, borderRadius: 3, marginBottom: 4, overflow: 'hidden' },
  progressFill: { height: '100%', borderRadius: 3 },
  progressText: { ...TEXT.ROW_DETAIL, marginBottom: 2 },
  progressNeeded: { ...TEXT.DIM, color: COLORS.TEAL, fontStyle: 'italic' },
  maxRank: { fontSize: 13, fontWeight: '700', textAlign: 'center', marginTop: 6 },
  ranksSection: { borderTopWidth: 1, borderTopColor: COLORS.BORDER, paddingTop: SPACING.SM },
  ranksTitle: { ...TEXT.SECTION, marginBottom: 6 },
  ranksList: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  rankItem: { paddingHorizontal: 8, paddingVertical: 5, borderRadius: RADIUS.SM, backgroundColor: COLORS.BACKGROUND, borderWidth: 1, borderColor: COLORS.BORDER },
  rankItemActive: { backgroundColor: COLORS.SURFACE_RAISED },
  rankItemCurrent: { borderColor: COLORS.TEAL, borderWidth: 2 },
  rankName: { ...TEXT.DIM, fontWeight: '600' },
  rankNameCurrent: { fontWeight: '700' },
  rankReq: { color: COLORS.TEXT_TERTIARY, fontSize: 9, marginTop: 2 },
});
