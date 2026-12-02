import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { shipInstallStarNav, shipInstallTesseract, shipInstallWarpDrive, shipUpgradeStarNav, shipUpgradeWarpDrive } from '../../../services/actions';
import { usePlayerProfile } from '../../contexts/PlayerProfileContext';
import { buildPricingBreakdown } from '../../contexts/PortContext';
import { useToast } from '../../contexts/ToastContext';
import { COLORS, RADIUS, SPACING, TEXT } from '../../theme';
import { Note, Panel, Row } from '../ui';
import type { ShipyardCtx } from './types';
import { starNavLevelLine } from '../../utils/chart/layers';

type DriveLadderStep = { level: number; cost: number; cumulativeCost: number };

/**
 * Drives (3.0 E4, registry key `shipyard.drives`, collapsed). Warp Drive +
 * Tesseract Drive (#909) + StarNav 2002 as rows: level as the value, the
 * next price in the detail, Install / Upgrade as the row action. Drive
 * pricing comes off the wire (v2.0.4): shipInfo.drives / drivePrices carry
 * the domain catalog — no client copy of the price ladder.
 */
export const ShipyardDrivesPanel: React.FC<{ ctx: ShipyardCtx }> = ({ ctx }) => {
  const { shipInfo, busy, setBusy, surfaceFailure, reloadShipInfo, reputationPricing } = ctx;
  const { playerProfile: profile, updateCredits, refreshProfile } = usePlayerProfile();
  const { toast, confirm } = useToast();
  const drives = shipInfo?.drives ?? null;
  // Next-step drive prices from the server (§4 service discount included —
  // exactly what installDrive charges).
  const drivePrices = shipInfo?.drivePrices ?? null;
  const warpStepCost = (): number => drivePrices?.warp?.cost ?? 0;
  const tesseractCost: number = drivePrices?.tesseract?.cost ?? 0;

  const handleInstallWarpDrive = async () => {
    if (!shipInfo || !drives) { toast.error('Error', 'Ship information not loaded.'); return; }
    // No client-side tier pre-check (v2.0.3): the server's DRIVE_GATE error
    // already surfaces through surfaceFailure with a user-facing message.
    const playerXP = profile?.xp || 0;
    if (playerXP < drives.warp.minXp) {
      toast.error('Requirements Not Met', `Warp drive requires ${drives.warp.minXp} XP. You have ${playerXP} XP.`);
      return;
    }
    const playerCredits = profile?.credits || 0;
    const warpCost = warpStepCost(); // server-priced, discount included
    if (playerCredits < warpCost) {
      toast.error('Insufficient Credits', `Warp drive installation costs ${warpCost.toLocaleString()} credits. You have ${playerCredits.toLocaleString()} credits.`);
      return;
    }
    confirm({
      title: 'Install Warp Drive',
      message: `Install Level 1 warp drive for ${warpCost.toLocaleString()} credits?\n\nRequirements:\n• Tier ${drives.warp.minHullTier}+ ship\n• ${drives.warp.minXp} XP\n\nBenefit: Autopilot travel to visited sectors (encounters possible)`,
      confirmText: 'Install',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        setBusy(true);
        try {
          const response = await shipInstallWarpDrive();
          if (response.ok) {
            await refreshProfile();
            await reloadShipInfo();
            toast.success('Warp Drive Installed!', 'Your ship now has a Level 1 warp drive. You can upgrade it further to reduce turn costs.');
          } else {
            surfaceFailure('Installation Failed', response, 'Unable to install warp drive.');
          }
        } catch (err) {
          console.error('Warp install error:', err);
          toast.error('Installation Failed', 'Unable to install warp drive. Please try again.');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const handleWarpToLevel = async (toLevel: number, totalCost: number) => {
    if (!shipInfo?.warpDrive || !drives) { toast.error('Error', 'Warp drive information not loaded.'); return; }
    const currentLevel = shipInfo.warpDrive.level;
    if (currentLevel >= drives.warp.maxLevel) {
      toast.info('Max Level', `Your warp drive is already at maximum level (${drives.warp.maxLevel}).`);
      return;
    }
    const playerCredits = profile?.credits || 0;
    if (playerCredits < totalCost) {
      toast.error('Insufficient Credits', `Reaching Level ${toLevel} costs ${totalCost.toLocaleString()} credits. You have ${playerCredits.toLocaleString()} credits.`);
      return;
    }
    const multi = toLevel > currentLevel + 1;
    confirm({
      title: multi ? `Jump Warp to Level ${toLevel}` : 'Upgrade Warp Drive',
      message: multi
        ? `Jump from Level ${currentLevel} → ${toLevel} for ${totalCost.toLocaleString()} credits?\n\nCurrent: 1 turn per ${currentLevel} sector${currentLevel > 1 ? 's' : ''}\nAfter: 1 turn per ${toLevel} sectors`
        : `Upgrade to Level ${toLevel} for ${totalCost.toLocaleString()} credits?\n\nCurrent: 1 turn per ${currentLevel} sector${currentLevel > 1 ? 's' : ''}\nUpgraded: 1 turn per ${toLevel} sectors`,
      confirmText: multi ? 'Jump' : 'Upgrade',
      pricingBreakdown: buildPricingBreakdown(reputationPricing),
      onConfirm: async () => {
        setBusy(true);
        try {
          const response = await shipUpgradeWarpDrive(multi ? { toLevel } : undefined);
          if (response.ok) {
            await refreshProfile();
            await reloadShipInfo();
            toast.success('Upgrade Complete!', `Warp drive upgraded to Level ${toLevel}!`);
          } else {
            surfaceFailure('Upgrade Failed', response, 'Unable to upgrade warp drive.');
          }
        } catch (err) {
          console.error('Warp upgrade error:', err);
          toast.error('Upgrade Failed', 'Unable to upgrade warp drive. Please try again.');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const handleStarNavToLevel = async (toLevel: number, totalCost: number, xpRequired: number) => {
    const playerCredits = profile?.credits || 0;
    if (playerCredits < totalCost) {
      toast.error('Insufficient Credits', `StarNav Level ${toLevel} costs ${totalCost.toLocaleString()} credits. You have ${playerCredits.toLocaleString()} credits.`);
      return;
    }
    const playerXP = profile?.xp || 0;
    if (playerXP < xpRequired) {
      toast.error('Insufficient XP', `StarNav Level ${toLevel} requires ${xpRequired.toLocaleString()} XP. You have ${playerXP.toLocaleString()} XP.`);
      return;
    }
    const isInstall = !shipInfo?.starNav?.installed;
    const currentLevel = isInstall ? 0 : shipInfo!.starNav.level;
    const multi = toLevel > currentLevel + 1;
    const breakdown = buildPricingBreakdown(reputationPricing);
    const hasBreakdown = breakdown && breakdown.length > 0;
    confirm({
      title: isInstall && !multi ? 'Install StarNav 2002' : multi ? `Jump StarNav to Level ${toLevel}` : 'Upgrade StarNav 2002',
      message: `${multi ? `Jump to Level ${toLevel}` : isInstall ? 'Install Level 1' : `Upgrade to Level ${toLevel}`} for ${totalCost.toLocaleString()} credits?\n\nRequires ${xpRequired.toLocaleString()} XP.`,
      confirmText: multi ? 'Jump' : isInstall ? 'Install' : 'Upgrade',
      pricingBreakdown: breakdown,
      basePrice: hasBreakdown ? totalCost : undefined,
      finalPrice: hasBreakdown ? totalCost : undefined,
      onConfirm: async () => {
        setBusy(true);
        try {
          const opts = multi ? { toLevel } : undefined;
          const response = isInstall ? await shipInstallStarNav(opts) : await shipUpgradeStarNav(opts);
          if (response.ok) {
            await refreshProfile();
            await reloadShipInfo();
            toast.success(isInstall && !multi ? 'StarNav Installed!' : 'Upgrade Complete!', `StarNav Level ${toLevel} is now active on your ship.`);
          } else {
            surfaceFailure('Failed', response, 'Unable to complete StarNav action.');
          }
        } catch (err) {
          console.error('StarNav action error:', err);
          toast.error('Failed', 'Unable to complete StarNav action. Please try again.');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  // Tesseract Drive install (#909) — endgame instant-jump drive. Backend
  // enforces Tier 5 hull + Admiral rank + being at a starport.
  const handleInstallTesseract = () => {
    if (!shipInfo || !drives || busy) return;
    if ((profile?.credits || 0) < tesseractCost) {
      toast.error('Insufficient Funds', `You need ${tesseractCost.toLocaleString()} credits for a Tesseract Drive.`);
      return;
    }
    confirm({
      title: 'Install Tesseract Drive',
      message: `Install the Tesseract Drive for ${tesseractCost.toLocaleString()} credits? Requires a Tier ${drives.tesseract.minHullTier} hull and the rank of Admiral (level ${drives.tesseract.minLevel}). Lets you jump instantly to any visited sector with no interruptions for a flat 25 turns.`,
      confirmText: 'Install',
      onConfirm: async () => {
        setBusy(true);
        try {
          updateCredits(-tesseractCost);
          const response = await shipInstallTesseract();
          if (response.ok) {
            // v2.0.7: reconcile credits (drops the optimistic overlay) — every
            // other install handler does this; tesseract left credits stale.
            await refreshProfile();
            await reloadShipInfo();
            toast.success('Tesseract Drive Installed!', 'Toggle it on in the Warp panel to jump instantly to visited sectors.');
          } else {
            updateCredits(tesseractCost);
            surfaceFailure('Installation Failed', response, 'Unable to install Tesseract Drive');
          }
        } catch (err) {
          console.error('Tesseract install error:', err);
          updateCredits(tesseractCost);
          toast.error('Installation Failed', 'Unable to install Tesseract Drive');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  // ── Row models ──────────────────────────────────────────────────────────
  const driveLadders = (shipInfo?.driveLadders ?? null) as {
    warp?: DriveLadderStep[];
    starnav?: DriveLadderStep[];
  } | null;
  const warp = shipInfo.warpDrive;
  const warpInstalled = !!warp?.installed;
  const warpMaxed = warpInstalled && drives && warp.level >= drives.warp.maxLevel;
  const warpDetail = warpInstalled
    ? `1 turn per ${warp.level} sector${warp.level > 1 ? 's' : ''}${drives && !warpMaxed ? ` · Level ${warp.level + 1}: ${warpStepCost().toLocaleString()} cr` : warpMaxed ? ' · Maximum level' : ''}`
    : drives
      ? `Tier ${drives.warp.minHullTier}+ ship, ${drives.warp.minXp} XP · ${warpStepCost().toLocaleString()} cr`
      : 'Not installed';
  const warpAction = !drives
    ? undefined
    : !warpInstalled
      ? { label: busy ? '…' : 'Install', onPress: () => void handleInstallWarpDrive(), disabled: busy }
      : !warpMaxed
        ? { label: busy ? '…' : 'Upgrade', onPress: () => void handleWarpToLevel(warp.level + 1, warpStepCost()), disabled: busy }
        : undefined;
  const warpJumpTargets = (driveLadders?.warp ?? []).filter((s) => warpInstalled && s.level > (warp?.level ?? 0) + 1);

  const tess = shipInfo.tesseractDrive;
  const tessInstalled = !!tess?.installed;
  const tessDetail = tessInstalled
    ? 'Installed — toggle it on in the Warp panel to jump instantly to any visited sector (flat 25 turns, no interruptions).'
    : drives
      ? `Fold space to any visited sector · Tier ${drives.tesseract.minHullTier} hull, Admiral (level ${drives.tesseract.minLevel}) · ${tesseractCost.toLocaleString()} cr`
      : 'Fold space and jump instantly to any sector you\'ve visited — zero interruptions.';

  const sn = shipInfo?.starNav;
  const snInstalled = !!sn?.installed;
  const snNext = shipInfo?.starNavNextUpgrade;
  const snMaxed = snInstalled && drives && !snNext && sn.level >= drives.starnav.maxLevel;
  const snPrice = snNext ? (snNext.price ?? snNext.basePrice) : null;
  const snDetail = snInstalled
    ? `Range: ${sn.level <= 2 ? `${sn.level} sector${sn.level > 1 ? 's' : ''}` : '3 sectors'}${snNext ? ` · next ${starNavLevelLine(snNext.level)}: ${snPrice!.toLocaleString()} cr, ${snNext.xpRequired.toLocaleString()} XP` : snMaxed ? ` · Fully upgraded (Level ${drives.starnav.maxLevel})` : ''}`
    : `Your STARNAV chart's sight — every level lights a new layer${snNext ? ` · ${starNavLevelLine(snNext.level)}: ${snPrice!.toLocaleString()} cr, ${snNext.xpRequired.toLocaleString()} XP` : ''}`;
  // §4 / §10 leg 6: one row per level, named by the layer it unlocks ("L2 · Hazards").
  const snMaxLevel = drives?.starnav.maxLevel ?? 5;
  const snLevel = snInstalled ? sn.level : 0;
  const snJumpTargets = (driveLadders?.starnav ?? []).filter((s) => s.level > (snInstalled ? sn!.level : 0) + 1);
  const snXpFor = (lvl: number) => drives?.starnav?.xpGates?.[lvl - 1] ?? 0;

  return (
    <Panel
      title="Drives"
      emoji="🌀"
      value={`W${warpInstalled ? warp.level : 0} · T${tessInstalled ? '✓' : '–'} · S${snInstalled ? sn.level : 0}`}
      collapsible
      storageKey="shipyard.drives"
      defaultCollapsed
    >
      <Row emoji="🌀" title="Warp Drive" detail={warpDetail} value={warpInstalled ? `L${warp.level}${drives ? ` / ${drives.warp.maxLevel}` : ''}` : undefined} action={warpAction} />
      {warpJumpTargets.length > 0 && (
        <View style={styles.jumpRow}>
          <Text style={styles.jumpLabel}>Jump to</Text>
          {warpJumpTargets.map((step) => {
            const afford = (profile?.credits || 0) >= step.cumulativeCost;
            return (
              <TouchableOpacity
                key={`warp-j${step.level}`}
                style={[styles.jumpChip, (!afford || busy) && styles.jumpChipDisabled]}
                disabled={!afford || busy}
                onPress={() => void handleWarpToLevel(step.level, step.cumulativeCost)}
                accessibilityRole="button"
              >
                <Text style={[styles.jumpChipText, !afford && styles.jumpChipTextDisabled]}>L{step.level}</Text>
                <Text style={[styles.jumpChipCost, !afford && styles.jumpChipTextDisabled]}>{step.cumulativeCost.toLocaleString()}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}
      <Row
        emoji="🛸"
        title="Tesseract Drive"
        detail={tessDetail}
        value={tessInstalled ? '✓' : undefined}
        action={!tessInstalled && drives ? { label: busy ? '…' : 'Install', onPress: handleInstallTesseract, disabled: busy } : undefined}
      />
      <Row
        emoji="📡"
        title="StarNav 2002"
        detail={snDetail}
        value={snInstalled ? `L${sn.level}${drives ? ` / ${drives.starnav.maxLevel}` : ''}` : undefined}
        action={
          snNext
            ? {
                label: busy ? '…' : snInstalled ? `L${snNext.level}` : 'Install',
                onPress: () => void handleStarNavToLevel(snNext.level, snNext.price ?? snNext.basePrice, snNext.xpRequired),
                disabled: busy,
              }
            : undefined
        }
      />
      {snJumpTargets.length > 0 && (
        <View style={styles.jumpRow}>
          <Text style={styles.jumpLabel}>Jump to</Text>
          {snJumpTargets.map((step) => {
            const xpNeed = snXpFor(step.level);
            const afford = (profile?.credits || 0) >= step.cumulativeCost && (profile?.xp || 0) >= xpNeed;
            return (
              <TouchableOpacity
                key={`sn-j${step.level}`}
                style={[styles.jumpChip, (!afford || busy) && styles.jumpChipDisabled]}
                disabled={!afford || busy}
                onPress={() => void handleStarNavToLevel(step.level, step.cumulativeCost, xpNeed)}
                accessibilityRole="button"
              >
                <Text style={[styles.jumpChipText, !afford && styles.jumpChipTextDisabled]}>L{step.level}</Text>
                <Text style={[styles.jumpChipCost, !afford && styles.jumpChipTextDisabled]}>{step.cumulativeCost.toLocaleString()}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}
      {Array.from({ length: snMaxLevel }, (_, i) => i + 1).map((lvl) => (
        <Row
          key={`sn${lvl}`}
          title={starNavLevelLine(lvl)}
          detail={lvl <= snLevel ? undefined : snNext?.level === lvl ? 'Next upgrade' : undefined}
          value={lvl <= snLevel ? '✓' : undefined}
          muted={lvl > snLevel}
          testID={`starnav-level-${lvl}`}
        />
      ))}
      {!drives && <Note>Drive catalog not loaded — installs appear once the shipyard catalog is available.</Note>}
    </Panel>
  );
};

const styles = StyleSheet.create({
  jumpRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: SPACING.XS, marginBottom: SPACING.XS },
  jumpLabel: { ...TEXT.DIM, fontSize: 11, marginRight: 2 },
  jumpChip: {
    borderWidth: 1,
    borderColor: COLORS.TEAL,
    borderRadius: RADIUS.SM,
    paddingHorizontal: 8,
    paddingVertical: 4,
    alignItems: 'center',
    minWidth: 48,
  },
  jumpChipDisabled: { borderColor: COLORS.BORDER, opacity: 0.45 },
  jumpChipText: { fontSize: 12, fontWeight: '700', color: COLORS.TEAL },
  jumpChipCost: { fontSize: 9, color: COLORS.TEXT_SECONDARY },
  jumpChipTextDisabled: { color: COLORS.TEXT_SECONDARY },
});
