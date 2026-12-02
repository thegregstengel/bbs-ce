/**
 * Seam mapping tests for the v2.0.13 ordnance/nav wiring (gap items #4–#7).
 *
 * These pin the SHAPES the screens branch on. The tRPC client is mocked at
 * the seam boundary (services/backend) — nothing here talks to a backend.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const deployMock = vi.fn();
const attackMock = vi.fn();
const attackPreviewMock = vi.fn();
const listMock = vi.fn();
const headroomMock = vi.fn();
const catalogMock = vi.fn();
const mineMock = vi.fn();
const robMock = vi.fn();
const removeBeaconMock = vi.fn();
const buyMock = vi.fn();

vi.mock("../backend", () => ({
  isPg: () => true,
  trpc: {
    ordnance: {
      deploy: { mutate: (...a: unknown[]) => deployMock(...a) },
      attack: { mutate: (...a: unknown[]) => attackMock(...a) },
      attackPreview: { query: (...a: unknown[]) => attackPreviewMock(...a) },
      list: { query: (...a: unknown[]) => listMock(...a) },
      headroom: { query: (...a: unknown[]) => headroomMock(...a) },
    },
    items: {
      catalog: { query: (...a: unknown[]) => catalogMock(...a) },
      mine: { query: (...a: unknown[]) => mineMock(...a) },
      buy: { mutate: (...a: unknown[]) => buyMock(...a) },
    },
    tradingPosts: { rob: { mutate: (...a: unknown[]) => robMock(...a) } },
    navExtras: { removeBeacon: { mutate: (...a: unknown[]) => removeBeaconMock(...a) } },
  },
}));

import {
  deployablesGetDeployed,
  navDeployOrdnance,
  navRemoveBeacon,
  ordnanceAttack,
  ordnanceAttackPreview,
  ordnanceDeployKinds,
  starportGetSupplyCatalog,
  starportPurchaseEquipment,
  tradingPostRob,
} from "../actions";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("navDeployOrdnance (gap #5 — the seam hardcoded kind:'mines')", () => {
  it("forwards WHATEVER kind the caller picked", async () => {
    deployMock.mockResolvedValue({ deployed: 4, remaining: 1, player: { turns: 249 } });
    const res = await navDeployOrdnance({ kind: "turrets", quantity: 4 });
    expect(deployMock).toHaveBeenCalledWith({ kind: "turrets", quantity: 4 });
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ ok: true, data: { quantity: 4, remaining: 1, turnsRemaining: 249 } });
  });

  it("surfaces the server's SPECIFIC rejection, not a generic failure", async () => {
    deployMock.mockRejectedValue(new Error("Sector cap for Cloak Fields is 1"));
    const res = await navDeployOrdnance({ kind: "cloak_fields", quantity: 2 });
    expect(res.ok).toBe(false);
    expect(res.message).toBe("Sector cap for Cloak Fields is 1");
  });
});

describe("ordnanceDeployKinds", () => {
  it("builds the deployable roster from the catalog's ordnanceKind + the live hold", async () => {
    catalogMock.mockResolvedValue([
      { key: "proximity_mine", name: "Proximity Mine", price: 250, maxPerTxn: 50, requiresService: "supplies", ordnanceKind: "mines" },
      { key: "turret", name: "Turret", price: 3000, maxPerTxn: 8, requiresService: "supplies", ordnanceKind: "turrets" },
      { key: "limpet_tracker", name: "Limpet Tracker", price: 4000, maxPerTxn: 10, requiresService: "supplies", ordnanceKind: null },
    ]);
    mineMock.mockResolvedValue({ proximity_mine: 12 });
    headroomMock.mockResolvedValue({
      sectorNumber: 7,
      ownsPlanetInSector: true,
      kinds: [
        { kind: "mines", name: "Mines", sectorCap: 150, playerCap: 500, sectorDeployed: 20, playerDeployed: 40, remaining: 130 },
      ],
    });
    const res = await ordnanceDeployKinds();
    expect(res.ok).toBe(true);
    // Limpets are not ordnance — they must not show up as a deployable kind.
    // Deploy room is the SERVER's number (owned-planet bonus included) — never a mirrored cap.
    expect(res.data.kinds).toEqual([
      {
        kind: "mines", itemKey: "proximity_mine", name: "Proximity Mine", price: 250, maxPerTxn: 50, aboard: 12,
        room: { remaining: 130, sectorCap: 150, sectorDeployed: 20, playerCap: 500, playerDeployed: 40 },
      },
      { kind: "turrets", itemKey: "turret", name: "Turret", price: 3000, maxPerTxn: 8, aboard: 0, room: null },
    ]);
  });

  it("degrades to room: null when the headroom read fails (never guesses a cap)", async () => {
    catalogMock.mockResolvedValue([
      { key: "proximity_mine", name: "Proximity Mine", price: 250, maxPerTxn: 50, requiresService: "supplies", ordnanceKind: "mines" },
    ]);
    mineMock.mockResolvedValue({ proximity_mine: 3 });
    headroomMock.mockRejectedValue(new Error("boom"));
    const res = await ordnanceDeployKinds();
    expect(res.ok).toBe(true);
    expect(res.data.kinds[0].room).toBeNull();
  });
});

describe("deployablesGetDeployed", () => {
  it("keeps every kind (it used to filter to mines) and carries the kind through", async () => {
    listMock.mockResolvedValue([
      { sectorNumber: 4, kind: "mines", quantity: 20, ownerHandle: "Me", expiresAt: null },
      { sectorNumber: 4, kind: "turrets", quantity: 3, ownerHandle: "Me", expiresAt: null },
    ]);
    const res = await deployablesGetDeployed();
    expect(res.data.deployedSectors).toHaveLength(2);
    expect(res.data.deployedSectors.map((r: { kind: string }) => r.kind)).toEqual(["mines", "turrets"]);
    expect(res.data.deployedSectors[0]).toMatchObject({ sectorNum: "4", quantity: 20, mines: 20 });
  });
});

describe("ordnance attack (gap #4 — the procedure had zero callers)", () => {
  it("preview passes the server readout through untouched", async () => {
    const preview = {
      stacks: [{ kind: "turrets", name: "Turrets", quantity: 3 }],
      hostileUnits: 3,
      playerPower: 1500,
      ordnancePower: 42,
      winChance: 0.95,
      swing: 0.2,
      turnCost: 1,
      canAttack: true,
      blockedReason: null,
    };
    attackPreviewMock.mockResolvedValue(preview);
    const res = await ordnanceAttackPreview();
    expect(res.ok).toBe(true);
    expect(res.data).toEqual(preview);
  });

  it("reports the whole outcome — destroyed units, rolled odds, losses, destruction", async () => {
    attackMock.mockResolvedValue({
      won: false,
      destroyedUnits: 0,
      winChance: 0.31,
      shipDestroyed: true,
      losses: { fighters: 25, shields: 200, hullDamage: 300 },
      player: { turns: 100 },
    });
    const res = await ordnanceAttack();
    expect(res.data).toEqual({
      won: false,
      destroyedUnits: 0,
      winChance: 0.31,
      shipDestroyed: true,
      losses: { fighters: 25, shields: 200, hullDamage: 300 },
      turnsRemaining: 100,
    });
  });

  it("defaults losses when an old server omits them (never renders NaN)", async () => {
    attackMock.mockResolvedValue({ won: true, destroyedUnits: 5, winChance: 0.9, shipDestroyed: false, player: { turns: 9 } });
    const res = await ordnanceAttack();
    expect(res.data.losses).toEqual({ fighters: 0, shields: 0, hullDamage: 0 });
  });
});

describe("tradingPostRob (gap #6 — was notInNextGen, port-scoped)", () => {
  it("is PLANET-scoped now and reports the loot and the grudge bounty", async () => {
    robMock.mockResolvedValue({ loot: 5000, bounty: 1500, player: { credits: 20_000, alignment: -602 } });
    const res = await tradingPostRob({ planetId: "planet-uuid" });
    expect(robMock).toHaveBeenCalledWith({ planetId: "planet-uuid" });
    expect(res.data).toEqual({ loot: 5000, bounty: 1500, credits: 20_000, alignment: -602 });
  });

  it("surfaces the alignment gate verbatim", async () => {
    robMock.mockRejectedValue(new Error("You lack the reputation for stickups"));
    const res = await tradingPostRob({ planetId: "planet-uuid" });
    expect(res.ok).toBe(false);
    expect(res.message).toBe("You lack the reputation for stickups");
  });
});

describe("navRemoveBeacon (gap #7 — foreign destroy)", () => {
  it("distinguishes a free owner recall from a paid foreign destroy", async () => {
    removeBeaconMock.mockResolvedValue({ removed: true, destroyed: false, sectorNumber: 3, ownerHandle: "Me", player: { turns: 250 } });
    expect((await navRemoveBeacon({ beaconId: "b1" })).data).toMatchObject({ destroyed: false, turnsRemaining: 250 });

    removeBeaconMock.mockResolvedValue({ removed: true, destroyed: true, sectorNumber: 3, ownerHandle: "Rival", player: { turns: 249 } });
    expect((await navRemoveBeacon({ beaconId: "b2" })).data).toMatchObject({
      destroyed: true,
      ownerHandle: "Rival",
      turnsRemaining: 249,
    });
  });
});

describe("the Supply shelf", () => {
  it("returns EVERY supplies-service item, not three hand-named rows", async () => {
    catalogMock.mockResolvedValue([
      { key: "nav_beacon", name: "Navigation Beacon", price: 2500, maxPerTxn: 5, requiresService: "supplies", ordnanceKind: null },
      { key: "turret", name: "Turret", price: 3000, maxPerTxn: 8, requiresService: "supplies", ordnanceKind: "turrets" },
      { key: "ship_cloaking_device", name: "Ship Cloak", price: 2500, maxPerTxn: 5, requiresService: "blackmarket", ordnanceKind: null },
    ]);
    const res = await starportGetSupplyCatalog();
    expect(res.data.items.map((i: { key: string }) => i.key)).toEqual(["nav_beacon", "turret"]);
    expect(res.data.items[1]).toEqual({ key: "turret", name: "Turret", price: 3000, maxPerTxn: 8, ordnanceKind: "turrets" });
  });

  it("buys by catalog item key (the old three-entry alias table hid four kinds)", async () => {
    buyMock.mockResolvedValue({ cost: 12_000, player: { credits: 1 }, inventory: { turret: 4 } });
    await starportPurchaseEquipment({ equipmentType: "turret", quantity: 4 });
    expect(buyMock).toHaveBeenCalledWith({ key: "turret", quantity: 4 });
  });
});

