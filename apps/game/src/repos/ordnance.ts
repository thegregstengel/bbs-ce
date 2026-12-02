/**
 * Ordnance repository — conflict spec §4. Deploy (no-deploy zones, sector +
 * player caps, consumes INVENTORY — deployables are bought at starport Supply
 * shops via items.buy, v1 model restored 2026-07-15), deliberate attack, and
 * the entry triggers movePlayer/warpTo call inside their transactions. Decay
 * runs on the S1.5 tick.
 */
import { and, asc, eq, inArray, sql as dsql } from "drizzle-orm";
import { deployables, outboxEvents, planets, players, ports, sectorLinks, sectors, ships, type Db } from "@bbs/db";
import {
  TURN_COSTS,
  COMBAT_CONFIG,
  applyDamageWithHullSpill,
  applyMineDamage,
  canSweepMines,
  deployHeadroom,
  mineSweepConfig,
  sweepableMines,
  type DeployHeadroom,
  isPvpImmune,
  ordnanceAttackBaseWinChance,
  ordnanceAttackWinChance,
  ordnanceDecayDaysToEmpty,
  ordnanceItemKey,
  ordnancePower,
  projectOrdnanceDecay,
  rollMineTriggers,
  shipOrdnancePower,
  type OrdnanceCatalog,
  type OrdnanceRow,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { destroyShipAndEjectPod, noShipMessage } from "./destruction.js";
import { spendTurns } from "./turns.js";
import { autoLaunch, breakCloak, inventoryOf } from "./items.js";
import { aggressorImmunityViolation } from "./pvpGates.js";
import { getShipCatalog } from "./config.js";
import { corpMatePlayerIds } from "./corpAccess.js";

export class OrdnanceError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "UNKNOWN_TYPE"
      | "NO_DEPLOY_ZONE"
      | "SECTOR_CAP"
      | "PLAYER_CAP"
      | "INSUFFICIENT_INVENTORY"
      | "NOTHING_THERE"
      | "IMMUNE"
      | "NO_ACTIVE_SHIP"
      | "NOT_A_SWEEPER"
      | "NO_TORPEDOES",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function typeOf(catalog: OrdnanceCatalog, kind: string): OrdnanceRow {
  const row = catalog.types.find((t) => t.key === kind);
  if (!row) throw new OrdnanceError("UNKNOWN_TYPE", `Unknown ordnance type: ${kind}`);
  return row;
}

/**
 * Spec §4 no-deploy zones: listed regions, sector 0 + neighbors,
 * protected-port + safe sectors. Shared by ordnance deploys AND limpet
 * plants (limpets follow mine placement rules — see repos/limpets.ts).
 */
export async function assertDeployable(tx: Tx, player: PlayerRow, catalog: OrdnanceCatalog): Promise<void> {
  const [sector] = await tx
    .select()
    .from(sectors)
    .where(and(eq(sectors.galaxyId, player.galaxyId), eq(sectors.number, player.sectorNumber)))
    .limit(1);
  if (!sector) throw new OrdnanceError("NOT_IN_GALAXY", "Current sector does not exist");
  if (sector.safeZone || catalog.noDeployRegions.includes(sector.region)) {
    throw new OrdnanceError("NO_DEPLOY_ZONE", "Ordnance cannot be deployed in protected space");
  }
  if (player.sectorNumber === 0) throw new OrdnanceError("NO_DEPLOY_ZONE", "The core sector is protected");
  const [ringLink] = await tx
    .select({ toSector: sectorLinks.toSector })
    .from(sectorLinks)
    .where(
      and(eq(sectorLinks.galaxyId, player.galaxyId), eq(sectorLinks.fromSector, 0), eq(sectorLinks.toSector, player.sectorNumber))
    )
    .limit(1);
  if (ringLink) throw new OrdnanceError("NO_DEPLOY_ZONE", "The sector-0 ring is protected");
  const protectedPorts = await tx
    .select({ archetype: ports.archetype })
    .from(ports)
    .where(and(eq(ports.galaxyId, player.galaxyId), eq(ports.sectorNumber, player.sectorNumber), eq(ports.destroyed, false)));
  if (protectedPorts.some((p) => p.archetype === "stardock" || p.archetype === "federation")) {
    throw new OrdnanceError("NO_DEPLOY_ZONE", "Starport sectors are protected");
  }
}

/**
 * Caps for one kind at the player's CURRENT sector — sector total (with the
 * owned-planet bonus, ruling 2026-09-22) and the galaxy-wide player total.
 * The deploy path and the `ordnance.headroom` query share this, so the UI's
 * "room here" number is the exact one the deploy is checked against.
 */
export async function loadDeployHeadroom(tx: Tx | Db, player: PlayerRow, type: OrdnanceRow): Promise<DeployHeadroom> {
  const [sectorTotal] = await tx
    .select({ n: dsql<number>`coalesce(sum(${deployables.quantity}), 0)::int` })
    .from(deployables)
    .where(
      and(eq(deployables.galaxyId, player.galaxyId), eq(deployables.sectorNumber, player.sectorNumber), eq(deployables.kind, type.key))
    );
  const [playerTotal] = await tx
    .select({ n: dsql<number>`coalesce(sum(${deployables.quantity}), 0)::int` })
    .from(deployables)
    .where(and(eq(deployables.galaxyId, player.galaxyId), eq(deployables.ownerPlayerId, player.id), eq(deployables.kind, type.key)));
  const [owned] = await tx
    .select({ id: planets.id })
    .from(planets)
    .where(
      and(eq(planets.galaxyId, player.galaxyId), eq(planets.sectorNumber, player.sectorNumber), eq(planets.ownerPlayerId, player.id))
    )
    .limit(1);
  return deployHeadroom(type, {
    sectorDeployed: sectorTotal?.n ?? 0,
    playerDeployed: playerTotal?.n ?? 0,
    ownsPlanetInSector: !!owned,
  });
}

/** Every catalog kind's deploy room at the player's current sector (ordnance.headroom). */
export async function ordnanceHeadroom(db: Db, player: PlayerRow, catalog: OrdnanceCatalog) {
  const kinds = [];
  for (const type of catalog.types) {
    kinds.push({ kind: type.key, name: type.name, ...(await loadDeployHeadroom(db, player, type)) });
  }
  const [owned] = await db
    .select({ id: planets.id })
    .from(planets)
    .where(
      and(eq(planets.galaxyId, player.galaxyId), eq(planets.sectorNumber, player.sectorNumber), eq(planets.ownerPlayerId, player.id))
    )
    .limit(1);
  return { sectorNumber: player.sectorNumber, ownsPlanetInSector: !!owned, kinds };
}

export async function deployOrdnance(
  db: Db,
  input: { playerId: string; kind: string; quantity: number; catalog: OrdnanceCatalog; turnCost?: number; now?: Date }
): Promise<{ player: PlayerRow; deployed: number; remaining: number }> {
  const now = input.now ?? new Date();
  const type = typeOf(input.catalog, input.kind);
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new OrdnanceError("NOT_IN_GALAXY", "Not in an active season");
    // Aggressor immunity (pvpGates): you cannot act against others from
    // behind a shield. See aggressorImmunityViolation for why this lives
    // centrally rather than per-caller.
    {
      const immune = aggressorImmunityViolation(player, now);
      if (immune) throw new OrdnanceError("IMMUNE", immune.message);
    }
    await assertDeployable(tx, player, input.catalog);

    // v1 buy-then-carry (2026-07-15 ruling): deploys consume INVENTORY —
    // deployables are bought at a starport Supply shop (items.buy) and
    // charged nothing at deploy (the items catalog is the price authority).
    // Checked BEFORE the caps (playtest bug #7): an empty hold used to report
    // a cap error, pointing the player at the wrong problem entirely.
    const itemKey = ordnanceItemKey(input.kind);
    const inventory = inventoryOf(player);
    const aboard = inventory[itemKey] ?? 0;
    if (aboard < input.quantity) {
      throw new OrdnanceError(
        "INSUFFICIENT_INVENTORY",
        `Only ${aboard} ${type.name} aboard — buy more at a starport's Supply shop`
      );
    }

    const room = await loadDeployHeadroom(tx, player, type);
    if (room.sectorDeployed + input.quantity > room.sectorCap) {
      throw new OrdnanceError(
        "SECTOR_CAP",
        `Sector cap for ${type.name} is ${room.sectorCap} — ${Math.max(0, room.sectorCap - room.sectorDeployed)} more fit here`
      );
    }
    if (room.playerDeployed + input.quantity > room.playerCap) {
      throw new OrdnanceError(
        "PLAYER_CAP",
        `Your cap for ${type.name} is ${room.playerCap} — ${Math.max(0, room.playerCap - room.playerDeployed)} left to deploy`
      );
    }

    inventory[itemKey] = aboard - input.quantity;

    await breakCloak(tx, player.id); // deploying drops the cloak (v1 #815)
    await autoLaunch(tx, player.id); // ...and the landing shield (#407)
    const [existing] = await tx
      .select()
      .from(deployables)
      .where(
        and(
          eq(deployables.galaxyId, player.galaxyId),
          eq(deployables.sectorNumber, player.sectorNumber),
          eq(deployables.ownerPlayerId, player.id),
          eq(deployables.kind, input.kind)
        )
      )
      .limit(1)
      // FOR UPDATE + SQL delta: an entrant consuming this field concurrently
      // (applyEntryTriggers also locks it) used to race the absolute write —
      // a top-up could resurrect mines that had already fired, or be erased
      // by the entrant's stale `quantity: left`. Lock order is players →
      // deployables, matching the entry hook.
      .for("update");
    const expiresAt = type.expiryHours !== null ? new Date(now.getTime() + type.expiryHours * 3600_000) : null;
    if (existing) {
      await tx
        .update(deployables)
        .set({ quantity: dsql`${deployables.quantity} + ${input.quantity}`, ...(expiresAt ? { expiresAt } : {}) })
        .where(eq(deployables.id, existing.id));
    } else {
      await tx.insert(deployables).values({
        galaxyId: player.galaxyId,
        sectorNumber: player.sectorNumber,
        ownerPlayerId: player.id,
        kind: input.kind,
        quantity: input.quantity,
        expiresAt,
      });
    }

    // Spec §5 turn table: deploying costs a turn (shipped 0 was a deviation).
    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.ordnanceDeploy, now);
    const [updated] = await tx
      .update(players)
      .set({ inventory, ...turnFields })
      .where(eq(players.id, player.id))
      .returning();
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "OrdnanceDeployed",
      payload: { kind: input.kind, quantity: input.quantity, sectorNumber: player.sectorNumber },
    });
    return { player: updated!, deployed: input.quantity, remaining: inventory[itemKey] ?? 0 };
  });
}

