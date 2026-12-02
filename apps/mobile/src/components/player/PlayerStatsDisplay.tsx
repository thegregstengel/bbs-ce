import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { PlayerStatsData } from '../../types/player-stats';
import { formatNumber, paragonLabel } from '../../utils/playerRanks';
import { COLORS, RADIUS, SPACING, TEXT, withAlpha } from '../../theme';
import { PanelSection } from '../ui';

/** Meta-social §6 role display strings (branch keys come from the server). */
const ROLE_LABELS: Record<string, string> = { trader: 'Trader', smuggler: 'Smuggler', fighter: 'Fighter', explorer: 'Explorer' };
const ROLE_ICONS: Record<string, string> = { trader: '📦', smuggler: '🕶️', fighter: '⚔️', explorer: '🧭' };
const ROLE_TIER_NUMERALS = ['I', 'II', 'III', 'IV', 'V'];
// Season insignia slot icons — earn-only flex (burns with the season).
const INSIGNIA_SLOT_ICONS: Record<string, string> = {
  shipPrefix: '⚔️',
  epithet: '👑',
  sectorName: '🗺️',
  beaconMark: '☠️',
  fanfare: '🎺',
  postTitle: '📜',
};

interface PlayerStatsDisplayProps {
  stats: PlayerStatsData;
  compact?: boolean;
}

const StatRow: React.FC<{ items: { label: string; value: string | number }[] }> = ({ items }) => (
  <View style={styles.statRow}>
    {items.map(({ label, value }) => (
      <View key={label} style={styles.statItem}>
        <Text style={styles.statValue}>{typeof value === 'number' ? formatNumber(value) : value}</Text>
        <Text style={styles.statLabel}>{label}</Text>
      </View>
    ))}
  </View>
);

/** Faction → colour by meaning: Federation = federation blue, Pirate = danger red. */
const factionColor = (faction?: string) => {
  switch (faction) {
    case 'Federation': return COLORS.BLUE;
    case 'Pirate': return COLORS.RED;
    default: return COLORS.TEXT_SECONDARY;
  }
};

/**
 * PlayerStatsDisplay — the stat block shared by the self card, the public
 * profile modal and past-season records (3.0 E5: tokens + PanelSection
 * headers; the sections and their gating are unchanged).
 */
