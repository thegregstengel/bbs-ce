/** Limpet tracker domain rules + the trimmed ordnance catalog (2026-07-14). */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DEPLOYABLE_DETECTION_LEVEL,
  DEFAULT_LIMPET_CONFIG,
  DEFAULT_ORDNANCE_CATALOG,
  canLatchLimpet,
  deployableDetectionLevel,
  limpetCapReached,
  limpetExpiresAt,
  pickLimpetLatches,
  validateLimpetConfig,
  validateOrdnanceCatalog,
  type LimpetConfig,
  type OrdnanceCatalog,
} from "../index.js";

describe("limpet config", () => {
  it("ships valid signed defaults (cap 10 / 48h / 10k sweep — the plant price is the items catalog's)", () => {
    expect(validateLimpetConfig(DEFAULT_LIMPET_CONFIG)).toEqual([]);
    expect(DEFAULT_LIMPET_CONFIG).toEqual({ maxPerPlayer: 10, attachedExpiryHours: 48, sweepCost: 10_000 });
  });

  it("still validates a stored row carrying the retired cost key", () => {
    expect(validateLimpetConfig({ ...DEFAULT_LIMPET_CONFIG, cost: 4_000 } as never)).toEqual([]);
  });

  it("rejects malformed configs", () => {
    const bad: LimpetConfig = { maxPerPlayer: 0, attachedExpiryHours: 0, sweepCost: 10.5 };
    const errors = validateLimpetConfig(bad);
    expect(errors).toHaveLength(3);
  });
});

describe("latch eligibility", () => {
  it("latches a plain hostile arrival", () => {
    expect(canLatchLimpet({ isOwner: false, shipCloaked: false, pvpImmune: false })).toBe(true);
  });

  it("never latches the owner's own ship", () => {
    expect(canLatchLimpet({ isOwner: true, shipCloaked: false, pvpImmune: false })).toBe(false);
  });

  it("cloaked ships have no presence to latch to", () => {
    expect(canLatchLimpet({ isOwner: false, shipCloaked: true, pvpImmune: false })).toBe(false);
  });

  it("PvP-immune players can't be latched", () => {
    expect(canLatchLimpet({ isOwner: false, shipCloaked: false, pvpImmune: true })).toBe(false);
  });

  // Corp-mates DO get latched (v1: deployables don't spare corp) — the
  // eligibility inputs deliberately have no corp field, so a corp-mate is
  // just a plain non-owner arrival.
});

describe("expiry + cap", () => {
  it("attached limpets expire config hours after latch", () => {
    const attachedAt = new Date("2026-07-14T00:00:00Z");
    expect(limpetExpiresAt(attachedAt, DEFAULT_LIMPET_CONFIG).toISOString()).toBe("2026-07-16T00:00:00.000Z");
  });

  it("cap counts planted + attached against maxPerPlayer", () => {
    expect(limpetCapReached(9, DEFAULT_LIMPET_CONFIG)).toBe(false);
    expect(limpetCapReached(10, DEFAULT_LIMPET_CONFIG)).toBe(true);
    expect(limpetCapReached(11, DEFAULT_LIMPET_CONFIG)).toBe(true);
  });
});

describe("pickLimpetLatches (#608 one per planter)", () => {
  const t = (id: string, owner: string, createdAt: string) => ({
    id,
    ownerPlayerId: owner,
    createdAt: new Date(createdAt),
  });

  it("keeps one latch per planter — oldest createdAt wins", () => {
    const picked = pickLimpetLatches(
      [
        t("b", "owner-a", "2026-07-14T02:00:00Z"),
        t("a", "owner-a", "2026-07-14T01:00:00Z"),
        t("c", "owner-b", "2026-07-14T03:00:00Z"),
      ],
      new Set()
    );
    expect(picked.map((r) => r.id).sort()).toEqual(["a", "c"]);
  });

  it("skips planters who already ride the target hull", () => {
    const picked = pickLimpetLatches(
      [t("a", "owner-a", "2026-07-14T01:00:00Z"), t("b", "owner-b", "2026-07-14T02:00:00Z")],
      new Set(["owner-a"])
    );
    expect(picked.map((r) => r.id)).toEqual(["b"]);
  });

  it("returns nothing when every planter is already attached", () => {
    expect(pickLimpetLatches([t("a", "owner-a", "2026-07-14T01:00:00Z")], new Set(["owner-a"]))).toEqual([]);
  });
});

describe("ordnance catalog (fighters removed)", () => {
  it("no longer carries sector fighters and still validates", () => {
    expect(validateOrdnanceCatalog(DEFAULT_ORDNANCE_CATALOG)).toEqual([]);
    expect(DEFAULT_ORDNANCE_CATALOG.types.map((t) => t.key)).toEqual([
      "mines",
      "sentry_drones",
      "turrets",
      "sensor_buoys",
      "cloak_fields",
    ]);
    expect(DEFAULT_ORDNANCE_CATALOG.types.filter((t) => t.entryTrigger).map((t) => t.key)).toEqual(["mines"]);
  });

  it("reads the StarNav detection knob, defaulting pre-knob configs to 2", () => {
    expect(deployableDetectionLevel(DEFAULT_ORDNANCE_CATALOG)).toBe(DEFAULT_DEPLOYABLE_DETECTION_LEVEL);
    const legacyShape = { ...DEFAULT_ORDNANCE_CATALOG } as OrdnanceCatalog;
    delete legacyShape.starnavDeployableDetectionLevel;
    expect(deployableDetectionLevel(legacyShape)).toBe(2);
    expect(validateOrdnanceCatalog(legacyShape)).toEqual([]); // pre-knob overrides keep loading
  });

  it("rejects a fractional or out-of-range detection level", () => {
    expect(validateOrdnanceCatalog({ ...DEFAULT_ORDNANCE_CATALOG, starnavDeployableDetectionLevel: 1.5 })).toHaveLength(1);
    expect(validateOrdnanceCatalog({ ...DEFAULT_ORDNANCE_CATALOG, starnavDeployableDetectionLevel: 11 })).toHaveLength(1);
  });
});
