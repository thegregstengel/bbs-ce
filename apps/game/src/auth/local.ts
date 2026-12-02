/**
 * The LOCAL verifier — built-in accounts, what `AUTH_MODE=local` selects (a
 * self-hosted BBS with no Google account). Loaded by ../auth.ts with a dynamic
 * import and never in firebase mode.
 *
 * This file is the wiring; the parts that carry the security argument are
 * small files beside it, each readable on its own:
 *   signingKey.ts    the one secret: an Ed25519 key in a file
 *   accessToken.ts   the 1-hour token (sign / verify)
 *   refreshToken.ts  the 60-day token (format / hash)
 *   refreshCookie.ts how a browser holds the refresh token
 *   password.ts      scrypt
 *   hashGate.ts      how many hashes may run at once
 *   lockout.ts       back-off after wrong passwords
 *   resetCode.ts     the sysop's one-time reset codes
 *   accessCutoff.ts  refusing an account's access tokens at once
 * and repos/localAccounts.ts is the database half.
 *
 * WHAT IS DIFFERENT FROM FIREBASE MODE, on purpose:
 *   - `signInProvider` is "local".
 *   - App Check does not exist here. No `X-Firebase-AppCheck` header is read,
 *     `appCheckVerified` is always false, nothing is enforced, and no
 *     `appcheck.observe` line is logged.
 *   - `email` is null and `emailVerified` false. (`player.bootstrap` gates on
 *     a verified email only for the Firebase "password" provider.)
 */
import { CLIENT_HEADER, resolveClientLabel } from "@bbs/domain";
import { LOCAL_SIGN_IN_PROVIDER } from "@bbs/contracts";
import type { Db } from "@bbs/db";
import { clientFamily } from "../appcheck.js";
import { deleteLocalAccount } from "../repos/localAccounts.js";
import { accessCutoffs } from "./accessCutoff.js";
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken, verifyAccessToken } from "./accessToken.js";
import { arrivedOverHttps, readRefreshCookie, serializeClearedRefreshCookie, serializeRefreshCookie } from "./refreshCookie.js";
import { REFRESH_TOKEN_TTL_MS } from "./refreshToken.js";
import { loadOrCreateSigningKey, loadSigningKeyFromPem } from "./signingKey.js";
import type { AuthVerifier, HeaderBag } from "./verifier.js";

/** The boot line. Greppable, like the App Check banner it replaces in this mode. */
export const AUTH_MODE_LOCAL_MSG = "auth mode: local (built-in accounts)";

function headerValue(raw: string | string[] | undefined): string | undefined {
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * Build the verifier. Throws — stopping the boot — when the signing key file
 * is not configured or not usable; see signingKey.ts for why there is no
 * fallback. `now` is injectable for tests.
 */
export function createLocalVerifier(env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now): AuthVerifier {
  const keyFile = env.AUTH_SIGNING_KEY_FILE?.trim();
  const inlineKey = env.AUTH_SIGNING_KEY?.trim();
  if (keyFile && inlineKey) {
    throw new Error(
      "Set either AUTH_SIGNING_KEY_FILE or AUTH_SIGNING_KEY, not both. " +
        "Use AUTH_SIGNING_KEY_FILE with a durable volume or AUTH_SIGNING_KEY for a stateless deployment."
    );
  }
  if (!keyFile && !inlineKey) {
    throw new Error(
      "AUTH_MODE=local needs AUTH_SIGNING_KEY_FILE (path to the signing key file, e.g. /data/secrets/auth-signing-key.pem) " +
        "or AUTH_SIGNING_KEY (an inline Ed25519 private key PEM for stateless deployments). " +
        "Without a configured key every restart would sign all players out."
    );
  }
  const key = keyFile ? loadOrCreateSigningKey(keyFile) : loadSigningKeyFromPem(inlineKey!);

  return {
    mode: "local",

    async verify(headers: HeaderBag, log) {
      let uid: string | null = null;
      const authz = headers.authorization;
      if (typeof authz === "string" && authz.startsWith("Bearer ")) {
        const result = verifyAccessToken(authz.slice(7), key.publicKey, now());
        if (!result.ok) {
          // The reason only — never the token.
          log.warn({ reason: result.reason }, "invalid access token");
        } else if (accessCutoffs.isCut(result.claims.sub, result.claims.iat, now())) {
          // A good token for an account that was since disabled, signed out
          // everywhere, or given a new password (accessCutoff.ts). A Map
          // read, not a database query.
          log.warn({ reason: "cut-off" }, "invalid access token");
        } else {
          uid = result.claims.sub;
        }
      }

      // Client build label (#497): the same resolver the Firebase verifier
      // uses, for the same reason — attribution in game_log, never a gate.
      const family = clientFamily(headerValue(headers["user-agent"]));
      const client = resolveClientLabel(headers[CLIENT_HEADER], family);

      return {
        auth: {
          uid,
          appCheckVerified: false,
          emailVerified: false,
          signInProvider: uid ? LOCAL_SIGN_IN_PROVIDER : null,
          email: null,
        },
        client: client.label,
      };
    },

    async deleteUser(uid: string, db: Db) {
      const existed = await deleteLocalAccount(db, uid);
      if (!existed) {
        // Same contract as firebase-admin, so the account purge treats a
        // repeated deletion as done (see AuthVerifier.deleteUser).
        throw Object.assign(new Error(`no built-in account ${uid}`), { code: "auth/user-not-found" });
      }
    },

    logMode(log) {
      log.info(
        {
          authMode: "local",
          ...(keyFile ? { signingKeyFile: keyFile } : { signingKeySource: "env" }),
          signingKeyCreated: key.created,
          accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
          refreshTokenTtlDays: REFRESH_TOKEN_TTL_MS / 86_400_000,
        },
        AUTH_MODE_LOCAL_MSG
      );
      if (key.looseFileMode && keyFile) {
        log.warn(
          { signingKeyFile: keyFile },
          "the auth signing key file is readable by other users on this machine; it should be mode 0600"
        );
      }
    },

    localAuthFor({ headers, reply }) {
      const secure = arrivedOverHttps(headers);
      return {
        // Dated no earlier than one second past the account's cutoff, if it
        // has one, so a token issued after a password change is never caught
        // by the cutoff that change wrote (accessCutoff.ts).
        issueAccessToken: (uid) => signAccessToken(uid, key.privateKey, Math.max(now(), accessCutoffs.notBeforeSeconds(uid, now()) * 1000)),
        readRefreshCookie: () => readRefreshCookie(headers.cookie),
        setRefreshCookie: (token, expiresAt) => {
          const maxAgeSeconds = (expiresAt.getTime() - now()) / 1000;
          reply?.header("set-cookie", serializeRefreshCookie(token, { maxAgeSeconds, secure }));
        },
        clearRefreshCookie: () => {
          reply?.header("set-cookie", serializeClearedRefreshCookie({ secure }));
        },
      };
    },
  };
}
