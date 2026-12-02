import React from 'react';
import { TouchableOpacity, Text, StyleSheet } from 'react-native';

interface SectorChipProps {
  sectorName: string;
  onPress: () => void;
  disabled?: boolean;
  visited?: boolean;
}

export const SectorChip: React.FC<SectorChipProps> = ({
  sectorName,
  onPress,
  disabled = false,
  visited = false,
}) => {
  return (
    <TouchableOpacity
      style={[styles.chip, visited && styles.visited, disabled && styles.disabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={`Navigate to ${sectorName}`}
      accessibilityHint={disabled ? 'Not enough turns to move' : 'Tap to move to this sector'}
      accessibilityState={{ disabled }}
    >
      <Text style={[styles.text, visited && styles.visitedText, disabled && styles.disabledText]}>
        {sectorName}
      </Text>
    </TouchableOpacity>
  );
};

const styles = StyleSheet.create({
  chip: {
    backgroundColor: '#0f3460',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: '#64ffda',
    marginRight: 8,
    marginBottom: 8,
  },
  visited: {
    backgroundColor: '#0a2540',
    borderColor: '#3a7a6a',
  },
  disabled: {
    backgroundColor: '#2a2a3e',
    borderColor: '#4a4a5e',
  },
  text: {
    color: '#64ffda',
    fontSize: 14,
    fontWeight: '500',
  },
  visitedText: {
    color: '#3a9a8a',
  },
  disabledText: {
    color: '#6a6a7e',
  },
});