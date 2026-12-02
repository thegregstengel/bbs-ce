import React from 'react';
import { Switch } from 'react-native';
import { UI_TAB_TITLES, panelEntry, type PanelKey } from '@bbs/contracts/ui-layout';
import { useOptionalUiLayout } from '../../contexts/UiLayoutContext';
import { COLORS } from '../../theme';
import { canMove, isCollapsedDefault } from '../../utils/uiLayoutOps';
import { BottomSheet } from './BottomSheet';
import { Note } from './FormControls';
import { Row } from './Row';

/**
 * Long-press duration for a Panel header. RN's Touchable default is 370 ms
 * (web: 500 ms); 450 ms is long enough that a scroll-stall never opens the
 * sheet by accident and short enough to feel immediate on Android.
 */
export const PANEL_LONG_PRESS_MS = 450;

/**
 * PanelOptionsSheet (3.0 E8, #514) — the in-place door: what a long-press on
 * a Panel header opens. Hide (hideable only) · Move up / Move down (never for
 * pinned; relative to VISIBLE neighbours) · Collapsed by default (collapsible
 * only) · "Customize panels…" into the editor. Renders nothing outside the
 * UiLayoutProvider (signed-out states have no layout to edit).
 */
export const PanelOptionsSheet: React.FC<{ panelKey: PanelKey; title: string; emoji?: string; onClose: () => void }> = ({ panelKey, title, emoji, onClose }) => {
  const ctx = useOptionalUiLayout();
  const entry = panelEntry(panelKey);
  if (!ctx || !entry) return null;

  // The tip fires on close so it is not hidden behind the sheet's own modal.
  const close = () => {
    onClose();
    ctx.noteGesture();
  };
  const up = canMove(ctx.layout, panelKey, -1, { visibleOnly: true });
  const down = canMove(ctx.layout, panelKey, 1, { visibleOnly: true });
  const folded = isCollapsedDefault(ctx.layout, panelKey);

  return (
    <BottomSheet visible onClose={close} title={title} emoji={emoji} subtitle={`Panel options · ${UI_TAB_TITLES[entry.tab]}`} maxHeightFraction={0.75} testID="panel-options-sheet">
      {entry.pinned ? (
        <Note>🔒 This panel is fixed: always shown, always at this position.</Note>
      ) : !entry.hideable ? (
        <Note>🔒 This panel is always shown — you can still move it.</Note>
      ) : null}

      {entry.hideable && (
        <Row
          emoji="🙈"
          title="Hide this panel"
          detail="Bring it back any time under Settings › Display › Customize panels"
          onPress={() => {
            ctx.hidePanel(panelKey);
            close();
          }}
        />
      )}
      {!entry.pinned && (
        <>
          <Row emoji="▲" title="Move up" detail={up ? undefined : 'Already at the top'} muted={!up} onPress={up ? () => ctx.movePanel(panelKey, -1, { visibleOnly: true }) : undefined} />
          <Row emoji="▼" title="Move down" detail={down ? undefined : 'Already at the bottom'} muted={!down} onPress={down ? () => ctx.movePanel(panelKey, 1, { visibleOnly: true }) : undefined} />
        </>
      )}
      {entry.collapsible && (
        <Row
          emoji="▸"
          title="Collapsed by default"
          detail="Start folded whenever the tab opens"
          value={
            <Switch
              value={folded}
              onValueChange={(v) => ctx.setCollapsedDefault(panelKey, v)}
              trackColor={{ false: COLORS.BORDER, true: COLORS.TEAL }}
              thumbColor={folded ? COLORS.TEXT_ON_PRIMARY : COLORS.TEXT_TERTIARY}
              accessibilityLabel="Collapsed by default"
            />
          }
        />
      )}
      <Row
        emoji="🧩"
        title="Customize panels…"
        detail="Reorder, hide and reset the panels on every tab"
        onPress={() => {
          close();
          ctx.openEditor(entry.tab);
        }}
      />
    </BottomSheet>
  );
};
