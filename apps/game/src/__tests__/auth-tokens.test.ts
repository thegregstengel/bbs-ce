/**
 * The token pieces of built-in accounts, each pure and tested with fixed
 * inputs (no database, no server):
 *   auth/accessToken.ts   — sign / verify / expiry with an injected clock
 *   auth/refreshToken.ts  — format / parse / hash
 *   auth/refreshCookie.ts — the cookie strings
 *   auth/signingKey.ts    — the key file: created 0600, reused, never replaced
 */
import { afterAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken, verifyAccessToken } from "../auth/accessToken.js";
import {
  REFRESH_SECRET_BYTES,
  REFRESH_TOKEN_TTL_MS,
  formatRefreshToken,
  hashRefreshSecret,
  parseRefreshToken,
} from "../auth/refreshToken.js";
import {
  REFRESH_COOKIE_NAME,
  arrivedOverHttps,
  readRefreshCookie,
  serializeClearedRefreshCookie,
  serializeRefreshCookie,
} from "../auth/refreshCookie.js";
import { loadOrCreateSigningKey, loadSigningKeyFromPem } from "../auth/signingKey.js";
import { createLocalVerifier } from "../auth/local.js";

const UID = "l_0123456789abcdef0123456789abcdef";
const NOW = Date.UTC(2026, 10, 12, 12, 0, 0); // a fixed "now" — the clock is an argument
const key = generateKeyPairSync("ed25519");
const otherKey = generateKeyPairSync("ed25519");

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

