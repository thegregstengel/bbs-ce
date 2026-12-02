import React, { useCallback, useEffect, useState } from 'react';
import { LayoutAnimation, Platform, Pressable, StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS } from '../../theme';
import { collapseStore } from './collapseStore';

/**
 * Collapsible — THE one fold (3.0 E1). One chevron glyph, one animation, one
 * memory. `storageKey` makes the state survive navigation and restarts
 * (collapseStore; E7 moves it to the player's layout record).
 *
 * `header` is rendered by the caller (Panel passes its header row); the
 * chevron is appended on the right. Controlled use: pass `collapsed` +
 * `onToggle` and skip the key.
 */
export interface CollapsibleProps {
  header: React.ReactNode;
  children: React.ReactNode;
  storageKey?: string;
  defaultCollapsed?: boolean;
  collapsed?: boolean;
  onToggle?: (collapsed: boolean) => void;
  /** Disable the fold entirely (renders header + body, no chevron). */
  disabled?: boolean;
  headerStyle?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
  /** Long-press on the header row (Panel's "Panel options" sheet, 3.0 E8). */
  onLongPress?: () => void;
  delayLongPress?: number;
}

export function useCollapsed(storageKey: string | undefined, defaultCollapsed: boolean): [boolean, (next: boolean) => void] {
  const read = useCallback(
    () => (storageKey ? collapseStore.get(storageKey, defaultCollapsed) : defaultCollapsed),
    [storageKey, defaultCollapsed],
  );
  const [value, setValue] = useState<boolean>(read);
  useEffect(() => {
    setValue(read());
    if (!storageKey) return;
    return collapseStore.subscribe(() => setValue(read()));
  }, [read, storageKey]);
  const set = useCallback(
    (next: boolean) => {
      if (storageKey) collapseStore.set(storageKey, next);
      else setValue(next);
    },
    [storageKey],
  );
  return [value, set];
}

function animate(): void {
  if (Platform.OS === 'web') return;
  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
}

export const Collapsible: React.FC<CollapsibleProps> = ({
  header,
  children,
  storageKey,
  defaultCollapsed = false,
  collapsed: controlled,
  onToggle,
  disabled = false,
  headerStyle,
  accessibilityLabel,
  onLongPress,
  delayLongPress,
}) => {
  const [stored, setStored] = useCollapsed(storageKey, defaultCollapsed);
  const collapsed = controlled ?? stored;

  const toggle = () => {
    animate();
    const next = !collapsed;
    if (controlled === undefined) setStored(next);
    onToggle?.(next);
  };

  if (disabled) {
    return (
      <>
        {onLongPress ? (
          <Pressable style={headerStyle} onLongPress={onLongPress} delayLongPress={delayLongPress}>
            {header}
          </Pressable>
        ) : (
          <View style={headerStyle}>{header}</View>
        )}
        {children}
      </>
    );
  }

  return (
    <>
      <TouchableOpacity
        onPress={toggle}
        onLongPress={onLongPress}
        delayLongPress={delayLongPress}
        style={[styles.header, headerStyle]}
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
        accessibilityLabel={accessibilityLabel ?? (collapsed ? 'Expand' : 'Collapse')}
        hitSlop={{ top: 6, bottom: 6 }}
      >
        <View style={styles.headerBody}>{header}</View>
        <Text style={styles.chevron}>{collapsed ? '▸' : '▾'}</Text>
      </TouchableOpacity>
      {!collapsed && children}
    </>
  );
};

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center' },
  headerBody: { flex: 1, minWidth: 0 },
  chevron: { color: COLORS.TEXT_SECONDARY, fontSize: 14, marginLeft: 8, width: 14, textAlign: 'center' },
});
