/**
 * Prestige doctrine — the read-site walk (meta-social spec §5, §7.1).
 *
 * THE DOCTRINE: everything that crosses a season boundary is COSMETIC.
 * Lifetime stats, lifetime titles, prestige tiers, season awards and the
 * ceremony record may be DISPLAYED and may be WRITTEN by the code that earns
 * them. They may never feed a ship stat, a credit amount, a turn count, a
 * combat roll, a price, a reputation or any other branch of gameplay: every
 * season starts mechanically identical for everyone, permanently.
 *
 * Behaviour is right today, but nothing enforced it — a gameplay repo could
 * start reading `users.lifetime_stats` and every test would still pass. This
 * parses the server and jobs sources (TypeScript AST, so a mention in a
 * comment is not a read) and finds every file that touches the prestige
 * surface. Each one must be on the allow-list below, with the symbols it is
 * allowed to touch and one line saying why that use is display-only or
 * write-only.
 *
 * Granularity is the FILE and the symbol, not the expression: an allow-listed
 * file (the season-end writer, the goal-title writer) could still grow a bad
 * read of a symbol it already holds. Review covers that; this covers the
 * common failure, a new reader appearing somewhere it has no business.
 *
 * The behavioural half — season reset wipes everything else — is the season
 * walk in metaSocial.integration.test.ts.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const REPO = join(import.meta.dirname, "..", "..", "..", "..");
/** Everything that runs server-side: the game, the worker, the shared jobs, the pure domain. */
const ROOTS = ["apps/game/src", "apps/worker/src", "packages/jobs/src", "packages/domain/src"];

/**
 * The prestige surface.
 *
 * Identifiers are matched as whole TypeScript identifiers (imports, calls,
 * property reads such as `user.lifetimeStats`, table objects).
 */
const PRESTIGE_IDENTIFIERS = [
  // packages/domain/src/prestige.ts — derivation and its tables
  "derivePrestige",
  "LIFETIME_TITLES",
  "PRESTIGE_TIERS",
  "SEASON_AWARDS",
  "compileSeasonCeremony",
  // users.lifetime_stats — cross-season rollups and the trophy case (`.awards`)
  "lifetimeStats",
  // user_awards — the cross-season honour roll
  "userAwards",
  // season_summaries — the ceremony record (podium, category winners)
  "seasonSummaries",
] as const;
/** The same storage reached by name inside a string or sql`` template. */
const PRESTIGE_SQL_NAMES = ["lifetime_stats", "user_awards", "season_summaries"] as const;

type PrestigeSymbol = (typeof PRESTIGE_IDENTIFIERS)[number] | (typeof PRESTIGE_SQL_NAMES)[number];

/**
 * Every file allowed to touch the surface: which symbols, and why that use is
 * display-only or write-only. Adding a line here is a doctrine decision —
 * the reason must be true, and "gameplay needs it" is never a reason.
 */
