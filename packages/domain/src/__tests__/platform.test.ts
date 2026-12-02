/**
 * Platform safety rails — the fail-open contract, pinned.
 *
 * These two normalizers are the last line between a config typo and an
 * outage. Every case below is a value somebody could plausibly paste into
 * the console or leave behind from an older shape, and the assertion is
 * always the same: it degrades to "off / inert", never to "walled off".
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLIENT_GATE_CONFIG,
  DEFAULT_MAINTENANCE_CONFIG,
  MAINTENANCE_MESSAGE_MAX,
  normalizeClientGate,
  normalizeMaintenanceConfig,
  parseSemver,
  validateClientGateConfig,
  validateMaintenanceConfig,
} from "../platform.js";

describe("maintenance config", () => {
  it("ships OFF with a message already written", () => {
    expect(DEFAULT_MAINTENANCE_CONFIG.enabled).toBe(false);
    expect(DEFAULT_MAINTENANCE_CONFIG.allowAdmins).toBe(true);
    expect(DEFAULT_MAINTENANCE_CONFIG.message.length).toBeGreaterThan(0);
    expect(validateMaintenanceConfig(DEFAULT_MAINTENANCE_CONFIG)).toEqual([]);
  });

  it("raises the wall ONLY for a literal true", () => {
    expect(normalizeMaintenanceConfig({ enabled: true, message: "brb", allowAdmins: true }).enabled).toBe(true);
    // Every near-miss a hand-edited row can produce.
    for (const enabled of ["true", 1, "yes", {}, [], null, undefined]) {
      expect(normalizeMaintenanceConfig({ enabled, message: "brb" }).enabled).toBe(false);
    }
  });

  it("degrades garbage to the safe defaults instead of throwing", () => {
    expect(normalizeMaintenanceConfig(null)).toEqual(DEFAULT_MAINTENANCE_CONFIG);
    expect(normalizeMaintenanceConfig("maintenance")).toEqual(DEFAULT_MAINTENANCE_CONFIG);
    expect(normalizeMaintenanceConfig(42)).toEqual(DEFAULT_MAINTENANCE_CONFIG);
    // A non-string message still yields a renderable sentence.
    expect(normalizeMaintenanceConfig({ enabled: true, message: 7 }).message).toBe(DEFAULT_MAINTENANCE_CONFIG.message);
    expect(normalizeMaintenanceConfig({ enabled: true, message: "   " }).message).toBe(DEFAULT_MAINTENANCE_CONFIG.message);
  });

  it("keeps admins in unless explicitly locked out, and caps the message", () => {
    expect(normalizeMaintenanceConfig({ enabled: true, message: "x" }).allowAdmins).toBe(true);
    expect(normalizeMaintenanceConfig({ enabled: true, message: "x", allowAdmins: false }).allowAdmins).toBe(false);
    const long = "z".repeat(MAINTENANCE_MESSAGE_MAX + 200);
    expect(normalizeMaintenanceConfig({ enabled: true, message: long }).message.length).toBe(MAINTENANCE_MESSAGE_MAX);
  });

  it("validates what the console is allowed to store", () => {
    expect(validateMaintenanceConfig({ enabled: true, message: "", allowAdmins: true })).not.toEqual([]);
    expect(validateMaintenanceConfig({ enabled: "on", message: "x", allowAdmins: true } as never)).not.toEqual([]);
  });
});

describe("client version gate", () => {
  it("SHIPS INERT — the default gates nobody", () => {
    expect(DEFAULT_CLIENT_GATE_CONFIG.minVersion).toBe("0.0.0");
    expect(DEFAULT_CLIENT_GATE_CONFIG.minVersionCode).toBe(0);
    expect(validateClientGateConfig(DEFAULT_CLIENT_GATE_CONFIG)).toEqual([]);
  });

  it("parses the version shapes Expo actually emits, and rejects the rest", () => {
    expect(parseSemver("2.0.13")).toEqual([2, 0, 13]);
    expect(parseSemver("2.1")).toEqual([2, 1, 0]);
    expect(parseSemver("3")).toEqual([3, 0, 0]);
    for (const bad of ["v2.0.1", "2.0.1-beta", "2..1", "", "banana", "1.2.3.4", null, 2, {}]) {
      expect(parseSemver(bad)).toBeNull();
    }
  });

  it("FAILS OPEN: an unparseable threshold becomes the inert one", () => {
    expect(normalizeClientGate({ minVersion: "banana", minVersionCode: "lots" }).minVersion).toBe("0.0.0");
    expect(normalizeClientGate({ minVersion: "banana", minVersionCode: "lots" }).minVersionCode).toBe(0);
    expect(normalizeClientGate(null)).toEqual(DEFAULT_CLIENT_GATE_CONFIG);
    expect(normalizeClientGate("2.0.0")).toEqual(DEFAULT_CLIENT_GATE_CONFIG);
    expect(normalizeClientGate({ minVersionCode: -5 }).minVersionCode).toBe(0);
  });

  it("canonicalizes a short version so the client never has to guess", () => {
    expect(normalizeClientGate({ minVersion: "2.1" }).minVersion).toBe("2.1.0");
  });

  it("tells an operator their version string is wrong rather than silently ignoring it", () => {
    expect(validateClientGateConfig({ minVersion: "v2.5", minVersionCode: 0, updateMessage: "" })).not.toEqual([]);
    expect(validateClientGateConfig({ minVersion: "2.5.0", minVersionCode: -1, updateMessage: "" })).not.toEqual([]);
    expect(validateClientGateConfig({ minVersion: "2.5.0", minVersionCode: 3, updateMessage: "" })).toEqual([]);
  });
});
