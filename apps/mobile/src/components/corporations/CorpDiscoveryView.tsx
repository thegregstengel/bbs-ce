import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { CorpBannerRules } from '../../../services/actions';
import { COLORS, TEXT } from '../../theme';
import type { CorpAlignment, CorpJoinPolicy, CorpsListItem } from '../../types/game';
import { corpBrowseStatus, type CorpBrowseTone } from '../../utils/corpBrowse';
import { EmptyState, Panel, Row } from '../ui';
import { LayoutPanels } from '../../contexts/UiLayoutContext';
import { ActionButton, ChoiceChips, Hint, TextField } from '../ship/controls';
import { JOIN_POLICY_DESCRIPTIONS, JOIN_POLICY_LABELS } from './corpText';

/**
 * Comms › Corp — the no-corp DISCOVERY view (3.0 E3 #509, moved E6a #512):
 * Invitations (open, attention accent, only when there are any), Browse,
 * Create (collapsed). Registry keys `corps.invites` / `corps.browse` /
 * `corps.create`.
 */
export interface CorpDiscoveryViewProps {
  invites: Array<{ corpId: string; corpName: string }>;
  acceptingInviteId: string | null;
  onAcceptInvite: (corpId: string, corpName: string) => void;
  corpList: CorpsListItem[];
  onOpenProfile: (corp: CorpsListItem) => void;
  bannerRules: CorpBannerRules | null;
  createName: string;
  onCreateName: (v: string) => void;
  createAlignment: CorpAlignment;
  onCreateAlignment: (v: CorpAlignment) => void;
  createJoinPolicy: CorpJoinPolicy;
  onCreateJoinPolicy: (v: CorpJoinPolicy) => void;
  onCreate: () => void;
}

const TONE_STYLE: Record<CorpBrowseTone, object> = {
  open: { color: COLORS.TEAL },
  request: { color: COLORS.GOLD },
  closed: { color: COLORS.TEXT_SECONDARY },
  pending: { color: COLORS.GOLD, fontStyle: 'italic' },
  declined: { color: COLORS.RED },
};

