/**
 * The #370/#371 ordnance payload pastes verbatim through the console's own
 * write validator, equals the shipped default, and the previous (2026-09-22)
 * stored shape — no mine knobs at all — still validates (never tighten a
 * load-time validator against a live row).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_ORDNANCE_CATALOG } from "@bbs/domain";
import { validateConfigForWrite } from "../util/configValidators.js";

const payload = (name: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../tools/config-payloads/${name}`, import.meta.url)), "utf8"));

describe("ordnance--mines-bite--2026-10-07.json", () => {
  it("validates through validateConfigForWrite and IS the shipped default", () => {
    const value = payload("ordnance--mines-bite--2026-10-07.json");
    expect(validateConfigForWrite("ordnance", value)).toEqual([]);
    expect(value).toEqual(DEFAULT_ORDNANCE_CATALOG);
  });

  it("the previous stored shape (no #370/#371 knobs) still validates", () => {
    expect(validateConfigForWrite("ordnance", payload("ordnance--mine-caps--2026-09-22.json"))).toEqual([]);
  });
});
