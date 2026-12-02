import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { formatNumber } from '../../utils/playerRanks';
import { BoundedModalCard } from '../BoundedModalCard';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';
import { Row } from '../ui';
import { ActionButton } from '../ship/controls';

export interface CorpLeaderboardData {
  corpId: string;
  corpName: string;
  alignment: string;
  memberCount: number;
  score: number;
  missions: number;
  xp: number;
  credits: number;
  rank: number;
}

/**
 * The public dossier (corps.profile, gap #26) — what the Corps browser shows
 * before a join. Public face only: no treasury, policies, notice, ledger or
 * pending requests.
 */
export interface CorpDossier {
  name: string;
  alignment: string;
  memberCount: number;
  memberCap: number;
  joinPolicyLabel: string;
  leaderHandle: string | null;
  foundedAt: string | null;
  members: Array<{ playerId: string; handle: string; role: string }>;
}

interface CorpProfileModalProps {
  visible: boolean;
  onClose: () => void;
  /** Leaderboard shape (Comms › Leaderboards). */
  corpData?: CorpLeaderboardData | null;
  /** Browser shape (Corps › Browse); `loading` / `error` cover the fetch. */
  dossier?: CorpDossier | null;
  /** Shown while the dossier loads (the header still names the corp). */
  fallbackName?: string;
  loading?: boolean;
  error?: string | null;
  /** The dossier's primary action: Join / Request to Join / Full. */
  action?: { label: string; onPress: () => void; disabled?: boolean };
}

const getAlignmentColor = (alignment: string): string => {
  switch (alignment?.toLowerCase()) {
    case 'federation':
    case 'lawful':
      return COLORS.TEAL;
    case 'pirate':
    case 'chaotic':
      return COLORS.RED;
    default:
      return COLORS.GOLD;
  }
};

/**
 * ONE corporation profile modal (3.0 E3): the leaderboard read (rank + season
 * stats) and the browser dossier (members, leader, founding, Join) share the
 * header and shell.
 */
export const CorpProfileModal: React.FC<CorpProfileModalProps> = ({ visible, onClose, corpData, dossier, fallbackName, loading, error, action }) => {
  // Nothing to show: the leaderboard passes `corpData: null` while closed.
  if (!corpData && dossier === undefined && !fallbackName) return null;

  const name = corpData?.corpName ?? dossier?.name ?? fallbackName ?? 'Corporation';
  const alignment = corpData?.alignment ?? dossier?.alignment ?? '';
  const alignmentColor = getAlignmentColor(alignment);

  return (
    <BoundedModalCard
      visible={visible}
      onClose={onClose}
      closeLabel="Close corporation profile"
      cardStyle={SURFACE.modal}
      header={
        <View style={styles.header}>
          <Text style={styles.corpName}>{name}</Text>
          {alignment ? (
            <View style={[styles.alignmentBadge, { borderColor: alignmentColor }]}>
              <Text style={[styles.alignmentText, { color: alignmentColor }]}>{alignment || 'Independent'}</Text>
            </View>
          ) : null}
        </View>
      }
      footer={
        <View style={styles.actions}>
          <ActionButton label="Close" tone="ghost" onPress={onClose} style={styles.actionBtn} />
          {action ? <ActionButton label={action.label} onPress={action.onPress} disabled={action.disabled} style={styles.actionBtn} /> : null}
        </View>
      }
    >
      {corpData ? (
        <>
          <View style={styles.rankRow}>
            <View style={styles.rankItem}>
              <Text style={styles.rankLabel}>Rank</Text>
              <Text style={styles.rankValue}>#{corpData.rank}</Text>
            </View>
            <View style={styles.rankItem}>
              <Text style={styles.rankLabel}>Members</Text>
              <Text style={styles.rankValue}>{corpData.memberCount}</Text>
            </View>
          </View>
          <Text style={styles.sectionTitle}>Season Stats</Text>
          <View style={styles.statsGrid}>
            {(
              [
                ['Score', corpData.score],
                ['Missions', corpData.missions],
                ['XP', corpData.xp],
                ['Credits', corpData.credits],
              ] as const
            ).map(([label, value]) => (
              <View key={label} style={styles.statItem}>
                <Text style={styles.statValue}>{formatNumber(value)}</Text>
                <Text style={styles.statLabel}>{label}</Text>
              </View>
            ))}
          </View>
        </>
      ) : (
        <>
          {loading && <Text style={styles.dim}>Loading dossier…</Text>}
          {error && <Text style={styles.error}>{error}</Text>}
          {dossier && (
            <>
              <Text style={styles.dim}>
                {dossier.alignment} · {dossier.memberCount}/{dossier.memberCap} members · {dossier.joinPolicyLabel}
              </Text>
              <Text style={styles.dim}>
                Led by {dossier.leaderHandle ?? 'nobody'} · founded {dossier.foundedAt ? new Date(dossier.foundedAt).toLocaleDateString() : 'unknown'}
              </Text>
              <Text style={styles.sectionTitle}>Members</Text>
              {dossier.members.map((m) => (
                <Row key={m.playerId} title={m.handle} value={<Text style={[styles.role, m.role === 'Leader' && styles.roleLeader]}>{m.role}</Text>} />
              ))}
            </>
          )}
        </>
      )}
    </BoundedModalCard>
  );
};

const styles = StyleSheet.create({
  header: { alignItems: 'center', marginBottom: SPACING.MD },
  corpName: { ...TEXT.PAGE_TITLE, fontSize: 20, marginBottom: SPACING.SM, textAlign: 'center' },
  alignmentBadge: { paddingHorizontal: SPACING.MD, paddingVertical: 4, borderRadius: RADIUS.PILL, borderWidth: 1 },
  alignmentText: { fontSize: 13, fontWeight: '600' },
  rankRow: { flexDirection: 'row', justifyContent: 'center', gap: SPACING.XXL, marginBottom: SPACING.MD, paddingBottom: SPACING.MD, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  rankItem: { alignItems: 'center' },
  rankLabel: { ...TEXT.SECTION, marginBottom: 4 },
  rankValue: { color: COLORS.TEAL, fontSize: 20, fontWeight: '700' },
  sectionTitle: { ...TEXT.SECTION, marginTop: SPACING.MD, marginBottom: SPACING.SM },
  statsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.SM },
  statItem: { flex: 1, minWidth: '40%', backgroundColor: COLORS.SURFACE, borderRadius: RADIUS.MD, padding: SPACING.MD, alignItems: 'center', borderWidth: 1, borderColor: COLORS.BORDER },
  statValue: { color: COLORS.TEXT_PRIMARY, fontSize: 18, fontWeight: '700', marginBottom: 4 },
  statLabel: { ...TEXT.SECTION },
  dim: { ...TEXT.ROW_DETAIL, marginTop: 4 },
  error: { ...TEXT.BODY, color: COLORS.RED, marginTop: SPACING.MD },
  role: { ...TEXT.ROW_DETAIL, marginLeft: SPACING.SM },
  roleLeader: { color: COLORS.TEAL },
  actions: { flexDirection: 'row', gap: 10 },
  actionBtn: { flex: 1 },
});
