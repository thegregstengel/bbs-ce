import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { jettisonWorkers } from '../../../services/actions';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, SPACING, TEXT } from '../../theme';
import { EmptyState, Panel, PanelSection, Row } from '../ui';
import { ActionButton, Hint, QtyStepper } from './controls';

/**
 * Hold panel — registry key `ship.hold` (3.0 E3, #509).
 *
 * Header value = cargo used / holds. Body: the cargo lots (grouped by
 * commodity, per-lot expand kept), the Personnel section — with Jettison
 * Workers (#981) as a row action HERE, moved off the Bridge — and the
 * Tactical Equipment carried aboard (deployed from the Bridge tab).
 */
export interface HoldPanelProps {
  ship: any;
  cargo: any[] | null | undefined;
  cargoUsed: number | null | undefined;
  cargoCapacity: number | null | undefined;
  inventory: any;
  onChanged: () => Promise<void> | void;
}

const COMMODITY_ICONS: Record<string, string> = {
  organics: '🌿', equipment: '⚙️', fuel: '⛽', luxury: '💎', medicine: '💊', technology: '🔬',
};

export const HoldPanel: React.FC<HoldPanelProps> = ({ ship, cargo, cargoUsed, cargoCapacity, inventory, onChanged }) => {
  const { toast, confirm } = useToast();
  const [expandedCargo, setExpandedCargo] = useState<Set<string>>(new Set());
  const [jettisonQty, setJettisonQty] = useState(1); // #981 — jettison workers
  const [jettisoning, setJettisoning] = useState(false);
  const [jettisonOpen, setJettisonOpen] = useState(false);

  const workers = inventory?.workers || 0;
  const fighters = inventory?.fighters || 0;
  const beacons = inventory?.beacons || 0;
  const mines = inventory?.mines || 0;
  const limpets = inventory?.limpets || 0;
  const maxHolds = (ship.baseStats?.holds || 0) + (ship.upgrades?.holds || 0);

  // Jettison Mining Workers to shift alignment toward pirate (#981; factions
  // §2 deed — items.jettisonWorkers). The per-worker delta is server config,
  // so the confirm stays qualitative and the toast quotes what was APPLIED.
  const handleJettisonWorkers = (quantity: number) => {
    const qty = Math.max(1, Math.floor(quantity));
    confirm({
      title: 'Jettison Workers',
      message: `Vent ${qty} Mining Worker${qty === 1 ? '' : 's'} into space? Each one shifts your alignment toward Pirate. The workers are lost, and an active cloak drops.`,
      confirmText: 'Jettison',
      onConfirm: async () => {
        setJettisoning(true);
        try {
          const res = await jettisonWorkers({ quantity: qty });
          if (res.ok) {
            const { alignmentDelta, alignment, jettisoned } = res.data ?? {};
            const shift =
              alignmentDelta === 0
                ? 'Alignment is already at the Pirate floor.'
                : `Alignment ${alignmentDelta > 0 ? '+' : ''}${alignmentDelta} → ${alignment}.`;
            toast.success(`${jettisoned} Worker${jettisoned === 1 ? '' : 's'} Jettisoned`, shift);
            setJettisonQty(1);
            setJettisonOpen(false);
            await onChanged();
          } else {
            toast.error('Error', res.message || 'Failed to jettison workers');
          }
        } catch (err: any) {
          toast.error('Error', err?.message || 'Failed to jettison workers');
        }
        setJettisoning(false);
      },
    });
  };

  const renderCargo = () => {
    if (!cargo || cargo.length === 0) return <EmptyState text="Hold is empty" />;
    // Group lots by commodity key (commodity + contraband flag)
    const groups: Record<string, any[]> = {};
    for (const lot of cargo) {
      const key = `${lot.commodity}__${lot.contraband ? '1' : '0'}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(lot);
    }
    return Object.entries(groups).map(([key, lots]) => {
      const first = lots[0];
      const isContraband = !!first.contraband;
      const icon = COMMODITY_ICONS[first.commodity] || '📦';
      const name = isContraband ? (first.contrabandName || first.commodity) : first.commodity.charAt(0).toUpperCase() + first.commodity.slice(1);
      const totalUnits = lots.reduce((sum: number, l: any) => sum + l.units, 0);
      const totalCost = lots.reduce((sum: number, l: any) => sum + (l.purchasePrice || 0) * l.units, 0);
      const avgCost = totalUnits > 0 ? Math.round(totalCost / totalUnits) : 0;
      const isExpanded = expandedCargo.has(key);
      const multiLot = lots.length > 1;
      // Contraband first (sells first), then cheapest within each group
      const sortedLots = [...lots].sort((a: any, b: any) => {
        if (!!a.contraband !== !!b.contraband) return a.contraband ? -1 : 1;
        return (a.purchasePrice || 0) - (b.purchasePrice || 0);
      });
      return (
        <View key={key}>
          <Row
            emoji={icon}
            title={`${name}${isContraband ? ' 🔴' : ''}`}
            detail={isContraband ? 'Contraband' : undefined}
            value={
              <View style={styles.lotRight}>
                <Text style={styles.lotUnits}>{totalUnits} units</Text>
                {avgCost > 0 && <Text style={styles.lotAvg}>avg {avgCost.toLocaleString()} cr</Text>}
                {multiLot && <Text style={styles.lotChevron}>{isExpanded ? '▾' : '▸'}</Text>}
              </View>
            }
            onPress={
              multiLot
                ? () =>
                    setExpandedCargo((prev) => {
                      const next = new Set(prev);
                      next.has(key) ? next.delete(key) : next.add(key);
                      return next;
                    })
                : undefined
            }
          />
          {isExpanded &&
            sortedLots.map((lot: any, i: number) => (
              <Text key={lot.id || i} style={[styles.subLot, lot.contraband && styles.subLotContraband]}>
                └ {lot.units} units @ {(lot.purchasePrice || 0).toLocaleString()} cr/unit{lot.contraband ? '  🔴 contraband — sells first' : ''}
              </Text>
            ))}
        </View>
      );
    });
  };

  return (
    <Panel title="Hold" emoji="📦" value={`${cargoUsed ?? 0} / ${cargoCapacity ?? ship.stats.holds}`} subtitle={`max ${maxHolds} holds`} accent="info" collapsible storageKey="ship.hold">
      {renderCargo()}

      {(fighters > 0 || workers > 0) && (
        <>
          <PanelSection title="👥 Personnel · deploy at a planet you own" />
          {fighters > 0 && <Row emoji="⚔️" title="Security Personnel" value={`${fighters} fighters`} />}
          {workers > 0 && (
            <>
              <Row
                emoji="⛏️"
                title="Mining Workers"
                value={`${workers} workers`}
                action={{ label: jettisonOpen ? 'Cancel' : '☠️ Jettison', tone: jettisonOpen ? 'ghost' : 'danger', onPress: () => setJettisonOpen((v) => !v) }}
              />
              {jettisonOpen && (
                <View style={styles.jettison}>
                  <Hint>Vent Mining Workers into space to shift your alignment toward Pirate — each worker is a deed.</Hint>
                  <QtyStepper value={jettisonQty} max={workers} onChange={setJettisonQty} />
                  <ActionButton
                    label={jettisoning ? 'Jettisoning…' : `Jettison ${jettisonQty} Worker${jettisonQty === 1 ? '' : 's'}`}
                    tone="danger"
                    onPress={() => handleJettisonWorkers(jettisonQty)}
                    disabled={jettisoning}
                  />
                </View>
              )}
            </>
          )}
        </>
      )}

      {/* Tactical equipment inventory — deployables carried aboard (v1
          buy-then-carry restored): bought at starport Supply, deployed
          from the Bridge tab. */}
      {(beacons > 0 || mines > 0 || limpets > 0) && (
        <>
          <PanelSection title="🧰 Tactical Equipment · deploy from the Bridge tab" />
          {beacons > 0 && <Row emoji="📡" title="Navigation Beacons" value={`${beacons} aboard`} />}
          {mines > 0 && <Row emoji="💣" title="Proximity Mines" value={`${mines} aboard`} />}
          {limpets > 0 && <Row emoji="🛰️" title="Limpet Trackers" value={`${limpets} aboard`} />}
        </>
      )}
    </Panel>
  );
};

const styles = StyleSheet.create({
  lotRight: { alignItems: 'flex-end', marginLeft: SPACING.SM },
  lotUnits: { ...TEXT.ROW_TITLE, color: COLORS.TEXT_SECONDARY },
  lotAvg: { color: COLORS.TEAL, fontSize: 11 },
  lotChevron: { color: COLORS.TEXT_SECONDARY, fontSize: 11, marginTop: 1 },
  subLot: { ...TEXT.DIM, paddingLeft: 34, paddingVertical: 3 },
  subLotContraband: { color: COLORS.RED },
  jettison: { paddingLeft: 34, paddingBottom: SPACING.SM },
});
