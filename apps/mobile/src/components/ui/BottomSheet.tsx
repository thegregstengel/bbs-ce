import React from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useKeyboardHeight } from '../../hooks/useKeyboardHeight';
import { COLORS, SPACING, SURFACE, TEXT } from '../../theme';
import { sheetBodyMaxHeight, sheetInsetPadding } from '../../utils/modalLayout';

/**
 * BottomSheet — THE sheet (3.0 E1). Slide-up over a scrim, grab handle,
 * pinned header (title + ✕), scrolling body, pinned footer. Caps at
 * `maxHeightFraction` of the window minus the top inset so the header never
 * hides under the status bar; the body shrinks and scrolls first (same
 * flex trick as BoundedModalCard). Android back / web Escape close it.
 *
 * Keyboard: RN Modal + edge-to-edge Android ignore KeyboardAvoidingView
 * (see BoundedModalCard), and web fires no keyboard events. Lift the sheet
 * with `useKeyboardHeight` padding and shrink the max height so quantity
 * fields (PlanetTransferSheet et al.) stay above the IME. ScrollView keeps
 * taller bodies reachable. Sheet inset padding still clears the nav bar;
 * we do not also fold that inset into the keyboard lift (avoids a double gap).
 */
export interface BottomSheetProps {
  visible: boolean;
  onClose: () => void;
  title?: string;
  emoji?: string;
  subtitle?: string;
  header?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** 0–1 of the window height. Default 0.9. */
  maxHeightFraction?: number;
  /** Render the body WITHOUT the ScrollView (caller owns a FlatList). */
  scroll?: boolean;
  bodyStyle?: StyleProp<ViewStyle>;
  sheetStyle?: StyleProp<ViewStyle>;
  closeLabel?: string;
  testID?: string;
}

export const BottomSheet: React.FC<BottomSheetProps> = ({
  visible,
  onClose,
  title,
  emoji,
  subtitle,
  header,
  children,
  footer,
  maxHeightFraction = 0.9,
  scroll = true,
  bodyStyle,
  sheetStyle,
  closeLabel = 'Close',
  testID,
}) => {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const keyboardHeight = useKeyboardHeight();
  const maxHeight = sheetBodyMaxHeight(height, insets.top, maxHeightFraction, keyboardHeight);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={[styles.fill, keyboardHeight > 0 ? { paddingBottom: keyboardHeight } : null]}>
        <View style={styles.overlay}>
          <Pressable style={styles.backdrop} onPress={onClose} accessibilityRole="button" accessibilityLabel={closeLabel} />
          <View style={[styles.sheet, sheetInsetPadding(insets, SPACING.LG), { maxHeight }, sheetStyle]} testID={testID}>
            <View style={styles.handle} />
            {title != null && (
              <View style={styles.headerRow}>
                <View style={styles.titleWrap}>
                  <Text style={styles.title} numberOfLines={1}>
                    {emoji ? `${emoji} ` : ''}
                    {title}
                  </Text>
                  {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
                </View>
                <TouchableOpacity onPress={onClose} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }} accessibilityRole="button" accessibilityLabel={closeLabel}>
                  <Text style={styles.close}>✕</Text>
                </TouchableOpacity>
              </View>
            )}
            {header}
            {scroll ? (
              <ScrollView style={styles.body} contentContainerStyle={[styles.bodyContent, bodyStyle]} keyboardShouldPersistTaps="handled">
                {children}
              </ScrollView>
            ) : (
              <View style={[styles.body, bodyStyle]}>{children}</View>
            )}
            {footer ? <View style={styles.footer}>{footer}</View> : null}
          </View>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  fill: { flex: 1 },
  overlay: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: COLORS.SCRIM },
  sheet: { ...SURFACE.sheet, flexDirection: 'column', overflow: 'hidden' },
  handle: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: 'rgba(136, 146, 176, 0.4)', marginBottom: 10 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: SPACING.SM },
  titleWrap: { flex: 1, minWidth: 0, marginRight: SPACING.SM },
  title: { ...TEXT.PAGE_TITLE },
  subtitle: { ...TEXT.SECTION, marginTop: 2 },
  close: { color: COLORS.TEXT_SECONDARY, fontSize: 18, fontWeight: '700', paddingHorizontal: 4 },
  body: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  bodyContent: { flexGrow: 0, paddingBottom: SPACING.SM },
  footer: { paddingTop: SPACING.SM },
});
