// registry key: nav.whatNow (3.0 E2) — new-player band, pinned top, hideable (E8).
import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { COLORS, TEXT } from '../../theme';
import { Panel } from '../ui';

/**
 * WhatNowCard (#1231 / NPE-2) — a "what now?" next-best-action prompt for new
 * players, shown at the top of the Nav tab. Heuristic, driven entirely by the
 * data NavScreen already has (ship status, turns, this sector's POIs), so no
 * extra fetches. Dismissible per session. NavScreen gates it by level (3.0 E2:
 * the same `FIRST_TRADE_CARD_MAX_LEVEL` the trade-run card uses).
 */

export interface WhatNowInput {
  shipStatus?: string;
  turnsRemaining?: number;
  portCount?: number;
  planetCount?: number;
  starportCount?: number;
}

export interface WhatNowSuggestion {
  emoji: string;
  text: string;
}

/**
 * Pick the single highest-priority next step from the player's current state.
 * Returns null when nothing useful applies (rare — there's a default).
 */
export function computeWhatNow(input: WhatNowInput): WhatNowSuggestion | null {
  const turns = input.turnsRemaining ?? 0;

  if (input.shipStatus === 'DISABLED') {
    return { emoji: '🛠️', text: 'Your ship is disabled. Repair at a starport — or it auto-repairs on the next turn cycle.' };
  }
  if (turns <= 0) {
    return { emoji: '⏳', text: "You're out of turns — more arrive at the next turn cycle (see the header countdown). A good time to check Comms or plan your next run." };
  }
  if ((input.portCount ?? 0) > 0) {
    return { emoji: '🏪', text: "There's a port in this sector — open the Ports tab to buy low and sell high." };
  }
  if ((input.planetCount ?? 0) > 0) {
    return { emoji: '🪐', text: "There's a planet here — open the Planet tab to claim it or see what it produces." };
  }
  if ((input.starportCount ?? 0) > 0) {
    // A starport IS a port — its Station Directory carries the trading floor
    // and the bank alongside the shipyard, so the nudge says so. (Before the
    // one-dock merge the trading floor lived on a separate Port tab.)
    return { emoji: '🛰️', text: 'A starport is here — open the Dock tab to trade, bank, repair, buy a ship, or grab a contract.' };
  }
  if (turns >= 5) {
    return { emoji: '🧭', text: 'Plenty of turns to spare — pick a sector in the Move panel below and go exploring.' };
  }
  // There is no Feed tab since v2.5.0 (#427 dead end): missions live on Ship → Missions.
  return { emoji: '🎯', text: 'Open Ship → Missions: dailies fill in as you explore and trade — claim them there for big XP and credits.' };
}

interface WhatNowCardProps {
  suggestion: WhatNowSuggestion;
  onDismiss: () => void;
}

export const WhatNowCard: React.FC<WhatNowCardProps> = ({ suggestion, onDismiss }) => (
  <Panel
    title="What now?"
    panelKey="nav.whatNow"
    emoji={suggestion.emoji}
    headerRight={
      <TouchableOpacity onPress={onDismiss} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityRole="button" accessibilityLabel="Dismiss suggestion">
        <Text style={styles.dismiss}>✕</Text>
      </TouchableOpacity>
    }
  >
    <Text style={styles.text}>{suggestion.text}</Text>
  </Panel>
);

const styles = StyleSheet.create({
  text: { ...TEXT.BODY },
  dismiss: { color: COLORS.TEXT_SECONDARY, fontSize: 16, fontWeight: '700', marginLeft: 8 },
});
