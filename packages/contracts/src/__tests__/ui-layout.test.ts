/**
 * ui-layout — registry invariants + the normalizer / resolver contract
 * (3.0 E7, #513). Pure functions over the one registry; no I/O.
 */
import { describe, expect, it } from "vitest";
import {
  PANEL_REGISTRY,
  UI_LAYOUT_VERSION,
  UI_TABS,
  UI_TAB_TITLES,
  emptyUiLayout,
  normalizeUiLayout,
  panelEntry,
  panelsForTab,
  resolveTabLayout,
  uiLayoutSchema,
  type UiLayout,
} from "../ui-layout.js";

const EMPTY: UiLayout = { v: 1, tabs: {} };

describe("PANEL_REGISTRY invariants", () => {
  it("keys are unique", () => {
    const keys = PANEL_REGISTRY.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("every entry belongs to a known tab, and every tab has at least one panel and a title", () => {
    for (const e of PANEL_REGISTRY) expect(UI_TABS).toContain(e.tab);
    for (const tab of UI_TABS) {
      expect(panelsForTab(tab).length).toBeGreaterThan(0);
      expect(UI_TAB_TITLES[tab]).toBeTruthy();
    }
  });

  it("each tab's defaultOrder is a contiguous permutation 0..n-1", () => {
    for (const tab of UI_TABS) {
      const orders = panelsForTab(tab).map((e) => e.defaultOrder);
      expect(orders).toEqual(orders.map((_, i) => i));
    }
  });

  it("pinned ⇒ not hideable; defaultCollapsed ⇒ collapsible", () => {
    for (const e of PANEL_REGISTRY) {
      if (e.pinned) expect(e.hideable).toBe(false);
      if (e.defaultCollapsed) expect(e.collapsible).toBe(true);
    }
  });

  it("keys fit the schema caps and name their tab's surface", () => {
    for (const e of PANEL_REGISTRY) {
      expect(e.key.length).toBeLessThanOrEqual(64);
      expect(e.key).toMatch(/^[a-z][a-zA-Z0-9.-]*$/);
    }
    for (const tab of UI_TABS) expect(panelsForTab(tab).length).toBeLessThanOrEqual(64);
  });

  it("panelEntry finds registered keys and nothing else", () => {
    expect(panelEntry("nav.sector")?.pinned).toBe(true);
    expect(panelEntry("ship.log")?.defaultCollapsed).toBe(true);
    expect(panelEntry("not.a.panel")).toBeUndefined();
  });

  it("the safety-critical units are pinned", () => {
    // nav.contacts / nav.move are hideable via Customize (Discord #suggestions).
    for (const key of ["nav.sector", "nav.dock", "planet.ownership", "settings.account", "settings.display"]) {
      expect(panelEntry(key)?.pinned, key).toBe(true);
    }
    expect(panelEntry("nav.contacts")?.hideable).toBe(true);
    expect(panelEntry("nav.move")?.hideable).toBe(true);
  });
});

describe("normalizeUiLayout", () => {
  it("garbage → the empty record (never throws)", () => {
    for (const input of [undefined, null, 42, "x", [], {}, { v: 2, tabs: {} }, { v: 1 }, { v: 1, tabs: [] }, { v: 1, tabs: { nav: { order: [1] } } }]) {
      expect(normalizeUiLayout(input)).toEqual(EMPTY);
    }
  });

  it("the default layout normalizes to exactly { v: 1, tabs: {} }", () => {
    expect(normalizeUiLayout(EMPTY)).toEqual(EMPTY);
    expect(normalizeUiLayout(emptyUiLayout())).toEqual(EMPTY);
    // Explicit defaults are the same as nothing.
    const nav = panelsForTab("nav");
    expect(
      normalizeUiLayout({
        v: 1,
        tabs: {
          nav: { order: nav.map((p) => p.key), hidden: [], collapsed: nav.filter((p) => p.defaultCollapsed).map((p) => p.key) },
          ship: {},
        },
      })
    ).toEqual(EMPTY);
    expect(emptyUiLayout()).not.toBe(emptyUiLayout());
  });

  it("drops unknown tabs and unknown keys", () => {
    const out = normalizeUiLayout({
      v: 1,
      tabs: { bogus: { hidden: ["nav.beacons"] }, nav: { hidden: ["nav.beacons", "nope", "ship.hold"], order: ["ghost"] } },
    });
    expect(out).toEqual({ v: 1, tabs: { nav: { hidden: ["nav.beacons"] } } });
  });

  it("a pinned or locked key can't be hidden", () => {
    const out = normalizeUiLayout({
      v: 1,
      tabs: { nav: { hidden: ["nav.sector", "nav.move", "nav.warp", "nav.captainsLog"] } },
    });
    // nav.move is hideable; sector (pinned) and warp (locked) are not.
    expect(out.tabs.nav?.hidden).toEqual(["nav.move", "nav.captainsLog"]);
  });

  it("E11 leg 4: the retired STARNAV rows (nav.recent, bridge.scanners) normalize away from stored layouts", () => {
    expect(panelEntry("nav.recent")).toBeUndefined();
    expect(panelEntry("bridge.scanners")).toBeUndefined();
    const stored = {
      v: 1,
      tabs: {
        nav: { order: ["nav.recent", "nav.beacons"], hidden: ["nav.recent"], collapsed: ["nav.recent"] },
        bridge: { hidden: ["bridge.scanners", "bridge.cloak"], collapsed: ["bridge.scanners"] },
      },
    };
    const out = normalizeUiLayout(stored);
    expect(JSON.stringify(out)).not.toMatch(/nav\.recent|bridge\.scanners/);
    expect(out.tabs.bridge?.hidden).toEqual(["bridge.cloak"]);
    expect(uiLayoutSchema.safeParse(out).success).toBe(true);
  });

  it("a non-collapsible key can't be collapsed; `collapsed` is the complete set", () => {
    // nav.sector is pinned/non-collapsible.
    const out = normalizeUiLayout({ v: 1, tabs: { nav: { collapsed: ["nav.sector", "nav.beacons"] } } });
    expect(out.tabs.nav?.collapsed).toEqual(["nav.beacons"]);
    // Unfolding a tab's default-collapsed panels is expressible: an empty set
    // (ship.log is the Stats tab's one folded-by-default panel).
    const open = normalizeUiLayout({ v: 1, tabs: { ship: { collapsed: [] } } });
    expect(open.tabs.ship?.collapsed).toEqual([]);
    // A tab with no default-collapsed panels: [] IS the default → omitted.
    expect(panelsForTab("bridge").some((p) => p.defaultCollapsed)).toBe(false);
    expect(panelsForTab("nav").some((p) => p.defaultCollapsed)).toBe(false);
    expect(normalizeUiLayout({ v: 1, tabs: { bridge: { collapsed: [] }, nav: { collapsed: [] } } })).toEqual(EMPTY);
  });

  it("completes a partial order: unknown dropped, missing appended in default order", () => {
    const out = normalizeUiLayout({ v: 1, tabs: { ship: { order: ["ship.log", "zzz", "ship.hold"] } } });
    expect(out.tabs.ship?.order).toEqual(["ship.log", "ship.hold", "ship.ship", "ship.combat", "ship.standing", "ship.holdings"]);
  });

  it("pinned panels stay at their default slot", () => {
    // nav.sector is the only pinned Nav panel (slot 3). contacts/move reorder freely.
    const nav = panelsForTab("nav").map((p) => p.key);
    // Put contacts last among movables — sector still snaps to slot 3.
    const attempt = [
      "nav.whatNow",
      "nav.firstTrade",
      "nav.onboarding",
      "nav.starnav",
      "nav.move",
      "nav.warp",
      "nav.wormholes",
      "nav.beacons",
      "nav.captainsLog",
      "nav.contacts",
      "nav.sector",
    ];
    const out = normalizeUiLayout({ v: 1, tabs: { nav: { order: attempt } } });
    const order = out.tabs.nav?.order ?? nav;
    expect(order[3]).toBe("nav.sector");
    expect(order.filter((k) => !panelEntry(k)!.pinned)).toEqual([
      "nav.whatNow",
      "nav.firstTrade",
      "nav.onboarding",
      "nav.starnav",
      "nav.move",
      "nav.warp",
      "nav.wormholes",
      "nav.beacons",
      "nav.captainsLog",
      "nav.contacts",
    ]);
  });

  it("an order equal to the default is omitted, even when given in full", () => {
    const nav = panelsForTab("nav").map((p) => p.key);
    expect(normalizeUiLayout({ v: 1, tabs: { nav: { order: nav } } })).toEqual(EMPTY);
    // Reversing a tab's movable keys sticks.
    const out = normalizeUiLayout({ v: 1, tabs: { captain: { order: [...panelsForTab("captain").map((p) => p.key)].reverse() } } });
    expect(out.tabs.captain?.order).toEqual(["captain.mail", "captain.ladder", "captain.trophies", "captain.stats"]);
  });

  it("is idempotent", () => {
    const messy = {
      v: 1,
      tabs: {
        nav: { order: ["nav.beacons", "nav.sector", "bogus"], hidden: ["nav.beacons", "nav.beacons", "nav.sector"], collapsed: ["nav.beacons"] },
        comms: { hidden: ["comms.highlights"] },
        settings: { collapsed: ["settings.help"] },
      },
    };
    const once = normalizeUiLayout(messy);
    expect(normalizeUiLayout(once)).toEqual(once);
    expect(uiLayoutSchema.safeParse(once).success).toBe(true);
    expect(once.tabs.settings).toBeUndefined(); // nothing survived → tab dropped
  });

  it("de-duplicates and canonicalizes `hidden` into default order", () => {
    const out = normalizeUiLayout({ v: 1, tabs: { bridge: { hidden: ["bridge.cloak", "bridge.beacons", "bridge.cloak"] } } });
    expect(out.tabs.bridge?.hidden).toEqual(["bridge.beacons", "bridge.cloak"]);
  });

  it("enforces the list caps at the schema", () => {
    const tooMany = { v: 1, tabs: { nav: { hidden: Array.from({ length: 65 }, (_, i) => `k${i}`) } } };
    expect(uiLayoutSchema.safeParse(tooMany).success).toBe(false);
    expect(normalizeUiLayout(tooMany)).toEqual(EMPTY);
    const tooLong = { v: 1, tabs: { nav: { hidden: ["x".repeat(65)] } } };
    expect(uiLayoutSchema.safeParse(tooLong).success).toBe(false);
  });

  it("reset-a-tab = delete the tab key; reset-all = the empty record", () => {
    const custom = normalizeUiLayout({ v: 1, tabs: { nav: { hidden: ["nav.beacons"] }, ship: { hidden: ["ship.log"] } } });
    const { nav: _nav, ...rest } = custom.tabs;
    expect(normalizeUiLayout({ v: UI_LAYOUT_VERSION, tabs: rest })).toEqual({ v: 1, tabs: { ship: { hidden: ["ship.log"] } } });
    expect(normalizeUiLayout({ v: UI_LAYOUT_VERSION, tabs: {} })).toEqual(EMPTY);
  });
});

describe("resolveTabLayout", () => {
  it("defaults: every panel visible in default order, default-collapsed set", () => {
    const r = resolveTabLayout(EMPTY, "nav");
    expect(r.visible).toEqual(panelsForTab("nav").map((p) => p.key));
    expect([...r.collapsed]).toEqual([]);
    expect([...resolveTabLayout(EMPTY, "ship").collapsed]).toEqual(["ship.log"]);
  });

  it("applies order, filters hidden, honours the collapsed set", () => {
    const layout = normalizeUiLayout({
      v: 1,
      tabs: { ship: { order: ["ship.log", "ship.hold"], hidden: ["ship.hold"], collapsed: ["ship.combat"] } },
    });
    const r = resolveTabLayout(layout, "ship");
    expect(r.visible).toEqual(["ship.log", "ship.ship", "ship.combat", "ship.standing", "ship.holdings"]);
    expect(r.collapsed).toEqual(new Set(["ship.combat"])); // ship.log's default fold was replaced
  });

  it("tolerates a raw or broken record (renders the defaults)", () => {
    expect(resolveTabLayout("garbage", "settings").visible).toEqual(panelsForTab("settings").map((p) => p.key));
    const r = resolveTabLayout({ v: 1, tabs: { planet: { hidden: ["planet.ownership", "planet.admin"] } } }, "planet");
    expect(r.visible).toContain("planet.ownership");
    expect(r.visible).not.toContain("planet.admin");
  });
});