/** A token with arbitrary header + payload, signed with the REAL key — for the claim checks. */
function forge(header: unknown, payload: unknown, signingKey = key.privateKey): string {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${input}.${b64url(sign(null, Buffer.from(input), signingKey))}`;
}

const GOOD_HEADER = { alg: "EdDSA", typ: "JWT" };
const goodClaims = () => ({ sub: UID, iat: NOW / 1000, exp: NOW / 1000 + 3600, provider: "local" });

describe("access token", () => {
  it("is a standard three-part JWT carrying sub, iat, exp and the provider — and nothing else", () => {
    const { token, expiresAt } = signAccessToken(UID, key.privateKey, NOW);
    const [header, payload, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual(GOOD_HEADER);
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({
      sub: UID,
      iat: NOW / 1000,
      exp: NOW / 1000 + 3600,
      provider: "local",
    });
    expect(Buffer.from(signature!, "base64url").length).toBe(64);
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(3600);
    expect(expiresAt.getTime()).toBe(NOW + 3600_000);
  });

  it("verifies with the matching public key", () => {
    const { token } = signAccessToken(UID, key.privateKey, NOW);
    const result = verifyAccessToken(token, key.publicKey, NOW + 60_000);
    expect(result).toEqual({ ok: true, claims: { sub: UID, iat: NOW / 1000, exp: NOW / 1000 + 3600, provider: "local" } });
  });

  it("is good for exactly one hour: valid at 59:59, expired at 60:00", () => {
    const { token } = signAccessToken(UID, key.privateKey, NOW);
    expect(verifyAccessToken(token, key.publicKey, NOW + 3599_000).ok).toBe(true);
    expect(verifyAccessToken(token, key.publicKey, NOW + 3600_000)).toEqual({ ok: false, reason: "expired" });
    expect(verifyAccessToken(token, key.publicKey, NOW + 86_400_000)).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a token signed by a different key", () => {
    const { token } = signAccessToken(UID, otherKey.privateKey, NOW);
    expect(verifyAccessToken(token, key.publicKey, NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects a token whose payload was edited after signing (another uid, a later expiry)", () => {
    const { token } = signAccessToken(UID, key.privateKey, NOW);
    const [header, , signature] = token.split(".");
    const otherUid = b64url(JSON.stringify({ ...goodClaims(), sub: "l_ffffffffffffffffffffffffffffffff" }));
    const longer = b64url(JSON.stringify({ ...goodClaims(), exp: NOW / 1000 + 10 * 365 * 86_400 }));
    expect(verifyAccessToken(`${header}.${otherUid}.${signature}`, key.publicKey, NOW)).toEqual({ ok: false, reason: "bad-signature" });
    expect(verifyAccessToken(`${header}.${longer}.${signature}`, key.publicKey, NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("accepts only its own header — `alg: none`, HS256 and any other header are refused before anything is parsed", () => {
    const claims = goodClaims();
    // The classic: no signature at all.
    const none = `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}.`;
    expect(verifyAccessToken(none, key.publicKey, NOW)).toEqual({ ok: false, reason: "malformed" });
    // A correctly SIGNED token with a different header is still refused: the
    // header is compared byte-for-byte, never interpreted.
    for (const header of [{ alg: "HS256", typ: "JWT" }, { alg: "EdDSA" }, { typ: "JWT", alg: "EdDSA" }, { alg: "EdDSA", typ: "JWT", kid: "x" }]) {
      expect(verifyAccessToken(forge(header, claims), key.publicKey, NOW)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("checks the claims of a correctly signed token", () => {
    const bad = (payload: unknown) => verifyAccessToken(forge(GOOD_HEADER, payload), key.publicKey, NOW);
    expect(bad(goodClaims()).ok).toBe(true); // control: the forge helper makes valid tokens
    expect(bad({ ...goodClaims(), provider: "google.com" })).toEqual({ ok: false, reason: "bad-claims" });
    expect(bad({ ...goodClaims(), provider: undefined })).toEqual({ ok: false, reason: "bad-claims" });
    expect(bad({ ...goodClaims(), sub: "" })).toEqual({ ok: false, reason: "bad-claims" });
    expect(bad({ ...goodClaims(), sub: 42 })).toEqual({ ok: false, reason: "bad-claims" });
    expect(bad({ ...goodClaims(), exp: "tomorrow" })).toEqual({ ok: false, reason: "bad-claims" });
    expect(bad({ ...goodClaims(), exp: undefined })).toEqual({ ok: false, reason: "bad-claims" });
    expect(bad({ ...goodClaims(), iat: 1.5 })).toEqual({ ok: false, reason: "bad-claims" });
    expect(bad("just a string")).toEqual({ ok: false, reason: "bad-claims" });
    expect(bad(null)).toEqual({ ok: false, reason: "bad-claims" });
  });

  it("never throws on garbage", () => {
    const { token } = signAccessToken(UID, key.privateKey, NOW);
    const [header, payload, signature] = token.split(".");
    for (const junk of [
      "",
      "not-a-token",
      "a.b",
      "a.b.c.d",
      `${header}.${payload}`, // signature missing
      `${header}.${payload}.`, // signature empty
      `${header}.${payload}.${signature!.slice(0, 20)}`, // signature truncated
      `${header}.${payload}.${signature}=`, // not the canonical spelling
      `${header}.${payload}.${signature}!!`, // characters the decoder would skip
      `${header}.%%%.${signature}`,
      "x".repeat(5000),
      // A Firebase-shaped token (RS256 header) — what a hosted client would send.
      "eyJhbGciOiJSUzI1NiIsImtpZCI6IjEifQ.eyJzdWIiOiJhYmMifQ.c2ln",
    ]) {
      const result = verifyAccessToken(junk, key.publicKey, NOW);
      expect(result.ok).toBe(false);
    }
  });
});

describe("refresh token", () => {
  const SESSION = "3f2b1c9e-8a7d-4e6f-9b0a-1c2d3e4f5a6b";
  const secret = Buffer.alloc(REFRESH_SECRET_BYTES, 7);

  it("lasts 60 days and carries 256 bits of secret", () => {
    expect(REFRESH_TOKEN_TTL_MS).toBe(60 * 86_400_000);
    expect(REFRESH_SECRET_BYTES * 8).toBe(256);
  });

  it("round-trips: the parsed hash is the SHA-256 of the secret, as 64 hex characters", () => {
    const token = formatRefreshToken(SESSION, secret);
    expect(token).toBe(`${SESSION}.${secret.toString("base64url")}`);
    const parsed = parseRefreshToken(token)!;
    expect(parsed.sessionId).toBe(SESSION);
    expect(parsed.secretHash).toBe(hashRefreshSecret(secret));
    expect(parsed.secretHash).toMatch(/^[0-9a-f]{64}$/);
    // What is stored is not the secret.
    expect(parsed.secretHash).not.toContain(secret.toString("hex"));
  });

  it("refuses a secret of the wrong size when formatting", () => {
    expect(() => formatRefreshToken(SESSION, Buffer.alloc(16))).toThrow(/32 bytes/);
  });

  it("returns null for anything not shaped like a token — so junk never reaches a uuid column", () => {
    const good = secret.toString("base64url");
    for (const junk of [
      "",
      "no-dot-at-all",
      `.${good}`,
      `not-a-uuid.${good}`,
      `${SESSION.toUpperCase()}.${good}`,
      `${SESSION}.`,
      `${SESSION}.short`,
      `${SESSION}.${good}=`,
      `${SESSION}.${good}AAAA`,
      `${SESSION}'; drop table auth_sessions;--.${good}`,
    ]) {
      expect(parseRefreshToken(junk)).toBeNull();
    }
  });
});

