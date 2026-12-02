import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { ATTACK_STATS, COMBAT_STAT_CONFIG, DEFENSE_STATS } from '../../constants/resourceTypes';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Panel } from '../ui';

/**
 * Combat panel — registry key `ship.combat` (3.0 E3, #509).
 *
 * Header value = attack / defense power. Body: the Combat Power summary
 * (attack · defense · escape rating) and the Defense and Attack tables inside
 * the Panel with its accent.
 */
export const CombatPanel: React.FC<{ ship: any }> = ({ ship }) => {
  const basePower = ship.basePower || 50;
  const f = ship.stats.fighters || 0;
  const s = ship.stats.shields || 0;
  const t = ship.stats.torps || 0;
  const upgrades = ship.techUpgrades || {};

  // Attack power: basePower + attack-weighted stats
  const atkRaw = basePower + COMBAT_STAT_CONFIG.fighters.attackWeight * f + COMBAT_STAT_CONFIG.torps.attackWeight * t;
  const atkBonus = upgrades['attack_systems'] ? 0.10 : 0;
  const atkPower = Math.round(atkRaw * (1.00 + atkBonus));

  // Defense power: basePower + defense-weighted stats
  const defRaw = basePower + COMBAT_STAT_CONFIG.shields.defenseWeight * s;
  const defBonus = upgrades['armor_plating'] ? 0.10 : 0;
  const defPower = Math.round(defRaw * (1.00 + defBonus));

  // Max values for stat tables
  const maxShields = (ship.baseStats?.shields || 0) + (ship.upgrades?.shields || 0);
  const maxFighters = (ship.baseStats?.fighters || 0) + (ship.upgrades?.fighters || 0);
  const maxTorps = (ship.baseStats?.torps || 0) + (ship.upgrades?.torps || 0);

  const defRating = Math.round(basePower + COMBAT_STAT_CONFIG.shields.defenseWeight * maxShields);
  const atkRating = Math.round(basePower + COMBAT_STAT_CONFIG.fighters.attackWeight * maxFighters + COMBAT_STAT_CONFIG.torps.attackWeight * maxTorps);

  // Tiered capacity upgrades (issue #829) — combatTiers comes from
  // shipGetScreenData; older cached payloads may lack it.
  const combatTiers = ship.combatTiers || {};
  const tierLabel = (stat: string) => {
    const tier = combatTiers[stat];
    return tier ? `${tier.currentTier}/${tier.maxTier}` : '—';
  };
  const nextTierHint = (stats: readonly string[]) =>
    stats
      .map((stat) => {
        const next = combatTiers[stat]?.tiers?.find((x: any) => x.status === 'next');
        return next ? `${COMBAT_STAT_CONFIG[stat as keyof typeof COMBAT_STAT_CONFIG].label}: ${next.name} +${next.gain} (${next.cost.toLocaleString()} cr)` : null;
      })
      .filter(Boolean)
      .join('\n');

  const renderTable = (title: string, stats: readonly string[], totalLabel: string, current: number, rating: number, extraRows?: React.ReactNode) => (
    <View style={styles.table}>
      <Text style={styles.tableTitle}>{title}</Text>
      <View style={styles.tableHeader}>
        <Text style={[styles.cell, styles.cellName]}>Stat</Text>
        <Text style={[styles.cell, styles.cellNum]}>Current</Text>
        <Text style={[styles.cell, styles.cellNum]}>Max</Text>
        <Text style={[styles.cell, styles.cellNum]}>Tier</Text>
      </View>
      {stats.map((stat) => {
        const cfg = COMBAT_STAT_CONFIG[stat as keyof typeof COMBAT_STAT_CONFIG];
        const cur = ship.stats[stat] || 0;
        const max = (ship.baseStats?.[stat] || 0) + (ship.upgrades?.[stat] || 0);
        return (
          <View key={stat} style={styles.tableRow}>
            <Text style={[styles.cell, styles.cellName]}>{cfg.label}</Text>
            <Text style={[styles.cell, styles.cellNum]}>{cur}</Text>
            <Text style={[styles.cell, styles.cellNum]}>{max}</Text>
            <Text style={[styles.cell, styles.cellNum]}>{tierLabel(stat)}</Text>
          </View>
        );
      })}
      {extraRows}
      <View style={[styles.tableRow, styles.totalRow]}>
        <Text style={[styles.cell, styles.cellName, styles.total]}>{totalLabel}</Text>
        <Text style={[styles.cell, styles.cellNum, styles.total]}>{current}</Text>
        <Text style={[styles.cell, styles.cellNum, styles.total]}>{rating}</Text>
        <Text style={[styles.cell, styles.cellNum]} />
      </View>
      {nextTierHint(stats) ? (
        <Text style={styles.tierHint}>
          {nextTierHint(stats)}{'\n'}Upgrade at any Starport
        </Text>
      ) : null}
    </View>
  );

  return (
    <Panel title="Combat" emoji="⚔️" value={`⚔ ${atkPower} · 🛡 ${defPower}`} accent="info" collapsible storageKey="ship.combat">
      <View style={styles.powerRow}>
        <View style={styles.powerItem}>
          <Text style={styles.powerLabel}>Attack</Text>
          <Text style={styles.powerValue}>{atkPower}</Text>
          {upgrades['attack_systems'] && <Text style={styles.powerBonus}>+10% Attack Systems</Text>}
        </View>
        <View style={styles.powerDivider} />
        <View style={styles.powerItem}>
          <Text style={styles.powerLabel}>Defense</Text>
          <Text style={styles.powerValue}>{defPower}</Text>
          {upgrades['armor_plating'] && <Text style={styles.powerBonus}>+10% Armor Plating</Text>}
        </View>
      </View>
      <Text style={styles.powerNote}>Escape Rating: {(ship.escape * 100).toFixed(0)}%</Text>

      {renderTable(
        'Defense',
        DEFENSE_STATS,
        'Defense Rating',
        defPower,
        defRating,
        // Hull (hull spec §9): rides under Shields — pg seasons only.
        typeof ship.stats.hull === 'number' ? (
          <View style={styles.tableRow}>
            <Text style={[styles.cell, styles.cellName]}>Hull</Text>
            <Text style={[styles.cell, styles.cellNum]}>{ship.stats.hull}</Text>
            <Text style={[styles.cell, styles.cellNum]}>{ship.baseStats?.hull || 0}</Text>
            <Text style={[styles.cell, styles.cellNum]}>—</Text>
          </View>
        ) : null,
      )}
      {renderTable('Attack', ATTACK_STATS, 'Attack Rating', atkPower, atkRating)}
    </Panel>
  );
};

