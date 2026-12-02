import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { shipPurchase } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { buildPricingBreakdown, type ReputationPricingInfo } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, SPACING, TEXT } from '../../theme';
import { Button, EmptyState, LoadingState, Note, Panel, Row, StatGrid, SwitchRow } from '../ui';
import { hullStatCells, swapLines } from './types';

/**
 * Ship Sales page body (3.0 E4). Current ship = header Panel (value = the
 * trade-in quote); each role class = a collapsible Panel of ship rows,
 * collapsed except where the captain can afford a hull. The purchase flow
 * (shipPurchase, #349 keep-old-hull toggle, #350 refit lines, #353 route
 * value, factions §6 server gate) is unchanged.
 */
export const ShipSalesPage: React.FC<{
  starportId: string;
  shipInfo: any;
  loading: boolean;
  availableShips: any[];
  catalogCount: number;
  reputationPricing: ReputationPricingInfo | null;
  surfaceFailure: (title: string, response: any, fallback: string) => void;
  onOpenCatalog: () => void;
  /** Screen-side refresh after a purchase (profile, starport, ship info, galaxy bump). */
  onPurchased: () => Promise<void>;
  /** Closes the place after the success toast (the old closeModal). */
  onClose: () => void;
  playCutscene: (key: 'ship-purchase', opts?: any) => Promise<void>;
}> = ({ starportId, shipInfo, loading, availableShips, catalogCount, reputationPricing, surfaceFailure, onOpenCatalog, onPurchased, onClose, playCutscene }) => {
  const { playerProfile: profile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  // #349: default = trade the current hull in (the server's default too).
  const [keepOldHull, setKeepOldHull] = useState(false);
  const [purchaseProcessing, setPurchaseProcessing] = useState(false);
  /** The server quote for the toggle's current position (null = pre-#349 server). */
  const swapQuoteOf = (ship: any): any => (ship?.swap ? (keepOldHull ? ship.swap.keep : ship.swap.tradeIn) : null);

  const handleShipPurchase = (ship: any) => {
    if (!ship?.baseStats) { toast.error('Error', 'Ship information not available.'); return; }
    const playerCredits = profile?.credits || 0;
    const quote = swapQuoteOf(ship);
    const net = quote ? quote.netCost : ship.price;
    if (quote?.blocked) { toast.error('Cannot Trade In', quote.blocked); return; }
    if (playerCredits < net) {
      toast.error('Insufficient Credits', `${ship.name} costs ${net.toLocaleString()} credits${quote && net !== ship.price ? ' after trade-in and refit' : ''}. You have ${playerCredits.toLocaleString()} credits.`);
      return;
    }
    confirm({
      title: 'Purchase Ship',
      message:
        `Purchase ${ship.name} for ${net.toLocaleString()} credits?\n\n` +
        `Holds: ${ship.baseStats.holds} | Shields: ${ship.baseStats.shields}\n` +
        `Fighters: ${ship.baseStats.fighters} | Torps: ${ship.baseStats.torps} | Escape: ${Math.round(ship.escape * 100)}%\n\n` +
        (quote ? swapLines(quote).join('\n') : `Your current ship moves to your Hangar. Cargo transferred to the new ship (whatever fits its holds).`),
      confirmText: 'Purchase',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        setPurchaseProcessing(true);
        try {
          const response = await shipPurchase({ portId: starportId, shipClassKey: ship.classKey, keepOldHull });
          if (response.ok) {
            // Milestone cut-scene (issue #828) — before refresh/toast
            await playCutscene('ship-purchase', { captionCtx: { name: ship.name } });
            await onPurchased();
            const receipt = response.data?.swap;
            const previous = !receipt?.hasOldHull
              ? ''
              : receipt.oldHullKept
                ? ' Your previous ship is parked in your Hangar.'
                : ` Your previous ship was traded in for ${receipt.tradeInCredit.toLocaleString()} cr${receipt.rungRefund > 0 ? ` (+${receipt.rungRefund.toLocaleString()} cr for its upgrade rungs)` : ''}.`;
            const refit = receipt?.refitFee > 0 ? ` Drives refitted for ${receipt.refitFee.toLocaleString()} cr.` : '';
            toast.success(
              'Ship Purchased!',
              `Welcome aboard your new ${ship.name}!${previous}${refit}${response.transaction?.cargoLost > 0 ? ` ${response.transaction.cargoLost} units of cargo didn't fit in your new ship.` : ''}`,
            );
            onClose();
          } else {
            surfaceFailure('Purchase Failed', response, 'Unable to purchase ship.');
          }
        } catch (err) {
          console.error('Ship purchase error:', err);
          toast.error('Purchase Failed', 'Unable to purchase ship. Please try again.');
        } finally {
          setPurchaseProcessing(false);
        }
      },
    });
  };

  if (loading) return <LoadingState panels={3} />;

  // Group ships by role. availableShips already carries role/baseStats/tier
  // etc. from loadShipSalesData (backed by the catalog), so no class lookup.
  const shipsByRole: Record<string, any[]> = {};
  availableShips.forEach((ship) => {
    const role = ship.role || 'Other';
    (shipsByRole[role] ||= []).push(ship);
  });
  Object.keys(shipsByRole).forEach((role) => shipsByRole[role].sort((a, b) => a.tier - b.tier));

  const playerCredits = profile?.credits || 0;
  const playerXP = profile?.xp || 0;
  const hasOldHull = availableShips.some((s) => s.swap?.tradeIn?.hasOldHull);
  const tradeInValue: number | null = hasOldHull ? (availableShips.find((s) => s.swap?.tradeIn?.hasOldHull)?.swap?.tradeIn?.tradeInValue ?? null) : null;
  const netOf = (ship: any) => { const q = swapQuoteOf(ship); return q ? q.netCost : ship.price; };

  return (
    <>
      {/* Registry key `shipsales.current` */}
      {shipInfo && (
        <Panel title={shipInfo.name} emoji="🚀" subtitle="Your current ship" value={tradeInValue != null && tradeInValue > 0 ? `Trade-in ${tradeInValue.toLocaleString()} cr` : undefined} accent="economy">
          <Note>
            Shields {shipInfo.stats?.shields || 0} • Holds {shipInfo.stats?.holds || 0} • Fighters {shipInfo.stats?.fighters || 0}
          </Note>
          {hasOldHull ? (
            <SwitchRow
              label="Keep old hull"
              hint={keepOldHull ? 'Your current ship parks in your Hangar — full price, no trade-in.' : 'Your current ship is traded in against the price. Drives move to the new hull for a refit fee.'}
              value={keepOldHull}
              onValueChange={setKeepOldHull}
            />
          ) : (
            <Note>Your current ship is kept in your Hangar • Cargo transferred to new ship (capacity permitting)</Note>
          )}
          <Row emoji="📖" title="View full ship catalog" detail={`Specs for all ${catalogCount || 30} ship classes — including ones not stocked here`} onPress={onOpenCatalog} />
        </Panel>
      )}

      {availableShips.length === 0 && (
        <Panel title="No Ships Available" emoji="🚀" accent="attention">
          <EmptyState text="This starport has no ships in stock. Check back later or try another starport." />
        </Panel>
      )}

      {/* Registry key `shipsales.<role>` */}
      {Object.keys(shipsByRole).sort().map((role) => {
        const ships = shipsByRole[role];
        const affordable = ships.some((s) => playerCredits >= netOf(s) && playerXP >= s.xpRequired && s.canPurchase !== false);
        return (
          <Panel key={role} title={`${role} Class`} emoji="🛸" value={`${ships.length}`} collapsible storageKey={`shipsales.${role.toLowerCase()}`} defaultCollapsed={!affordable}>
            {ships.map((ship) => {
              const quote = swapQuoteOf(ship);
              const net = quote ? quote.netCost : ship.price;
              const canAfford = playerCredits >= net;
              const hasEnoughXP = playerXP >= ship.xpRequired;
              // Server gate (factions §6): T3+ faction hulls demand ±500 allegiance.
              const serverDenied = ship.canPurchase === false;
              const swapBlocked = !!quote?.blocked;
              const canPurchase = canAfford && hasEnoughXP && !serverDenied && !swapBlocked;
              const rv = ship.routeValue;
              return (
                <View key={ship.classKey} style={styles.ship}>
                  <Row
                    pill={`T${ship.tier}`}
                    pillTone={canAfford ? 'teal' : 'dim'}
                    title={ship.name}
                    detail={ship.special}
                    value={
                      <View style={styles.price}>
                        <Text style={[styles.priceText, !canAfford && styles.priceOff]}>{net < 0 ? `+${(-net).toLocaleString()}` : net.toLocaleString()} cr</Text>
                        {quote && net !== ship.price && <Text style={styles.sticker}>{ship.price.toLocaleString()} cr list</Text>}
                        {ship.quantity <= 3 && <Text style={styles.stock}>Only {ship.quantity} left</Text>}
                      </View>
                    }
                  />
                  <StatGrid cells={hullStatCells(ship)} />
                  {/* #353 hold payback: server route estimate, rendered verbatim */}
                  {rv && rv.holdsDelta !== 0 && (
                    <Note tone={rv.creditsPerTurnDelta > 0 ? 'gold' : 'dim'}>
                      💰 {rv.holdsDelta > 0 ? '+' : '−'}{Math.abs(rv.holdsDelta).toLocaleString()} holds
                      {rv.creditsPerTurnDelta !== 0
                        ? ` ≈ ${rv.creditsPerTurnDelta > 0 ? '+' : '−'}${Math.abs(rv.creditsPerTurnDelta).toLocaleString()} cr/turn on the best run near here (est.)`
                        : ' — no gain on the best run near here (port stock is the limit)'}
                    </Note>
                  )}
                  {/* Hull swap (#349/#350): server quote, rendered verbatim */}
                  {quote?.hasOldHull && swapLines(quote).map((line, i) => <Note key={i}>{line}</Note>)}
                  {/* Tier unlock (W3 #379): "Level 85" / "Legend 5" from the server's hull gate */}
                  {ship.xpRequired > 0 && (
                    <Note tone={hasEnoughXP ? 'dim' : 'warn'}>
                      {!hasEnoughXP ? '🔒 ' : ''}
                      {ship.unlock && ship.unlock.value > 1 ? `Unlocks at ${ship.unlock.label} · ` : ''}
                      Requires {ship.xpRequired.toLocaleString()} XP{!hasEnoughXP && ` (you have ${playerXP.toLocaleString()})`}
                    </Note>
                  )}
                  <Button
                    label={serverDenied ? ship.denial || 'Unavailable' : swapBlocked ? 'Cargo won\'t fit' : !canAfford ? 'Insufficient Credits' : !hasEnoughXP ? (ship.unlock ? `Locked · ${ship.unlock.label}` : 'Insufficient XP') : 'Purchase'}
                    onPress={() => handleShipPurchase(ship)}
                    disabled={!canPurchase}
                    busy={purchaseProcessing}
                  />
                </View>
              );
            })}
          </Panel>
        );
      })}
    </>
  );
};

const styles = StyleSheet.create({
  ship: { paddingBottom: SPACING.MD, marginBottom: SPACING.SM, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  price: { alignItems: 'flex-end', marginLeft: SPACING.SM },
  priceText: { ...TEXT.PANEL_VALUE },
  priceOff: { color: COLORS.RED },
  sticker: { ...TEXT.DIM, textDecorationLine: 'line-through' },
  stock: { ...TEXT.DIM, color: COLORS.GOLD },
});