export interface EntryTriggerReport {
  minesTriggered: number;
  mineDamage: number;
  /** Hull lost to shield overflow (hull spec §3.3). */
  hullDamage: number;
  /** Hull hit 0 — destruction + pod flow ran (hull spec §5/§6). */
  shipDestroyed: boolean;
  /** #370 new-player floor caught a killing hit — the ship limps out at 1 hull. */
  survivalFloor: boolean;
}

/**
 * Entry hooks (spec §4) — call INSIDE movePlayer/warpTo after the location
 * write. Mines are the ONLY entry-trigger ordnance (sector fighters and the
 * auto-engage path died 2026-07-14 — fighters are planet-garrison-only).
 * Exemptions: PvP-immune entrants, own + corp-mate ordnance (#1080).
 * Triggered mines consume themselves.
 */
export async function applyEntryTriggers(
  tx: Tx,
  input: { player: PlayerRow; catalog: OrdnanceCatalog; rng: () => number; now: Date }
): Promise<EntryTriggerReport | null> {
  const { player, catalog, rng, now } = input;
  if (isPvpImmune(player.pvpImmuneUntil, now)) return null;

  const rows = await tx
    .select({
      id: deployables.id,
      kind: deployables.kind,
      quantity: deployables.quantity,
      ownerPlayerId: deployables.ownerPlayerId,
      ownerCorpId: players.corpId,
    })
    .from(deployables)
    .innerJoin(players, eq(players.id, deployables.ownerPlayerId))
    .where(
      and(
        eq(deployables.galaxyId, player.galaxyId),
        eq(deployables.sectorNumber, player.sectorNumber),
        eq(deployables.kind, "mines")
      )
    )
    // Lock the field rows (not the joined owner rows — players are locked
    // first everywhere, so taking an owner's player lock here would invert
    // the order). Without the lock two concurrent entrants both read the
    // same quantity, both fired it, and the second's `quantity: left` write
    // resurrected mines the first had consumed. Ordered by id so concurrent
    // entrants acquire in the same sequence.
    .orderBy(asc(deployables.id))
    .for("update", { of: [deployables] });
  const mineRows = rows.filter(
    (r) => r.ownerPlayerId !== player.id && !(player.corpId && r.ownerCorpId === player.corpId)
  );
  const mineCount = mineRows.reduce((sum, r) => sum + r.quantity, 0);
  if (mineCount === 0) return null;

  const [ship] = await tx
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .for("update");
  if (!ship) return null;

  const mineType = typeOf(catalog, "mines");
  const result = rollMineTriggers({ count: mineCount, attack: mineType.attack }, catalog, rng);
  if (result.triggered === 0) return null;
  let toConsume = result.minesConsumed;
  // Track what each owner has LEFT here. A field is spent as it fires, and
  // its owner had no way to learn that short of flying back and scanning —
  // so the remaining count is the genuinely useful half of their report.
  const remainingByOwner = new Map<string, number>();
  for (const row of mineRows) {
    const take = toConsume > 0 ? Math.min(row.quantity, toConsume) : 0;
    toConsume -= take;
    const left = row.quantity - take;
    remainingByOwner.set(row.ownerPlayerId, (remainingByOwner.get(row.ownerPlayerId) ?? 0) + left);
    if (take === 0) continue;
    if (left <= 0) await tx.delete(deployables).where(eq(deployables.id, row.id));
    else await tx.update(deployables).set({ quantity: left }).where(eq(deployables.id, row.id));
  }

  // Hull spec §3.3: shields first, overflow spills to hull ×1.5; hull 0 destroys.
  // #370 survival floor: a low-tier hull that would die here keeps 1 hull
  // (once). The ship catalog is only read when the hit would actually kill.
  let victimTier: number | null = null;
  if (applyDamageWithHullSpill({ shields: ship.shields, hull: ship.hull }, result.damage).destroyed) {
    const shipCatalog = await getShipCatalog(tx as never, player.galaxyId);
    victimTier = shipCatalog.classes.find((c) => c.key === ship.classKey)?.tier ?? null;
  }
  const applied = applyMineDamage({ shields: ship.shields, hull: ship.hull }, result.damage, victimTier, catalog);
  if (applied.destroyed) {
    await destroyShipAndEjectPod(tx, { player, shipId: ship.id, cause: "ordnance_trigger" });
  } else {
    await tx.update(ships).set({ shields: applied.shields, hull: applied.hull }).where(eq(ships.id, ship.id));
  }
  // WHO laid the field. The owner was already joined in for the corp
  // friendly-fire filter and simply never reached the payload, so a captain
  // could lose a 250,000-credit hull to a minefield and have no way to learn
  // who killed them — the cheapest kill in the game was also the most
  // anonymous. `mineRows` is pre-filtered to exclude the victim and their
  // corp, so any row here is a genuine hostile owner.
  const layer = mineRows[0];
  const [layerRow] = layer
    ? await tx.select({ handle: players.handle }).from(players).where(eq(players.id, layer.ownerPlayerId)).limit(1)
    : [undefined];
  await tx.insert(outboxEvents).values({
    galaxyId: player.galaxyId,
    playerId: player.id,
    eventType: "OrdnanceTriggered",
    payload: {
      sectorNumber: player.sectorNumber,
      minesTriggered: result.triggered,
      mineDamage: result.damage,
      hullDamage: applied.hullLoss,
      shipDestroyed: applied.destroyed,
      survivalFloor: applied.floored,
      ownerPlayerId: layer?.ownerPlayerId ?? null,
      ownerHandle: layerRow?.handle ?? null,
    },
  });

  // A minefield kill is a kill. It used to bypass settlement entirely: no
  // kill for the layer, no death for the victim, no public story — the one
  // way to remove a player from the board with no consequence and no record.
  // (The victim's death is counted by the pod, destruction.ts.)
  if (applied.destroyed && layer) {
    await tx
      .update(players)
      .set({ stats: dsql`jsonb_set(${players.stats}, '{kills}', to_jsonb(coalesce((${players.stats}->>'kills')::int, 0) + 1))` })
      .where(eq(players.id, layer.ownerPlayerId));
    // PUBLIC (playerId null, no corpId): the galaxy learns a minefield took a
    // ship, the same way it learns about a PvP battle.
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: null,
      eventType: "ShipMined",
      payload: {
        sectorNumber: player.sectorNumber,
        victimHandle: player.handle,
        ownerHandle: layerRow?.handle ?? null,
        mineDamage: result.damage,
      },
    });
  }
  // THE LAYER'S REPORT — private to whoever owns the field.
  //
  // A mine trigger wrote two events: the victim's private receipt and a
  // public story. The person who laid the field got nothing personal — the
  // only kill path in the game where the killer is not told. Compare
  // settleCombatOutcome, which writes a private CombatResolved to BOTH
  // participants. It also left the owner blind to their field being spent.
  //
  // Kills always report. Mere damage COALESCES per owner+sector over the
  // same 15-minute window the progression brags use — a busy field would
  // otherwise be its own noise problem, which is the sighting-rumor lesson.
  if (layer) {
    const remaining = remainingByOwner.get(layer.ownerPlayerId) ?? 0;
    let shouldReport = applied.destroyed;
    if (!shouldReport) {
      const [recent] = await tx
        .select({ n: dsql<number>`count(*)::int` })
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.playerId, layer.ownerPlayerId),
            eq(outboxEvents.eventType, "OrdnanceFieldReport"),
            dsql`${outboxEvents.createdAt} >= now() - interval '15 minutes'`,
            dsql`${outboxEvents.payload} ->> 'sectorNumber' = ${String(player.sectorNumber)}`
          )
        );
      shouldReport = (recent?.n ?? 0) === 0;
    }
    if (shouldReport) {
      // PRIVATE to the layer, plus corp mates who did not plant (#614) —
      // "corp put mines" used to mean only the planter heard the detonation.
      const fieldPayload = {
        sectorNumber: player.sectorNumber,
        victimHandle: player.handle,
        minesTriggered: result.triggered,
        mineDamage: result.damage,
        shipDestroyed: applied.destroyed,
        minesRemaining: remaining,
        ownerPlayerId: layer.ownerPlayerId,
        ownerHandle: layerRow?.handle ?? null,
      };
      const fieldRows: Array<{ galaxyId: string; playerId: string; eventType: string; payload: Record<string, unknown> }> = [
        {
          galaxyId: player.galaxyId,
          playerId: layer.ownerPlayerId,
          eventType: "OrdnanceFieldReport",
          payload: { ...fieldPayload, role: "owner" },
        },
      ];
      if (layer.ownerCorpId) {
        const mates = await corpMatePlayerIds(tx, layer.ownerCorpId, [layer.ownerPlayerId]);
        for (const mateId of mates) {
          fieldRows.push({
            galaxyId: player.galaxyId,
            playerId: mateId,
            eventType: "OrdnanceFieldReport",
            payload: { ...fieldPayload, role: "corp" },
          });
        }
      }
      await tx.insert(outboxEvents).values(fieldRows);
    }
  }

  return {
    minesTriggered: result.triggered,
    mineDamage: result.damage,
    hullDamage: applied.hullLoss,
    shipDestroyed: applied.destroyed,
    survivalFloor: applied.floored,
  };
}

