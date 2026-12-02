/**
 * S1.7 config hot-reload — versioned writes, one-active-row invariant, and
 * the NOTIFY listener dropping caches end-to-end over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDb, gameConfig, seedMarketConfig, type Db } from "@bbs/db";
import { DEFAULT_MARKET_CATALOG, type MarketCatalog } from "@bbs/domain";
import { getMarketCatalog, setGameConfig, startConfigListener, clearConfigCache } from "@bbs/jobs";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "reload-tests");
});

describe("setGameConfig", () => {
  it("versions writes, keeps history, and holds the one-active-row invariant", async () => {
    const scope = `galaxy:cfg-${randomUUID().slice(0, 8)}`;
    const v1 = await setGameConfig(db, { scope, key: "market", value: DEFAULT_MARKET_CATALOG, updatedBy: "test" });
    expect(v1.version).toBe(1);
    const tweaked: MarketCatalog = { ...DEFAULT_MARKET_CATALOG, tuning: { ...DEFAULT_MARKET_CATALOG.tuning, portFeePct: 0.05 } };
    const v2 = await setGameConfig(db, { scope, key: "market", value: tweaked, updatedBy: "test", changeNote: "fee bump" });
    expect(v2.version).toBe(2);

    const rows = await db.select().from(gameConfig).where(and(eq(gameConfig.scope, scope), eq(gameConfig.key, "market")));
    expect(rows).toHaveLength(2); // history preserved
    const active = rows.filter((r) => r.active);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ version: 2, changeNote: "fee bump" });
  });

  it("the listener drops caches: a galaxy-scope override becomes visible without TTL expiry", async () => {
    const galaxyId = `cfg-${randomUUID().slice(0, 8)}`;
    clearConfigCache();
    const before = await getMarketCatalog(db, galaxyId); // caches the global catalog
    expect(before.tuning.portFeePct).toBe(DEFAULT_MARKET_CATALOG.tuning.portFeePct);

    const reloads: unknown[] = [];
    const stop = startConfigListener(DATABASE_URL, { onReload: (c) => reloads.push(c) });
    await new Promise((resolve) => setTimeout(resolve, 300)); // LISTEN attach

    await setGameConfig(db, {
      scope: `galaxy:${galaxyId}`,
      key: "market_tuning",
      value: { ...DEFAULT_MARKET_CATALOG.tuning, portFeePct: 0.09 },
      updatedBy: "test",
    });
    await new Promise((resolve) => setTimeout(resolve, 700)); // notify latency

    // No clearConfigCache() here — the LISTENER must have dropped it.
    const after = await getMarketCatalog(db, galaxyId);
    expect(after.tuning.portFeePct).toBe(0.09);
    expect(reloads.length).toBeGreaterThanOrEqual(1);
    expect(reloads[0]).toMatchObject({ scope: `galaxy:${galaxyId}`, key: "market_tuning", version: 1 });
    await stop();
  });
});
