import { capitalFactionOf, isRegistryArchetype } from "@bbs/domain";

/**
 * THE port/starport directory.
 *
 * ONE DOCK, ONE DOOR. Sector 0 holds exactly one port row — a `stardock` — and
 * the client used to draw it twice: once as the Nav "Port" tab (catalog service
 * cards) and once as the "Starport" tab (a hardcoded floor plan). Same building,
 * two doors, two repair bays, two supply shops, two descriptions.
 *
 * At a starport archetype the client now renders ONE surface, the Station
 * Directory, built here. It carries BOTH halves:
 *
 *   - `kind: "service"` rows — the catalog service cards (`PORT_SERVICE_CARDS`),
 *     the same rows the plain Port tab shows. They open the Nav sub-screens.
 *   - `kind: "place"`   rows — the starport-only places (ship sales, hangar,
 *     contract office, bounty registry, recruitment, tactical supply, and the
 *     maintenance bay). They open the StarportScreen modals.
 *
 * WHICH ROWS APPEAR IS CATALOG DATA. Every gate here reads the `services` array
 * the wire carries for THIS port row, which comes from
 * `game_config.port_archetypes` → `archetypes[].services`. Nothing in this file
 * may grow an archetype→services table: a dead v1 file that did exactly that was
 * deleted in #217, and `banking` is scheduled to leave the `federation`
 * archetype — the directory has to follow the catalog, not a memory of it.
 *
 * The one non-service gate is the bounty registry, which keys off
 * `isRegistryArchetype` — the SAME domain predicate `apps/game/src/repos/
 * bounty.ts` gates the endpoint on, so the button and the server cannot
 * disagree.
 */

/** pg service keys → the display cards both the Port tab and the directory render. */
export const PORT_SERVICE_CARDS: Record<string, { service: string; name: string; description: string; icon: string }> = {
  trading: { service: "trading", name: "Trading Floor", description: "Buy and sell commodities", icon: "📦" },
  banking: { service: "banking", name: "Galactic Bank", description: "Deposit and withdraw credits", icon: "🏦" },
  repair: { service: "repair", name: "Repair Bay", description: "Restore shields, fighters and torps", icon: "🔧" },
  // "Deployables and consumables" was wrong copy: this card opens the
  // provisions counter (turns), NOT the ordnance shelf. The deployables shelf
  // is the starport `supply` place below — one service key, two genuinely
  // different shops, so they get two honest names instead of two identical ones.
  supplies: { service: "supplies", name: "Provisions Counter", description: "Buy turns — ship rations, rationed per cycle", icon: "🍞" },
  blackmarket: { service: "blackmarket", name: "Black Market", description: "No questions asked", icon: "🕶️" },
  // Bounties are posted/paid at the Bounty Registry, not here — the tavern is
  // mercenaries, rumours and contacts.
  tavern: { service: "tavern", name: "Tavern", description: "Mercenaries, rumors and shady contacts", icon: "🍺" },
  upgrade: { service: "upgrades", name: "Upgrade Yard", description: "Improve your ship's stats", icon: "⚙️" },
  // E11 leg 4: both rows act on the STARNAV chart — no store page behind them
  // (the Sector Database Query → the chart's search; the Price Board → the
  // L3 price layer, refreshed here).
  research: { service: "research", name: "Research Lab — buy intel", description: "The nearest uncharted sectors worth visiting, onto your chart", icon: "🔬" },
  priceboard: { service: "priceboard", name: "Refresh prices from the board", description: "Every port you've charted gets today's prices on your STARNAV chart", icon: "📈" },
  defense: { service: "defense", name: "Defense Contracts", description: "Purchase combat immunity — stacks on any active window", icon: "🛡️" },
  // shipyard intentionally omitted: hull purchases are the `shipSales` place
  // recruitment intentionally omitted: personnel hiring is the `recruitment` place
};

/**
 * Where intel is sold: a port whose catalog services include the tavern or
 * the research lab — the SAME rule `portServices.buyIntel` gates on (router:
 * archetypes whose services include "tavern" | "research"). The Tavern and
 * Research rows appear off this same `services` array, so "Buy the visit"
 * and those rows cannot disagree.
 */
