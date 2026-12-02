/**
 * Launch ship catalog — v1 `utils/shipClasses.ts` regenerated from its own
 * symmetry, restructured per the factions spec §6 (three starports / three
 * hull lines):
 *
 * - NEUTRAL SPINE (faction: null, never locked): the v1 trading/war/balanced
 *   lines — the hulls anyone can buy, stocked at every shipyard.
 * - PIRATE LINE (smuggling/raider/corsair): differentiates on ESCAPE (+0.10
 *   over the fed mirror) + hidden compartments at T3+ — unchanged from v1.
 * - FEDERATION LINE (patrol/enforcer/dreadnought): differentiates on SHIELDS
 *   (+10% base at every tier — conflict spec §5, hull-differentiation
 *   proposal 2026-08-03); all other stats mirror the pirate counterpart.
 *
 * Doctrine: Federation = shields, Pirate = escape + hidden compartments,
 * neutral spine = the baseline (no faction, no lock, no bonus).
 *
 * Faction lines are alignment-locked (±500) at T3+; T1–2 faction hulls sell
 * to anyone standing on the right starport floor. 63 purchasable hulls (nine
 * role lines × T1–T7) + the non-purchasable starter + 6 grant-only EPIC hulls
 * (earned via epic goal ladders, never stocked) and their 12 ascended T6/T7
 * rows (#383). Seeded into game_config as
 * `ship_classes` — SEED-OWNED: the global row is rewritten to these defaults
 * on every deploy (upsertSeedRow), so catalog changes need no console paste.
 *
 * T6 (625k, ~480 trading holds, gate L85) and T7 (1.5M, ~720 trading holds,
 * gate Legend 5) sit strictly above T1-T5 on every line. Stats continue each
 * line's 1.5x per-tier growth, so top hulls scale cleanly without rescaling
 * combat math, and each line's signature ability keeps climbing.
 *
 * NB: the new Federation hull names below follow the existing catalog's
 * naming style — the lore bible may rename them (display names only; keys
 * are stable and referenced by live ships).
 */
import { DEFAULT_DRIVE_REFIT_RATE, type HullLineFilter, type ShipAbility, type ShipCatalog, type ShipClassRow } from "./ship-catalog.js";
import { DEFAULT_PROGRESSION_CONFIG, gateFor, xpForLevel } from "./progression.js";
import { hullTierGateXp } from "./hull-tier-gates.js";

/** Base hull costs by tier (T1-T7) on the faction lines. */
const TIER_COST = [5_000, 15_000, 40_000, 100_000, 250_000, 625_000, 1_500_000];

/**
 * The neutral spine sells 10% under the faction lines (#367, plan §6.5 E4):
 * the Federation line carries +10% shields at the same price, so without a
 * discount neutral is strictly dominated. Chosen over the parked "10% off
 * own-faction hulls at own-faction yards" discount, which would have made
 * faction hulls CHEAPER still and widened the gap it was meant to close.
 * Applied as catalog data (4,500 / 13,500 / 36,000 / 90,000 / 225,000 /
 * 562,500 / 1,350,000), so every price path — quotes, purchase, trade-in
 * basis — reads it unchanged.
 */
export const NEUTRAL_LINE_DISCOUNT = 0.1;
const NEUTRAL_TIER_COST = TIER_COST.map((c) => Math.round(c * (1 - NEUTRAL_LINE_DISCOUNT)));

/**
 * Hull XP gates, DERIVED from the `ship_tier` progression gates (2026-08-15).
 *
 * These used to be a hand-written table `[0, 2_000, 8_000, 25_000, 60_000]`,
 * which made every hull double-gated: the catalog checked absolute XP
 * (`canPurchaseShip`) while `routers/ship.ts` checked the `ship_tier` LEVEL
 * gate, and the stricter of the two silently won. That is precisely the shape
 * of the tesseract bug (see ladder-reachability.test.ts) — and worse, which
 * one is stricter FLIPS with the divisor: under a fast season's curve the
 * catalog out-gated the ladder at T2, under a slow season's it was far looser.
 *
 * Deriving them from the ladder makes the two gates agree by construction
 * instead of by luck. `ship-catalog.test.ts` pins the agreement.
 *
 * The residual this comment used to carry — "xpRequired is still an ABSOLUTE
 * number, so a galaxy running a different divisor re-opens the drift" — came
 * TRUE the moment pinSeasonProgression started writing per-galaxy divisors
 * (caught by the 2026-08-16 review). It is now closed for real:
 * deriveCatalogGatesForCurve re-expresses every catalog XP gate on the
 * galaxy's own pinned curve at read time, so these absolutes are only ever
 * served verbatim to legacy (unpinned) galaxies, which by definition run the
 * curve they were baked for.
 */