/** Hostile (non-own, non-corp-mate) stacks sharing a sector with the player. */
async function hostileStacksHere(tx: Pick<Tx, "select">, player: PlayerRow) {
  const rows = await tx
    .select({
      id: deployables.id,
      kind: deployables.kind,
      quantity: deployables.quantity,
      ownerPlayerId: deployables.ownerPlayerId,
      ownerCorpId: players.corpId,
    })
    .from(deployables)
    .innerJoin(players, eq(players.id, deployables.ownerPlayerId))
    .where(and(eq(deployables.galaxyId, player.galaxyId), eq(deployables.sectorNumber, player.sectorNumber)));
  return rows.filter((r) => r.ownerPlayerId !== player.id && !(player.corpId && r.ownerCorpId === player.corpId));
}

export interface OrdnanceAttackPreview {
  stacks: Array<{ kind: string; name: string; quantity: number }>;
  hostileUnits: number;
  playerPower: number;
  ordnancePower: number;
  winChance: number;
  swing: number;
  turnCost: number;
  canAttack: boolean;
  blockedReason: string | null;
}

/**
 * Pre-attack readout — the same power maths the attack runs, minus the roll.
 * Read-only: no turns, no writes, no RNG. The client never computes odds.
 */
export async function previewOrdnanceAttack(
  db: Db,
  input: { player: PlayerRow; catalog: OrdnanceCatalog; turnCost: number }
): Promise<OrdnanceAttackPreview> {
  const { player, catalog, turnCost } = input;
  const hostile = await hostileStacksHere(db, player);
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  const byKind = new Map<string, number>();
  for (const row of hostile) byKind.set(row.kind, (byKind.get(row.kind) ?? 0) + row.quantity);
  const stacks = [...byKind.entries()].map(([kind, quantity]) => ({
    kind,
    name: catalog.types.find((t) => t.key === kind)?.name ?? kind,
    quantity,
  }));
  const hostileUnits = stacks.reduce((sum, s) => sum + s.quantity, 0);
  const playerPower = ship ? shipOrdnancePower(ship) : 0;
  const enemyPower = ordnancePower(stacks, catalog);
  let blockedReason: string | null = null;
  if (!ship) blockedReason = noShipMessage(player);
  else if (hostileUnits === 0) blockedReason = "No hostile ordnance in this sector";
  else if (player.turns < turnCost) blockedReason = `Attacking costs ${turnCost} turn${turnCost === 1 ? "" : "s"}`;
  return {
    stacks,
    hostileUnits,
    playerPower,
    ordnancePower: enemyPower,
    winChance: ordnanceAttackBaseWinChance(playerPower, enemyPower),
    swing: catalog.attackSwing,
    turnCost,
    canAttack: blockedReason === null,
    blockedReason,
  };
}

