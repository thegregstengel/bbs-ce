import React from 'react';
import { StatusBanner } from '../ui';
import type { PlanetData } from './types';

/**
 * Planet ownership banner (3.0 E4, registry key `planet.ownership`).
 *
 * ONE StatusBanner, colour by state, replacing the four one-off banners
 * (unclaimed / claim blocked / owner / truce):
 *   - unclaimed            → info, Claim action (attention when the claim is blocked)
 *   - corp access, no mgmt → economy "Owned by …"
 *   - foreign, truce       → federation "Truce active until …"
 *   - foreign, co-located  → danger "Owned by …", Attack action; a second
 *                            attention line carries Capture once the garrison
 *                            is gone (both actions stay reachable, as before)
 *   - foreign, elsewhere   → info "Owned by …"
 *   - canManage            → nothing (the manager uses every function directly)
 * Pinned: never hideable, never collapsible.
 */
export interface PlanetOwnershipBannerProps {
  planet: PlanetData;
  shipSectorId: string | null;
  attacking: boolean;
  capturing: boolean;
  onClaim: () => void;
  onAttack: () => void;
  onCapture: () => void;
}

// Parse truceUntil — handles both ISO string and Firestore timestamp formats
export function truceDateOf(planet: PlanetData): Date | null {
  if (!planet.truceUntil) return null;
  if (typeof planet.truceUntil === 'string') return new Date(planet.truceUntil);
  if (planet.truceUntil.seconds) return new Date(planet.truceUntil.seconds * 1000);
  return null;
}

export const PlanetOwnershipBanner: React.FC<PlanetOwnershipBannerProps> = ({ planet, shipSectorId, attacking, capturing, onClaim, onAttack, onCapture }) => {
  if (!planet.ownerId) {
    const territory = (planet as any).territory || 'unincorporated';
    const blocked = (planet as any).claimBlockedReason as string | null | undefined;
    const reward = (planet as any).claimAlignmentReward as number | null | undefined;
    const territoryLabel = territory === 'federation' ? '⚖️ Federation Space' : territory === 'pirate' ? '☠️ Pirate Space' : '🌌 Unincorporated';
    const rewardLine = reward !== 0 && reward != null ? ` · ${reward > 0 ? `+${reward}` : `${reward}`} alignment on claim` : '';
    if (blocked) {
      return <StatusBanner accent="attention" emoji="🔒" title="Unclaimed planet — claim blocked" detail={`${territoryLabel}${rewardLine}\n${blocked}`} />;
    }
    return (
      <StatusBanner
        accent="info"
        emoji="🪐"
        title="Unclaimed planet"
        detail={`${territoryLabel}${rewardLine} · ${(planet.claimCost ?? 150000).toLocaleString()} credits + 1 turn`}
        action={{ label: 'Claim', onPress: onClaim }}
      />
    );
  }

  // Use the backend-calculated permissions instead of frontend ID comparison
  if (planet.canManage) return null;

  const ownerLabel = planet.ownerName ? `Owned by ${planet.ownerName}` : 'Owned by another player';
  const corpLabel = planet.corpName ? ` · ${planet.corpName}` : '';

  if (planet.canAccess) {
    // Player can access but not manage (corp member of owner's corp)
    return <StatusBanner accent="economy" emoji="🤝" title={`Owned by ${planet.ownerName || 'Unknown Captain'}${corpLabel}`} detail="Corporate planet — you can use its storage and garrison." />;
  }

  // Player cannot access — show owner + corp, and hostile actions if co-located
  const truceDate = truceDateOf(planet);
  const truceActive = !!truceDate && truceDate > new Date();
  const coLocated = !shipSectorId || shipSectorId === planet.sectorId;
  const garrisonDestroyed = (planet.garrison?.fighters ?? 0) === 0;

  if (truceActive && truceDate) {
    return <StatusBanner accent="federation" emoji="🕊️" title={`${ownerLabel}${corpLabel}`} detail={`Truce active — cannot be attacked until ${truceDate.toLocaleString()}`} />;
  }
  if (!coLocated) {
    return <StatusBanner accent="info" emoji="🪐" title={`${ownerLabel}${corpLabel}`} />;
  }
  return (
    <>
      <StatusBanner
        accent="danger"
        emoji="⚔️"
        title={`${ownerLabel}${corpLabel}`}
        detail={garrisonDestroyed ? 'Garrison destroyed — this planet can be captured!' : `Garrison: ${planet.garrison.fighters} fighters — raid until 0 to capture · 1 turn`}
        action={{ label: 'Attack', onPress: onAttack, busy: attacking, disabled: attacking || capturing }}
      />
      {garrisonDestroyed && (
        <StatusBanner
          accent="attention"
          emoji="🏴"
          title="Capture this planet"
          detail="Structures, storage and population transfer intact · 1 turn"
          action={{ label: 'Capture', onPress: onCapture, busy: capturing, disabled: attacking || capturing }}
        />
      )}
    </>
  );
};
