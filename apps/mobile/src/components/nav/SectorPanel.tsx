// registry key: nav.sector (3.0 E2, #508) — pinned, never hideable.
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { FAVORITE_TAG_MAX_LENGTH, normalizeFavoriteTag } from '@bbs/domain';
import type { SectorNote } from '../../../services/seamTypes';
import { landmarkInteract } from '../../../services/actions';
import { useCutscene } from '../../contexts/CutsceneContext';
import { useToast } from '../../contexts/ToastContext';
import { ACCENT, COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Collapsible, Panel, PanelSection, Row } from '../ui';

interface POI {
  id: string;
  name: string;
  type: string;
  description?: string | null;
}

export interface SectorPanelProps {
  sectorId: string;
  /** Player-bestowed name (season insignia), e.g. "Sector 1832 · Vega's Folly". */
  sectorName?: string | null;
  territory?: string;
  pvpEnabled: boolean;
  /** Trait chips ("Space Port", "2 Pirates", hazards…) — computed by the screen. */
  traits: string[];
  landmarks: POI[];
  /** Fired after a landmark interaction succeeds (the screen reloads). */
  onLandmarkChanged: () => void;
  // Favorites & notes (#1240) — the list itself lives on the screen (E11 moves it).
  currentNote: SectorNote | undefined;
  savingNote: boolean;
  onSaveNote: (favorite: boolean, note: string, tag?: string) => void | Promise<void>;
  favoritesCount: number;
  onOpenFavorites: () => void;
}

const TERRITORY = {
  federation: { label: 'Federation Space', colour: ACCENT.federation },
  pirate: { label: 'Pirate Territory', colour: ACCENT.danger },
  neutral: { label: 'Neutral Space', colour: COLORS.TEXT_SECONDARY },
} as const;

const LANDMARK_ICONS: Record<string, string> = { beacon: '📡', ruins: '🏛️', anomaly: '🌀', blackhole: '🕳️' };
const LANDMARK_ACTIONS: Record<string, { action: string; cost: string; desc: string }> = {
  beacon: { action: 'Activate', cost: 'Free', desc: 'Reveal all adjacent sectors on your map. Free.' },
  ruins: { action: 'Explore', cost: '2 turns', desc: 'Spend 2 turns to salvage. Random loot.' },
  anomaly: { action: 'Investigate', cost: 'Free', desc: 'Probe the anomaly. Unpredictable results. Free.' },
  blackhole: { action: 'Transit', cost: '1 turn', desc: 'Jump ~40-80 sectors. 20% damage chance. 1 turn.' },
};

