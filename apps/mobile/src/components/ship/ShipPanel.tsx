import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { activateEventItem, equipEventItem, repairShip } from '../../../services/actions';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, SPACING, TEXT } from '../../theme';
import { Panel, PanelSection, Row } from '../ui';
import { ActionButton, Hint } from './controls';

/**
 * Ship panel — registry key `ship.ship` (3.0 E3, #509).
 *
 * Header: name / class · value = status (⚠️ DISABLED or ✅). Body: the
 * repair action when disabled, the hull's Special Ability, and the Special
 * Items inventory (#1117 / #1111): active boosters, consumables, equipped
 * modules & hulls, cosmetics. Every action calls the same seam procedure
 * it did on the old Stats tab and asks the screen to reload via `onChanged`.
 */
export interface ShipPanelProps {
  ship: any;
  eventItems: any[];
  cosmetics: any[];
  boosters: { xp: any; credit: any } | null;
  equipSlots: { used: number; max: number };
  onChanged: () => Promise<void> | void;
}

const rarityColor = (rarity: string): string => {
  switch (rarity) {
    case 'legendary': return COLORS.GOLD;
    case 'rare': return COLORS.PURPLE;
    case 'uncommon': return COLORS.TEAL;
    default: return COLORS.TEXT_SECONDARY;
  }
};

// #1111 — human-readable summary of a permanent item's equip stat bonuses.
const formatStatBonuses = (b: any): string => {
  if (!b) return '';
  const parts: string[] = [];
  if (b.attackPct) parts.push(`+${Math.round(b.attackPct * 100)}% attack`);
  if (b.defensePct) parts.push(`+${Math.round(b.defensePct * 100)}% defense`);
  if (b.fighters) parts.push(`+${b.fighters} fighters`);
  if (b.shields) parts.push(`+${b.shields} shields`);
  if (b.torps) parts.push(`+${b.torps} torps`);
  if (b.holds) parts.push(`+${b.holds} holds`);
  return parts.join(' · ');
};

