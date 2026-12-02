/**
 * Meta-social spec §7 invariant 6, rewritten for Hails (comms-hub v0.3 §2):
 * NO player procedure accepts a target player AND free text. Direct chat is
 * `hails.start` (a player id, nothing else) + `hails.send` (a thread the
 * caller participates in). This walks every input schema so a future
 * "whisper" cannot arrive by accident; the behavioral half (a non-participant
 * cannot send into a thread) lives in hails.integration.test.ts.
 */
import { describe, expect, it } from "vitest";
import { appRouter } from "../router.js";

const TARGET_KEYS = /^(target)?playerId$|^(to|recipient)(PlayerId)?$|^targetPlayerIds?$/i;
const FREE_TEXT_MIN_MAX = 50; // a note/body/message; not a handle, name or reason code

type AnyZod = { _def: { typeName?: string; innerType?: AnyZod; schema?: AnyZod; checks?: Array<{ kind: string; value?: number }> }; shape?: Record<string, AnyZod> | (() => Record<string, AnyZod>) };

function unwrap(s: AnyZod | undefined): AnyZod | undefined {
  let cur = s;
  for (let i = 0; i < 6 && cur; i++) {
    const t = cur._def.typeName;
    if (t === "ZodOptional" || t === "ZodNullable" || t === "ZodDefault") cur = cur._def.innerType;
    else if (t === "ZodEffects") cur = cur._def.schema;
    else break;
  }
  return cur;
}

function objectShape(s: AnyZod | undefined): Record<string, AnyZod> | null {
  const o = unwrap(s);
  if (!o || o._def.typeName !== "ZodObject") return null;
  const shape = typeof o.shape === "function" ? o.shape() : o.shape;
  return shape ?? null;
}

const TEXT_KEYS = /body|message|text|note|content|memo|reason/i;

/** Free text = a string capped at ≥ 50 chars, or an uncapped, unformatted string under a body-like key. An id (`uuid()`) is never text. */
function isFreeText(key: string, s: AnyZod | undefined): boolean {
  const str = unwrap(s);
  if (!str || str._def.typeName !== "ZodString") return false;
  const checks = str._def.checks ?? [];
  if (checks.some((c) => c.kind === "uuid" || c.kind === "regex" || c.kind === "email" || c.kind === "datetime")) return false;
  const max = checks.find((c) => c.kind === "max")?.value;
  if (max !== undefined) return max >= FREE_TEXT_MIN_MAX;
  return TEXT_KEYS.test(key);
}

describe("invariant 6 — no procedure takes (target player + free text)", () => {
  it("holds across every non-admin procedure", () => {
    const procedures = appRouter._def.procedures as unknown as Record<string, { _def: { inputs?: AnyZod[] } }>;
    const offenders: string[] = [];
    for (const [path, proc] of Object.entries(procedures)) {
      if (path.startsWith("admin.")) continue; // the console desk (mail, bans) is staff, not players
      for (const input of proc._def.inputs ?? []) {
        const shape = objectShape(input);
        if (!shape) continue;
        const keys = Object.keys(shape);
        const hasTarget = keys.some((k) => TARGET_KEYS.test(k));
        const hasText = keys.some((k) => !TARGET_KEYS.test(k) && isFreeText(k, shape[k]));
        if (hasTarget && hasText) offenders.push(`${path} (${keys.join(", ")})`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the hails router is shaped as the invariant says", () => {
    const procedures = appRouter._def.procedures as unknown as Record<string, { _def: { inputs?: AnyZod[] } }>;
    expect(Object.keys(objectShape(procedures["hails.start"]!._def.inputs![0]!)!)).toEqual(["playerId"]);
    expect(Object.keys(objectShape(procedures["hails.send"]!._def.inputs![0]!)!).sort()).toEqual(["body", "hailId"]);
  });
});
