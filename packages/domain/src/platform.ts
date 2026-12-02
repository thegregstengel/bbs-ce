/**
 * Platform safety rails — maintenance mode and the client version gate.
 *
 * These are the two levers v1 had and v2 shipped without (gap inventory
 * #16 / #17):
 *  - MAINTENANCE: v1's `adminSetMaintenanceMode` + `checkMaintenanceMode`.
 *    A bad deploy or a migration window should show players a sentence the
 *    operator wrote, not a raw tRPC error. The only v2 lever was scaling to
 *    zero, which is a total outage with no message.
 *  - CLIENT GATE: v1's `playerReportPlatform` returned a `minVersion` the
 *    client blocked behind `ForceUpdateModal`. v2 has the modal but nothing
 *    feeds it, and the tRPC contract moves every deploy — so a stale client
 *    fails opaquely instead of being told to update.
 *
 * PURE: shapes, defaults, validators, and ONE sanitizer each. The decision
 * "is this client too old" belongs to the client (it alone knows its own
 * version); the server only publishes the threshold.
 *
 * BOTH BLOCKS FAIL OPEN. `normalizeMaintenanceConfig` / `normalizeClientGate`
 * never throw and never escalate: garbage in the row reads as "maintenance
 * off, gate at 0.0.0". A config mistake must never be the outage — that
 * lesson is written in the App Check runbook in blood (2026-08-04).
 */

// ---------------------------------------------------------------------------
// Maintenance mode
// ---------------------------------------------------------------------------

export interface MaintenanceConfig {
  /** Master switch. False (the default) = the game serves normally. */
  enabled: boolean;
  /** The operator's sentence — the client renders THIS, verbatim. */
  message: string;
  /**
   * Whether admin_users may keep playing while the wall is up. Independent
   * of console access: the maintenance/config surfaces are ALWAYS reachable
   * so an operator can never brick their own way back out.
   */
  allowAdmins: boolean;
}

export const DEFAULT_MAINTENANCE_MESSAGE =
  "Big Bang Smugglers is down for scheduled maintenance. Please check back shortly — your ship and cargo are safe.";

export const DEFAULT_MAINTENANCE_CONFIG: MaintenanceConfig = {
  enabled: false,
  message: DEFAULT_MAINTENANCE_MESSAGE,
  allowAdmins: true,
};

/** Longest operator message we'll accept (and render). */
export const MAINTENANCE_MESSAGE_MAX = 500;

/**
 * Sentinel `url` for a broadcast whose action button means "get the new
 * version" (the Broadcast desk's version quick send). The client maps it to
 * the platform-smart update — web reloads the page, native opens the store
 * listing — instead of opening a link; any real https url opens normally.
 * Lives HERE (not contracts) because mobile reads values from @bbs/domain
 * at runtime; contracts/schemas re-exports it for the console.
 */
export const BROADCAST_UPDATE_URL = "bbs://update";

export function validateMaintenanceConfig(config: MaintenanceConfig): string[] {
  if (!config || typeof config !== "object") return ["maintenance: config must be an object"];
  const errors: string[] = [];
  if (typeof config.enabled !== "boolean") errors.push("maintenance: enabled must be a boolean");
  if (typeof config.allowAdmins !== "boolean") errors.push("maintenance: allowAdmins must be a boolean");
  if (typeof config.message !== "string" || config.message.trim().length === 0) {
    errors.push("maintenance: message must be a non-empty string");
  } else if (config.message.length > MAINTENANCE_MESSAGE_MAX) {
    errors.push(`maintenance: message must be ${MAINTENANCE_MESSAGE_MAX} characters or fewer`);
  }
  return errors;
}

/**
 * Read a stored `maintenance` row into a usable block. NEVER throws.
 * Anything unparseable — wrong type, missing keys, a message that is not a
 * string — degrades to the defaults, i.e. maintenance OFF. The failure mode
 * of a typo must be "the game stays up", never "the game is walled off with
 * no message".
 */