/** ONE copy of gate resolution — the domain's own gateFor, partially applied. */
const gateLevel = (contentKind: string, contentKey: string): number =>
  gateFor(DEFAULT_PROGRESSION_CONFIG, contentKind, contentKey);

/** XP a player needs to sit at `level` on the shipped curve. */
const XP_AT = (level: number): number => xpForLevel(level, DEFAULT_PROGRESSION_CONFIG.curve);

/**
 * StarNav gates as LADDER LEVELS — the source of truth; the xpGates absolutes
 * below are these levels on the shipped default curve. Pinned seasons get
 * them re-derived on their own curve (deriveCatalogGatesForCurve), which is
 * why the levels ride the catalog: without them, the absolutes are divisor-38
 * artifacts that land at the wrong fraction of every other season.
 */
const STARNAV_LADDER_LEVELS = [15, 21, 31, 45, 64];
const WARP_LADDER_LEVEL = 3;

const TESSERACT_GATE_LEVEL = gateLevel("upgrade", "tesseract");
/**
 * T1–T6 = the ship_tier level gate on the shipped curve; T7 = the Legend 5
 * gate (hull-tier-gates.ts) — the XP of five Legend steps past the cap.
 */
const TIER_XP = [1, 2, 3, 4, 5, 6, 7].map((tier) =>
  tier <= 5 ? XP_AT(gateLevel("ship_tier", String(tier))) : hullTierGateXp(DEFAULT_PROGRESSION_CONFIG, tier)!
);
const TIER_SHIELDS = [150, 225, 350, 525, 800, 1_200, 1_800];
/**
 * Conflict spec §5: Federation hulls carry +10% base shields at generation.
 * ONE copy of the ladder math — ×1.1, rounded to the nearest multiple of 5
 * (halves up) → [165, 250, 385, 580, 880, 1320, 1980].
 */
export const FED_TIER_SHIELDS = TIER_SHIELDS.map((s) => Math.round((s * 1.1) / 5) * 5);
/** Hull spec §2.1: tier base hull, scaled by role multiplier and floored. */
const TIER_HULL = [100, 150, 225, 340, 500, 750, 1_125];

interface RoleDef {
  role: string;
  holds: number[];
  fighters: number[];
  torps: number[];
  /** Hull spec §2.1 role multiplier: war/raider 1.25, balanced/corsair 1.0, trading/smuggling 0.8. */
  hullMultiplier: number;
  /** escape per tier (War/Raider T5 drops a step — v1 quirk kept). */
  escape: (tier: number) => number;
  caps: { holds: number; shields: number; fighters: number; torps: number; hull: number };
  baseCosts: Array<{ holds: number; shields: number; fighters: number; torps: number; hull: number }>;
}

const TRADING: Omit<RoleDef, "role" | "escape"> = {
  holds: [60, 90, 140, 210, 320, 480, 720],
  fighters: [13, 20, 29, 42, 65, 98, 147],
  torps: [7, 10, 16, 23, 35, 53, 80],
  hullMultiplier: 0.8,
  caps: { holds: 1.0, shields: 0.5, fighters: 1.0, torps: 1.0, hull: 0 },
  baseCosts: [
    { holds: 50, shields: 100, fighters: 200, torps: 300, hull: 100 },
    { holds: 80, shields: 150, fighters: 300, torps: 400, hull: 150 },
    { holds: 120, shields: 200, fighters: 400, torps: 500, hull: 200 },
    { holds: 180, shields: 300, fighters: 600, torps: 800, hull: 300 },
    { holds: 250, shields: 500, fighters: 1000, torps: 1200, hull: 500 },
    { holds: 375, shields: 750, fighters: 1500, torps: 1800, hull: 750 },
    { holds: 560, shields: 1125, fighters: 2250, torps: 2700, hull: 1125 },
  ],
};