const styles = StyleSheet.create({
  powerRow: { flexDirection: 'row', alignItems: 'center', marginTop: SPACING.XS },
  powerItem: { flex: 1, alignItems: 'center' },
  powerDivider: { width: 1, height: 40, backgroundColor: COLORS.BORDER },
  powerLabel: { ...TEXT.DIM, fontWeight: '600', textTransform: 'uppercase', marginBottom: 2 },
  powerValue: { color: COLORS.TEXT_PRIMARY, fontSize: 24, fontWeight: '800' },
  powerBonus: { color: COLORS.TEAL, fontSize: 10, marginTop: 2 },
  powerNote: { ...TEXT.DIM, textAlign: 'center', marginTop: SPACING.XS, marginBottom: SPACING.SM },
  // Reference #2 — the table shape, kept.
  table: { backgroundColor: COLORS.BACKGROUND, borderRadius: RADIUS.SM, padding: SPACING.MD, marginTop: SPACING.SM, borderWidth: 1, borderColor: COLORS.BORDER },
  tableTitle: { ...TEXT.PANEL_VALUE, marginBottom: SPACING.SM },
  tableHeader: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: COLORS.BORDER, paddingBottom: 4, marginBottom: 4 },
  tableRow: { flexDirection: 'row', paddingVertical: 4 },
  totalRow: { borderTopWidth: 1, borderTopColor: COLORS.BORDER, marginTop: 2, paddingTop: 6 },
  cell: { color: COLORS.TEXT_SECONDARY, fontSize: 12 },
  cellName: { flex: 2, fontWeight: '600' },
  cellNum: { flex: 1, textAlign: 'right', color: COLORS.TEXT_PRIMARY },
  total: { color: COLORS.TEAL, fontWeight: '700' },
  tierHint: { ...TEXT.DIM, fontStyle: 'italic', marginTop: SPACING.SM, lineHeight: 16 },
});
