import React, { useState } from 'react';
import { planetGarrison, planetGarrisonWithdraw, planetLayMines, planetLoadArmory } from '../../../services/actions';
import { isPg } from '../../../services/backend';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, Field, FieldRow, KV, Note, Panel, PanelSection, Stepper } from '../ui';
import type { PlanetData, PlanetPanelProps } from './types';

/** Which of the three defence units this caller may see (mirrors the old per-section guards). */
export function defenseVisibility(planet: PlanetData, isPlanetOwner: boolean) {
  const garrison = isPg() ? !!(planet.garrisonDeploy || planet.garrisonWithdraw) : !!planet.canManage;
  const mines = !!planet.canManage && !!planet.mineLayRules;
  const armory = !!planet.armory;
  void isPlanetOwner;
  return { garrison, mines, armory, any: garrison || mines || armory };
}

/**
 * Defense (3.0 E4, registry key `planet.defense`, accent danger, collapsed).
 * Garrison + Lay Mines + Armory grouped into one Panel; each sub-section
 * keeps its own guard, inputs and procedure call:
 *   - Garrison: planetGarrison / planetGarrisonWithdraw (#409 rights per caller)
 *   - Lay Mines: planetLayMines (planet-sector-defense spec §7, pg only)
 *   - Armory: planetLoadArmory (#376, owner/corp only)
 */
