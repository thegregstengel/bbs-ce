import React, { useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { ACCENT, COLORS, RADIUS, SPACING, SURFACE, TEXT, TYPOGRAPHY } from '../../theme';
import type { ConfirmConfig } from './toast-types';
import { BoundedModalCard } from '../BoundedModalCard';

interface ConfirmDialogProps {
  config: ConfirmConfig | null;
  onClose: () => void;
}

/**
 * ConfirmDialog — THE yes/no (3.0 E5: tokens only, on BoundedModalCard).
 * A destructive confirm wears the danger accent; a priced one lists the
 * modifiers with economy-green discounts and danger-red surcharges.
 */
export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({ config, onClose }) => {
  const [loading, setLoading] = useState(false);

  if (!config) return null;

  const {
    title,
    message,
    confirmText = 'Confirm',
    cancelText = 'Cancel',
    destructive = false,
    pricingBreakdown,
    basePrice,
    finalPrice,
    onConfirm,
    onCancel,
  } = config;

  const handleConfirm = async () => {
    setLoading(true);
    try {
      await onConfirm();
    } finally {
      setLoading(false);
      onClose();
    }
  };

  const handleCancel = () => {
    onCancel?.();
    onClose();
  };

  const modifierColour = (percentage: number) => (percentage < 0 ? ACCENT.economy : ACCENT.danger);

  const breakdownRows = pricingBreakdown && pricingBreakdown.length > 0 ? pricingBreakdown.map((item, index) => (
    <View key={index} style={styles.pricingRow}>
      <View style={[styles.pricingDot, { backgroundColor: modifierColour(item.percentage) }]} />
      <Text style={[styles.pricingLabel, { color: modifierColour(item.percentage) }]}>{item.label}</Text>
    </View>
  )) : null;

  // Backdrop / back / Escape = Cancel, except while the confirm action is
  // in flight (Cancel is disabled then too).
  return (
    <BoundedModalCard
      visible
      {...(loading ? { dismissable: false } : { onClose: handleCancel })}
      closeLabel={cancelText}
      gutter={SPACING.XL}
      overlayColor={COLORS.SCRIM}
      cardStyle={[styles.card, { borderLeftColor: destructive ? ACCENT.danger : ACCENT.info }]}
      footer={
        <View style={styles.buttons}>
          <TouchableOpacity
            style={styles.cancelButton}
            onPress={handleCancel}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel={cancelText}
          >
            <Text style={styles.cancelText}>{cancelText}</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.confirmButton,
              destructive ? styles.destructiveButton : styles.primaryButton,
            ]}
            onPress={handleConfirm}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel={confirmText}
          >
            {loading ? (
              <ActivityIndicator size="small" color={COLORS.TEXT_ON_PRIMARY} />
            ) : (
              <Text style={styles.confirmText}>{confirmText}</Text>
            )}
          </TouchableOpacity>
        </View>
      }
    >
      <Text style={[styles.title, destructive && styles.titleDestructive]}>{title}</Text>
      <Text style={styles.message}>{message}</Text>

      {basePrice != null && finalPrice != null && breakdownRows ? (
        <View style={styles.pricingBreakdown}>
          <View style={styles.pricingTableRow}>
            <Text style={styles.pricingTableLabel}>Base Price</Text>
            <Text style={styles.pricingTableValue}>
              {basePrice.toLocaleString()} cr
            </Text>
          </View>
          {breakdownRows}
          <View style={styles.pricingDivider} />
          <View style={styles.pricingTableRow}>
            <Text style={styles.pricingTableTotalLabel}>Total</Text>
            <Text style={styles.pricingTableTotalValue}>
              {finalPrice.toLocaleString()} cr
            </Text>
          </View>
        </View>
      ) : breakdownRows ? (
        <View style={styles.pricingBreakdown}>{breakdownRows}</View>
      ) : null}
    </BoundedModalCard>
  );
};

const styles = StyleSheet.create({
  card: {
    ...SURFACE.modal,
    maxWidth: 380,
    padding: SPACING.XL,
    borderLeftWidth: 3,
  },
  title: {
    ...TEXT.PAGE_TITLE,
    color: COLORS.TEAL,
    textAlign: 'center',
    marginBottom: SPACING.MD,
    letterSpacing: 1,
  },
  titleDestructive: {
    color: COLORS.RED,
  },
  message: {
    color: COLORS.TEXT_PRIMARY,
    ...TYPOGRAPHY.BODY_MEDIUM,
    textAlign: 'center',
    marginBottom: SPACING.XL,
  },
  pricingBreakdown: {
    borderTopWidth: 1,
    borderTopColor: COLORS.BORDER,
    paddingTop: SPACING.SM,
    marginBottom: SPACING.MD,
    gap: SPACING.XS,
  },
  pricingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.SM,
  },
  pricingDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  pricingLabel: {
    ...TYPOGRAPHY.BODY_SMALL,
    flex: 1,
  },
  pricingTableRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 2,
  },
  pricingTableLabel: {
    ...TYPOGRAPHY.BODY_SMALL,
    color: COLORS.TEXT_SECONDARY,
  },
  pricingTableValue: {
    ...TYPOGRAPHY.BODY_SMALL,
    color: COLORS.TEXT_SECONDARY,
  },
  pricingDivider: {
    height: 1,
    backgroundColor: COLORS.BORDER,
    marginVertical: SPACING.XS,
  },
  pricingTableTotalLabel: {
    ...TYPOGRAPHY.BODY_SMALL,
    color: COLORS.TEXT_PRIMARY,
    fontWeight: '600',
  },
  pricingTableTotalValue: {
    ...TYPOGRAPHY.BODY_SMALL,
    color: COLORS.TEAL,
    fontWeight: '600',
  },
  buttons: {
    flexDirection: 'row',
    gap: SPACING.MD,
  },
  cancelButton: {
    flex: 1,
    borderRadius: RADIUS.SM,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    paddingVertical: SPACING.MD,
    alignItems: 'center',
  },
  cancelText: {
    color: COLORS.TEXT_SECONDARY,
    ...TYPOGRAPHY.BUTTON,
  },
  confirmButton: {
    flex: 1,
    borderRadius: RADIUS.SM,
    paddingVertical: SPACING.MD,
    alignItems: 'center',
  },
  primaryButton: {
    backgroundColor: COLORS.TEAL,
  },
  destructiveButton: {
    backgroundColor: COLORS.RED,
  },
  confirmText: {
    color: COLORS.TEXT_ON_PRIMARY,
    ...TYPOGRAPHY.BUTTON,
    letterSpacing: 1,
  },
});
