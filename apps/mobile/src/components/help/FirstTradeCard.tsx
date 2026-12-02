// registry key: nav.firstTrade (3.0 E2) — new-player band, pinned top, hideable (E8).
import React, { useEffect, useState } from 'react';
import { Text, TouchableOpacity, StyleSheet } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { trpc } from '../../../services/trpc';
import { firstTradeRunPending } from '@bbs/domain';
import { describeRouteHint, type RouteHint } from '../../utils/firstHour';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Panel } from '../ui';

/**
 * First Trade Run (#427) — the guided first loop: "buy here, sell there,
 * here's your profit".
 *
 * A port's Trading Floor only ever quotes its OWN prices, and a same-port
 * buy→sell always loses (the round-trip invariant), so a new captain had no
 * way to find a profitable run. This card renders `trade.routeHint`: the
 * server's best run within a few jumps at live prices, sized to this ship's
 * free holds and credits — or, with cargo aboard, where to sell it. The one
 * button is the next step: open the Ports tab, or take the first jump.
 *
 * NavScreen shows it through the first levels only (the #335 leak was
 * captains who never passed L3); dismissal is persisted.
 */
const DISMISSED_KEY = 'firstTradeRunDismissed';

/**
 * The guided trade run (and, since 3.0 E2, the WhatNow prompt) show through
 * L3 — the line the #335 quitters never crossed. ONE constant for the whole
 * new-player band.
 */
export const FIRST_TRADE_CARD_MAX_LEVEL = 3;

export interface FirstTradeCardProps {
  /** Changes whenever the answer could: sector, credits, cargo. */
  refreshKey: string;
  /** Sells over cost basis so far — the card celebrates the first one. */
  profitableSells: number;
  onOpenPort: () => void;
  onJump: (sectorNumber: number) => void;
}

export const FirstTradeCard: React.FC<FirstTradeCardProps> = ({ refreshKey, profitableSells, onOpenPort, onJump }) => {
  const [hydrated, setHydrated] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [hint, setHint] = useState<RouteHint | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    AsyncStorage.getItem(DISMISSED_KEY)
      .then((v) => alive && setDismissed(v === '1'))
      .catch(() => {})
      .finally(() => alive && setHydrated(true));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!hydrated || dismissed) return;
    let alive = true;
    trpc.trade.routeHint
      .query()
      .then((h) => alive && setHint(h))
      .catch(() => alive && setHint(null));
    return () => {
      alive = false;
    };
  }, [hydrated, dismissed, refreshKey]);

  if (!hydrated || dismissed || hint === undefined) return null;

  const dismiss = () => {
    setDismissed(true);
    AsyncStorage.setItem(DISMISSED_KEY, '1').catch(() => {});
  };

  const view = hint ? describeRouteHint(hint) : null;
  // #502: the server only plans a run until the first profitable sale (the
  // same predicate, one copy in @bbs/domain) — after that the card cheers.
  const firstRunDone = !firstTradeRunPending({ profitableSells });

  return (
    <Panel
      title={firstRunDone ? 'First trade run complete' : 'Your first trade run'}
      panelKey="nav.firstTrade"
      emoji="💰"
      accent={firstRunDone ? 'economy' : 'info'}
      headerRight={
        <TouchableOpacity onPress={dismiss} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityRole="button" accessibilityLabel="Dismiss trade run">
          <Text style={styles.dismiss}>✕</Text>
        </TouchableOpacity>
      }
      footer={view ? "Estimate at today's prices — they move as captains trade." : undefined}
    >
      {firstRunDone && (
        <Text style={styles.cheer}>
          Profit banked — and every trade earns XP. Check the Captain's Log below for what unlocks next.
        </Text>
      )}
      {view ? (
        <>
          {view.lines.map((line) => (
            <Text key={line} style={styles.line}>{line}</Text>
          ))}
          <Text style={styles.profit}>{view.profitLine}</Text>
          <TouchableOpacity
            style={styles.button}
            onPress={() => (view.action.kind === 'jump' ? onJump(view.action.sector) : onOpenPort())}
            accessibilityRole="button"
          >
            <Text style={styles.buttonText}>{view.action.label}</Text>
          </TouchableOpacity>
        </>
      ) : firstRunDone ? (
        <Text style={styles.line}>
          From here the routes are yours to find: compare port quotes across the sectors you've charted.
        </Text>
      ) : (
        <Text style={styles.line}>
          No profitable run within a few jumps of here. Fly a sector or two — new ports, new prices — or grab a mission on Ship → Missions.
        </Text>
      )}
    </Panel>
  );
};

const styles = StyleSheet.create({
  dismiss: { color: COLORS.TEXT_SECONDARY, fontSize: 16, fontWeight: '700', marginLeft: 8 },
  cheer: { ...TEXT.ROW_DETAIL, color: COLORS.TEAL, marginBottom: 6 },
  line: { ...TEXT.BODY, marginBottom: 2 },
  profit: { ...TEXT.PANEL_VALUE, marginTop: 4 },
  button: {
    backgroundColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingVertical: 8,
    paddingHorizontal: SPACING.MD,
    alignItems: 'center',
    marginTop: 10,
  },
  buttonText: { ...TEXT.BUTTON, fontSize: 13 },
});
