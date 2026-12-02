import React from 'react';
import { LayoutPanels } from '../../contexts/UiLayoutContext';
import { ErrorState, LoadingState, StatusBanner } from '../ui';
import { ShipyardCapacityPanel } from './ShipyardCapacityPanel';
import { ShipyardDrivesPanel } from './ShipyardDrivesPanel';
import { ShipyardMaintenancePanel } from './ShipyardMaintenancePanel';
import { ShipyardMunitionsPanel } from './ShipyardMunitionsPanel';
import type { ShipyardCtx } from './types';

/**
 * Shipyard page body (3.0 E4) — four collapsible Panels: Maintenance (open,
 * locked — hull repair is survival) · Drives (collapsed) · Capacity
 * (collapsed) · Munitions (open). The screen renders this inside the
 * SubScreen shell for the `shipyard` place. 3.0 E8: order + hidden come
 * from the player's `starport` layout.
 */
export const ShipyardPage: React.FC<{ ctx: ShipyardCtx }> = ({ ctx }) => {
  if (ctx.loadingShipInfo) return <LoadingState panels={4} />;
  if (!ctx.shipInfo) return <ErrorState message="Unable to load ship information" onRetry={() => void ctx.reloadShipInfo()} />;
  return (
    <>
      {/* v2.0.7: the shipyard-catalog fetch failing used to silently remove
          the drive + capacity-upgrade cards — say so, and offer a retry. */}
      {ctx.shipInfo.shipyardError && (
        <StatusBanner
          accent="attention"
          emoji="⚠️"
          title="Shipyard catalog unavailable"
          detail="Drive installs and capacity upgrades are hidden until it loads."
          action={{ label: 'Retry', onPress: () => void ctx.reloadShipInfo(), busy: ctx.loadingShipInfo }}
        />
      )}
      <LayoutPanels
        tab="starport"
        renderers={{
          'shipyard.maintenance': () => <ShipyardMaintenancePanel ctx={ctx} />,
          'shipyard.drives': () => <ShipyardDrivesPanel ctx={ctx} />,
          'shipyard.capacity': () => <ShipyardCapacityPanel ctx={ctx} />,
          'shipyard.munitions': () => <ShipyardMunitionsPanel ctx={ctx} />,
        }}
      />
    </>
  );
};
