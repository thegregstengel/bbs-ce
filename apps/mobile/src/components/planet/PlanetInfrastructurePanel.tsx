import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { planetUpgradeStructure } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Button, Note, Panel, Row } from '../ui';
import { STRUCTURE_EMOJIS } from './PlanetStructuresSummaryPanel';
import { titleCase, type PlanetData, type PlanetPanelProps } from './types';

const STRUCTURE_TYPES = ['warehouse', 'habitat', 'factory', 'shield', 'barracks', 'citadel'] as const;
type StructureType = (typeof STRUCTURE_TYPES)[number];

const NEXT_LEVEL_BENEFIT: Record<string, (nextLevel: number) => string> = {
  warehouse: (l) => `+2,000 storage cap (total +${l * 2000})`,
  habitat: (l) => `+250 population cap, +10% production once filled (total +${l * 250} cap, +${l * 10}%)`,
  factory: (l) => `+15% production (total +${l * 15}%)`,
  shield: (l) => `+120 defense pts (total ${l * 120} pts)`,
  barracks: (l) => `+4 garrison fighters per tick (total ${l * 4}/tick)`,
  citadel: (l) => `+10% production AND defense (total +${l * 10}% each)`,
};

export const getStructureDescription = (type: string, level: number): string => {
  const descriptions: Record<string, string> = {
    warehouse: `Storage capacity: +${level * 2000} units`,
    habitat: `Max population: +${level * 250} colonists`,
    factory: `Production bonus: +${level * 15}%`,
    shield: `Defense rating: ${level * 120} points`,
    barracks: level > 0 ? `Trains ${level * 4} garrison fighters per production tick` : 'Trains garrison fighters automatically each production tick',
    citadel: level > 0 ? `Capstone fortress: +${level * 10}% production and +${level * 10}% garrison defense` : 'Capstone fortress boosting both production and defense',
  };
  return descriptions[type] || '';
};

/** Starbase prerequisite: every structure at the CLASSIC max level (#898), pinned at 5 even now that levels 6–8 exist (#378). */
export const allStructuresMaxed = (planet: PlanetData): boolean => {
  const structureMaxLevel = planet.structureMaxLevel ?? 5;
  const st: any = planet.structures || {};
  return STRUCTURE_TYPES.every((k) => (st[k] ?? 0) >= structureMaxLevel);
};

/**
 * Infrastructure (3.0 E4, registry key `planet.infra`). The six structures as
 * rows (level / cap as the value) with the next-level benefit, the #353
 * payback note, the citadel and #378 captain gates, and Upgrade / jump-to
 * target (#587) controls. Costs come off planetGetInfo's nextUpgradeCosts /
 * structureUpgradeLadders — no client mirror.
 */