export const INTEL_SERVICE_KEYS: ReadonlyArray<string> = ["tavern", "research"];

export function sellsIntel(services: ReadonlyArray<string> | null | undefined): boolean {
  return (services ?? []).some((s) => INTEL_SERVICE_KEYS.includes(s));
}

/** The starport-only rooms — each opens a StarportScreen modal. */
export type StarportPlaceId =
  | "shipyard"
  | "shipSales"
  | "hangar"
  | "contracts"
  | "recruitment"
  | "supply"
  | "bountyBoard";

export type StarportFaction = "federation" | "pirate" | "neutral";

export interface DirectoryEntry {
  /** Stable React key. Service rows use the catalog key; places use the place id. */
  key: string;
  kind: "service" | "place";
  /** kind === "service": the token `handlePortServiceSelect` switches on. */
  service?: string;
  /** kind === "place": the modal to open. */
  place?: StarportPlaceId;
  name: string;
  description: string;
  icon: string;
}

interface PlaceDef {
  id: StarportPlaceId;
  /**
   * Catalog service key that must be on this port row for the place to appear,
   * or null when the place is unconditional at every starport. NEVER an
   * archetype list.
   */
  requires: string | null;
  icon: string;
  description: string;
  /** Signage per faction. `neutral` is the Merchant Exchange — nobody's capital. */
  names: Record<StarportFaction, string>;
}

const PLACES: Record<StarportPlaceId, PlaceDef> = {
  shipSales: {
    id: "shipSales",
    requires: "shipyard",
    icon: "🚀",
    description: "New and refurbished vessels — your old ship is kept in your Hangar",
    names: {
      federation: "Nebula Ship Sales & Acquisitions",
      pirate: "Prize Vessels & Salvage",
      neutral: "Open Market Ship Brokerage",
    },
  },
  hangar: {
    id: "hangar",
    requires: "shipyard",
    icon: "🛸",
    description: "Your owned ships — switch your active ship or sell a hull",
    names: {
      federation: "Hangar",
      pirate: "Hangar",
      neutral: "Leased Hangar Space",
    },
  },
  // THE single repair entry at a starport. The maintenance bay already runs
  // `ship.repair` (plus rename, limpet sweep, restock, drives and capacity
  // upgrades), so the catalog `repair` card is suppressed here rather than
  // drawn beside it — see SERVICES_ABSORBED_BY_PLACES.
  shipyard: {
    id: "shipyard",
    requires: "repair",
    icon: "🔧",
    description: "Hull and shield repair, restocking, drives and refits",
    names: {
      federation: "TriStar Shipyard & Maintenance Bay",
      pirate: "Blackheart Shipbreakers",
      neutral: "Exchange Maintenance Bay",
    },
  },
  // Missions are not gated on any port service server-side, so neither is the
  // desk — gating it on `tavern` would silently delete the Merchant Exchange's
  // contract office, which the blessed floor plan gives it.
  contracts: {
    id: "contracts",
    requires: null,
    icon: "📋",
    description: "Official missions and contract postings",
    names: {
      federation: "Federation Contract Office",
      pirate: "The Bounty Board",
      neutral: "Exchange Contract Desk",
    },
  },
  recruitment: {
    id: "recruitment",
    requires: "recruitment",
    icon: "👥",
    description: "Trained personnel for planetary operations",
    names: {
      federation: "Vanguard Colonial Recruitment",
      pirate: "Crimson Crew Recruitment",
      neutral: "Independent Hiring Hall",
    },
  },
  supply: {
    id: "supply",
    requires: "supplies",
    // Not 📦 — that is the Trading Floor's icon, and two identical icons on
    // one list is how the duplication read to a player in the first place.
    icon: "🧰",
    description: "Deployable systems and defensive equipment",
    names: {
      federation: "CoreStar Tactical Supply",
      pirate: "Black Market Supply",
      neutral: "Exchange Supply Floor",
    },
  },
  bountyBoard: {
    id: "bountyBoard",
    // Not a service key: the registries are the two faction CAPITALS, and the
    // server gates `bounty.*` on the same domain predicate.
    requires: null,
    icon: "🎯",
    description: "Post a price, pay off your own, redeem what you're owed",
    names: {
      federation: "Federation Bounty Registry",
      pirate: "Bounty Hunter Registry",
      neutral: "Bounty Registry",
    },
  },
};

