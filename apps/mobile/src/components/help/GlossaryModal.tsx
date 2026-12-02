import React from 'react';
import { Modal, View, Text, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { COLORS, TEXT } from '../../theme';
import { Panel, SubScreen } from '../ui';

/**
 * GlossaryModal (#1230 / NPE-1) — contextual help for core mechanics a new
 * player meets in their first session. Content is factual, sourced from the
 * game's rules. Phase 1: a single glossary reachable from Settings; later
 * phases can drop inline ⓘ affordances that deep-link to a term.
 *
 * 3.0 E5: a full-screen SubScreen page (← Settings) of one Panel per term.
 * The GLOSSARY export below is THE one copy HelpTip and others read — it
 * stays exactly where it is.
 */

interface GlossaryTerm {
  term: string;
  icon: string;
  body: string;
}

// Ordered roughly by when a new player first hits each concept.
export const GLOSSARY: GlossaryTerm[] = [
  {
    term: 'Turns',
    icon: '⏳',
    body: 'Your action budget. Moving, warping, scanning, trading, and combat each cost turns. New turns arrive at every turn cycle (the countdown in the header shows when). On a banked-turns season unspent turns carry over up to your bank cap — so there is no rush to spend them all at once. Losing your ship empties the tank.',
  },
  {
    term: 'Move vs Warp',
    icon: '🧭',
    body: '"Move to" travels to an adjacent sector for 1 turn — your bread-and-butter travel. "Warp" jumps to a distant sector you have already visited, but needs a Warp Drive installed and costs more turns the farther you go.',
  },
  {
    term: 'Alignment',
    icon: '⚖️',
    body: 'Your standing on the Federation (+) ↔ Pirate (−) axis. Attacking Federation ports/patrols or jettisoning workers pushes you toward Pirate; fighting pirates pushes you toward the Federation. Alignment affects prices, which space is safe for you, and who attacks on sight.',
  },
  {
    term: 'Factions & Reputation',
    icon: '🎖️',
    body: 'Federation, Pirate, and Neutral each track a reputation with you. Higher standing with a faction earns perks (better prices, safer passage) in their territory. Reputation drifts back toward neutral over time.',
  },
  {
    term: 'Contraband & Customs',
    icon: '🚨',
    body: 'Some goods are illegal in certain territories. Two different risks: Federation patrol customs scans while you travel, and a sale-time detection roll when you dump premium cargo at a non-fence port. A Goods Cloaking Device lowers patrol scan odds (consumed per attempt). Full-Hold Cloak (black market, 25M cr, 24h, not consumed) makes the whole hold read empty to patrol customs only; it does not touch sale detection. A ship cloak hides you from other captains, not from customs or sales. Sale detection is otherwise uncounterable except hidden_compartments on the hull (and fence sales, which never roll).',
  },
  {
    term: 'Ports & Buy-Low / Sell-High',
    icon: '🏪',
    body: 'Ports specialize by archetype (agri, tech, mining, depot, black market, pirate). Price moves with stock: a good is cheap where it is abundant and dear where it is scarce. Buy where it is cheap, haul it, and sell where it is expensive.',
  },
  {
    term: 'Corporations',
    icon: '🏛️',
    body: 'Player groups with roles — Leader, Officer, Member. Join policies: Open (anyone joins instantly), Request (a Leader/Officer approves), or Invite (invitation only). Corps share a bank and can build Starbases and fight as fleets.',
  },
  {
    term: 'Seasons',
    icon: '🌌',
    body: 'The galaxy runs in seasons. Joining a season places you in its galaxy with a fresh start; leaving resets your season progress. Seasons end and reset periodically, so standings and leaderboards are per-season.',
  },
];

interface GlossaryModalProps {
  visible: boolean;
  onClose: () => void;
}

export const GlossaryModal: React.FC<GlossaryModalProps> = ({ visible, onClose }) => {
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={[styles.root, { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right, paddingBottom: insets.bottom }]}>
        <SubScreen title="Game Glossary" emoji="📖" subtitle="The core concepts, one tap away." value={GLOSSARY.length} onBack={onClose} backLabel="Settings">
          {GLOSSARY.map((t) => (
            <Panel key={t.term} title={t.term} emoji={t.icon} accent="info">
              <Text style={styles.body}>{t.body}</Text>
            </Panel>
          ))}
        </SubScreen>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.BACKGROUND },
  body: { ...TEXT.BODY, lineHeight: 19 },
});
