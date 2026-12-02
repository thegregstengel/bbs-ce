/**
 * Who may create a built-in account right now — the sign-up door.
 *
 * NOT self-hosted (SELF_HOSTED unset): always open, and nothing is read. That
 * is built-in accounts exactly as they were before the policy existed (the
 * development and test setups), and on the hosted game `auth.signUp` is
 * refused long before it gets here.
 *
 * Self-hosted, in this order:
 *   1. the server has no owner yet      → closed. Nobody but the sysop has
 *      business on an unclaimed server, and an account made before the claim
 *      could squat the login name the sysop wants.
 *   2. the `site` settings say `closed` → closed.
 *   3. they say `code`                  → open to whoever presents the invite code.
 *   4. otherwise                        → open.
 *
 * `auth.methods` reports the door (never the code); `auth.signUp` enforces it
 * before it looks at the login name, so a caller without the code learns
 * nothing about which names are taken.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Db } from "@bbs/db";
import { getSiteConfig, isSelfHosted } from "@bbs/jobs";
import { isClaimed } from "./setup.js";

export type SignUpDoor =
  | { state: "open" }
  | { state: "invite"; inviteCode: string }
  | { state: "closed"; reason: "unclaimed" | "policy" };

export async function signUpDoor(db: Db): Promise<SignUpDoor> {
  if (!isSelfHosted()) return { state: "open" };
  if (!(await isClaimed(db))) return { state: "closed", reason: "unclaimed" };
  const site = await getSiteConfig(db);
  if (site.signUp === "closed") return { state: "closed", reason: "policy" };
  if (site.signUp === "code") return { state: "invite", inviteCode: site.inviteCode };
  return { state: "open" };
}

/**
 * Does what the caller sent match the invite code? Compared as SHA-256
 * digests in constant time, so neither the code's length nor how much of it
 * was right shows in the timing. A missing code never matches.
 */
export function inviteCodeMatches(expected: string, presented: string | undefined): boolean {
  if (presented === undefined || expected === "") return false;
  const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();
  return timingSafeEqual(digest(expected), digest(presented));
}
