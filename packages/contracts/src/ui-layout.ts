/**
 * UI layout — the 3.0 customization record (plan §5, issue #513, decision D3).
 *
 * THE one copy of the panel registry and of the `users.ui_layout` shape. The
 * server validates every write against this file; the client renders each tab
 * by walking the registry in the player's order. Adding a panel later is ONE
 * row here — old layouts simply gain it at its default position.
 *
 * The record is ACCOUNT-level (cosmetic, carries across seasons — prestige
 * doctrine) and versioned. Shape on the wire and in the column:
 *
 *   { v: 1, tabs: { nav: { order?: [...], hidden?: [...], collapsed?: [...] }, … } }
 *
 * Semantics, per tab:
 *   - `order`     a permutation of the tab's registry keys (hidden keys stay in
 *                 it — `hidden` is a filter, not a removal). Pinned panels sit
 *                 at their default slot no matter what the payload says.
 *   - `hidden`    the panels the player switched off. Only `hideable` keys.
 *   - `collapsed` when present, the COMPLETE set of panels that start folded
 *                 on that tab (so a player can also UNFOLD one the registry
 *                 folds by default). Only `collapsible` keys.
 *
 * A field equal to its default is omitted, and a tab with no fields left is
 * dropped, so THE EMPTY RECORD `{ v: 1, tabs: {} }` IS the default — "Reset
 * all" writes it, "Reset tab" deletes that tab's key, and there is no second
 * code path (#514). Anything unparseable normalizes to the empty record:
 * invalid on read → defaults, never a 500.
 */
import { z } from "zod";

export const UI_LAYOUT_VERSION = 1 as const;

/** The customizable tabs, in app order. One copy — the schema's keys derive from it. */
export const UI_TABS = ["nav", "dock", "planet", "starport", "ship", "bridge", "missions", "comms", "captain", "settings"] as const;
export type UiTab = (typeof UI_TABS)[number];

/** Human titles for the editor's tab rows (Settings › Display › Customize panels). */
export const UI_TAB_TITLES: Readonly<Record<UiTab, string>> = {
  nav: "Nav",
  dock: "Dock",
  planet: "Planet",
  starport: "Starport",
  ship: "Ship › Stats",
  bridge: "Ship › Bridge",
  missions: "Ship › Missions",
  comms: "Comms",
  captain: "Captain",
  settings: "Settings",
};

/**
 * Row flags, the compact form the table below is written in:
 *   pinned       fixed at its default slot, never hideable (status banners,
 *                headers, the one structural list of a tab). Implies locked.
 *   locked       never hideable, but the player may still reorder it.
 *   collapsible  the Panel folds (it has a `storageKey` in the client).
 *   collapsed    …and starts folded by default (implies collapsible).
 */
type RowFlag = "pinned" | "locked" | "collapsible" | "collapsed";

/**
 * [tab, key, title, flags] — order within a tab IS the default order (the
 * screen's render order on main @ 2f0b59d). Keys are the `storageKey` /
 * "registry key" comments the E2–E6 passes laid down in apps/mobile.
 *
 * Deliberately NOT here: the STARNAV chart internals (layer chips, the full-screen chart — `nav.starnav` is the one row),
 * status banners that are not Panels (depleted defenses, season ended,
 * encounter / arrest / pod modals — never hideable by construction), the
 * season-recap modal (`recap.*`), sub-folds INSIDE a Panel (`nav.sector.note`,
 * `ship.standing.ladder`, `ship.standing.specialization` — the client keeps
 * those local), and per-item dynamic keys (`shipsales.*`, `catalog.*`).
 */
