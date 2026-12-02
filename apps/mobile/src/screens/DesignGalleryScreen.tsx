import React, { useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ACCENT, COLORS, SPACING, SURFACE, TEXT, type AccentKey } from '../theme';
import { BottomSheet, BoundedModalCard, Button, Collapsible, EmptyState, ErrorState, LoadingState, Panel, PanelSection, Row, SegmentedTabs, StatusBanner, SubScreen } from '../components/ui';
import { CustomizePanelsEditor } from '../components/settings/CustomizePanelsEditor';
import { ChartPanel } from '../components/chart/ChartPanel';
import { ChartScreen } from './ChartScreen';
import { fixtureChartStore } from '../../services/chart';

/**
 * DesignGalleryScreen — every 3.0 primitive in every accent (E1, #507).
 * Dev + staging only (theme.IS_DEV_SURFACE); opened from Settings › Display.
 * The point: eyeball the language on a real device before a single screen
 * is restyled, and adjust theme.ts ONCE. The Layout tab (E8, #514) mounts
 * the real Customize-panels editor against the LIVE layout context — edits
 * there are the player's own.
 */
const ACCENTS = Object.keys(ACCENT) as AccentKey[];
const EMOJI = ['📜', '🚀', '⚔️', '💠', '🛡️', '💰'];