export async function attackOrdnance(
  db: Db,
  input: { playerId: string; catalog: OrdnanceCatalog; rng?: () => number; turnCost?: number; now?: Date }
): Promise<{
  player: PlayerRow;
  won: boolean;
  destroyedUnits: number;
  winChance: number;
  shipDestroyed: boolean;
  losses: { fighters: number; shields: number; hullDamage: number };
}> {
  const now = input.now ?? new Date();
  const rng = input.rng ?? Math.random;
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new OrdnanceError("NOT_IN_GALAXY", "Not in an active season");
    // Aggressor immunity (pvpGates): you cannot act against others from
    // behind a shield. See aggressorImmunityViolation for why this lives
    // centrally rather than per-caller.
    {
      const immune = aggressorImmunityViolation(player, now);
      if (immune) throw new OrdnanceError("IMMUNE", immune.message);
    }
    await autoLaunch(tx, player.id); // attacking a field is hostile — the landing shield drops (#407)
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new OrdnanceError("NO_ACTIVE_SHIP", noShipMessage(player));

    const hostile = await hostileStacksHere(tx, player);
    if (hostile.length === 0) throw new OrdnanceError("NOTHING_THERE", "No hostile ordnance in this sector");
    // Every kind present must be in the catalog — an admin-added kind with no
    // row would silently weigh 0 and hand the attacker free odds.
    for (const row of hostile) typeOf(input.catalog, row.kind);

    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.ordnanceAttack, now);
    // Combat-weight powers: ship fighters ×2 + torps ×5 vs Σ count × (attack + defense).
    const playerPower = shipOrdnancePower(ship);
    const enemyPower = ordnancePower(hostile, input.catalog);
    const winChance = ordnanceAttackWinChance(playerPower, enemyPower, input.catalog, rng);
    const won = rng() < winChance;

    let destroyedUnits = 0;
    let shipDestroyed = false;
    const losses = { fighters: 0, shields: 0, hullDamage: 0 };
    // WHOSE field this was. `hostile` is pre-filtered to exclude the attacker
    // and their corp, so every row here belongs to a genuine opponent — and
    // until now not one of them was named anywhere or told anything.
    const byOwner = new Map<string, { units: number; kinds: Map<string, number> }>();
    for (const row of hostile) {
      const entry = byOwner.get(row.ownerPlayerId) ?? { units: 0, kinds: new Map<string, number>() };
      entry.units += row.quantity;
      entry.kinds.set(row.kind, (entry.kinds.get(row.kind) ?? 0) + row.quantity);
      byOwner.set(row.ownerPlayerId, entry);
    }
    // Deterministic principal owner: most units, ties broken by id. The
    // attacker's receipt names ONE captain (the payload shape the mine paths
    // established); the per-owner private events below name all of them.
    const ownerIds = [...byOwner.keys()].sort((a, b) => {
      const diff = (byOwner.get(b)?.units ?? 0) - (byOwner.get(a)?.units ?? 0);
      return diff !== 0 ? diff : a < b ? -1 : 1;
    });
    const handleRows = await tx
      .select({ id: players.id, handle: players.handle })
      .from(players)
      .where(inArray(players.id, ownerIds));
    const handleOf = new Map(handleRows.map((r) => [r.id, r.handle]));
    if (won) {
      destroyedUnits = hostile.reduce((sum, r) => sum + r.quantity, 0);
      await tx.delete(deployables).where(inArray(deployables.id, hostile.map((r) => r.id)));
    } else {
      // Hull spec §3.3: defeat = DEFEAT_LOSS_RATE fighters lost + pool damage
      // through the spill (v1 disabled + wiped shields/fighters — no more).
      const spill = applyDamageWithHullSpill(
        { shields: ship.shields, hull: ship.hull },
        Math.floor((ship.shields + ship.hull) * COMBAT_CONFIG.DEFEAT_LOSS_RATE)
      );
      losses.fighters = Math.floor(ship.fighters * COMBAT_CONFIG.DEFEAT_LOSS_RATE);
      losses.shields = ship.shields - spill.shields;
      losses.hullDamage = spill.hullLoss;
      if (spill.destroyed) {
        shipDestroyed = true;
        await destroyShipAndEjectPod(tx, { player, shipId: ship.id, cause: "ordnance_attack" });
      } else {
        await tx
          .update(ships)
          .set({
            fighters: Math.max(0, ship.fighters - losses.fighters),
            shields: spill.shields,
            hull: spill.hull,
          })
          .where(eq(ships.id, ship.id));
      }
    }
    const [updated] = await tx
      .update(players)
      .set({ ...turnFields, ...(shipDestroyed ? { turns: 0 } : {}) })
      .where(eq(players.id, player.id))
      .returning();
    const principal = ownerIds[0];
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "OrdnanceAttacked",
      payload: {
        sectorNumber: player.sectorNumber,
        won,
        destroyedUnits,
        winChance,
        // NAME THE OWNER. The attacker's receipt said only "you destroyed 8
        // units" — the field belonged to somebody, and the id was already in
        // hand. playerId AND handle: handles are renameable and reusable, so
        // the id is the durable half and the handle is what renders.
        ownerPlayerId: principal ?? null,
        ownerHandle: principal ? (handleOf.get(principal) ?? null) : null,
        ownerCount: ownerIds.length,
      },
    });
    // THE OWNERS' NOTICE — private, one per captain who lost units here.
    // Only a WIN destroys anything; a repelled attack leaves every stack
    // standing, which is not a loss to report (and `OrdnanceDestroyed` would
    // be a lie about a field that is still on the map). Corp mates who did
    // not own the stack get a witness copy (#614 turret/mine blow-up awareness).
    if (won && ownerIds.length > 0) {
      const ownerCorpOf = new Map(hostile.map((r) => [r.ownerPlayerId, r.ownerCorpId]));
      const destroyedRows: Array<{ galaxyId: string; playerId: string; eventType: string; payload: Record<string, unknown> }> = [];
      const alreadyNotified = new Set<string>(ownerIds);
      for (const ownerId of ownerIds) {
        const entry = byOwner.get(ownerId)!;
        const kinds = [...entry.kinds.entries()]
          .map(([kind, quantity]) => ({ kind, quantity }))
          .sort((a, b) => b.quantity - a.quantity || (a.kind < b.kind ? -1 : 1));
        const payload = {
          sectorNumber: player.sectorNumber,
          attackerPlayerId: player.id,
          attackerHandle: player.handle,
          units: entry.units,
          /** The heaviest kind lost — what the one-line description reads. */
          kind: kinds[0]?.kind ?? null,
          kinds,
          ownerPlayerId: ownerId,
          ownerHandle: handleOf.get(ownerId) ?? null,
        };
        destroyedRows.push({
          galaxyId: player.galaxyId,
          playerId: ownerId, // PRIVATE to the field's owner
          eventType: "OrdnanceDestroyed",
          payload: { ...payload, role: "owner" },
        });
        const corpId = ownerCorpOf.get(ownerId);
        if (corpId) {
          const mates = await corpMatePlayerIds(tx, corpId, [...alreadyNotified]);
          for (const mateId of mates) {
            alreadyNotified.add(mateId);
            destroyedRows.push({
              galaxyId: player.galaxyId,
              playerId: mateId,
              eventType: "OrdnanceDestroyed",
              payload: { ...payload, role: "corp" },
            });
          }
        }
      }
      await tx.insert(outboxEvents).values(destroyedRows);
    }
    return { player: updated!, won, destroyedUnits, winChance, shipDestroyed, losses };
  });
}