const ROWS = [
  // ── Nav (NavScreen) ───────────────────────────────────────────────────────
  ["nav", "nav.whatNow", "What now?", []], // new-player band — hideable by design
  ["nav", "nav.firstTrade", "First trade", []],
  ["nav", "nav.onboarding", "Onboarding checklist", ["collapsible"]],
  ["nav", "nav.sector", "Sector", ["pinned"]], // where you ARE — the one thing a tab can't lose
  ["nav", "nav.contacts", "Contacts", ["collapsible"]], // hideable via Customize (Discord #suggestions)
  ["nav", "nav.starnav", "STARNAV 2002", ["locked"]], // the map — reorder yes, hide no (E11 rebuilds the surface, key stays)
  ["nav", "nav.move", "Move", ["collapsible"]], // hideable via Customize (chart SectorDetail still moves)
  ["nav", "nav.warp", "Warp Drive", ["locked", "collapsible"]], // travel control — reorder yes, hide no
  ["nav", "nav.wormholes", "Wormholes", ["locked", "collapsible"]], // a transit, same rule as warp
  ["nav", "nav.beacons", "Beacons", ["collapsible"]],
  // nav.recent RETIRED (E11 leg 4): the chart's Trail layer covers it. Stored
  // layouts naming it normalize (unknown keys drop).
  ["nav", "nav.captainsLog", "Captain's Log", ["collapsible"]],

  // ── Dock (DockTab + the port sub-screens it opens) ────────────────────────
  ["dock", "nav.dock", "Port · header + Services", ["pinned"]], // the Dock's one structural list
  ["dock", "port.control", "Port Control", ["collapsed"]],
  ["dock", "port.stake", "Port Stake", ["collapsed"]],
  ["dock", "port.luxury", "Luxuries", ["collapsed"]],
  ["dock", "nav.dock.store", "Port store (service screens)", ["pinned"]], // the switch every service renders through
  ["dock", "port.hotCargo", "Trading · Hot Cargo", ["collapsible"]],
  ["dock", "port.bonds", "Bank · Bonds", ["collapsible"]],
  ["dock", "port.blackMarket.goods", "Black Market · Available Goods", ["collapsible"]],
  ["dock", "port.blackMarket.fence", "Black Market · Fence", ["collapsible"]],
  ["dock", "port.blackMarket.cloaks", "Black Market · Cloaks", ["collapsible"]],
  ["dock", "bounty.you", "Bounty Board · You", ["locked", "collapsible"]], // #581: holds Pay Off — hiding it strands a wanted captain
  ["dock", "bounty.claims", "Bounty Board · Registry Claims", ["collapsible"]],
  ["dock", "bounty.faction", "Bounty Board · Faction Bounties", ["collapsible"]],
  ["dock", "bounty.players", "Bounty Board · Player Bounties", ["collapsible"]],

  // ── Planet (PlanetLandingScreen: Overview · Storage · Structures · Trading Post) ──
  ["planet", "planet.ownership", "Ownership banner", ["pinned"]], // claim / attack / capture / truce
  ["planet", "planet.info", "Planet Information", []],
  ["planet", "planet.structures-summary", "Structures", ["collapsible"]],
  ["planet", "planet.production", "Production", ["collapsible"]],
  ["planet", "planet.storage", "Planet Storage", ["collapsible"]],
  ["planet", "planet.ship-cargo", "Ship Cargo", ["collapsible"]],
  ["planet", "planet.infra", "Infrastructure", ["collapsible"]],
  ["planet", "planet.defense", "Defense", ["collapsed"]],
  ["planet", "planet.starbase", "Starbase", ["collapsed"]],
  ["planet", "planet.ships", "Ships (land / launch)", ["locked", "collapsed"]], // landing + launch live here — hiding it strands a ship
  ["planet", "planet.admin", "Admin", ["collapsed"]],
  ["planet", "planet.tp-info", "Trading Post", []],
  ["planet", "planet.tp-rob", "Rob the Till", []],
  ["planet", "planet.tp-build", "Build a Trading Post", []],
  ["planet", "planet.tp-stock", "Trading Post · Stock Levels", ["collapsible"]],
  ["planet", "planet.tp-till", "Trading Post · Till", []],
  ["planet", "planet.tp-upgrade", "Trading Post · Upgrade", ["collapsible"]],

  // ── Starport (StarportScreen + its pages) ─────────────────────────────────
  ["starport", "starport.reputation", "Reputation pricing banner", ["pinned"]], // status banner
  ["starport", "starport.services", "Station Directory (Services)", ["pinned"]], // the one door to every page
  ["starport", "shipyard.maintenance", "Shipyard · Maintenance", ["locked", "collapsible"]], // hull repair = survival
  ["starport", "shipyard.drives", "Shipyard · Drives", ["collapsed"]],
  ["starport", "shipyard.capacity", "Shipyard · Capacity", ["collapsed"]],
  ["starport", "shipyard.munitions", "Shipyard · Munitions", ["collapsible"]],
  ["starport", "starport.supply", "Tactical Equipment", ["pinned"]], // a page's ONLY panel — hiding it = an empty page
  ["starport", "starport.recruitment", "Hire Personnel", ["pinned"]], // same
  ["starport", "missions.active", "Missions · Active", ["collapsible"]],
  ["starport", "missions.available", "Missions · Available", ["collapsible"]],

  // ── Ship › Stats (ShipScreen) ─────────────────────────────────────────────
  ["ship", "ship.ship", "Ship", ["locked", "collapsible"]], // the hull itself (equip slots, trade-in)
  ["ship", "ship.combat", "Combat", ["collapsible"]], // numbers also ride the encounter preview — hideable
  ["ship", "ship.hold", "Hold", ["collapsible"]],
  ["ship", "ship.standing", "Standing", ["collapsible"]],
  ["ship", "ship.holdings", "Holdings", ["collapsible"]],
  ["ship", "ship.log", "Flight Log", ["collapsed"]],

  // ── Ship › Bridge (ShipScreen) ────────────────────────────────────────────
  ["bridge", "bridge.beacons", "Navigation Beacons", ["collapsible"]],
  ["bridge", "bridge.ordnance", "Ordnance", ["collapsible"]],
  ["bridge", "bridge.limpets", "Limpet Trackers", ["collapsible"]],
  ["bridge", "bridge.cloak", "Ship Cloak", ["collapsible"]],
  // bridge.scanners RETIRED (E11 leg 4): scans run from the chart's SectorDetail.

  // ── Ship › Missions (MissionsTab) ─────────────────────────────────────────
  ["missions", "missions.streak", "Missions header · Daily Streak", ["pinned", "collapsible"]], // the tab's header
  ["missions", "missions.events", "Events", ["collapsible"]],
  ["missions", "missions.goals", "Season Goals", ["collapsible"]],
  ["missions", "missions.epic", "Epic Commissions", ["collapsible"]],

  // ── Comms (Galaxy · Corp · Hails · Leaderboards) ──────────────────────────
  ["comms", "comms.composer", "Galaxy · Composer", ["pinned"]], // the free post box
  ["comms", "comms.highlights", "Galaxy · Your Recent Highlights", ["collapsible"]],
  ["comms", "comms.feed", "Galaxy · Feed", ["pinned"]], // the channel itself
  ["comms", "comms.leaderboards", "Leaderboards", ["pinned"]], // the channel itself
  ["comms", "comms.pastSeason", "Leaderboards · Past Season Results", ["collapsed"]],
  ["comms", "corps.invites", "Corp · Invitations", ["locked", "collapsible"]], // the way INTO a corp
  ["comms", "corps.browse", "Corp · Browse Corporations", ["collapsible"]],
  ["comms", "corps.create", "Corp · Create Corporation", ["collapsed"]],
  ["comms", "corps.requests", "Corp · Join Requests", ["collapsible"]],
  ["comms", "corps.members", "Corp · Members", ["collapsible"]],
  ["comms", "corps.planets", "Corp · Planets", ["collapsible"]],
  ["comms", "corps.banking", "Corp · Banking", ["collapsible"]],
  ["comms", "corps.ledger", "Corp · Ledger", ["collapsed"]],
  ["comms", "corps.info", "Corp · Info", ["collapsible"]],
  ["comms", "corps.banner", "Corp · Banner", ["collapsible"]],
  ["comms", "corps.manage", "Corp · Manage", ["collapsible"]],
  ["comms", "corps.leave", "Corp · Membership (leave)", ["locked", "collapsible"]], // the way OUT of a corp

  // ── Captain (CaptainScreen) ───────────────────────────────────────────────
  ["captain", "captain.stats", "Stats", ["collapsible"]],
  ["captain", "captain.trophies", "Trophy Case", ["collapsible"]],
  ["captain", "captain.ladder", "Unlock Ladder", ["collapsed"]],
  ["captain", "captain.mail", "Mail", ["locked", "collapsible"]], // operator mail lands here

  // ── Settings (SettingsScreenV2) ───────────────────────────────────────────
  ["settings", "settings.season", "Season", ["pinned"]], // join / leave a season
  ["settings", "settings.profile", "Profile", ["locked"]],
  ["settings", "settings.display", "Display", ["pinned"]], // hosts the layout editor + "Reset all panels"
  ["settings", "settings.help", "Help", []],
  ["settings", "settings.account", "Account", ["pinned"]], // sign out / delete account (compliance)
  ["settings", "settings.feedback", "Provide Feedback", []],
] as const satisfies ReadonlyArray<readonly [UiTab, string, string, ReadonlyArray<RowFlag>]>;

