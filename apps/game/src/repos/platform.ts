/**
 * Maintenance-mode enforcement (gap inventory #16) — the v2 replacement for
 * v1's `utils/adminUtils.ts#checkMaintenanceMode`, which every one of the 224
 * callables re-invoked by hand. Here it is applied ONCE, in the two procedure
 * builders (`playerProcedure`, `adminProcedure`), the same way S0.5 moved
 * auth to the edge.
 *
 * What stays usable while the wall is up — the deliberate allowlist:
 *  - `player.me`      the NOTICE PATH. It is how the client learns there is a
 *                     wall at all, and it carries the operator's message and
 *                     the client version gate. If this were blocked the app
 *                     would fail blind, which is the bug we are fixing.
 *  - `player.bootstrap` idempotent account-profile creation — auth plumbing,
 *                     not gameplay. A user mid-signup would otherwise be
 *                     stranded in an error loop BEFORE any surface that could
 *                     render the notice. It touches only `users`.
 *  - `admin.platform.*` / `admin.config.*` / `admin.health` — the way BACK
 *                     OUT. These are exempt even when `allowAdmins` is false,
 *                     so an operator can never wall themselves away from the
 *                     switch that lowers the wall. (`allowAdmins` decides
 *                     whether admins keep PLAYING, not whether they keep
 *                     operating.)
 * Everything else — every gameplay read and write — gets one clean
 * SERVICE_UNAVAILABLE carrying `gameCode: "MAINTENANCE_MODE"` and the
 * operator's own sentence, instead of whatever the broken deploy threw.
 *
 * COST: one cached config read (10s TTL, NOTIFY-invalidated) per call, and
 * the admin_users lookup ONLY while maintenance is actually enabled and
 * `allowAdmins` is on. In the normal case — the 99.99% — this is a map hit.
 */
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { adminUsers, type Db } from "@bbs/db";
import { getMaintenanceConfig } from "./config.js";

/** `error.data.gameCode` clients branch on to render the notice, not a toast. */
export const MAINTENANCE_GAME_CODE = "MAINTENANCE_MODE";

/** Player-facing procedures that survive maintenance (see the header). */
export const MAINTENANCE_EXEMPT_PATHS: ReadonlySet<string> = new Set(["player.me", "player.bootstrap"]);

/**
 * Admin procedures that survive maintenance EVEN WITH `allowAdmins: false`.
 * Prefix match: the whole `admin.platform` and `admin.config` sub-routers
 * plus the health probe. This is the anti-lockout guarantee.
 */
const ADMIN_ALWAYS_ALLOWED_PREFIXES = ["admin.platform.", "admin.config.", "admin.health"];

export function isAdminEscapeHatch(path: string): boolean {
  return ADMIN_ALWAYS_ALLOWED_PREFIXES.some((p) => path === p.replace(/\.$/, "") || path.startsWith(p));
}

export function maintenanceError(message: string): TRPCError {
  return new TRPCError({
    code: "SERVICE_UNAVAILABLE",
    message,
    // `cause.gameCode` rides into error.data via the contracts errorFormatter,
    // so a typed client shows the blocking notice instead of an error toast.
    cause: Object.assign(new Error(message), { gameCode: MAINTENANCE_GAME_CODE }),
  });
}

export async function isAdminUser(db: Db, uid: string): Promise<boolean> {
  const [row] = await db.select({ userId: adminUsers.userId }).from(adminUsers).where(eq(adminUsers.userId, uid)).limit(1);
  return !!row;
}

/**
 * Does maintenance mode currently block THIS caller? Shared by the enforcer
 * below and by `player.me`, so the notice the client renders and the wall the
 * server enforces can never disagree — an admin allowed through must not be
 * shown a blocking notice by their own client.
 */
export async function maintenanceBlockFor(db: Db, uid: string): Promise<{ blocked: boolean; message: string }> {
  const maintenance = await getMaintenanceConfig(db);
  if (!maintenance.enabled) return { blocked: false, message: maintenance.message };
  if (maintenance.allowAdmins && (await isAdminUser(db, uid))) return { blocked: false, message: maintenance.message };
  return { blocked: true, message: maintenance.message };
}

/**
 * The one gate. `isAdminSurface` marks a call on the `admin.*` router, whose
 * escape-hatch prefixes are exempt unconditionally.
 *
 * FAILS OPEN by construction: `getMaintenanceConfig` never throws and never
 * returns `enabled: true` for a value it could not parse.
 */
export async function assertServiceAvailable(
  db: Db,
  opts: { path: string; uid: string; isAdminSurface?: boolean }
): Promise<void> {
  if (opts.isAdminSurface && isAdminEscapeHatch(opts.path)) return;
  if (!opts.isAdminSurface && MAINTENANCE_EXEMPT_PATHS.has(opts.path)) return;
  const { blocked, message } = await maintenanceBlockFor(db, opts.uid);
  if (blocked) throw maintenanceError(message);
}