const ALLOWED: Record<string, { symbols: PrestigeSymbol[]; why: string }> = {
  "packages/domain/src/prestige.ts": {
    symbols: ["derivePrestige", "LIFETIME_TITLES", "PRESTIGE_TIERS", "SEASON_AWARDS", "compileSeasonCeremony", "lifetimeStats"],
    why: "the definition: pure derivation of titles/tier and the season-end medal compilation",
  },
  "packages/jobs/src/seasonEnd.ts": {
    symbols: ["compileSeasonCeremony", "lifetimeStats", "seasonSummaries"],
    why: "WRITE-ONLY: season leave/end rolls stats up, appends medals to the trophy case, writes the ceremony record",
  },
  "packages/jobs/src/insignia.ts": {
    symbols: ["userAwards"],
    why: "the honour roll's grant/revoke, and re-minting permanent insignia (cosmetic badges) into a new season",
  },
  "packages/jobs/src/publicStats.ts": {
    symbols: ["seasonSummaries"],
    why: "DISPLAY: past seasons on the public site, plus a row count in the republish fingerprint",
  },
  "apps/game/src/routers/utilities.ts": {
    symbols: ["derivePrestige", "lifetimeStats"],
    why: "DISPLAY: the public captain profile and the caller's own career block",
  },
  "apps/game/src/routers/seasons.ts": {
    symbols: ["seasonSummaries"],
    why: "DISPLAY: the season recap, the pending-recap prompt and the season history list",
  },
  "apps/game/src/routers/goals.ts": {
    symbols: ["lifetimeStats"],
    why: "WRITE-ONLY: claiming a goal tier appends its title to the trophy case",
  },
  "apps/game/src/routers/admin.ts": {
    symbols: ["lifetimeStats", "seasonSummaries", "season_summaries"],
    why: "CONSOLE: player lookup shows lifetime stats; season dry-run/inspect read the ceremony record and nuke deletes it",
  },
  "apps/game/src/repos/npcWinsBackfill.ts": {
    symbols: ["lifetime_stats"],
    why: "WRITE-ONLY: one-off backfill of lifetime npcWins (reads the stored value only to keep the larger)",
  },
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const IDENTIFIERS = new Set<string>(PRESTIGE_IDENTIFIERS);

/** Prestige symbols a source text touches in CODE (comments are trivia and never visited), with first line. */
function prestigeTouches(fileName: string, text: string): Map<PrestigeSymbol, number> {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found = new Map<PrestigeSymbol, number>();
  const note = (symbol: PrestigeSymbol, node: ts.Node) => {
    if (!found.has(symbol)) found.set(symbol, sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
  };
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && IDENTIFIERS.has(node.text)) {
      note(node.text as PrestigeSymbol, node);
    } else if (
      ts.isStringLiteralLike(node) ||
      node.kind === ts.SyntaxKind.TemplateHead ||
      node.kind === ts.SyntaxKind.TemplateMiddle ||
      node.kind === ts.SyntaxKind.TemplateTail
    ) {
      const literal = (node as ts.LiteralLikeNode).text;
      for (const name of PRESTIGE_SQL_NAMES) if (literal.includes(name)) note(name, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const DOCTRINE = [
  "",
  "PRESTIGE DOCTRINE (meta-social spec §5; packages/domain/src/prestige.ts):",
  "lifetime stats, lifetime titles, prestige tiers, season awards and the ceremony record are COSMETIC.",
  "Display them. Never branch gameplay on them — no ship stat, credit amount, turn count, combat roll,",
  "price, reputation, gate or matchmaking input may read anything that crossed a season boundary.",
  "",
  "If the new use only SHOWS the value (a profile, a recap, the console) or only WRITES it (earning a",
  "title or medal), add the file and symbol to ALLOWED in apps/game/src/__tests__/prestige-read-sites.test.ts",
  "with a one-line reason. If gameplay wants the value, the answer is no: use this season's own",
  "`players.stats` / level / standing instead, which reset with the season.",
].join("\n");

describe("prestige doctrine — every read-site is display-only or write-only", () => {
  const touches = new Map<string, Map<PrestigeSymbol, number>>();
  for (const root of ROOTS) {
    for (const file of sourceFiles(join(REPO, root))) {
      const found = prestigeTouches(file, readFileSync(file, "utf8"));
      if (found.size > 0) touches.set(relative(REPO, file).split("\\").join("/"), found);
    }
  }

  it("the walk actually sees the surface (guards against a silently empty scan)", () => {
    expect(touches.get("packages/domain/src/prestige.ts")?.has("derivePrestige")).toBe(true);
    expect(touches.get("apps/game/src/routers/utilities.ts")?.has("derivePrestige")).toBe(true);
    expect(touches.get("packages/jobs/src/seasonEnd.ts")?.has("lifetimeStats")).toBe(true);
  });

  it("no file outside the allow-list touches prestige, lifetime stats, season awards or the ceremony record", () => {
    const offenders: string[] = [];
    for (const [file, found] of touches) {
      const allowed = new Set<string>(ALLOWED[file]?.symbols ?? []);
      for (const [symbol, line] of found) {
        if (!allowed.has(symbol)) offenders.push(`${file}:${line} touches \`${symbol}\``);
      }
    }
    expect(offenders, `${offenders.join("\n")}\n${DOCTRINE}`).toEqual([]);
  });

  it("the allow-list carries no stale entries (a permission nobody uses is a hole waiting for a reader)", () => {
    const stale: string[] = [];
    for (const [file, entry] of Object.entries(ALLOWED)) {
      const found = touches.get(file);
      for (const symbol of entry.symbols) {
        if (!found?.has(symbol)) stale.push(`${file} no longer touches \`${symbol}\` — remove it from ALLOWED`);
      }
      expect(entry.why.trim().length, `${file} needs a reason`).toBeGreaterThan(10);
    }
    expect(stale, stale.join("\n")).toEqual([]);
  });

  it("the scanner bites: a gameplay read is seen, a comment is not", () => {
    const gameplay = [
      "import { users } from '@bbs/db';",
      "// lifetimeStats in a comment is not a read, nor is derivePrestige",
      "export function lootBonus(user: { lifetimeStats: Record<string, number> }) {",
      "  return user.lifetimeStats.pvpWins > 10 ? 1.1 : 1;",
      "}",
      "export const q = sql`select lifetime_stats from users where id = ${id}`;",
    ].join("\n");
    const found = prestigeTouches("repos/combat.ts", gameplay);
    expect([...found.keys()].sort()).toEqual(["lifetimeStats", "lifetime_stats"]);
    expect(found.get("lifetimeStats")).toBe(3);
    expect(prestigeTouches("x.ts", "// derivePrestige(lifetimeStats)\n/* user_awards */ export const a = 1;").size).toBe(0);
  });
});