/** Every registered panel key — a closed union, so client code can't misspell one. */
export type PanelKey = (typeof ROWS)[number][1];

export interface PanelRegistryEntry {
  readonly key: PanelKey;
  readonly tab: UiTab;
  readonly title: string;
  /** Position within its tab's default order (0-based, contiguous per tab). */
  readonly defaultOrder: number;
  readonly hideable: boolean;
  readonly collapsible: boolean;
  readonly defaultCollapsed: boolean;
  /** Fixed at `defaultOrder` and never hideable. */
  readonly pinned: boolean;
}

export const PANEL_REGISTRY: ReadonlyArray<PanelRegistryEntry> = (() => {
  const perTab: Partial<Record<UiTab, number>> = {};
  return ROWS.map(([tab, key, title, flags]) => {
    const defaultOrder = perTab[tab] ?? 0;
    perTab[tab] = defaultOrder + 1;
    const has = (f: RowFlag) => (flags as ReadonlyArray<RowFlag>).includes(f);
    const pinned = has("pinned");
    return {
      key,
      tab,
      title,
      defaultOrder,
      hideable: !pinned && !has("locked"),
      collapsible: has("collapsible") || has("collapsed"),
      defaultCollapsed: has("collapsed"),
      pinned,
    };
  });
})();

const BY_KEY: ReadonlyMap<string, PanelRegistryEntry> = new Map(PANEL_REGISTRY.map((e) => [e.key, e]));
const BY_TAB: ReadonlyMap<UiTab, ReadonlyArray<PanelRegistryEntry>> = new Map(
  UI_TABS.map((tab) => [tab, PANEL_REGISTRY.filter((e) => e.tab === tab).sort((a, b) => a.defaultOrder - b.defaultOrder)])
);

