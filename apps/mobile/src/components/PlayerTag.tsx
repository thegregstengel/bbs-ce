import React from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  StyleProp,
  TextStyle,
  ViewStyle,
} from 'react-native';
import { ACCENT } from '../theme';

/**
 * PlayerTag — shared player identity component (issue #809).
 *
 * Renders a player's name with optional ship identity across all
 * identity surfaces (sector presence, leaderboards, combat recap,
 * bounty board, corp member lists).
 *
 * Variants:
 * - 'full':    name on first line, "Ship Name · Ship Class" on second line
 * - 'compact': single line — name plus abbreviated ship suffix
 *
 * Falls back to name-only when no ship fields are provided.
 * Alignment tints the name: federation blue, pirate red (#583 residual).
 */
export interface PlayerTagProps {
  name: string;
  shipName?: string;
  shipClass?: string;
  alignment?: string;
  variant: 'compact' | 'full';
  onPress?: () => void;
  nameStyle?: StyleProp<TextStyle>;
  style?: StyleProp<ViewStyle>;
}

const ALIGNMENT_TINT: Record<string, string> = {
  federation: ACCENT.federation,
  pirate: ACCENT.danger,
};

/** "raider_skiff" → "Raider Skiff" */
const formatShipClass = (classKey?: string): string | null => {
  if (!classKey || classKey === 'unknown') return null;
  return classKey
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
};

export const PlayerTag: React.FC<PlayerTagProps> = ({
  name,
  shipName,
  shipClass,
  alignment,
  variant,
  onPress,
  nameStyle,
  style,
}) => {
  const tint = alignment ? ALIGNMENT_TINT[alignment.toLowerCase()] : undefined;
  const className = formatShipClass(shipClass);
  const hasShip = !!(shipName || className);

  const content = (
    <View style={style}>
      <Text
        style={[styles.name, nameStyle, tint ? { color: tint } : null]}
        numberOfLines={1}
      >
        {name}
        {variant === 'compact' && hasShip ? (
          <Text style={styles.compactShip}>{`  ·  ${shipName || className}`}</Text>
        ) : null}
      </Text>
      {variant === 'full' && hasShip && (
        <Text style={styles.shipLine} numberOfLines={1}>
          {[shipName, className].filter(Boolean).join(' · ')}
        </Text>
      )}
    </View>
  );

  if (onPress) {
    return (
      <TouchableOpacity activeOpacity={0.7} onPress={onPress}>
        {content}
      </TouchableOpacity>
    );
  }
  return content;
};

const styles = StyleSheet.create({
  name: {
    color: '#ccd6f6',
    fontSize: 14,
    fontWeight: '600',
  },
  compactShip: {
    color: '#8892b0',
    fontSize: 12,
    fontWeight: '400',
  },
  shipLine: {
    color: '#8892b0',
    fontSize: 12,
    marginTop: 2,
  },
});