describe("refresh cookie", () => {
  const TOKEN = `3f2b1c9e-8a7d-4e6f-9b0a-1c2d3e4f5a6b.${Buffer.alloc(32, 9).toString("base64url")}`;

  it("is HttpOnly, SameSite=Strict, scoped to /trpc, and Secure only over HTTPS", () => {
    expect(serializeRefreshCookie(TOKEN, { maxAgeSeconds: 5_184_000, secure: false })).toBe(
      `${REFRESH_COOKIE_NAME}=${TOKEN}; Max-Age=5184000; Path=/trpc; HttpOnly; SameSite=Strict`
    );
    expect(serializeRefreshCookie(TOKEN, { maxAgeSeconds: 5_184_000.9, secure: true })).toBe(
      `${REFRESH_COOKIE_NAME}=${TOKEN}; Max-Age=5184000; Path=/trpc; HttpOnly; SameSite=Strict; Secure`
    );
  });

  it("clears with the same attributes and Max-Age=0", () => {
    expect(serializeClearedRefreshCookie({ secure: false })).toBe(`${REFRESH_COOKIE_NAME}=; Max-Age=0; Path=/trpc; HttpOnly; SameSite=Strict`);
    expect(serializeClearedRefreshCookie({ secure: true })).toMatch(/; Secure$/);
  });

  it("will not write a value that could break out of the header", () => {
    expect(() => serializeRefreshCookie("abc; Domain=evil.example", { maxAgeSeconds: 1, secure: false })).toThrow();
    expect(() => serializeRefreshCookie("abc\r\nSet-Cookie: x=y", { maxAgeSeconds: 1, secure: false })).toThrow();
  });

  it("reads its own cookie out of a Cookie header and ignores the rest", () => {
    expect(readRefreshCookie(`${REFRESH_COOKIE_NAME}=${TOKEN}`)).toBe(TOKEN);
    expect(readRefreshCookie(`theme=dark; ${REFRESH_COOKIE_NAME}=${TOKEN}; other=1`)).toBe(TOKEN);
    expect(readRefreshCookie([`theme=dark`, `${REFRESH_COOKIE_NAME}=${TOKEN}`])).toBe(TOKEN);
    expect(readRefreshCookie("theme=dark; other=1")).toBeNull();
    expect(readRefreshCookie(`x${REFRESH_COOKIE_NAME}=nope`)).toBeNull(); // a different cookie whose name merely ends the same
    expect(readRefreshCookie(`${REFRESH_COOKIE_NAME}=`)).toBeNull();
    expect(readRefreshCookie(undefined)).toBeNull();
    expect(readRefreshCookie("")).toBeNull();
  });

  it("decides HTTPS from the LAST X-Forwarded-Proto value — the one our own proxy wrote", () => {
    expect(arrivedOverHttps({ "x-forwarded-proto": "https" })).toBe(true);
    expect(arrivedOverHttps({ "x-forwarded-proto": "HTTPS" })).toBe(true);
    expect(arrivedOverHttps({ "x-forwarded-proto": "http" })).toBe(false);
    expect(arrivedOverHttps({})).toBe(false);
    // A caller-supplied value in front of the proxy's does not count.
    expect(arrivedOverHttps({ "x-forwarded-proto": "https, http" })).toBe(false);
    expect(arrivedOverHttps({ "x-forwarded-proto": "http, https" })).toBe(true);
    expect(arrivedOverHttps({ "x-forwarded-proto": ["https", "http"] })).toBe(false);
  });
});

