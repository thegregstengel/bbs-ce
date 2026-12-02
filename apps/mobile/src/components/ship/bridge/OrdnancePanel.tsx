import type { OrdnanceMineActionsOutput as MineActionsReadout } from '@bbs/contracts'; // type-only, erased
import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  deployablesGetDeployed,
  navDeployOrdnance,
  ordnanceDeployKinds,
  ordnanceMineActions,
  ordnanceRecoverMines,
  ordnanceSweepMines,
} from '../../../../services/actions';
import { useToast } from '../../../contexts/ToastContext';
import { TEXT } from '../../../theme';
import { Collapsible, EmptyState, Row, Panel, useCollapsed } from '../../ui';
import { ActionButton, ChoiceChips, Hint, QtyStepper, TextLink } from '../controls';

/**
 * Ordnance — registry key `bridge.ordnance` (3.0 E3, #509).
 *
 * Deploy any catalog kind (mines, drones, turrets, buoys, cloak fields —
 * v2.0.13): the roster (kinds, names, counts aboard, room) is server-
 * supplied and the deploy gates are server-enforced with their reasons
 * surfaced verbatim. #371 recover/sweep for the current sector. The
 * deployed-across-sectors list (#945) folds inside, collapsible.
 *
 * Owns its own loads: the roster + readout refresh on mount and whenever
 * `refreshKey` changes (the screen passes isVisible + shipRefreshKey so a
 * Supply run is felt immediately), exactly as the old Bridge-tab effect did.
 */
export interface OrdnancePanelProps {
  sectorId: string | null | undefined;
  refreshKey: string;
  onChanged: () => Promise<void> | void;
}

// Per-deploy quantity cap — mirrors ordnanceDeployInput.quantity.max(1000) in
// @bbs/contracts (the RN bundle doesn't import contracts at runtime). Without
// this clamp, Max with >1000 units aboard sent a quantity the server rejects.
const MAX_MINE_DEPLOY = 1000;

/** One ordnance kind the captain may deploy — everything comes off the wire. */
interface DeployKind {
  kind: string;
  itemKey: string;
  name: string;
  price: number;
  /** Vestigial: the per-transaction cap was removed. Still on the wire. */
  maxPerTxn: number;
  aboard: number;
  /** Server-computed deploy room at the current sector (ordnance.headroom); null = unknown. */
  room: {
    remaining: number;
    sectorCap: number;
    sectorDeployed: number;
    playerCap: number;
    playerDeployed: number;
  } | null;
}

interface DeployedRow {
  sectorId: string;
  sectorNum: string;
  kind?: string;
  /** Catalog display name (server-sent) — no client-side key guessing. */
  name?: string;
  mines: number;
  expiresAt?: string | null;
  /** "−2%/day · ~19 in 7d · gone in 96d"; null when the kind never decays. */
  decaySummary?: string | null;
}

/** Presentation only — the kind keys and names are the server's. */
const ORDNANCE_ICONS: Record<string, string> = {
  mines: '💣',
  sentry_drones: '🤖',
  turrets: '🔫',
  sensor_buoys: '📡',
  cloak_fields: '🫥',
};
const ORDNANCE_BLURBS: Record<string, string> = {
  mines: 'Detonate on hostile entry — the only ordnance that fires by itself.',
  sentry_drones: 'Passive armed presence. Must be cleared by a deliberate attack.',
  turrets: 'Heaviest passive presence in the catalog. Slow to shift.',
  sensor_buoys: 'Quiet watchers — no teeth, but they tell you who enters the sector.',
  cloak_fields: 'Retired — has no effect and is no longer sold. Expires on a timer.',
};

