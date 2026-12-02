import React, { useEffect, useState } from 'react';
import { Text, StyleSheet } from 'react-native';
import { techhubGetCatalog, techhubInstall } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { usePort } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, SPACING, TEXT } from '../../theme';
import { ErrorState, LoadingState, Panel, Row, SubScreen } from '../ui';

interface TechHubSubScreenProps {
  onBack: () => void;
  installedUpgrades?: Record<string, boolean>; // from ship doc
  onUpgradeInstalled?: (upgradeId: string) => void;
}

// LEGACY (firestore) seasons only — mirrors the v1 backend TECH_UPGRADE_CATALOG.
// pg seasons render the server catalog verbatim (ship.techhub): rows, costs,
// gates, and effect text all arrive server-evaluated; no client math.
const LEGACY_TECH_CATALOG = [
  {
    id: 'cargo_compressors',
    name: 'Cargo Compressors',
    icon: '📦',
    description: 'Advanced compression tech expands effective cargo volume by 20%.',
    effect: '+20% max cargo capacity',
    creditCost: 8000,
    xpRequired: 1000,
    rarity: 'common',
  },
  {
    id: 'shield_booster',
    name: 'Shield Booster Arrays',
    icon: '🛡️',
    description: 'Auxiliary emitter arrays add 15% additional shield capacity.',
    effect: '+15% max shields',
    creditCost: 10000,
    xpRequired: 1500,
    rarity: 'common',
  },
  {
    id: 'combat_ai',
    name: 'Combat AI Core',
    icon: '🤖',
    description: 'Tactical AI increases fighter effectiveness in combat.',
    effect: '+20% fighter strength',
    creditCost: 15000,
    xpRequired: 3000,
    rarity: 'uncommon',
  },
  {
    id: 'stealth_plating',
    name: 'Stealth Hull Plating',
    icon: '👤',
    description: 'Radar-absorbing plating cuts contraband detection risk.',
    effect: '-30% detection risk (contraband)',
    creditCost: 20000,
    xpRequired: 5000,
    rarity: 'rare',
  },
  {
    id: 'warp_optimizer',
    name: 'Warp Drive Optimizer',
    icon: '⚡',
    description: 'Field resonance optimizer slashes warp transit energy cost.',
    effect: 'Warp costs 1 fewer turn',
    creditCost: 18000,
    xpRequired: 4000,
    rarity: 'rare',
  },
  {
    id: 'attack_systems',
    name: 'Advanced Attack Systems',
    icon: '⚔️',
    description: 'Upgraded targeting computers and weapon coordination software improve combat offense.',
    effect: '+10% combat offense multiplier',
    creditCost: 22000,
    xpRequired: 6000,
    rarity: 'rare',
  },
  {
    id: 'armor_plating',
    name: 'Reinforced Armor Plating',
    icon: '🔩',
    description: 'Layered duranium hull plates absorb incoming damage and improve combat defense.',
    effect: '+10% combat defense multiplier',
    creditCost: 22000,
    xpRequired: 6000,
    rarity: 'rare',
  },
];

// Display-only icon garnish for pg rows (everything else is server data).
const MODULE_ICONS: Record<string, string> = {
  cargo_compressors: '📦',
  shield_booster: '🛡️',
  combat_ai: '🤖',
  warp_optimizer: '⚡',
  advanced_sensors: '📡',
  attack_systems: '⚔️',
  armor_plating: '🔩',
  stealth_plating: '👤',
  patrol_transponder: '🛰️',
  false_manifest: '📜',
};

/** One shape for both platforms; pg rows carry server-evaluated gates. */
interface TechRow {
  id: string;
  name: string;
  icon: string;
  description: string;
  effect: string | null;
  creditCost: number;
  rarity: string | null;
  gateLabel: string; // "⭐ 6,000 XP req" (legacy) / "⭐ Level 12 req" (pg)
  gateOk: boolean;
  denial: string | null;
  installed: boolean;
}

