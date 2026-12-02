/**
 * Which Accounts-desk actions the signed-in console user may take on one
 * built-in account — for greying out buttons BEFORE the click.
 *
 * This decides nothing: the server enforces every rule again
 * (`admin.accounts.*`, apps/game/src/routers/adminAccounts.ts), and a refusal
 * that happens anyway is shown as the server worded it. The ladder itself is
 * not restated here — it is `adminMayManageAccount` from the contract, the
 * same function the server calls.
 *
 *   1. The desk is admin and owner only.
 *   2. An admin acts only on accounts ranked below admin; an owner on anyone.
 *   3. Nobody disables their own account.
 */
import { adminMayManageAccount, adminRoleAtLeast, type AdminAccountSummary, type AdminRole } from "@bbs/contracts/schemas";

export type AccountAction = "issueResetCode" | "setDisabled" | "revokeSessions";

export type Verdict = { allowed: true } | { allowed: false; reason: string };

export interface Actor {
  /** The signed-in console user's role; null when not (yet) known. */
  role: AdminRole | null;
  /** Their account id; null when not (yet) known. */
  uid: string | null;
}

const ALLOWED: Verdict = { allowed: true };

/** May this role open the desk at all? (The list itself is admin and owner only.) */
export function mayUseAccountsDesk(role: AdminRole | null): boolean {
  return role !== null && adminRoleAtLeast(role, "admin");
}

export function accountActionVerdict(
  actor: Actor,
  account: Pick<AdminAccountSummary, "uid" | "consoleRole" | "disabledAt">,
  action: AccountAction,
): Verdict {
  if (!mayUseAccountsDesk(actor.role)) {
    return { allowed: false, reason: "Managing accounts needs the admin role." };
  }
  const role = actor.role as AdminRole;
  if (!adminMayManageAccount(role, account.consoleRole)) {
    return {
      allowed: false,
      reason: `This account belongs to a console ${account.consoleRole}. Your role (${role}) can only manage accounts ranked below it — ask an owner.`,
    };
  }
  // Disabling only: re-enabling yourself cannot arise (a disabled account is not signed in).
  if (action === "setDisabled" && account.disabledAt === null && actor.uid !== null && account.uid === actor.uid) {
    return { allowed: false, reason: "You cannot disable your own account." };
  }
  return ALLOWED;
}
