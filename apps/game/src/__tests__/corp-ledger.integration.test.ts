/**
 * Corp ledger + foreign-corp profile (gaps #27 / #26) over real Postgres.
 *
 * The ledger's promise is narrow and absolute: a successful bank movement or
 * management action ALWAYS leaves exactly one row, a failed one leaves none,
 * and only members can read it. These tests hold that line at the seam —
 * every assertion counts rows in the table itself, not what an API echoed.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDb, corpLedger, corps, galaxies, players, seasons, sectors, type Db } from "@bbs/db";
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

async function corpWorld(maxPlayers = 100) {
  const id = `ledger-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", maxPlayers, createdBy: "test" });
  await db.insert(sectors).values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const });
  return id;
}

async function enroll(galaxyId: string, credits = 200_000) {
  const uid = `ledger-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Led ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

/** Every ledger row for a corp, oldest first — read straight from the table. */
async function rows(corpId: string) {
  return db.select().from(corpLedger).where(eq(corpLedger.corpId, corpId)).orderBy(corpLedger.id);
}

async function countOf(corpId: string, action: string) {
  return (await db.select().from(corpLedger).where(and(eq(corpLedger.corpId, corpId), eq(corpLedger.action, action)))).length;
}

beforeAll(() => {
  db = createDb(DATABASE_URL);
});

describe("corp ledger — bank movements", () => {
  it("writes exactly one signed row per deposit and per withdrawal", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Ledger Bank" });

    await leader.caller.corps.bank({ action: "deposit", amount: 10_000 });
    await leader.caller.corps.bank({ action: "withdraw", amount: 4_000 });

    expect(await countOf(corp.id, "bank_deposit")).toBe(1);
    expect(await countOf(corp.id, "bank_withdraw")).toBe(1);

    const all = await rows(corp.id);
    const deposit = all.find((r) => r.action === "bank_deposit")!;
    const withdraw = all.find((r) => r.action === "bank_withdraw")!;
    // Signed corp-relative: in is positive, out is negative.
    expect(deposit.amount).toBe(10_000);
    expect(withdraw.amount).toBe(-4_000);
    expect(deposit.actorPlayerId).toBe(leader.playerId);
    expect(withdraw.actorHandle).toBeTruthy();
    expect((withdraw.detail as Record<string, unknown>).balanceAfter).toBe(6_000);
  });

  it("writes NOTHING when the movement fails — the row lives or dies with the transaction", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Ledger Rollback" });
    const before = (await rows(corp.id)).length;

    // Overdraw the (empty) treasury.
    await expect(leader.caller.corps.bank({ action: "withdraw", amount: 1_000 })).rejects.toBeTruthy();
    // Deposit more than the wallet holds.
    await expect(leader.caller.corps.bank({ action: "deposit", amount: 9_000_000 })).rejects.toBeTruthy();
    // A member refused by the bank.spend policy.
    const member = await enroll(g);
    await member.caller.corps.join({ corpId: corp.id });
    await member.caller.corps.bank({ action: "deposit", amount: 5_000 });
    await expect(member.caller.corps.bank({ action: "withdraw", amount: 1_000 })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Only the successful deposit (and the member_joined row) landed.
    expect(await countOf(corp.id, "bank_withdraw")).toBe(0);
    expect(await countOf(corp.id, "bank_deposit")).toBe(1);
    expect((await rows(corp.id)).length).toBe(before + 2); // member_joined + bank_deposit
  });
});

