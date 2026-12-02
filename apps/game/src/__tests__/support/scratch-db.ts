/**
 * A database of its own for one test file — for the tests that need a server
 * NOBODY HAS CLAIMED: no row in `admin_users`, no season, no `site` settings.
 *
 * Every other integration test shares one database, which other test files
 * are filling with admins and seasons at the same moment, so "empty" cannot
 * be had there. This makes a fresh database on the same Postgres server
 * (`DATABASE_URL`'s, under another name), brings it up the way a self-hosted
 * BBS's first boot does — the real `@bbs/db` migrate entry point: every
 * migration, then every config seed — and drops it afterwards.
 *
 * Not a test itself (no `.test.` in the name), so vitest does not run it.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import postgres from "postgres";

const BASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
const PREFIX = "bbs_scratch_";
/** A scratch database older than this was left by a run that died; the next run removes it. */
const STALE_MS = 60 * 60 * 1000;

export interface ScratchDatabase {
  /** Connection string of the new, migrated, otherwise empty database. */
  url: string;
  /** Drop it. Call from `afterAll`, after every connection to it is closed. */
  drop(): Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

export async function createScratchDatabase(label: string): Promise<ScratchDatabase> {
  // bbs_scratch_<label>_<epoch ms in base 36>_<random>: the time is in the
  // name so a later run can tell a leftover from a database still in use.
  const name = `${PREFIX}${label.replace(/[^a-z0-9]/g, "")}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const admin = postgres(BASE_URL, { max: 1, onnotice: () => {} });
  try {
    const existing = await admin<{ datname: string }[]>`select datname from pg_database where datname like ${`${PREFIX}%`}`;
    for (const { datname } of existing) {
      const stamp = parseInt(datname.split("_").at(-2) ?? "", 36);
      if (Number.isFinite(stamp) && Date.now() - stamp > STALE_MS) {
        await admin.unsafe(`drop database if exists "${datname}" with (force)`).catch(() => {});
      }
    }
    // template0: never "being accessed by other users", unlike template1.
    await admin.unsafe(`create database "${name}" template template0`);
  } finally {
    await admin.end();
  }
  const url = withDatabase(BASE_URL, name);
  // What the image's `migrate` step runs (plan §2): one command, migrations + seeds.
  const migrate = join(dirname(createRequire(import.meta.url).resolve("@bbs/db")), "migrate.js");
  execFileSync(process.execPath, [migrate], { env: { ...process.env, DATABASE_URL: url }, stdio: ["ignore", "ignore", "inherit"] });
  return {
    url,
    async drop() {
      const dropper = postgres(BASE_URL, { max: 1, onnotice: () => {} });
      try {
        await dropper.unsafe(`drop database if exists "${name}" with (force)`);
      } finally {
        await dropper.end();
      }
    },
  };
}
