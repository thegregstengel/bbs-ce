import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';

interface ActionCardProps {
  title: string;
  description?: string;
  turnCost?: number;
  creditCost?: number;
  primaryAction: string;
  secondaryAction?: string;
  onPrimaryPress: () => void;
  onSecondaryPress?: () => void;
  disabled?: boolean;
  warning?: string;
}

export const ActionCard: React.FC<ActionCardProps> = ({
  title,
  description,
  turnCost,
  creditCost,
  primaryAction,
  secondaryAction,
  onPrimaryPress,
  onSecondaryPress,
  disabled = false,
  warning,
}) => {
  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>{title}</Text>
        <View style={styles.costs}>
          {turnCost !== undefined && turnCost !== null ? (
            <View style={styles.costChip}>
              <Text style={styles.costText}>{turnCost} turn{turnCost > 1 ? 's' : ''}</Text>
            </View>
          ) : null}
          {creditCost !== undefined && creditCost !== null ? (
            <View style={styles.costChip}>
              <Text style={styles.costText}>{creditCost.toLocaleString()} cr</Text>
            </View>
          ) : null}
        </View>
      </View>
      
      {description ? (
        <Text style={styles.description}>{description}</Text>
      ) : null}
      
      {warning ? (
        <View style={styles.warningContainer}>
          <Text style={styles.warningText}>⚠️ {warning}</Text>
        </View>
      ) : null}
      
      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.primaryButton, disabled && styles.disabledButton]}
          onPress={onPrimaryPress}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={`${primaryAction} button`}
          accessibilityHint={disabled ? 'Not enough resources' : `Costs ${turnCost || 0} turns`}
          accessibilityState={{ disabled }}
        >
          <Text style={[styles.primaryButtonText, disabled && styles.disabledButtonText]}>
            {primaryAction}
          </Text>
        </TouchableOpacity>
        
        {secondaryAction && onSecondaryPress ? (
          <TouchableOpacity
            style={styles.secondaryButton}
            onPress={onSecondaryPress}
            accessibilityRole="button"
            accessibilityLabel={`${secondaryAction} button`}
          >
            <Text style={styles.secondaryButtonText}>{secondaryAction}</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    backgroundColor: 'rgba(22, 33, 62, 0.5)',
    borderRadius: 12,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: 'rgba(30, 42, 74, 0.5)',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 8,
  },
  title: {
    color: '#ccd6f6',
    fontSize: 18,
    fontWeight: '600',
    flex: 1,
  },
  costs: {
    flexDirection: 'row',
    gap: 8,
  },
  costChip: {
    backgroundColor: '#0f3460',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#64ffda',
  },
  costText: {
    color: '#64ffda',
    fontSize: 12,
    fontWeight: '500',
  },
  description: {
    color: '#8892b0',
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 12,
  },
  warningContainer: {
    backgroundColor: '#4a2c2a',
    padding: 12,
    borderRadius: 8,
    marginBottom: 12,
    borderLeftWidth: 4,
    borderLeftColor: '#ff6b6b',
  },
  warningText: {
    color: '#ff9999',
    fontSize: 14,
  },
  actions: {
    flexDirection: 'row',
    gap: 12,
  },
  primaryButton: {
    backgroundColor: '#64ffda',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 8,
    flex: 1,
  },
  primaryButtonText: {
    color: '#0a192f',
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'center',
  },
  secondaryButton: {
    backgroundColor: 'transparent',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#64ffda',
    flex: 1,
  },
  secondaryButtonText: {
    color: '#64ffda',
    fontSize: 16,
    fontWeight: '500',
    textAlign: 'center',
  },
  disabledButton: {
    backgroundColor: '#2a2a3e',
  },
  disabledButtonText: {
    color: '#6a6a7e',
  },
});