export const CorpDiscoveryView: React.FC<CorpDiscoveryViewProps> = ({
  invites,
  acceptingInviteId,
  onAcceptInvite,
  corpList,
  onOpenProfile,
  bannerRules,
  createName,
  onCreateName,
  createAlignment,
  onCreateAlignment,
  createJoinPolicy,
  onCreateJoinPolicy,
  onCreate,
}) => (
  // THROUGH the player's `comms` layout (3.0 E8, #514): Invitations is locked
  // (the way INTO a corp), Browse + Create are hideable and reorderable.
  <LayoutPanels tab="comms" renderers={{
    /* Invitations inbox (#1130) — shown when the player has pending invites */
    'corps.invites': () => invites.length > 0 ? (
      <Panel title="Invitations" emoji="📨" value={`${invites.length}`} accent="attention" collapsible storageKey="corps.invites">
        {invites.map((inv) => (
          <Row
            key={inv.corpId}
            title={inv.corpName}
            action={{ label: acceptingInviteId === inv.corpId ? 'Joining…' : 'Accept', onPress: () => onAcceptInvite(inv.corpId, inv.corpName), disabled: acceptingInviteId === inv.corpId }}
          />
        ))}
      </Panel>
    ) : null,
    'corps.browse': () => (
    <Panel title="Browse Corporations" emoji="🏢" value={`${corpList.length}`} accent="legend" collapsible storageKey="corps.browse">
      {corpList.length === 0 ? (
        <EmptyState text="No corporations found" />
      ) : (
        <>
          <View style={styles.browseRow}>
            <Text style={[styles.cell, styles.cellName, styles.headerCell]}>Name</Text>
            <Text style={[styles.cell, styles.cellAlign, styles.headerCell]}>Alignment</Text>
            <Text style={[styles.cell, styles.cellStatus, styles.headerCell]}>Status</Text>
            <Text style={[styles.cell, styles.cellMembers, styles.headerCell]}>Members</Text>
          </View>
          {[...corpList]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((corp) => {
              // Status reads the server's `myRequest` (Pending / Declined)
              // ahead of the door policy — nothing device-stored.
              const { label: statusLabel, tone } = corpBrowseStatus(corp);
              return (
                <TouchableOpacity
                  key={corp.corpId}
                  style={styles.browseRow}
                  // Gap #26: a tap READS the corporation first — joining is
                  // a deliberate second step inside the profile.
                  onPress={() => onOpenProfile(corp)}
                  accessibilityRole="button"
                  accessibilityLabel={`${corp.name} — open profile`}
                >
                  <Text style={[styles.cell, styles.cellName]} numberOfLines={1}>{corp.name}</Text>
                  <Text style={[styles.cell, styles.cellAlign]}>{corp.alignment}</Text>
                  <Text style={[styles.cell, styles.cellStatus, TONE_STYLE[tone]]}>{statusLabel}</Text>
                  <Text style={[styles.cell, styles.cellMembers]}>{corp.memberCount}/{corp.maxMembers}</Text>
                </TouchableOpacity>
              );
            })}
        </>
      )}
    </Panel>
    ),
    'corps.create': () => (
    <Panel title="Create Corporation" emoji="✨" accent="legend" collapsible storageKey="corps.create" defaultCollapsed>
      {/* No hardcoded price (v2.0.7): the founding fee lives server-side
          (CORP_CREATION_COST in @bbs/domain) and doesn't ride any payload —
          an insufficient balance returns the exact cost in its error. */}
      <Hint>Form your own corporation — a founding fee is deducted on creation</Hint>
      <TextField label="Name" placeholder="Corporation name" value={createName} onChangeText={onCreateName} maxLength={50} />
      <Text style={styles.label}>Banner</Text>
      <ChoiceChips
        options={(['Federation', 'Pirate', 'Independent'] as CorpAlignment[]).map((a) => ({ key: a, label: a }))}
        value={createAlignment}
        onChange={onCreateAlignment}
      />
      {/* Corp alignment spec §3.1 — the banner gates BELONGING and
          TERRITORY, never stats. The ceiling is server-supplied; when
          banners are cosmetic this season nothing below renders. */}
      {bannerRules && (
        <>
          <Hint>
            {createAlignment === 'Independent'
              ? 'Independent takes all comers and may hold any port it can capture. No fee, no ceiling.'
              : `A ${createAlignment} banner refuses recruits past ${'±'}${bannerRules.joinTolerance} on the wrong side, and may not hold ${
                  createAlignment === 'Federation' ? 'pirate' : 'Federation'
                } ports. In return the corporation sustains one extra port.`}
          </Hint>
          {!bannerRules.allowedBanners.includes(createAlignment) && (
            <Hint tone="attention">
              Your own record ({bannerRules.myAlignment > 0 ? '+' : ''}{bannerRules.myAlignment}) is outside a {createAlignment} banner. Found it Independent, or shift your
              alignment first.
            </Hint>
          )}
        </>
      )}
      <Text style={styles.label}>Join Policy</Text>
      <ChoiceChips
        options={(['open', 'request', 'invite'] as CorpJoinPolicy[]).map((p) => ({ key: p, label: JOIN_POLICY_LABELS[p] }))}
        value={createJoinPolicy}
        onChange={onCreateJoinPolicy}
      />
      <Hint>{JOIN_POLICY_DESCRIPTIONS[createJoinPolicy]}</Hint>
      <ActionButton label="Create Corporation" onPress={onCreate} />
    </Panel>
    ),
  }} />
);

const styles = StyleSheet.create({
  browseRow: { flexDirection: 'row', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER, alignItems: 'center' },
  headerCell: { ...TEXT.SECTION, color: COLORS.TEAL, fontWeight: '600' },
  cell: { color: COLORS.TEXT_PRIMARY, fontSize: 13 },
  cellName: { flex: 3 },
  cellAlign: { flex: 2, textAlign: 'center' },
  cellStatus: { flex: 2, textAlign: 'center' },
  cellMembers: { flex: 2, textAlign: 'right' },
  label: { ...TEXT.SECTION, marginTop: 6 },
});
