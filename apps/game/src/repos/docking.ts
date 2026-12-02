/**
 * Docking gates (factions spec §4 + walkthrough §14 arrest-at-dock).
 *
 * "Docking" = opening a starport's screen / using its services. Two gates,
 * in order, at the two faction CAPITALS only (stardock / pirate_haven — the
 * merchant_exchange is open to all):
 *
 * 1. ALIGNMENT: wrong-side hostiles (|align| > threshold on the wrong side)
 *    are denied outright — DOCKING_DENIED.
 * 2. ARREST (mutations only): docking while the capital's faction holds an
 *    active bounty on you is an arrest attempt. Wallet covers it → the
 *    bounty is seized FROM THE WALLET ONLY (bank never touched), cleared,
 *    announced on the public feed — and the arrest itself blocks THIS dock
 *    (ARRESTED_AT_DOCK); the next attempt proceeds clean. Wallet short →
 *    DOCKING_DENIED_BOUNTY, nothing seized.
 *
 * The arrest seizure commits in its OWN transaction before the error is
 * thrown — the blocked dock must not roll the seizure back.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { bounties, outboxEvents, playerInsignia, players, ports, type Db } from "@bbs/db";
import {
  capitalFactionOf,
  dockingDeniedBy,
  getCycleBoundary,
  isStarportArchetype,
  settledHeatPatch,
  type FactionBountySource,
  type FactionConfig,
} from "@bbs/domain";
import { getBountyConfig, getFactionConfig } from "./config.js";
import { lapseDecayedWarrants, recordCreditFlow, warrantAmountNow } from "@bbs/jobs";
import { forgedCredentialPortId } from "./luxury.js";

export type DockingCode = "DOCKING_DENIED" | "DOCKING_DENIED_BOUNTY" | "ARRESTED_AT_DOCK";

const CAPITAL_LABEL: Record<"federation" | "pirate", string> = {
  federation: "Stardock",
  pirate: "the Pirate Haven",
};

/** Bounty `source` values by capital faction (bounties spec §7 vocabulary). */
const BOUNTY_SOURCE: Record<"federation" | "pirate", FactionBountySource> = {
  federation: "federation",
  pirate: "pirate_syndicate",
};

export class DockingError extends Error {
  /** Machine-readable code — survives the wire via the contracts errorFormatter. */
  readonly gameCode: DockingCode;
  readonly details: { faction: "federation" | "pirate"; amount?: number };
  constructor(code: DockingCode, message: string, details: DockingError["details"]) {
    super(message);
    this.gameCode = code;
    this.details = details;
  }
}

type PortLike = { archetype: string; id?: string };

/**
 * Waivers on the ALIGNMENT gate — one copy, both flavours (mutation + query):
 * - `surrenderTo` (#410): the capital still lets a captain in to settle its
 *   own warrant.
 * - `forgedPortId` (#380 luxury): forged credentials clear the gate at ONE
 *   named Stardock. The papers pass the gate, NOT the warrant — the arrest
 *   leg never consults this.
 */
export interface AlignmentGateWaiver {
  surrenderTo?: "federation" | "pirate" | undefined;
  forgedPortId?: string | null | undefined;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Season insignia fanfare (honored_arrival): a holder docking at a STARPORT
 * posts a public feed line — "«handle», «epithet», has docked at «starport»".
 * Throttled once per starport per 4h cycle per player (the provisions-cycle
 * idiom: a boundary marker map in player.stats).
 */
async function maybePostFanfare(
  tx: Tx,
  player: typeof players.$inferSelect,
  portRows: Array<{ id: string; name: string; archetype: string }>,
  now: Date
): Promise<void> {
  const starports = portRows.filter((p) => isStarportArchetype(p.archetype));
  if (starports.length === 0) return;
  const held = await tx
    .select({ slot: playerInsignia.slot, label: playerInsignia.label })
    .from(playerInsignia)
    .where(and(eq(playerInsignia.playerId, player.id), inArray(playerInsignia.slot, ["fanfare", "epithet"]), isNull(playerInsignia.spentAt)));
  if (!held.some((r) => r.slot === "fanfare")) return;
  const epithet = held.find((r) => r.slot === "epithet")?.label ?? null;

  const boundary = getCycleBoundary(now).currentBoundary.toISOString();
  const stats = { ...(player.stats as Record<string, unknown>) };
  const fanfares = { ...((stats.fanfares ?? {}) as Record<string, string>) };
  let posted = false;
  for (const port of starports) {
    if (fanfares[port.id] === boundary) continue; // once per starport per cycle
    fanfares[port.id] = boundary;
    posted = true;
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: null, // public — the whole point of a fanfare
      eventType: "HonoredArrival",
      payload: {
        playerId: player.id,
        handle: player.handle,
        epithet,
        portId: port.id,
        portName: port.name,
        sectorNumber: player.sectorNumber,
      },
    });
  }
  if (posted) {
    stats.fanfares = fanfares;
    await tx.update(players).set({ stats }).where(eq(players.id, player.id));
  }
}

