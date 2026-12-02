/**
 * Migration journal invariants.
 *
 * Drizzle's `migrate()` replays `meta/_journal.json` in order and applies only
 * the entries whose `when` is GREATER than the newest `when` already recorded
 * in `drizzle.__drizzle_migrations`. That has two consequences the repo has
 * been bitten by:
 *
 *  1. A hand-authored migration stamped with a FUTURE `when` (0044 carries
 *     2026-08-05T01:42Z) silently swallows every later migration whose `when`
 *     is smaller — including the ones `drizzle-kit generate` stamps with
 *     Date.now(). The migration file is on disk, the journal lists it, and it
 *     never runs. No error.
 *  2. Two feature branches generated in parallel both claim the same `idx`.
 *     Whichever lands second has to be renumbered by hand, and hand edits are
 *     exactly where an out-of-order `when` or an orphaned tag creeps in.
 *
 * These assertions make that class of bug impossible to reintroduce: the
 * journal must be contiguous, strictly ordered in time, entirely in the past,
 * and every entry must point at a file that exists.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const JOURNAL_PATH = join(MIGRATIONS_DIR, "meta", "_journal.json");

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

const journal = JSON.parse(readFileSync(JOURNAL_PATH, "utf8")) as {
  version: string;
  dialect: string;
  entries: JournalEntry[];
};

const stamp = (e: JournalEntry) => `${e.tag} (idx ${e.idx}, when ${e.when} = ${new Date(e.when).toISOString()})`;

describe("migration journal", () => {
  it("has entries", () => {
    expect(journal.entries.length).toBeGreaterThan(0);
  });

  it("numbers entries contiguously and ascending from 0", () => {
    journal.entries.forEach((entry, i) => {
      expect(entry.idx, `entry #${i} (${entry.tag}) has idx ${entry.idx}, expected ${i}`).toBe(i);
    });
  });

  it("stamps every entry strictly later than the one before it", () => {
    // Drizzle applies only entries newer than the newest APPLIED one, so an
    // out-of-order (or merely equal) `when` is a migration that never runs.
    for (let i = 1; i < journal.entries.length; i++) {
      const prev = journal.entries[i - 1]!;
      const cur = journal.entries[i]!;
      expect(
        cur.when,
        `${stamp(cur)} is not strictly after ${stamp(prev)}; drizzle would skip it forever`
      ).toBeGreaterThan(prev.when);
    }
  });

  it("stamps no entry in the future", () => {
    // A future stamp poisons every migration generated before that date:
    // drizzle-kit uses Date.now(), so the next generated migration lands
    // behind the future one and is silently skipped.
    const now = Date.now();
    for (const entry of journal.entries) {
      expect(entry.when, `${stamp(entry)} is in the future; it will swallow later migrations`).toBeLessThanOrEqual(now);
    }
  });

  it("points every entry at a .sql file that exists", () => {
    for (const entry of journal.entries) {
      const file = join(MIGRATIONS_DIR, `${entry.tag}.sql`);
      expect(existsSync(file), `${stamp(entry)} has no ${entry.tag}.sql on disk`).toBe(true);
    }
  });

  it("leaves no .sql file on disk unlisted in the journal", () => {
    // The mirror of the rule above: an orphaned file is a migration someone
    // believes shipped. Renumbering by hand is how orphans are born.
    const listed = new Set(journal.entries.map((e) => `${e.tag}.sql`));
    const onDisk = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));
    for (const file of onDisk) {
      expect(listed.has(file), `${file} exists but no journal entry names it — it will never be applied`).toBe(true);
    }
  });

  it("prefixes every tag with its own zero-padded idx", () => {
    for (const entry of journal.entries) {
      expect(entry.tag.startsWith(`${String(entry.idx).padStart(4, "0")}_`), `${stamp(entry)} tag does not match its idx`).toBe(
        true
      );
    }
  });
});