describe("corp ledger — management actions", () => {
  it("records founding, joins, invites, request handling, the role ladder, and leaving", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Ledger Roster" });
    expect(await countOf(corp.id, "corp_founded")).toBe(1);

    const officer = await enroll(g);
    await officer.caller.corps.join({ corpId: corp.id });
    expect(await countOf(corp.id, "member_joined")).toBe(1);

    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "promote" });
    expect(await countOf(corp.id, "member_promoted")).toBe(1);
    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "demote" });
    expect(await countOf(corp.id, "member_demoted")).toBe(1);

    // A promote that the ladder refuses must leave no trace.
    await expect(
      officer.caller.corps.setRole({ targetPlayerId: leader.playerId, action: "promote" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await countOf(corp.id, "member_promoted")).toBe(1);

    // Invite → its own row, naming the target.
    const invitee = await enroll(g);
    await leader.caller.corps.invite({ targetPlayerId: invitee.playerId });
    const invites = (await rows(corp.id)).filter((r) => r.action === "invite_sent");
    expect(invites).toHaveLength(1);
    expect(invites[0]!.targetPlayerId).toBe(invitee.playerId);
    expect(invites[0]!.targetHandle).toBeTruthy();

    // Kick → one row that names both sides and the rank kicked.
    const doomed = await enroll(g);
    await doomed.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.kick({ targetPlayerId: doomed.playerId });
    const kicks = (await rows(corp.id)).filter((r) => r.action === "member_kicked");
    expect(kicks).toHaveLength(1);
    expect(kicks[0]!.actorPlayerId).toBe(leader.playerId);
    expect(kicks[0]!.targetPlayerId).toBe(doomed.playerId);

    // Leave → one row.
    const quitter = await enroll(g);
    await quitter.caller.corps.join({ corpId: corp.id });
    await quitter.caller.corps.leave();
    expect(await countOf(corp.id, "member_left")).toBe(1);

    // Transfer of leadership → one row.
    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "promote" });
    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "transferLeadership" });
    expect(await countOf(corp.id, "leadership_transferred")).toBe(1);
  });

  it("records request approval and rejection, each exactly once", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Ledger Applications", joinPolicy: "request" });

    const yes = await enroll(g);
    await yes.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.handleRequest({ targetPlayerId: yes.playerId, decision: "approve" });

    const no = await enroll(g);
    await no.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.handleRequest({ targetPlayerId: no.playerId, decision: "reject" });

    expect(await countOf(corp.id, "request_approved")).toBe(1);
    expect(await countOf(corp.id, "request_rejected")).toBe(1);
    // Filing a request is not itself an action on the corp — no row for it.
    expect(await countOf(corp.id, "member_joined")).toBe(0);

    // A request that no longer exists must not write anything.
    await expect(
      leader.caller.corps.handleRequest({ targetPlayerId: no.playerId, decision: "approve" })
    ).rejects.toBeTruthy();
    expect(await countOf(corp.id, "request_approved")).toBe(1);
  });

  it("records governance: policies, join policy, notice — one row per facet changed", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Ledger Governance", joinPolicy: "open" });

    await leader.caller.corps.settings({ joinPolicy: "invite" });
    expect(await countOf(corp.id, "join_policy_changed")).toBe(1);
    const [policyRow] = (await rows(corp.id)).filter((r) => r.action === "join_policy_changed");
    expect(policyRow!.detail).toMatchObject({ from: "open", to: "invite" });

    // A no-op join-policy write records nothing — the ledger states changes.
    await leader.caller.corps.settings({ joinPolicy: "invite" });
    expect(await countOf(corp.id, "join_policy_changed")).toBe(1);

    await leader.caller.corps.settings({ policies: { bank: { spend: true } } });
    expect(await countOf(corp.id, "policies_updated")).toBe(1);

    await leader.caller.corps.setNotice({ notice: "Muster at the rim" });
    await leader.caller.corps.setNotice({ notice: "" });
    expect(await countOf(corp.id, "notice_updated")).toBe(2);
    const notices = (await rows(corp.id)).filter((r) => r.action === "notice_updated");
    expect(notices[1]!.detail).toMatchObject({ cleared: true });

    // A refused governance edit leaves nothing behind.
    const member = await enroll(g);
    await db.update(corps).set({ joinPolicy: "open" }).where(eq(corps.id, corp.id));
    await member.caller.corps.join({ corpId: corp.id });
    await expect(member.caller.corps.settings({ joinPolicy: "request" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await countOf(corp.id, "join_policy_changed")).toBe(1);
  });
});

