import React, { useState } from 'react';
import { planetRefillTradingPost } from '../../../services/actions';
import { useToast } from '../../contexts/ToastContext';
import { Button, Chips, Field, FieldRow, KV, Note, Panel } from '../ui';
import type { TradingPostModel } from './tradingPostModel';
import { titleCase, type Commodity, type PlanetPanelProps } from './types';

const COMMODITIES: Commodity[] = ['fuel', 'organics', 'equipment'];

/**
 * Trading Post header + Stock Levels (3.0 E4, registry key `planet.tp-stock`).
 * The post's level/throughput line as the Panel header, real per-commodity
 * stock from the backend (#1034; pg stock is uncapped — no "/cap"), and the
 * Refill control (planetRefillTradingPost — pg per-commodity from planet
 * storage, v2.0.7 #4; legacy restocks everything at once).
 */
export const TradingPostStockPanel: React.FC<PlanetPanelProps & { tp: TradingPostModel }> = ({ planet, tp, reloadPlanet }) => {
  const { toast } = useToast();
  const [refillCommodity, setRefillCommodity] = useState<Commodity>('fuel');
  const [refillUnits, setRefillUnits] = useState('');
  const [refilling, setRefilling] = useState(false);
  const { pg, rules, level, currentCfg, discountLabel } = tp;

  const handleRefillTradingPost = async () => {
    let params: { planetId: string; commodity?: Commodity; units?: number } = { planetId: planet.id };
    if (pg) {
      const units = parseInt(refillUnits);
      if (isNaN(units) || units <= 0) { toast.error('Error', 'Enter how many units to move'); return; }
      if ((planet.storage[refillCommodity] ?? 0) < units) {
        toast.error('Not Enough Stored', `Only ${planet.storage[refillCommodity] ?? 0} ${refillCommodity} in planet storage.`);
        return;
      }
      params = { planetId: planet.id, commodity: refillCommodity, units };
    }
    setRefilling(true);
    try {
      const response = await planetRefillTradingPost(params);
      if (response.ok) {
        toast.success('Refilled', response.data?.message || 'Trading Post restocked from planet storage.');
        setRefillUnits('');
        await reloadPlanet();
      } else {
        toast.error('Cannot Refill', response.message || 'Refill failed');
      }
    } catch (err: any) {
      toast.error('Error', err.message || 'Refill failed');
    } finally {
      setRefilling(false);
    }
  };

  return (
    <Panel
      title={planet.tradingPostName ?? 'Trading Post'}
      emoji="🏪"
      accent="economy"
      value={`Level ${level}`}
      subtitle={
        currentCfg
          ? pg
            ? `Sells up to ${currentCfg.unitsPerTick ?? ''} units per 4h tick • ${discountLabel} below regional prices`
            : `${currentCfg.stockCap ?? 0} units cap • ${currentCfg.discountPct * 100}% below standard • 80% revenue`
          : undefined
      }
      collapsible
      storageKey="planet.tp-stock"
    >
      {planet.tradingPostStock
        ? COMMODITIES.map((c) => (
            <KV key={c} label={titleCase(c)} value={`${planet.tradingPostStock![c].toLocaleString()}${planet.tradingPostStockCap ? ` / ${(planet.tradingPostStockCap[c] ?? 0).toLocaleString()}` : ''}`} />
          ))
        : null}
      {pg ? (
        <>
          <Note>
            {rules?.autoRestock
              ? `The 4-hour tick restocks the counter from planet storage (up to ${((rules.restockUnitsPerLevelPerTick ?? 0) * (planet.tradingPostLevel || 1)).toLocaleString()} units, ${((rules.stockCapPerLevel ?? 0) * (planet.tradingPostLevel || 1)).toLocaleString()} per commodity max) and then sells it. Use Refill below only to top up early.`
              : 'Move commodities from planet storage to the sale counter — the 4-hour tick sells them automatically.'}
          </Note>
          <Note>
            {planet.tradingPostLocalPort
              ? `Sells into ${planet.tradingPostLocalPort.name} at its live price — heavy selling lowers what it pays.`
              : 'No port in this sector — the counter sells at the market-floor price.'}
            {rules?.tillAutoBankPct ? ` ${Math.round(rules.tillAutoBankPct * 100)}% of the till banks to you every tick; the rest waits here (and can be robbed).` : ''}
          </Note>
          <Chips options={COMMODITIES.map((c) => ({ id: c, label: `${titleCase(c)} (stored: ${(planet.storage[c] ?? 0).toLocaleString()})` }))} value={refillCommodity} onChange={setRefillCommodity} />
          <FieldRow>
            <Field flex placeholder="Units to move" keyboardType="numeric" value={refillUnits} onChangeText={setRefillUnits} />
            <Button block={false} style={{ marginTop: 0 }} tone="ghost" label="Refill" onPress={() => void handleRefillTradingPost()} busy={refilling} />
          </FieldRow>
        </>
      ) : (
        <>
          <Note>Stock refills automatically every 4 hours from planet storage.</Note>
          <Button tone="ghost" label="Refill Now" onPress={() => void handleRefillTradingPost()} busy={refilling} />
        </>
      )}
    </Panel>
  );
};