export const SectorPanel: React.FC<SectorPanelProps> = ({
  sectorId,
  sectorName,
  territory,
  pvpEnabled,
  traits,
  landmarks,
  onLandmarkChanged,
  currentNote,
  savingNote,
  onSaveNote,
  favoritesCount,
  onOpenFavorites,
}) => {
  const { toast, confirm } = useToast();
  const { playCutscene } = useCutscene();
  const [noteDraft, setNoteDraft] = useState('');
  const [tagDraft, setTagDraft] = useState('');

  // Keep the editable drafts in sync with the active sector.
  useEffect(() => {
    setNoteDraft(currentNote?.note || '');
  }, [sectorId, currentNote?.note]);
  useEffect(() => {
    setTagDraft(currentNote?.tag || '');
  }, [sectorId, currentNote?.tag]);

  const tagDirty = normalizeFavoriteTag(tagDraft) !== (currentNote?.tag ?? null);
  const noteDirty = noteDraft !== (currentNote?.note || '');
  const favorite = currentNote?.favorite ?? false;

  const sectorNumber = sectorId.split('-').pop() || sectorId;
  const t = TERRITORY[(territory as keyof typeof TERRITORY) ?? 'neutral'] ?? TERRITORY.neutral;
  const safe = territory === 'federation' || !pvpEnabled;

  const handleLandmark = (landmark: POI) => {
    const landmarkId = typeof landmark === 'string' ? landmark : landmark?.id;
    const landmarkName = typeof landmark === 'string' ? landmark : landmark?.name || 'Landmark';
    const landmarkType = typeof landmark === 'string' ? 'unknown' : landmark?.type || 'unknown';
    const info = LANDMARK_ACTIONS[landmarkType] ?? { action: 'Interact', cost: 'Free', desc: 'Investigate this landmark.' };

    confirm({
      title: landmarkName,
      message: info.desc,
      confirmText: info.action,
      onConfirm: async () => {
        try {
          // Travel cut scene (issue #827): black hole transits get a masking
          // scene; other landmark types resolve without one. Errors rethrow
          // from playCutscene into this catch; result is consumed exactly once.
          const interactCall = landmarkInteract({ landmarkId });
          if (landmarkType === 'blackhole') {
            await playCutscene('blackhole', { awaitFn: () => interactCall });
          }
          const response = await interactCall;
          if (!response) {
            toast.error('Failed', 'No response from server. Try again.');
            return;
          }
          if (response.ok) {
            toast.success('Result', response.data?.message || 'Action complete!');
            onLandmarkChanged();
          } else {
            toast.error('Failed', response.message || 'Unable to interact with landmark.');
          }
        } catch (err: any) {
          console.error('Landmark interact error:', err);
          toast.error('Failed', err?.message || 'Interaction failed. Please try again.');
        }
      },
    });
  };

  return (
    <Panel
      title={`Sector ${sectorNumber}${sectorName ? ` · ${sectorName}` : ''}`}
      panelKey="nav.sector"
      accent={territory === 'federation' ? 'federation' : territory === 'pirate' ? 'danger' : 'info'}
      value={
        <Text style={[styles.territory, { color: t.colour }]} numberOfLines={1}>
          {t.label} {safe ? '🛡️' : '⚔️'}
        </Text>
      }
      headerRight={
        // Favorite toggle (#1240, QOL-4). The ★ Favorites link opens the
        // dedicated sheet (#585) with Warp; chart ★ filter is still available.
        <TouchableOpacity
          style={styles.star}
          disabled={savingNote}
          onPress={() => onSaveNote(!favorite, noteDraft)}
          accessibilityRole="button"
          accessibilityLabel={favorite ? 'Remove sector from favorites' : 'Add sector to favorites'}
          hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
        >
          <Text style={styles.starText}>{favorite ? '⭐' : '☆'}</Text>
        </TouchableOpacity>
      }
    >
      {traits.length > 0 && (
        <View style={styles.traits}>
          {traits.map((trait, index) => (
            <View key={index} style={styles.traitChip}>
              <Text style={styles.traitText}>{trait}</Text>
            </View>
          ))}
        </View>
      )}

      {landmarks.length > 0 && (
        <>
          <PanelSection title="🗺️ Landmarks" />
          {landmarks.map((lm) => {
            const lmType = lm?.type || '';
            const info = LANDMARK_ACTIONS[lmType];
            const name = typeof lm === 'string' ? lm : lm.name;
            return (
              <Row
                key={typeof lm === 'string' ? lm : lm.id}
                emoji={LANDMARK_ICONS[lmType] || '⭐'}
                title={name}
                detail={[info?.cost ?? 'Free', lm?.description || ''].filter(Boolean).join(' · ')}
                action={{ label: info?.action ?? 'Interact', onPress: () => handleLandmark(lm), tone: 'ghost' }}
              />
            );
          })}
        </>
      )}

      {/* Sector note editor (#1240) — folded behind ✎, remembered. */}
      <Collapsible
        storageKey="nav.sector.note"
        defaultCollapsed
        accessibilityLabel="Sector note"
        header={
          <View style={styles.noteHeader}>
            <Text style={styles.noteLabel}>✎ note{currentNote?.note ? ' · saved' : ''}</Text>
            <TouchableOpacity onPress={onOpenFavorites} hitSlop={{ top: 8, bottom: 8 }}>
              <Text style={styles.favoritesLink}>★ Favorites ({favoritesCount})</Text>
            </TouchableOpacity>
          </View>
        }
      >
        <View style={styles.noteBody}>
          {/* Free-text tag on a starred sector (#416) — the favorites filter. */}
          {favorite && (
            <TextInput
              style={styles.input}
              value={tagDraft}
              onChangeText={setTagDraft}
              placeholder="Tag (e.g. fuel stop, hideout)"
              placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
              maxLength={FAVORITE_TAG_MAX_LENGTH}
              autoCorrect={false}
              editable={!savingNote}
            />
          )}
          <TextInput
            style={[styles.input, styles.noteInput]}
            value={noteDraft}
            onChangeText={setNoteDraft}
            placeholder="Add a note for this sector…"
            placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
            multiline
            maxLength={200}
            editable={!savingNote}
          />
          <View style={styles.noteFooter}>
            <Text style={styles.noteCount}>{noteDraft.length}/200</Text>
            <TouchableOpacity
              style={[styles.saveBtn, (savingNote || (!noteDirty && !tagDirty)) && styles.saveBtnDisabled]}
              disabled={savingNote || (!noteDirty && !tagDirty)}
              onPress={() => onSaveNote(favorite, noteDraft, favorite ? tagDraft : undefined)}
              accessibilityRole="button"
            >
              <Text style={styles.saveBtnText}>{savingNote ? 'Saving…' : 'Save'}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Collapsible>
    </Panel>
  );
};

const styles = StyleSheet.create({
  territory: { ...TEXT.PANEL_VALUE, maxWidth: 150 },
  star: { marginLeft: SPACING.SM, paddingHorizontal: 2 },
  starText: { fontSize: 20, color: COLORS.GOLD },
  traits: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 2 },
  traitChip: {
    backgroundColor: COLORS.BACKGROUND,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: RADIUS.PILL,
    marginRight: SPACING.SM,
    marginBottom: SPACING.XS,
  },
  traitText: { ...TEXT.DIM, fontSize: 12 },
  noteHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: SPACING.SM },
  noteLabel: { ...TEXT.SECTION },
  favoritesLink: { color: COLORS.TEAL, fontSize: 12, fontWeight: '600', marginRight: SPACING.SM },
  noteBody: { marginTop: SPACING.SM },
  input: {
    backgroundColor: COLORS.BACKGROUND,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    borderRadius: RADIUS.SM,
    color: COLORS.TEXT_PRIMARY,
    fontSize: 13,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: SPACING.SM,
  },
  noteInput: { minHeight: 44, textAlignVertical: 'top', marginBottom: 0 },
  noteFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: SPACING.SM },
  noteCount: { ...TEXT.DIM, color: COLORS.TEXT_PLACEHOLDER },
  saveBtn: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingHorizontal: 14, paddingVertical: 6 },
  saveBtnDisabled: { opacity: 0.4 },
  saveBtnText: { ...TEXT.BUTTON, fontSize: 12 },
});