export const PlanetInfrastructurePanel: React.FC<PlanetPanelProps> = ({ planetId, planet, reloadPlanet }) => {
  const { playerProfile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [upgradingStructure, setUpgradingStructure] = useState<string | null>(null);

  const structureMaxLevel = planet.structureMaxLevel ?? 5;
  // #378: the real build cap and the per-level captain gates above the classic top.
  const structureLevelCap = Math.max(structureMaxLevel, planet.structureLevelCap ?? structureMaxLevel);
  const levelGateFor = (lvl: number) => planet.structureLevelGates?.find((g) => g.level === lvl) ?? null;
  // Use backend-calculated permissions
  const canUpgrade = planet.canManage;
  const playerCredits = playerProfile?.credits ?? 0;

  const handleUpgradeStructure = (structureType: StructureType, toLevel: number, totalCost: number) => {
    const currentLevel = planet.structures[structureType] || 0;
    const levels = toLevel - currentLevel;
    const turns = levels; // structureTurnCost defaults to 1 per level
    confirm({
      title: levels > 1 ? `Upgrade to Level ${toLevel}` : 'Upgrade Structure',
      message:
        levels > 1
          ? `Jump ${titleCase(structureType)} from L${currentLevel} → L${toLevel}?\nCost: ${totalCost.toLocaleString()} credits + ${turns} turns`
          : `Upgrade ${structureType} to level ${toLevel}?\nCost: ${totalCost.toLocaleString()} credits + 1 turn`,
      confirmText: 'Upgrade',
      onConfirm: async () => {
        try {
          setUpgradingStructure(structureType);
          const response = await planetUpgradeStructure({
            planetId,
            structureType,
            ...(levels > 1 ? { toLevel } : {}),
          });
          if (response.ok) {
            const newLevel = response.data?.newLevel ?? toLevel;
            toast.success('Upgrade Complete', `${titleCase(structureType)} upgraded to Level ${newLevel}!`);
            await reloadPlanet();
            await refreshProfile();
          } else {
            toast.error('Error', response.message || 'Failed to upgrade structure');
          }
        } catch (error) {
          console.error('Error upgrading:', error);
          toast.error('Error', 'Failed to upgrade structure');
        } finally {
          setUpgradingStructure(null);
        }
      },
    });
  };

  const income = planet.payback?.incomePerDay;

  return (
    <Panel
      title="Infrastructure"
      emoji="🏗️"
      value={income ? `≈ ${income.total.toLocaleString()} cr/day` : undefined}
      subtitle={
        planet.payback
          ? `${income!.dividend.toLocaleString()} export dividend + ${income!.storedValue.toLocaleString()} in stored goods at the market floor${planet.payback.storageLimited ? ' · storage is full — projections assume you keep room' : ''}`
          : undefined
      }
      collapsible
      storageKey="planet.infra"
    >
      {STRUCTURE_TYPES.map((type) => {
        const level = planet.structures[type] ?? 0;
        const upgradeCost = (planet as any)?.nextUpgradeCosts?.[type] ?? 0; // #1125: backend-sourced
        const maxLevel = structureLevelCap;
        const isMaxLevel = level >= maxLevel;
        // #378: levels 6–8 need captain level 80 / 100 / Legend 10 — show why when locked.
        const levelGate = levelGateFor(level + 1);
        const levelGateLocked = !isMaxLevel && levelGate !== null && !levelGate.unlocked;
        const canAfford = playerCredits >= upgradeCost;
        const isUpgrading = upgradingStructure === type;
        // Citadel capstone unlock gate: factory 3+ AND shield 3+ (mirrors backend)
        const factoryLevel = planet.structures.factory ?? 0;
        const shieldLevel = planet.structures.shield ?? 0;
        const isLocked = type === 'citadel' && (factoryLevel < 3 || shieldLevel < 3);
        const payback = !isMaxLevel ? planet.payback?.structures?.[type] : undefined;
        const ladder = planet.structureUpgradeLadders?.[type] ?? [];
        // Jump chips: every unlocked step above next (next stays the primary button).
        const jumpTargets = ladder.filter((step) => step.level > level + 1 && step.unlocked);

        return (
          <View key={type} style={styles.block}>
            <Row
              emoji={STRUCTURE_EMOJIS[type]}
              title={titleCase(type)}
              detail={getStructureDescription(type, level)}
              value={isMaxLevel ? `L${level} ✓` : `L${level} / ${maxLevel}`}
            />
            {!isMaxLevel && !isLocked && <Note tone="ok">Next: {NEXT_LEVEL_BENEFIT[type]?.(level + 1) ?? ''}</Note>}
            {payback && <Note tone={payback.kind === 'income' && payback.paybackDays === null ? 'warn' : 'gold'}>💰 {payback.note}</Note>}
            {isLocked && (
              <Note tone="warn">
                🔒 Locked — requires Factory Lv 3+ ({factoryLevel}/3) and Shield Lv 3+ ({shieldLevel}/3)
              </Note>
            )}
            {levelGateLocked && !isLocked && <Note tone="warn">🔒 Level {level + 1} locked — {levelGate?.blockedReason ?? 'captain gate not met'}</Note>}
            {canUpgrade && !isMaxLevel && !isLocked && !levelGateLocked && (
              <>
                <Button
                  label={canAfford ? `Upgrade to Level ${level + 1} (${upgradeCost.toLocaleString()} cr)` : `Need ${upgradeCost.toLocaleString()} cr (have ${playerCredits.toLocaleString()})`}
                  onPress={() => handleUpgradeStructure(type, level + 1, upgradeCost)}
                  disabled={!canAfford}
                  busy={isUpgrading}
                />
                {jumpTargets.length > 0 && (
                  <View style={styles.jumpRow}>
                    <Text style={styles.jumpLabel}>Jump to</Text>
                    {jumpTargets.map((step) => {
                      const afford = playerCredits >= step.cumulativeCost;
                      return (
                        <TouchableOpacity
                          key={step.level}
                          style={[styles.jumpChip, !afford && styles.jumpChipDisabled]}
                          disabled={!afford || isUpgrading}
                          onPress={() => handleUpgradeStructure(type, step.level, step.cumulativeCost)}
                          accessibilityRole="button"
                          accessibilityLabel={`Jump to level ${step.level} for ${step.cumulativeCost.toLocaleString()} credits`}
                        >
                          <Text style={[styles.jumpChipText, !afford && styles.jumpChipTextDisabled]}>
                            L{step.level}
                          </Text>
                          <Text style={[styles.jumpChipCost, !afford && styles.jumpChipTextDisabled]}>
                            {step.cumulativeCost.toLocaleString()}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                )}
              </>
            )}
            {canUpgrade && isMaxLevel && <Note tone="ok">✓ Max Level Reached</Note>}
          </View>
        );
      })}
    </Panel>
  );
};

const styles = StyleSheet.create({
  block: { paddingBottom: SPACING.SM, marginBottom: SPACING.XS, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  jumpRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: SPACING.XS },
  jumpLabel: { ...TEXT.DIM, fontSize: 11, marginRight: 2 },
  jumpChip: {
    borderWidth: 1,
    borderColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingHorizontal: 8,
    paddingVertical: 4,
    alignItems: 'center',
    minWidth: 48,
  },
  jumpChipDisabled: { borderColor: COLORS.BORDER, opacity: 0.45 },
  jumpChipText: { fontSize: 12, fontWeight: '700', color: COLORS.TEAL },
  jumpChipCost: { fontSize: 9, color: COLORS.TEXT_SECONDARY },
  jumpChipTextDisabled: { color: COLORS.TEXT_SECONDARY },
});
