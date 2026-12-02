/**
 * Faucet/sink vocabulary invariants (#332).
 *
 * CREDIT_FLOW_CATEGORIES is THE one copy. The `credit_ledger_category` and
 * `credit_ledger_faucets` CHECKs in @bbs/db restate it as SQL literals (the
 * corp-ledger convention), and a drift there fails CLOSED at runtime: the
 * insert is rejected and the credit write's whole transaction rolls back. These
 * assertions make drift a build failure instead.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CREDIT_FLOW_CATEGORIES, CREDIT_FLOW_CATEGORY_KEYS, creditFlowKind, summarizeCreditLedger } from "../credit-ledger.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const schema = () => readFileSync(join(REPO, "packages/db/src/schema/platform.ts"), "utf8");

function checkList(source: string, constraint: string): string[] {
  const at = source.indexOf(`"${constraint}"`);
  expect(at, `${constraint} is not in the schema`).toBeGreaterThan(-1);
  const list = /in \(('[^)]*)\)/.exec(source.slice(at));
  expect(list, `${constraint} has no in(...) list`).not.toBeNull();
  return list![1]!.split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
}

describe("credit flow vocabulary", () => {
  it("has both faucets and sinks, keyed in snake_case", () => {
    for (const key of CREDIT_FLOW_CATEGORY_KEYS) expect(key).toMatch(/^[a-z][a-z_]*$/);
    expect(CREDIT_FLOW_CATEGORY_KEYS.some((k) => creditFlowKind(k) === "faucet")).toBe(true);
    expect(CREDIT_FLOW_CATEGORY_KEYS.some((k) => creditFlowKind(k) === "sink")).toBe(true);
  });

  it("matches the credit_ledger_category CHECK in @bbs/db exactly", () => {
    expect(checkList(schema(), "credit_ledger_category").sort()).toEqual([...CREDIT_FLOW_CATEGORY_KEYS].sort());
  });

  it("matches the credit_ledger_faucets CHECK (kind is fixed by the category)", () => {
    const faucets = CREDIT_FLOW_CATEGORY_KEYS.filter((k) => CREDIT_FLOW_CATEGORIES[k].kind === "faucet");
    expect(checkList(schema(), "credit_ledger_faucets").sort()).toEqual(faucets.sort());
  });
});

describe("summarizeCreditLedger", () => {
  it("folds rows into days (newest first), net, and per-category totals", () => {
    const s = summarizeCreditLedger([
      { day: "2026-10-01", category: "trade_sell", amount: 1000, entries: 4 },
      { day: "2026-10-01", category: "trade_buy", amount: 700, entries: 3 },
      { day: "2026-10-02", category: "mission_reward", amount: 50, entries: 1 },
      { day: "2026-10-02", category: "fines", amount: 200, entries: 2 },
      { day: "2026-10-02", category: "trade_sell", amount: 10, entries: 1 },
      { day: "2026-10-02", category: "retired_category", amount: 9999, entries: 1 },
    ]);
    expect(s.days).toEqual([
      {
        day: "2026-10-02",
        faucets: 60,
        sinks: 200,
        net: -140,
        topFaucet: { category: "mission_reward", amount: 50 },
        topSink: { category: "fines", amount: 200 },
      },
      {
        day: "2026-10-01",
        faucets: 1000,
        sinks: 700,
        net: 300,
        topFaucet: { category: "trade_sell", amount: 1000 },
        topSink: { category: "trade_buy", amount: 700 },
      },
    ]);
    expect(s.totals).toEqual({ faucets: 1060, sinks: 900, net: 160 });
    expect(s.categories.map((c) => [c.category, c.kind, c.amount, c.entries])).toEqual([
      ["trade_sell", "faucet", 1010, 5],
      ["mission_reward", "faucet", 50, 1],
      ["trade_buy", "sink", 700, 3],
      ["fines", "sink", 200, 2],
    ]);
  });

  it("is empty for no rows", () => {
    expect(summarizeCreditLedger([])).toEqual({ days: [], totals: { faucets: 0, sinks: 0, net: 0 }, categories: [] });
  });
});