export function normalizeMaintenanceConfig(raw: unknown): MaintenanceConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_MAINTENANCE_CONFIG };
  const stored = raw as Partial<MaintenanceConfig>;
  const message =
    typeof stored.message === "string" && stored.message.trim().length > 0
      ? stored.message.slice(0, MAINTENANCE_MESSAGE_MAX)
      : DEFAULT_MAINTENANCE_MESSAGE;
  return {
    // Only the literal `true` raises the wall (App Check's explicit-opt-in
    // lesson): a stringly-typed "false" or a stray null leaves it down.
    enabled: stored.enabled === true,
    message,
    allowAdmins: stored.allowAdmins !== false,
  };
}

// ---------------------------------------------------------------------------
// Client version gate
// ---------------------------------------------------------------------------

export interface ClientGateConfig {
  /**
   * Semver the client compares its own `expo.version` against. The SHIPPED
   * DEFAULT IS BELOW EVERYTHING IN THE FIELD — the gate is inert until an
   * operator deliberately raises it.
   */
  minVersion: string;
  /** Android `versionCode` floor. 0 = inert. Ignored where undefined (web). */
  minVersionCode: number;
  /** Optional extra line under the modal's stock copy ("" = show nothing). */
  updateMessage: string;
}

export const DEFAULT_CLIENT_GATE_CONFIG: ClientGateConfig = {
  // Below every build that has ever shipped: nobody is gated until armed.
  minVersion: "0.0.0",
  minVersionCode: 0,
  updateMessage: "",
};

/** `1.2.3` / `1.2` / `1` — the shapes Expo's `version` field can take. */
export function parseSemver(value: unknown): [number, number, number] | null {
  if (typeof value !== "string") return null;
  const parts = value.trim().split(".");
  if (parts.length === 0 || parts.length > 3) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    out.push(n);
  }
  while (out.length < 3) out.push(0);
  return [out[0]!, out[1]!, out[2]!];
}

export function validateClientGateConfig(config: ClientGateConfig): string[] {
  if (!config || typeof config !== "object") return ["client_gate: config must be an object"];
  const errors: string[] = [];
  if (parseSemver(config.minVersion) === null) {
    errors.push(`client_gate: minVersion must be a dotted numeric version (got ${JSON.stringify(config.minVersion)})`);
  }
  if (!Number.isSafeInteger(config.minVersionCode) || config.minVersionCode < 0) {
    errors.push("client_gate: minVersionCode must be a non-negative integer");
  }
  if (typeof config.updateMessage !== "string" || config.updateMessage.length > MAINTENANCE_MESSAGE_MAX) {
    errors.push(`client_gate: updateMessage must be a string of ${MAINTENANCE_MESSAGE_MAX} characters or fewer`);
  }
  return errors;
}

/**
 * Read a stored `client_gate` row into a usable block. NEVER throws, and
 * every degraded path lands on the INERT default — a malformed row must
 * lock nobody out. This is the whole safety contract of #17: the gate can
 * only ever be armed by a value that parses as a version.
 */
export function normalizeClientGate(raw: unknown): ClientGateConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_CLIENT_GATE_CONFIG };
  const stored = raw as Partial<ClientGateConfig>;
  const parsed = parseSemver(stored.minVersion);
  return {
    // Re-emit the CANONICAL 3-part form so the client's comparator never has
    // to guess what "2.1" meant.
    minVersion: parsed ? parsed.join(".") : DEFAULT_CLIENT_GATE_CONFIG.minVersion,
    minVersionCode:
      Number.isSafeInteger(stored.minVersionCode) && (stored.minVersionCode as number) >= 0
        ? (stored.minVersionCode as number)
        : DEFAULT_CLIENT_GATE_CONFIG.minVersionCode,
    updateMessage:
      typeof stored.updateMessage === "string" ? stored.updateMessage.slice(0, MAINTENANCE_MESSAGE_MAX) : "",
  };
}
