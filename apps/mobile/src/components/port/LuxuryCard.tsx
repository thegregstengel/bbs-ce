// registry key: port.luxury (3.0 E2) — legend accent, collapsed unless you own one, hideable (E8).
/**
 * Luxury section (W3 #380) — the season's big-ticket sinks, shown at the
 * ports that sell them: the black market (full-hold cloak, forged
 * credentials) and the Stardock (second module slot, starbase hull-swap bay).
 *
 * Reads `luxury.catalog`; every price, effect line and gate reason ("Requires
 * Legend 20", "Sold at the Stardock", "already running") comes from the
 * server. Items you already own show their status here too.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { useToast } from '../../contexts/ToastContext';
import { luxuryBuy, luxuryCatalog } from '../../../services/actions';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Panel, Row } from '../ui';

interface Props {
  /** Re-reads the storefront when the docked port changes. */
  portId: string;
  refreshKey?: number;
  onChanged?: () => void;
}

const ICONS: Record<string, string> = {
  full_hold_cloak: '🫥',
  forged_credentials: '📜',
  module_slot: '🧩',
  hull_swap_bay: '🛠️',
};

const cr = (n: number) => `${Math.round(n).toLocaleString()} cr`;
const until = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};

function ownedLine(item: any): string | null {
  const o = item.owned;
  if (!o?.active) return null;
  switch (item.key) {
    case 'full_hold_cloak':
      return `Your hold is cloaked until ${until(o.expiresAt)}`;
    case 'forged_credentials':
      return `Papers clear ${o.portName ?? 'your Stardock'} until ${until(o.expiresAt)}`;
    case 'module_slot':
      return `This hull carries a second ${o.module === 'shield_booster' ? 'Shield Booster' : 'Cargo Compressors'}`;
    case 'hull_swap_bay':
      return 'Your hull-swap bay is installed for the season';
    default:
      return null;
  }
}

export const LuxuryCard: React.FC<Props> = ({ portId, refreshKey, onChanged }) => {
  const { toast, confirm } = useToast();
  const [store, setStore] = useState<any | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [forgeTarget, setForgeTarget] = useState<string | null>(null);
  const [moduleChoice, setModuleChoice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await luxuryCatalog();
    setStore(r.ok ? r.data : null);
  }, []);

  useEffect(() => {
    load();
  }, [load, portId, refreshKey]);

  if (!store?.enabled) return null;
  const items: any[] = (store.items ?? []).filter((i: any) => i.soldHere || i.owned?.active);
  if (items.length === 0) return null;

  const targets: any[] = store.forgeTargets ?? [];
  const modules: any[] = store.moduleChoices ?? [];
  const chosenTarget = forgeTarget ?? targets[0]?.portId ?? null;
  const chosenModule = moduleChoice ?? modules[0]?.key ?? null;
  const anyOwned = items.some((i) => !!i.owned?.active);

  const buy = (item: any) => {
    const extra =
      item.key === 'forged_credentials'
        ? `\n\nPapers for: ${targets.find((t) => t.portId === chosenTarget)?.name ?? '—'}. A live Federation warrant still gets you arrested on arrival.`
        : item.key === 'module_slot'
          ? `\n\nSecond copy of: ${modules.find((m) => m.key === chosenModule)?.name ?? '—'}. Lost if this hull is sold or destroyed.`
          : '';
    confirm({
      title: `${ICONS[item.key] ?? '💎'} ${item.name}`,
      message: `Pay ${cr(item.price)}?${extra}\n\nLuxury purchases last this season only — no refunds.`,
      confirmText: 'Buy',
      onConfirm: async () => {
        setBusy(item.key);
        try {
          const r = await luxuryBuy({
            key: item.key,
            ...(item.key === 'forged_credentials' && chosenTarget ? { portId: chosenTarget } : {}),
            ...(item.key === 'module_slot' && chosenModule ? { moduleKey: chosenModule } : {}),
          });
          if (r.ok) {
            toast.success(item.name, r.message ?? 'Purchased');
            onChanged?.();
          } else {
            toast.error(item.name, r.message ?? 'Purchase failed');
          }
        } finally {
          setBusy(null);
          load();
        }
      },
    });
  };

  return (
    <Panel
      title="Luxury"
      emoji="💎"
      accent="legend"
      value={store.legendRank > 0 ? `Legend ${store.legendRank}` : undefined}
      subtitle="Season-long big-ticket items."
      collapsible
      storageKey="port.luxury"
      defaultCollapsed={!anyOwned}
    >
      {items.map((item) => {
        const owned = ownedLine(item);
        if (owned && !item.soldHere) {
          return <Row key={item.key} emoji={ICONS[item.key] ?? '💎'} title={item.name} detail={`✓ ${owned}`} pillTone="purple" />;
        }
        return (
          <View key={item.key}>
            {item.key === 'forged_credentials' && !owned && targets.length > 1 ? (
              <View style={styles.pickerRow}>
                {targets.map((t) => (
                  <TouchableOpacity
                    key={t.portId}
                    style={[styles.chip, chosenTarget === t.portId && styles.chipOn]}
                    onPress={() => setForgeTarget(t.portId)}
                  >
                    <Text style={[styles.chipText, chosenTarget === t.portId && styles.chipTextOn]}>
                      {t.name} · S{t.sectorNumber}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            ) : null}
            {item.key === 'module_slot' && !owned && modules.length > 1 ? (
              <View style={styles.pickerRow}>
                {modules.map((m) => (
                  <TouchableOpacity
                    key={m.key}
                    style={[styles.chip, chosenModule === m.key && styles.chipOn]}
                    onPress={() => setModuleChoice(m.key)}
                  >
                    <Text style={[styles.chipText, chosenModule === m.key && styles.chipTextOn]}>{m.name}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            ) : null}
            <Row
              emoji={ICONS[item.key] ?? '💎'}
              title={item.name}
              detail={[owned ? `✓ ${owned}` : '', item.description, item.denial ? `⚠️ ${item.denial}` : ''].filter(Boolean).join(' · ')}
              value={cr(item.price)}
              action={{ label: busy === item.key ? 'Working…' : 'Buy', onPress: () => buy(item), disabled: !!busy || !item.canBuy }}
            />
          </View>
        );
      })}
    </Panel>
  );
};

const styles = StyleSheet.create({
  pickerRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: SPACING.SM, marginBottom: 2 },
  chip: {
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    borderRadius: RADIUS.PILL,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  chipOn: { backgroundColor: COLORS.SURFACE_RAISED, borderColor: COLORS.PURPLE },
  chipText: { ...TEXT.DIM, fontSize: 12 },
  chipTextOn: { color: COLORS.TEXT_PRIMARY, fontWeight: '700' },
});
