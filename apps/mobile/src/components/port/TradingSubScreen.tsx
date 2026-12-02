import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity } from 'react-native';
import { tradeGetPortInfo, tradeBuy, tradeSell, tradeQuote, blackmarketSell } from '../../../services/actions';
import { handleMissionNotifications } from '../../utils/missionNotifications';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { usePort, buildPricingBreakdown } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { ErrorState, LoadingState, Panel, Row, StatusBanner, SubScreen } from '../ui';
import { usePanelVisible } from '../../contexts/UiLayoutContext';
import { ArrestModal, type ArrestInfo } from './ArrestModal';

interface CommodityRowProps {
  commodity: string;
  buyPrice: number;
  sellPrice: number;
  stock: number;
  holds: number;
  freeHolds: number;
  /** Holds one unit occupies — off screens.ship.cargoVolumes (contracts CargoVolumes), never a client table. */
  volumePerUnit: number;
  /** Per-commodity port mode: false = specialist buy-only side — the port never sells this to players (it still buys). */
  sells: boolean;
  pressure?: { buyPricePct?: number; sellPricePct?: number };
  onBuy: (amount: number) => void;
  onSell: (amount: number) => void;
}

/** One commodity inside the Market Panel: quote line, carried/stock, buy + sell controls. */
const CommodityRow: React.FC<CommodityRowProps> = ({
  commodity,
  buyPrice,
  sellPrice,
  stock,
  holds,
  freeHolds,
  volumePerUnit,
  sells,
  pressure,
  onBuy,
  onSell,
}) => {
  const [buyAmount, setBuyAmount] = useState('');
  const [sellAmount, setSellAmount] = useState('');

  // Row mode: not-sold (port buys only) vs out-of-stock (port sells this, shelf empty).
  const outOfStock = sells && stock <= 0;

  const getMaxBuy = () => {
    if (buyPrice <= 0) return 0;
    const fittingUnits = Math.floor(freeHolds / volumePerUnit);
    return Math.max(0, Math.min(fittingUnits, stock));
  };

  const getMaxSell = () => Math.max(0, holds);

  const badge = !sells ? 'NOT SOLD HERE' : outOfStock ? 'OUT OF STOCK' : null;
  const buyLine = sells
    ? `Buy ${buyPrice.toLocaleString()} cr${(pressure?.buyPricePct ?? 0) > 0 ? ` ▲+${pressure!.buyPricePct}%` : ''}`
    : null;
  const sellLine =
    sellPrice > 0
      ? `Sell ${sellPrice.toLocaleString()} cr${(pressure?.sellPricePct ?? 0) < 0 ? ` ▼${pressure!.sellPricePct}%` : ''}`
      : null;
  // Stock is the port's shelf — meaningless to buyers at a buy-only row.
  // #1237: "Carried" is units of THIS commodity you carry (feeds "Max" sell),
  // not ship hold capacity — "Holds: N" misread as capacity.
  const stats = [sells ? `Stock: ${stock}` : '', `Carried: ${holds}`].filter(Boolean).join(' · ');

  return (
    <View style={styles.commodity}>
      <Row
        title={commodity}
        detail={stats}
        value={
          buyLine || sellLine || badge ? (
            <View style={styles.quoteCol}>
              {badge ? <Text style={[styles.badge, outOfStock && styles.badgeWarn]}>{badge}</Text> : null}
              {buyLine ? <Text style={styles.quoteValue}>{buyLine}</Text> : null}
              {sellLine ? <Text style={styles.quoteValue}>{sellLine}</Text> : null}
            </View>
          ) : undefined
        }
      />

      {sells ? (
        <View style={styles.tradeRow}>
          <Text style={styles.tradeRowLabel}>Buy</Text>
          <TextInput
            style={[styles.amountInput, outOfStock && styles.controlDisabled]}
            placeholder={outOfStock ? 'Out of stock' : 'Amount'}
            placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
            value={buyAmount}
            onChangeText={setBuyAmount}
            keyboardType="numeric"
            editable={!outOfStock}
          />
          <TouchableOpacity style={[styles.maxButton, outOfStock && styles.controlDisabled]} disabled={outOfStock} onPress={() => setBuyAmount(String(getMaxBuy()))} accessibilityRole="button">
            <Text style={styles.maxButtonText}>Max</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.buyButton, outOfStock && styles.controlDisabled]} disabled={outOfStock} onPress={() => onBuy(parseInt(buyAmount) || 0)} accessibilityRole="button">
            <Text style={styles.buyButtonText}>Buy</Text>
          </TouchableOpacity>
        </View>
      ) : (
        // Specialist buy-only side: no Buy control at all — the port only pays.
        <Text style={styles.notSoldNote}>Not sold here — port pays ~{sellPrice.toLocaleString()} cr</Text>
      )}

      {sellPrice > 0 && (
        <View style={styles.tradeRow}>
          <Text style={styles.tradeRowLabel}>Sell</Text>
          <TextInput
            style={styles.amountInput}
            placeholder="Amount"
            placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
            value={sellAmount}
            onChangeText={setSellAmount}
            keyboardType="numeric"
          />
          <TouchableOpacity style={styles.maxButton} onPress={() => setSellAmount(String(getMaxSell()))} accessibilityRole="button">
            <Text style={styles.maxButtonText}>Max</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.sellButton} onPress={() => onSell(parseInt(sellAmount) || 0)} accessibilityRole="button">
            <Text style={styles.sellButtonText}>Sell</Text>
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
};

