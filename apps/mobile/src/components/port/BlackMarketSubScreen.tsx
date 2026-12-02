import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { blackMarketMaxBuyUnits } from '@bbs/domain';
import { blackmarketBuy, blackmarketCargo, blackmarketSell, shipCloakDevices } from '../../../services/actions';
import { HelpTip } from '../help/HelpTip';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { usePort } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Panel, Row, StatusBanner, SubScreen } from '../ui';
import { LayoutPanels } from '../../contexts/UiLayoutContext';

interface BlackMarketSubScreenProps {
  onBack: () => void;
}

// Display copy only. Price and per-purchase cap come from the server quote
// (trade.port contraband rows) — market-priced since 2026-09-22, so a
// client-side price table would be wrong at every port.
const CONTRABAND_CATALOG = [
  {
    id: 'stolen_equipment',
    name: 'Stolen Equipment',
    commodity: 'equipment',
    icon: '⚙️',
    description: 'Hijacked cargo — high demand, identifiable at Fed checkpoints',
    riskLevel: 'medium',
  },
  {
    id: 'illicit_organics',
    name: 'Embargoed Organics',
    commodity: 'organics',
    icon: '🧪',
    description: 'Embargoed biotech crops — restricted in Federation core space',
    riskLevel: 'low',
  },
  {
    id: 'black_tech',
    name: 'Black Tech',
    commodity: 'equipment',
    icon: '🔮',
    description: 'Experimental tech from unknown origins — extremely hot cargo',
    riskLevel: 'high',
  },
];

const RISK_COLORS: Record<string, string> = {
  low: COLORS.TEAL,
  medium: COLORS.GOLD,
  high: COLORS.RED,
};

const RISK_LABELS: Record<string, string> = {
  low: '🟢 Low Risk',
  medium: '🟡 Medium Risk',
  high: '🔴 High Risk',
};

// Mirrors backend BLACK_MARKET_CONSUMABLES (keep in sync with blackmarket/buyV1.ts)
const CONSUMABLES_CATALOG = [
  {
    id: 'goods_cloaking_device',
    name: 'Goods Cloaking Device',
    icon: '🫥',
    pricePerUnit: 750,
    maxPerPurchase: 10,
    description: 'Single-use device that masks contraband from scanners. Reduces detection chance from 75% to 25%.',
  },
  {
    id: 'ship_cloaking_device',
    name: 'Ship Cloaking Device',
    icon: '👻',
    pricePerUnit: 2500,
    maxPerPurchase: 5,
    description: 'Single-use cloak that hides your ship from sector scans for 2 hours. Any action breaks it. StarNav 4+ sees through it.',
  },
] as const;

type ConsumableRow = {
  id: string;
  name: string;
  icon: string;
  pricePerUnit: number;
  maxPerPurchase: number;
  description: string;
};

/** − n + Max · Buy — the one quantity + buy control every black-market row uses. */
const QtyBuy: React.FC<{
  qty: number;
  max: number;
  onDelta: (d: number) => void;
  onMax: () => void;
  maxDisabled?: boolean;
  label: string;
  disabled: boolean;
  busy: boolean;
  onBuy: () => void;
}> = ({ qty, max, onDelta, onMax, maxDisabled, label, disabled, busy, onBuy }) => (
  <View style={styles.buyRow}>
    <TouchableOpacity style={styles.qtyBtn} onPress={() => onDelta(-1)} disabled={qty <= 1}>
      <Text style={styles.qtyBtnText}>−</Text>
    </TouchableOpacity>
    <Text style={styles.qtyValue}>{qty}</Text>
    <TouchableOpacity style={styles.qtyBtn} onPress={() => onDelta(1)} disabled={qty >= max}>
      <Text style={styles.qtyBtnText}>+</Text>
    </TouchableOpacity>
    <TouchableOpacity style={styles.maxBtn} onPress={onMax} disabled={maxDisabled}>
      <Text style={styles.maxBtnText}>Max</Text>
    </TouchableOpacity>
    <TouchableOpacity style={[styles.buyBtn, (disabled || busy) && styles.buyBtnDisabled]} onPress={onBuy} disabled={disabled} accessibilityRole="button">
      {busy ? <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} /> : <Text style={styles.buyBtnText}>{label}</Text>}
    </TouchableOpacity>
  </View>
);

