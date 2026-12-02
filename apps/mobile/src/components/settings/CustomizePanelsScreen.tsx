import React from 'react';
import { Modal, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useUiLayout } from '../../contexts/UiLayoutContext';
import { COLORS } from '../../theme';
import { CustomizePanelsEditor } from './CustomizePanelsEditor';

/**
 * CustomizePanelsScreen (3.0 E8, #514) — the editor's full-screen host, the
 * same Modal + safe-area mount as the Captain page. Mounted ONCE in the
 * authenticated tree (App.tsx) and driven by the layout context, so the
 * Display row AND any long-pressed panel's "Customize panels…" open the
 * same editor, on the tab they came from.
 */
export const CustomizePanelsScreen: React.FC = () => {
  const { editorOpen, editorTab, closeEditor } = useUiLayout();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={editorOpen} animationType="slide" onRequestClose={closeEditor}>
      <View style={[styles.root, { paddingTop: insets.top }]}>
        {editorOpen && <CustomizePanelsEditor key={editorTab ?? 'all'} initialTab={editorTab} onClose={closeEditor} />}
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.BACKGROUND },
});
