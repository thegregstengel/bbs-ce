// registry key: nav.onboarding (3.0 E2) — new-player band, pinned top, hideable (E8).
import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { HelpTip } from './HelpTip';
import { checklistSteps, type ChecklistStep } from '../../utils/firstHour';
import { COLORS, RADIUS, TEXT } from '../../theme';
import { Panel } from '../ui';

/**
 * OnboardingChecklistCard (#1232 / NPE-3, rebuilt for #427) — a dismissible
 * first-session guided checklist shown at the top of the Nav tab, alongside
 * WhatNowCard (NPE-2).
 *
 * Every step auto-checks from a counter the server REALLY writes, carried on
 * player.me → seasonStats (PlayerProfileContext maps it onto profile.stats).
 * Before #427 four of the six steps read fields the pg profile never had
 * (`currentSeasonStats.*`, `stats.creditsEarned` — hardcoded 0 —, and
 * `stats.level`), so they could never tick: the card told every new captain
 * they had done nothing. The steps and their order live in
 * utils/firstHour.ts (`checklistSteps`), where they are tested.
 *
 * The final "learn about turns" step is a local action (tap the ⓘ), persisted
 * client-side. The whole card hides once every step is done OR the player
 * dismisses it; both are persisted in AsyncStorage so it never nags again.
 * The fold is the shared Collapsible (`nav.onboarding`, 3.0 E2).
 */

const DISMISSED_KEY = 'npeChecklistDismissed';
const TURNS_READ_KEY = 'npeChecklistTurnsRead';

export interface OnboardingChecklistCardProps {
  sectorsExplored: number;
  tradesCompleted: number;
  profitableSells: number;
  missionsCompleted: number;
  level: number;
}

export const OnboardingChecklistCard: React.FC<OnboardingChecklistCardProps> = ({
  sectorsExplored,
  tradesCompleted,
  profitableSells,
  missionsCompleted,
  level,
}) => {
  const [hydrated, setHydrated] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [turnsRead, setTurnsRead] = useState(false);

  // Hydrate persisted flags once on mount.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [d, t] = await AsyncStorage.multiGet([DISMISSED_KEY, TURNS_READ_KEY]);
        if (!alive) return;
        setDismissed(d[1] === '1');
        setTurnsRead(t[1] === '1');
      } catch {
        // Non-fatal — default to showing the checklist.
      } finally {
        if (alive) setHydrated(true);
      }
    })();
    return () => { alive = false; };
  }, []);

  const steps: ChecklistStep[] = useMemo(
    () =>
      checklistSteps({
        sectorsExplored: sectorsExplored ?? 0,
        tradesCompleted: tradesCompleted ?? 0,
        profitableSells: profitableSells ?? 0,
        missionsCompleted: missionsCompleted ?? 0,
        level: level ?? 1,
        turnsRead,
      }),
    [sectorsExplored, tradesCompleted, profitableSells, missionsCompleted, level, turnsRead],
  );

  const completedCount = steps.filter((s) => s.done).length;
  const allDone = completedCount === steps.length;

  // Auto-persist dismissal once every step is checked, so the card retires for good.
  useEffect(() => {
    if (hydrated && allDone && !dismissed) {
      AsyncStorage.setItem(DISMISSED_KEY, '1').catch(() => {});
    }
  }, [hydrated, allDone, dismissed]);

  const markTurnsRead = () => {
    if (turnsRead) return;
    setTurnsRead(true);
    AsyncStorage.setItem(TURNS_READ_KEY, '1').catch(() => {});
  };

  const handleDismiss = () => {
    setDismissed(true);
    AsyncStorage.setItem(DISMISSED_KEY, '1').catch(() => {});
  };

  // Avoid a flash before hydration; hide entirely once dismissed or complete.
  if (!hydrated || dismissed || allDone) return null;

  return (
    <Panel
      title="Getting Started"
      emoji="🚀"
      accent="attention"
      subtitle="Learn the ropes — steps check off as you play."
      value={
        <View style={styles.progressPill}>
          <Text style={styles.progressText}>{completedCount}/{steps.length}</Text>
        </View>
      }
      headerRight={
        <TouchableOpacity onPress={handleDismiss} hitSlop={{ top: 10, bottom: 10, left: 8, right: 10 }} accessibilityRole="button" accessibilityLabel="Dismiss checklist">
          <Text style={styles.dismiss}>✕</Text>
        </TouchableOpacity>
      }
      collapsible
      storageKey="nav.onboarding"
    >
      {steps.map((step) => (
        <View key={step.key} style={styles.row}>
          <Text style={[styles.check, step.done && styles.checkDone]}>{step.done ? '☑' : '☐'}</Text>
          <Text style={styles.rowEmoji}>{step.emoji}</Text>
          <Text style={[styles.rowLabel, step.done && styles.rowLabelDone]}>
            {step.label}
            {!step.done && step.where ? <Text style={styles.rowWhere}>{`  · ${step.where}`}</Text> : null}
          </Text>
          {step.key === 'turns' && !step.done && <HelpTip term="Turns" onOpen={markTurnsRead} />}
        </View>
      ))}
    </Panel>
  );
};

const styles = StyleSheet.create({
  progressPill: { backgroundColor: COLORS.BACKGROUND, borderRadius: RADIUS.MD, paddingHorizontal: 8, paddingVertical: 2 },
  progressText: { ...TEXT.PILL },
  dismiss: { color: COLORS.TEXT_SECONDARY, fontSize: 16, fontWeight: '700', marginLeft: 8 },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 5 },
  check: { color: COLORS.TEXT_SECONDARY, fontSize: 17, width: 22 },
  checkDone: { color: COLORS.TEAL },
  rowEmoji: { fontSize: 15, marginRight: 6 },
  rowLabel: { ...TEXT.ROW_TITLE, fontWeight: '400', flexShrink: 1 },
  rowWhere: { ...TEXT.DIM },
  rowLabelDone: { color: COLORS.TEXT_SECONDARY, textDecorationLine: 'line-through' },
});