export const PlanetDefensePanel: React.FC<PlanetPanelProps & { planetName?: string; isPlanetOwner: boolean }> = ({ planetId, planet, planetName, isPlanetOwner, reloadPlanet, reloadShip }) => {
  const { playerProfile, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const inventory = playerProfile?.inventory ?? { fighters: 0, workers: 0, beacons: 0, mines: 0, goodsCloakingDevices: 0 };
  const show = defenseVisibility(planet, isPlanetOwner);

  const [garrisonCount, setGarrisonCount] = useState('');
  const [withdrawGarrisonCount, setWithdrawGarrisonCount] = useState('');
  const [deploying, setDeploying] = useState(false);
  /** Lay Mines quantity picker (spec §7) — starts at 1, clamped to maxLayable. */
  const [mineCount, setMineCount] = useState(1);
  const [layingMines, setLayingMines] = useState(false);
  const [armoryFighters, setArmoryFighters] = useState('');
  const [armoryTorps, setArmoryTorps] = useState('');
  const [loadingArmory, setLoadingArmory] = useState(false);

  if (!show.any) return null;

  const deployGarrison = async () => {
    const count = parseInt(garrisonCount);
    if (isNaN(count) || count <= 0) { toast.error('Error', 'Enter a valid number'); return; }
    setDeploying(true);
    try {
      const resp = await planetGarrison({ planetId, fighterCount: count });
      if (resp.ok) {
        toast.success('Garrison Deployed', `${count} fighters stationed on ${planetName}.`);
        setGarrisonCount('');
        await reloadPlanet();
        await reloadShip();
      } else {
        toast.error('Failed', resp.message || 'Could not deploy garrison');
      }
    } catch (e: any) { toast.error('Error', e.message || 'Deploy failed'); }
    finally { setDeploying(false); }
  };

  // Withdraw garrison fighters back to inventory (issue #818)
  const withdrawGarrison = async () => {
    const count = parseInt(withdrawGarrisonCount);
    if (isNaN(count) || count <= 0) { toast.error('Error', 'Enter a valid number'); return; }
    setDeploying(true);
    try {
      const resp = await planetGarrisonWithdraw({ planetId, fighterCount: count });
      if (resp.ok) {
        toast.success('Garrison Withdrawn', `${count} fighters returned to your inventory.`);
        setWithdrawGarrisonCount('');
        await reloadPlanet();
        await refreshProfile();
      } else {
        toast.error('Failed', resp.message || 'Could not withdraw garrison');
      }
    } catch (e: any) { toast.error('Error', e.message || 'Withdraw failed'); }
    finally { setDeploying(false); }
  };

  // Lay Mines — planet-sector-defense spec §7. Garrison fighters + credits
  // become ORDINARY sector mines: same triggers, same caps, same decay, same
  // ordnance.attack. One-way, and the fighters leave the siege garrison.
  const rules = planet.mineLayRules ?? null;
  const maxLay = rules ? Math.max(0, Math.min(rules.maxLayable, rules.maxPerLay)) : 0;
  const qty = Math.max(1, Math.min(mineCount, Math.max(1, maxLay)));
  const fighterCost = rules ? qty * rules.fightersPerMine : 0;
  const mineCreditCost = rules ? qty * rules.creditCost : 0;
  const minesDisabled = !rules || !rules.canLay || maxLay < 1 || layingMines;

  const layMines = () => {
    if (!rules) return;
    confirm({
      title: 'Lay Mines',
      message:
        `Lay ${qty} ${qty === 1 ? 'mine' : 'mines'} in this sector?\n\n` +
        `Cost: ${fighterCost} garrison fighters + ${mineCreditCost.toLocaleString()} credits.\n` +
        `The garrison drops to ${Math.max(0, planet.garrison.fighters - fighterCost)} fighters and the planet defends worse.\n\n` +
        'Laid mines cannot be recalled.',
      confirmText: 'Lay Mines',
      onConfirm: async () => {
        setLayingMines(true);
        try {
          const resp = await planetLayMines({ planetId, mines: qty });
          if (resp.ok) {
            toast.success('Mines Laid', `${resp.data?.mines ?? qty} mines armed in this sector. Garrison: ${resp.data?.garrison ?? '—'} fighters.`);
            setMineCount(1);
            await reloadPlanet();
            await refreshProfile();
          } else {
            toast.error('Failed', resp.message || 'Could not lay mines');
          }
        } catch (e: any) {
          toast.error('Error', e.message || 'Minelaying failed');
        } finally {
          setLayingMines(false);
        }
      },
    });
  };

  // Armory — #376. The barracks builds torpedoes into the armory and fighters
  // into the garrison; a landed ship loads both. Fighters only come from ABOVE
  // the standing reserve, so the planet keeps a defence.
  const a = planet.armory ?? null;
  const room = a?.shipRoom ?? null;
  const maxFighters = a && room ? Math.min(a.loadableFighters, room.fighters) : 0;
  const maxTorps = a && room ? Math.min(a.torps, room.torps) : 0;
  const parse = (v: string, max: number) => {
    if (v.trim() === '') return max;
    const n = parseInt(v, 10);
    return isNaN(n) ? 0 : Math.max(0, Math.min(n, max));
  };
  const wantFighters = parse(armoryFighters, maxFighters);
  const wantTorps = parse(armoryTorps, maxTorps);
  const armoryDisabled = !a || !a.canLoad || loadingArmory || wantFighters + wantTorps < 1;

  const loadArmory = async () => {
    setLoadingArmory(true);
    try {
      const resp = await planetLoadArmory({ planetId, fighters: wantFighters, torps: wantTorps });
      if (resp.ok) {
        const loaded = resp.data?.loaded ?? { fighters: 0, torps: 0 };
        toast.success('Armory Loaded', `${loaded.fighters} fighters and ${loaded.torps} torpedoes aboard.`);
        setArmoryFighters('');
        setArmoryTorps('');
        await reloadPlanet();
        await reloadShip();
        await refreshProfile();
      } else {
        toast.error('Failed', resp.message || 'Could not load from the armory');
      }
    } catch (e: any) {
      toast.error('Error', e.message || 'Armory load failed');
    } finally {
      setLoadingArmory(false);
    }
  };

  return (
    <Panel title="Defense" emoji="⚔️" accent="danger" value={`${planet.garrison.fighters} / ${planet.garrison.fightersCap}`} collapsible storageKey="planet.defense" defaultCollapsed>
      {show.garrison && (
        <>
          <PanelSection title="Garrison" />
          <KV label="Fighters deployed" value={`${planet.garrison.fighters} / ${planet.garrison.fightersCap}`} />
          {isPg() && !planet.garrisonDeploy ? null : inventory.fighters > 0 ? (
            <>
              <Note>Available: {inventory.fighters} Security Personnel</Note>
              <FieldRow>
                <Field flex placeholder="How many to deploy" keyboardType="numeric" value={garrisonCount} onChangeText={setGarrisonCount} />
                <Button block={false} style={{ marginTop: 0 }} label={deploying ? 'Deploying…' : 'Deploy'} onPress={() => void deployGarrison()} disabled={deploying} />
              </FieldRow>
            </>
          ) : (
            <Note>No Security Personnel in inventory. Hire fighters at a starport.</Note>
          )}
          {isPg() && !isPlanetOwner && planet.garrisonDeploy && <Note>Fighters you deploy here join your corpmate's garrison.</Note>}
          {planet.garrison.fighters > 0 && (!isPg() || planet.garrisonWithdraw) && (
            <>
              <Note>Withdraw fighters back to your Security Personnel inventory:</Note>
              <FieldRow>
                <Field flex placeholder="How many to withdraw" keyboardType="numeric" value={withdrawGarrisonCount} onChangeText={setWithdrawGarrisonCount} />
                <Button block={false} style={{ marginTop: 0 }} label={deploying ? 'Working…' : 'Withdraw'} onPress={() => void withdrawGarrison()} disabled={deploying} />
              </FieldRow>
            </>
          )}
        </>
      )}

      {show.mines && rules && (
        <>
          <PanelSection title="💣 Lay mines" />
          <Note>
            Convert garrison fighters into proximity mines in this planet's sector. The mines behave exactly like bought ones — they arm on entry, decay over time, and can be cleared by attackers. The fighters do not come back, and a smaller garrison defends the planet worse.
          </Note>
          <KV label="Mines in this sector" value={`${rules.sectorMines} / ${rules.sectorCap}`} />
          <KV label="Cost per mine" value={`${rules.fightersPerMine} fighters + ${rules.creditCost.toLocaleString()} cr`} />
          {rules.canLay && maxLay > 0 ? (
            <>
              <Stepper value={qty} min={1} max={maxLay} onChange={setMineCount} caption={`${qty === 1 ? 'mine' : 'mines'} (max ${maxLay})`} />
              <Note tone="body" center>Costs {fighterCost} garrison fighters + {mineCreditCost.toLocaleString()} cr</Note>
              <Note center>Garrison after: {Math.max(0, planet.garrison.fighters - fighterCost)} fighters</Note>
            </>
          ) : (
            <Note tone="warn">{rules.blockedReason ?? 'No mines can be laid here right now'}</Note>
          )}
          <Button
            tone="danger"
            label={layingMines ? 'Laying…' : rules.canLay && maxLay > 0 ? `Lay ${qty} ${qty === 1 ? 'Mine' : 'Mines'}` : 'Unavailable'}
            onPress={layMines}
            disabled={minesDisabled}
          />
        </>
      )}

      {show.armory && a && (
        <>
          <PanelSection title="🚀 Armory" />
          <Note>
            The barracks builds fighters into the garrison and torpedoes into the armory every cycle. Land here to load them onto your ship. The garrison always keeps a reserve to defend the planet.
          </Note>
          <KV label="Torpedoes" value={`${a.torps} / ${a.torpCap} (+${a.torpsPerTick}/cycle)`} />
          <KV label="Spare fighters" value={`${a.loadableFighters} (+${a.fightersPerTick}/cycle)`} />
          <KV label="Garrison reserve" value={`${a.garrisonReserve} fighters`} />
          {room && <KV label="Room aboard" value={`${room.fighters} fighters · ${room.torps} torps`} />}
          {a.canLoad ? (
            <>
              <FieldRow>
                <Field flex placeholder={`Fighters (max ${maxFighters})`} keyboardType="numeric" value={armoryFighters} onChangeText={setArmoryFighters} />
                <Field flex placeholder={`Torps (max ${maxTorps})`} keyboardType="numeric" value={armoryTorps} onChangeText={setArmoryTorps} />
              </FieldRow>
              <Note>Leave a box empty to load as many as fit. Costs {a.turnCost} {a.turnCost === 1 ? 'turn' : 'turns'}.</Note>
            </>
          ) : (
            <Note tone="warn">{a.blockedReason ?? 'Nothing to load right now'}</Note>
          )}
          <Button
            label={loadingArmory ? 'Loading…' : a.canLoad ? `Load ${wantFighters} fighters · ${wantTorps} torps` : 'Unavailable'}
            onPress={() => void loadArmory()}
            disabled={armoryDisabled}
          />
        </>
      )}
    </Panel>
  );
};
