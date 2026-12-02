import { describe, expect, it } from "vitest";
import { cargoVolumeOf, maxWithdrawable, shipCargoCapacityOf, volumePerUnitOf } from "../planetCargo";

/** What screens.ship.cargoVolumes carries for the default market catalog. */
const VOLUMES = { fuel: 1, organics: 1, equipment: 2 };

describe("shipCargoCapacityOf — effective holds, never bare stats.holds", () => {
  it("prefers the server's effective cargoCapacity over the raw holds column", () => {
    // Golden Ledger + cargo_compressors: 360 stored holds, 504 effective.
    expect(shipCargoCapacityOf({ cargoCapacity: 504, stats: { holds: 360 } })).toBe(504);
  });

  it("falls back to stats.holds only when the wire field is missing", () => {
    expect(shipCargoCapacityOf({ stats: { holds: 20 } })).toBe(20);
    expect(shipCargoCapacityOf({ cargoCapacity: 0, stats: { holds: 20 } })).toBe(20);
    expect(shipCargoCapacityOf(null)).toBe(0);
  });
});

describe("volumePerUnitOf — the server map, never a client table", () => {
  it("reads the wire map", () => {
    expect(volumePerUnitOf(VOLUMES, "equipment")).toBe(2);
    expect(volumePerUnitOf(VOLUMES, "fuel")).toBe(1);
  });

  it("follows the galaxy's config rather than assuming equipment is 2", () => {
    expect(volumePerUnitOf({ fuel: 1, organics: 1, equipment: 3 }, "equipment")).toBe(3);
  });

  it("unknown keys and a missing map read as 1 — the server's own fallback", () => {
    expect(volumePerUnitOf(VOLUMES, "unobtainium")).toBe(1);
    expect(volumePerUnitOf(null, "equipment")).toBe(1);
    expect(volumePerUnitOf(undefined, "equipment")).toBe(1);
  });
});

describe("maxWithdrawable", () => {
  it("fills every EFFECTIVE hold past the bare-holds ceiling", () => {
    expect(maxWithdrawable({ commodity: "fuel", stored: 1_000, capacity: 504, used: 0, volumes: VOLUMES })).toBe(504);
    expect(maxWithdrawable({ commodity: "fuel", stored: 1_000, capacity: 504, used: 360, volumes: VOLUMES })).toBe(144);
  });

  it("is capped by what the planet actually stores", () => {
    expect(maxWithdrawable({ commodity: "organics", stored: 30, capacity: 504, used: 0, volumes: VOLUMES })).toBe(30);
  });

  it("equipment takes as many holds per unit as the server says", () => {
    expect(maxWithdrawable({ commodity: "equipment", stored: 1_000, capacity: 24, used: 3, volumes: VOLUMES })).toBe(10);
    expect(
      maxWithdrawable({ commodity: "equipment", stored: 1_000, capacity: 24, used: 3, volumes: { ...VOLUMES, equipment: 3 } })
    ).toBe(7);
  });

  it("never goes negative on a full (or over-full) ship", () => {
    expect(maxWithdrawable({ commodity: "fuel", stored: 50, capacity: 20, used: 20, volumes: VOLUMES })).toBe(0);
    expect(maxWithdrawable({ commodity: "fuel", stored: 50, capacity: 20, used: 25, volumes: VOLUMES })).toBe(0);
  });
});

describe("cargoVolumeOf", () => {
  it("weighs each commodity by the server map", () => {
    expect(cargoVolumeOf({ fuel: 5, organics: 3, equipment: 4 }, VOLUMES)).toBe(16);
  });

  it("with no map every unit is one hold", () => {
    expect(cargoVolumeOf({ fuel: 5, organics: 3, equipment: 4 }, null)).toBe(12);
  });
});
