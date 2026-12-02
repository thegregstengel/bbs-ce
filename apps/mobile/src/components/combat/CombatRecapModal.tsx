import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { CARGO_COMMODITIES, CARGO_COMMODITY_LABELS, COMBAT_STAT_LABELS } from '../../constants/resourceTypes';
import { PlayerTag } from '../PlayerTag';
import { useCutscene } from '../../contexts/CutsceneContext';
import type { CutsceneKey } from '../../constants/cutscenes';
import { BoundedModalCard } from '../BoundedModalCard';
import { ACCENT, COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';

interface ParticipantSnapshot {
  name: string;
  shipClass?: string;
  fighters: number;
  shields: number;
  torpedoes: number;
  /** Resolved combat power off the wire; null when the server sent none. */
  power: number | null;
}

export interface CombatRecapData {
  winner: 'attacker' | 'defender' | 'escape';
  attacker: ParticipantSnapshot;
  defender: ParticipantSnapshot;
  /**
   * Your win odds from the resolver; null when the wire carried none — the
   * modal then hides the stats/odds block rather than fabricate a guess.
   */
  winProbability: number | null;
  attrition: {
    attacker: { fighters: number; shields: number; torpedoes: number; hull?: number };
    defender: { fighters: number; shields: number; torpedoes: number; hull?: number };
  };
  loot: {
    credits: number;
    cargo: { fuel: number; organics: number; equipment: number };
  };
  attackerDisabled: boolean;
  defenderDisabled: boolean;
  /** Player's own ship was DESTROYED (terminal, #877), not merely disabled. */
  attackerDestroyed: boolean;
  defenderDestroyed: boolean;
  isPvP: boolean;
  bountyCredits?: number;
  /**
   * Faction bounty CLAIMS earned this fight (BBS2 item 18 two-step): the
   * credits do NOT land now — redeem in person at the issuing registry.
   */
  bountyClaims?: Array<{ faction: 'federation' | 'pirate'; amount: number; registryLabel: string }>;
  /** Reputation XP the player gained this fight (effects.reputation.attackerGain). */
  reputationGain?: number;
  /**
   * Player alignment shift (effects.alignment.attackerDelta). Positive = more
   * lawful (toward Federation), negative = more outlaw (toward Pirate).
   */
  alignmentDelta?: number;
  /** Player was granted temporary PvP immunity after this fight (#1052). */
  pvpImmunityGranted?: boolean;
  nextResetLabel?: string;
  /**
   * Escape-pod destination choice pending (BBS2 hull spec §6) — the player
   * owns a starbase with garage ships and must pick where the pod lands.
   */
  podChoice?: { planetId: string; planetName: string; sectorNumber: number } | null;
}

interface CombatRecapModalProps {
  visible: boolean;
  data: CombatRecapData | null;
  onClose: () => void;
}

function winLabel(prob: number): { text: string; color: string } {
  if (prob >= 0.75) return { text: 'Heavily Favored', color: COLORS.GREEN };
  if (prob >= 0.60) return { text: 'Favored',         color: COLORS.SUCCESS };
  if (prob >= 0.45) return { text: 'Even Odds',       color: COLORS.GOLD };
  if (prob >= 0.30) return { text: 'Risky',           color: COLORS.WARNING };
  return               { text: 'Dangerous',           color: COLORS.RED };
}

function StatRow({ label, you, them }: { label: string; you: number; them: number }) {
  return (
    <View style={styles.statRow}>
      <Text style={[styles.statYou,  you > them && styles.statHighlight]}>{you.toLocaleString()}</Text>
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={[styles.statThem, them > you && styles.statHighlightRed]}>{them.toLocaleString()}</Text>
    </View>
  );
}

/** One tinted note block (disabled / immunity / claim) — colour by meaning. */
function Note({ colour, children }: { colour: string; children: React.ReactNode }) {
  return (
    <View style={[styles.note, { borderLeftColor: colour }]}>
      <Text style={[styles.noteText, { color: colour }]}>{children}</Text>
    </View>
  );
}

/** Combat recap (3.0 E2: onto BoundedModalCard; outcome banner carries the accent). */
export const CombatRecapModal: React.FC<CombatRecapModalProps> = ({ visible, data, onClose }) => {
  const { playCutscene } = useCutscene();
  // Outcome cut-scene (issue #828) plays before the recap mounts; the modal
  // stays hidden until the scene resolves. Attacker is always the player here.
  const [revealed, setRevealed] = useState(false);
  const prevVisibleRef = useRef(false);

  useEffect(() => {
    if (visible && !prevVisibleRef.current && data) {
      // Destruction (#895) is terminal and takes precedence over a plain loss.
      // A disabled-but-survived ship shows the defeat scene, not destruction.
      const key: CutsceneKey | null = data.attackerDestroyed
        ? 'ship-destroyed'
        : data.winner === 'attacker'
          ? 'combat-victory'
          : data.winner === 'defender'
            ? 'combat-defeat'
            : null; // 'escape' — neither victory nor defeat, no scene
      if (key) {
        playCutscene(key, { captionCtx: { reset: data.nextResetLabel || '' } }).then(
          () => setRevealed(true),
          () => setRevealed(true),
        );
      } else {
        setRevealed(true);
      }
    } else if (!visible) {
      setRevealed(false);
    }
    prevVisibleRef.current = visible;
  }, [visible, data, playCutscene]);

  if (!data) return null;

  const {
    winner, attacker, defender, winProbability, attrition, loot,
    attackerDisabled, attackerDestroyed, defenderDisabled, defenderDestroyed,
    reputationGain, alignmentDelta, pvpImmunityGranted, nextResetLabel,
  } = data;
  const playerWon  = winner === 'attacker';
  const escaped    = winner === 'escape';
  const playerLost = winner === 'defender';

  const hasOdds   = winProbability != null;
  const winChance = hasOdds ? winLabel(winProbability) : null;
  const winPct    = hasOdds ? Math.round(winProbability * 100) : 0;

  const lootParts = [
    loot.credits > 0 ? `${loot.credits.toLocaleString()} cr` : '',
    ...CARGO_COMMODITIES
      .filter(c => loot.cargo[c] > 0)
      .map(c => `${loot.cargo[c]} ${CARGO_COMMODITY_LABELS[c]}`),
  ].filter(Boolean);

  // Damage taken (your ship's attrition) and damage dealt (enemy's attrition).
  // Hull rides last — it is the loss that stays until a port repair.
  const atkLoss = (['fighters', 'shields', 'torpedoes', 'hull'] as const)
    .filter(s => (attrition.attacker[s] ?? 0) > 0)
    .map(s => `${attrition.attacker[s]} ${COMBAT_STAT_LABELS[s]}`);
  const defLoss = (['fighters', 'shields', 'torpedoes', 'hull'] as const)
    .filter(s => (attrition.defender[s] ?? 0) > 0)
    .map(s => `${attrition.defender[s]} ${COMBAT_STAT_LABELS[s]}`);

  const alignShift = alignmentDelta ?? 0;
  const alignLabel = alignShift > 0
    ? { text: `+${alignShift} (more lawful)`, color: COLORS.GREEN }
    : { text: `${alignShift} (more outlaw)`,  color: COLORS.WARNING };

  // Accent by outcome: victory = economy green, escape = attention gold, loss = danger red.
  const outcomeColor = playerWon ? ACCENT.economy : escaped ? ACCENT.attention : ACCENT.danger;
  const outcomeIcon  = playerWon ? '🏆' : escaped ? '💨' : '💀';
  const outcomeText  = playerWon ? 'VICTORY' : escaped ? 'ESCAPED' : attackerDestroyed ? 'DESTROYED' : 'DEFEATED';

  return (
    <BoundedModalCard
      visible={visible && revealed}
      dismissable={false}
      animationType="fade"
      overlayColor={COLORS.SCRIM_HEAVY}
      cardStyle={[styles.container, { borderColor: outcomeColor }]}
      header={
        <View style={[styles.outcomeBanner, { borderColor: outcomeColor }]}>
          <Text style={styles.outcomeIcon}>{outcomeIcon}</Text>
          <Text style={[styles.outcomeText, { color: outcomeColor }]}>{outcomeText}</Text>
        </View>
      }
      footer={
        <TouchableOpacity style={styles.closeBtn} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close recap">
          <Text style={styles.closeBtnText}>OK</Text>
        </TouchableOpacity>
      }
    >
      <View style={styles.colHeaders}>
        <Text style={styles.colHeaderYou}>YOU</Text>
        <Text style={styles.colHeaderSep}>{' '}</Text>
        <Text style={styles.colHeaderThem}>THEM</Text>
      </View>

      <View style={styles.shipRow}>
        <PlayerTag
          name={attacker.name}
          shipClass={attacker.shipClass}
          variant="full"
          style={styles.shipTagYou}
          nameStyle={styles.shipTagName}
        />
        <Text style={styles.vsLabel}>vs</Text>
        <PlayerTag
          name={defender.name}
          shipClass={defender.shipClass}
          variant="full"
          style={styles.shipTagThem}
          nameStyle={styles.shipTagName}
        />
      </View>

      {/* Pre-fight stats + odds render only when the server sent the
          resolver snapshot — never a client-side guess. */}
      {hasOdds && winChance && (
        <>
          <View style={styles.divider} />
          <StatRow label="Fighters"     you={attacker.fighters}  them={defender.fighters} />
          <StatRow label="Shields"      you={attacker.shields}   them={defender.shields} />
          <StatRow label="Torpedoes"    you={attacker.torpedoes} them={defender.torpedoes} />
          {attacker.power != null && defender.power != null && (
            <>
              <View style={styles.divider} />
              <StatRow label="Combat Power" you={Math.round(attacker.power)} them={Math.round(defender.power)} />
            </>
          )}

          <View style={styles.winOddsRow}>
            <Text style={styles.winPctYou}>{winPct}%</Text>
            <View style={styles.winOddsCenter}>
              <Text style={[styles.winOddsLabel, { color: winChance.color }]}>{winChance.text}</Text>
              <Text style={styles.winOddsSub}>your win odds</Text>
            </View>
            <Text style={styles.winPctThem}>{100 - winPct}%</Text>
          </View>
        </>
      )}

      <View style={styles.divider} />
      <Text style={styles.sectionTitle}>OUTCOME</Text>

      {defLoss.length > 0 && (
        <View style={styles.outcomeRow}>
          <Text style={styles.outcomeRowLabel}>Damage dealt</Text>
          <Text style={[styles.outcomeRowValue, { color: COLORS.GREEN }]}>{defLoss.join(', ')}</Text>
        </View>
      )}

      {atkLoss.length > 0 && (
        <View style={styles.outcomeRow}>
          <Text style={styles.outcomeRowLabel}>Damage taken</Text>
          <Text style={[styles.outcomeRowValue, { color: COLORS.RED }]}>{atkLoss.join(', ')}</Text>
        </View>
      )}

      {lootParts.length > 0 && (
        <View style={styles.outcomeRow}>
          <Text style={styles.outcomeRowLabel}>{playerLost ? 'Looted from you' : 'Looted'}</Text>
          <Text style={[styles.outcomeRowValue, { color: playerWon ? COLORS.GREEN : COLORS.RED }]}>
            {lootParts.join(', ')}
          </Text>
        </View>
      )}

      {data.bountyCredits != null && data.bountyCredits > 0 && (
        <View style={styles.outcomeRow}>
          <Text style={styles.outcomeRowLabel}>💰 Bounty collected</Text>
          <Text style={[styles.outcomeRowValue, { color: COLORS.GOLD }]}>
            +{data.bountyCredits.toLocaleString()} cr
          </Text>
        </View>
      )}

      {(data.bountyClaims ?? []).map((claim, i) => (
        <Note key={`claim-${i}`} colour={COLORS.GOLD}>
          🎯 {claim.faction === 'federation' ? 'Federation' : 'Syndicate'} bounty claim earned —{' '}
          {claim.amount.toLocaleString()} cr. Redeem at {claim.registryLabel}.
        </Note>
      ))}

      {reputationGain != null && reputationGain > 0 && (
        <View style={styles.outcomeRow}>
          <Text style={styles.outcomeRowLabel}>Reputation</Text>
          <Text style={[styles.outcomeRowValue, { color: COLORS.TEAL }]}>
            +{reputationGain.toLocaleString()} XP
          </Text>
        </View>
      )}

      {alignShift !== 0 && (
        <View style={styles.outcomeRow}>
          <Text style={styles.outcomeRowLabel}>Alignment</Text>
          <Text style={[styles.outcomeRowValue, { color: alignLabel.color }]}>
            {alignLabel.text}
          </Text>
        </View>
      )}

      {(defenderDestroyed || defenderDisabled) && (
        <View style={styles.outcomeRow}>
          <Text style={styles.outcomeRowLabel}>Enemy</Text>
          <Text style={[styles.outcomeRowValue, { color: COLORS.GREEN }]}>
            {defenderDestroyed ? 'Destroyed' : 'Disabled'}
          </Text>
        </View>
      )}

      {pvpImmunityGranted && (
        <Note colour={COLORS.TEAL}>🛡 PvP immunity granted — you're protected from player attacks for a short time.</Note>
      )}

      {attackerDestroyed ? (
        <Note colour={COLORS.RED}>
          {data.podChoice
            ? `💀 Your ship has been destroyed — you escape in your pod just in time… Choose your destination: Sector 0, or your starbase at ${data.podChoice.planetName} (sector ${data.podChoice.sectorNumber}).`
            : '💀 Your ship has been destroyed — you escape in your pod just in time… Ship, tech, and cargo lost; your turns are spent for the day.'}
        </Note>
      ) : attackerDisabled ? (
        <Note colour={COLORS.RED}>
          {'🚨 Ship disabled — repair at a starport before your next fight' + (nextResetLabel ? ` (${nextResetLabel})` : '')}
        </Note>
      ) : null}

      {!attackerDisabled && !atkLoss.length && !defLoss.length && !lootParts.length &&
        !(reputationGain && reputationGain > 0) && alignShift === 0 && (
        <Text style={styles.cleanNote}>
          {playerWon ? 'Clean victory — no losses.' : escaped ? 'You retreated successfully.' : ''}
        </Text>
      )}

      <View style={{ height: SPACING.SM }} />
    </BoundedModalCard>
  );
};

export function buildRecapData(
  response: any,
  attackerName: string,
  defenderName: string,
  nextResetLabel?: string,
): CombatRecapData {
  // Server values only — no client copy of the resolver's power formula.
  // Missing odds/powers stay null and the modal hides that block.
  const atkSnap = response.attacker || {};
  const defSnap = response.defender || {};
  const calcs   = response.calculations || {};
  const effects = response.effects || {};

  const atkPower: number | null = typeof calcs.attackerPower === 'number' ? calcs.attackerPower : null;
  const defPower: number | null = typeof calcs.defenderPower === 'number' ? calcs.defenderPower : null;

  return {
    winner:         response.winner,
    winProbability: typeof calcs.winProbability === 'number' ? calcs.winProbability : null,
    isPvP:          defSnap.isPvP ?? false,
    nextResetLabel,
    attacker: {
      name:      atkSnap.shipName || attackerName,
      shipClass: atkSnap.shipClass,
      fighters:  atkSnap.fighters  || 0,
      shields:   atkSnap.shields   || 0,
      torpedoes: atkSnap.torpedoes || 0,
      power:     atkPower,
    },
    defender: {
      name:      defSnap.shipClass ? `${defenderName}` : defenderName,
      shipClass: defSnap.shipClass,
      fighters:  defSnap.fighters  || 0,
      shields:   defSnap.shields   || 0,
      torpedoes: defSnap.torpedoes || 0,
      power:     defPower,
    },
    attrition: {
      attacker: {
        ...(effects.attrition?.attacker || { fighters: 0, shields: 0, torpedoes: 0 }),
        // BBS2 hull spec: hull damage may arrive as a top-level per-side figure.
        hull: effects.attrition?.attacker?.hull ?? effects.hullDamage?.attacker ?? 0,
      },
      defender: {
        ...(effects.attrition?.defender || { fighters: 0, shields: 0, torpedoes: 0 }),
        hull: effects.attrition?.defender?.hull ?? effects.hullDamage?.defender ?? 0,
      },
    },
    loot:             effects.loot || { credits: 0, cargo: { fuel: 0, organics: 0, equipment: 0 } },
    attackerDisabled: !!(effects.disabled?.attacker),
    defenderDisabled: !!(effects.disabled?.defender),
    attackerDestroyed: !!(effects.destroyed?.attacker),
    defenderDestroyed: !!(effects.destroyed?.defender),
    bountyCredits:    response.bountyCredits || 0,
    bountyClaims:     response.bountyClaims || [],
    reputationGain:   effects.reputation?.attackerGain || 0,
    alignmentDelta:   effects.alignment?.attackerDelta || 0,
    pvpImmunityGranted: !!response.pvpImmunityApplied,
    podChoice: response.podChoice ?? null,
  };
}

const styles = StyleSheet.create({
  // The banner bleeds to the card edge via negative margins against SURFACE.modal's padding.
  container: { ...SURFACE.modal, maxWidth: 420, borderWidth: 1, overflow: 'hidden' },
  outcomeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderBottomWidth: 2,
    gap: 10,
    marginHorizontal: -SPACING.LG,
    marginTop: -SPACING.LG,
    marginBottom: SPACING.LG,
  },
  outcomeIcon: { fontSize: 24 },
  outcomeText:  { fontSize: 22, fontWeight: '800', letterSpacing: 2 },
  colHeaders: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 },
  colHeaderYou:  { color: COLORS.TEAL, fontSize: 11, fontWeight: '700', flex: 1 },
  colHeaderSep:  { flex: 1 },
  colHeaderThem: { color: COLORS.RED, fontSize: 11, fontWeight: '700', flex: 1, textAlign: 'right' },
  shipRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 },
  vsLabel:       { ...TEXT.ROW_DETAIL, textAlign: 'center', flex: 0.4 },
  shipTagYou:    { flex: 1 },
  shipTagThem:   { flex: 1, alignItems: 'flex-end' },
  shipTagName:   { color: COLORS.TEXT_PRIMARY, fontSize: 14, fontWeight: '700' },
  divider: { height: 1, backgroundColor: COLORS.BORDER, marginVertical: SPACING.MD },
  statRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 5 },
  statYou:           { color: COLORS.TEXT_PRIMARY, fontSize: 15, fontWeight: '600', flex: 1 },
  statLabel:         { ...TEXT.ROW_DETAIL, flex: 1.2, textAlign: 'center' },
  statThem:          { color: COLORS.TEXT_PRIMARY, fontSize: 15, fontWeight: '600', flex: 1, textAlign: 'right' },
  statHighlight:     { color: COLORS.TEAL },
  statHighlightRed:  { color: COLORS.RED },
  winOddsRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: SPACING.SM },
  winPctYou:     { color: COLORS.TEAL, fontSize: 20, fontWeight: '800', flex: 1 },
  winOddsCenter: { flex: 1.4, alignItems: 'center' },
  winOddsLabel:  { fontSize: 12, fontWeight: '700' },
  winOddsSub:    { ...TEXT.DIM, fontSize: 10, marginTop: 2 },
  winPctThem:    { color: COLORS.RED, fontSize: 20, fontWeight: '800', flex: 1, textAlign: 'right' },
  sectionTitle: { ...TEXT.DIM, fontWeight: '700', letterSpacing: 1, marginBottom: 10 },
  outcomeRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  outcomeRowLabel: { ...TEXT.ROW_DETAIL, fontSize: 13 },
  outcomeRowValue: { ...TEXT.ROW_TITLE },
  note: {
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.SM,
    borderLeftWidth: 3,
    padding: SPACING.MD,
    marginTop: SPACING.SM,
  },
  noteText: { fontSize: 13 },
  cleanNote: { ...TEXT.ROW_DETAIL, fontSize: 13, fontStyle: 'italic', marginTop: 4 },
  closeBtn: { backgroundColor: COLORS.TEAL, marginTop: SPACING.MD, paddingVertical: 14, borderRadius: RADIUS.MD, alignItems: 'center' },
  closeBtnText: { ...TEXT.BUTTON, fontSize: 16 },
});