const WAR: Omit<RoleDef, "role" | "escape"> = {
  holds: [25, 35, 50, 75, 110, 165, 248],
  fighters: [33, 49, 75, 114, 172, 258, 387],
  torps: [17, 26, 40, 61, 93, 140, 210],
  hullMultiplier: 1.25,
  caps: { holds: 0.5, shields: 0.5, fighters: 2.0, torps: 2.0, hull: 0 },
  baseCosts: [
    { holds: 100, shields: 100, fighters: 150, torps: 200, hull: 100 },
    { holds: 120, shields: 150, fighters: 200, torps: 300, hull: 150 },
    { holds: 150, shields: 200, fighters: 300, torps: 400, hull: 200 },
    { holds: 200, shields: 300, fighters: 500, torps: 700, hull: 300 },
    { holds: 300, shields: 500, fighters: 800, torps: 1000, hull: 500 },
    { holds: 450, shields: 750, fighters: 1200, torps: 1500, hull: 750 },
    { holds: 675, shields: 1125, fighters: 1800, torps: 2250, hull: 1125 },
  ],
};

const BALANCED: Omit<RoleDef, "role" | "escape"> = {
  holds: [40, 60, 90, 135, 200, 300, 450],
  fighters: [23, 33, 49, 75, 114, 171, 257],
  torps: [12, 17, 26, 40, 61, 92, 138],
  hullMultiplier: 1.0,
  caps: { holds: 0.8, shields: 0.5, fighters: 1.6, torps: 1.6, hull: 0 },
  baseCosts: [
    { holds: 60, shields: 100, fighters: 180, torps: 250, hull: 100 },
    { holds: 90, shields: 150, fighters: 250, torps: 350, hull: 150 },
    { holds: 130, shields: 200, fighters: 350, torps: 450, hull: 200 },
    { holds: 190, shields: 300, fighters: 550, torps: 750, hull: 300 },
    { holds: 280, shields: 500, fighters: 850, torps: 1100, hull: 500 },
    { holds: 420, shields: 750, fighters: 1275, torps: 1650, hull: 750 },
    { holds: 630, shields: 1125, fighters: 1900, torps: 2475, hull: 1125 },
  ],
};

