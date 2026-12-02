// registry key: port.control (3.0 E2) — federation accent, collapsed unless your corp holds it, hideable (E8).
/**
 * Port control card (W2 #358–#363) — who holds the port you're docked at,
 * its garrison, and the acts that follow a broken garrison: CAPTURE it for
 * your corp (it pays a levy every 4h tick, net of upkeep), RAZE it for loot
 * (then it can't be razed again for 7 days), or — if your corp holds it —
 * FORTIFY it with garrison fighters and RELEASE it.
 *
 * Reads `capture.status`; every number shown comes from the server.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useToast } from '../../contexts/ToastContext';
import { portCapture, portControlStatus, portFortify, portRaze, portRelease } from '../../../services/actions';
import { COLORS, SPACING, TEXT } from '../../theme';
import { Panel, PanelSection, Row } from '../ui';

interface Props {
  portId: string;
  portName: string;
  /** Bumped by the parent after a siege so the card re-reads. */
  refreshKey?: number;
  /** Called after any successful act (player state / sector refresh). */
  onChanged?: () => void;
}

const cr = (n: number) => `${Math.round(n).toLocaleString()} cr`;
const day = (iso: string) => new Date(iso).toLocaleDateString();
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export const PortControlCard: React.FC<Props> = ({ portId, portName, refreshKey, onChanged }) => {
  const { toast, confirm } = useToast();
  const [status, setStatus] = useState<any | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await portControlStatus({ portId });
    setStatus(r.ok ? r.data : null);
  }, [portId]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  if (!status || status.protected) return null;

  const run = async (fn: () => Promise<any>, title: string) => {
    setBusy(true);
    try {
      const r = await fn();
      if (r.ok) {
        toast.success(title, r.message ?? '');
        onChanged?.();
      } else {
        toast.error(title, r.message ?? 'Failed');
      }
    } finally {
      setBusy(false);
      load();
    }
  };

  const books = status.books ?? { levy: 0, upkeep: 0, net: 0 };
  const booksLine = `Holding pays ${cr(books.levy)} levy per 4h tick against ${cr(books.upkeep)} upkeep — net ${cr(books.net)} before tax income.`;
  // #362: the holder's books per day — every number from capture.status.pnl.
  const pnl = status.pnl ?? null;
  const breakEvenLine = !pnl
    ? null
    : pnl.breakEvenTradesPerDay === 0
      ? 'The levy alone covers upkeep — every trade here is profit.'
      : pnl.breakEvenTradesPerDay != null
        ? `Breaks even at ~${pnl.breakEvenTradesPerDay.toLocaleString()} trades/day (≈ ${cr(pnl.skimPerTrade ?? 0)} skim per trade).`
        : `Your levy share falls ${cr(pnl.perDay.upkeep - (pnl.perDay.holderLevy ?? pnl.perDay.levy))}/day short of upkeep — tax skim has to cover the rest.`;
  const holder = status.heldBy ? (status.heldByMyCorp ? 'your corporation' : status.heldBy.corpName ?? 'another corporation') : null;
  const holdings = status.holdings;
  const atCap = holdings ? holdings.held >= holdings.cap : true;
  const capturable = !!status.capturableUntil && !status.heldByMyCorp;
  const room = Math.max(0, status.fortifyCap - status.garrison);

  return (
    <Panel
      title="Port Control"
      emoji="🏴"
      accent="federation"
      value={holder ? `Held by ${holder}` : 'Neutral'}
      subtitle={`Garrison ${status.garrison.toLocaleString()} fighters (regrows toward ${status.seed.toLocaleString()} each tick)${status.truceUntil ? ` · truce until ${time(status.truceUntil)}` : ''}`}
      collapsible
      storageKey="port.control"
      defaultCollapsed={!status.heldByMyCorp && !capturable}
    >
      <Text style={styles.muted}>{booksLine}</Text>
      {pnl && status.heldByMyCorp ? (
        <View style={styles.pnl}>
          <PanelSection title="Holder P&L per day" />
          <Text style={styles.line}>Levy +{cr(pnl.perDay.holderLevy ?? pnl.perDay.levy)}</Text>
          {pnl.perDay.stakeDividends > 0 ? (
            <Text style={styles.muted}>(of {cr(pnl.perDay.levy)} gross — {cr(pnl.perDay.stakeDividends)} goes to silent partners)</Text>
          ) : null}
          <Text style={styles.line}>Upkeep −{cr(pnl.perDay.upkeep)}</Text>
          <Text style={styles.line}>
            Tax skim +{cr(pnl.perDay.taxSkim ?? 0)} ({(pnl.trades ?? 0).toLocaleString()} trades in the last {Math.round(pnl.windowHours)}h)
          </Text>
          <Text style={[styles.line, pnl.perDay.net >= 0 ? styles.pos : styles.neg]}>
            Net {pnl.perDay.net >= 0 ? '+' : '−'}{cr(Math.abs(pnl.perDay.net))}/day
          </Text>
          {breakEvenLine ? <Text style={styles.muted}>{breakEvenLine}</Text> : null}
        </View>
      ) : null}
      {holdings ? (
        <Text style={styles.muted}>Your corporation holds {holdings.held} of {holdings.cap} ports it can sustain.</Text>
      ) : null}
      {status.razeLockedUntil ? (
        <Text style={styles.muted}>Razed recently — can't be razed again until {day(status.razeLockedUntil)}.</Text>
      ) : null}

      {capturable ? (
        <Row
          emoji="🚩"
          title="Capture Port"
          detail={
            holdings
              ? `The garrison is broken until ${time(status.capturableUntil)}. Take it for your corporation.${holdings && atCap ? ' ⚠️ Your corporation is at its hold cap.' : ''}`
              : 'The garrison is broken — but holding a port requires a corporation. Found or join one first.'
          }
          action={{
            label: busy ? 'Working…' : 'Capture',
            disabled: busy || !holdings || atCap,
            onPress: () =>
              confirm({
                title: 'Capture Port',
                message: `Claim ${portName} for your corporation?\n\n${booksLine}\nUpkeep comes from the corp bank; two missed ticks and the port reverts.`,
                confirmText: 'Capture',
                onConfirm: () => run(() => portCapture({ portId }), 'Port Captured'),
              }),
          }}
        />
      ) : null}
      {capturable ? (
        <Row
          emoji="🔥"
          title="Raze Port"
          detail={`Burn it down for 10% of its stock value in loot. It respawns at the next tick, and can't be razed again for 7 days.${status.razeLockedUntil ? ` ⚠️ Locked until ${day(status.razeLockedUntil)}.` : ''}`}
          action={{
            label: busy ? 'Working…' : 'Raze',
            tone: 'danger',
            disabled: busy || !!status.razeLockedUntil,
            onPress: () =>
              confirm({
                title: 'Raze Port',
                message: `Raze ${portName}? Every captain who trades here loses it until it respawns.`,
                confirmText: 'Raze',
                destructive: true,
                onConfirm: () => run(() => portRaze({ portId }), 'Port Razed'),
              }),
          }}
        />
      ) : null}
      {status.heldByMyCorp ? (
        <Row
          emoji="🛡️"
          title="Fortify Garrison"
          detail={`Buy garrison fighters at ${cr(status.fortifyCostPerFighter)} each, up to ${status.fortifyCap.toLocaleString()} total. Regrowth never strips what you buy.${room <= 0 ? ' ⚠️ The garrison is at its limit.' : ''}`}
          value={room > 0 ? cr(Math.min(10, room) * status.fortifyCostPerFighter) : undefined}
          action={{
            label: busy ? 'Working…' : '+10',
            disabled: busy || room <= 0,
            onPress: () => run(() => portFortify({ portId, fighters: 10 }), 'Port Fortified'),
          }}
        />
      ) : null}
      {status.heldByMyCorp && room > 10 ? (
        <Row
          title={`Fill the garrison (+${room.toLocaleString()})`}
          detail={`${cr(room * status.fortifyCostPerFighter)} from your wallet.`}
          action={{
            label: busy ? 'Working…' : 'Fill',
            tone: 'ghost',
            disabled: busy,
            onPress: () =>
              confirm({
                title: 'Fortify Garrison',
                message: `Buy ${room.toLocaleString()} fighters for ${cr(room * status.fortifyCostPerFighter)} from your wallet?`,
                confirmText: 'Buy',
                onConfirm: () => run(() => portFortify({ portId, fighters: room }), 'Port Fortified'),
              }),
          }}
        />
      ) : null}
      {status.heldByMyCorp ? (
        <Row
          emoji="🏳️"
          title="Release Port"
          detail="Let the port go neutral (officers and leaders)."
          action={{
            label: busy ? 'Working…' : 'Release',
            tone: 'danger',
            disabled: busy,
            onPress: () =>
              confirm({
                title: 'Release Port',
                message: `Release ${portName}? Your corporation stops collecting its levy and tax.`,
                confirmText: 'Release',
                destructive: true,
                onConfirm: () => run(() => portRelease({ portId }), 'Port Released'),
              }),
          }}
        />
      ) : null}
    </Panel>
  );
};

const styles = StyleSheet.create({
  line: { ...TEXT.BODY, marginTop: 2 },
  muted: { ...TEXT.ROW_DETAIL, marginTop: SPACING.XS },
  pnl: { marginTop: SPACING.SM, paddingTop: SPACING.SM, borderTopWidth: 1, borderTopColor: COLORS.BORDER },
  pos: { color: COLORS.GREEN, fontWeight: '600' },
  neg: { color: COLORS.RED, fontWeight: '600' },
});
