// registry key: nav.warp (3.0 E2, #508) — collapsible (shared Collapsible, `nav.warp`), not hideable.
import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, TextInput } from 'react-native';
import { navWarpPreview } from '../../services/actions';
import { useToast } from '../contexts/ToastContext';
import { useNavActions } from '../hooks/useNavActions';
import { COLORS, RADIUS, SPACING, TEXT } from '../theme';
import { Panel, Row } from './ui';

/**
 * Minimal ship shape the panel needs for gating.
 * Host screens (NavScreen) already load this via their screen-data service —
 * pass it through rather than re-fetching.
 */
export interface WarpPanelShip {
  status?: string;
  galaxyId?: string;
  warpDrive?: { installed?: boolean; level?: number } | null;
  tesseractDrive?: { installed?: boolean } | null; // #909
}

/** Flat turn cost for a Tesseract jump (mirrors backend #909). */
const TESSERACT_TURNS = 25;

interface WarpPanelProps {
  /** Current player ship (for warp-drive-installed and disabled gating). */
  ship?: WarpPanelShip | null;
  /**
   * Called after a successful warp (interrupted or complete) so the host screen
   * can refresh. Receives the warp response data so the host can surface a
   * forced-combat ambush (#876) via its NPC encounter modal.
   */
  onWarpComplete?: (data?: any) => void | Promise<void>;
}

/**
 * Warp Drive panel — sector input → Plot Route → preview → Execute Warp.
 * Moved from ShipScreen's Bridge tab to NavScreen (issue #831).
 *
 * The fold is the shared Collapsible keyed `nav.warp` (3.0 E2). It replaces
 * the module-level `rememberedExpanded` memory (#1008): the collapseStore
 * already survives the unmount/remount that follows every move/warp AND app
 * launches, so the panel stays open without a private AsyncStorage key.
 */