/**
 * Pure alignment gate over the port(s) in scope — shared by query paths
 * (which must not write) and the mutation path below.
 */
export function assertAlignmentDock(
  player: { alignment: number },
  portRows: PortLike[],
  config: FactionConfig,
  waiver: AlignmentGateWaiver = {}
): void {
  for (const port of portRows) {
    const denier = dockingDeniedBy(player.alignment, port.archetype, config);
    // Surrender at the registry (#410): a captain the capital refuses may
    // still come in to settle that faction's own warrant — the payoff only.
    if (denier && denier === waiver.surrenderTo) continue;
    // Forged credentials (#380): the papers name exactly one Stardock.
    if (denier === "federation" && waiver.forgedPortId && port.id === waiver.forgedPortId) continue;
    if (denier) {
      throw new DockingError(
        "DOCKING_DENIED",
        `${CAPITAL_LABEL[denier]} denies you docking clearance — your reputation precedes you`,
        { faction: denier }
      );
    }
  }
}

export interface DockScope {
  playerId: string;
  /** Gate the specific port (trade) — omitted = every port in the player's sector. Always sector-bound. */
  portId?: string;
  /**
   * Voluntary settlement (bounty payoff): this faction's warrant is being
   * paid at its own registry, so its arrest leg is skipped — the payoff
   * itself settles it — and so is its alignment gate (surrender at the
   * registry, #410): the captains it refuses are exactly the ones who owe
   * it. Every other service still faces the gate; other factions still apply.
   */
  settling?: "federation" | "pirate";
  now?: Date;
}

/**
 * Full docking assertion for MUTATIONS: alignment gate, then the arrest
 * flow. Runs before the service's own transaction; the seizure (if any)
 * commits here and the dock is blocked by the thrown error.
 */
export async function assertDockedForMutation(db: Db, scope: DockScope): Promise<void> {
  const now = scope.now ?? new Date();
  const arrest = await db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, scope.playerId)).for("update");
    if (!player || player.leftAt) return null;
    // Always the player's OWN sector: a scoped portId narrows it, never
    // widens it. A far port's id matches nothing here, so the gate is a
    // no-op with no side effects (no remote arrest, no remote fanfare) and
    // the service's own same-sector check rejects the call.
    const portRows = await tx
      .select({ id: ports.id, name: ports.name, archetype: ports.archetype })
      .from(ports)
      .where(
        and(
          eq(ports.galaxyId, player.galaxyId),
          eq(ports.sectorNumber, player.sectorNumber),
          eq(ports.destroyed, false),
          ...(scope.portId ? [eq(ports.id, scope.portId)] : [])
        )
      );
    const capitals = portRows
      .map((p) => capitalFactionOf(p.archetype))
      .filter((f): f is "federation" | "pirate" => f !== null);
    if (capitals.length === 0) {
      // No capital gates — but a starport dock may still owe a fanfare.
      await maybePostFanfare(tx, player, portRows, now);
      return null;
    }

    const config = await getFactionConfig(tx as unknown as Db, player.galaxyId);
    assertAlignmentDock(player, portRows, config, {
      surrenderTo: scope.settling,
      forgedPortId: await forgedCredentialPortId(tx, player.id, now),
    });

    // Heat cools (#415): a warrant whose heat reached zero has lapsed — no
    // arrest for it — and a live one is seized at its cooled value.
    let bountyConfig: Awaited<ReturnType<typeof getBountyConfig>> | null = null;
    try {
      bountyConfig = await getBountyConfig(tx as unknown as Db, player.galaxyId);
    } catch {
      bountyConfig = null;
    }
    if (bountyConfig) {
      await lapseDecayedWarrants(tx, { galaxyId: player.galaxyId, config: bountyConfig, now, targetPlayerId: player.id });
    }

    // Arrest-at-dock (walkthrough §14): the capital's faction collects.
    for (const faction of capitals) {
      if (faction === scope.settling) continue;
      const live = await tx
        .select()
        .from(bounties)
        .where(
          and(
            eq(bounties.galaxyId, player.galaxyId),
            eq(bounties.targetPlayerId, player.id),
            eq(bounties.source, BOUNTY_SOURCE[faction]),
            eq(bounties.status, "active")
          )
        )
        .for("update");
      if (live.length === 0) continue;
      const amount = live.reduce(
        (sum, b) => sum + (bountyConfig ? warrantAmountNow(bountyConfig, b, player.stats, now) : b.amount),
        0
      );
      if (player.credits < amount) {
        // Wallet short: nothing seized, no dock. The bank is NEVER touched.
        throw new DockingError(
          "DOCKING_DENIED_BOUNTY",
          `${CAPITAL_LABEL[faction]} security holds a ${amount}-credit warrant on you — settle it before docking`,
          { faction, amount }
        );
      }
      // Seize from the WALLET only, clear the warrant (and its heat, #411),
      // tell the galaxy.
      const stats = (player.stats ?? {}) as Record<string, number>;
      await tx
        .update(players)
        .set({
          credits: player.credits - amount,
          stats: { ...stats, ...settledHeatPatch(stats, BOUNTY_SOURCE[faction]) },
        })
        .where(eq(players.id, player.id));
      await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "arrest_seizure", amount, now });
      await tx
        .update(bounties)
        .set({ status: "paid_off", resolvedAt: now })
        .where(inArray(bounties.id, live.map((b) => b.id)));
      await tx.insert(outboxEvents).values({
        galaxyId: player.galaxyId,
        playerId: null, // public feed — an arrest is a spectacle
        eventType: "PlayerArrestedAtDock",
        payload: { playerId: player.id, handle: player.handle, faction, amount, sectorNumber: player.sectorNumber },
      });
      return { faction, amount };
    }
    // Gates passed clean — the honored captain gets their fanfare.
    await maybePostFanfare(tx, player, portRows, now);
    return null;
  });

  if (arrest) {
    // Thrown AFTER the seizure committed: this dock is blocked; the next
    // attempt (warrant cleared) proceeds.
    throw new DockingError(
      "ARRESTED_AT_DOCK",
      `${CAPITAL_LABEL[arrest.faction]} security impounds your ship on arrival — ${arrest.amount} credits seized against your bounty. You are released; the warrant is settled.`,
      { faction: arrest.faction, amount: arrest.amount }
    );
  }
}