/**
 * Catalog service cards a starport PLACE already contains. Rendering both is
 * the duplication this whole module exists to kill: the maintenance bay's
 * "Repair Ship" button and the Repair Bay card are the same `ship.repair` call.
 */
const SERVICES_ABSORBED_BY_PLACES: Record<string, StarportPlaceId> = {
  repair: "shipyard",
};

/**
 * Directory order — one walk through the station. Service and place rows are
 * interleaved deliberately: the player should not be able to tell which half of
 * the seam a room came from.
 */
const DIRECTORY_ORDER: Array<{ kind: "service"; key: string } | { kind: "place"; key: StarportPlaceId }> = [
  { kind: "service", key: "trading" },
  { kind: "service", key: "priceboard" },
  { kind: "service", key: "banking" },
  { kind: "place", key: "shipSales" },
  { kind: "place", key: "hangar" },
  { kind: "place", key: "shipyard" },
  { kind: "service", key: "upgrade" },
  { kind: "service", key: "research" },
  { kind: "place", key: "supply" },
  { kind: "service", key: "supplies" },
  { kind: "service", key: "defense" },
  { kind: "service", key: "blackmarket" },
  { kind: "service", key: "tavern" },
  { kind: "place", key: "contracts" },
  { kind: "place", key: "recruitment" },
  { kind: "place", key: "bountyBoard" },
];

/**
 * The faction whose signage a starport archetype wears.
 *
 * One copy: `capitalFactionOf` in `@bbs/domain` already answers "whose capital
 * is this", and it is what the §4 docking gate and arrest-at-dock read. The
 * only client-side addition is that a non-capital starport (the Merchant
 * Exchange) gets `neutral` signage rather than `null`.
 */
export function starportFactionOf(archetype: string | null | undefined): StarportFaction {
  return (archetype ? capitalFactionOf(archetype) : null) ?? "neutral";
}

/**
 * Build the ONE merged surface for a starport.
 *
 * @param archetype the port row's archetype (`stardock` | `pirate_haven` | `merchant_exchange`)
 * @param services  the catalog service keys for THAT row, straight off the wire
 * @param faction   signage; defaults to the archetype's own faction
 */
export function buildStarportDirectory(input: {
  archetype: string | null;
  services: string[];
  faction?: StarportFaction;
}): DirectoryEntry[] {
  const has = (service: string) => input.services.includes(service);
  const faction = input.faction ?? starportFactionOf(input.archetype);
  const entries: DirectoryEntry[] = [];

  for (const row of DIRECTORY_ORDER) {
    if (row.kind === "service") {
      const card = PORT_SERVICE_CARDS[row.key];
      if (!card) continue;
      if (!has(row.key)) continue;
      // Absorbed by a place that is actually on this floor plan — never draw both.
      const absorber = SERVICES_ABSORBED_BY_PLACES[row.key];
      if (absorber && placeIsOpen(PLACES[absorber], input.archetype, has)) continue;
      entries.push({
        key: row.key,
        kind: "service",
        service: card.service,
        name: card.name,
        description: card.description,
        icon: card.icon,
      });
    } else {
      const place = PLACES[row.key];
      if (!placeIsOpen(place, input.archetype, has)) continue;
      entries.push({
        key: place.id,
        kind: "place",
        place: place.id,
        name: place.names[faction],
        description: place.description,
        icon: place.icon,
      });
    }
  }

  return entries;
}

function placeIsOpen(place: PlaceDef, archetype: string | null, has: (service: string) => boolean): boolean {
  if (place.id === "bountyBoard") return !!archetype && isRegistryArchetype(archetype);
  if (place.requires === null) return true;
  return has(place.requires);
}
