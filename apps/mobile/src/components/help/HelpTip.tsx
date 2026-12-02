import React, { useState } from 'react';
import { Text, TouchableOpacity, StyleSheet } from 'react-native';
import { GLOSSARY } from './GlossaryModal';
import { BoundedModalCard } from '../BoundedModalCard';
import { COLORS, RADIUS, SPACING, SURFACE, TEXT } from '../../theme';

/**
 * HelpTip (#1230 / NPE-1 Phase 2) — a small ⓘ affordance placed inline next to a
 * key term. Tapping it opens a one-term popover explaining that concept, reusing
 * the shared GLOSSARY content (single source of truth). Self-contained: manages
 * its own popover state. (3.0 E5: tokens only — unchanged otherwise.)
 *
 * `term` must match a GLOSSARY entry's `term` (e.g. "Turns", "Alignment").
 * `onOpen` fires when the popover is opened — used by the NPE-3 checklist (#1232)
 * to check off a "learn about turns" step.
 */
interface HelpTipProps {
  term: string;
  onOpen?: () => void;
}

export const HelpTip: React.FC<HelpTipProps> = ({ term, onOpen }) => {
  const [open, setOpen] = useState(false);
  const entry = GLOSSARY.find((g) => g.term === term);
  if (!entry) return null;

  const close = () => setOpen(false);

  return (
    <>
      <TouchableOpacity
        onPress={() => { setOpen(true); onOpen?.(); }}
        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        accessibilityLabel={`What is ${term}?`}
        accessibilityRole="button"
      >
        <Text style={styles.icon}>ⓘ</Text>
      </TouchableOpacity>

      <BoundedModalCard
        visible={open}
        onClose={close}
        closeLabel="Close help"
        overlayColor={COLORS.SCRIM_HEAVY}
        cardStyle={styles.popover}
        footer={
          <TouchableOpacity style={styles.gotIt} onPress={close} accessibilityRole="button" accessibilityLabel="Got it">
            <Text style={styles.gotItText}>Got it</Text>
          </TouchableOpacity>
        }
      >
        <Text style={styles.title}>{entry.icon}  {entry.term}</Text>
        <Text style={styles.body}>{entry.body}</Text>
      </BoundedModalCard>
    </>
  );
};

const styles = StyleSheet.create({
  icon: {
    color: COLORS.TEAL,
    fontSize: 13,
    fontWeight: '700',
    marginLeft: 4,
  },
  popover: {
    ...SURFACE.modal,
    padding: 18,
    maxWidth: 360,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.TEAL,
  },
  title: {
    ...TEXT.PANEL_TITLE,
    fontSize: 16,
    marginBottom: SPACING.SM,
  },
  body: {
    ...TEXT.BODY,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 14,
  },
  gotIt: {
    alignSelf: 'flex-end',
    backgroundColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingHorizontal: SPACING.LG,
    paddingVertical: SPACING.SM,
  },
  gotItText: {
    ...TEXT.BUTTON,
  },
});