const ABILITIES: Record<string, ShipAbility> = {
  // Signature abilities per hull line: every line carries its signature at
  // T3 (modest) and T4 (stronger); T5 flagships keep their classic abilities.
  // Neutral spine — trading: extra effective holds (the ONE holds path).
  tristar_hauler: { type: "cargo_capacity_bonus", value: 0.05, description: "+5% effective cargo holds" },
  vanguard_trader: { type: "cargo_capacity_bonus", value: 0.08, description: "+8% effective cargo holds" },
  // Neutral spine — war: damage.
  battle_cruiser: { type: "combat_bonus", value: 0.04, description: "+4% damage in combat and raids" },
  enforcer_dreadnought: { type: "combat_bonus", value: 0.07, description: "+7% damage in combat and raids" },
  // Neutral spine — balanced: a little of everything.
  vanguard_ranger: { type: "versatility_bonus", value: 0.02, description: "+2% bonus to all activities" },
  horizon_cruiser: { type: "versatility_bonus", value: 0.03, description: "+3% bonus to all activities" },
  // Pirate — smuggling: hidden compartments customs scanners can't see.
  plunder_barge: { type: "hidden_compartments", value: 0.15, description: "Hidden compartments: 15% of holds invisible to patrol scans; street-sale detection −15%" },
  marauder_fortune: { type: "hidden_compartments", value: 0.25, description: "Hidden compartments: 25% of holds invisible to patrol scans; street-sale detection −25%" },
  // Pirate — raider: richer siege/raid loot.
  warlord: { type: "raid_loot_bonus", value: 0.1, description: "+10% loot from port and planet raids" },
  blood_talon: { type: "raid_loot_bonus", value: 0.15, description: "+15% loot from port and planet raids" },
  // Pirate — corsair: slipperier when cornered.
  blackheart: { type: "retreat_chance_bonus", value: 0.05, description: "+5% retreat chance when attacked" },
  crimson_eclipse: { type: "retreat_chance_bonus", value: 0.08, description: "+8% retreat chance when attacked" },
  // Federation — patrol: sensor edge (counts as advanced sensors against
  // stealth at any value; the VALUE is the effective-StarNav bonus for cloak
  // reveal — T3 +1, T4 +2 per the hull-differentiation proposal 2026-08-03).
  sector_warden: { type: "sensor_edge", value: 1, description: "Sensor edge: counters stealth like advanced sensors; +1 effective StarNav for cloak detection" },
  starlane_guardian: { type: "sensor_edge", value: 2, description: "Sensor edge: counters stealth like advanced sensors; +2 effective StarNav for cloak detection" },
  // Federation — enforcer: siege specialist.
  iron_justicar: { type: "siege_bonus", value: 0.08, description: "+8% attack power in port and planet sieges" },
  star_marshal: { type: "siege_bonus", value: 0.12, description: "+12% attack power in port and planet sieges" },
  // Federation — dreadnought: armored when defending.
  nova_paladin: { type: "defense_bonus", value: 0.04, description: "+4% defense in combat" },
  astral_citadel: { type: "defense_bonus", value: 0.07, description: "+7% defense in combat" },
  // ── T5 flagships (v1 data): battleship/odyssey carry their v1 abilities;
  //    the galleon's v1 no-ability quirk retired 2026-08-03 — the trading
  //    signature completes its monotonic ladder (5% → 8% → 10%). ────────────
  federation_galleon: { type: "cargo_capacity_bonus", value: 0.1, description: "+10% effective cargo holds" },
  federation_battleship: { type: "combat_bonus", value: 0.1, description: "+10% damage in combat and raids" },
  federation_odyssey: { type: "versatility_bonus", value: 0.05, description: "+5% bonus to all activities" },
  // Pirate line T5s.
  pirate_juggernaut: { type: "combat_bonus", value: 0.1, description: "+10% damage in combat and raids" },
  pirate_dominion: { type: "versatility_bonus", value: 0.05, description: "+5% bonus to all activities" },
  pirate_leviathan: { type: "cargo_bonus", value: 0.15, description: "+15% cargo capacity from raids" },
  // Federation line T5s — ability mirrors of their pirate counterparts.
  federation_aegis: { type: "cargo_bonus", value: 0.15, description: "+15% cargo capacity from combat seizures" },
  federation_bastion: { type: "combat_bonus", value: 0.1, description: "+10% damage in combat and raids" },
  federation_sovereign: { type: "versatility_bonus", value: 0.05, description: "+5% bonus to all activities" },
  // ── T6 / T7 (W3 #379): each line's OWN signature keeps climbing above its
  //    T3/T4 values (T5 flagships keep their v1 abilities). Epic hulls stay
  //    ahead where they share a type (Golden Ledger 20% holds, Phantom
  //    Manifest 60% compartments, Crimson Covenant 25% raid loot). ─────────
  // Neutral spine.
  imperial_freighter: { type: "cargo_capacity_bonus", value: 0.12, description: "+12% effective cargo holds" },
  sovereign_argosy: { type: "cargo_capacity_bonus", value: 0.15, description: "+15% effective cargo holds" },
  colossus_warship: { type: "combat_bonus", value: 0.12, description: "+12% damage in combat and raids" },
  apex_annihilator: { type: "combat_bonus", value: 0.15, description: "+15% damage in combat and raids" },
  zenith_voyager: { type: "versatility_bonus", value: 0.06, description: "+6% bonus to all activities" },
  eternity_odyssey: { type: "versatility_bonus", value: 0.08, description: "+8% bonus to all activities" },
  // Pirate line.
  ghost_galleon: { type: "hidden_compartments", value: 0.3, description: "Hidden compartments: 30% of holds invisible to patrol scans; street-sale detection −30%" },
  smugglers_paradise: { type: "hidden_compartments", value: 0.35, description: "Hidden compartments: 35% of holds invisible to patrol scans; street-sale detection −35%" },
  dread_harrower: { type: "raid_loot_bonus", value: 0.18, description: "+18% loot from port and planet raids" },
  skullforge_ravager: { type: "raid_loot_bonus", value: 0.22, description: "+22% loot from port and planet raids" },
  black_tempest: { type: "retreat_chance_bonus", value: 0.1, description: "+10% retreat chance when attacked" },
  void_phantom: { type: "retreat_chance_bonus", value: 0.12, description: "+12% retreat chance when attacked" },
  // Federation line.
  frontier_vigil: { type: "sensor_edge", value: 3, description: "Sensor edge: counters stealth like advanced sensors; +3 effective StarNav for cloak detection" },
  council_sentinel: { type: "sensor_edge", value: 4, description: "Sensor edge: counters stealth like advanced sensors; +4 effective StarNav for cloak detection" },
  grand_inquisitor: { type: "siege_bonus", value: 0.15, description: "+15% attack power in port and planet sieges" },
  high_magistrate: { type: "siege_bonus", value: 0.18, description: "+18% attack power in port and planet sieges" },
  celestial_bulwark: { type: "defense_bonus", value: 0.09, description: "+9% defense in combat" },
  federation_empyrean: { type: "defense_bonus", value: 0.12, description: "+12% defense in combat" },
};