interface TradingSubScreenProps {
  onBack: () => void;
}

export const TradingSubScreen: React.FC<TradingSubScreenProps> = ({ onBack }) => {
  const { currentPort } = usePort();
  const { updateCredits, updateTurns, resetOptimisticUpdates } = usePlayerProfile();
  // `port.hotCargo` is this page's one routed panel (3.0 E8): hideable, no order to keep.
  const hotCargoVisible = usePanelVisible('port.hotCargo');
  const { toast, confirm } = useToast();
  const [portInfo, setPortInfo] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  // Arrest-at-dock (factions §14): trading at a capital while wanted.
  const [arrest, setArrest] = useState<ArrestInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trading, setTrading] = useState<string | null>(null);
  // Hot Cargo (smuggling spec §3): per-lot premium-sale quantities. Defaults
  // fill in from the manifest when port info loads.
  const [hotQty, setHotQty] = useState<Record<string, number>>({});

  useEffect(() => {
    loadPortInfo();
  }, [currentPort?.id]);

  const loadPortInfo = async () => {
    if (!currentPort?.id) return;

    try {
      setLoading(true);
      setError(null);

      const response = await tradeGetPortInfo({ portId: currentPort.id });

      if (response.ok) {
        setPortInfo(response.data);

        // Check for contraband scan results
        if (response.data?.contrabandScanResult?.caught) {
          toast.warning(
            'Customs Inspection',
            `Federation customs seized your contraband!${response.data.contrabandScanResult.deviceUsed ? ' Your cloaking device was used.' : ''}`
          );
        } else if (response.data?.contrabandScanResult && !response.data.contrabandScanResult.caught && response.data.contrabandScanResult.deviceUsed) {
          toast.info('Cloaking Device Used', 'Customs scanned your cargo — your cloaking device masked the contraband.');
        }
      } else {
        setError(response.message || 'Failed to load port trading information');
      }
    } catch (err) {
      console.error('Error loading port info:', err);
      setError('Unable to connect to port trading systems');
    } finally {
      setLoading(false);
    }
  };

  // Real rates from the server quote (trade tx applies the same numbers):
  // taxRate carries the trader role perk, feePct is the catalog's flat port
  // fee. Estimates mirror computeBuy/SellTotals (floor per component).
  const taxRate: number = portInfo?.port?.taxRate ?? 0;
  const feePct: number = portInfo?.port?.feePct ?? 0;
  const estimateFees = (subtotal: number) => Math.floor(subtotal * taxRate) + Math.floor(subtotal * feePct);

  const handleBuy = async (commodity: string, amount: number) => {
    if (!portInfo || !amount || trading) return;
    // Defense in depth: the Buy control never renders for sells=false rows,
    // but keep the write path honest too (server also rejects NOT_SOLD_HERE).
    if (portInfo.port.prices[commodity.toLowerCase()]?.sells === false) {
      toast.error('Not Sold Here', `This port doesn't sell ${commodity.toLowerCase()} — it buys them.`);
      return;
    }

    const cargoVolume = commodity.toLowerCase() === 'equipment' ? amount * 2 : amount;
    // #490: a lot prices at its average stock, so ask the server for the
    // exact charge; fall back to the per-unit sheet estimate if the quote fails.
    const quote = await tradeQuote({ portId: portInfo.port.id, commodity: commodity.toLowerCase(), units: amount, side: 'buy' });
    const sheetPrice = portInfo.port.prices[commodity.toLowerCase()]?.buy || 0;
    const exact = quote.ok ? quote.data : null;
    const price: number = exact ? exact.unitPrice : sheetPrice;
    const subtotal: number = exact ? exact.subtotal : price * amount;
    const estimatedFees: number = exact ? exact.tax + exact.portFee : estimateFees(subtotal);
    const estimatedTotal: number = exact ? exact.total : subtotal + estimatedFees;
    const approx = exact ? '' : '~';

    confirm({
      title: 'Confirm Purchase',
      message: `Buy ${amount} ${commodity}? Unit Price: ${price.toLocaleString()} cr, Subtotal: ${subtotal.toLocaleString()} cr, ${exact ? 'Fees' : 'Est. Fees'}: ${approx}${estimatedFees.toLocaleString()} cr, ${exact ? 'Total' : 'Est. Total'}: ${approx}${estimatedTotal.toLocaleString()} cr, Cargo Space: ${cargoVolume} holds`,
      confirmText: 'Buy',
      pricingBreakdown: buildPricingBreakdown(portInfo?.reputationPricing),
      onConfirm: async () => {
        try {
          setTrading(`${commodity}-buy`);

          // Optimistic update - show immediate header changes
          updateCredits(-estimatedTotal);
          updateTurns(-1);

          const response = await tradeBuy({
            portId: portInfo.port.id,
            commodity: commodity.toLowerCase() as "fuel" | "organics" | "equipment",
            units: amount
          });

          if (response.ok) {
            // Reset optimistic deltas — real values arrive via onSnapshot listener
            resetOptimisticUpdates();
            await loadPortInfo();
            toast.success(
              'Purchase Successful',
              `Bought ${amount} ${commodity}. Unit Price: ${response.data.unitPrice.toLocaleString()} cr, Tax: ${response.data.tax.toLocaleString()} cr, Port Fee: ${(response.data.portFee ?? 0).toLocaleString()} cr, Total Paid: ${response.data.total.toLocaleString()} cr`
            );
            handleMissionNotifications(response.data.missionNotifications, toast);
          } else {
            // Roll back optimistic updates — backend rejected the transaction
            resetOptimisticUpdates();
            if (response.code === 'ARRESTED_AT_DOCK') {
              setArrest({ faction: response?.details?.faction ?? 'federation', amount: response?.details?.amount, message: response?.message });
            } else {
              toast.error('Purchase Failed', response.message);
            }
          }
        } catch (err) {
          console.error('Buy error:', err);
          resetOptimisticUpdates();
          toast.error('Purchase Failed', 'Unable to complete purchase');
        } finally {
          setTrading(null);
        }
      },
    });
  };

  const handleSell = async (commodity: string, amount: number) => {
    if (!portInfo || !amount || trading) return;

    const sellPrice = portInfo.port.prices[commodity.toLowerCase()]?.sell || 0;

    // Collect the CLEAN lots for this commodity, FIFO (lowest cost first).
    // Contraband is excluded entirely (v2.0.7): trade.sell never touches it —
    // it moves through smuggling.sell (the Hot Cargo section below, or the
    // fence's Black Market screen). (Sorting contraband first used to make
    // the first allocation fail and abort the whole clean sale.)
    const allLots = (portInfo.cargo || [])
      .filter((lot: any) => lot.commodity === commodity.toLowerCase() && lot.units > 0 && !lot.contraband)
      .sort((a: any, b: any) => (a.purchasePrice || 0) - (b.purchasePrice || 0));

    const totalAvailable = allLots.reduce((sum: number, lot: any) => sum + lot.units, 0);

    if (totalAvailable < amount) {
      toast.error('Sale Failed', `You only have ${totalAvailable} ${commodity} available to sell here. Contraband sells separately — via Hot Cargo below, or a black-market fence.`);
      return;
    }

    // Allocate units across lots FIFO
    interface LotAllocation { id: string; units: number; purchasePrice: number; }
    const allocations: LotAllocation[] = [];
    let remaining = amount;
    for (const lot of allLots) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, lot.units);
      allocations.push({ id: lot.id, units: take, purchasePrice: lot.purchasePrice || 0 });
      remaining -= take;
    }

    // Build lot breakdown lines and totals. purchasePrice is the server's
    // weighted-average cost basis (avgCost), so the estimate is real —
    // final numbers still come from the sell response.
    const totalCostBasis = allocations.reduce((sum, a) => sum + a.purchasePrice * a.units, 0);
    // #490: exact server quote for the whole sale (lot-average stock) when the
    // sale is one lot — the usual case; otherwise the per-unit estimate.
    const quote = allocations.length === 1
      ? await tradeQuote({ portId: portInfo.port.id, commodity: commodity.toLowerCase(), units: amount, side: 'sell' })
      : { ok: false };
    const exact = quote.ok ? (quote as any).data : null;
    const unitPrice: number = exact ? exact.unitPrice : sellPrice;
    const subtotal: number = exact ? exact.subtotal : sellPrice * amount;
    const estimatedFees: number = exact ? exact.tax + exact.portFee : estimateFees(subtotal);
    const estimatedTotal: number = exact ? exact.total : subtotal - estimatedFees;
    const estimatedProfit = estimatedTotal - totalCostBasis;
    const approx = exact ? '' : '~';

    const avgCost = Math.round(totalCostBasis / amount);

    // Contraband never reaches this path (filtered out above, v2.0.7) — the
    // old #1238 scan-risk warning moved with contraband sales to the fence.
    confirm({
      title: 'Confirm Sale',
      message: `Sell ${amount} ${commodity} @ ${unitPrice.toLocaleString()} cr? Avg Cost: ${avgCost.toLocaleString()} cr/unit, Subtotal: ${subtotal.toLocaleString()} cr, ${exact ? 'Fees' : 'Est. Fees'}: ${approx}${estimatedFees.toLocaleString()} cr, ${exact ? 'Profit' : 'Est. Profit'}: ${estimatedProfit >= 0 ? '+' : ''}${estimatedProfit.toLocaleString()} cr`,
      confirmText: 'Sell',
      pricingBreakdown: buildPricingBreakdown(portInfo?.reputationPricing),
      onConfirm: async () => {
        try {
          setTrading(`${commodity}-sell`);
          // Optimistic overlay uses the NET estimate (subtotal − tax − fee),
          // matching the response's totals.total — not the pre-tax gross.
          updateCredits(estimatedTotal);
          updateTurns(-1);

          // Execute sells sequentially, one per lot
          let totalReceived = 0;
          let totalTax = 0;
          let totalPortFee = 0;
          let totalActualProfit = 0;
          let totalBoostBonus = 0;
          let totalUnitsSold = 0;
          let lastMissionNotifications: any = undefined;
          let anyFailed = false;

          for (const alloc of allocations) {
            const response = await tradeSell({
              portId: portInfo.port.id,
              lotId: alloc.id,
              units: alloc.units,
            });
            if (response.ok) {
              totalReceived   += response.data.total || 0;
              totalTax        += response.data.tax || 0;
              totalPortFee    += response.data.portFee || 0;
              totalActualProfit += response.data.profit || 0;
              totalBoostBonus += response.data.boostBonus || 0;
              totalUnitsSold  += alloc.units;
              if (response.data.missionNotifications?.length) {
                lastMissionNotifications = response.data.missionNotifications;
              }
            } else {
              anyFailed = true;
              if (response.code === 'ARRESTED_AT_DOCK') {
                setArrest({ faction: response?.details?.faction ?? 'federation', amount: response?.details?.amount, message: response?.message });
              } else {
                toast.error('Partial Sale Failed', response.message || 'One lot could not be sold.');
              }
              break;
            }
          }

          // Reset optimistic deltas — real values arrive via onSnapshot listener
          resetOptimisticUpdates();
          await loadPortInfo();

          if (anyFailed) {
            toast.warning(
              'Partial Sale',
              `Sold ${totalUnitsSold} ${commodity}. You Received: ${totalReceived.toLocaleString()} cr, Profit: ${totalActualProfit >= 0 ? '+' : ''}${totalActualProfit.toLocaleString()} cr${totalBoostBonus > 0 ? ` (+${totalBoostBonus.toLocaleString()} cr Credit Booster)` : ''}`
            );
          } else {
            toast.success(
              'Sale Complete',
              `Sold ${totalUnitsSold} ${commodity}. You Received: ${totalReceived.toLocaleString()} cr, Profit: ${totalActualProfit >= 0 ? '+' : ''}${totalActualProfit.toLocaleString()} cr${totalBoostBonus > 0 ? ` (+${totalBoostBonus.toLocaleString()} cr Credit Booster)` : ''}`
            );
          }
          handleMissionNotifications(lastMissionNotifications, toast);
        } catch (err) {
          console.error('Sell error:', err);
          resetOptimisticUpdates();
          toast.error('Sale Failed', 'Unable to complete sale');
        } finally {
          setTrading(null);
        }
      },
    });
  };

  // Units of this commodity SELLABLE at a port — contraband excluded (v2.0.7):
  // it only moves through the black-market fence, so counting it here made
  // "Carried" and the sell Max button dishonest (Max always failed).
  const getCommodityHolds = (commodityName: string) => {
    if (!portInfo?.cargo) return 0;

    return portInfo.cargo
      .filter((lot: any) => lot.commodity === commodityName.toLowerCase() && !lot.contraband)
      .reduce((total: number, lot: any) => total + lot.units, 0);
  };

  // Hot Cargo (smuggling spec §3): contraband aboard + the server's sale
  // quote for THIS sector. At a fence sector the Black Market screen owns
  // the sale (flat & safe); anywhere else this section sells at the quoted
  // regional premium under the quoted sale-time detection.
  const contrabandLots: any[] = (portInfo?.cargo ?? []).filter((lot: any) => lot.contraband && lot.units > 0);
  const contrabandQuote = portInfo?.contraband ?? null;

  const handleHotSale = (lot: any, quoted: { name: string; unitPrice: number }) => {
    const qty = Math.min(hotQty[lot.commodity] || lot.units, lot.units);
    const estTotal = qty * (quoted.unitPrice || 0);
    const risk = contrabandQuote?.scanPercent ?? 0;

    confirm({
      title: `🔴 Sell ${quoted.name}`,
      message:
        `Sell ${qty} unit${qty > 1 ? 's' : ''} at the street premium — ≈${(quoted.unitPrice || 0).toLocaleString()} cr/unit (≈${estTotal.toLocaleString()} cr)?\n\n` +
        `Customs may inspect the sale: ${risk}% detection risk. Caught = these units confiscated plus a fine. (1 turn)`,
      confirmText: 'Sell Hot',
      onConfirm: async () => {
        setTrading(`hot:${lot.commodity}`);
        try {
          const response = await blackmarketSell({ itemId: lot.commodity, units: qty });
          if (response.ok) {
            if (response.data?.detected) {
              toast.warning(
                'Busted!',
                `Customs caught the sale — ${qty} unit${qty > 1 ? 's' : ''} seized` +
                  `${response.data.fine ? ` and a ${Number(response.data.fine).toLocaleString()} cr fine collected` : ''}.`
              );
            } else {
              toast.success(
                'Hot Sale Complete',
                `Sold ${qty} unit${qty > 1 ? 's' : ''} for ${Number(response.data?.proceeds ?? 0).toLocaleString()} cr (${Number(response.data?.unitPrice ?? 0).toLocaleString()} cr/unit)${Number(response.data?.boostBonus ?? 0) > 0 ? ` — incl. +${Number(response.data.boostBonus).toLocaleString()} cr Credit Booster` : ''}.`
              );
            }
            // Same settle idiom as clean sales: real wallet/turns via listener.
            resetOptimisticUpdates();
            await loadPortInfo();
          } else {
            toast.error('No Sale', response.message || 'Unable to sell contraband here.');
          }
        } catch (err) {
          toast.error('No Sale', 'Something went wrong. Try again.');
        } finally {
          setTrading(null);
        }
      },
    });
  };

  const isTradingPost = portInfo?.port?.archetype === 'trading_post' || portInfo?.port?.type === 'trading_post';
  const commodities = portInfo ? Object.entries(portInfo.port.stock) : [];

  return (
    <SubScreen
      title="Trading"
      emoji="📈"
      subtitle={loading ? 'Loading…' : `${portInfo?.port?.name || currentPort?.name || 'Unknown Port'}${isTradingPost ? ' · 🏪 Player Trading Post · Buy Only' : ''}`}
      value={trading ? 'Processing…' : '1 turn'}
      onBack={onBack}
      backLabel="Port"
    >
      {loading ? (
        <LoadingState panels={2} />
      ) : error ? (
        <ErrorState message={error} onRetry={loadPortInfo} />
      ) : (
        <>
          {/* Price band (factions §4): the ONE domain modifier, shown as a banner in the faction's colour. */}
          {portInfo?.reputationPricing && (
            <StatusBanner
              accent={portInfo.reputationPricing.percentage < 0 ? 'economy' : 'danger'}
              emoji={portInfo.reputationPricing.percentage < 0 ? '🤝' : '⚖️'}
              title={portInfo.reputationPricing.label}
            />
          )}

          <Panel title="Market" emoji="📈" value={`${commodities.length} goods`}>
            {commodities.map(([commodity, stock]) => {
              const buyPrice  = portInfo.port.prices[commodity]?.buy || 0;
              const sellPrice = portInfo.port.prices[commodity]?.sell || 0;
              // Per-commodity port mode (specialist ports are one-sided): sells=false
              // means the port never sells this to players — it only buys. Legacy
              // payloads don't carry the flag, so only an explicit false hides Buy.
              const sells     = portInfo.port.prices[commodity]?.sells !== false;
              const holds     = getCommodityHolds(commodity);
              const freeHolds = Math.max(0, (portInfo.shipHolds?.max || 0) - (portInfo.shipHolds?.used || 0));
              // Server volume map (screens.ship.cargoVolumes); unknown key = 1, the server's own fallback.
              const volumePerUnit = portInfo.cargoVolumes?.[commodity] ?? 1;

              return (
                <CommodityRow
                  key={commodity}
                  commodity={commodity.charAt(0).toUpperCase() + commodity.slice(1)}
                  buyPrice={buyPrice}
                  sellPrice={isTradingPost ? 0 : sellPrice}
                  stock={stock as number}
                  holds={holds}
                  freeHolds={freeHolds}
                  volumePerUnit={volumePerUnit}
                  sells={sells}
                  pressure={portInfo.port.pressure?.[commodity]}
                  onBuy={(amount) => handleBuy(commodity, amount)}
                  onSell={isTradingPost ? () => {} : (amount) => handleSell(commodity, amount)}
                />
              );
            })}
          </Panel>

          {/* Hot Cargo — premium contraband sales (smuggling spec §3). Hidden
              at fence sectors: the Black Market screen owns flat & safe sales
              there, and the quote's atFence flag says which world we're in. */}
          {hotCargoVisible && contrabandLots.length > 0 && contrabandQuote && (
            <Panel
              title="Hot Cargo"
              emoji="🔴"
              accent="danger"
              value={`${contrabandLots.reduce((n: number, l: any) => n + l.units, 0)} aboard`}
              subtitle={contrabandQuote.atFence
                ? 'A fence operates in this sector — sell your contraband on the Black Market screen, flat rate, no scan.'
                : `Street sale at a premium — customs inspects ${contrabandQuote.scanPercent}% of sales here. Caught = the units are seized plus a fine.`}
              collapsible
              storageKey="port.hotCargo"
            >
              {!contrabandQuote.atFence && contrabandLots.map((lot: any) => {
                const quoted = (contrabandQuote.rows ?? []).find((r: any) => r.key === lot.commodity) ?? {
                  name: String(lot.commodity).replace(/_/g, ' '),
                  unitPrice: 0,
                };
                const qty = Math.min(hotQty[lot.commodity] || lot.units, lot.units);
                const busy = trading === `hot:${lot.commodity}`;
                return (
                  <View key={`hot:${lot.commodity}`} style={styles.hotRow}>
                    <View style={styles.hotInfo}>
                      <Text style={styles.hotName}>{quoted.name}</Text>
                      <Text style={styles.hotMeta}>{lot.units} aboard · ≈{Number(quoted.unitPrice || 0).toLocaleString()} cr/unit</Text>
                    </View>
                    <TouchableOpacity style={styles.qtyBtn} onPress={() => setHotQty(prev => ({ ...prev, [lot.commodity]: Math.max(1, qty - 1) }))} disabled={qty <= 1}>
                      <Text style={styles.qtyBtnText}>−</Text>
                    </TouchableOpacity>
                    <Text style={styles.qtyValue}>{qty}</Text>
                    <TouchableOpacity style={styles.qtyBtn} onPress={() => setHotQty(prev => ({ ...prev, [lot.commodity]: Math.min(lot.units, qty + 1) }))} disabled={qty >= lot.units}>
                      <Text style={styles.qtyBtnText}>+</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={[styles.hotSellBtn, (busy || !!trading) && styles.controlDisabled]} onPress={() => handleHotSale(lot, quoted)} disabled={!!trading} accessibilityRole="button">
                      <Text style={styles.hotSellBtnText}>{busy ? '…' : `Sell ${qty}`}</Text>
                    </TouchableOpacity>
                  </View>
                );
              })}
            </Panel>
          )}
        </>
      )}

      {/* Arrest-at-dock (factions §14): the seizure already committed server-
          side; dismissing reloads so cleared warrants + prices refresh. */}
      <ArrestModal
        visible={!!arrest}
        arrest={arrest}
        onDismiss={() => {
          setArrest(null);
          loadPortInfo();
        }}
      />
    </SubScreen>
  );
};

