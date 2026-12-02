import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { tavernHireMercenary, tavernBuyIntel, mercStatus, mercDismiss } from '../../../services/actions';
// ONE copy of the POI labels (gap #37) — the Research terminal reads the same map.
import { poiLabel } from '../../../services/poiLabels';
import { isPg } from '../../../services/backend';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { usePort, buildPricingBreakdown } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { EmptyState, Panel, PanelSection, Row, SubScreen } from '../ui';

interface TavernSubScreenProps {
  onBack: () => void;
}

const MERC_COST = 50;    // cr per fighter (legacy seasons only)
const INTEL_COST = 500;  // cr per intel buy
const MAX_MERCS = 30;

export const TavernSubScreen: React.FC<TavernSubScreenProps> = ({ onBack }) => {
  const { currentPort, reputationPricing, reputationMultiplier, servicePricing } = usePort();
  const { playerProfile: profile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const [mercQty, setMercQty] = useState(5);
  const [processing, setProcessing] = useState<string | null>(null);
  const [lastIntel, setLastIntel] = useState<any[] | null>(null);
  // 2.0 retinue board (mercenaries spec §2) — every number is server-priced.
  const [retinue, setRetinue] = useState<any | null>(null);
  const [retinueLoading, setRetinueLoading] = useState(false);

  const credits = profile?.credits || 0;
  const mercCost = mercQty * MERC_COST;
  const canAffordMercs = credits >= mercCost;
  // Legacy seasons still hire fighters by the head; 2.0 hires a retinue.
  const mercsAvailable = !isPg();

  const loadRetinue = useCallback(async () => {
    if (!isPg()) return;
    setRetinueLoading(true);
    try {
      const response = await mercStatus();
      setRetinue(response.ok ? response.data : null);
    } finally {
      setRetinueLoading(false);
    }
  }, []);

  useEffect(() => { void loadRetinue(); }, [loadRetinue]);

  const handleHireRetinue = async (offer: any) => {
    if (!currentPort?.id) { toast.error('Error', 'Port info not available'); return; }
    confirm({
      title: `Hire the ${offer.name}`,
      message:
        `Sign on for ${offer.hireFee.toLocaleString()} cr, then ${offer.wagePerTick.toLocaleString()} cr every 4 hours ` +
        `out of your wallet. They add +${Math.round(offer.bonus * 100)}% combat power against NPCs only — never against ` +
        `other captains. Miss a payment, or lose a fight, and they walk.`,
      confirmText: 'Sign the contract',
      onConfirm: async () => {
        setProcessing(`merc:${offer.tierKey}`);
        try {
          const response = await tavernHireMercenary({ portId: currentPort.id, quantity: 1, tierKey: offer.tierKey });
          if (response.ok) {
            await refreshProfile();
            await loadRetinue();
            toast.success('Signed', response.data?.message || 'Your retinue falls in behind you.');
          } else {
            toast.error('Failed', response.message || 'Unable to hire a retinue.');
          }
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  const handleDismissRetinue = async () => {
    confirm({
      title: 'Dismiss your retinue',
      message: 'They keep what they were paid. No refund. Confirm?',
      confirmText: 'Dismiss',
      onConfirm: async () => {
        setProcessing('merc:dismiss');
        try {
          const response = await mercDismiss();
          if (response.ok) {
            await loadRetinue();
            toast.success('Dismissed', 'Your escorts peel off and head for the bar.');
          } else {
            toast.error('Failed', response.message || 'Unable to dismiss your retinue.');
          }
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  // pg: flat season price from the port payload (v2.0.6). Legacy (#1128):
  // buyIntel charges the reputation-adjusted price; show it, not the flat base.
  const intelCost = servicePricing?.intelCost ?? Math.round(INTEL_COST * (reputationMultiplier || 1));
  const revealCount = servicePricing?.intelSectorsRevealed ?? 5;
  const canAffordIntel = credits >= intelCost;

  const handleHireMercs = async () => {
    if (!currentPort?.id) { toast.error('Error', 'Port info not available'); return; }

    confirm({
      title: 'Hire Mercenaries',
      message: `Recruit ${mercQty} fighters for ${mercCost.toLocaleString()} cr? They join your crew permanently — until they fall in battle.`,
      confirmText: 'Hire',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        setProcessing('mercs');
        try {
          const response = await tavernHireMercenary({ portId: currentPort.id, quantity: mercQty });
          if (response.ok) {
            await refreshProfile();
            toast.success('Done', response.data?.message || 'Mercenaries hired!');
            setMercQty(5);
          } else {
            toast.error('Failed', response.message || 'Unable to hire mercenaries.');
          }
        } catch {
          toast.error('Failed', 'Something went wrong. Try again.');
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  const handleBuyIntel = async () => {
    if (!currentPort?.id) { toast.error('Error', 'Port info not available'); return; }

    confirm({
      title: 'Buy Intel',
      message: `Pay ${intelCost.toLocaleString()} cr for sector intelligence? A contact tips you off to ${revealCount} sectors worth visiting — black markets, starports, and special ports you haven't found yet.`,
      confirmText: 'Buy',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        setProcessing('intel');
        try {
          const response = await tavernBuyIntel({ portId: currentPort.id });
          if (response.ok) {
            await refreshProfile();
            setLastIntel(response.data?.intel || []);
            // Don't toast — show the intel inline
          } else {
            toast.error('Failed', response.message || 'Unable to purchase intel.');
          }
        } catch {
          toast.error('Failed', 'Something went wrong. Try again.');
        } finally {
          setProcessing(null);
        }
      },
    });
  };

  return (
    <SubScreen
      title={currentPort?.name || 'Tavern'}
      emoji="🍻"
      subtitle="The Local Watering Hole · mercenaries for hire, rumors for sale"
      value={`${credits.toLocaleString()} cr`}
      onBack={onBack}
      backLabel="Port"
    >
      {/* ─── Retinue contracts (2.0, mercenaries spec §2) ─── */}
      {!mercsAvailable && (
        <Panel
          title={retinue?.line?.name || 'Mercenaries'}
          emoji="💪"
          accent="danger"
          value={retinue?.contract ? `+${Math.round(retinue.contract.bonus * 100)}% vs NPCs` : undefined}
          subtitle={!retinue?.contract && (retinue?.offers?.length ?? 0) > 0
            ? 'An escort wing flies with you and fights beside you — against pirates, patrols and whatever else the deep sends. Wages every 4 hours from your wallet; they never raise a gun against another captain.'
            : undefined}
        >
          {retinueLoading && !retinue && <ActivityIndicator size="small" color={COLORS.TEAL} />}

          {retinue?.contract && (
            <Row
              pill="✓"
              pillTone="teal"
              title={retinue.contract.name}
              detail={`${retinue.contract.line}\n${retinue.contract.wagePerTick.toLocaleString()} cr / 4h · ${retinue.contract.ticksRemaining > 0
                ? `${retinue.contract.ticksRemaining} more wage cycles before the contract runs out.`
                : 'The contract runs out at the next wage cycle.'}`}
              action={{ label: processing === 'merc:dismiss' ? '…' : 'Dismiss', onPress: handleDismissRetinue, tone: 'danger', disabled: !!processing }}
            />
          )}

          {!retinue?.contract && retinue?.blockedReason && <EmptyState text={retinue.blockedReason} />}

          {!retinue?.contract && !retinue?.blockedReason && (retinue?.offers?.length ?? 0) === 0 && !retinueLoading && (
            <EmptyState text="Nobody at this bar is signing escort contracts. Try a stardock or a pirate port." />
          )}

          {!retinue?.contract && (retinue?.offers?.length ?? 0) > 0 && retinue.offers.map((offer: any) => {
            const locked = !offer.meetsLevel;
            const broke = !offer.affordable;
            return (
              <Row
                key={offer.tierKey}
                title={offer.name}
                detail={`+${Math.round(offer.bonus * 100)}% vs NPCs · ${offer.wagePerTick.toLocaleString()} cr / 4h`}
                action={{
                  label: processing === `merc:${offer.tierKey}` ? '…' : locked ? `Level ${offer.minLevel}` : broke ? 'Too rich' : `${offer.hireFee.toLocaleString()} cr`,
                  onPress: () => handleHireRetinue(offer),
                  disabled: locked || broke || !!processing,
                }}
              />
            );
          })}
        </Panel>
      )}

      {mercsAvailable && (
        <Panel
          title="Hire Mercenaries"
          emoji="💪"
          accent="danger"
          value={`${MERC_COST} cr / fighter`}
          subtitle={`Veteran fighters join your crew, straight into the fighter bays. No retreating, no coming back. Max ${MAX_MERCS} per hire.`}
        >
          <View style={styles.qtyRow}>
            <Text style={styles.qtyLabel}>Fighters to hire</Text>
            <View style={styles.qtyControls}>
              <TouchableOpacity style={styles.qtyBtn} onPress={() => setMercQty(q => Math.max(1, q - 5))}><Text style={styles.qtyBtnText}>−5</Text></TouchableOpacity>
              <TouchableOpacity style={styles.qtyBtn} onPress={() => setMercQty(q => Math.max(1, q - 1))}><Text style={styles.qtyBtnText}>−</Text></TouchableOpacity>
              <Text style={styles.qtyValue}>{mercQty}</Text>
              <TouchableOpacity style={styles.qtyBtn} onPress={() => setMercQty(q => Math.min(MAX_MERCS, q + 1))}><Text style={styles.qtyBtnText}>+</Text></TouchableOpacity>
              <TouchableOpacity style={styles.qtyBtn} onPress={() => setMercQty(q => Math.min(MAX_MERCS, q + 5))}><Text style={styles.qtyBtnText}>+5</Text></TouchableOpacity>
            </View>
          </View>
          <TouchableOpacity
            style={[styles.actionBtn, (!canAffordMercs || processing === 'mercs') && styles.actionBtnDisabled]}
            onPress={handleHireMercs}
            disabled={!canAffordMercs || !!processing}
            accessibilityRole="button"
          >
            {processing === 'mercs' ? (
              <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} />
            ) : (
              <Text style={styles.actionBtnText}>
                {canAffordMercs ? `Hire ${mercQty} Fighters — ${mercCost.toLocaleString()} cr` : 'Insufficient Credits'}
              </Text>
            )}
          </TouchableOpacity>
        </Panel>
      )}

      {/* ─── Intel ─── */}
      <Panel
        title="Buy Intel"
        emoji="🗣️"
        value={`${intelCost.toLocaleString()} cr`}
        subtitle={`A contact at the bar whispers about sectors worth your time — black markets, starports, and rare outposts the maps don't show. Reveals ${revealCount} unvisited sectors.`}
      >
        <Row
          emoji="🍺"
          title="Ask around"
          detail={canAffordIntel ? `Reveals ${revealCount} unvisited sectors` : 'Insufficient credits'}
          action={{ label: processing === 'intel' ? '…' : `Buy — ${intelCost.toLocaleString()} cr`, onPress: handleBuyIntel, disabled: !canAffordIntel || !!processing }}
        />

        {/* Intel results */}
        {lastIntel && lastIntel.length > 0 && (
          <>
            <PanelSection title="📍 Intel received" />
            {lastIntel.map((r, i) => (
              <Row
                key={i}
                title={`${poiLabel(r.poiType)} — ${r.poiName}`}
                detail={`Sector ${r.sectorNum}${r.sectorLabel ? ` · ${r.sectorLabel}` : ''}`}
              />
            ))}
            <Text style={styles.note}>These sectors are on your STARNAV chart now — and warp-ready.</Text>
          </>
        )}
        {lastIntel && lastIntel.length === 0 && (
          <Text style={styles.note}>"Nothing worth mentioning right now. Come back later." — your contact</Text>
        )}
      </Panel>

      <Text style={styles.footerText}>"Every bar in every port has someone who knows something. The question is the price."</Text>
    </SubScreen>
  );
};

const styles = StyleSheet.create({
  qtyRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: SPACING.MD },
  qtyLabel: { ...TEXT.ROW_TITLE },
  qtyControls: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  qtyBtn: { paddingHorizontal: 8, paddingVertical: 6, backgroundColor: COLORS.BACKGROUND, borderRadius: RADIUS.SM },
  qtyBtnText: { fontSize: 13, color: COLORS.TEAL, fontWeight: '600' },
  qtyValue: { ...TEXT.PANEL_TITLE, fontSize: 18, minWidth: 32, textAlign: 'center' },
  actionBtn: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, padding: 12, alignItems: 'center' },
  actionBtnDisabled: { opacity: 0.45 },
  actionBtnText: { ...TEXT.BUTTON },
  note: { ...TEXT.DIM, fontStyle: 'italic', marginTop: SPACING.SM },
  footerText: { ...TEXT.DIM, fontStyle: 'italic', textAlign: 'center', marginBottom: SPACING.XL },
});
