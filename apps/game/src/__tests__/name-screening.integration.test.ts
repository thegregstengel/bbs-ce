/**
 * Beta-exit M11 / comms-hub v0.3 leg 1 (P2): the FIRST captain name, the
 * season handle and a new corp's name pass the same profanity screen a
 * rename does. Before this, an obscene name walked in at signup and was only
 * caught if it tried to change.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createDb, galaxies, players, seasons, sectors, seedMarketConfig, seedShipCatalog, type Db } from "@bbs/db";
import { createCallerFactory } from "@bbs/contracts";
import { appRouter } from "../router.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";

let db: Db;
const createCaller = createCallerFactory(appRouter);

function callerFor(uid: string) {
  return createCaller({
    db,
    auth: { uid, appCheckVerified: true, emailVerified: true, signInProvider: "google.com", email: `${uid}@test.local` },
  });
}

async function world() {
  const id = `name-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s", config: { combat: { npcEncounterRate: 0 } } });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", createdBy: "test" });
  await db.insert(sectors).values([{ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "middle" as const }]);
  return { id };
}

const refused = { code: "BAD_REQUEST", message: expect.stringContaining("isn't allowed") };

beforeAll(async () => {
  db = createDb(DATABASE_URL);
  await seedMarketConfig(db, "name-tests");
  await seedShipCatalog(db, "name-tests");
});

describe("name screening at the door (M11)", () => {
  it("bootstrap refuses a denylisted captain name and keeps the charset rule", async () => {
    const caller = callerFor(`name-uid-${randomUUID().slice(0, 14)}`);
    await expect(caller.player.bootstrap({ displayName: "Captain Shit" })).rejects.toMatchObject(refused);
    await expect(caller.player.bootstrap({ displayName: "Bad\tTab" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.player.bootstrap({ displayName: "Clean Captain" })).resolves.toBeTruthy();
  });

  it("joinSeason refuses a denylisted season handle", async () => {
    const w = await world();
    const caller = callerFor(`name-uid-${randomUUID().slice(0, 14)}`);
    await caller.player.bootstrap({ displayName: `Ok ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    await expect(caller.player.joinSeason({ seasonId: w.id, handle: "Fuck Prime" })).rejects.toMatchObject(refused);
    await expect(caller.player.joinSeason({ seasonId: w.id })).resolves.toBeTruthy();
  });

  it("corps.create refuses a denylisted corp name", async () => {
    const w = await world();
    const caller = callerFor(`name-uid-${randomUUID().slice(0, 14)}`);
    await caller.player.bootstrap({ displayName: `Ok ${randomUUID().replace(/-/g, "").slice(0, 6)}` });
    const { player } = await caller.player.joinSeason({ seasonId: w.id });
    await db.update(players).set({ credits: 500_000, xp: 250_000, level: 50 }).where(eq(players.id, player.id));
    await expect(caller.corps.create({ name: "Bitch Brigade" })).rejects.toMatchObject({ message: expect.stringContaining("isn't allowed") });
    await expect(caller.corps.create({ name: `Clean ${randomUUID().slice(0, 5)}` })).resolves.toBeTruthy();
  });
});
