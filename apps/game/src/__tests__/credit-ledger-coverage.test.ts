/**
 * Faucet/sink ledger coverage (#332) — the structural half.
 *
 * `credit_ledger_daily` is written at the moment credits move, in the same
 * transaction; there is no backfill. The hazard is a NEW credit path: someone
 * adds a shop, a reward, a fee — copies a neighbouring `.set({ credits: … })`
 * — and never learns the ledger exists. Nothing at runtime would complain.
 *
 * So this parses the source (TypeScript AST, not a regex) and finds every
 * drizzle `.set({...})` that writes a credit column — `credits`,
 * `bankCredits`, `vaultCredits`, `accruedCredits`. Each one must either:
 *
 *   1. sit in a function that calls `recordCreditFlow(` (it is a faucet or a
 *      sink and records itself), or
 *   2. carry a `ledger-exempt: <why>` comment in the few lines above it — a
 *      TRANSFER between holders (bank deposit, PvP loot, escrow, vault…),
 *      which the ledger deliberately never records.
 *
 * Granularity is the enclosing function: precise enough that a new repo
 * function cannot slip past, cheap enough that a call site stays a one-line
 * `recordCreditFlow` next to its write. The vocabulary itself (and the DB
 * CHECK that mirrors it) is guarded in packages/domain credit-ledger.test.ts.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const REPO = join(import.meta.dirname, "..", "..", "..", "..");
/** Every root that moves credits: the game, the shared jobs, the worker. */
const ROOTS = [join(REPO, "apps/game/src"), join(REPO, "packages/jobs/src"), join(REPO, "apps/worker/src")];

const CREDIT_COLUMNS = new Set(["credits", "bankCredits", "vaultCredits", "accruedCredits"]);
const RECORDS = /\brecordCreditFlow\s*\(/;
const EXEMPT = /ledger-exempt:/;
/** How far above the `.set(` line an exemption comment may sit. */
const EXEMPT_WINDOW = 8;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

interface CreditWrite {
  file: string;
  line: number;
  ok: boolean;
}

function creditWrites(file: string): CreditWrite[] {
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: CreditWrite[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "set" &&
      node.arguments.length === 1 &&
      ts.isObjectLiteralExpression(node.arguments[0]!)
    ) {
      const writesCredits = node.arguments[0].properties.some(
        (p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name) && CREDIT_COLUMNS.has(p.name.text)
      );
      if (writesCredits) {
        let fn: ts.Node | undefined = node.parent;
        while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
        const setLine = sf.getLineAndCharacterOfPosition(node.expression.name.getStart(sf)).line;
        const records = fn ? RECORDS.test(fn.getText(sf)) : false;
        const window = lines.slice(Math.max(0, setLine - EXEMPT_WINDOW), setLine + 1).join("\n");
        out.push({ file: relative(REPO, file), line: setLine + 1, ok: records || EXEMPT.test(window) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

describe("every credit write is on the faucet/sink ledger (or declared a transfer)", () => {
  const writes = ROOTS.flatMap(sourceFiles).flatMap(creditWrites);

  it("finds the credit writes at all (guards against the scan silently matching nothing)", () => {
    // ~80 today. If this collapses the AST walk rotted and the assertion
    // below passes vacuously — worse than a failing test.
    expect(writes.length).toBeGreaterThanOrEqual(60);
  });

  it("no credit write is unaccounted for", () => {
    const offenders = writes.filter((w) => !w.ok).map((w) => `${w.file}:${w.line}`);
    // Fix: call recordCreditFlow (faucet/sink) in the same transaction, or —
    // for a transfer between holders — add a `// ledger-exempt: <why>` comment
    // just above the write.
    expect(offenders).toEqual([]);
  });
});