export const PlayerStatsDisplay: React.FC<PlayerStatsDisplayProps> = ({ stats, compact = false }) => {
  const isPublic = stats.source === 'public-profile';

  return (
    <View style={styles.container}>
      {/* Header — Name, Rank, Faction */}
      <View style={styles.header}>
        <Text style={styles.displayName}>{stats.displayName}</Text>
        <View style={styles.badgeRow}>
          <View style={[styles.badge, { borderColor: stats.rankColor }]}>
            <Text style={[styles.badgeText, { color: stats.rankColor }]}>
              {stats.rankName} • Lv.{stats.level}
            </Text>
          </View>
          {/* #348 Legend — ranks past the level cap (cosmetic). */}
          {!!stats.paragon && stats.paragon > 0 && (
            <View style={[styles.badge, { borderColor: COLORS.PURPLE }]}>
              <Text style={[styles.badgeText, { color: COLORS.PURPLE }]}>💠 {paragonLabel(stats.paragon)}</Text>
            </View>
          )}
          <View style={[styles.badge, { borderColor: factionColor(stats.faction) }]}>
            <Text style={[styles.badgeText, { color: factionColor(stats.faction) }]}>
              {stats.faction}
            </Text>
          </View>
          {stats.corpName && (
            <View style={[styles.badge, { borderColor: COLORS.TEAL }]}>
              <Text style={[styles.badgeText, { color: COLORS.TEAL }]}>
                {stats.corpName}
              </Text>
            </View>
          )}
          {/* #1255 cosmetic prestige tier badge (server-computed). */}
          {stats.prestige && (
            <View style={[styles.badge, { borderColor: COLORS.GOLD }]}>
              <Text style={[styles.badgeText, { color: COLORS.GOLD }]}>
                {stats.prestige.tier.icon} {stats.prestige.tier.name}
              </Text>
            </View>
          )}
        </View>
      </View>

      {/* #347 milestone badges — a decade stripe every 10 levels plus the
          numbered Legend badge. Season-scoped, derived, display only. */}
      {stats.milestoneBadges && stats.milestoneBadges.length > 0 && (
        <>
          <PanelSection title="Milestones" />
          <View style={styles.titleWrap}>
            {stats.milestoneBadges.map((b) => (
              <View key={b.key} style={styles.titleChip}>
                <Text style={styles.titleChipIcon}>{b.icon}</Text>
                <Text style={styles.titleChipText}>{b.label}</Text>
              </View>
            ))}
          </View>
        </>
      )}

      {/* Self only: what waits at the next milestone level ("always an
          achievement right around the bend"). */}
      {!isPublic && stats.nextMilestone && (
        <Text style={styles.nextMilestone}>
          Next at Lv.{stats.nextMilestone.level}: {stats.nextMilestone.rewards.map((r) => r.label).join(' · ')}
        </Text>
      )}

      {/* Season roles (meta-social §6) — derived tiers, display only. */}
      {stats.roles && stats.roles.length > 0 && (
        <>
          <PanelSection title="Season Roles" />
          <View style={styles.titleWrap}>
            {stats.roles.map((r) => (
              <View key={r.branch} style={styles.titleChip}>
                <Text style={styles.titleChipIcon}>{ROLE_ICONS[r.branch] ?? '🎖️'}</Text>
                <Text style={styles.titleChipText}>
                  {(ROLE_LABELS[r.branch] ?? r.branch)} {ROLE_TIER_NUMERALS[r.tier - 1] ?? r.tier}
                </Text>
              </View>
            ))}
          </View>
        </>
      )}

      {/* Season insignia — earn-only flex; burns with the season (opposite
          doctrine to the Lifetime Titles below). Founder-tier rows are
          permanent — carried every season — and render gilded. */}
      {stats.insignia && stats.insignia.length > 0 && (
        <>
          <PanelSection title="Insignia" />
          <View style={styles.titleWrap}>
            {stats.insignia.map((i) => (
              <View key={i.key} style={[styles.titleChip, i.permanent && styles.permanentChip]}>
                <Text style={styles.titleChipIcon}>{i.permanent ? '🌠' : (INSIGNIA_SLOT_ICONS[i.slot] ?? '🎗️')}</Text>
                <Text style={[styles.titleChipText, i.permanent && styles.permanentChipText]}>{i.label}</Text>
              </View>
            ))}
          </View>
        </>
      )}

      {/* Lifetime Titles (#1255) — cosmetic cross-season milestone badges. */}
      {stats.prestige && stats.prestige.titles.length > 0 && (
        <>
          <PanelSection title="Lifetime Titles" />
          <View style={styles.titleWrap}>
            {stats.prestige.titles.map((t) => (
              <View key={t.id} style={styles.titleChip}>
                <Text style={styles.titleChipIcon}>{t.icon}</Text>
                <Text style={styles.titleChipText}>{t.label}</Text>
              </View>
            ))}
          </View>
        </>
      )}

      {/* Combat */}
      <PanelSection title="Combat" />
      <StatRow items={[
        { label: 'Kills', value: stats.kills },
        { label: 'Deaths', value: stats.deaths },
        { label: 'K/D', value: stats.kdRatio },
      ]} />
      {/* #582: wins by opponent. Kills mixes PvE and PvP; this row says which
          is which, so an NPC hunter no longer reads "0 wins". */}
      {(stats.pvpWins !== undefined || stats.npcWins !== undefined) && (
        <StatRow items={[
          { label: 'PvP Wins', value: stats.pvpWins ?? 0 },
          { label: 'NPC Wins', value: stats.npcWins ?? 0 },
        ]} />
      )}

      {/* Engagement */}
      <PanelSection title="Engagement" />
      <StatRow items={[
        { label: 'Missions', value: stats.missionsCompleted },
        { label: 'Goals', value: stats.goalsCompleted },
        { label: 'Best Streak', value: stats.bestStreak },
      ]} />

      {/* Career — cross-season all-time totals (#1059). Shown for both public
          and self profiles: this is the persistent identity that survives the
          per-season stat reset. Gap #39 restored v1's full twelve fields —
          the block used to draw three of them and one (`pvpVictories`) that
          no write path in v2 has ever produced. `compact` still shows the
          headline row only. */}
      {stats.lifetimeStats && (
        <>
          <PanelSection
            title={
              stats.seasonsPlayed
                ? `Career (All-Time) · ${stats.seasonsPlayed} season${stats.seasonsPlayed === 1 ? '' : 's'}`
                : 'Career (All-Time)'
            }
          />
          <StatRow items={[
            { label: 'Kills', value: stats.lifetimeStats.kills },
            { label: 'Deaths', value: stats.lifetimeStats.deaths },
            { label: 'Credits', value: stats.lifetimeStats.creditsEarned },
          ]} />
          {!compact && (
            <>
              <StatRow items={[
                { label: 'Missions', value: stats.lifetimeStats.missionsCompleted },
                { label: 'Goals', value: stats.lifetimeStats.goalsCompleted },
                { label: 'Bounties', value: stats.lifetimeStats.bountiesCollected },
              ]} />
              {/* #582: PvP Wins is PvP-only by design (it feeds the
                  Duelist/Gladiator titles) — NPC Wins sits beside it so a
                  PvE captain's record isn't a misleading 0. */}
              <StatRow items={[
                { label: 'PvP Wins', value: stats.lifetimeStats.pvpWins },
                { label: 'PvP Losses', value: stats.lifetimeStats.pvpLosses },
                { label: 'NPC Wins', value: stats.lifetimeStats.npcWins ?? 0 },
              ]} />
              <StatRow items={[
                { label: 'Trades', value: stats.lifetimeStats.tradesCompleted },
                { label: 'Sectors', value: stats.lifetimeStats.sectorsExplored },
              ]} />
              <StatRow items={[
                { label: 'Fed Kills', value: stats.lifetimeStats.federationKills },
                { label: 'Pirate Kills', value: stats.lifetimeStats.pirateKills },
              ]} />
            </>
          )}
        </>
      )}

      {/* Economy — self only */}
      {!isPublic && stats.credits !== undefined && (
        <>
          <PanelSection title="Economy" />
          <StatRow items={[
            { label: 'Credits', value: stats.credits },
            { label: 'Trades', value: stats.tradesCompleted ?? 0 },
            { label: 'Bounties', value: stats.bountiesCollected ?? 0 },
          ]} />
        </>
      )}

      {/* Territory — self only, not compact */}
      {!isPublic && !compact && (
        <>
          <PanelSection title="Territory" />
          <StatRow items={[
            { label: 'Claimed', value: stats.planetsClaimed ?? 0 },
            ...(stats.planetsOwned !== undefined ? [{ label: 'Owned', value: stats.planetsOwned }] : []),
            ...(stats.tradingPostsOwned !== undefined ? [{ label: 'Posts', value: stats.tradingPostsOwned }] : []),
          ]} />
          <StatRow items={[
            { label: 'Sectors', value: stats.sectorsExplored ?? 0 },
            { label: 'Distance', value: stats.distanceTraveled ?? 0 },
          ]} />
        </>
      )}

      {/* Streak — self only */}
      {!isPublic && stats.currentStreak !== undefined && (
        <>
          <PanelSection title="Streak" />
          <StatRow items={[
            { label: 'Current', value: stats.currentStreak },
            { label: 'Best', value: stats.bestStreak },
            { label: 'Milestones', value: stats.streakMilestonesHit ?? 0 },
          ]} />
        </>
      )}

      {/* Season — self/season-record only */}
      {!isPublic && stats.seasonName && (
        <>
          <PanelSection title="Season" />
          <StatRow items={[
            { label: 'Season', value: stats.seasonName },
            ...(stats.timePlayedMinutes !== undefined
              ? [{ label: 'Time Played', value: `${Math.round(stats.timePlayedMinutes)}m` }]
              : []),
          ]} />
        </>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  nextMilestone: {
    ...TEXT.ROW_DETAIL,
    marginTop: 6,
    marginBottom: 4,
  },
  container: {},
  header: {
    marginBottom: SPACING.MD,
  },
  displayName: {
    ...TEXT.PAGE_TITLE,
    marginBottom: SPACING.SM,
  },
  badgeRow: {
    flexDirection: 'row',
    gap: SPACING.SM,
    flexWrap: 'wrap',
  },
  badge: {
    paddingHorizontal: SPACING.SM,
    paddingVertical: 2,
    borderRadius: RADIUS.PILL,
    borderWidth: 1,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  titleWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  titleChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: withAlpha(COLORS.GOLD, 0.1),
    borderRadius: RADIUS.PILL,
    paddingVertical: 4,
    paddingHorizontal: SPACING.SM,
    marginRight: 6,
    marginBottom: 6,
  },
  titleChipIcon: {
    fontSize: 13,
    marginRight: 4,
  },
  titleChipText: {
    ...TEXT.PILL,
  },
  // Founder tier (permanent insignia) — gilded border, brighter gold.
  permanentChip: {
    backgroundColor: withAlpha(COLORS.GOLD, 0.18),
    borderWidth: 1,
    borderColor: COLORS.GOLD,
  },
  permanentChipText: {
    color: COLORS.WARNING,
  },
  statRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  statItem: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 4,
  },
  statValue: {
    ...TEXT.ROW_TITLE,
    fontSize: 16,
    fontWeight: '700',
  },
  statLabel: {
    ...TEXT.DIM,
    marginTop: 2,
  },
});
