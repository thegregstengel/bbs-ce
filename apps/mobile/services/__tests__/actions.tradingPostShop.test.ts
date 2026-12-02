/**
 * Seam mapping tests for the trading-post STOREFRONT (shelf + buy).
 *
 * The storefront shipped on the backend in #207 and the client kept showing
 * an apology instead — so these pin the fields the shop screen actually
 * reads, including the two the wire only just started carrying
 * (`volumePerUnit`, and the ship-holds ride-along that sizes "Max").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const shelfMock = vi.fn();
const buyMock = vi.fn();
const shipMock = vi.fn();

vi.mock("../backend", () => ({
  isPg: () => true,
  trpc: {
    tradingPosts: {
      shelf: { query: (...a: unknown[]) => shelfMock(...a) },
      buy: { mutate: (...a: unknown[]) => buyMock(...a) },
    },
    screens: { ship: { query: (...a: unknown[]) => shipMock(...a) } },
  },
}));

import { tradingPostShelf, tradingPostBuy } from "../actions";

const SHELF = {
  postId: "post-1",
  planetId: "planet-1",
  planetName: "Vex III2",
  level: 3,
  ownerHandle: "Lucifer",
  mine: false,
  items: [
    { commodity: "equipment", units: 40, unitPrice: 117, localPortPrice: 128, volumePerUnit: 2 },
    { commodity: "fuel", units: 200, unitPrice: 92, localPortPrice: 100, volumePerUnit: 1 },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("tradingPostShelf", () => {
  it("carries the shelf AND the holds that size a Max", async () => {
    shelfMock.mockResolvedValue(SHELF);
    shipMock.mockResolvedValue({ cargoCapacity: 65, cargoUsed: 10 });

    const res = await tradingPostShelf({ planetId: "planet-1" });

    expect(shelfMock).toHaveBeenCalledWith({ planetId: "planet-1" });
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      postId: "post-1",
      planetName: "Vex III2",
      level: 3,
      ownerHandle: "Lucifer",
      mine: false,
      shipHolds: { max: 65, used: 10 },
    });
    // volumePerUnit is server-supplied — a client mirror of the market
    // catalog is exactly what this field exists to prevent.
    expect(res.data.items).toEqual([
      { commodity: "equipment", units: 40, unitPrice: 117, localPortPrice: 128, volumePerUnit: 2 },
      { commodity: "fuel", units: 200, unitPrice: 92, localPortPrice: 100, volumePerUnit: 1 },
    ]);
  });

  it("still serves the shelf when the holds lookup fails", async () => {
    shelfMock.mockResolvedValue(SHELF);
    shipMock.mockRejectedValue(new Error("nope"));

    const res = await tradingPostShelf({ planetId: "planet-1" });

    expect(res.ok).toBe(true);
    expect(res.data.shipHolds).toBeNull();
    expect(res.data.items).toHaveLength(2);
  });

  it("surfaces the locality rejection verbatim", async () => {
    shelfMock.mockRejectedValue(new Error("No such post nearby"));
    shipMock.mockResolvedValue({ cargoCapacity: 65, cargoUsed: 0 });

    const res = await tradingPostShelf({ planetId: "planet-1" });

    expect(res.ok).toBe(false);
    expect(res.message).toBe("No such post nearby");
  });
});

describe("tradingPostBuy", () => {
  it("reports the charged price, not a client estimate", async () => {
    buyMock.mockResolvedValue({
      player: { credits: 8160 },
      unitPrice: 92,
      units: 20,
      total: 1840,
      remainingStock: 180,
      planetName: "Vex III2",
    });

    const res = await tradingPostBuy({ planetId: "planet-1", commodity: "fuel", units: 20 });

    expect(buyMock).toHaveBeenCalledWith({ planetId: "planet-1", commodity: "fuel", units: 20 });
    expect(res.data).toEqual({
      unitPrice: 92,
      units: 20,
      total: 1840,
      remainingStock: 180,
      planetName: "Vex III2",
      credits: 8160,
    });
  });

  it("passes the owner's own-post rejection through", async () => {
    buyMock.mockRejectedValue(new Error("You own this post — collect the till instead"));

    const res = await tradingPostBuy({ planetId: "planet-1", commodity: "fuel", units: 5 });

    expect(res.ok).toBe(false);
    expect(res.message).toBe("You own this post — collect the till instead");
  });
});
