/**
 * The signing key for built-in accounts' access tokens (AUTH_MODE=local).
 *
 * One Ed25519 private key in a PEM file. The path comes from
 * `AUTH_SIGNING_KEY_FILE`; on the self-hosted image that is a file on the
 * data volume, so it survives restarts and upgrades.
 *
 *   - File missing  → generate a key and write it there, readable by the
 *                     owner only (mode 0600).
 *   - File present  → use it. Anything that is not an Ed25519 private key is
 *                     a boot failure, never a silent regeneration.
 *
 * There is deliberately no in-memory fallback: a key that lives only in the
 * process would sign every player out at every restart, and nobody would know
 * why. No path, or an unusable file, stops the boot with a sentence that says
 * what to do.
 *
 * Whoever can read this file can sign a token for any account. It is the one
 * secret built-in accounts have; back it up with the database.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface SigningKey {
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** True when this call generated the key (first boot). */
  created: boolean;
  /** True when the file can be read by its group or by everyone — worth a warning. */
  looseFileMode: boolean;
}

function parseEd25519Key(raw: string | Buffer, label: string, recoveryHint: string): KeyObject {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(raw);
  } catch (err) {
    throw new Error(
      `${label} could not be read as a private key: ${err instanceof Error ? err.message : String(err)}. ${recoveryHint}`
    );
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `${label} holds a ${privateKey.asymmetricKeyType ?? "non-asymmetric"} key; an Ed25519 private key is required. ${recoveryHint}`
    );
  }
  return privateKey;
}

function readKey(path: string): KeyObject {
  return parseEd25519Key(
    readFileSync(path),
    `AUTH_SIGNING_KEY_FILE (${path})`,
    "Restore it from a backup, or delete it to have a new key generated (every player will have to sign in again)."
  );
}

/**
 * Load an inline Ed25519 private key PEM from `AUTH_SIGNING_KEY` (for
 * stateless deployments with no durable local disk). Accepts literal `\n`
 * escapes so secret managers that flatten newlines work without preprocessing.
 */
export function loadSigningKeyFromPem(pem: string): SigningKey {
  const normalized = pem.includes("\\n") && !pem.includes("\n") ? pem.replace(/\\n/g, "\n") : pem;
  const privateKey = parseEd25519Key(
    normalized.trim(),
    "AUTH_SIGNING_KEY",
    "Provide a valid PKCS#8 Ed25519 private key PEM, or use AUTH_SIGNING_KEY_FILE instead."
  );
  return {
    privateKey,
    publicKey: createPublicKey(privateKey),
    created: false,
    looseFileMode: false,
  };
}

/** Load the key at `path`, generating and saving one first if the file does not exist. */
export function loadOrCreateSigningKey(path: string): SigningKey {
  let created = false;
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    try {
      // `wx`: create, and fail if the file appeared since the check above —
      // an existing key is never overwritten.
      writeFileSync(path, pem, { mode: 0o600, flag: "wx" });
      created = true;
    } catch (err) {
      // Another process won the race and wrote a key; use theirs.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  const privateKey = readKey(path);
  return {
    privateKey,
    publicKey: createPublicKey(privateKey),
    created,
    looseFileMode: (statSync(path).mode & 0o077) !== 0,
  };
}
