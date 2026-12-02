import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { portPurchaseSupplies } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { usePort, buildPricingBreakdown } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { HelpTip } from '../help/HelpTip';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Panel, Row, StatusBanner, SubScreen } from '../ui';

interface SuppliesSubScreenProps {
  onBack: () => void;
}

// Legacy-season fallbacks only — pg seasons ship the real season-config
// numbers on the port-services payload (PortContext.servicePricing).
const LEGACY_PROVISION_COST = 800;
const LEGACY_MAX_PER_PURCHASE = 5;

export const SuppliesSubScreen: React.FC<SuppliesSubScreenProps> = ({ onBack }) => {
  const { currentPort, reputationPricing, servicePricing } = usePort();
  const { playerProfile: profile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [quantity, setQuantity] = useState(1);
  const [processing, setProcessing] = useState(false);
  // pg rations provisions per cycle — seeded from the port payload, then
  // tracked from purchase responses so the cap stays honest between reloads.
  const [boughtThisCycle, setBoughtThisCycle] = useState<number | null>(null);

  const credits = profile?.credits || 0;
  const turnsRemaining = profile?.turnsRemaining || 0;
  const maxDaily = profile?.maxDaily || 250;
  const provisionCost = servicePricing?.provisionRate ?? LEGACY_PROVISION_COST;
  const maxPerCycle = servicePricing?.provisionMaxPerCycle ?? LEGACY_MAX_PER_PURCHASE;
  const isRationed = !!servicePricing; // pg: N per cycle; legacy: N per purchase
  const bought = boughtThisCycle ?? servicePricing?.provisionsBoughtThisCycle ?? 0;
  const rationLeft = isRationed ? Math.max(0, maxPerCycle - bought) : maxPerCycle;
  const headroom = Math.max(0, maxDaily - turnsRemaining);
  const maxBuyable = Math.min(rationLeft, headroom);
  // #369: provisions escalate within a cycle — the server ships the price of
  // each remaining turn; skip the ones bought since the payload loaded.
  const schedule = servicePricing?.provisionPrices
    ? servicePricing.provisionPrices.slice(Math.max(0, bought - (servicePricing.provisionsBoughtThisCycle ?? 0)))
    : null;
  const nextPrice = schedule ? (schedule[0] ?? 0) : provisionCost;
  const totalCost = schedule
    ? schedule.slice(0, quantity).reduce((a, b) => a + b, 0)
    : quantity * provisionCost;
  const growth = servicePricing?.provisionPriceGrowth ?? 1;
  const canAfford = credits >= totalCost;
  const atMax = headroom <= 0;
  const rationSpent = isRationed && rationLeft <= 0 && !atMax;

  const handlePurchase = async () => {
    if (!currentPort?.id) {
      toast.error('Error', 'Port information not available');
      return;
    }
    if (atMax) {
      toast.info('Already Provisioned', "Your turns are already at today's maximum.");
      return;
    }
    if (isRationed && rationLeft <= 0) {
      toast.info('Rationed Out', `Provisions are rationed to ${maxPerCycle} turns per cycle — come back after the next turn cycle.`);
      return;
    }
    if (!canAfford) {
      toast.error(
        'Insufficient Credits',
        `${quantity} provision${quantity > 1 ? 's' : ''} cost ${totalCost.toLocaleString()} cr. You have ${credits.toLocaleString()} cr.`
      );
      return;
    }

    confirm({
      title: 'Purchase Provisions',
      message: `Load ${quantity} provision${quantity > 1 ? 's' : ''} for ${totalCost.toLocaleString()} cr? Restores ${quantity} turn${quantity > 1 ? 's' : ''} (${turnsRemaining} → ${Math.min(turnsRemaining + quantity, maxDaily)} / ${maxDaily})`,
      confirmText: 'Purchase',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        setProcessing(true);
        try {
          const response = await portPurchaseSupplies({
            portId: currentPort.id,
            quantity,
            ...(schedule ? { maxCost: totalCost } : {}),
          });

          if (response.ok) {
            await refreshProfile();
            if (typeof response.data?.boughtThisCycle === 'number') {
              setBoughtThisCycle(response.data.boughtThisCycle);
            }
            toast.success(
              'Provisions Loaded',
              `${response.data?.provisionsRestored || quantity} turn${quantity > 1 ? 's' : ''} restored! Turns remaining: ${response.data?.newTurnsRemaining ?? (turnsRemaining + quantity)} / ${maxDaily}`
            );
            setQuantity(1);
          } else {
            toast.error('Purchase Failed', response.message || 'Unable to purchase provisions.');
          }
        } catch (err) {
          console.error('Supplies purchase error:', err);
          toast.error('Purchase Failed', 'Unable to purchase provisions. Please try again.');
        } finally {
          setProcessing(false);
        }
      },
    });
  };

  return (
    <SubScreen
      title={currentPort?.name || 'Agricultural Port'}
      emoji="🌾"
      subtitle="Agricultural Station · fresh provisions and crew supplies"
      value={`${credits.toLocaleString()} cr`}
      onBack={onBack}
      backLabel="Port"
    >
      {/* Organics info — this port specializes in organic commodities. */}
      <StatusBanner
        accent="economy"
        emoji="📦"
        title="Organics trading"
        detail="Best organics prices in the sector on the Trading floor — and bring fuel or equipment if you want top credits."
      />

      <Panel
        title="Ship Provisions"
        emoji="🍞"
        value={`${turnsRemaining} / ${maxDaily}`}
        subtitle={`Restore turns by loading food, water, and consumables for your crew. ${isRationed ? `Rationed: ${maxPerCycle} per cycle (${bought} bought this cycle).` : `Max ${maxPerCycle} per purchase.`}`}
        headerRight={<HelpTip term="Turns" />}
      >
        <Row title="Turns left" value={`${turnsRemaining}`} />
        <Row title={profile?.turnRegenMode === 'accrue' ? 'Bank cap' : 'Tank max'} value={`${maxDaily}`} />
        <Row title="Headroom" value={`${headroom}`} />

        {atMax ? (
          <Text style={styles.atMaxText}>✅ Turns are at daily maximum — no provisions needed</Text>
        ) : rationSpent ? (
          <Text style={styles.atMaxText}>⏳ Cycle ration spent ({bought}/{maxPerCycle}) — more provisions next turn cycle</Text>
        ) : (
          <>
            <View style={styles.quantityRow}>
              <Text style={styles.quantityLabel}>Provisions</Text>
              <View style={styles.quantityControls}>
                <TouchableOpacity style={styles.qtyBtn} onPress={() => setQuantity(q => Math.max(1, q - 1))} disabled={quantity <= 1}>
                  <Text style={styles.qtyBtnText}>−</Text>
                </TouchableOpacity>
                <Text style={styles.qtyValue}>{quantity}</Text>
                <TouchableOpacity style={styles.qtyBtn} onPress={() => setQuantity(q => Math.min(maxBuyable, q + 1))} disabled={quantity >= maxBuyable}>
                  <Text style={styles.qtyBtnText}>+</Text>
                </TouchableOpacity>
              </View>
            </View>

            <Row
              title={schedule && growth > 1 ? `Next ${nextPrice.toLocaleString()} cr, ×${growth} each turn after` : `${provisionCost.toLocaleString()} cr × ${quantity}`}
              detail={`Restores ${quantity} turn${quantity > 1 ? 's' : ''}`}
              value={<Text style={[styles.costTotal, !canAfford && styles.costTotalRed]}>{totalCost.toLocaleString()} cr</Text>}
            />

            <TouchableOpacity
              style={[styles.purchaseBtn, (!canAfford || processing) && styles.purchaseBtnDisabled]}
              onPress={handlePurchase}
              disabled={!canAfford || processing}
              accessibilityRole="button"
            >
              {processing ? (
                <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} />
              ) : (
                <Text style={styles.purchaseBtnText}>
                  {canAfford ? `Purchase Provisions — ${totalCost.toLocaleString()} cr` : 'Insufficient Credits'}
                </Text>
              )}
            </TouchableOpacity>
          </>
        )}
      </Panel>

      <Text style={styles.footerText}>"A well-fed crew is a fast crew. Don't skimp on provisions between the stars." — Agricultural Guild motto</Text>
    </SubScreen>
  );
};

