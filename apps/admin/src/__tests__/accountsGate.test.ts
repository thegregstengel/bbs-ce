/**
 * Which Accounts-desk buttons are live (accountsGate.ts). The rules are the
 * server's (apps/game/src/routers/adminAccounts.ts); this is the console's
 * reading of them, walked over every role against every role.
 */
import { describe, expect, it } from "vitest";
import { ADMIN_ROLES, adminMayManageAccount, type AdminRole } from "@bbs/contracts/schemas";
import { accountActionVerdict, mayUseAccountsDesk, type AccountAction } from "../accountsGate.js";

const ACTIONS: AccountAction[] = ["issueResetCode", "setDisabled", "revokeSessions"];
const TARGETS: (AdminRole | null)[] = [null, ...ADMIN_ROLES];

const account = (consoleRole: AdminRole | null, uid = "l_target", disabledAt: string | null = null) => ({ uid, consoleRole, disabledAt });
const allowed = (role: AdminRole | null, target: AdminRole | null, action: AccountAction) =>
  accountActionVerdict({ role, uid: "l_me" }, account(target), action).allowed;

describe("who may open the desk", () => {
  it("admin and owner only", () => {
    expect(ADMIN_ROLES.filter((role) => mayUseAccountsDesk(role))).toEqual(["admin", "owner"]);
    expect(mayUseAccountsDesk(null)).toBe(false);
  });
});

describe("the buttons", () => {
  it("viewer, moderator and a role not yet known: nothing, on anyone", () => {
    for (const role of ["viewer", "moderator", null] as const) {
      for (const target of TARGETS) for (const action of ACTIONS) expect(allowed(role, target, action)).toBe(false);
    }
  });

  it("an admin acts on players, viewers and moderators — never on an admin or an owner", () => {
    for (const action of ACTIONS) {
      expect(TARGETS.filter((target) => allowed("admin", target, action))).toEqual([null, "viewer", "moderator"]);
    }
  });

  it("an owner acts on anyone", () => {
    for (const target of TARGETS) for (const action of ACTIONS) expect(allowed("owner", target, action)).toBe(true);
  });

  it("agrees with the contract's ladder for every pair (the function the server calls)", () => {
    for (const role of ["admin", "owner"] as const) {
      for (const target of TARGETS) {
        for (const action of ACTIONS) expect(allowed(role, target, action)).toBe(adminMayManageAccount(role, target));
      }
    }
  });

  it("nobody disables their own account — an owner included", () => {
    const mine = account("owner", "l_me");
    const verdict = accountActionVerdict({ role: "owner", uid: "l_me" }, mine, "setDisabled");
    expect(verdict).toEqual({ allowed: false, reason: "You cannot disable your own account." });
    // The other two are theirs to use on themselves.
    expect(accountActionVerdict({ role: "owner", uid: "l_me" }, mine, "issueResetCode").allowed).toBe(true);
    expect(accountActionVerdict({ role: "owner", uid: "l_me" }, mine, "revokeSessions").allowed).toBe(true);
  });

  it("an admin's own row is greyed out by the ladder (an admin cannot act on an admin)", () => {
    const mine = account("admin", "l_me");
    for (const action of ACTIONS) expect(accountActionVerdict({ role: "admin", uid: "l_me" }, mine, action).allowed).toBe(false);
  });

  it("enabling is not blocked by the self rule (it only stops DISABLING)", () => {
    const disabled = account(null, "l_other", "2026-11-13T00:00:00.000Z");
    expect(accountActionVerdict({ role: "admin", uid: "l_me" }, disabled, "setDisabled").allowed).toBe(true);
  });

  it("a refusal says why, in words fit for a tooltip", () => {
    const up = accountActionVerdict({ role: "admin", uid: "l_me" }, account("owner"), "issueResetCode");
    expect(up.allowed).toBe(false);
    if (!up.allowed) expect(up.reason).toMatch(/console owner.*ask an owner/);
    const low = accountActionVerdict({ role: "moderator", uid: "l_me" }, account(null), "revokeSessions");
    if (!low.allowed) expect(low.reason).toMatch(/admin role/);
  });
});
