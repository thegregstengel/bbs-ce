import React, { useState } from 'react';
import { StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { UI_TABS, UI_TAB_TITLES, panelEntry, type PanelKey, type UiTab } from '@bbs/contracts/ui-layout';
import { useToast } from '../../contexts/ToastContext';
import { useUiLayout } from '../../contexts/UiLayoutContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { canMove, describeTab, isCollapsedDefault, isTabCustomized, tabHidden, tabOrder } from '../../utils/uiLayoutOps';
import { Button, Note, Panel, Row, SubScreen } from '../ui';

/**
 * CustomizePanelsEditor (3.0 E8, #514) — Settings › Display › Customize
 * panels. Two pages on the SubScreen shell:
 *
 *   top   one Row per customizable tab (UI_TAB_TITLES) + "Reset all panels"
 *         (danger, behind a plain ConfirmDialog — reversible, not name-typed)
 *   tab   that tab's panels in the player's CURRENT order, one editor row
 *         each: ▲ ▼ (never for pinned), a visibility Switch (disabled with a
 *         🔒 for pinned / locked), "Collapsed by default" for collapsible
 *         rows; "Reset this tab" at the bottom.
 *
 * Every row comes from the REGISTRY (contracts/ui-layout), not from the
 * screens — a panel the current sector can't show (no port here) still has
 * its row, and a key the registry drops disappears from here the same day.
 * No drag library: two arrow buttons move one step at a time (#514).
 */
export interface CustomizePanelsEditorProps {
  onClose: () => void;
  /** Open straight on one tab (the long-press sheet's "Customize panels…"). */
  initialTab?: UiTab | null;
  backLabel?: string;
}

export const CustomizePanelsEditor: React.FC<CustomizePanelsEditorProps> = ({ onClose, initialTab = null, backLabel = 'Settings' }) => {
  const layoutCtx = useUiLayout();
  const { layout, resetAll, resetTab } = layoutCtx;
  const { confirm } = useToast();
  const [tab, setTab] = useState<UiTab | null>(initialTab);

  const confirmResetAll = () =>
    confirm({
      title: 'Reset all panels?',
      message: 'Every tab goes back to its default order with nothing hidden and the default folds. You can customize again any time.',
      confirmText: 'Reset all',
      destructive: true,
      onConfirm: () => resetAll(),
    });

  if (tab) {
    const order = tabOrder(layout, tab);
    const hidden = new Set(tabHidden(layout, tab));
    return (
      <SubScreen title={UI_TAB_TITLES[tab]} emoji="🧩" subtitle="Customize panels" value={`${order.length - hidden.size}/${order.length}`} onBack={() => setTab(null)} backLabel="All tabs" testID="customize-panels-tab">
        <Panel title="Panels" emoji="🗂️" accent="info" subtitle="Switch a panel off, ▲ ▼ to move it, or fold it by default. 🔒 panels always show.">
          {order.map((key) => (
            <PanelEditorRow key={key} panelKey={key} hidden={hidden.has(key)} />
          ))}
        </Panel>
        <Button tone="ghost" label="Reset this tab" onPress={() => resetTab(tab)} disabled={!isTabCustomized(layout, tab)} testID="customize-panels-reset-tab" />
      </SubScreen>
    );
  }

  return (
    <SubScreen title="Customize panels" emoji="🧩" subtitle="Hide, reorder and fold the panels on every tab" onBack={onClose} backLabel={backLabel} testID="customize-panels">
      <Note style={styles.tip}>Tip: long-press any panel header in the game for the same options in place.</Note>
      <Panel title="Tabs" emoji="🗂️" accent="info">
        {UI_TABS.map((t) => (
          <Row key={t} title={UI_TAB_TITLES[t]} detail={describeTab(layout, t)} onPress={() => setTab(t)} testID={`customize-panels-tab-${t}`} />
        ))}
      </Panel>
      <Panel title="Reset" emoji="↩️" accent="danger">
        <Row title="Reset all panels" detail="Default order, nothing hidden, default folds — on every tab" action={{ label: 'Reset all', tone: 'danger', onPress: confirmResetAll }} />
      </Panel>
    </SubScreen>
  );
};

/** One registry row: arrows · title + state · visibility switch (+ the fold toggle). */
const PanelEditorRow: React.FC<{ panelKey: PanelKey; hidden: boolean }> = ({ panelKey, hidden }) => {
  const { layout, hidePanel, showPanel, movePanel, setCollapsedDefault } = useUiLayout();
  const entry = panelEntry(panelKey);
  if (!entry) return null;
  const up = canMove(layout, panelKey, -1);
  const down = canMove(layout, panelKey, 1);
  const folded = isCollapsedDefault(layout, panelKey);
  const state = entry.pinned ? '🔒 Always shown · fixed position' : !entry.hideable ? '🔒 Always shown' : hidden ? 'Hidden' : 'Shown';

  return (
    <View style={[styles.row, hidden && styles.rowHidden]} testID={`customize-panels-row-${panelKey}`}>
      <View style={styles.arrows}>
        {entry.pinned ? (
          <Text style={styles.pin}>📌</Text>
        ) : (
          <>
            <TouchableOpacity style={[styles.arrow, !up && styles.arrowOff]} disabled={!up} onPress={() => movePanel(panelKey, -1)} accessibilityRole="button" accessibilityLabel={`Move ${entry.title} up`} hitSlop={{ top: 4, bottom: 2, left: 6, right: 6 }}>
              <Text style={styles.arrowText}>▲</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.arrow, !down && styles.arrowOff]} disabled={!down} onPress={() => movePanel(panelKey, 1)} accessibilityRole="button" accessibilityLabel={`Move ${entry.title} down`} hitSlop={{ top: 2, bottom: 4, left: 6, right: 6 }}>
              <Text style={styles.arrowText}>▼</Text>
            </TouchableOpacity>
          </>
        )}
      </View>
      <View style={styles.body}>
        <Text style={styles.title} numberOfLines={2}>{entry.title}</Text>
        <Text style={styles.detail}>{state}</Text>
        {entry.collapsible && (
          <View style={styles.foldRow}>
            <Text style={styles.foldLabel}>Collapsed by default</Text>
            <Switch
              value={folded}
              onValueChange={(v) => setCollapsedDefault(panelKey, v)}
              trackColor={{ false: COLORS.BORDER, true: COLORS.TEAL }}
              thumbColor={folded ? COLORS.TEXT_ON_PRIMARY : COLORS.TEXT_TERTIARY}
              style={styles.smallSwitch}
              accessibilityLabel={`${entry.title} collapsed by default`}
            />
          </View>
        )}
      </View>
      <Switch
        value={!hidden}
        disabled={!entry.hideable}
        onValueChange={(on) => (on ? showPanel(panelKey) : hidePanel(panelKey))}
        trackColor={{ false: COLORS.BORDER, true: COLORS.TEAL }}
        thumbColor={!hidden ? COLORS.TEXT_ON_PRIMARY : COLORS.TEXT_TERTIARY}
        style={!entry.hideable && styles.switchOff}
        accessibilityLabel={`${entry.title} shown`}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  tip: { marginBottom: SPACING.MD },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: COLORS.BORDER },
  rowHidden: { opacity: 0.6 },
  arrows: { width: 32, alignItems: 'center', justifyContent: 'center', marginRight: SPACING.SM },
  arrow: { width: 28, height: 22, borderRadius: RADIUS.SM, backgroundColor: COLORS.BACKGROUND, alignItems: 'center', justifyContent: 'center', marginVertical: 1 },
  arrowOff: { opacity: 0.3 },
  arrowText: { color: COLORS.TEAL, fontSize: 11, fontWeight: '700' },
  pin: { fontSize: 14 },
  body: { flex: 1, minWidth: 0 },
  title: { ...TEXT.ROW_TITLE },
  detail: { ...TEXT.ROW_DETAIL },
  foldRow: { flexDirection: 'row', alignItems: 'center', marginTop: 2 },
  foldLabel: { ...TEXT.DIM, marginRight: SPACING.SM },
  smallSwitch: { transform: [{ scale: 0.8 }] },
  switchOff: { opacity: 0.4 },
});