export const BlackMarketSubScreen: React.FC<BlackMarketSubScreenProps> = ({ onBack }) => {
  const { currentPort } = usePort();
  const { playerProfile: profile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [quantities, setQuantities] = useState<Record<string, number>>(
    Object.fromEntries([
      ...CONTRABAND_CATALOG.map(i => [i.id, 1] as [string, number]),
      ...CONSUMABLES_CATALOG.map(i => [i.id, 1] as [string, number]),
    ])
  );
  const [processing, setProcessing] = useState<string | null>(null);
  // Contraband aboard — the fence's sell-side inventory (v2.1.1: the fence
  // finally BUYS; before this the only sell path players were pointed at
  // didn't exist).
  const [contrabandLots, setContrabandLots] = useState<Array<{ key: string; units: number }>>([]);
  const [sellQuantities, setSellQuantities] = useState<Record<string, number>>({});
  // §3 quote for this sector — real fence prices on the sell cards.
  const [sellQuote, setSellQuote] = useState<{
    rows: Array<{ key: string; name: string; unitPrice: number; buyUnitPrice?: number | null; maxUnitsPerTxn?: number }>;
  } | null>(null);
  // #587 — free holds + volumes so Max fills up to affordable / txn / space.
  const [freeHolds, setFreeHolds] = useState(0);
  const [cargoVolumes, setCargoVolumes] = useState<Record<string, number>>({});
  // Buy cards = display copy + the server's price and cap for THIS port.
  // No quote yet (or no fence here) → price null and the card can't buy.
  const buyCatalog = useMemo(
    () =>
      CONTRABAND_CATALOG.map((item) => {
        const quoted = sellQuote?.rows?.find((r) => r.key === item.id);
        return {
          ...item,
          pricePerUnit: quoted?.buyUnitPrice ?? null,
          maxUnits: quoted?.maxUnitsPerTxn ?? 0,
          volumePerUnit: cargoVolumes[item.id] ?? (item.commodity === 'equipment' ? 2 : 1),
        };
      }),
    [sellQuote, cargoVolumes]
  );

  const loadContraband = useCallback(async () => {
    const response = await blackmarketCargo(currentPort?.id ? { portId: currentPort.id } : undefined);
    if (response.ok) {
      const lots = response.data?.lots ?? [];
      setContrabandLots(lots);
      setSellQuote(response.data?.quote ?? null);
      setFreeHolds(response.data?.shipHolds?.free ?? 0);
      setCargoVolumes(response.data?.cargoVolumes ?? {});
      // Default each lot's sell quantity to "all of it".
      setSellQuantities(Object.fromEntries(lots.map((l: { key: string; units: number }) => [l.key, l.units])));
    }
  }, [currentPort?.id]);

  useEffect(() => { loadContraband(); }, [loadContraband]);

  // #381 cloak duration tiers (8h / 24h) — names, hours and prices from the
  // server items catalog, with the count aboard. Base device keeps its card above.
  const [cloakTiers, setCloakTiers] = useState<Array<{ key: string; name: string; hours: number; price: number; owned: number }>>([]);
  const loadCloakTiers = useCallback(async () => {
    const r = await shipCloakDevices();
    if (r.ok) setCloakTiers(r.data.devices);
  }, []);
  useEffect(() => { loadCloakTiers(); }, [loadCloakTiers]);
  const consumables: ConsumableRow[] = useMemo(
    () => [
      ...CONSUMABLES_CATALOG,
      ...cloakTiers
        .filter((t) => t.key !== 'ship_cloaking_device')
        .map((t) => ({
          id: t.key,
          name: t.name,
          icon: '👻',
          pricePerUnit: t.price,
          maxPerPurchase: 5,
          description: `Single-use ship cloak that hides you from sector scans for ${t.hours} hours. Any action breaks it. StarNav 4+ still sees through it.`,
        })),
    ],
    [cloakTiers]
  );

  const credits = profile?.credits || 0;
  const goodsCloakingDevices = (profile as any)?.goodsCloakingDevices || 0;
  const shipCloakingDevices = (profile as any)?.inventory?.shipCloakingDevices || 0;

  const setQty = (id: string, delta: number, max: number) => {
    setQuantities(prev => ({
      ...prev,
      [id]: Math.max(1, Math.min(max, (prev[id] || 1) + delta)),
    }));
  };

  const setMaxQty = (id: string, pricePerUnit: number, maxUnits: number, volumePerUnit = 1) => {
    // #587 — one Max: min(credits, free holds, catalog txn cap). No floor of 1.
    const max = blackMarketMaxBuyUnits({
      credits,
      unitPrice: pricePerUnit,
      freeHolds,
      volumePerUnit,
      maxUnitsPerTxn: maxUnits,
    });
    if (max < 1) return;
    setQuantities(prev => ({ ...prev, [id]: max }));
  };

  const handleBuy = async (item: typeof buyCatalog[number]) => {
    if (item.pricePerUnit === null) {
      toast.error('Unavailable', 'No fence is quoting this item here right now');
      return;
    }
    const unitPrice = item.pricePerUnit;
    if (!currentPort?.id) {
      toast.error('Error', 'Port information not available');
      return;
    }

    const qty = quantities[item.id] || 1;
    const cost = qty * unitPrice;
    const cargoNote = item.commodity === 'equipment' ? ` (uses ${qty * 2} cargo holds)` : ` (uses ${qty} cargo holds)`;

    confirm({
      title: `${item.icon} ${item.name}`,
      message: `Buy ${qty} unit${qty > 1 ? 's' : ''} for ${cost.toLocaleString()} cr?${cargoNote} ${RISK_LABELS[item.riskLevel]} in Federation space. Contraband — selling in Fed space carries detection risk.`,
      confirmText: 'Buy',
      onConfirm: async () => {
        setProcessing(item.id);
        try {
          const response = await blackmarketBuy({
            portId: currentPort.id,
            itemId: item.id,
            units: qty,
          });

          if (response.ok) {
            await Promise.all([refreshProfile(), loadContraband()]);
            toast.success(
              'Deal Done',
              response.data?.message || `Acquired ${qty} units of ${item.name}`
            );
            setQuantities(prev => ({ ...prev, [item.id]: 1 }));
          } else {
            toast.error('Transaction Failed', response.message || 'Unable to complete purchase.');
          }
        } catch (err) {
          toast.error('Transaction Failed', 'Something went wrong. Try again.');
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  const handleSell = (lot: { key: string; units: number }) => {
    const catalogItem = CONTRABAND_CATALOG.find(i => i.id === lot.key);
    const name = catalogItem?.name ?? lot.key.replace(/_/g, ' ');
    const qty = Math.min(sellQuantities[lot.key] || 1, lot.units);
    const quotedUnit = sellQuote?.rows?.find(r => r.key === lot.key)?.unitPrice ?? 0;

    confirm({
      title: `${catalogItem?.icon ?? '📦'} Fence ${name}`,
      message: `Fence ${qty} unit${qty > 1 ? 's' : ''}${quotedUnit > 0 ? ` for ≈${(qty * quotedUnit).toLocaleString()} cr` : ''}? Flat rate, no questions asked — the fence pays on the spot. (1 turn)`,
      confirmText: 'Fence',
      onConfirm: async () => {
        setProcessing(`sell:${lot.key}`);
        try {
          const response = await blackmarketSell({ itemId: lot.key, units: qty });
          if (response.ok) {
            await Promise.all([refreshProfile(), loadContraband()]);
            toast.success(
              'Goods Fenced',
              `${qty} unit${qty > 1 ? 's' : ''} moved for ${Number(response.data?.proceeds ?? 0).toLocaleString()} cr (${Number(response.data?.unitPrice ?? 0).toLocaleString()} cr/unit)${Number(response.data?.boostBonus ?? 0) > 0 ? ` — incl. +${Number(response.data.boostBonus).toLocaleString()} cr Credit Booster` : ''}.`
            );
          } else {
            toast.error('No Deal', response.message || 'The fence declined.');
          }
        } catch (err) {
          toast.error('No Deal', 'Something went wrong. Try again.');
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  const buyConsumable = (item: ConsumableRow, qty: number) => {
    if (!currentPort?.id) { toast.error('Error', 'Port information not available'); return; }
    const total = qty * item.pricePerUnit;
    confirm({
      title: item.name,
      message: 'Buy ' + qty + 'x for ' + total.toLocaleString() + ' cr?',
      confirmText: 'Buy',
      onConfirm: async () => {
        setProcessing(item.id);
        try {
          const response = await blackmarketBuy({
            portId: currentPort.id,
            itemId: item.id,
            units: qty,
          });
          if (response.ok) {
            await Promise.all([refreshProfile(), loadCloakTiers()]);
            toast.success('Acquired', response.data?.message || (qty + 'x ' + item.name + ' added to inventory'));
            setQuantities(prev => ({ ...prev, [item.id]: 1 }));
          } else {
            toast.error('Failed', response.message || 'Purchase failed.');
          }
        } catch { toast.error('Error', 'Something went wrong.'); }
        finally { setProcessing(null); }
      },
    });
  };

  return (
    <SubScreen
      title={currentPort?.name || 'Black Market'}
      emoji="🕴️"
      subtitle="Underground Exchange · no questions asked, nothing in the official ledgers"
      value={`${credits.toLocaleString()} cr`}
      headerRight={<HelpTip term="Contraband & Customs" />}
      onBack={onBack}
      backLabel="Port"
    >
      {/* #1230 NPE-1 Phase 2: the risk right where it applies */}
      <StatusBanner
        accent="danger"
        emoji="⚠️"
        title="Know the risks"
        detail="Selling contraband in Federation space risks a customs scan at the point of sale — 1% (Pirate space) to 22% (Fed Core), by region. Caught = cargo confiscated, no refund."
      />

      {/* The three Panels render THROUGH the player's `dock` layout (3.0 E8, #514). */}
      <LayoutPanels tab="dock" renderers={{
        'port.blackMarket.goods': () => (
      <Panel title="Available Goods" emoji="📦" accent="danger" value={`${buyCatalog.length}`} collapsible storageKey="port.blackMarket.goods">
        {buyCatalog.map((item) => {
          const qty = quantities[item.id] || 1;
          const priced = item.pricePerUnit !== null;
          const cost = qty * (item.pricePerUnit ?? 0);
          const canAfford = priced && credits >= cost;
          return (
            <View key={item.id} style={styles.item}>
              <Row
                emoji={item.icon}
                title={item.name}
                detail={`${item.description}\n${priced ? `${item.pricePerUnit!.toLocaleString()} cr/unit · max ${item.maxUnits}` : 'No fence quoting this here'}`}
                value={<Text style={[styles.risk, { color: RISK_COLORS[item.riskLevel], borderColor: RISK_COLORS[item.riskLevel] }]}>{item.riskLevel.toUpperCase()}</Text>}
              />
              <QtyBuy
                qty={qty}
                max={item.maxUnits}
                onDelta={(d) => setQty(item.id, d, item.maxUnits)}
                onMax={() => setMaxQty(item.id, item.pricePerUnit ?? 0, item.maxUnits, item.volumePerUnit)}
                maxDisabled={
                  !priced ||
                  blackMarketMaxBuyUnits({
                    credits,
                    unitPrice: item.pricePerUnit ?? 0,
                    freeHolds,
                    volumePerUnit: item.volumePerUnit,
                    maxUnitsPerTxn: item.maxUnits,
                  }) < 1
                }
                label={canAfford ? `Buy — ${cost.toLocaleString()} cr` : 'Insufficient Credits'}
                disabled={!canAfford || !!processing}
                busy={processing === item.id}
                onBuy={() => handleBuy(item)}
              />
            </View>
          );
        })}
      </Panel>
        ),
        /* Fence sell-side — contraband aboard (v2.1.1). Trading screens
           exclude contraband entirely (v2.0.7: fence-only), so this Panel is
           THE place hot cargo turns into credits. */
        'port.blackMarket.fence': () => contrabandLots.length > 0 ? (
        <Panel
          title="Fence Your Contraband"
          emoji="🕴️"
          accent="economy"
          value={`${contrabandLots.reduce((n, l) => n + l.units, 0)} aboard`}
          subtitle="The fence pays a flat rate on the spot — no customs scan, no questions."
          collapsible
          storageKey="port.blackMarket.fence"
        >
          {contrabandLots.map((lot) => {
            const catalogItem = CONTRABAND_CATALOG.find(i => i.id === lot.key);
            const name = catalogItem?.name ?? lot.key.replace(/_/g, ' ');
            const qty = Math.min(sellQuantities[lot.key] || 1, lot.units);
            const quotedUnit = sellQuote?.rows?.find(r => r.key === lot.key)?.unitPrice ?? 0;
            return (
              <View key={`sell:${lot.key}`} style={styles.item}>
                <Row
                  emoji={catalogItem?.icon ?? '📦'}
                  title={name}
                  detail={`${lot.units} unit${lot.units > 1 ? 's' : ''} aboard${quotedUnit > 0 ? ` · fence pays ≈${quotedUnit.toLocaleString()} cr/unit` : ''}`}
                />
                <QtyBuy
                  qty={qty}
                  max={lot.units}
                  onDelta={(d) => setSellQuantities(prev => ({ ...prev, [lot.key]: Math.max(1, Math.min(lot.units, qty + d)) }))}
                  onMax={() => setSellQuantities(prev => ({ ...prev, [lot.key]: lot.units }))}
                  label={quotedUnit > 0 ? `Fence ${qty} — ≈${(qty * quotedUnit).toLocaleString()} cr` : `Fence ${qty}`}
                  disabled={!!processing}
                  busy={processing === `sell:${lot.key}`}
                  onBuy={() => handleSell(lot)}
                />
              </View>
            );
          })}
        </Panel>
      ) : null,
        'port.blackMarket.cloaks': () => (
      <Panel
        title="Counter-Detection Tools"
        emoji="🫥"
        value={`${consumables.length}`}
        subtitle="Cloaks cut the chance a Federation PATROL detects contraband as you TRAVEL (≈75% → ≈25% per scan); one device per scan. They do NOT affect the sale-time customs scan. Stacks with Stealth Hull Plating."
        collapsible
        storageKey="port.blackMarket.cloaks"
      >
        {consumables.map((item) => {
          const qty = quantities[item.id] || 1;
          const cost = qty * item.pricePerUnit;
          const canAfford = credits >= cost;
          const owned = item.id === 'goods_cloaking_device' ? goodsCloakingDevices
            : item.id === 'ship_cloaking_device' ? shipCloakingDevices
            : cloakTiers.find((t) => t.key === item.id)?.owned ?? 0;
          return (
            <View key={item.id} style={styles.item}>
              <Row
                emoji={item.icon}
                title={item.name}
                detail={`${item.description}\n${item.pricePerUnit} cr/unit · max ${item.maxPerPurchase} per buy`}
                value={`owned ${owned}`}
              />
              <QtyBuy
                qty={qty}
                max={item.maxPerPurchase}
                onDelta={(d) => setQty(item.id, d, item.maxPerPurchase)}
                onMax={() => setMaxQty(item.id, item.pricePerUnit, item.maxPerPurchase, 1)}
                maxDisabled={
                  blackMarketMaxBuyUnits({
                    credits,
                    unitPrice: item.pricePerUnit,
                    freeHolds: Number.MAX_SAFE_INTEGER,
                    volumePerUnit: 1,
                    maxUnitsPerTxn: item.maxPerPurchase,
                  }) < 1
                }
                label={canAfford ? 'Buy — ' + cost.toLocaleString() + ' cr' : 'Insufficient Credits'}
                disabled={!canAfford || !!processing}
                busy={processing === item.id}
                onBuy={() => buyConsumable(item, qty)}
              />
            </View>
          );
        })}
      </Panel>
        ),
      }} />

      <Text style={styles.footerText}>"The stars don't care what's in your hold. Some ports do."</Text>
    </SubScreen>
  );
};

const styles = StyleSheet.create({
  item: { paddingBottom: SPACING.SM, marginBottom: SPACING.XS, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  risk: { fontSize: 10, fontWeight: '700', borderWidth: 1, borderRadius: RADIUS.SM, paddingHorizontal: 6, paddingVertical: 3, marginLeft: SPACING.SM },
  buyRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: SPACING.XS },
  qtyBtn: { width: 30, height: 30, backgroundColor: COLORS.BACKGROUND, borderRadius: RADIUS.SM, alignItems: 'center', justifyContent: 'center' },
  qtyBtnText: { fontSize: 16, color: COLORS.TEAL, lineHeight: 20 },
  qtyValue: { ...TEXT.ROW_TITLE, fontSize: 15, minWidth: 24, textAlign: 'center' },
  maxBtn: { paddingHorizontal: 8, paddingVertical: 6, borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.BORDER },
  maxBtnText: { fontSize: 11, fontWeight: '700', color: COLORS.TEXT_SECONDARY },
  buyBtn: { flex: 1, backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingVertical: 8, paddingHorizontal: 8, alignItems: 'center' },
  buyBtnDisabled: { opacity: 0.4 },
  buyBtnText: { ...TEXT.BUTTON, fontSize: 12 },
  footerText: { ...TEXT.DIM, fontStyle: 'italic', textAlign: 'center', marginBottom: SPACING.XL },
});