const styles = StyleSheet.create({
  commodity: { paddingBottom: SPACING.SM, marginBottom: SPACING.XS, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  quoteCol: { alignItems: 'flex-end', marginLeft: SPACING.SM, flexShrink: 1, maxWidth: '48%' },
  quoteValue: { ...TEXT.PANEL_VALUE, textAlign: 'right' },
  badge: { ...TEXT.DIM, fontWeight: '700', letterSpacing: 0.5, borderWidth: 1, borderColor: COLORS.TEXT_SECONDARY, borderRadius: RADIUS.SM, paddingHorizontal: 6, paddingVertical: 2, marginBottom: 2, fontSize: 10 },
  badgeWarn: { color: COLORS.GOLD, borderColor: COLORS.GOLD },
  notSoldNote: { ...TEXT.ROW_DETAIL, fontStyle: 'italic', marginTop: SPACING.XS },
  controlDisabled: { opacity: 0.35 },
  tradeRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.SM, marginTop: SPACING.SM },
  tradeRowLabel: { ...TEXT.DIM, fontWeight: '600', width: 28, flexShrink: 0 },
  amountInput: {
    flex: 1,
    minWidth: 0,
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.SM,
    paddingHorizontal: 12,
    paddingVertical: 8,
    color: COLORS.TEXT_PRIMARY,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
  },
  maxButton: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.BORDER },
  maxButtonText: { color: COLORS.TEXT_SECONDARY, fontWeight: '600', fontSize: 12 },
  buyButton: { backgroundColor: COLORS.TEAL, paddingHorizontal: 16, paddingVertical: 8, borderRadius: RADIUS.SM },
  buyButtonText: { ...TEXT.BUTTON, fontSize: 13 },
  sellButton: { paddingHorizontal: 16, paddingVertical: 8, borderRadius: RADIUS.SM, borderWidth: 1, borderColor: COLORS.TEAL },
  sellButtonText: { color: COLORS.TEAL, fontWeight: '700', fontSize: 13 },
  hotRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: SPACING.SM, gap: 6 },
  hotInfo: { flex: 1 },
  hotName: { ...TEXT.ROW_TITLE, textTransform: 'capitalize' },
  hotMeta: { ...TEXT.ROW_DETAIL },
  qtyBtn: { width: 28, height: 28, borderRadius: RADIUS.SM, backgroundColor: COLORS.BACKGROUND, alignItems: 'center', justifyContent: 'center' },
  qtyBtnText: { color: COLORS.TEXT_PRIMARY, fontSize: 16, fontWeight: '700' },
  qtyValue: { ...TEXT.ROW_TITLE, minWidth: 24, textAlign: 'center' },
  hotSellBtn: { backgroundColor: COLORS.RED, borderRadius: RADIUS.SM, paddingHorizontal: 12, paddingVertical: 8, marginLeft: 4 },
  hotSellBtnText: { ...TEXT.BUTTON, fontSize: 13 },
});