/**
 * Surrender at the registry, READ side (#581). The faction whose capital in
 * `portRows` refuses this captain on alignment AND holds a live (not yet
 * cooled-to-zero) warrant on them — i.e. the one capital whose registry the
 * payoff waiver (#410) opens. Null when no such capital is in scope.
 *
 * #410 opened the payoff MUTATION, but every client reaches the Pay Off
 * button through the starport screen, whose read gate still refused these
 * exact captains — so the waiver was unreachable. Read-only: never lapses
 * or writes anything.
 */
export async function surrenderFactionAt(
  db: Db,
  player: { id?: string; alignment: number; galaxyId: string; stats?: unknown },
  portRows: PortLike[],
  now: Date = new Date()
): Promise<"federation" | "pirate" | null> {
  if (!player.id) return null;
  const config = await getFactionConfig(db, player.galaxyId);
  const deniers = new Set(
    portRows
      .map((p) => dockingDeniedBy(player.alignment, p.archetype, config))
      .filter((f): f is "federation" | "pirate" => f !== null)
  );
  if (deniers.size === 0) return null;
  let bountyConfig: Awaited<ReturnType<typeof getBountyConfig>> | null = null;
  try {
    bountyConfig = await getBountyConfig(db, player.galaxyId);
  } catch {
    bountyConfig = null;
  }
  const live = await db
    .select({ source: bounties.source, amount: bounties.amount })
    .from(bounties)
    .where(
      and(
        eq(bounties.galaxyId, player.galaxyId),
        eq(bounties.targetPlayerId, player.id),
        inArray(bounties.source, [...deniers].map((f) => BOUNTY_SOURCE[f])),
        eq(bounties.status, "active")
      )
    );
  for (const faction of deniers) {
    const row = live.find((b) => b.source === BOUNTY_SOURCE[faction]);
    if (!row) continue;
    const owed = bountyConfig ? warrantAmountNow(bountyConfig, row, player.stats, now) : row.amount;
    if (owed > 0) return faction;
  }
  return null;
}

/**
 * Docking assertion for QUERIES (no writes): alignment gate only. A wanted
 * player still sees the screen — the arrest fires on their first service
 * action (the dock "attempt"). Omit `portRows` to gate on every port in the
 * player's sector.
 *
 * `allowSurrender` (#581): a refused captain who owes the refusing capital a
 * live warrant passes — for the reads that serve settling it (the registry
 * screen, the bank withdrawal that funds the payoff). Off by default.
 */
export async function assertDockedForQuery(
  db: Db,
  player: { id?: string; alignment: number; galaxyId: string; sectorNumber: number; stats?: unknown },
  portRows?: PortLike[],
  opts: { allowSurrender?: boolean } = {}
): Promise<void> {
  const rows =
    portRows ??
    (await db
      .select({ id: ports.id, archetype: ports.archetype })
      .from(ports)
      .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false))));
  if (!rows.some((p) => capitalFactionOf(p.archetype))) return;
  const config = await getFactionConfig(db, player.galaxyId);
  // Forged credentials (#380) clear the query gate too — the screen opens.
  const forgedPortId = player.id ? await forgedCredentialPortId(db, player.id) : null;
  const surrenderTo = opts.allowSurrender ? ((await surrenderFactionAt(db, player, rows)) ?? undefined) : undefined;
  assertAlignmentDock(player, rows, config, { forgedPortId, surrenderTo });
}
