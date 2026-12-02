import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Linking } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNotifications } from '../contexts/NotificationContext';
import { BoundedModalCard } from './BoundedModalCard';
import { ACCENT, COLORS, RADIUS, SPACING, SURFACE, TEXT, withAlpha } from '../theme';

/** Priority → accent MEANING (D2): urgent = danger, warning = attention, notice = info. */
const PRIORITY_CONFIG = {
  critical: { icon: 'alert-circle' as const, color: ACCENT.danger, label: 'URGENT' },
  warning: { icon: 'warning' as const, color: ACCENT.attention, label: 'WARNING' },
  info: { icon: 'information-circle' as const, color: ACCENT.info, label: 'NOTICE' },
};

const SOURCE_LABELS: Record<string, string> = {
  admin: 'Admin Broadcast',
  mission_engine: 'Mission Alert',
};

export const NotificationModal: React.FC = () => {
  const { currentModal, dismissModal, pendingCount } = useNotifications();

  if (!currentModal) return null;

  const config = PRIORITY_CONFIG[currentModal.priority] || PRIORITY_CONFIG.info;
  const sourceLabel = SOURCE_LABELS[currentModal.source] || currentModal.source;

  // An admin broadcast carries arbitrary message text — the body scrolls,
  // the ✕ and OK stay pinned.
  return (
    <BoundedModalCard
      visible
      onClose={dismissModal}
      closeLabel="Close notification"
      cardStyle={[styles.container, { borderLeftColor: config.color }]}
      bodyStyle={styles.bodyContent}
      header={
        <View style={styles.closeAnchor}>
          <TouchableOpacity
            style={styles.closeButton}
            onPress={dismissModal}
            accessibilityRole="button"
            accessibilityLabel="Close notification"
          >
            <Ionicons name="close" size={22} color={COLORS.TEXT_SECONDARY} />
          </TouchableOpacity>
        </View>
      }
      footer={
        <View style={styles.footer}>
          <TouchableOpacity
            style={[styles.okButton, { backgroundColor: config.color }]}
            onPress={dismissModal}
            accessibilityRole="button"
            accessibilityLabel="OK"
          >
            <Text style={styles.okButtonText}>OK</Text>
          </TouchableOpacity>
        </View>
      }
    >
      {/* Priority badge */}
      <View style={[styles.priorityBadge, { backgroundColor: withAlpha(config.color, 0.12) }]}>
        <Ionicons name={config.icon} size={16} color={config.color} />
        <Text style={[styles.priorityText, { color: config.color }]}>{config.label}</Text>
      </View>

      {/* Source label */}
      <Text style={styles.sourceLabel}>{sourceLabel}</Text>

      {/* Title */}
      <Text style={styles.title}>{currentModal.title}</Text>

      {/* Message */}
      <Text style={styles.message}>{currentModal.message}</Text>

      {/* URL button */}
      {currentModal.url ? (
        <TouchableOpacity
          style={styles.urlButton}
          onPress={() => Linking.openURL(currentModal.url!)}
          accessibilityRole="link"
        >
          <Ionicons name="open-outline" size={16} color={COLORS.TEXT_ON_PRIMARY} />
          <Text style={styles.urlButtonText}>
            {currentModal.urlLabel || 'Open Link'}
          </Text>
        </TouchableOpacity>
      ) : null}

      {/* Queue indicator */}
      {pendingCount > 1 && (
        <Text style={styles.queueText}>
          {pendingCount - 1} more notification{pendingCount - 1 > 1 ? 's' : ''}
        </Text>
      )}
    </BoundedModalCard>
  );
};

const styles = StyleSheet.create({
  container: {
    ...SURFACE.modal,
    maxWidth: 380,
    padding: SPACING.XL,
    borderLeftWidth: 3,
  },
  bodyContent: {
    alignItems: 'center',
  },
  footer: {
    alignItems: 'center',
  },
  // Zero-height anchor at the card's padding edge; the ✕ floats above the
  // body from there. −12 lands it 12px inside the card's outer edge.
  closeAnchor: {
    zIndex: 1,
  },
  closeButton: {
    position: 'absolute',
    top: -12,
    right: -12,
    padding: 4,
  },
  priorityBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: SPACING.MD,
    paddingVertical: 4,
    borderRadius: RADIUS.PILL,
    marginBottom: SPACING.SM,
  },
  priorityText: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1,
    marginLeft: 6,
  },
  sourceLabel: {
    ...TEXT.SECTION,
    marginBottom: SPACING.MD,
  },
  title: {
    ...TEXT.PAGE_TITLE,
    fontSize: 20,
    textAlign: 'center',
    marginBottom: SPACING.MD,
  },
  message: {
    ...TEXT.BODY,
    fontSize: 15,
    lineHeight: 22,
    color: COLORS.TEXT_SECONDARY,
    textAlign: 'center',
    marginBottom: SPACING.XL - 4,
  },
  queueText: {
    ...TEXT.DIM,
    fontSize: 12,
    color: COLORS.TEXT_PLACEHOLDER,
    marginBottom: SPACING.MD,
  },
  urlButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.TEAL,
    paddingHorizontal: SPACING.XL,
    paddingVertical: SPACING.MD,
    borderRadius: RADIUS.SM,
    minWidth: 160,
    marginBottom: SPACING.MD,
    gap: SPACING.SM,
  },
  urlButtonText: {
    ...TEXT.BUTTON,
    fontSize: 15,
  },
  okButton: {
    paddingHorizontal: 48,
    paddingVertical: SPACING.MD,
    borderRadius: RADIUS.SM,
    minWidth: 120,
    alignItems: 'center',
  },
  okButtonText: {
    ...TEXT.BUTTON,
    fontSize: 16,
  },
});