export const TechHubSubScreen: React.FC<TechHubSubScreenProps> = ({ onBack, installedUpgrades = {}, onUpgradeInstalled }) => {
  const { currentPort } = usePort();
  const { playerProfile: profile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [processing, setProcessing] = useState<string | null>(null);
  const [ownedUpgrades, setOwnedUpgrades] = useState<Record<string, boolean>>(installedUpgrades);
  const [pgRows, setPgRows] = useState<TechRow[] | null>(null);
  const [loading, setLoading] = useState<boolean>(isPg());
  const [loadError, setLoadError] = useState<string | null>(null);

  const credits = profile?.credits || 0;
  const xp = profile?.xp || 0;

  const loadPgCatalog = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await techhubGetCatalog();
      if (!response.ok) {
        setLoadError(response.message || 'Failed to load the tech hub catalog');
        return;
      }
      const modules: any[] = response.data?.modules ?? [];
      setPgRows(modules.map((m: any): TechRow => ({
        id: m.key,
        name: m.name,
        icon: MODULE_ICONS[m.key] ?? '🔧',
        description: m.description,
        effect: null, // the server description IS the effect line
        creditCost: m.cost,
        rarity: null,
        gateLabel: `⭐ Level ${m.minLevel} req${m.factionLock ? ` · ${m.factionLock}` : ''}`,
        gateOk: m.canInstall || m.installed,
        denial: m.denial,
        installed: m.installed,
      })));
      setOwnedUpgrades(Object.fromEntries(modules.filter((m: any) => m.installed).map((m: any) => [m.key, true])));
    } catch {
      setLoadError('Failed to load the tech hub catalog');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isPg()) loadPgCatalog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows: TechRow[] = pgRows ?? LEGACY_TECH_CATALOG.map((item): TechRow => ({
    id: item.id,
    name: item.name,
    icon: item.icon,
    description: item.description,
    effect: item.effect,
    creditCost: item.creditCost,
    rarity: item.rarity,
    gateLabel: `⭐ ${item.xpRequired.toLocaleString()} XP req`,
    gateOk: xp >= item.xpRequired,
    denial: xp >= item.xpRequired ? null : `Need ${item.xpRequired.toLocaleString()} XP`,
    installed: !!ownedUpgrades[item.id],
  }));

  const handlePurchase = async (item: TechRow) => {
    if (!currentPort?.id) { toast.error('Error', 'Port info not available'); return; }

    if (item.installed || ownedUpgrades[item.id]) {
      toast.info('Already Installed', `${item.name} is already installed on your ship.`);
      return;
    }

    const issues: string[] = [];
    if (credits < item.creditCost) issues.push(`Need ${item.creditCost.toLocaleString()} cr (have ${credits.toLocaleString()} cr)`);
    if (!item.gateOk && item.denial) issues.push(item.denial);

    if (issues.length > 0) {
      toast.error('Requirements Not Met', issues.join(', '));
      return;
    }

    confirm({
      title: `${item.icon} ${item.name}`,
      message: `Install ${item.name} for ${item.creditCost.toLocaleString()} cr? Effect: ${item.effect ?? item.description}. This is a permanent upgrade to your current ship.`,
      confirmText: 'Install',
      onConfirm: async () => {
        setProcessing(item.id);
        try {
          const response = await techhubInstall({ portId: currentPort.id, upgradeId: item.id });
          if (response.ok) {
            await refreshProfile();
            setOwnedUpgrades(prev => ({ ...prev, [item.id]: true }));
            if (pgRows) setPgRows(prev => prev ? prev.map(r => r.id === item.id ? { ...r, installed: true, denial: 'Already fitted', gateOk: false } : r) : prev);
            onUpgradeInstalled?.(item.id);
            toast.success(
              'Upgrade Installed',
              response.message || response.data?.message || `${item.name} installed!`
            );
          } else {
            toast.error('Installation Failed', response.message || 'Unable to install upgrade.');
          }
        } catch {
          toast.error('Installation Failed', 'Something went wrong. Try again.');
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  const installedCount = Object.values(ownedUpgrades).filter(Boolean).length;

  return (
    <SubScreen
      title={currentPort?.name || 'Tech Hub'}
      emoji="⚙️"
      subtitle={`Advanced Technology Upgrades · ${credits.toLocaleString()} cr · ${xp.toLocaleString()} XP`}
      value={`${installedCount} installed`}
      onBack={onBack}
      backLabel="Port"
    >
      {loading ? (
        <LoadingState panels={3} />
      ) : loadError ? (
        <ErrorState message={loadError} onRetry={loadPgCatalog} />
      ) : (
        <Panel title="Upgrades" emoji="⚙️" accent="legend" value={`${rows.length}`} subtitle="Permanent ship modifications. One of each per ship.">
          {rows.map((item) => {
            const owned = item.installed || !!ownedUpgrades[item.id];
            const canAffordCredits = credits >= item.creditCost;
            const canPurchase = canAffordCredits && item.gateOk && !owned;
            const isProcessing = processing === item.id;
            return (
              <Row
                key={item.id}
                emoji={item.icon}
                title={`${item.name}${item.rarity ? ` · ${item.rarity.toUpperCase()}` : ''}`}
                detail={[item.description, item.effect ? `✦ ${item.effect}` : '', owned ? '' : item.gateLabel].filter(Boolean).join('\n')}
                value={owned ? <Text style={styles.installed}>✓ INSTALLED</Text> : <Text style={[styles.cost, !canAffordCredits && styles.costInsufficient]}>{item.creditCost.toLocaleString()} cr</Text>}
                muted={owned}
                action={owned ? undefined : {
                  label: isProcessing ? '…' : !canAffordCredits ? 'Need cr' : !item.gateOk ? (item.denial ?? 'Locked') : 'Install',
                  onPress: () => handlePurchase(item),
                  disabled: !canPurchase || !!processing,
                }}
              />
            );
          })}
        </Panel>
      )}

      <Text style={styles.footerText}>"Every great ship begins at the assembly line. Every legendary one passes through the tech labs."</Text>
    </SubScreen>
  );
};

const styles = StyleSheet.create({
  installed: { ...TEXT.PANEL_VALUE, fontSize: 11, marginLeft: SPACING.SM },
  cost: { ...TEXT.PANEL_VALUE, marginLeft: SPACING.SM },
  costInsufficient: { color: COLORS.RED },
  footerText: { ...TEXT.DIM, fontStyle: 'italic', textAlign: 'center', marginBottom: SPACING.XL },
});