/** Own + corp ordnance across the galaxy (owners see their fields; buoys report arrivals via repos/sectorIntel). */
/**
 * Horizons the decay preview quotes (gap #40). A deployed stack shrinks on
 * the daily job with nothing in the UI saying so, which reads as a bug.
 */
export const ORDNANCE_DECAY_HORIZON_DAYS = [1, 7, 30] as const;

export async function listOrdnance(db: Db, player: PlayerRow, catalog: OrdnanceCatalog) {
  const mineOrCorp = player.corpId
    ? dsql`(${deployables.ownerPlayerId} = ${player.id} or ${players.corpId} = ${player.corpId})`
    : eq(deployables.ownerPlayerId, player.id);
  const rows = await db
    .select({
      sectorNumber: deployables.sectorNumber,
      kind: deployables.kind,
      quantity: deployables.quantity,
      ownerHandle: players.handle,
      expiresAt: deployables.expiresAt,
    })
    .from(deployables)
    .innerJoin(players, eq(players.id, deployables.ownerPlayerId))
    .where(and(eq(deployables.galaxyId, player.galaxyId), mineOrCorp));

  return rows.map((row) => {
    const type = catalog.types.find((t) => t.key === row.kind);
    const decayPerDay = type?.decayPerDay ?? 0;
    return {
      ...row,
      name: type?.name ?? row.kind,
      decayPerDay,
      // Projection and half-life both run the DOMAIN step the daily job runs.
      decayProjection: projectOrdnanceDecay(row.quantity, decayPerDay, [...ORDNANCE_DECAY_HORIZON_DAYS]),
      decayDaysToEmpty: ordnanceDecayDaysToEmpty(row.quantity, decayPerDay),
    };
  });
}