export const OrdnancePanel: React.FC<OrdnancePanelProps> = ({ sectorId, refreshKey, onChanged }) => {
  const { toast, confirm } = useToast();
  const [deployKinds, setDeployKinds] = useState<DeployKind[]>([]);
  const [selectedKind, setSelectedKind] = useState<string>('mines');
  const [deployingOrdnance, setDeployingOrdnance] = useState(false);
  const [mineQty, setMineQty] = useState(1); // #980 — deploy multiple units
  // #371 — recover/sweep readout for the CURRENT sector (server-decided).
  const [mineReadout, setMineReadout] = useState<MineActionsReadout | null>(null);
  const [mineActionBusy, setMineActionBusy] = useState(false);
  const [deployed, setDeployed] = useState<DeployedRow[]>([]);
  const [deployedCollapsed, setDeployedCollapsed] = useCollapsed('bridge.ordnance.deployed', true);
  const [deployedLoading, setDeployedLoading] = useState(false);
  const [deployedError, setDeployedError] = useState<string | null>(null);

  const selectedDeployKind = deployKinds.find((k) => k.kind === selectedKind) ?? null;
  const kindAboard = selectedDeployKind?.aboard ?? 0;
  const kindRoom = selectedDeployKind?.room ?? null;
  // Upper bound for the picker: what's aboard, what the server says fits
  // here (caps are never mirrored client-side), and the input schema max.
  const kindMaxDeploy = Math.max(1, Math.min(kindAboard || 1, kindRoom ? kindRoom.remaining || 1 : MAX_MINE_DEPLOY, MAX_MINE_DEPLOY));

  // #1090 — hold-to-repeat for the qty +/- buttons. Holds an interval that
  // steps the quantity while the button is pressed (accelerating after a beat).
  const holdRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopHold = () => {
    if (holdRef.current) {
      clearInterval(holdRef.current);
      holdRef.current = null;
    }
  };
  const startHold = (delta: number) => {
    stopHold();
    const maxUnits = kindMaxDeploy;
    const step = () => setMineQty((q) => Math.max(1, Math.min(maxUnits, q + delta)));
    step(); // immediate first step on press
    let ticks = 0;
    holdRef.current = setInterval(() => {
      ticks++;
      // Accelerate: after ~1s of holding, step by 5 instead of 1.
      setMineQty((q) => Math.max(1, Math.min(maxUnits, q + delta * (ticks > 6 ? 5 : 1))));
    }, 150);
  };
  useEffect(() => () => stopHold(), []); // clear any hold interval on unmount

  /** The deployable roster + counts aboard — all of it server-supplied. */
  const loadDeployKinds = async () => {
    try {
      const res = await ordnanceDeployKinds();
      if (res?.ok) {
        const kinds = (res.data?.kinds ?? []) as DeployKind[];
        setDeployKinds(kinds);
        // Land on something the captain actually carries.
        setSelectedKind((current) => {
          if (kinds.some((k) => k.kind === current && k.aboard > 0)) return current;
          const stocked = kinds.find((k) => k.aboard > 0);
          return stocked ? stocked.kind : current;
        });
      }
    } catch {
      // Non-fatal: the card falls back to "nothing aboard" copy.
    }
  };

  /** #371 — what the mine verbs can do here. Failing to load hides the controls. */
  const loadMineReadout = async () => {
    try {
      const res = await ordnanceMineActions();
      setMineReadout(res?.ok ? (res.data as MineActionsReadout) : null);
    } catch {
      setMineReadout(null);
    }
  };

  // Load the player's deployed ordnance across all sectors (#945 follow-up).
  const loadDeployed = async () => {
    setDeployedLoading(true);
    try {
      const res = await deployablesGetDeployed();
      if (res?.ok) {
        setDeployed(res.data?.deployedSectors || []);
        setDeployedError(null);
      } else {
        // v2.0.7: the bare catch rendered "No mines currently deployed" over
        // a failed load — surface it with a retry instead.
        setDeployedError(res?.message || 'Failed to load deployed ordnance');
      }
    } catch (e) {
      setDeployedError('Failed to load deployed ordnance');
    }
    setDeployedLoading(false);
  };

  useEffect(() => {
    void loadDeployKinds();
    void loadMineReadout();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  // The deployed list loads on expand (and on mount when remembered open).
  useEffect(() => {
    if (!deployedCollapsed) void loadDeployed();
  }, [deployedCollapsed]);

  /**
   * Deploy any ordnance kind. The server owns every gate (no-deploy zones,
   * sector cap, player cap, empty hold) — its message is surfaced verbatim so
   * the captain learns WHICH limit stopped them, not "failed".
   */
  const handleDeploy = (quantity: number) => {
    if (!sectorId) {
      toast.error('Error', 'Unable to determine current sector');
      return;
    }
    const row = selectedDeployKind;
    if (!row) return;
    const qty = Math.max(1, Math.floor(quantity));
    const label = `${qty} ${row.name}${qty === 1 ? '' : 's'}`;
    confirm({
      title: `Deploy ${row.name}`,
      message:
        `Deploy ${label} in this sector?\n\n${ORDNANCE_BLURBS[row.kind] ?? 'Passive presence — enemies must clear it deliberately.'}` +
        '\n\nDeploying costs a turn and drops your ship cloak.',
      confirmText: 'Deploy',
      onConfirm: async () => {
        setDeployingOrdnance(true);
        try {
          const res = await navDeployOrdnance({ kind: row.kind, quantity: qty });
          // res.ok is only the transport envelope (true whenever the call
          // didn't throw). The backend's real success/failure lives in
          // res.data.ok — a rejected precondition returns { ok: false, message }
          // there. Gating on res.ok alone showed a false "success" while
          // nothing deployed (#1004).
          const body = res?.data;
          if (res.ok && body?.ok) {
            const deployedQty = body.data?.quantity ?? qty;
            toast.success(`${row.name} Deployed`, `${deployedQty} deployed in current sector — ${body.data?.remaining ?? 0} left aboard.`);
            setMineQty(1);
            await onChanged();
            void loadDeployKinds();
            void loadDeployed();
            void loadMineReadout();
          } else {
            // The specific reason (region, ring, starport, cap, empty hold).
            toast.error('Deploy Failed', body?.message || res.message || 'Failed to deploy ordnance');
          }
        } catch (err: any) {
          toast.error('Error', err?.message || 'Failed to deploy ordnance');
        }
        setDeployingOrdnance(false);
      },
    });
  };

  const handleRecover = () => {
    const r = mineReadout;
    if (!r || !r.canRecover) return;
    confirm({
      title: 'Recover Mines',
      message:
        `Pull all ${r.ownMines} of your mines in sector ${r.sectorNumber} back into the hold?\n\n` +
        `Costs ${r.recoverTurnCost} turn${r.recoverTurnCost === 1 ? '' : 's'} and drops your ship cloak. ` +
        'Mines in the hold never decay — redeploy them wherever they will bite.',
      confirmText: 'Recover',
      onConfirm: async () => {
        setMineActionBusy(true);
        try {
          const res = await ordnanceRecoverMines();
          if (res.ok) {
            toast.success('Mines Recovered', `${res.data.recovered} back aboard — ${res.data.aboard} in the hold.`);
            await onChanged();
            void loadDeployKinds();
            void loadDeployed();
          } else {
            toast.error('Recover Failed', res.message || 'Unable to recover your mines');
          }
        } catch (err: any) {
          toast.error('Error', err?.message || 'Unable to recover your mines');
        }
        await loadMineReadout();
        setMineActionBusy(false);
      },
    });
  };

  const handleSweep = () => {
    const r = mineReadout;
    if (!r || !r.canSweep) return;
    const torps = r.sweepable * r.torpsPerMine;
    confirm({
      title: 'Sweep Minefield',
      message:
        `Clear ${r.sweepable} of the ${r.hostileMines} hostile mines here?\n\n` +
        `Costs ${torps} torpedo${torps === 1 ? '' : 'es'} and ${r.sweepTurnCost} turn${r.sweepTurnCost === 1 ? '' : 's'}. ` +
        "Sweeping another captain's field is hostile: it drops your cloak and the owner is told who swept it.",
      confirmText: 'Sweep',
      destructive: true,
      onConfirm: async () => {
        setMineActionBusy(true);
        try {
          const res = await ordnanceSweepMines();
          if (res.ok) {
            toast.success('Field Swept', `${res.data.swept} mines cleared — ${res.data.minesRemaining} left here.`);
            await onChanged();
          } else {
            toast.error('Sweep Failed', res.message || 'Unable to sweep the minefield');
          }
        } catch (err: any) {
          toast.error('Error', err?.message || 'Unable to sweep the minefield');
        }
        await loadMineReadout();
        setMineActionBusy(false);
      },
    });
  };

  const totalAboard = deployKinds.reduce((s, k) => s + k.aboard, 0);
  const deployedUnits = deployed.reduce((s, m) => s + m.mines, 0);
  const deployedSectors = new Set(deployed.map((m) => m.sectorNum)).size;

  return (
    <Panel title="Ordnance" emoji="🧨" value={`${totalAboard} aboard`} accent="danger" collapsible storageKey="bridge.ordnance">
      <Hint>Hold a sector with mines, drones, turrets or buoys. Mines fire on hostile entry; the rest sit there until somebody attacks them.</Hint>

      {deployKinds.length === 0 ? (
        <Hint>Buy at a starport's Supply shop</Hint>
      ) : (
        <View>
          <ChoiceChips
            options={deployKinds.map((k) => ({ key: k.kind, label: `${ORDNANCE_ICONS[k.kind] ?? '🧨'} ${k.name}`, detail: `${k.aboard} aboard` }))}
            value={selectedKind}
            onChange={(kind) => {
              setSelectedKind(kind);
              setMineQty(1);
            }}
          />
          {selectedDeployKind && <Hint>{ORDNANCE_BLURBS[selectedDeployKind.kind] ?? 'Passive presence — enemies must clear it deliberately.'}</Hint>}

          {kindAboard > 0 ? (
            <View>
              <QtyStepper value={mineQty} max={kindMaxDeploy} onChange={setMineQty} onHoldStart={startHold} onHoldEnd={stopHold} editable />
              <ActionButton
                label={deployingOrdnance ? 'Deploying…' : `Deploy ${mineQty} ${selectedDeployKind?.name ?? 'Unit'}${mineQty === 1 ? '' : 's'}`}
                onPress={() => handleDeploy(mineQty)}
                disabled={deployingOrdnance}
              />
              {kindRoom && (
                <Hint>
                  Room here: {kindRoom.remaining.toLocaleString()} — sector {kindRoom.sectorDeployed.toLocaleString()}/{kindRoom.sectorCap.toLocaleString()}, yours{' '}
                  {kindRoom.playerDeployed.toLocaleString()}/{kindRoom.playerCap.toLocaleString()} galaxy-wide.
                </Hint>
              )}
              <Hint>
                Costs 1 turn. Blocked in Federation space, the core sector and its ring, and starport sectors. Per-kind sector and captain caps apply — the server names the one that
                stops you.
              </Hint>
            </View>
          ) : (
            <Hint>No {selectedDeployKind?.name ?? 'units'} aboard — buy them at a starport's Supply shop.</Hint>
          )}
        </View>
      )}

      {/* #371 — your field here (recover) and, on a Patrol-line T3+ hull,
          the hostile field here (sweep). Every gate is the server's. */}
      {mineReadout && mineReadout.ownMines > 0 && (
        <Row
          emoji="💣"
          title="Your minefield here"
          detail={`${mineReadout.ownMines.toLocaleString()} mines`}
          action={{
            label: mineActionBusy ? 'Working…' : `Recover (${mineReadout.recoverTurnCost} turn)`,
            onPress: handleRecover,
            disabled: !mineReadout.canRecover || mineActionBusy,
          }}
        />
      )}
      {mineReadout && mineReadout.isSweeper && mineReadout.hostileMines > 0 && (
        <>
          <Row
            emoji="🧹"
            title="Hostile mines here"
            detail={`${mineReadout.hostileMines.toLocaleString()} — your Patrol hull can sweep them`}
            action={{
              label: mineActionBusy ? 'Working…' : `Sweep ${mineReadout.sweepable}`,
              tone: 'danger',
              onPress: handleSweep,
              disabled: !mineReadout.canSweep || mineActionBusy,
            }}
          />
          {!!mineReadout.sweepBlockedReason && <Hint>{mineReadout.sweepBlockedReason}</Hint>}
        </>
      )}

      {/* Deployed-ordnance list across sectors (#945) */}
      <Collapsible
        header={<Text style={styles.foldHeader}>Ordnance you've deployed{deployed.length > 0 ? ` · ${deployedUnits} in ${deployedSectors} sector${deployedSectors === 1 ? '' : 's'}` : ''}</Text>}
        collapsed={deployedCollapsed}
        onToggle={setDeployedCollapsed}
        accessibilityLabel={`Ordnance you've deployed — ${deployedCollapsed ? 'expand' : 'collapse'}`}
      >
        {deployedLoading ? (
          <Hint>Loading…</Hint>
        ) : deployedError ? (
          <View>
            <Hint tone="danger">⚠️ {deployedError}</Hint>
            <TextLink label="Retry" onPress={() => void loadDeployed()} />
          </View>
        ) : deployed.length === 0 ? (
          <EmptyState text="Nothing currently deployed." />
        ) : (
          <>
            {deployed.map((m) => (
              <Row
                key={`${m.sectorId}-${m.kind ?? 'mines'}`}
                title={`Sector ${m.sectorNum} · ${m.name ?? deployKinds.find((k) => k.kind === m.kind)?.name ?? m.kind ?? 'Mines'}`}
                // Decay preview (#40): the daily job shaves these stacks;
                // without the line, shrinkage reads as a bug.
                detail={m.decaySummary ?? (m.expiresAt ? `Expires ${new Date(m.expiresAt).toLocaleString()}` : undefined)}
                value={`${m.mines}`}
              />
            ))}
            {deployed.some((m) => !!m.decaySummary) && <Hint>Deployed ordnance decays every day — top up the fields you care about.</Hint>}
          </>
        )}
      </Collapsible>
    </Panel>
  );
};

const styles = StyleSheet.create({
  foldHeader: { ...TEXT.ROW_TITLE, paddingVertical: 6 },
});
