import type { NextUnlocksOutput } from '@bbs/contracts'; // type-only, erased; kept FIRST for the noServerImports guard
import React, { useCallback, useEffect, useState } from 'react';
import { Text, StyleSheet } from 'react-native';
import { trpc } from '../../../services/trpc';
import { formatPace, paceSourceLabel } from '../../utils/firstHour';
import { SPACING, TEXT } from '../../theme';
import { PanelSection, Row } from '../ui';

/**
 * The unlock ladder (#345) — ONE copy, read by two surfaces (3.0 E6b):
 * the Captain's Log card's tap-through modal on Nav and the Unlock Ladder
 * Panel on the Captain page.
 *
 * `useNextUnlocks` is the one read of `progression.nextUnlocks`; the gate
 * levels, XP and pace are server-computed from the galaxy's progression
 * config and the captain's own xp_daily. The client holds no copy of the
 * table. `refreshKey` (the player's XP) re-reads after anything earns XP.
 */
export function useNextUnlocks(refreshKey: number): { data: NextUnlocksOutput | null; failed: boolean } {
  const [data, setData] = useState<NextUnlocksOutput | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await trpc.progression.nextUnlocks.query());
      setFailed(false);
    } catch {
      // An older server (no progression router) or a blip — the caller hides.
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  return { data, failed };
}

/**
 * UnlockLadderBody — the whole season ladder (✓ = unlocked, muted) plus the
 * Legend unlocks past the cap when the server says to show them (#377).
 */
export const UnlockLadderBody: React.FC<{ data: NextUnlocksOutput }> = ({ data }) => {
  const legend = data.legend?.show ? data.legend : null;
  return (
    <>
      <Text style={styles.intro}>
        Every trade, new sector, mission and win earns XP. Here is everything this season unlocks, and when — {paceSourceLabel(data.pace)}.
      </Text>
      {data.ladder.map((step) => (
        <Row
          key={`${step.contentKind}:${step.contentKey}`}
          pill={`L${step.minLevel}`}
          title={`${step.unlocked ? '✓ ' : ''}${step.title}`}
          detail={`${step.detail}${step.unlocked ? '' : `\n${step.xpToGo.toLocaleString()} XP to go · ${formatPace(step.daysAtPace)}`}`}
          muted={step.unlocked}
        />
      ))}
      {legend && (
        <>
          <PanelSection title="💠 Past the cap — Legend unlocks" style={{ marginTop: SPACING.MD }} />
          {legend.unlocks.map((u) => (
            <Row
              key={u.key}
              pill={`LG${u.minLegend}`}
              pillTone="purple"
              title={`${u.unlocked ? '✓ ' : ''}${u.title}`}
              detail={`${u.detail}${u.unlocked ? '' : `\n${u.xpToGo.toLocaleString()} XP to go · ${formatPace(u.daysAtPace)}`}`}
              muted={u.unlocked}
            />
          ))}
        </>
      )}
    </>
  );
};

const styles = StyleSheet.create({
  intro: { ...TEXT.ROW_DETAIL, lineHeight: 17, marginBottom: SPACING.SM },
});
