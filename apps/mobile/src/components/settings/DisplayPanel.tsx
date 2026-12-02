import React from 'react';
import { Switch } from 'react-native';
import { useCutscene } from '../../contexts/CutsceneContext';
import { useUiLayout } from '../../contexts/UiLayoutContext';
import { COLORS, IS_DEV_SURFACE } from '../../theme';
import { Panel, Row } from '../ui';

/**
 * DisplayPanel (3.0 E5, registry key `settings.display`) — the cinematic
 * toggle, the "Customize panels" door into the layout editor (3.0 E8, #514;
 * the editor itself is CustomizePanelsScreen, hosted once in App.tsx) and the
 * E1 design gallery (staging + dev only).
 */
export const DisplayPanel: React.FC<{ onOpenGallery: () => void }> = ({ onOpenGallery }) => {
  const { cutscenesEnabled, setCutscenesEnabled } = useCutscene();
  const { openEditor } = useUiLayout();
  return (
    <Panel title="Display" emoji="🖥️" accent="info" panelKey="settings.display">
      <Row
        title="Cinematic transitions"
        detail="Cut-scene art during docking, landing, and encounters"
        value={
          <Switch
            value={cutscenesEnabled}
            onValueChange={setCutscenesEnabled}
            trackColor={{ false: COLORS.BORDER, true: COLORS.TEAL }}
            thumbColor={cutscenesEnabled ? COLORS.TEXT_ON_PRIMARY : COLORS.TEXT_TERTIARY}
            accessibilityLabel="Cinematic transitions"
          />
        }
      />
      <Row
        emoji="🧩"
        title="Customize panels"
        detail="Hide, reorder, fold and reset the panels on every tab"
        onPress={() => openEditor()}
        testID="settings-customize-panels"
      />
      {IS_DEV_SURFACE && (
        <Row
          emoji="🎨"
          title="Design gallery"
          detail="3.0 primitives in every accent — staging + dev only"
          onPress={onOpenGallery}
        />
      )}
    </Panel>
  );
};