// ---------------------------------------------------------------------------
// #371 — mine recovery (owner) + minesweeping (Patrol-line T3+)
// ---------------------------------------------------------------------------

/** Hostile (non-own, non-corp) MINE rows here, id-ordered, locked when `lock`. */
async function hostileMineRows(tx: Tx | Db, player: PlayerRow, lock: boolean) {
  const q = tx
    .select({
      id: deployables.id,
      quantity: deployables.quantity,
      ownerPlayerId: deployables.ownerPlayerId,
      ownerCorpId: players.corpId,
    })
    .from(deployables)
    .innerJoin(players, eq(players.id, deployables.ownerPlayerId))
    .where(
      and(
        eq(deployables.galaxyId, player.galaxyId),
        eq(deployables.sectorNumber, player.sectorNumber),
        eq(deployables.kind, "mines")
      )
    )
    .orderBy(asc(deployables.id));
  // Same lock shape as applyEntryTriggers: the field rows only, never the
  // joined owner rows (players are always locked first).
  const rows = lock ? await q.for("update", { of: [deployables] }) : await q;
  return rows.filter((r) => r.ownerPlayerId !== player.id && !(player.corpId && r.ownerCorpId === player.corpId));
}

const sweepCostCopy = (torpsPerMine: number) =>
  `Sweeping costs ${torpsPerMine} torpedo${torpsPerMine === 1 ? "" : "es"} per mine`;