/**
 * Display-name overrides: the neutral spine's v1 T5 keys are stable (live
 * ships reference them) but their old "Federation …" names would mislabel
 * neutral hulls — lore bible may rename further.
 */
const NAME_OVERRIDES: Record<string, string> = {
  federation_galleon: "Star Galleon",
  federation_battleship: "Titan Battleship",
  federation_odyssey: "Odyssey",
};

function line(
  faction: "Federation" | "Pirate" | null,
  role: string,
  keys: string[],
  def: Omit<RoleDef, "role" | "escape">,
  escape: (tier: number) => number,
  shields: number[] = TIER_SHIELDS
): ShipClassRow[] {
  return keys.map((key, i) => {
    const tier = (i + 1) as ShipClassRow["tier"];
    return {
      key,
      name: NAME_OVERRIDES[key] ?? key.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" "),
      role,
      faction,
      tier,
      cost: (faction === null ? NEUTRAL_TIER_COST : TIER_COST)[i]!,
      xpRequired: TIER_XP[i]!,
      baseStats: {
        holds: def.holds[i]!,
        shields: shields[i]!,
        fighters: def.fighters[i]!,
        torps: def.torps[i]!,
        hull: Math.floor(TIER_HULL[i]! * def.hullMultiplier),
      },
      escape: escape(tier),
      upgradeCaps: def.caps,
      baseCosts: def.baseCosts[i]!,
      // Factions spec §6: T3+ FACTION hulls demand allegiance (±500); the
      // neutral spine never locks.
      factionLocked: faction !== null && tier >= 3,
      specialAbility: ABILITIES[key] ?? null,
    };
  });
}

/**
 * Epic hulls ("commissioned for the impossible").
 * Grant-only chase content: earned by claiming an epic goal ladder, never
 * stocked or buyable (cost 0, xpRequired 0, validator-enforced; the
 * hullStockedAt epic guard keeps them out of every stock list). Season-scoped
 * like all ships.
 *
 * Epics scale with the ladder: every epic is commissioned at T5 and ascends
 * with its owner (T6 at the T6 hull gate L85, T7 at the T7 gate Legend 5).
 * Stats are a pure function of the epic's line template and tier: the T6/T7
 * same templates as the purchasable T6/T7 hulls, never hand-entered. Each
 * epic keeps its own escape and its signature at every tier; the Golden
 * Ledger keeps its holds premium (×1.125 its line = 360 / 540 / 810) and the
 * biggest % holds bonus of any hull; the Writ takes the Federation +10%
 * shields at every tier (880 / 1,320 / 1,980 — 800 at T5 was a bug).
 * Ascended rows carry `epicFamily` = the commission key the goal names.
 */