const styles = StyleSheet.create({
  atMaxText: { ...TEXT.BODY, color: COLORS.TEAL, textAlign: 'center', marginTop: SPACING.SM },
  quantityRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: SPACING.SM },
  quantityLabel: { ...TEXT.ROW_TITLE },
  quantityControls: { flexDirection: 'row', alignItems: 'center', gap: SPACING.MD },
  qtyBtn: { width: 34, height: 34, backgroundColor: COLORS.BACKGROUND, borderRadius: RADIUS.SM, alignItems: 'center', justifyContent: 'center' },
  qtyBtnText: { fontSize: 20, color: COLORS.TEAL, lineHeight: 22 },
  qtyValue: { ...TEXT.PANEL_TITLE, fontSize: 18, minWidth: 28, textAlign: 'center' },
  costTotal: { ...TEXT.PANEL_VALUE, fontSize: 16, color: COLORS.GOLD, marginLeft: SPACING.SM },
  costTotalRed: { color: COLORS.RED },
  purchaseBtn: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, padding: 12, alignItems: 'center', marginTop: SPACING.SM },
  purchaseBtnDisabled: { opacity: 0.4 },
  purchaseBtnText: { ...TEXT.BUTTON },
  footerText: { ...TEXT.DIM, fontStyle: 'italic', textAlign: 'center', marginBottom: SPACING.XL },
});