/** The registry entry for a key, or undefined for anything the registry doesn't know. */
export function panelEntry(key: string): PanelRegistryEntry | undefined {
  return BY_KEY.get(key);
}

/** A tab's panels in default order. */
export function panelsForTab(tab: UiTab): ReadonlyArray<PanelRegistryEntry> {
  return BY_TAB.get(tab) ?? [];
}

export function isUiTab(value: unknown): value is UiTab {
  return typeof value === "string" && (UI_TABS as ReadonlyArray<string>).includes(value);
}

// ── Schema ──────────────────────────────────────────────────────────────────

/** Sane caps: no tab has anywhere near 64 panels, and no key is near 64 chars. */
export const UI_LAYOUT_MAX_KEYS_PER_LIST = 64;
export const UI_LAYOUT_MAX_KEY_CHARS = 64;

const keyList = z.array(z.string().min(1).max(UI_LAYOUT_MAX_KEY_CHARS)).max(UI_LAYOUT_MAX_KEYS_PER_LIST);

export const uiTabLayoutSchema = z.object({
  order: keyList.optional(),
  hidden: keyList.optional(),
  collapsed: keyList.optional(),
});
export type UiTabLayout = z.infer<typeof uiTabLayoutSchema>;

const tabsShape = Object.fromEntries(UI_TABS.map((tab) => [tab, uiTabLayoutSchema.optional()])) as {
  [K in UiTab]: z.ZodOptional<typeof uiTabLayoutSchema>;
};

/**
 * The wire + column shape. `tabs` is a z.object, so an unknown tab key is
 * STRIPPED (lenient) rather than rejected; unknown PANEL keys inside a list
 * pass the schema and are dropped by `normalizeUiLayout`.
 */
export const uiLayoutSchema = z.object({
  v: z.literal(UI_LAYOUT_VERSION),
  tabs: z.object(tabsShape),
});
export type UiLayout = z.infer<typeof uiLayoutSchema>;

/** The default: nothing customized. Fresh object each call — callers may mutate. */
export function emptyUiLayout(): UiLayout {
  return { v: UI_LAYOUT_VERSION, tabs: {} };
}

// ── Normalizer ──────────────────────────────────────────────────────────────

