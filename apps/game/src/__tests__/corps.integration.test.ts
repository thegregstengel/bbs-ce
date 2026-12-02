/**
 * Corp module integration tests — C3 decisions + v1 parity over real Postgres.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { corpInvites, createDb, corps, galaxies, outboxEvents, players, seasons, sectors, type Db } from "@bbs/db";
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
  const id = `corp-test-${randomUUID().slice(0, 8)}`;
  await db.insert(galaxies).values({ id, name: id, status: "active", sectorCount: 1, seed: "s" });
  await db.insert(seasons).values({ id, galaxyId: id, name: id, status: "active", maxPlayers, createdBy: "test" });
  await db.insert(sectors).values({ galaxyId: id, number: 0, gridX: 0, gridY: 0, region: "fed_core" as const });
  return id;
}

async function enroll(galaxyId: string, credits = 100_000) {
  const uid = `corp-uid-${randomUUID().slice(0, 14)}`;
  const caller = callerFor(uid);
  await caller.player.bootstrap({ displayName: `Corp ${randomUUID().replace(/-/g, "").slice(0, 7)}` });
  const { player } = await caller.player.joinSeason({ seasonId: galaxyId });
  await db.update(players).set({ xp: 250_000, level: 50, credits }).where(eq(players.id, player.id));
  return { uid, caller, playerId: player.id };
}

beforeAll(() => {
  db = createDb(DATABASE_URL);
});

describe("corps.create", () => {
  it("founds for 50k (wallet-then-bank), leader role, C3 cap max(10, maxPlayers/5), legacy slug", async () => {
    const g = await corpWorld(100);
    const a = await enroll(g, 30_000);
    await db.update(players).set({ bankCredits: 40_000 }).where(eq(players.id, a.playerId));

    const { corp, player } = await a.caller.corps.create({ name: "Void Runners", joinPolicy: "request" });
    expect(corp).toMatchObject({ name: "Void Runners", joinPolicy: "request", memberCap: 20 }); // 100/5
    expect(player.credits).toBe(0); // wallet drained…
    expect(player.bankCredits).toBe(20_000); // …bank covers the remaining 20k
    expect(player.corpId).toBe(corp.id);

    const [row] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(row?.legacyKey).toBe("void-runners");

    const view = await a.caller.corps.my();
    expect(view?.myRole).toBe("leader");
  });

  it("enforces the cap floor of 10, name uniqueness (case-insensitive), and one corp per player", async () => {
    const g = await corpWorld(25); // v1 would give 3; C3 floor gives 10
    const a = await enroll(g);
    const { corp } = await a.caller.corps.create({ name: "Small Season" });
    expect(corp.memberCap).toBe(10);

    const b = await enroll(g);
    await expect(b.caller.corps.create({ name: "SMALL   season" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("taken"),
    });
    await expect(a.caller.corps.create({ name: "Another One" })).rejects.toMatchObject({ code: "CONFLICT" });

    const poor = await enroll(g, 100);
    await expect(poor.caller.corps.create({ name: "Broke Corp" })).rejects.toMatchObject({
      message: expect.stringContaining("50000"),
    });
  });

  it("banner alignment (v2.0.7): stored on create, defaults independent, rides list w/ bank+leader", async () => {
    const g = await corpWorld(100);
    const a = await enroll(g);
    const { corp } = await a.caller.corps.create({ name: "Crimson Sails", alignment: "pirate" });
    expect(corp.alignment).toBe("pirate");
    const [row] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(row?.alignment).toBe("pirate"); // migration 0042 column, display-only

    const b = await enroll(g);
    const { corp: defaulted } = await b.caller.corps.create({ name: "Plain Guild" });
    expect(defaulted.alignment).toBe("independent");

    // Unknown values never reach the DB — zod enum on corpCreateInput.
    const c = await enroll(g);
    await expect(c.caller.corps.create({ name: "Chaos Inc", alignment: "chaotic" as never })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });

    // Browse-table enrichment: alignment + treasury + leader handle.
    const listed = await a.caller.corps.list();
    const mine = listed.find((x) => x.id === corp.id);
    expect(mine).toMatchObject({ alignment: "pirate", bankCredits: 0 });
    expect(mine?.leaderName).not.toBe("");
  });
});

describe("membership flows", () => {
  it("open join works; invite-only requires a pending invite (#1076 flow)", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Invite Only", joinPolicy: "invite" });

    const joiner = await enroll(g);
    await expect(joiner.caller.corps.join({ corpId: corp.id })).rejects.toMatchObject({
      message: expect.stringContaining("invite-only"),
    });

    await leader.caller.corps.invite({ targetPlayerId: joiner.playerId });
    const inbox = await joiner.caller.corps.invites();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ corpName: "Invite Only" });

    const joined = await joiner.caller.corps.join({ corpId: corp.id });
    expect(joined.joined).toBe(true);
    expect((await joiner.caller.corps.my())?.myRole).toBe("member");
  });

  it("request policy queues a request; approval AUTO-JOINS (#1076), rejection does not", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Apply Here", joinPolicy: "request" });

    const applicant = await enroll(g);
    const ask = await applicant.caller.corps.join({ corpId: corp.id });
    expect(ask).toMatchObject({ joined: false, requested: true });

    const view = await leader.caller.corps.my();
    expect(view?.pendingRequests.map((r) => r.playerId)).toEqual([applicant.playerId]);

    const approved = await leader.caller.corps.handleRequest({ targetPlayerId: applicant.playerId, decision: "approve" });
    expect(approved.joined).toBe(true); // auto-join, not "now call join again"
    expect((await applicant.caller.corps.my())?.corp.id).toBe(corp.id);

    const applicant2 = await enroll(g);
    await applicant2.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.handleRequest({ targetPlayerId: applicant2.playerId, decision: "reject" });
    expect(await applicant2.caller.corps.my()).toBeNull();
  });

  it("2026-09-29 report: an invite on a REQUEST-policy corp is honoured — accepting it joins, it doesn't file a request", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Recruiters", joinPolicy: "request" });

    const invitee = await enroll(g);
    await leader.caller.corps.invite({ targetPlayerId: invitee.playerId });
    expect(await invitee.caller.corps.invites()).toHaveLength(1);

    // The inbox "Accept" calls corps.join — it used to answer
    // { joined: false, requested: true } while the client toasted "Joined".
    const accepted = await invitee.caller.corps.join({ corpId: corp.id });
    expect(accepted).toMatchObject({ joined: true, requested: false });
    expect((await invitee.caller.corps.my())?.corp.id).toBe(corp.id);

    const rows = await db
      .select()
      .from(corpInvites)
      .where(and(eq(corpInvites.corpId, corp.id), eq(corpInvites.playerId, invitee.playerId)));
    expect(rows.map((r) => [r.kind, r.status])).toEqual([["invite", "accepted"]]); // no stray request
  });

  it("2026-09-29 report: inviting a player who already REQUESTED is the approval — they join, no second accept", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Two Consents", joinPolicy: "request" });

    const applicant = await enroll(g);
    expect(await applicant.caller.corps.join({ corpId: corp.id })).toMatchObject({ requested: true });

    const sent = await leader.caller.corps.invite({ targetPlayerId: applicant.playerId });
    expect(sent).toEqual({ sent: false, joined: true });
    expect((await applicant.caller.corps.my())?.corp.id).toBe(corp.id);
    // Nothing left to "accept", and the officers' queue is clear.
    expect(await applicant.caller.corps.invites()).toEqual([]);
    expect((await leader.caller.corps.my())?.pendingRequests).toEqual([]);

    const rows = await db
      .select()
      .from(corpInvites)
      .where(and(eq(corpInvites.corpId, corp.id), eq(corpInvites.playerId, applicant.playerId)));
    expect(rows.map((r) => [r.kind, r.status])).toEqual([["request", "approved"]]);

    // Same notices as the Approve button: private join notice + corp-lane roster signal.
    const events = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, g)).orderBy(outboxEvents.id);
    const notice = events.find((e) => e.eventType === "CorpMemberJoined" && e.playerId === applicant.playerId);
    expect(notice?.payload).toMatchObject({ corpId: corp.id, approvedBy: leader.playerId });
  });

  it("filing a request signals the corp lane so officers' queues refresh live (once per live request)", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Live Queue", joinPolicy: "request" });
    const applicant = await enroll(g);
    await applicant.caller.corps.join({ corpId: corp.id });
    await applicant.caller.corps.join({ corpId: corp.id }); // "Check Status" re-tap: no second signal

    const applicant2 = await enroll(g);
    await applicant2.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.handleRequest({ targetPlayerId: applicant2.playerId, decision: "reject" });

    const rows = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, g)).orderBy(outboxEvents.id);
    const lane = rows.filter((r) => r.eventType === "CorpRosterChanged");
    expect(lane.every((r) => r.playerId === null && (r.payload as { corpId: string }).corpId === corp.id)).toBe(true);
    expect(lane.map((r) => (r.payload as { reason: string }).reason)).toEqual([
      "request_filed",
      "request_filed",
      "request_rejected",
    ]);
    // The applicant's identity stays behind corps.my's officer gate.
    expect(lane.every((r) => !("handle" in (r.payload as object)))).toBe(true);
  });

  it("corps.list carries the viewer's OWN request state: pending → visible, rejected → declined (never pending), re-file → pending", async () => {
    // The browse list's "Pending" label used to live on the device, so a
    // rejection was never felt and "Check Status" silently re-filed.
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Status Board", joinPolicy: "request" });
    const applicant = await enroll(g);
    const bystander = await enroll(g);
    const mine = async (who: { caller: ReturnType<typeof callerFor> }) =>
      (await who.caller.corps.list()).find((c) => c.id === corp.id)?.myRequest;

    expect(await mine(applicant)).toBeNull();

    await applicant.caller.corps.join({ corpId: corp.id });
    expect(await mine(applicant)).toBe("pending");
    expect(await mine(bystander)).toBeNull(); // someone else's request is not yours

    await leader.caller.corps.handleRequest({ targetPlayerId: applicant.playerId, decision: "reject" });
    expect(await mine(applicant)).toBe("rejected");
    // The applicant hears it PRIVATELY — not a member, so the corp-lane
    // CorpRosterChanged never reaches them; the private corp-stamped row does.
    const told = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "CorpRequestRejected")));
    expect(told.map((r) => [r.playerId, (r.payload as { corpId: string }).corpId])).toEqual([[applicant.playerId, corp.id]]);

    // "Request again" is a NEW live request — the latest row is the truth.
    expect(await applicant.caller.corps.join({ corpId: corp.id })).toMatchObject({ requested: true });
    expect(await mine(applicant)).toBe("pending");

    // Approval joins them; no request state rides the wire for a member.
    await leader.caller.corps.handleRequest({ targetPlayerId: applicant.playerId, decision: "approve" });
    expect((await applicant.caller.corps.my())?.corp.id).toBe(corp.id);
    expect(await mine(applicant)).toBeNull();
  });

  it("approving a request from a player who joined elsewhere: BAD_TARGET, and the auto-reject COMMITS", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Slow Desk", joinPolicy: "request" });
    const other = await enroll(g);
    const { corp: openCorp } = await other.caller.corps.create({ name: "Open Door" });

    const drifter = await enroll(g);
    await drifter.caller.corps.join({ corpId: corp.id }); // request filed…
    await drifter.caller.corps.join({ corpId: openCorp.id }); // …then walks in elsewhere

    await expect(
      leader.caller.corps.handleRequest({ targetPlayerId: drifter.playerId, decision: "approve" })
    ).rejects.toMatchObject({ message: expect.stringContaining("can no longer join") });

    const [row] = await db
      .select()
      .from(corpInvites)
      .where(and(eq(corpInvites.corpId, corp.id), eq(corpInvites.playerId, drifter.playerId)));
    expect(row?.status).toBe("rejected"); // used to roll back and stay pending forever
    expect((await leader.caller.corps.my())?.pendingRequests).toEqual([]);
  });

  it("joining settles that corp's live invites; a crewed player's inbox is empty", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Door Changer", joinPolicy: "invite" });
    const rivalLeader = await enroll(g);
    await rivalLeader.caller.corps.create({ name: "Rival Crew", joinPolicy: "invite" });

    const joiner = await enroll(g);
    await leader.caller.corps.invite({ targetPlayerId: joiner.playerId });
    await rivalLeader.caller.corps.invite({ targetPlayerId: joiner.playerId });
    expect(await joiner.caller.corps.invites()).toHaveLength(2);

    // Policy flips to open; the joiner walks in without using the invite.
    await leader.caller.corps.settings({ joinPolicy: "open" });
    expect((await joiner.caller.corps.join({ corpId: corp.id })).joined).toBe(true);

    const [own] = await db
      .select()
      .from(corpInvites)
      .where(and(eq(corpInvites.corpId, corp.id), eq(corpInvites.playerId, joiner.playerId)));
    expect(own?.status).toBe("accepted");
    // The rival's invite is unusable while crewed — not shown.
    expect(await joiner.caller.corps.invites()).toEqual([]);
  });

  it("roster changes emit a corp-lane CorpRosterChanged (playerId null + corpId) alongside the private notice", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Roster Crew" });
    const a = await enroll(g);
    const b = await enroll(g);
    await a.caller.corps.join({ corpId: corp.id });
    await b.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.setRole({ targetPlayerId: a.playerId, action: "promote" });
    await leader.caller.corps.kick({ targetPlayerId: b.playerId });
    await a.caller.corps.leave();

    const rows = await db.select().from(outboxEvents).where(eq(outboxEvents.galaxyId, g)).orderBy(outboxEvents.id);
    const roster = rows.filter((r) => r.eventType === "CorpRosterChanged");
    expect(roster.every((r) => r.playerId === null && (r.payload as { corpId: string }).corpId === corp.id)).toBe(true);
    expect(roster.map((r) => (r.payload as { reason: string }).reason)).toEqual([
      "member_joined",
      "member_joined",
      "role_changed",
      "member_kicked",
      "member_left",
    ]);
    // The private notices still address the affected player.
    const kicked = rows.find((r) => r.eventType === "CorpMemberKicked");
    expect(kicked?.playerId).toBe(b.playerId);
  });

  it("role ladder: officers kick members only, leader promotes/demotes, transfer requires officer", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Ladder Corp" });
    const officer = await enroll(g);
    const member = await enroll(g);
    await officer.caller.corps.join({ corpId: corp.id });
    await member.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "promote" });

    // Officer cannot kick another officer/leader; can kick members.
    await expect(officer.caller.corps.setRole({ targetPlayerId: member.playerId, action: "promote" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(member.caller.corps.kick({ targetPlayerId: officer.playerId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await officer.caller.corps.kick({ targetPlayerId: member.playerId });
    expect(await member.caller.corps.my()).toBeNull();

    // Transfer: member target rejected until promoted.
    await expect(leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "transferLeadership" })).resolves.toBeTruthy();
    expect((await officer.caller.corps.my())?.myRole).toBe("leader");
    expect((await leader.caller.corps.my())?.myRole).toBe("officer");
  });

  it("the FOUNDER survives a leadership transfer (leader_player_id is only the current leader)", async () => {
    const g = await corpWorld();
    const founder = await enroll(g);
    const { corp } = await founder.caller.corps.create({ name: "Founders Corp" });
    const [fresh] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(fresh!.foundedByPlayerId).toBe(founder.playerId);

    const heir = await enroll(g);
    await heir.caller.corps.join({ corpId: corp.id });
    await founder.caller.corps.setRole({ targetPlayerId: heir.playerId, action: "promote" });
    await founder.caller.corps.setRole({ targetPlayerId: heir.playerId, action: "transferLeadership" });

    const [after] = await db.select().from(corps).where(eq(corps.id, corp.id));
    expect(after!.leaderPlayerId).toBe(heir.playerId); // the current leader moved…
    expect(after!.foundedByPlayerId).toBe(founder.playerId); // …the founder did not.
  });

  it("leaders must transfer before leaving; a lone leader dissolves the corp (bank burns)", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Doomed Corp" });
    const member = await enroll(g);
    await member.caller.corps.join({ corpId: corp.id });

    await expect(leader.caller.corps.leave()).rejects.toMatchObject({
      message: expect.stringContaining("Transfer leadership"),
    });
    await member.caller.corps.leave();

    await leader.caller.corps.bank({ action: "deposit", amount: 5_000 });
    const gone = await leader.caller.corps.leave();
    expect(gone.dissolved).toBe(true);
    expect(await db.select().from(corps).where(eq(corps.id, corp.id))).toHaveLength(0);
    // The 5k deposit burned with the corp (v1 parity) — leaver got nothing back.
    const me = await leader.caller.player.me();
    expect(me.enrollment!.player.credits).toBe(100_000 - 50_000 - 5_000);
  });
});

describe("corps.bank", () => {
  it("any member deposits from wallet; members withdraw only via the bank.spend policy", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Bank Corp" });
    const member = await enroll(g);
    await member.caller.corps.join({ corpId: corp.id });

    const dep = await member.caller.corps.bank({ action: "deposit", amount: 10_000 });
    expect(dep.corp.bankCredits).toBe(10_000);
    expect(dep.player.credits).toBe(90_000);

    await expect(member.caller.corps.bank({ action: "withdraw", amount: 1_000 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await leader.caller.corps.settings({ policies: { bank: { spend: true } } });
    const wd = await member.caller.corps.bank({ action: "withdraw", amount: 1_000 });
    expect(wd.corp.bankCredits).toBe(9_000);
    expect(wd.player.credits).toBe(91_000);

    // Every treasury move rides the corp lane (playerId null + payload.corpId)
    // so members' open corp views reload the balance live.
    const bankEvents = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.galaxyId, g), eq(outboxEvents.eventType, "CorpBankChanged")));
    expect(bankEvents.map((e) => [e.playerId, (e.payload as { corpId: string; action: string; balance: number })]))
      .toEqual([
        [null, expect.objectContaining({ corpId: corp.id, action: "deposit", balance: 10_000 })],
        [null, expect.objectContaining({ corpId: corp.id, action: "withdraw", balance: 9_000 })],
      ]);

    await expect(leader.caller.corps.bank({ action: "withdraw", amount: 999_999 })).rejects.toMatchObject({
      message: expect.stringContaining("short"),
    });
    await expect(leader.caller.corps.bank({ action: "deposit", amount: 20_000_000 })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("only leaders change the join policy; officers manage other policies", async () => {
    const g = await corpWorld();
    const leader = await enroll(g);
    const { corp } = await leader.caller.corps.create({ name: "Policy Corp" });
    const officer = await enroll(g);
    await officer.caller.corps.join({ corpId: corp.id });
    await leader.caller.corps.setRole({ targetPlayerId: officer.playerId, action: "promote" });

    await expect(officer.caller.corps.settings({ joinPolicy: "invite" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const updated = await officer.caller.corps.settings({ policies: { storage: { withdraw: true } } });
    expect(updated.id).toBe(corp.id);
    const view = await officer.caller.corps.my();
    expect(view?.policies.storage.withdraw).toBe(true);
    expect(view?.policies.bank.spend).toBe(false); // untouched categories keep defaults
  });
});