const formatRemaining = (expiresAt: number | null, now: number) => {
  if (expiresAt == null) return '';
  const ms = expiresAt - now;
  if (ms <= 0) return 'expired';
  const mins = Math.floor(ms / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m left` : `${m}m left`;
};

export const ShipPanel: React.FC<ShipPanelProps> = ({ ship, eventItems, cosmetics, boosters, equipSlots, onChanged }) => {
  const { toast } = useToast();
  const [repairing, setRepairing] = useState(false);
  const [activatingItemId, setActivatingItemId] = useState<string | null>(null);
  const [equippingItemId, setEquippingItemId] = useState<string | null>(null);

  const disabled = ship.status === 'DISABLED';

  const handleRepair = async () => {
    setRepairing(true);
    try {
      const response = await repairShip({ repairType: 'field_kit' });
      if (response.ok) {
        let message = 'Ship repaired successfully!';
        if (response.data?.usedBank && response.data?.bankFee > 0) {
          message += `\n\nCost: ${response.data.cost.toLocaleString()} credits`;
          message += `\nBank fee: ${response.data.bankFee.toLocaleString()} credits (10%)`;
          message += `\nTotal: ${response.data.totalCost.toLocaleString()} credits`;
        } else if (response.data?.cost) {
          message += `\n\nCost: ${response.data.cost.toLocaleString()} credits`;
        }
        toast.success('Repair Complete', message);
        void onChanged();
      } else {
        toast.error('Repair Failed', response.message || 'Unable to repair ship.');
      }
    } catch (err) {
      console.error('Repair error:', err);
      toast.error('Repair Failed', 'Unable to repair ship. Try again later.');
    } finally {
      setRepairing(false);
    }
  };

  // Consume an activatable event item (#1117) → eventsActivateItem, then refresh.
  const handleActivateItem = async (itemId: string, itemName: string) => {
    try {
      setActivatingItemId(itemId);
      const response = await activateEventItem({ itemId });
      if (response.ok) {
        toast.success(`${itemName} Activated`, response.data?.effect || 'Item activated!');
        await onChanged();
      } else {
        toast.error('Activation Failed', response.message || `Unable to activate ${itemName}`);
      }
    } catch (err) {
      console.error('Error activating item:', err);
      toast.error('Activation Failed', `Unable to activate ${itemName}`);
    } finally {
      setActivatingItemId(null);
    }
  };

  // Equip / unequip a permanent event item (#1111) → eventsEquipItem, then refresh.
  const handleEquipItem = async (itemId: string, itemName: string, equip: boolean) => {
    try {
      setEquippingItemId(itemId);
      const response = await equipEventItem({ itemId, equip });
      if (response.ok) {
        toast.success(equip ? `${itemName} Equipped` : `${itemName} Unequipped`, equip ? 'Stat bonuses are now active.' : 'Stat bonuses removed.');
        await onChanged();
      } else {
        toast.error(equip ? 'Equip Failed' : 'Unequip Failed', response.message || `Unable to update ${itemName}`);
      }
    } catch (err) {
      console.error('Error equipping item:', err);
      toast.error(equip ? 'Equip Failed' : 'Unequip Failed', `Unable to update ${itemName}`);
    } finally {
      setEquippingItemId(null);
    }
  };

  // Special items (#1117): boosters, consumables, permanents, cosmetics.
  const now = Date.now();
  const activeBoosters = boosters
    ? (['xp', 'credit'] as const)
        .map((stat) => ({ stat, b: (boosters as any)[stat] }))
        .filter(({ b }) => b && (b.expiresAt == null || b.expiresAt > now))
    : [];
  const consumables = eventItems.filter((i: any) => i.tier === 'consumable');
  const permanents = eventItems.filter((i: any) => i.tier === 'permanent');
  const hasItems = eventItems.length > 0 || cosmetics.length > 0 || activeBoosters.length > 0;

  const renderPermanent = (item: any) => {
    const bonusText = formatStatBonuses(item.statBonuses);
    const slotsFull = equipSlots.used >= equipSlots.max;
    const canEquip = item.quantity > 0 && !item.equipped && !slotsFull;
    const busy = equippingItemId === item.id;
    return (
      <View key={item.id} style={styles.item}>
        <Row
          title={`${item.name}${item.quantity > 1 ? ` ×${item.quantity}` : ''}`}
          detail={item.description}
          value={<Text style={[styles.rarity, { color: rarityColor(item.rarity) }]}>{item.equipped ? 'EQUIPPED' : String(item.rarity || '').toUpperCase()}</Text>}
        />
        {bonusText ? <Hint tone="info">⚙️ {bonusText}</Hint> : null}
        {item.equipped ? (
          <ActionButton label={busy ? 'Updating...' : 'Unequip'} tone="danger" onPress={() => handleEquipItem(item.id, item.name, false)} disabled={busy} />
        ) : (
          <ActionButton
            label={busy ? 'Updating...' : slotsFull ? 'Slots Full' : 'Equip'}
            onPress={() => handleEquipItem(item.id, item.name, true)}
            disabled={!canEquip || busy}
          />
        )}
      </View>
    );
  };

  const renderConsumable = (item: any) => (
    <View key={item.id} style={styles.item}>
      <Row
        title={`${item.name}${item.quantity > 1 ? ` ×${item.quantity}` : ''}`}
        detail={item.description}
        value={<Text style={[styles.rarity, { color: rarityColor(item.rarity) }]}>{String(item.rarity || '').toUpperCase()}</Text>}
      />
      {item.activatable ? (
        <ActionButton
          label={activatingItemId === item.id ? 'Activating...' : 'Activate'}
          onPress={() => handleActivateItem(item.id, item.name)}
          disabled={activatingItemId === item.id}
        />
      ) : (
        <Hint>Collectible</Hint>
      )}
    </View>
  );

  return (
    <Panel
      title={ship.name}
      emoji="🚀"
      subtitle={`${ship.className} (Tier ${ship.tier})`}
      value={<Text style={[styles.status, disabled && styles.statusDisabled]}>{disabled ? '⚠️ DISABLED' : `✅ ${ship.status}`}</Text>}
      accent={disabled ? 'danger' : 'info'}
      collapsible
      storageKey="ship.ship"
    >
      {disabled && (
        <>
          <Hint tone="danger">Your ship was disabled in combat. Repair to restore functionality.</Hint>
          <ActionButton label={repairing ? 'Repairing...' : '🔧 Repair Ship (Field Kit)'} onPress={handleRepair} disabled={repairing} />
        </>
      )}

      {!!ship.special && (
        <>
          <PanelSection title="Special Ability" />
          <Text style={styles.special}>{ship.special}</Text>
        </>
      )}

      {hasItems && (
        <>
          <PanelSection title="🎁 Special Items" />
          {activeBoosters.length > 0 && (
            <>
              <Text style={styles.subhead}>Active Boosters</Text>
              {activeBoosters.map(({ stat, b }) => (
                <Row key={stat} title={`${stat === 'xp' ? '⭐ XP' : '💰 Credit'} +${b.pct}%`} value={formatRemaining(b.expiresAt, now)} />
              ))}
            </>
          )}
          {consumables.map(renderConsumable)}
          {permanents.length > 0 && (
            <Row title="Equipped Modules & Hulls" value={`${equipSlots.used}/${equipSlots.max} slots`} />
          )}
          {permanents.map(renderPermanent)}
          {cosmetics.length > 0 && (
            <>
              <Text style={styles.subhead}>Cosmetics</Text>
              {cosmetics.map((c: any) => (
                <Row key={c.id} title={c.name} value={<Text style={[styles.rarity, { color: rarityColor(c.rarity) }]}>{String(c.rarity || '').toUpperCase()}</Text>} />
              ))}
              <Hint>Equipping cosmetics is coming soon.</Hint>
            </>
          )}
        </>
      )}
    </Panel>
  );
};

const styles = StyleSheet.create({
  status: { ...TEXT.PANEL_VALUE },
  statusDisabled: { color: COLORS.RED },
  special: { ...TEXT.BODY, fontStyle: 'italic', marginTop: 2 },
  subhead: { ...TEXT.ROW_TITLE, marginTop: SPACING.SM },
  item: { paddingVertical: 2 },
  rarity: { fontSize: 10, fontWeight: '700', letterSpacing: 1, marginLeft: SPACING.SM },
});
