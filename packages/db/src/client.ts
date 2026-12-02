import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema/index.js";

/**
 * Pool ceiling: 10 unless DB_POOL_MAX says otherwise. The 1 GB staging box
 * (docs/planning/single-vm-hosting-plan) runs smaller pools because every
 * Postgres backend costs RAM it does not have. Anything that is not a
 * positive integer falls back to 10, so an unset or typoed value changes
 * nothing.
 */
export function poolMaxFrom(raw: string | undefined = process.env.DB_POOL_MAX): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 10;
}

/**
 * One pooled client per process.
 *
 * Cloud Run: DATABASE_URL stays a plain TCP-form URL (WHATWG's parser rejects
 * `user:pass@/db`, and postgres-js ignores a `?host=` query param — that's a
 * node-postgres convention), while DB_SOCKET_PATH points at the Cloud SQL
 * connector mount (/cloudsql/<connection-name>). A path-valued `host` option
 * is postgres-js's unix-socket mechanism and takes precedence over the URL.
 */
export function createDb(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  const socketPath = process.env.DB_SOCKET_PATH;
  const sql = postgres(databaseUrl, { max: poolMaxFrom(), ...(socketPath ? { host: socketPath } : {}) });
  return drizzle(sql, { schema });
}

export type Db = ReturnType<typeof createDb>;
