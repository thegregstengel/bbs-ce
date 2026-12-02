/**
 * Corp ledger vocabulary invariants (gap #27).
 *
 * CORP_LEDGER_ACTIONS is THE one copy of the action vocabulary. Three other
 * places derive from it — the `corp_ledger_action` CHECK in @bbs/db, the zod
 * enum in @bbs/contracts, and the client's phrasing table — and each of them
 * fails CLOSED in a different, silent way if it drifts:
 *
 *   - the CHECK rejects the insert at runtime (a lost audit row)
 *   - the zod enum is only a type, so a drifted DB value still serves
 *   - the phrasing table falls back to "took an action", quietly losing the
 *     one thing the ledger exists to say
 *
 * These assertions make drift a build failure instead.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CORP_LEDGER_ACTIONS, CORP_LEDGER_BANK_ACTIONS, isCorpLedgerBankAction } from "../corps.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");

/** The `in (...)` list out of a named CHECK in the drizzle schema source. */
function checkList(source: string, constraint: string): string[] {
  const at = source.indexOf(`"${constraint}"`);
  expect(at, `${constraint} is not in the schema`).toBeGreaterThan(-1);
  const list = /in \(([^)]*)\)/.exec(source.slice(at));
  expect(list, `${constraint} has no in(...) list`).not.toBeNull();
  return list![1]!.split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
}

describe("corp ledger vocabulary", () => {
  it("has no duplicates", () => {
    expect(new Set(CORP_LEDGER_ACTIONS).size).toBe(CORP_LEDGER_ACTIONS.length);
  });

  it("matches the corp_ledger_action CHECK in @bbs/db exactly", () => {
    const schema = read("packages/db/src/schema/gameplay.ts");
    expect([...checkList(schema, "corp_ledger_action")].sort()).toEqual([...CORP_LEDGER_ACTIONS].sort());
  });

  it("keeps the DB's mandatory-amount CHECK aligned with CORP_LEDGER_BANK_ACTIONS", () => {
    const schema = read("packages/db/src/schema/gameplay.ts");
    expect([...checkList(schema, "corp_ledger_bank_amount")].sort()).toEqual([...CORP_LEDGER_BANK_ACTIONS].sort());
  });

  it("keeps every purely-financial action inside the vocabulary", () => {
    for (const a of CORP_LEDGER_BANK_ACTIONS) {
      expect(CORP_LEDGER_ACTIONS).toContain(a);
      expect(isCorpLedgerBankAction(a)).toBe(true);
    }
    expect(isCorpLedgerBankAction("member_kicked")).toBe(false);
    expect(isCorpLedgerBankAction("nonsense")).toBe(false);
  });

  it("gives every action its own line in the client's phrasing table", () => {
    // A missing case renders "took an action" — the ledger's whole point,
    // silently lost. The table is keyed by literal `case '<action>':`.
    const text = read("apps/mobile/src/components/corporations/corpLedgerText.ts");
    for (const action of CORP_LEDGER_ACTIONS) {
      expect(text, `corpLedgerText.ts has no phrasing for '${action}'`).toContain(`case '${action}':`);
    }
  });
});