interface EpicDef {
  key: string;
  name: string;
  faction: ShipClassRow["faction"];
  role: string;
  def: Omit<RoleDef, "role" | "escape">;
  escape: number;
  ability: ShipAbility;
  /** The line's shield ladder (Federation epics take FED_TIER_SHIELDS). */
  shields?: number[];
  /** Holds premium over the line template at every tier (Golden Ledger 1.125). */
  holdsFactor?: number;
}

/** Tiers an epic exists at: commissioned at T5, ascends through T7. */
const EPIC_TIERS = [5, 6, 7] as const;

function epicHull(e: EpicDef, tier: (typeof EPIC_TIERS)[number]): ShipClassRow {
  const i = tier - 1;
  return {
    key: tier === 5 ? e.key : `${e.key}_t${tier}`,
    name: e.name,
    role: e.role,
    faction: e.faction,
    tier,
    cost: 0, // never sold — the ladder is the gate
    xpRequired: 0,
    baseStats: {
      holds: Math.round(e.def.holds[i]! * (e.holdsFactor ?? 1)),
      shields: (e.shields ?? TIER_SHIELDS)[i]!,
      fighters: e.def.fighters[i]!,
      torps: e.def.torps[i]!,
      hull: Math.floor(TIER_HULL[i]! * e.def.hullMultiplier),
    },
    escape: e.escape,
    upgradeCaps: e.def.caps,
    baseCosts: e.def.baseCosts[i]!,
    factionLocked: false, // the epic ladder already gated harder than ±500 ever could
    specialAbility: e.ability,
    epic: true,
    ...(tier === 5 ? {} : { epicFamily: e.key }),
  };
}

const EPIC_DEFS: EpicDef[] = [
  // Federation service: the patrol line's sensor edge at the Starlane
  // Guardian's +2 (#383), the patrol_transponder effect built into the hull
  // (council_writ — wavesThroughPatrols + seesThroughCloaks read paths), and
  // +10% defence in combat (COUNCIL_WRIT_DEFENSE_BONUS). Federation shields.
  {
    key: "fss_writ_of_the_council",
    name: "FSS Writ of the Council",
    faction: "Federation",
    role: "patrol",
    def: TRADING,
    escape: 0.3,
    shields: FED_TIER_SHIELDS,
    ability: {
      type: "council_writ",
      value: 2,
      description:
        "Writ of the Council: Federation patrols wave you through entirely; sensors counter stealth and count +2 StarNav for cloak detection; +10% defense in combat",
    },
  },
  // Pirate devotion: the raider flagship-plus — richest raid loot in the game
  // and the pirate +10 escape convention over the raider T5's 0.4.
  {
    key: "crimson_covenant",
    name: "The Crimson Covenant",
    faction: "Pirate",
    role: "raider",
    def: WAR,
    escape: 0.5,
    ability: {
      type: "raid_loot_bonus",
      value: 0.25,
      description: "+25% loot from port and planet raids; a crew that always slips the noose (+10 escape)",
    },
  },
  // Merchant empire: the deepest holds at its tier (×1.125 the trading line:
  // 360 at T5 over the flagships' 320, 540 at T6, 810 at T7) and the biggest
  // holds signature of any hull (+20% over the T7 line's 15%).
  {
    key: "golden_ledger",
    name: "The Golden Ledger",
    faction: null,
    role: "trading",
    def: TRADING,
    escape: 0.3,
    holdsFactor: 1.125,
    ability: { type: "cargo_capacity_bonus", value: 0.2, description: "+20% effective cargo holds — the deepest holds ever laid on a capital keel" },
  },
  // Exploration: sensor mastery — cloaks are transparent at any StarNav, the
  // passive sweep reads one level deeper (sensorScanBonus) and reaches 4
  // hops instead of 3 (scanRangeCap, #383).
  {
    key: "cartographers_dream",
    name: "The Cartographer's Dream",
    faction: null,
    role: "balanced",
    def: BALANCED,
    escape: 0.5,
    ability: {
      type: "sensor_mastery",
      value: 1,
      description: "Sensor mastery: sees through ship cloaks at any StarNav level; passive scanner sweeps read +1 level deep and reach 4 sectors out",
    },
  },
  // Smuggling: hidden compartments beyond any catalog hull (the T7 smuggler
  // tops out at 0.35) — additive with the pirate-line hull allowance.
  {
    key: "phantom_manifest",
    name: "The Phantom Manifest",
    faction: "Pirate",
    role: "smuggling",
    def: TRADING,
    escape: 0.4,
    ability: {
      type: "hidden_compartments",
      value: 0.6,
      description: "Hidden compartments: 60% of holds invisible to patrol scans; street-sale detection −60%",
    },
  },
  // Bounty hunting: limpets planted by this hull's owner never expire once
  // latched (warrant_tracking — latch-time wiring in the limpet repository).
  {
    key: "the_warrant",
    name: "The Warrant",
    faction: null,
    role: "balanced",
    def: BALANCED,
    escape: 0.5,
    ability: {
      type: "warrant_tracking",
      value: 1,
      description: "Warrant tracking: limpet trackers you plant never expire once attached — the mark stays served",
    },
  },
];