describe("corps.ledger", () => {
  it("serves members newest-first with a keyset cursor, and refuses everyone else", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Ledger Readers" });
    const member = await enroll(g);
    await member.caller.corps.join({ corpId: corp.id });
    for (let i = 0; i < 6; i++) await leader.caller.corps.bank({ action: "deposit", amount: 100 + i });

    const page1 = await leader.caller.corps.ledger({ corpId: corp.id, limit: 3 });
    expect(page1.entries).toHaveLength(3);
    expect(page1.nextCursor).not.toBeNull();
    // Newest first.
    expect(page1.entries[0]!.id).toBeGreaterThan(page1.entries[2]!.id);

    const page2 = await leader.caller.corps.ledger({ corpId: corp.id, limit: 3, cursor: page1.nextCursor! });
    expect(page2.entries[0]!.id).toBeLessThan(page1.entries[2]!.id);
    const ids = new Set([...page1.entries, ...page2.entries].map((e) => e.id));
    expect(ids.size).toBe(6); // no overlap between pages

    // A rank-and-file member sees the same history — accountability is not a perk.
    const asMember = await member.caller.corps.ledger({ corpId: corp.id });
    expect(asMember.entries.length).toBeGreaterThan(0);

    // A non-member is refused outright, not served a redacted view.
    const stranger = await enroll(g);
    await expect(stranger.caller.corps.ledger({ corpId: corp.id })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Even a member of ANOTHER corp is a stranger here.
    const rival = await enroll(g);
    await rival.caller.corps.create({ name: "Rival Readers" });
    await expect(rival.caller.corps.ledger({ corpId: corp.id })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // And a kicked member loses the read the moment they are out.
    await leader.caller.corps.kick({ targetPlayerId: member.playerId });
    await expect(member.caller.corps.ledger({ corpId: corp.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("corps.profile", () => {
  it("exposes the public face and withholds treasury, policies, notice, ledger and requests", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Public Face", alignment: "pirate", joinPolicy: "request" });
    await leader.caller.corps.bank({ action: "deposit", amount: 25_000 });
    await leader.caller.corps.setNotice({ notice: "Rally at the black nebula" });
    await leader.caller.corps.settings({ policies: { bank: { spend: true } } });

    const officer = await enroll(g);
    await db.update(corps).set({ joinPolicy: "open" }).where(eq(corps.id, corp.id));
    await officer.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "promote" });
    await db.update(corps).set({ joinPolicy: "request" }).where(eq(corps.id, corp.id));

    const applicant = await enroll(g);
    await applicant.caller.corps.join({ corpId: corp.id }); // files a pending request

    const stranger = await enroll(g);
    const profile = await stranger.caller.corps.profile({ corpId: corp.id });

    expect(profile).toMatchObject({
      id: corp.id,
      name: "Public Face",
      alignment: "pirate",
      joinPolicy: "request",
      memberCount: 2,
      hasOpenings: true,
      viewerIsMember: false,
    });
    expect(profile.leader?.playerId).toBe(leader.playerId);
    expect(new Date(profile.foundedAt).getTime()).toBeGreaterThan(0);
    // Roster: handles + roles, leader first.
    expect(profile.members).toHaveLength(2);
    expect(profile.members[0]!.role).toBe("leader");
    expect(profile.members.every((m) => typeof m.handle === "string" && m.handle.length > 0)).toBe(true);

    // The deny-list, asserted key by key — this is the contract, not an oversight.
    const keys = Object.keys(profile);
    for (const leak of ["bankCredits", "policies", "notice", "ledger", "pendingRequests", "legacyKey"]) {
      expect(keys, `corps.profile must not expose ${leak}`).not.toContain(leak);
    }
    // The applicant is invisible to outsiders — including to the applicant.
    expect(JSON.stringify(profile)).not.toContain(applicant.playerId);

    // A member gets the same public shape, flagged as their own.
    const mine = await officer.caller.corps.profile({ corpId: corp.id });
    expect(mine.viewerIsMember).toBe(true);
    expect(Object.keys(mine)).toEqual(keys);
  });

  it("refuses a corp from another galaxy and an unknown id", async () => {
    const g1 = await corpWorld();
    const g2 = await corpWorld();
    const a = await enroll(g1);
    const { corp } = await a.caller.corps.create({ name: "Elsewhere Corp" });
    const outsider = await enroll(g2);

    await expect(outsider.caller.corps.profile({ corpId: corp.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(a.caller.corps.profile({ corpId: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