export const WarpPanel: React.FC<WarpPanelProps> = ({ ship, onWarpComplete }) => {
  const { toast } = useToast();
  const { executeWarp } = useNavActions();

  const [warpDestInput, setWarpDestInput] = useState('');
  const [warpPreview, setWarpPreview] = useState<any>(null);
  const [warpPreviewLoading, setWarpPreviewLoading] = useState(false);
  const [warpLoading, setWarpLoading] = useState(false);
  // #1089: after an interruption, remember the intended destination so the player
  // can resume with one tap instead of re-plotting and re-typing the sector.
  const [continueDest, setContinueDest] = useState<string | null>(null);

  const warpInstalled = !!ship?.warpDrive?.installed;
  const tesseractInstalled = !!ship?.tesseractDrive?.installed; // #909
  const installed = warpInstalled || tesseractInstalled; // panel usable with either drive
  const shipDisabled = ship?.status === 'DISABLED';

  // Tesseract toggle — forced on if it's the only drive; otherwise opt-in.
  const [tesseractOn, setTesseractOn] = useState(false);
  const useTesseract = tesseractInstalled && (tesseractOn || !warpInstalled);

  /**
   * The ONE place raw warp input becomes a destination. The seam speaks plain
   * sector numbers (services/actions.ts `sectorNum`), so never synthesize a
   * composite `${galaxyId}-sector-N` id here — that only survived because the
   * seam stripped it back off, and non-numeric text silently became NaN and a
   * zod 400. Returns the sector number as a string, or null after toasting.
   */
  const validatedDestination = (): string | null => {
    const trimmed = warpDestInput.trim();
    if (!trimmed) { toast.error('Enter a sector number'); return null; }
    // Sectors are 0-based (galaxy-gen: sector 0 is the safe zone) and the
    // contract is z.number().int().min(0) — mirror exactly that.
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 0) {
      toast.error('Invalid Sector', 'Enter a sector number, e.g. 42.');
      return null;
    }
    return String(n);
  };

  const handleWarpPreview = async () => {
    const destinationSectorId = validatedDestination();
    if (!destinationSectorId) return;

    setWarpPreviewLoading(true);
    setWarpPreview(null);
    try {
      const response = await navWarpPreview({ destinationSectorId });
      if (response?.ok) {
        setWarpPreview({ ...response.data, destinationSectorId });
      } else {
        toast.error('Route Failed', response?.message || 'Could not calculate route.');
      }
    } catch (err: any) {
      toast.error('Error', err?.message || 'Failed to calculate route');
    } finally {
      setWarpPreviewLoading(false);
    }
  };

  const handleWarp = async (destinationSectorId: string, tesseract = false) => {
    if (!installed) {
      toast.error('Warp Drive Required', 'Your ship needs a warp drive installed to use this feature.');
      return;
    }

    setWarpLoading(true);
    try {
      // THE warp path (hooks/useNavActions): cut-scene + toasts; this panel
      // keeps only its own state (continue-warp memory, preview, input).
      const data = await executeWarp(destinationSectorId, tesseract, 'legacy');
      if (!data) return;
      // Remember the destination so the player can resume in one tap (#1089).
      setContinueDest(data.interrupted ? destinationSectorId : null);
      setWarpPreview(null);
      setWarpDestInput('');
      await onWarpComplete?.(data);
    } finally {
      setWarpLoading(false);
    }
  };

  // Header value: the plotted route's cost when one is previewed, else the drive level.
  const value = !installed
    ? 'Not installed'
    : !useTesseract && warpPreview
      ? `${warpPreview.turnCost} turn${warpPreview.turnCost !== 1 ? 's' : ''}`
      : useTesseract
        ? `Tesseract · ${TESSERACT_TURNS}t`
        : `Warp L${ship?.warpDrive?.level ?? '?'}`;

  return (
    <Panel
      title="Warp Drive"
      emoji="🚀"
      value={installed && !useTesseract && warpPreview && !warpPreview.canAfford ? <Text style={styles.valueDanger}>{value}</Text> : value}
      subtitle={installed ? "Jump to any sector you've previously visited" : undefined}
      collapsible={installed}
      storageKey="nav.warp"
    >
      {installed && (
        <>
          {/* Continue Warp (#1089): resume an interrupted route in one tap */}
          {continueDest && (
            <TouchableOpacity
              style={[styles.continueWarpBtn, warpLoading && styles.dim]}
              onPress={() => handleWarp(continueDest)}
              disabled={warpLoading}
              accessibilityRole="button"
            >
              <Text style={styles.continueWarpText}>
                {warpLoading ? 'Warping…' : `↪ Continue Warp to Sector ${continueDest.split('-').pop()}`}
              </Text>
            </TouchableOpacity>
          )}

          {/* Tesseract Drive toggle (#909) */}
          {tesseractInstalled && (
            <Row
              emoji="🛸"
              title="Tesseract Drive"
              detail={useTesseract ? `Instant jump — no interruptions. Flat ${TESSERACT_TURNS} turns.` : undefined}
              value={warpInstalled ? undefined : <Text style={styles.tessOnlyTag}>ACTIVE</Text>}
              action={
                warpInstalled
                  ? { label: useTesseract ? 'ON' : 'OFF', onPress: () => { setTesseractOn((o) => !o); setWarpPreview(null); }, tone: useTesseract ? 'primary' : 'ghost' }
                  : undefined
              }
            />
          )}

          {shipDisabled ? (
            <Text style={styles.disabledHint}>{useTesseract ? 'Tesseract Drive offline — ship is disabled.' : 'Warp drive offline — ship is disabled.'}</Text>
          ) : (
            <>
              {/* Sector input */}
              <View style={styles.warpInputRow}>
                <TextInput
                  style={styles.warpInput}
                  placeholder="Sector number"
                  placeholderTextColor={COLORS.TEXT_PLACEHOLDER}
                  keyboardType="numeric"
                  value={warpDestInput}
                  onChangeText={(t) => { setWarpDestInput(t); setWarpPreview(null); }}
                  editable={!warpLoading}
                />
                {useTesseract ? (
                  <TouchableOpacity
                    style={[styles.warpCalcBtn, (warpLoading || !warpDestInput.trim()) && styles.dim]}
                    onPress={() => {
                      const dest = validatedDestination();
                      if (dest) handleWarp(dest, true);
                    }}
                    disabled={warpLoading || !warpDestInput.trim()}
                    accessibilityRole="button"
                  >
                    <Text style={styles.warpCalcBtnText}>{warpLoading ? '...' : `Jump (${TESSERACT_TURNS}t)`}</Text>
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    style={[styles.warpCalcBtn, (warpPreviewLoading || !warpDestInput.trim()) && styles.dim]}
                    onPress={handleWarpPreview}
                    disabled={warpPreviewLoading || !warpDestInput.trim()}
                    accessibilityRole="button"
                  >
                    <Text style={styles.warpCalcBtnText}>{warpPreviewLoading ? '...' : 'Plot Route'}</Text>
                  </TouchableOpacity>
                )}
              </View>

              {/* Route preview (regular warp only) */}
              {!useTesseract && warpPreview && (
                <View style={styles.preview}>
                  <View style={styles.previewHeader}>
                    <Text style={styles.previewTitle}>Route Preview</Text>
                    <Text style={[styles.previewCost, !warpPreview.canAfford && styles.valueDanger]}>
                      {warpPreview.turnCost} turn{warpPreview.turnCost !== 1 ? 's' : ''}
                    </Text>
                  </View>

                  {/* Route path — #501: hops through sectors you've never visited
                      come back null in routeMasked and render as "?". */}
                  <Text style={styles.previewPath}>
                    {(warpPreview.routeMasked ?? warpPreview.routeNumbers)
                      ?.map((n: number | null) => (n == null || n < 0 ? '?' : String(n)))
                      .join(' → ')}
                  </Text>

                  <View style={styles.previewStats}>
                    <Text style={styles.previewStat}>{warpPreview.distance} hop{warpPreview.distance !== 1 ? 's' : ''}</Text>
                    <Text style={styles.previewStat}>Warp Lv.{warpPreview.warpLevel}</Text>
                    <Text style={[styles.previewStat, { color: warpPreview.canAfford ? COLORS.TEAL : COLORS.RED }]}>
                      {warpPreview.turnsRemaining} turns available
                    </Text>
                  </View>

                  {/* ⚠ hazard markers for KNOWN route sectors (visited map data).
                      Deployables intel is deliberately absent: sector fighters are
                      gone (2026-07-14) and StarNav ≥2 scans are the only source. */}
                  {(warpPreview.hazards ?? []).map((h: { sectorNumber: number; hazardTypes: string[] }) => (
                    <Text key={h.sectorNumber} style={styles.hazard}>
                      ⚠️ Sector {h.sectorNumber}: {h.hazardTypes.map((t) => t.replace(/_/g, ' ')).join(', ')}
                    </Text>
                  ))}

                  {warpPreview.warpOptimizerInstalled && <Text style={styles.optimizerTag}>Warp Optimizer active</Text>}

                  {!warpPreview.canAfford && <Text style={styles.insufficient}>Not enough turns for this jump.</Text>}

                  <TouchableOpacity
                    style={[styles.executeBtn, (!warpPreview.canAfford || warpLoading) && styles.dim]}
                    onPress={() => handleWarp(warpPreview.destinationSectorId)}
                    disabled={!warpPreview.canAfford || warpLoading}
                    accessibilityRole="button"
                  >
                    <Text style={styles.executeBtnText}>
                      {warpLoading ? 'Warping...' : `Execute Warp → Sector ${warpDestInput}`}
                    </Text>
                  </TouchableOpacity>
                </View>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  );
};

const styles = StyleSheet.create({
  valueDanger: { ...TEXT.PANEL_VALUE, color: COLORS.RED },
  tessOnlyTag: { ...TEXT.PANEL_VALUE, marginLeft: SPACING.SM },
  dim: { opacity: 0.5 },
  disabledHint: { ...TEXT.ROW_DETAIL, textAlign: 'center', marginTop: SPACING.SM, marginBottom: SPACING.XS },
  warpInputRow: { flexDirection: 'row', gap: SPACING.SM, marginTop: SPACING.SM, marginBottom: SPACING.XS },
  warpInput: {
    flex: 1,
    backgroundColor: COLORS.BACKGROUND,
    borderWidth: 1,
    borderColor: COLORS.BORDER,
    borderRadius: RADIUS.SM,
    paddingHorizontal: 14,
    paddingVertical: 10,
    color: COLORS.TEXT_PRIMARY,
    fontSize: 16,
  },
  warpCalcBtn: {
    backgroundColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingHorizontal: 14,
    paddingVertical: 10,
    justifyContent: 'center',
  },
  warpCalcBtnText: { ...TEXT.BUTTON },
  continueWarpBtn: {
    borderWidth: 1,
    borderColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingVertical: 12,
    alignItems: 'center',
    marginBottom: SPACING.XS,
  },
  continueWarpText: { color: COLORS.TEAL, fontSize: 14, fontWeight: '700' },
  preview: {
    backgroundColor: COLORS.BACKGROUND,
    borderRadius: RADIUS.MD,
    padding: SPACING.MD,
    marginTop: SPACING.SM,
  },
  previewHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: SPACING.SM },
  previewTitle: { ...TEXT.ROW_TITLE, fontSize: 14 },
  previewCost: { ...TEXT.PANEL_VALUE, fontSize: 18, color: COLORS.GOLD },
  previewPath: { ...TEXT.ROW_DETAIL, fontSize: 13, lineHeight: 18, marginBottom: 10 },
  previewStats: { flexDirection: 'row', gap: SPACING.MD, marginBottom: SPACING.SM },
  previewStat: { ...TEXT.ROW_DETAIL },
  optimizerTag: { ...TEXT.DIM, color: COLORS.GOLD, marginBottom: SPACING.SM },
  hazard: { ...TEXT.ROW_DETAIL, color: COLORS.RED, fontWeight: '600', marginBottom: SPACING.SM },
  insufficient: { ...TEXT.ROW_DETAIL, fontSize: 13, color: COLORS.RED, marginBottom: SPACING.SM },
  executeBtn: { backgroundColor: COLORS.TEAL, borderRadius: RADIUS.SM, paddingVertical: 12, alignItems: 'center', marginTop: SPACING.XS },
  executeBtnText: { ...TEXT.BUTTON, fontSize: 15 },
});