const notASweeperCopy = (minTier: number) => `Only Federation Patrol-line hulls of tier ${minTier}+ can sweep mines`;

/**
 * Recover your OWN mines in this sector back into inventory (#371): one
 * turn, any quantity up to the whole stack (default: all of it).
 *
 * ECONOMY NOTE: a recovered mine leaves the decay clock — inventory never
 * decays — so a mine is now a durable asset that only leaves the economy by
 * firing, being swept/attacked, or decaying WHILE deployed. Redeploying puts
 * it back on the daily decay.
 *
 * Not hostile (no aggressor-immunity gate), but handling ordnance in space
 * drops the cloak and the landing shield exactly as deploying does.
 */
export async function recoverMines(
  db: Db,
  input: { playerId: string; quantity?: number | undefined; turnCost?: number; now?: Date }
): Promise<{ player: PlayerRow; recovered: number; aboard: number; leftInField: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new OrdnanceError("NOT_IN_GALAXY", "Not in an active season");
    const [ship] = await tx
      .select({ id: ships.id })
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1);
    if (!ship) throw new OrdnanceError("NO_ACTIVE_SHIP", noShipMessage(player));
    const [field] = await tx
      .select({ id: deployables.id, quantity: deployables.quantity })
      .from(deployables)
      .where(
        and(
          eq(deployables.galaxyId, player.galaxyId),
          eq(deployables.sectorNumber, player.sectorNumber),
          eq(deployables.ownerPlayerId, player.id),
          eq(deployables.kind, "mines")
        )
      )
      .limit(1)
      .for("update");
    if (!field || field.quantity <= 0) throw new OrdnanceError("NOTHING_THERE", "You have no mines in this sector");
    const recovered = Math.min(field.quantity, input.quantity ?? field.quantity);
    const left = field.quantity - recovered;
    if (left <= 0) await tx.delete(deployables).where(eq(deployables.id, field.id));
    else await tx.update(deployables).set({ quantity: left }).where(eq(deployables.id, field.id));

    const itemKey = ordnanceItemKey("mines");
    const inventory = inventoryOf(player);
    inventory[itemKey] = (inventory[itemKey] ?? 0) + recovered;

    await breakCloak(tx, player.id);
    await autoLaunch(tx, player.id);
    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.ordnanceRecover, now);
    const [updated] = await tx
      .update(players)
      .set({ inventory, ...turnFields })
      .where(eq(players.id, player.id))
      .returning();
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "OrdnanceRecovered",
      payload: { kind: "mines", quantity: recovered, sectorNumber: player.sectorNumber, leftInField: left },
    });
    return { player: updated!, recovered, aboard: inventory[itemKey] ?? 0, leftInField: left };
  });
}

/**
 * Sweep HOSTILE mines (#371): Patrol-line hulls at mineSweep.minTier+ clear
 * one mine per `torpsPerMine` torpedoes, deterministically, for one turn.
 * Sweeping someone else's field is a hostile act: aggressor-immunity gated,
 * and it drops the sweeper's cloak and landing shield like any attack.
 * Owners get the same private OrdnanceDestroyed notice an attack writes
 * (with `swept: true`).
 */
export async function sweepMines(
  db: Db,
  input: { playerId: string; catalog: OrdnanceCatalog; quantity?: number | undefined; turnCost?: number; now?: Date }
): Promise<{ player: PlayerRow; swept: number; torpsSpent: number; minesRemaining: number }> {
  const now = input.now ?? new Date();
  const sweepCfg = mineSweepConfig(input.catalog);
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new OrdnanceError("NOT_IN_GALAXY", "Not in an active season");
    {
      const immune = aggressorImmunityViolation(player, now);
      if (immune) throw new OrdnanceError("IMMUNE", immune.message);
    }
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .for("update");
    if (!ship) throw new OrdnanceError("NO_ACTIVE_SHIP", noShipMessage(player));
    const shipCatalog = await getShipCatalog(tx as never, player.galaxyId);
    const shipClass = shipCatalog.classes.find((c) => c.key === ship.classKey);
    if (!canSweepMines(shipClass, input.catalog)) throw new OrdnanceError("NOT_A_SWEEPER", notASweeperCopy(sweepCfg.minTier));
    const hostile = await hostileMineRows(tx, player, true);
    const hostileMines = hostile.reduce((sum, r) => sum + r.quantity, 0);
    if (hostileMines === 0) throw new OrdnanceError("NOTHING_THERE", "No hostile mines in this sector");
    const swept = sweepableMines({ hostileMines, torps: ship.torps, requested: input.quantity }, input.catalog);
    if (swept === 0) throw new OrdnanceError("NO_TORPEDOES", sweepCostCopy(sweepCfg.torpsPerMine));
    const torpsSpent = swept * sweepCfg.torpsPerMine;

    let toClear = swept;
    const clearedByOwner = new Map<string, number>();
    for (const row of hostile) {
      if (toClear <= 0) break;
      const take = Math.min(row.quantity, toClear);
      toClear -= take;
      clearedByOwner.set(row.ownerPlayerId, (clearedByOwner.get(row.ownerPlayerId) ?? 0) + take);
      if (take === row.quantity) await tx.delete(deployables).where(eq(deployables.id, row.id));
      else await tx.update(deployables).set({ quantity: row.quantity - take }).where(eq(deployables.id, row.id));
    }
    await tx.update(ships).set({ torps: ship.torps - torpsSpent }).where(eq(ships.id, ship.id));

    await breakCloak(tx, player.id); // sweeping another captain's field is hostile
    await autoLaunch(tx, player.id);
    const turnFields = await spendTurns(tx, player, input.turnCost ?? TURN_COSTS.ordnanceSweep, now);
    const [updated] = await tx.update(players).set(turnFields).where(eq(players.id, player.id)).returning();
    await tx.insert(outboxEvents).values({
      galaxyId: player.galaxyId,
      playerId: player.id,
      eventType: "MinesSwept",
      payload: { sectorNumber: player.sectorNumber, swept, torpsSpent, minesRemaining: hostileMines - swept },
    });
    {
      // Same owner + corp-mate fan-out as ordnance.attack (#614).
      const ownerIds = [...clearedByOwner.keys()];
      const handleRows = await tx
        .select({ id: players.id, handle: players.handle, corpId: players.corpId })
        .from(players)
        .where(inArray(players.id, ownerIds));
      const metaOf = new Map(handleRows.map((r) => [r.id, r]));
      const destroyedRows: Array<{ galaxyId: string; playerId: string; eventType: string; payload: Record<string, unknown> }> = [];
      const alreadyNotified = new Set<string>(ownerIds);
      for (const [ownerId, units] of clearedByOwner) {
        const meta = metaOf.get(ownerId);
        const payload = {
          sectorNumber: player.sectorNumber,
          attackerPlayerId: player.id,
          attackerHandle: player.handle,
          units,
          kind: "mines",
          kinds: [{ kind: "mines", quantity: units }],
          swept: true,
          ownerPlayerId: ownerId,
          ownerHandle: meta?.handle ?? null,
        };
        destroyedRows.push({
          galaxyId: player.galaxyId,
          playerId: ownerId,
          eventType: "OrdnanceDestroyed",
          payload: { ...payload, role: "owner" },
        });
        if (meta?.corpId) {
          const mates = await corpMatePlayerIds(tx, meta.corpId, [...alreadyNotified]);
          for (const mateId of mates) {
            alreadyNotified.add(mateId);
            destroyedRows.push({
              galaxyId: player.galaxyId,
              playerId: mateId,
              eventType: "OrdnanceDestroyed",
              payload: { ...payload, role: "corp" },
            });
          }
        }
      }
      await tx.insert(outboxEvents).values(destroyedRows);
    }
    return { player: updated!, swept, torpsSpent, minesRemaining: hostileMines - swept };
  });
}

