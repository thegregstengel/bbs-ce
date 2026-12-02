/**
 * Display labels for the points of interest intel reveals (gap #37).
 *
 * The KEY is the POI's own type as the server sends it — a port's archetype
 * ("stardock"), a landmark's type ("ancient_ruins"), "planet", "wormhole", or
 * "deep_space" for a sector that genuinely holds nothing. The server never
 * sends a label, so this is the ONE place the emoji/prose lives: the Research
 * terminal and the Tavern contact each used to keep their own divergent copy,
 * and neither covered the archetypes the generator actually builds.
 *
 * Dependency-free leaf on purpose — importable from components and testable
 * under plain node.
 */
export const POI_LABELS: Record<string, string> = {
  // Port archetypes (market catalog keys)
  stardock: '🌟 Stardock',
  federation: '🛡️ Federation Port',
  standard: '🪐 Trading Port',
  depot: '⛽ Fuel Depot',
  agri: '🌾 Agricultural Port',
  tech: '⚙️ Tech Port',
  mining: '⛏️ Mining Port',
  research_port: '🔬 Research Complex',
  pirate: '🏴‍☠️ Pirate Base',
  blackmarket: '🕴️ Black Market',
  pirate_haven: '☠️ Pirate Haven',
  merchant_exchange: '⚖️ The Merchant Exchange',

  // Everything else in a sector
  planet: '🌍 Planet',
  wormhole: '🌀 Wormhole',
  deep_space: '🌌 Deep Space',

  // Landmark types (world spec §3)
  derelict_fleet: '🛸 Derelict Fleet',
  ancient_ruins: '🗿 Ancient Ruins',
  crystal_garden: '💎 Crystal Garden',
  dead_star: '🕳️ Dead Star',
  monolith: '🗿 Monolith',
};

/** Label for a POI type; unknown keys degrade to the key itself, never blank. */
export function poiLabel(type: string | null | undefined): string {
  const key = String(type ?? '');
  return POI_LABELS[key] ?? `🌐 ${key || 'Unknown'}`;
}
