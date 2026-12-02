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
import { modalCardMaxHeight, overlayInsetPadding } from '../utils/modalLayout';
import { COLORS } from '../theme';

/**
 * BoundedModalCard — THE centered card modal (#293 pattern, one copy).
 *
 * A card whose content can grow (a profile's honors, an admin broadcast, a
 * glossary entry…) must never outgrow the window, or the button that
 * dismisses it slides off-screen — on web there is no back button, so the
 * player is trapped until they refresh the tab. This component owns that
 * layout logic; each modal keeps its own look via `cardStyle`/`bodyStyle`:
 *
 *  - card `maxHeight` = window − safe-area insets − gutter × 2
 *  - `children` scroll inside a ScrollView that shrinks before anything else
 *  - `header` / `title` and `footer` are pinned OUTSIDE the scroll — put the
 *    modal's buttons in `footer` so they are always reachable
 *  - the backdrop Pressable is a SIBLING of the card, so taps inside the card
 *    never bubble into it; `onRequestClose` covers Android back and, on
 *    react-native-web, the Escape key
 *  - `dismissable={false}` = a forced choice (escape pod, arrest, encounter):
 *    no backdrop tap, no back button / Escape — the footer is the only way out
 */
type Dismissal =
  | {
      /** Default: backdrop tap, Android back and (web) Escape all close. */
      dismissable?: true;
      /** Fired by the header ✕, the backdrop, Android back and (on web) Escape. */
      onClose: () => void;
    }
  | {
      /** A forced choice: the footer is the only way out. */
      dismissable: false;
      /** Only the header ✕ (when `title` is set) can fire it. */
      onClose?: () => void;
    };

export type BoundedModalCardProps = Dismissal & {
  visible: boolean;
  /** Standard pinned header: uppercase label + ✕. For a custom one use `header`. */
  title?: string;
  /** Custom pinned header, rendered as-is above the scrolling body. */
  header?: React.ReactNode;
  /** The scrolling body. */
  children: React.ReactNode;
  /** Pinned below the body — never scrolls away. */
  footer?: React.ReactNode;
  animationType?: 'fade' | 'slide' | 'none';
  /** Overlay padding around the card; also the height budget's gutter. */
  gutter?: number;
  /** Overlay (scrim) color behind the card. */
  overlayColor?: string;
  /** The modal's look: background, border, padding, width/maxWidth. */
  cardStyle?: StyleProp<ViewStyle>;
  /** Extra ScrollView contentContainerStyle (e.g. `alignItems: 'center'`). */
  bodyStyle?: StyleProp<ViewStyle>;
  /** Accessibility label for the ✕ and the backdrop. */
  closeLabel?: string;
  /**
   * Where the card sits in the window. 'top' is for a card that opens the
   * keyboard at once (the Hail search): on edge-to-edge Android the window
   * never resizes and RN's Modal ignores KeyboardAvoidingView, so a centred
   * card would slide under the keyboard. At the top it never reaches it.
   */
  anchor?: 'center' | 'top';
};

export const DEFAULT_MODAL_GUTTER = 24;

export const BoundedModalCard: React.FC<BoundedModalCardProps> = ({
  visible,
  onClose,
  title,
  header,
  children,
  footer,
  dismissable = true,
  animationType = 'fade',
  gutter = DEFAULT_MODAL_GUTTER,
  overlayColor = 'rgba(0, 0, 0, 0.7)',
  cardStyle,
  bodyStyle,
  closeLabel = 'Close',
  anchor = 'center',
}) => {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const cardMaxHeight = modalCardMaxHeight(windowHeight, insets, gutter);

  return (
    <Modal
      visible={visible}
      transparent
      animationType={animationType}
      onRequestClose={dismissable ? onClose : undefined}
    >
      <View
        style={[
          styles.overlay,
          anchor === 'top' && styles.overlayTop,
          { backgroundColor: overlayColor },
          // left/right too: a landscape cutout or side nav bar (#458)
          overlayInsetPadding(insets, gutter),
        ]}
      >
        {dismissable && (
          <Pressable
            style={styles.backdrop}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={closeLabel}
          />
        )}
        <View style={[styles.card, cardStyle, { maxHeight: cardMaxHeight }]}>
          {title != null && (
            <View style={styles.headerRow}>
              <Text style={styles.headerTitle}>{title}</Text>
              <TouchableOpacity
                onPress={onClose}
                hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                accessibilityRole="button"
                accessibilityLabel={closeLabel}
              >
                <Text style={styles.headerClose}>✕</Text>
              </TouchableOpacity>
            </View>
          )}
          {header}

          <ScrollView
            style={styles.body}
            contentContainerStyle={[styles.bodyContent, bodyStyle]}
            showsVerticalScrollIndicator
          >
            {children}
          </ScrollView>

          {footer}
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  overlayTop: {
    justifyContent: 'flex-start',
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
  },
  // Column so the ScrollView body can shrink between the pinned header and
  // footer once maxHeight bites. Look (colors, padding, width) comes from
  // the modal's cardStyle.
  card: {
    flexDirection: 'column',
    overflow: 'hidden',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  headerTitle: {
    color: COLORS.TEXT_SECONDARY,
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 1,
    textTransform: 'uppercase',
  },
  headerClose: {
    color: COLORS.TEXT_SECONDARY,
    fontSize: 18,
    fontWeight: '700',
    paddingHorizontal: 4,
  },
  // flexGrow 0 + flexShrink 1 + minHeight 0: size to content, shrink (and
  // scroll) when the card hits maxHeight. minHeight 0 matters on web, where
  // a flex item otherwise refuses to shrink below its content height.
  body: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
  },
  bodyContent: {
    flexGrow: 0,
  },
});