function sameList(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

/** De-duplicated, registry-known keys of THIS tab, in the order given. */
function knownKeys(tab: UiTab, list: ReadonlyArray<string> | undefined): string[] {
  const out: string[] = [];
  for (const key of list ?? []) {
    const entry = BY_KEY.get(key);
    if (entry && entry.tab === tab && !out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * The tab's full permutation from a player's (possibly partial, possibly
 * stale) order: unknown keys dropped, missing keys appended in default
 * order, pinned keys forced back to their default slots.
 */
function completeOrder(tab: UiTab, requested: ReadonlyArray<string> | undefined): string[] {
  const panels = panelsForTab(tab);
  const defaults = panels.map((p) => p.key);
  const given = knownKeys(tab, requested);
  const movable = [...given, ...defaults.filter((k) => !given.includes(k))].filter((k) => !BY_KEY.get(k)!.pinned);
  const out: string[] = new Array(defaults.length);
  for (const p of panels) if (p.pinned) out[p.defaultOrder] = p.key;
  let next = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i] === undefined) out[i] = movable[next++]!;
  }
  return out;
}

function normalizeTab(tab: UiTab, raw: UiTabLayout): UiTabLayout | null {
  const panels = panelsForTab(tab);
  const defaults = panels.map((p) => p.key);
  const out: UiTabLayout = {};

  const order = completeOrder(tab, raw.order);
  if (!sameList(order, defaults)) out.order = order;

  // Canonical form for the two sets is default order — it makes the record
  // comparable byte-for-byte and the normalizer idempotent.
  const hiddenSet = new Set(knownKeys(tab, raw.hidden).filter((k) => BY_KEY.get(k)!.hideable));
  const hidden = defaults.filter((k) => hiddenSet.has(k));
  if (hidden.length > 0) out.hidden = hidden;

  if (raw.collapsed !== undefined) {
    const collapsedSet = new Set(knownKeys(tab, raw.collapsed).filter((k) => BY_KEY.get(k)!.collapsible));
    const collapsed = defaults.filter((k) => collapsedSet.has(k));
    const defaultCollapsed = panels.filter((p) => p.defaultCollapsed).map((p) => p.key);
    if (!sameList(collapsed, defaultCollapsed)) out.collapsed = collapsed;
  }

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Lenient parse + canonicalization. Pure. Idempotent. Never throws.
 *
 *   garbage / wrong version        → `{ v: 1, tabs: {} }`
 *   unknown tab                    → dropped
 *   unknown panel key              → dropped
 *   non-hideable key in `hidden`   → dropped
 *   non-collapsible in `collapsed` → dropped
 *   `order`                        → completed to a permutation (see completeOrder)
 *   field equal to its default     → omitted; empty tab → dropped
 */
export function normalizeUiLayout(input: unknown): UiLayout {
  const parsed = uiLayoutSchema.safeParse(input);
  if (!parsed.success) return emptyUiLayout();
  const tabs: UiLayout["tabs"] = {};
  for (const tab of UI_TABS) {
    const raw = parsed.data.tabs[tab];
    if (!raw) continue;
    const normalized = normalizeTab(tab, raw);
    if (normalized) tabs[tab] = normalized;
  }
  return { v: UI_LAYOUT_VERSION, tabs };
}

// ── Resolver (what the client renders) ──────────────────────────────────────

export interface ResolvedTabLayout {
  /** The panels to render, in order — hidden ones already filtered out. */
  visible: PanelKey[];
  /** The panels that start folded. Only ever contains collapsible keys. */
  collapsed: Set<PanelKey>;
}

/**
 * A tab's render plan from a layout. Tolerates a raw / stale record by
 * normalizing first, so callers may hand it whatever they cached.
 */
export function resolveTabLayout(layout: UiLayout | unknown, tab: UiTab): ResolvedTabLayout {
  const normalized = normalizeUiLayout(layout);
  const entry = normalized.tabs[tab];
  const panels = panelsForTab(tab);
  const order = (entry?.order ?? panels.map((p) => p.key)) as PanelKey[];
  const hidden = new Set(entry?.hidden ?? []);
  const collapsed = new Set<PanelKey>(
    (entry?.collapsed ?? panels.filter((p) => p.defaultCollapsed).map((p) => p.key)) as PanelKey[]
  );
  return { visible: order.filter((k) => !hidden.has(k)), collapsed };
}
