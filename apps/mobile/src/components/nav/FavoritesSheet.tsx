/**
 * Favorite sectors list (#1240 / #585) — dedicated sheet with Warp (and Move
 * when adjacent). Chart ★ filter still exists; this is the quick-recall path
 * that does not require opening SectorDetail on the chart.
 */
import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { SectorNote } from '../../../services/seamTypes';
import { useToast } from '../../contexts/ToastContext';
import { BottomSheet, Chips, EmptyState, Note, Row } from '../ui';
import { COLORS, SPACING } from '../../theme';

const sectorNumOf = (id: string) => id.split('-').pop() || id;

export interface FavoritesSheetProps {
  visible: boolean;
  onClose: () => void;
  favoriteSectors: SectorNote[];
  /** The captain's tags with counts (#416) — the filter chips. */
  favoriteTags: Array<{ tag: string; count: number }>;
  favoriteTagFilter: string | null;
  onFilterChange: (tag: string | null) => void;
  visibleFavorites: SectorNote[];
  currentSectorId: string | undefined;
  neighbors: string[];
  warpInstalled: boolean;
  onMove: (sectorId: string) => void;
  onWarp: (sectorId: string) => void | Promise<void>;
  /** Optional: open the chart with the ★ filter (same destination, map view). */
  onOpenChart?: () => void;
}

export const FavoritesSheet: React.FC<FavoritesSheetProps> = ({
  visible,
  onClose,
  favoriteSectors,
  favoriteTags,
  favoriteTagFilter,
  onFilterChange,
  visibleFavorites,
  currentSectorId,
  neighbors,
  warpInstalled,
  onMove,
  onWarp,
  onOpenChart,
}) => {
  const { confirm } = useToast();
  const [warpingId, setWarpingId] = useState<string | null>(null);

  const tagOptions = [
    { id: '__all' as const, label: `All ${favoriteSectors.length}` },
    ...favoriteTags.map((t) => ({ id: t.tag, label: `${t.tag} ${t.count}` })),
  ];

  const warp = (sectorId: string) =>
    confirm({
      title: 'Warp to Favorite',
      message: `Warp to sector ${sectorNumOf(sectorId)}? This uses turns based on distance.`,
      confirmText: 'Warp',
      onConfirm: async () => {
        setWarpingId(sectorId);
        try {
          await onWarp(sectorId);
        } finally {
          setWarpingId(null);
        }
      },
    });

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      title="Favorite Sectors"
      emoji="⭐"
      subtitle={favoriteSectors.length === 0 ? undefined : `${favoriteSectors.length} starred`}
      maxHeightFraction={0.7}
      scroll={false}
      testID="favorites-sheet"
      footer={
        onOpenChart ? (
          <TouchableOpacity onPress={onOpenChart} accessibilityRole="button" accessibilityLabel="Open favorites on chart">
            <Text style={styles.chartLink}>Open on STARNAV chart</Text>
          </TouchableOpacity>
        ) : undefined
      }
    >
      {favoriteSectors.length === 0 ? (
        <EmptyState text="No favorites yet — tap the ☆ on a sector to save it here for quick warp." />
      ) : (
        <View style={styles.body}>
          {favoriteTags.length > 0 ? (
            <Chips
              options={tagOptions}
              value={favoriteTagFilter ?? '__all'}
              onChange={(id) => onFilterChange(id === '__all' ? null : id)}
              style={styles.chips}
            />
          ) : null}
          {!warpInstalled ? (
            <Note style={styles.hint}>Install a Warp Drive to jump straight to a favorite from this list.</Note>
          ) : null}
          <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
            {visibleFavorites.map((fav) => {
              const here = currentSectorId === fav.sectorId;
              const adjacent = neighbors.includes(fav.sectorId);
              const busy = warpingId === fav.sectorId;
              const canWarp = warpInstalled && !here;
              const detail = [fav.tag ? `#${fav.tag}` : null, fav.note || null, here ? 'you are here' : null]
                .filter(Boolean)
                .join(' · ');
              return (
                <Row
                  key={fav.sectorId}
                  pill={`S${sectorNumOf(fav.sectorId)}`}
                  pillTone="teal"
                  title={`Sector ${sectorNumOf(fav.sectorId)}`}
                  detail={detail || undefined}
                  muted={here}
                  value={
                    adjacent && !here ? (
                      <TouchableOpacity
                        onPress={() => {
                          onClose();
                          onMove(fav.sectorId);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={`Move to sector ${sectorNumOf(fav.sectorId)}`}
                        hitSlop={{ top: 8, bottom: 8 }}
                      >
                        <Text style={styles.moveLink}>Move</Text>
                      </TouchableOpacity>
                    ) : undefined
                  }
                  action={
                    canWarp
                      ? {
                          label: busy ? 'Warping…' : 'Warp',
                          onPress: () => warp(fav.sectorId),
                          disabled: busy,
                        }
                      : undefined
                  }
                  testID={`favorite-row-${sectorNumOf(fav.sectorId)}`}
                />
              );
            })}
          </ScrollView>
        </View>
      )}
    </BottomSheet>
  );
};

const styles = StyleSheet.create({
  body: { flexShrink: 1, minHeight: 120 },
  chips: { marginBottom: SPACING.SM },
  hint: { marginBottom: SPACING.SM },
  list: { flexGrow: 0, maxHeight: 360 },
  moveLink: { color: COLORS.TEXT_SECONDARY, fontSize: 12, fontWeight: '600', marginRight: SPACING.SM },
  chartLink: {
    color: COLORS.TEAL,
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
    paddingVertical: SPACING.SM,
  },
});