export interface MineActionsReadout {
  sectorNumber: number;
  ownMines: number;
  canRecover: boolean;
  recoverTurnCost: number;
  hostileMines: number;
  /** The active hull is Patrol-line at the sweep tier — the sweep control shows at all. */
  isSweeper: boolean;
  canSweep: boolean;
  /** How many one sweep would clear right now (field ∧ torpedoes). */
  sweepable: number;
  torpsPerMine: number;
  sweepTurnCost: number;
  /** Null when canSweep; otherwise the ONE thing in the way. */
  sweepBlockedReason: string | null;
}

/** Read-only: what the mine verbs would do here (the client never decides eligibility). */
export async function mineActions(
  db: Db,
  input: { player: PlayerRow; catalog: OrdnanceCatalog; recoverTurnCost: number; sweepTurnCost: number; now?: Date }
): Promise<MineActionsReadout> {
  const { player, catalog } = input;
  const now = input.now ?? new Date();
  const sweepCfg = mineSweepConfig(catalog);
  const [ship] = await db
    .select()
    .from(ships)
    .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
    .limit(1);
  const [own] = await db
    .select({ quantity: deployables.quantity })
    .from(deployables)
    .where(
      and(
        eq(deployables.galaxyId, player.galaxyId),
        eq(deployables.sectorNumber, player.sectorNumber),
        eq(deployables.ownerPlayerId, player.id),
        eq(deployables.kind, "mines")
      )
    )
    .limit(1);
  const hostile = await hostileMineRows(db, player, false);
  const hostileMines = hostile.reduce((sum, r) => sum + r.quantity, 0);
  const shipCatalog = ship ? await getShipCatalog(db, player.galaxyId) : null;
  const isSweeper = !!ship && canSweepMines(shipCatalog?.classes.find((c) => c.key === ship.classKey), catalog);
  const sweepable = ship ? sweepableMines({ hostileMines, torps: ship.torps }, catalog) : 0;
  let sweepBlockedReason: string | null = null;
  if (!ship) sweepBlockedReason = noShipMessage(player);
  else if (!isSweeper) sweepBlockedReason = notASweeperCopy(sweepCfg.minTier);
  else if (hostileMines === 0) sweepBlockedReason = "No hostile mines in this sector";
  else if (sweepable === 0) sweepBlockedReason = sweepCostCopy(sweepCfg.torpsPerMine);
  else if (player.turns < input.sweepTurnCost) {
    sweepBlockedReason = `Sweeping costs ${input.sweepTurnCost} turn${input.sweepTurnCost === 1 ? "" : "s"}`;
  } else {
    const immune = aggressorImmunityViolation(player, now);
    if (immune) sweepBlockedReason = immune.message;
  }
  const ownMines = own?.quantity ?? 0;
  return {
    sectorNumber: player.sectorNumber,
    ownMines,
    canRecover: !!ship && ownMines > 0 && player.turns >= input.recoverTurnCost,
    recoverTurnCost: input.recoverTurnCost,
    hostileMines,
    isSweeper,
    canSweep: sweepBlockedReason === null,
    sweepable,
    torpsPerMine: sweepCfg.torpsPerMine,
    sweepTurnCost: input.sweepTurnCost,
    sweepBlockedReason,
  };
}