/** The six commission (T5) rows — the keys the epic goal ladders name. */
export const EPIC_HULLS: ShipClassRow[] = EPIC_DEFS.map((e) => epicHull(e, 5));

/** Their ascended T6/T7 rows (#383) — reached only by ascension, never granted directly. */
export const EPIC_ASCENDED_HULLS: ShipClassRow[] = EPIC_DEFS.flatMap((e) => [epicHull(e, 6), epicHull(e, 7)]);

/** Factions spec §6 stocking rule (replaces #119's interim mixed-line rule). */
const NEUTRAL_SPINE: HullLineFilter = { faction: "Neutral", roles: ["trading", "war", "balanced"] };
const FEDERATION_LINE: HullLineFilter = { faction: "Federation", roles: ["patrol", "enforcer", "dreadnought"] };
const PIRATE_LINE: HullLineFilter = { faction: "Pirate", roles: ["smuggling", "raider", "corsair"] };

export const DEFAULT_SHIP_CATALOG: ShipCatalog = {
  classes: [
    {
      key: "starter_scout",
      name: "SS Starter",
      role: "starter",
      faction: null,
      tier: 1,
      cost: 0, // not purchasable — every player starts a season in one
      xpRequired: 0,
      baseStats: { holds: 20, shields: 15, fighters: 0, torps: 0, hull: 40 }, // hull spec §2.1: SS Starter 40
      escape: 0.3,
      upgradeCaps: BALANCED.caps,
      baseCosts: BALANCED.baseCosts[0]!,
      factionLocked: false,
      specialAbility: null,
    },
    // ── Neutral spine (v1 keys kept; faction cleared — anyone can buy). ────
    // T6/T7 (W3 #379) close each line; the War/Raider/Enforcer "T5 drops an
    // escape step" quirk holds for the heavier hulls above it too.
    ...line(null, "trading", ["nebula_merchant", "corestar_freighter", "tristar_hauler", "vanguard_trader", "federation_galleon", "imperial_freighter", "sovereign_argosy"], TRADING, () => 0.3),
    ...line(null, "war", ["patrol_corvette", "strike_frigate", "battle_cruiser", "enforcer_dreadnought", "federation_battleship", "colossus_warship", "apex_annihilator"], WAR, (t) => (t >= 5 ? 0.3 : 0.4)),
    ...line(null, "balanced", ["frontier_scout", "pathfinder", "vanguard_ranger", "horizon_cruiser", "federation_odyssey", "zenith_voyager", "eternity_odyssey"], BALANCED, () => 0.5),
    // ── Pirate line (v1 T1–T5). ────────────────────────────────────────────
    ...line("Pirate", "smuggling", ["shadow_runner", "black_market_hauler", "plunder_barge", "marauder_fortune", "pirate_leviathan", "ghost_galleon", "smugglers_paradise"], TRADING, () => 0.4),
    ...line("Pirate", "raider", ["cutthroat", "reaver", "warlord", "blood_talon", "pirate_juggernaut", "dread_harrower", "skullforge_ravager"], WAR, (t) => (t >= 5 ? 0.4 : 0.5)),
    ...line("Pirate", "corsair", ["rogue_gambit", "freebooter", "blackheart", "crimson_eclipse", "pirate_dominion", "black_tempest", "void_phantom"], BALANCED, () => 0.6),
    // ── Federation line (factions spec §6): the pirate line's archetypes
    //    with the −10 escape convention preserved AND +10% base shields
    //    (conflict spec §5 — FED_TIER_SHIELDS). Names follow the catalog's
    //    style; the lore bible may rename. ───────────────────────────────────
    ...line("Federation", "patrol", ["customs_cutter", "border_sentry", "sector_warden", "starlane_guardian", "federation_aegis", "frontier_vigil", "council_sentinel"], TRADING, () => 0.3, FED_TIER_SHIELDS),
    ...line("Federation", "enforcer", ["peacekeeper", "lawbringer", "iron_justicar", "star_marshal", "federation_bastion", "grand_inquisitor", "high_magistrate"], WAR, (t) => (t >= 5 ? 0.3 : 0.4), FED_TIER_SHIELDS),
    ...line("Federation", "dreadnought", ["vanguard_lance", "stellar_bulwark", "nova_paladin", "astral_citadel", "federation_sovereign", "celestial_bulwark", "federation_empyrean"], BALANCED, () => 0.5, FED_TIER_SHIELDS),
    // ── Epic hulls (grant-only — commissioned by epic goal claims). ────────
    ...EPIC_HULLS,
    ...EPIC_ASCENDED_HULLS,
  ],
  soldAt: {
    // Factions spec §6 (walkthrough item 21): stardock = federation line +
    // neutral spine; pirate haven = pirate line + neutral spine; merchant
    // exchange = neutral spine ONLY. Keys = exactly the archetypes running
    // the `shipyard` service (the federation/pirate/blackmarket rows were
    // dropped 2026-10-08: no client ever drew a shipyard there).
    stardock: { lines: [FEDERATION_LINE, NEUTRAL_SPINE] },
    pirate_haven: { lines: [PIRATE_LINE, NEUTRAL_SPINE] },
    merchant_exchange: { lines: [NEUTRAL_SPINE] },
  },
  resaleRate: 0.64, // v1 SHIP_RESALE_RATE
  // #350: drives follow a hull swap for 10% of their catalog value.
  driveRefitRate: DEFAULT_DRIVE_REFIT_RATE,
  renameCost: 1_000,
  restock: { perFighter: 75, perTorp: 150 },
  repair: { perShield: 5, perHull: 8, minCost: 200 },
  drives: {
    // minXp DERIVED from L3 on the shipped curve — was a bare `100`, which
    // meant something different in every season (see TIER_XP above).
    warp: {
      installCost: 15_000,
      minHullTier: 2,
      minXp: XP_AT(WARP_LADDER_LEVEL),
      upgradeCostPerLevel: 15_000,
      maxLevel: 5,
      minLadderLevel: WARP_LADDER_LEVEL,
    },
    // minLevel = THE progression gate (`upgrade/tesseract`, routers/ship.ts).
    // It read 100 against a curve.maxLevel of 50, so repos/ship.ts's catalog
    // check made the drive literally unobtainable — the two gates must agree.
    // `ladder-reachability.test.ts` pins them to the same number.
    tesseract: { installCost: 10_000_000, minHullTier: 5, minLevel: TESSERACT_GATE_LEVEL },
    starnav: {
      installCost: 100_000,
      upgradeCostPerLevel: 100_000, // × next level (L2=200k … L5=500k)
      maxLevel: 5,
      // The pre-100-ladder gates were [5k, 10k, 25k, 50k, 100k] = levels
      // 8/11/16/23/32 at the old curve. Remapped onto the 100-ladder
      // (L' = 1+(L-1)×99/49) and re-expressed as XP on the shipped curve, so
      // StarNav paces with the rest of the game instead of against it.
      xpGates: STARNAV_LADDER_LEVELS.map(XP_AT),
      ladderLevelGates: STARNAV_LADDER_LEVELS,
    },
  },
};
