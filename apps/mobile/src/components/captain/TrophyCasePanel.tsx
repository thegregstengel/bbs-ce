import React from 'react';
import { EmptyState, Panel } from '../ui';

// registry key: captain.trophies (3.0 E6b) — collapsible `captain.trophies`.
/**
 * Trophy Case (#1256, extended by #1255) — the player's persistent, COSMETIC
 * cross-season legacy.
 *
 * The medals, prestige tier and lifetime titles this used to render were read
 * from the v1 Firestore `players/{uid}` doc, which no longer exists, so the
 * panel shows its empty state. The cross-season awards now live in
 * `users.lifetime_stats`; surfacing them here is a follow-up.
 *
 * 3.0 E5: a legend-accent Panel; E6b: lives on the Captain page (was
 * Settings › `AwardsCard`).
 */
export const TrophyCasePanel: React.FC = () => (
  <Panel
    title="Trophy Case"
    emoji="🏆"
    accent="legend"
    collapsible
    storageKey="captain.trophies"
  >
    <EmptyState text="No awards yet. Finish a season near the top of a leaderboard to earn medals." />
  </Panel>
);
