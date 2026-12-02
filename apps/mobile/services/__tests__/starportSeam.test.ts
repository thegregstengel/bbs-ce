/**
 * The wire that feeds the merged Station Directory.
 *
 * The starport screen had no idea what the port row actually operates — its
 * floor plan was hardcoded — so the catalog service cards could only live on
 * the separate Nav "Port" tab, which is how one stardock ended up rendered as
 * two buildings. `getStarportScreenData` now carries the row's catalog
 * `services` through, and the directory is built from THAT.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const portMock = vi.fn();
const shipyardMock = vi.fn();
const meMock = vi.fn();

vi.mock("../backend", () => ({
  isPg: () => true,
  trpc: {
    screens: { port: { query: (...a: unknown[]) => portMock(...a) } },
    ship: { shipyard: { query: (...a: unknown[]) => shipyardMock(...a) } },
    player: { me: { query: (...a: unknown[]) => meMock(...a) } },
  },
}));

vi.mock("../../config/firebase", () => ({ auth: { currentUser: null } }));

import { getStarportScreenData } from "../screenData";
import { buildStarportDirectory } from "../portDirectory";

const STARDOCK_SERVICES = ["trading", "banking", "shipyard", "tavern", "repair", "recruitment", "defense", "supplies"];

beforeEach(() => {
  vi.clearAllMocks();
  shipyardMock.mockResolvedValue({ hulls: [] });
  meMock.mockResolvedValue({ enrollment: { ship: { id: "s1", name: "Rustbucket" } } });
});

describe("getStarportScreenData", () => {
  it("carries the port row's catalog services to the directory", async () => {
    portMock.mockResolvedValue({
      ports: [{ id: "p0", name: "Sol Stardock", archetype: "stardock", services: STARDOCK_SERVICES }],
    });

    const res = await getStarportScreenData({ starportId: "p0" });

    expect(res.ok).toBe(true);
    expect(res.data.starportInfo.services).toEqual(STARDOCK_SERVICES);
    expect(res.data.starportInfo.archetype).toBe("stardock");

    // The whole point: the trading floor is reachable from the ONE surface.
    const dir = buildStarportDirectory({
      archetype: res.data.starportInfo.archetype,
      services: res.data.starportInfo.services,
      faction: res.data.starportInfo.faction,
    });
    expect(dir.map((e) => e.name)).toContain("Trading Floor");
  });

  it("degrades to an empty service list rather than throwing on an old payload", async () => {
    portMock.mockResolvedValue({ ports: [{ id: "p0", name: "Sol Stardock", archetype: "stardock" }] });

    const res = await getStarportScreenData({ starportId: "p0" });

    expect(res.ok).toBe(true);
    expect(res.data.starportInfo.services).toEqual([]);
    // The starport-only rooms still open — a missing `services` array must not
    // strand the player with a blank directory.
    const dir = buildStarportDirectory({ archetype: "stardock", services: res.data.starportInfo.services });
    expect(dir.some((e) => e.place === "bountyBoard")).toBe(true);
  });

  it("signs the Merchant Exchange neutral end-to-end — no Federation branding, no registry", async () => {
    portMock.mockResolvedValue({
      ports: [
        {
          id: "px",
          name: "Meridian Exchange",
          archetype: "merchant_exchange",
          services: ["trading", "banking", "shipyard", "upgrade", "repair", "recruitment", "supplies", "defense", "priceboard"],
        },
      ],
    });

    const res = await getStarportScreenData({ starportId: "px" });

    expect(res.data.starportInfo.faction).toBe("neutral");
    const names = buildStarportDirectory({
      archetype: res.data.starportInfo.archetype,
      services: res.data.starportInfo.services,
      faction: res.data.starportInfo.faction,
    }).map((e) => e.name);

    expect(names).toContain("Trading Floor");
    expect(names).toContain("Open Market Ship Brokerage");
    expect(names.join()).not.toMatch(/Federation|Vanguard|Registry/);
  });
});