export const DesignGalleryScreen: React.FC<{ visible: boolean; onClose: () => void }> = ({ visible, onClose }) => {
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<'panels' | 'banners' | 'rows' | 'overlays' | 'states' | 'layout' | 'chart'>('panels');
  const [chartOpen, setChartOpen] = useState(false);
  const [tapped, setTapped] = useState<number | null>(null);
  const [sheet, setSheet] = useState(false);
  const [modal, setModal] = useState(false);
  const [chip, setChip] = useState('all');

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={[styles.root, { paddingTop: insets.top }]}>
        <SubScreen title="Design gallery" emoji="🎨" subtitle="3.0 primitives · staging + dev only" value="E1" onBack={onClose} backLabel="Settings" scroll={false}>
          <SegmentedTabs
            tabs={[
              { id: 'panels', label: 'Panels' },
              { id: 'banners', label: 'Banners' },
              { id: 'rows', label: 'Rows' },
              { id: 'overlays', label: 'Overlays' },
              { id: 'states', label: 'States', badge: 2 },
              { id: 'layout', label: 'Layout' },
              { id: 'chart', label: 'Chart' },
            ]}
            active={tab}
            onChange={setTab}
          />
          {tab === 'layout' ? (
            <CustomizePanelsEditor onClose={() => setTab('panels')} backLabel="Gallery" />
          ) : (
          <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
            {tab === 'panels' && (
              <>
                <Text style={styles.h}>Panel — one per accent, collapsible, value on the right</Text>
                {ACCENTS.map((a, i) => (
                  <Panel key={a} title={`${a[0]!.toUpperCase()}${a.slice(1)} panel`} emoji={EMOJI[i]} value={i === 0 ? 'Level 42' : `${(i + 1) * 7}`} accent={a} collapsible storageKey={`gallery.${a}`} subtitle={i === 1 ? 'with a subtitle line' : undefined} footer={i === 0 ? 'Estimates at your pace · tap for the full ladder' : undefined}>
                    <PanelSection title="Next unlocks" />
                    <Row pill="L12" title="Warp Drive II" detail="3,400 XP to go · ~2 days" />
                    <Row pill="L15" title="Tesseract" detail="9,900 XP to go · ~5 days" />
                  </Panel>
                ))}
                <Panel title="Tap-through panel (no accent)" accent="none" onPress={() => setModal(true)} value="›">
                  <Text style={styles.p}>The whole card is a button. Opens a BoundedModalCard.</Text>
                </Panel>
                <Text style={styles.h}>Bare Collapsible (no Panel)</Text>
                <Collapsible header={<Text style={styles.p}>Recent sectors (12)</Text>} storageKey="gallery.bare" defaultCollapsed>
                  <Row title="Sector 1042" detail="2 min ago" onPress={() => undefined} />
                  <Row title="Sector 988" detail="9 min ago" onPress={() => undefined} />
                </Collapsible>
              </>
            )}
            {tab === 'banners' && (
              <>
                <Text style={styles.h}>StatusBanner — one line, one action</Text>
                <StatusBanner accent="info" emoji="🪐" title="Landed on Kepler Prime" detail="Hidden and protected. Moving, warping or attacking launches you." action={{ label: 'Launch', onPress: () => undefined }} />
                <StatusBanner accent="attention" emoji="📜" title="Season ends in 3 days" detail="Spend your turns — they don't carry over." />
                <StatusBanner accent="danger" emoji="🛡️" title="Shields depleted" detail="Hull takes full damage until you repair." action={{ label: 'Repair', onPress: () => undefined, busy: true }} />
                <StatusBanner accent="legend" emoji="💠" title="Legend rank 3 reached" onDismiss={() => undefined} />
                <StatusBanner accent="federation" emoji="⚖️" title="Immune until 14:30" detail="No one can attack you — and you can't attack or lay mines." action={{ label: 'Void', onPress: () => undefined }} />
                <StatusBanner accent="economy" emoji="🤝" title="Stake paid out 12,400 cr" onPress={() => undefined} />
                <StatusBanner accent="danger" title="You're offline" detail="Actions will fail until the connection returns." />
              </>
            )}
            {tab === 'rows' && (
              <>
                <Text style={styles.h}>Row — pill / emoji / value / action / press</Text>
                <Panel title="Services" emoji="🏪" value="Stardock" accent="federation">
                  <Row emoji="📈" title="Trading" detail="Buy low, sell high" value="1 turn" onPress={() => undefined} />
                  <Row emoji="🏦" title="Banking" value="free" onPress={() => undefined} />
                  <Row emoji="🕵️" title="Informants" detail="Who enters this sector, for a few hours" onPress={() => undefined} />
                  <Row emoji="⚔️" title="Attack Port" detail="Heavy faction consequences" action={{ label: 'Attack', onPress: () => undefined, tone: 'danger' }} />
                </Panel>
                <Panel title="Contacts" emoji="👥" value="3" accent="danger">
                  <Row pill="☠️" pillTone="dim" title="Red Baron (T4)" detail="F:120 S:400 T:12" action={{ label: 'Engage', onPress: () => undefined }} />
                  <Row pill="🛡️" pillTone="dim" title="Fed Patrol (T2)" detail="F:60 S:200 T:4" action={{ label: 'Engage', onPress: () => undefined, tone: 'ghost' }} />
                  <Row emoji="🚀" title="Tenacious1" detail="L100 · PvP eligible" value="⚔️" muted />
                </Panel>
                <Text style={styles.h}>SegmentedTabs — chips variant</Text>
                <SegmentedTabs variant="chips" tabs={[{ id: 'all', label: 'All' }, { id: 'game', label: 'Game' }, { id: 'players', label: 'Players', badge: 4 }, { id: 'x', label: 'Disabled', disabled: true }]} active={chip} onChange={setChip} />
              </>
            )}
            {tab === 'overlays' && (
              <>
                <Text style={styles.h}>BottomSheet / BoundedModalCard</Text>
                <Panel title="Open a BottomSheet" accent="info" onPress={() => setSheet(true)} value="›" />
                <Panel title="Open a BoundedModalCard" accent="info" onPress={() => setModal(true)} value="›" />
              </>
            )}
            {tab === 'chart' && (
              <>
                <Text style={styles.h}>STARNAV 2002 chart — fixture (E11 leg 2, #558)</Text>
                <ChartPanel store={fixtureChartStore} onExpand={() => setChartOpen(true)} onSectorPress={setTapped} />
                <Panel title="Fixture" emoji="🧪" accent="none" subtitle="~600 sectors · level 3 · mixed detail + age · trail · ★ · notes · hazards">
                  <Text style={styles.p}>{tapped == null ? 'Tap a sector on the chart.' : `Tapped sector ${tapped}.`}</Text>
                  <Button label="Open the full-screen chart" onPress={() => setChartOpen(true)} />
                </Panel>
              </>
            )}
            {tab === 'states' && (
              <>
                <Text style={styles.h}>LoadingState</Text>
                <LoadingState panels={2} />
                <Text style={styles.h}>ErrorState</Text>
                <ErrorState message="Scanner sweep failed" onRetry={() => undefined} />
                <Text style={styles.h}>EmptyState inside a Panel</Text>
                <Panel title="Beacons" emoji="📡" value="0" accent="info" collapsible storageKey="gallery.empty">
                  <EmptyState text="No beacons in this sector." />
                </Panel>
              </>
            )}
            <View style={{ height: SPACING.XXL }} />
          </ScrollView>
          )}
        </SubScreen>

        <ChartScreen visible={chartOpen} onClose={() => setChartOpen(false)} store={fixtureChartStore} onSectorPress={setTapped} />
        <BottomSheet visible={sheet} onClose={() => setSheet(false)} title="Explored sectors" emoji="🗺️" subtitle="1,204 charted" footer={<Row title="Footer stays pinned" value="✓" />}>
          {Array.from({ length: 30 }).map((_, i) => (
            <Row key={i} title={`Sector ${1000 + i}`} detail="Federation · 2 ports" onPress={() => undefined} />
          ))}
        </BottomSheet>
        <BoundedModalCard visible={modal} onClose={() => setModal(false)} title="UNLOCK LADDER" cardStyle={SURFACE.modal}>
          <Text style={styles.p}>A bounded modal: header pinned, body scrolls, footer pinned.</Text>
          {Array.from({ length: 20 }).map((_, i) => (
            <Row key={i} pill={`L${i * 5}`} title={`Unlock ${i}`} detail="detail line" muted={i < 4} />
          ))}
        </BoundedModalCard>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.BACKGROUND },
  body: { padding: SPACING.LG },
  h: { ...TEXT.SECTION, marginBottom: SPACING.SM, marginTop: SPACING.SM, textTransform: 'uppercase', letterSpacing: 1 },
  p: { ...TEXT.BODY },
});
