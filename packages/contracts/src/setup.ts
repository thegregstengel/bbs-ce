/**
 * A self-hosted BBS describing itself and being claimed — the wire contract
 * of the `site.*` and `setup.*` routers (self-contained BBS plan §6.1, §6.2).
 * Browser-safe (zod only): it reaches clients through "@bbs/contracts/schemas".
 *
 *   site.info      public. The BBS's name, sysop contact, message of the day
 *                  and sign-up policy. NEVER the invite code. The hosted game
 *                  answers fixed official values.
 *   setup.status   public, self-hosted only. Is the server claimed, is there
 *                  a season, is a galaxy being built.
 *   setup.claim    public, self-hosted only. The one-time setup code from the
 *                  server log → the first owner.
 *
 * On the hosted game `setup.*` answers NOT_FOUND and reads nothing.
 */
import { z } from "zod";
import { SIGN_UP_POLICIES } from "@bbs/domain";
import { AUTH_MODES, REFRESH_TOKEN_TRANSPORTS, PASSWORD_MAX_LENGTH, authSessionOutput } from "./auth.js";

export const siteInfoOutput = z.object({
  /** The BBS's own name; null when the sysop has not named it. */
  name: z.string().nullable(),
  /** How to reach the sysop (free text); null when not given. */
  sysopContact: z.string().nullable(),
  /** Message of the day; null when there is none. */
  motd: z.string().nullable(),
  /** Who may create an account: anyone, only with the invite code, or nobody. */
  signUp: z.enum(SIGN_UP_POLICIES),
});
export type SiteInfoOutput = z.infer<typeof siteInfoOutput>;

/**
 * The first-season size presets (plan §6.1) — ONE copy, read by the unattended
 * setup (`BBS_FIRST_SEASON_SIZE`) and by the setup wizard's size picker.
 * Sectors per the plan's measurements; the player cap is one captain per
 * twenty sectors. Up to 5,000 sectors a galaxy is built inside the
 * `season.create` request; above that the worker builds it in the background
 * and `setup.status` reports `building` meanwhile.
 */
export const FIRST_SEASON_PRESETS = {
  small: { sectorCount: 1_000, maxPlayers: 50 },
  medium: { sectorCount: 5_000, maxPlayers: 250 },
  large: { sectorCount: 20_000, maxPlayers: 1_000 },
} as const;
export type FirstSeasonPreset = keyof typeof FIRST_SEASON_PRESETS;

export const setupStatusOutput = z.object({
  /** False while the server has no owner yet (it is waiting for `setup.claim`). */
  claimed: z.boolean(),
  /** True once a season exists whose galaxy is built (open now, or ended). */
  hasSeason: z.boolean(),
  /** True while a season's galaxy is being generated in the background. */
  building: z.boolean(),
  authMode: z.enum(AUTH_MODES),
});
export type SetupStatusOutput = z.infer<typeof setupStatusOutput>;

/**
 * `setup.claim` — become the first owner of an unclaimed server.
 *
 * With built-in accounts (`authMode: "local"`): the code plus the new
 * account's login name, password and captain name. The account, its captain
 * and the owner role are created together and the caller is signed in.
 *
 * With bring-your-own Firebase (`authMode: "firebase"`): the caller is
 * already signed in and sends the code; `captainName` is needed only if that
 * account has not chosen one yet. `loginName` and `password` are ignored.
 *
 * Bounds here only cap the payload; the exact rules (the same ones
 * `auth.signUp` and `player.bootstrap` apply) are checked by the server.
 */
export const setupClaimInput = z.object({
  /** As printed in the server log: `XXXX-XXXX-XXXX-XXXX`. Case, spaces and dashes do not matter. */
  code: z.string().min(1).max(64),
  loginName: z.string().min(1).max(64).optional(),
  password: z
    .string()
    .min(1)
    .max(PASSWORD_MAX_LENGTH * 2)
    .optional(),
  captainName: z.string().min(1).max(64).optional(),
  refreshTransport: z.enum(REFRESH_TOKEN_TRANSPORTS).optional(),
});
export type SetupClaimInput = z.infer<typeof setupClaimInput>;

export const setupClaimOutput = z.object({
  /** The new owner's user id. */
  userId: z.string(),
  role: z.literal("owner"),
  /** Built-in accounts: the signed-in session, exactly as `auth.signIn` answers. Firebase: null. */
  session: authSessionOutput.nullable(),
});
export type SetupClaimOutput = z.infer<typeof setupClaimOutput>;