describe("signing key file", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbs-signing-key-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("generates an Ed25519 key on first use, owner-readable only, and creates the directory", () => {
    const path = join(dir, "secrets", "auth-signing-key.pem");
    expect(existsSync(path)).toBe(false);
    const first = loadOrCreateSigningKey(path);
    expect(first.created).toBe(true);
    expect(first.looseFileMode).toBe(false);
    expect(first.privateKey.asymmetricKeyType).toBe("ed25519");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toMatch(/^-----BEGIN PRIVATE KEY-----/);
  });

  it("uses the SAME key on the next boot — a token signed before a restart still verifies after it", () => {
    const path = join(dir, "restart.pem");
    const before = loadOrCreateSigningKey(path);
    const pemBefore = readFileSync(path, "utf8");
    const { token } = signAccessToken(UID, before.privateKey, NOW);

    const after = loadOrCreateSigningKey(path); // "restart"
    expect(after.created).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(pemBefore); // never rewritten
    expect(verifyAccessToken(token, after.publicKey, NOW).ok).toBe(true);
  });

  it("flags a key file other users can read", () => {
    const path = join(dir, "loose.pem");
    loadOrCreateSigningKey(path);
    chmodSync(path, 0o644);
    expect(loadOrCreateSigningKey(path).looseFileMode).toBe(true);
  });

  it("stops — and leaves the file alone — when it is not a private key", () => {
    const path = join(dir, "garbage.pem");
    writeFileSync(path, "this is not a key\n");
    expect(() => loadOrCreateSigningKey(path)).toThrow(/AUTH_SIGNING_KEY_FILE .*could not be read as a private key/);
    expect(readFileSync(path, "utf8")).toBe("this is not a key\n");

    const empty = join(dir, "empty.pem");
    writeFileSync(empty, "");
    expect(() => loadOrCreateSigningKey(empty)).toThrow(/AUTH_SIGNING_KEY_FILE/);
  });

  it("stops when the key is of another type", () => {
    const path = join(dir, "rsa.pem");
    writeFileSync(path, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }));
    expect(() => loadOrCreateSigningKey(path)).toThrow(/holds a rsa key; an Ed25519 private key is required/);
  });
});

describe("inline signing key (AUTH_SIGNING_KEY)", () => {
  const edPem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  it("loads a valid Ed25519 PEM directly and verifies tokens", () => {
    const loaded = loadSigningKeyFromPem(edPem);
    expect(loaded.created).toBe(false);
    expect(loaded.looseFileMode).toBe(false);
    const { token } = signAccessToken(UID, loaded.privateKey, NOW);
    expect(verifyAccessToken(token, loaded.publicKey, NOW).ok).toBe(true);
  });

  it("accepts literal \\n escaped PEM strings from secret managers", () => {
    const escaped = edPem.trim().replace(/\n/g, "\\n");
    const loaded = loadSigningKeyFromPem(escaped);
    const { token } = signAccessToken(UID, loaded.privateKey, NOW);
    expect(verifyAccessToken(token, loaded.publicKey, NOW).ok).toBe(true);
  });

  it("rejects non-Ed25519 or malformed PEM values", () => {
    const rsaPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => loadSigningKeyFromPem(rsaPem)).toThrow(/AUTH_SIGNING_KEY holds a rsa key/);
    expect(() => loadSigningKeyFromPem("not-a-pem")).toThrow(/AUTH_SIGNING_KEY could not be read as a private key/);
  });

  it("createLocalVerifier accepts AUTH_SIGNING_KEY and rejects setting both file and env", () => {
    const verifier = createLocalVerifier({ AUTH_SIGNING_KEY: edPem }, () => NOW);
    expect(verifier.mode).toBe("local");
    expect(() =>
      createLocalVerifier({ AUTH_SIGNING_KEY: edPem, AUTH_SIGNING_KEY_FILE: "/tmp/some-key.pem" }, () => NOW)
    ).toThrow(/not both/);
  });
});
