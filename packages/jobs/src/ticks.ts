/**
 * The 4h tick jobs (S1.5) — every function is idempotent per boundary and
 * transactional per galaxy. pg-boss (apps/worker) schedules them; tests call
 * them directly; Cloud Scheduler's dead-man ping re-triggers via the worker
 * endpoint if the queue ever stalls.
 */
import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, sql as dsql } from "drizzle-orm";
import {
  bounties,
  corps,
  corpLedger,
  corpMembers,
  deployables,
  fleetMembers,
  fleets,
  galaxies,
  galaxyTicks,
  limpets,
  mercContracts,
  npcs,
  outboxEvents,
  pendingCombat,
  planets,
  players,
  ports,
  portStock,
  portStakes,
  seasons,
  seasonWarnings,
  sectorLinks,
  sectors,
  ships,
  type Db,
} from "@bbs/db";
import {
  bfsNextHop,
  buildAdjacency,
  corpJoinTolerance,
  decayOrdnanceStep,
  decayStanding,
  driftActionFor,
  dueSeasonWarnings,
  toCorpAlignment,
  driftRestock,
  exportDividend,
  armoryTorpProduction,
  garrisonCapFor,
  blendAvgCost,
  depositProduction,
  garrisonSeed,
  portLevyPerTick,
  splitPortLevy,
  regrowGarrison,
  getCycleBoundary,
  maxStatsFor,
  normalizeTech,
  npcAttritionOf,
  npcLifecycleOf,
  resolveWageTick,
  validateMercenariesConfig,
  pickRumorSector,
  pickTraderDestination,
  regenNpcStats,
  planetProduction,
  populationGrowth,
  upkeepDue,
  tradingPostRestockConfig,
  tradingPostSalesConfig,
  validateCaptureConfig,
  validatePlanetConfig,
  DEFAULT_FACTION_CONFIG,
  DEFAULT_IDLE_REAP_DAYS,
  DEFAULT_SEASON_CONFIG,
  type SeasonConfig,
  type SeasonScoringConfig,
  type CorpAlignmentConfig,
  type FactionConfig,
  type CaptureConfig,
  type MarketCatalog,
  type MercenariesConfig,
  type NamedNpcBehavior,
  type NpcTablesConfig,
  type OrdnanceCatalog,
  SIGHTING_COALESCE_MS,
  type PlanetConfig,
  type PlanetStructures,
  type ShipCatalog,
  FEED_RETENTION_DAYS,
  FEED_RETENTION_EXEMPT_TYPES,
  DEFAULT_CHAT_CONFIG,
  chatConfig,
  type MetaSocialConfig,
  factionWarrantAmount,
  type BountyConfig,
  type FactionBountySource,
  type ProgressionConfig,
} from "@bbs/domain";
import { recordCreditFlow } from "./credit-ledger.js";
import { getBountyConfig } from "./config.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Market tick (spec §5): drift stock to baseline per archetype rate; decay idle pressure. */
export async function runMarketTick(db: Db, galaxyId: string, market: MarketCatalog, now = new Date()): Promise<void> {
  const { currentBoundary } = getCycleBoundary(now);
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({
        portId: portStock.portId,
        commodity: portStock.commodity,
        stock: portStock.stock,
        baselineStock: portStock.baselineStock,
        pressure: portStock.pressure,
        lastTradeAt: portStock.lastTradeAt,
        archetype: ports.archetype,
      })
      .from(portStock)
      .innerJoin(ports, eq(ports.id, portStock.portId))
      .where(and(eq(ports.galaxyId, galaxyId), eq(ports.destroyed, false)))
      .for("update");
    for (const row of rows) {
      const archetype = market.archetypes.find((a) => a.key === row.archetype);
      if (!archetype) continue;
      const newStock = driftRestock(row.stock, row.baselineStock, archetype.restockRatePerTick);
      // Pressure decays only on IDLE ticks (v1: any trade that cycle cancels recovery).
      const idle = !row.lastTradeAt || row.lastTradeAt < currentBoundary;
      const newPressure = idle ? Math.max(0, row.pressure - market.tuning.pressureDecayPerTick) : row.pressure;
      if (newStock !== row.stock || newPressure !== row.pressure) {
        await tx
          .update(portStock)
          .set({ stock: newStock, pressure: newPressure })
          .where(and(eq(portStock.portId, row.portId), eq(portStock.commodity, row.commodity)));
      }
    }
  });
}

/**
 * Ordnance decay (spec §4): daily compounding q=floor(q×(1−rate)); expired
 * cloak fields die any tick.
 *
 * EVERY DELETION HERE TELLS ITS OWNER (provenance sweep). The job used to
 * remove expired deployables, expired limpets and decayed-to-nothing stacks
 * with no event at all, so an asset a captain bought, carried and placed
 * simply was not there next time they looked — indistinguishable from having
 * been shot off the map, or from a bug. The notices are BATCHED: one row per
 * owner per run, never one per deleted stack, because a tick sweeps every
 * galaxy and a per-row event would be its own feed-flood problem.
 */
export async function runOrdnanceDecay(
  db: Db,
  galaxyId: string,
  catalog: OrdnanceCatalog,
  opts: { daily: boolean; now?: Date } = { daily: false }
): Promise<void> {
  const now = opts.now ?? new Date();
  await db.transaction(async (tx) => {
    /** owner → what vanished, accumulated across BOTH deletion paths below. */
    const lostByOwner = new Map<string, { expired: number; decayed: number; kinds: Map<string, number>; sectors: Set<number> }>();
    const recordLoss = (
      ownerPlayerId: string,
      kind: string,
      sectorNumber: number,
      quantity: number,
      reason: "expired" | "decayed"
    ) => {
      const entry =
        lostByOwner.get(ownerPlayerId) ?? { expired: 0, decayed: 0, kinds: new Map<string, number>(), sectors: new Set<number>() };
      entry[reason] += quantity;
      entry.kinds.set(kind, (entry.kinds.get(kind) ?? 0) + quantity);
      entry.sectors.add(sectorNumber);
      lostByOwner.set(ownerPlayerId, entry);
    };

    const expiredStacks = await tx
      .delete(deployables)
      .where(and(eq(deployables.galaxyId, galaxyId), isNotNull(deployables.expiresAt), lte(deployables.expiresAt, now)))
      .returning({
        ownerPlayerId: deployables.ownerPlayerId,
        kind: deployables.kind,
        quantity: deployables.quantity,
        sectorNumber: deployables.sectorNumber,
      });
    for (const row of expiredStacks) recordLoss(row.ownerPlayerId, row.kind, row.sectorNumber, row.quantity, "expired");

    // Attached limpets expire N hours after latch (planted rows have no expiry).
    const expiredLimpets = await tx
      .delete(limpets)
      .where(and(eq(limpets.galaxyId, galaxyId), isNotNull(limpets.expiresAt), lte(limpets.expiresAt, now)))
      .returning({
        ownerPlayerId: limpets.ownerPlayerId,
        targetPlayerId: limpets.targetPlayerId,
        lastKnownSector: limpets.lastKnownSector,
      });

    if (opts.daily) {
      const rows = await tx.select().from(deployables).where(eq(deployables.galaxyId, galaxyId)).for("update");
      for (const row of rows) {
        const type = catalog.types.find((t) => t.key === row.kind);
        if (!type || type.decayPerDay <= 0) continue;
        // ONE step function, shared with the client-facing decay preview
        // (domain decayOrdnanceStep) — the projection cannot drift off the job.
        const decayed = decayOrdnanceStep(row.quantity, type.decayPerDay);
        if (decayed <= 0) {
          await tx.delete(deployables).where(eq(deployables.id, row.id));
          // Only a stack that decayed to NOTHING is news — a field losing 2%
          // of itself is the decay preview's job, not the feed's.
          recordLoss(row.ownerPlayerId, row.kind, row.sectorNumber, row.quantity, "decayed");
        } else if (decayed !== row.quantity) {
          await tx.update(deployables).set({ quantity: decayed }).where(eq(deployables.id, row.id));
        }
      }
    }

    if (lostByOwner.size > 0) {
      await tx.insert(outboxEvents).values(
        [...lostByOwner.entries()].map(([ownerPlayerId, entry]) => {
          const kinds = [...entry.kinds.entries()]
            .map(([kind, quantity]) => ({ kind, quantity }))
            .sort((a, b) => b.quantity - a.quantity || (a.kind < b.kind ? -1 : 1));
          return {
            galaxyId,
            playerId: ownerPlayerId, // PRIVATE to the owner
            eventType: "OrdnanceExpired",
            payload: {
              units: entry.expired + entry.decayed,
              expiredUnits: entry.expired,
              decayedUnits: entry.decayed,
              kind: kinds[0]?.kind ?? null,
              kinds,
              sectors: [...entry.sectors].sort((a, b) => a - b),
              sectorNumber: [...entry.sectors].sort((a, b) => a - b)[0] ?? null,
            },
          };
        })
      );
    }

    if (expiredLimpets.length > 0) {
      // One handle lookup for the whole batch — the marks are named because a
      // tracker that times out ON someone is the useful half of the news.
      const targetIds = [...new Set(expiredLimpets.map((r) => r.targetPlayerId).filter((id): id is string => id !== null))];
      const targetRows = targetIds.length
        ? await tx.select({ id: players.id, handle: players.handle }).from(players).where(inArray(players.id, targetIds))
        : [];
      const handleOf = new Map(targetRows.map((r) => [r.id, r.handle]));
      type Mark = { targetPlayerId: string; targetHandle: string | null; lastKnownSector: number | null };
      const byOwner = new Map<string, { count: number; targets: Map<string, Mark> }>();
      for (const row of expiredLimpets) {
        const entry = byOwner.get(row.ownerPlayerId) ?? { count: 0, targets: new Map<string, Mark>() };
        entry.count += 1;
        if (row.targetPlayerId) {
          entry.targets.set(row.targetPlayerId, {
            targetPlayerId: row.targetPlayerId,
            targetHandle: handleOf.get(row.targetPlayerId) ?? null,
            // The last position the tracker ever reported — the whole point
            // of the device, and the one thing still actionable once it dies.
            lastKnownSector: row.lastKnownSector,
          });
        }
        byOwner.set(row.ownerPlayerId, entry);
      }
      await tx.insert(outboxEvents).values(
        [...byOwner.entries()].map(([ownerPlayerId, entry]) => {
          const targets = [...entry.targets.values()];
          return {
            galaxyId,
            playerId: ownerPlayerId, // PRIVATE to the planter
            eventType: "LimpetExpired",
            payload: {
              count: entry.count,
              targets,
              targetHandle: targets[0]?.targetHandle ?? null,
              lastKnownSector: targets.length === 1 ? (targets[0]?.lastKnownSector ?? null) : null,
            },
          };
        })
      );
    }
  });
}

/** The two faction warrant sources whose heat decays (#415). */
export const DECAYING_BOUNTY_SOURCES: readonly FactionBountySource[] = ["federation", "pirate_syndicate"];

/**
 * A live faction warrant's amount as of `now` (#415): the row keeps the face
 * amount from the last offence; heat decay shrinks it along the √ curve (pure
 * domain `factionWarrantAmount`). Player-posted and system rows pass through.
 * ONE helper for every reader that shows or moves a warrant's money.
 */
export function warrantAmountNow(
  config: BountyConfig,
  row: { source: string; amount: number },
  targetStats: unknown,
  now: Date
): number {
  if (!(DECAYING_BOUNTY_SOURCES as readonly string[]).includes(row.source)) return row.amount;
  return factionWarrantAmount(
    config,
    row.amount,
    (targetStats ?? {}) as Record<string, number>,
    row.source as FactionBountySource,
    now.getTime()
  );
}

/**
 * Lapse faction warrants whose heat has decayed to zero (#415): status
 * `expired` — the same terminal state a player bounty reaches — so payoff,
 * arrest, hunter collection, the board and shoot-on-sight all agree it is
 * gone. Only the bounty row is written; stats are untouched (decayed heat is
 * already 0 by computation, and the next offence restarts from there).
 * Pass `targetPlayerId` to scope it to one player (lazy paths).
 */
export async function lapseDecayedWarrants(
  tx: Tx,
  input: { galaxyId: string; config: BountyConfig; now: Date; targetPlayerId?: string }
): Promise<number> {
  if (input.config.heatHalfLifeHours <= 0) return 0;
  const rows = await tx
    .select({ id: bounties.id, source: bounties.source, amount: bounties.amount, stats: players.stats })
    .from(bounties)
    .innerJoin(players, eq(players.id, bounties.targetPlayerId))
    .where(
      and(
        eq(bounties.galaxyId, input.galaxyId),
        eq(bounties.status, "active"),
        inArray(bounties.source, [...DECAYING_BOUNTY_SOURCES]),
        ...(input.targetPlayerId ? [eq(bounties.targetPlayerId, input.targetPlayerId)] : [])
      )
    );
  const lapsed = rows.filter((r) => warrantAmountNow(input.config, r, r.stats, input.now) <= 0).map((r) => r.id);
  if (lapsed.length === 0) return 0;
  await tx
    .update(bounties)
    .set({ status: "expired", resolvedAt: input.now })
    .where(and(inArray(bounties.id, lapsed), eq(bounties.status, "active")));
  return lapsed.length;
}

/**
 * Bounty expiry sweep (spec §7): expired player bounties refund their
 * posters; faction warrants whose heat has cooled to zero lapse (#415).
 */
export async function runBountySweep(db: Db, galaxyId: string, now = new Date()): Promise<void> {
  let bountyConfig: BountyConfig | null = null;
  try {
    bountyConfig = await getBountyConfig(db, galaxyId, now);
  } catch {
    bountyConfig = null; // no bounty config — the player-bounty leg still runs
  }
  await db.transaction(async (tx) => {
    if (bountyConfig) await lapseDecayedWarrants(tx, { galaxyId, config: bountyConfig, now });
    const expired = await tx
      .select()
      .from(bounties)
      .where(
        and(eq(bounties.galaxyId, galaxyId), eq(bounties.status, "active"), isNotNull(bounties.expiresAt), lte(bounties.expiresAt, now))
      )
      .for("update");
    for (const bounty of expired) {
      await tx.update(bounties).set({ status: "expired", resolvedAt: now }).where(eq(bounties.id, bounty.id));
      if (bounty.source === "player" && bounty.postedByPlayerId) {
        // ledger-exempt: an expired player bounty refunds its escrow to the poster (transfer).
        await tx
          .update(players)
          .set({ credits: dsql`${players.credits} + ${bounty.amount}` })
          .where(eq(players.id, bounty.postedByPlayerId));
      }
    }
  });
}

/**
 * Shield regen (hull spec §4 — replaces the v1 disabled auto-recovery):
 * EVERY ship below 50% of max shields regens to EXACTLY floor(max × 0.5);
 * ships at or above 50% are untouched. Max shields ride through maxStatsFor
 * (tier gains + shield_booster). Hull NEVER auto-heals — port repair only.
 */
export async function runShieldRegenTick(db: Db, galaxyId: string, shipCatalog: ShipCatalog, now = new Date()): Promise<void> {
  void now;
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ ship: ships, playerId: players.id })
      .from(ships)
      .innerJoin(players, eq(players.id, ships.playerId))
      .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)))
      .for("update");
    for (const { ship } of rows) {
      const shipClass = shipCatalog.classes.find((c) => c.key === ship.classKey);
      const maxShields = shipClass ? maxStatsFor(shipClass, normalizeTech(ship.upgrades)).shields : ship.shields;
      const floor50 = Math.floor(maxShields * 0.5);
      if (ship.shields >= floor50) continue;
      await tx.update(ships).set({ shields: floor50 }).where(eq(ships.id, ship.id));
    }
  });
}

/**
 * Mercenary wages (mercenaries & trader-interactions spec §2.3) — runs beside
 * the port upkeep sweep on the 4h boundary.
 *
 * WALLET only: mercs don't take IOUs and never touch the bank. A tick that
 * can't collect deserts the retinue on the spot; a funded tick that reaches
 * `maxContractTicks` pays and then expires. Both file the private
 * `MercsDeserted` note so the player learns why the card vanished.
 */
export async function processMercWages(
  db: Db,
  galaxyId: string,
  config: MercenariesConfig,
  now = new Date()
): Promise<{ paid: number; deserted: number; expired: number; credits: number }> {
  const errors = validateMercenariesConfig(config);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return db.transaction(async (tx) => {
    const contracts = await tx
      .select()
      .from(mercContracts)
      .where(eq(mercContracts.galaxyId, galaxyId))
      .for("update");
    let paid = 0;
    let deserted = 0;
    let expired = 0;
    let credits = 0;
    for (const contract of contracts) {
      const [player] = await tx.select().from(players).where(eq(players.id, contract.playerId)).for("update");
      if (!player || player.leftAt) {
        await tx.delete(mercContracts).where(eq(mercContracts.playerId, contract.playerId));
        continue;
      }
      const outcome = resolveWageTick(config, { tierKey: contract.tierKey, ticksPaid: contract.ticksPaid }, player.credits);
      if (outcome.charge > 0) {
        // SQL delta — a whole-row credits snapshot here would clobber
        // anything the player did between the SELECT and the UPDATE (v2.0.8).
        await tx
          .update(players)
          .set({ credits: dsql`${players.credits} - ${outcome.charge}` })
          .where(eq(players.id, player.id));
        await recordCreditFlow(tx, { galaxyId, category: "merc_wages", amount: outcome.charge, now });
        credits += outcome.charge;
        paid++;
      }
      if (outcome.end) {
        if (outcome.end === "expired") expired++;
        else deserted++;
        await tx.delete(mercContracts).where(eq(mercContracts.playerId, contract.playerId));
        await tx.insert(outboxEvents).values({
          galaxyId,
          playerId: player.id, // private
          eventType: "MercsDeserted",
          payload: { tierKey: contract.tierKey, faction: contract.faction, reason: outcome.end, wage: outcome.wage },
        });
      } else {
        await tx
          .update(mercContracts)
          .set({ ticksPaid: outcome.ticksPaid, lastPaidAt: now })
          .where(eq(mercContracts.playerId, contract.playerId));
      }
    }
    return { paid, deserted, expired, credits };
  });
}

/**
 * Port upkeep tick (conflict spec §3.4) — moved from apps/game (worker owns
 * it now). Held ports first collect the protection levy into the corp bank
 * (#358, minted — faucet `port_levy`), then pay upkeep from it; two misses
 * revert; garrisons regrow toward the seed and never lose fighters a holder
 * bought above it (#363); neutral ports REGROW toward the seed instead of
 * reseeding fully (#359); destroyed ports respawn.
 *
 * #364 lawful stakes: each staked port's levy is SPLIT first — every active
 * stakeholder is paid floor(levy × share) into their wallet (faucet
 * `port_stake_dividend`) and the holder collects only the remainder (faucet
 * `port_levy`). Σ dividends + holder = portLevyPerTick, so stakes never mint
 * beyond the levy. A neutral staked port pays its stakeholders' slices only.
 */
export async function processPortUpkeep(db: Db, galaxyId: string, config: CaptureConfig, now = new Date()): Promise<void> {
  const errors = validateCaptureConfig(config);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  await db.transaction(async (tx) => {
    const stockValueOf = async (portId: string): Promise<number> => {
      const [row] = await tx
        .select({ v: dsql<number>`coalesce(sum(${portStock.stock} * ${portStock.anchorBuy}), 0)::bigint` })
        .from(portStock)
        .where(eq(portStock.portId, portId));
      return Number(row?.v ?? 0);
    };

    /**
     * #364: pay this port's stakeholders their slices of `levy` and return
     * what is left for the holder. Departed captains' stakes sit idle (their
     * slice stays with the holder).
     */
    const payStakeDividends = async (port: { id: string; name: string }, levy: number): Promise<{ paid: number; holder: number }> => {
      if (levy <= 0) return { paid: 0, holder: Math.max(0, levy) };
      const stakes = await tx
        .select({ id: portStakes.id, playerId: portStakes.playerId, shareBp: portStakes.shareBp })
        .from(portStakes)
        .innerJoin(players, eq(players.id, portStakes.playerId))
        .where(and(eq(portStakes.portId, port.id), isNull(players.leftAt)))
        .orderBy(portStakes.createdAt, portStakes.id);
      if (stakes.length === 0) return { paid: 0, holder: levy };
      const split = splitPortLevy(
        levy,
        stakes.map((s) => s.shareBp / 10_000)
      );
      let paid = 0;
      for (const [i, stake] of stakes.entries()) {
        const amount = split.dividends[i] ?? 0;
        if (amount <= 0) continue;
        await tx
          .update(players)
          .set({ credits: dsql`${players.credits} + ${amount}` })
          .where(eq(players.id, stake.playerId));
        await tx
          .update(portStakes)
          .set({ dividendsEarned: dsql`${portStakes.dividendsEarned} + ${amount}`, lastDividendAt: now })
          .where(eq(portStakes.id, stake.id));
        paid += amount;
        // PRIVATE away-summary receipt (#368): what this stake actually paid.
        await tx.insert(outboxEvents).values({
          galaxyId,
          playerId: stake.playerId,
          eventType: "PortStakeDividend",
          payload: { credits: amount, portId: port.id, portName: port.name },
        });
      }
      if (paid > 0) await recordCreditFlow(tx, { galaxyId, category: "port_stake_dividend", amount: paid, now });
      return { paid, holder: split.holder };
    };

    const held = await tx
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, galaxyId), isNotNull(ports.ownerCorpId), eq(ports.destroyed, false)))
      .for("update");
    // Ports whose levy (and so whose stake dividends) this tick already paid —
    // a held port that reverts below must not pay its partners twice.
    const paidThisTick = new Set<string>();
    for (const port of held) {
      paidThisTick.add(port.id);
      const stockValue = await stockValueOf(port.id);
      const due = upkeepDue(config, stockValue);
      const [lockedCorp] = await tx.select().from(corps).where(eq(corps.id, port.ownerCorpId!)).for("update");
      let corp = lockedCorp;
      // #358: the levy lands BEFORE upkeep is charged — NPC commerce pays the
      // holder, the holder pays the port's keep. A dissolved corp collects
      // nothing (the port reverts below). #364: stakeholders are paid their
      // slices out of the same levy first; the holder banks the remainder.
      const { holder: levy, paid: stakeDividends } = await payStakeDividends(port, portLevyPerTick(config, stockValue));
      if (corp && levy > 0) {
        const balanceAfter = corp.bankCredits + levy;
        // #389 Protection Racket: the season's levy tally rides the credit.
        await tx
          .update(corps)
          .set({ bankCredits: balanceAfter, levyCollected: dsql`${corps.levyCollected} + ${levy}` })
          .where(eq(corps.id, corp.id));
        await recordCreditFlow(tx, { galaxyId, category: "port_levy", amount: levy, now });
        await tx.insert(corpLedger).values({
          corpId: corp.id,
          galaxyId,
          action: "port_levy",
          amount: levy,
          detail: { portId: port.id, portName: port.name, balanceAfter, ...(stakeDividends > 0 ? { stakeDividends } : {}) },
        });
        corp = { ...corp, bankCredits: balanceAfter };
      }
      if (corp && corp.bankCredits >= due) {
        await tx.update(corps).set({ bankCredits: corp.bankCredits - due }).where(eq(corps.id, corp.id));
        await recordCreditFlow(tx, { galaxyId, category: "port_upkeep", amount: due, now });
        // Corp ledger (gap #27): upkeep is a silent treasury drain and the
        // road to delinquency — members must be able to see it. System
        // actor (no player did this), same tx as the debit.
        if (due > 0) {
          await tx.insert(corpLedger).values({
            corpId: corp.id,
            galaxyId,
            action: "port_upkeep",
            amount: -due,
            detail: { portId: port.id, portName: port.name, balanceAfter: corp.bankCredits - due },
          });
        }
        const seed = garrisonSeed(config, stockValue);
        await tx
          .update(ports)
          .set({
            delinquentTicks: 0,
            garrison: regrowGarrison(config, port.garrison, seed, true),
            garrisonShields: regrowGarrison(config, port.garrisonShields, Math.floor(seed * 0.5), true),
          })
          .where(eq(ports.id, port.id));
      } else {
        const ticks = port.delinquentTicks + 1;
        if (ticks >= config.delinquencyTicks || !corp) {
          const seed = garrisonSeed(config, stockValue);
          await tx
            .update(ports)
            // Provenance clears with the hold — those columns describe the
            // CURRENT holder, and the port has just gone neutral. (The
            // capture itself stays on record in the outbox + game_log.)
            .set({
              ownerCorpId: null,
              capturedAt: null,
              capturedByPlayerId: null,
              capturedByHandle: null,
              ownerCorpName: null,
              delinquentTicks: 0,
              garrison: seed,
              garrisonShields: Math.floor(seed * 0.5),
            })
            .where(eq(ports.id, port.id));
          await tx.insert(outboxEvents).values({
            galaxyId,
            playerId: null,
            eventType: "PortReverted",
            payload: {
              portId: port.id,
              portName: port.name,
              sectorNumber: port.sectorNumber,
              reason: corp ? "delinquent" : "corp_dissolved",
            },
          });
        } else {
          await tx.update(ports).set({ delinquentTicks: ticks }).where(eq(ports.id, port.id));
        }
      }
    }
    const neutral = await tx
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, galaxyId), isNull(ports.ownerCorpId), eq(ports.destroyed, false), eq(ports.garrisonSeeded, true)))
      .for("update");
    for (const port of neutral) {
      // #359: regrow, don't reseed — a full reseed every 4h against a 1h
      // attack cooldown made solo capture mathematically impossible. The
      // capture window still closes at the boundary.
      const seed = garrisonSeed(config, await stockValueOf(port.id));
      await tx
        .update(ports)
        .set({
          garrison: regrowGarrison(config, port.garrison, seed, false),
          garrisonShields: regrowGarrison(config, port.garrisonShields, Math.floor(seed * 0.5), false),
          capturableUntil: null,
        })
        .where(eq(ports.id, port.id));
    }
    // #364: a NEUTRAL staked port has no holder to collect its levy — its
    // stakeholders still draw their slices (and only those are minted).
    const stakedNeutral = await tx
      .selectDistinct({ id: ports.id, name: ports.name })
      .from(ports)
      .innerJoin(portStakes, eq(portStakes.portId, ports.id))
      .where(and(eq(ports.galaxyId, galaxyId), isNull(ports.ownerCorpId), eq(ports.destroyed, false)));
    for (const port of stakedNeutral) {
      if (paidThisTick.has(port.id)) continue;
      await payStakeDividends(port, portLevyPerTick(config, await stockValueOf(port.id)));
    }
    const destroyed = await tx
      .select()
      .from(ports)
      .where(and(eq(ports.galaxyId, galaxyId), eq(ports.destroyed, true), isNotNull(ports.respawnAt)))
      .for("update");
    for (const port of destroyed) {
      if (port.respawnAt! <= now) {
        await tx
          .update(ports)
          .set({ destroyed: false, respawnAt: null, garrisonSeeded: false, garrison: 0, garrisonShields: 0 })
          .where(eq(ports.id, port.id));
      }
    }
  });
}

/**
 * Fleet detach on discharge — the same three lines `repos/fleet.ts`
 * `detachFromFleets` runs (a leader's departure dissolves the fleet, members
 * cascade); duplicated here only because @bbs/jobs cannot import apps/game.
 */
async function detachFromFleets(tx: Tx, playerId: string): Promise<void> {
  const [membership] = await tx.select().from(fleetMembers).where(eq(fleetMembers.playerId, playerId)).limit(1);
  if (!membership) return;
  const [fleet] = await tx.select().from(fleets).where(eq(fleets.id, membership.fleetId)).limit(1);
  if (fleet && fleet.leaderPlayerId === playerId) {
    await tx.delete(fleets).where(eq(fleets.id, fleet.id)); // members cascade
    return;
  }
  await tx.delete(fleetMembers).where(and(eq(fleetMembers.fleetId, membership.fleetId), eq(fleetMembers.playerId, playerId)));
}

/**
 * Corp banner drift (corp alignment spec §3.3) — grace, then discharge.
 *
 * A member whose alignment crosses their corp's hostility ceiling is NOT
 * kicked instantly (one bad trade would eject a founder). This tick stamps
 * `outOfBannerSince` and warns them privately; coming back inside the
 * ceiling clears the stamp; at `driftGraceTicks` (48h) they are discharged
 * exactly as `leaveCorp` removes them — no standing loss, no alignment
 * change, no credit penalty, planets untouched (they're player-owned).
 *
 * The LEADER is never auto-discharged: at expiry the CORP's banner flips to
 * `independent` instead (free, no cooldown consumed, public feed row).
 * Dissolving a corp because its founder went pirate would destroy the bank
 * and the ports for everyone else.
 *
 * `enabled: false` ⇒ the whole pass is a no-op (§11.11).
 */
export async function processCorpBannerDrift(
  db: Db,
  galaxyId: string,
  config: CorpAlignmentConfig,
  factions: FactionConfig = DEFAULT_FACTION_CONFIG,
  now = new Date()
): Promise<{ stamped: number; cleared: number; discharged: number; bannersFlipped: number }> {
  const result = { stamped: 0, cleared: 0, discharged: 0, bannersFlipped: 0 };
  if (!config.enabled) return result;
  const tolerance = corpJoinTolerance(config, factions);

  await db.transaction(async (tx) => {
    const roster = await tx
      .select({
        corpId: corpMembers.corpId,
        playerId: corpMembers.playerId,
        role: corpMembers.role,
        outOfBannerSince: corpMembers.outOfBannerSince,
        alignment: players.alignment,
        handle: players.handle,
        banner: corps.alignment,
        corpName: corps.name,
      })
      .from(corpMembers)
      .innerJoin(corps, eq(corps.id, corpMembers.corpId))
      .innerJoin(players, eq(players.id, corpMembers.playerId))
      .where(and(eq(corps.galaxyId, galaxyId), isNull(players.leftAt)))
      .for("update", { of: [corpMembers] });

    // A leader flip retires the banner mid-pass; later members of the same
    // corp are then judged against `independent`, which never refuses.
    const flipped = new Set<string>();

    for (const row of roster) {
      const banner = flipped.has(row.corpId) ? "independent" : toCorpAlignment(row.banner);
      const isLeader = row.role === "leader";
      const action = driftActionFor(
        config,
        { alignment: row.alignment, isLeader, outOfBannerSince: row.outOfBannerSince },
        banner,
        tolerance,
        now
      );
      if (action === "none") continue;

      const memberWhere = and(eq(corpMembers.corpId, row.corpId), eq(corpMembers.playerId, row.playerId));
      if (action === "stamp") {
        await tx.update(corpMembers).set({ outOfBannerSince: now }).where(memberWhere);
        result.stamped++;
        // PRIVATE warning to the member (playerId set, no payload.corpId).
        await tx.insert(outboxEvents).values({
          galaxyId,
          playerId: row.playerId,
          eventType: "CorpBannerDrift",
          payload: {
            corpName: row.corpName,
            banner,
            alignment: row.alignment,
            tolerance,
            graceTicks: config.driftGraceTicks,
            isLeader,
          },
        });
      } else if (action === "clear") {
        await tx.update(corpMembers).set({ outOfBannerSince: null }).where(memberWhere);
        result.cleared++;
        await tx.insert(outboxEvents).values({
          galaxyId,
          playerId: row.playerId,
          eventType: "CorpBannerCleared",
          payload: { corpName: row.corpName, banner, alignment: row.alignment },
        });
      } else if (action === "discharge") {
        await tx.delete(corpMembers).where(memberWhere);
        await tx.update(players).set({ corpId: null }).where(eq(players.id, row.playerId));
        // Fleets are corp formations — membership never outlives the tie
        // (same rule leaveCorp/kickMember apply via repos/fleet.ts).
        await detachFromFleets(tx, row.playerId);
        result.discharged++;
        await tx.insert(outboxEvents).values({
          galaxyId,
          playerId: row.playerId,
          eventType: "CorpMemberDischarged",
          payload: { corpName: row.corpName, banner, alignment: row.alignment },
        });
        // Corp lane (payload.corpId) — being thrown out of a crew is corp
        // business, never a public story.
        await tx.insert(outboxEvents).values({
          galaxyId,
          playerId: null,
          eventType: "CorpRosterChanged",
          payload: { corpId: row.corpId, reason: "discharged", handle: row.handle },
        });
      } else if (action === "flip_banner") {
        flipped.add(row.corpId);
        await tx.update(corpMembers).set({ outOfBannerSince: null }).where(memberWhere);
        // Free and cooldown-exempt: alignmentChangedAt is deliberately NOT
        // stamped, so this forced retreat never consumes the leader's own
        // 7-day flip window.
        await tx.update(corps).set({ alignment: "independent" }).where(eq(corps.id, row.corpId));
        result.bannersFlipped++;
        await tx.insert(outboxEvents).values({
          galaxyId,
          playerId: null,
          eventType: "CorpBannerChanged",
          payload: {
            bannerCorpId: row.corpId,
            corpName: row.corpName,
            from: banner,
            to: "independent",
            fee: 0,
            byHandle: row.handle,
            reason: "leader_drift",
            outOfTolerance: 0,
          },
        });
        await tx.insert(outboxEvents).values({
          galaxyId,
          playerId: null,
          eventType: "CorpRosterChanged",
          payload: { corpId: row.corpId, reason: "banner_changed", alignment: "independent" },
        });
      }
    }
  });
  return result;
}

/** Planet production tick — moved from apps/game (worker owns it now). */
export async function runPlanetProductionTick(db: Db, galaxyId: string, config: PlanetConfig, now = new Date()): Promise<void> {
  const errors = validatePlanetConfig(config);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  await db.transaction(async (tx) => {
    const owned = await tx
      .select()
      .from(planets)
      .where(and(eq(planets.galaxyId, galaxyId), isNotNull(planets.ownerPlayerId)))
      .for("update");
    const exportsByOwner = new Map<string, number>();
    // #368 away-summary receipt per owner: what this tick stored / dropped.
    const outputByOwner = new Map<string, { units: number; dropped: number }>();
    for (const planet of owned) {
      if (planet.nextTick && planet.nextTick > now) continue;
      const [sector] = await tx
        .select({ region: sectors.region })
        .from(sectors)
        .where(and(eq(sectors.galaxyId, galaxyId), eq(sectors.number, planet.sectorNumber)))
        .limit(1);
      const structures = planet.structures as PlanetStructures;
      const output = planetProduction(config, {
        structures,
        population: planet.population,
        populationCap: planet.populationCap,
        region: sector?.region ?? "middle",
      });
      const garrisonCap = garrisonCapFor(config, structures);
      const fighters = Math.min((structures.barracks ?? 0) * config.fightersPerBarracksLevel, garrisonCap - planet.garrison);
      // AUTO-COLLECT (ruling 2026-09-22): the cycle lands straight in storage
      // up to the cap; what does not fit is dropped (planets.info says so).
      // A row still staged from before the ruling (productionReady) flushes
      // its staged batch in the same deposit so the switch loses nothing.
      const staged = planet.productionReady ? ((planet.dailyOutput ?? {}) as Record<string, number>) : {};
      const cycle = {
        fuel: output.fuel + (staged.fuel ?? 0),
        organics: output.organics + (staged.organics ?? 0),
        equipment: output.equipment + (staged.equipment ?? 0),
      };
      const currentStorage = (planet.storage ?? {}) as Record<string, number>;
      const deposit = depositProduction(currentStorage, planet.storageCap, cycle);
      // Production enters at cost 0 (grown, not bought) — blend the basis so
      // a warehouse of purchased goods reports honest profit (storageCost doc).
      const storageCost = { ...((planet.storageCost ?? {}) as Record<string, number>) };
      for (const key of ["fuel", "organics", "equipment"] as const) {
        const have = currentStorage[key] ?? 0;
        if (deposit.deposited[key] > 0 && have > 0) {
          storageCost[key] = blendAvgCost(have, storageCost[key] ?? 0, deposit.deposited[key], 0);
        }
      }
      await tx
        .update(planets)
        .set({
          storage: deposit.storage,
          storageCost,
          // The record of THIS cycle's output (what landed); nothing is staged.
          dailyOutput: deposit.deposited,
          productionReady: false,
          nextTick: getCycleBoundary(now).nextBoundary,
          population: populationGrowth(config, planet.population, planet.populationCap, structures),
          garrison: planet.garrison + Math.max(0, fighters),
          // #376: the barracks also fills the armory with torpedoes (capped by barracks level).
          armoryTorps: planet.armoryTorps + armoryTorpProduction(config, structures, planet.armoryTorps),
        })
        .where(eq(planets.id, planet.id));
      // #354: the dividend pays only on fresh units that LANDED — a full
      // warehouse drops the cycle and pays nothing until it is emptied.
      const out = outputByOwner.get(planet.ownerPlayerId!) ?? { units: 0, dropped: 0 };
      out.units += deposit.deposited.fuel + deposit.deposited.organics + deposit.deposited.equipment;
      out.dropped += deposit.dropped.fuel + deposit.dropped.organics + deposit.dropped.equipment;
      outputByOwner.set(planet.ownerPlayerId!, out);
      exportsByOwner.set(
        planet.ownerPlayerId!,
        (exportsByOwner.get(planet.ownerPlayerId!) ?? 0) + exportDividend(config, output, deposit.deposited)
      );
    }
    const receipts: Array<typeof outboxEvents.$inferInsert> = [];
    for (const [ownerId, owed] of exportsByOwner) {
      let credits = 0;
      if (owed > 0) {
        const paid = await tx
          .update(players)
          .set({
            bankCredits: dsql`${players.bankCredits} + ${owed}`,
            // #389 Colonist: the season's export dividend tally (stat, never a mechanic).
            stats: dsql`jsonb_set(${players.stats}, '{planetExportBanked}', to_jsonb(coalesce((${players.stats}->>'planetExportBanked')::bigint, 0) + ${owed}))`,
          })
          .where(and(eq(players.id, ownerId), isNull(players.leftAt)))
          .returning({ id: players.id });
        if (paid.length > 0) {
          await recordCreditFlow(tx, { galaxyId, category: "planet_export", amount: owed, now });
          credits = owed;
        }
      }
      const out = outputByOwner.get(ownerId) ?? { units: 0, dropped: 0 };
      if (credits > 0 || out.units > 0 || out.dropped > 0) {
        // PRIVATE receipt (#368): the dividend the owner was actually paid.
        receipts.push({ galaxyId, playerId: ownerId, eventType: "PlanetOutputBanked", payload: { credits, ...out } });
      }
    }
    if (receipts.length > 0) await tx.insert(outboxEvents).values(receipts);
  });
}

/** Daily standing decay (factions spec §3: 1%/day config knob — standing needs upkeep). */
export async function runStandingDecay(
  db: Db,
  galaxyId: string,
  now = new Date(),
  factions: FactionConfig = DEFAULT_FACTION_CONFIG
): Promise<void> {
  void now;
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: players.id, standing: players.standing })
      .from(players)
      .where(and(eq(players.galaxyId, galaxyId), isNull(players.leftAt)))
      .for("update");
    for (const row of rows) {
      const standing = (row.standing ?? {}) as Record<string, number>;
      const decayed: Record<string, number> = {};
      let changed = false;
      for (const [key, value] of Object.entries(standing)) {
        decayed[key] = decayStanding(value, factions);
        if (decayed[key] !== value) changed = true;
      }
      if (changed) await tx.update(players).set({ standing: decayed }).where(eq(players.id, row.id));
    }
  });
}

/**
 * Corp chat retention (meta-social spec §1): keep the last 500 messages OR
 * 14 days, whichever is LARGER — a row dies only when it is both beyond the
 * newest 500 of its corp and older than 14 days. Daily.
 */
export async function runCorpChatRetention(
  db: Db,
  galaxyId: string,
  now = new Date(),
  retention: { messages: number; days: number } = DEFAULT_CHAT_CONFIG.retention.corp
): Promise<number> {
  const result = await db.execute(dsql`
    delete from corp_messages cm using (
      select id from (
        select id, created_at, row_number() over (partition by corp_id order by id desc) as rn
        from corp_messages where galaxy_id = ${galaxyId}
      ) ranked
      where ranked.rn > ${retention.messages} and ranked.created_at < ${new Date(now.getTime() - retention.days * 24 * 3_600_000).toISOString()}::timestamptz
    ) doomed
    where cm.id = doomed.id
  `);
  return (result as unknown as { count?: number }).count ?? 0;
}

/**
 * Feed retention (meta-social spec §4, wired in comms-hub v0.3 leg 2 — it
 * was specified in July and never built). The outbox is the ENGINE bus, so
 * every PlayerMoved/TradeExecuted row lives here too; nothing had ever
 * deleted one. Rule: a PROCESSED row older than FEED_RETENTION_DAYS dies
 * unless its type is exempt (critical / season / admin — the domain list) or
 * it is pinned. Batched with a per-run cap so the first prod run is a series
 * of short deletes, not one table-locking sweep. Daily.
 */
export const FEED_RETENTION_BATCH = 5_000;
export const FEED_RETENTION_MAX_PER_RUN = 100_000;

export async function runFeedRetention(
  db: Db,
  galaxyId: string,
  now = new Date(),
  opts: { days?: number; maxPerRun?: number; batch?: number } = {}
): Promise<number> {
  const cutoff = new Date(now.getTime() - (opts.days ?? FEED_RETENTION_DAYS) * 24 * 3_600_000).toISOString();
  // One bound parameter per type: the driver would turn a JS array into a
  // record tuple, which Postgres cannot cast to text[].
  const exempt = dsql.join([...FEED_RETENTION_EXEMPT_TYPES].map((t) => dsql`${t}`), dsql`, `);
  const cap = opts.maxPerRun ?? FEED_RETENTION_MAX_PER_RUN;
  const batch = opts.batch ?? FEED_RETENTION_BATCH;
  let deleted = 0;
  while (deleted < cap) {
    const result = await db.execute(dsql`
      delete from outbox_events oe using (
        select o.id from outbox_events o
        left join feed_pins fp on fp.event_id = o.id
        where o.galaxy_id = ${galaxyId}
          and o.processed_at is not null
          and o.created_at < ${cutoff}::timestamptz
          and o.event_type not in (${exempt})
          and fp.event_id is null
        order by o.id
        limit ${batch}
      ) doomed
      where oe.id = doomed.id
    `);
    const n = (result as unknown as { count?: number }).count ?? 0;
    deleted += n;
    if (n < batch) break;
  }
  return deleted;
}

/** Galaxy posts retention (v0.3 §4 chat.retention.galaxy) — same larger-of rule as corp chat. Daily. */
export async function runGalaxyChatRetention(
  db: Db,
  galaxyId: string,
  now = new Date(),
  retention: { messages: number; days: number } = DEFAULT_CHAT_CONFIG.retention.galaxy
): Promise<number> {
  const result = await db.execute(dsql`
    delete from galaxy_messages gm using (
      select id from (
        select id, created_at, row_number() over (order by id desc) as rn
        from galaxy_messages where galaxy_id = ${galaxyId}
      ) ranked
      where ranked.rn > ${retention.messages} and ranked.created_at < ${new Date(now.getTime() - retention.days * 24 * 3_600_000).toISOString()}::timestamptz
    ) doomed
    where gm.id = doomed.id
  `);
  return (result as unknown as { count?: number }).count ?? 0;
}

/** Hail retention per thread (v0.3 §4 chat.retention.hails) — same larger-of rule. Daily. */
export async function runHailRetention(
  db: Db,
  galaxyId: string,
  now = new Date(),
  retention: { messages: number; days: number } = DEFAULT_CHAT_CONFIG.retention.hails
): Promise<number> {
  const result = await db.execute(dsql`
    delete from hail_messages hm using (
      select m.id from (
        select m.id, m.created_at, row_number() over (partition by m.hail_id order by m.id desc) as rn
        from hail_messages m join hails h on h.id = m.hail_id where h.galaxy_id = ${galaxyId}
      ) m
      where m.rn > ${retention.messages} and m.created_at < ${new Date(now.getTime() - retention.days * 24 * 3_600_000).toISOString()}::timestamptz
    ) doomed
    where hm.id = doomed.id
  `);
  return (result as unknown as { count?: number }).count ?? 0;
}

/**
 * Corp ledger retention (gap #27) — the same shape as corp-chat retention
 * above, with numbers that respect what the ledger is FOR.
 *
 * A busy corp generates far more ledger rows than chat lines (every deposit,
 * withdrawal, promotion and policy edit), so an unbounded table is not an
 * option. But this is the accountability record: trimming it too eagerly
 * would hand back the very cover the table exists to remove. So the floor is
 * generous in both dimensions — the newest 2000 rows per corp are kept
 * FOREVER, and beyond that nothing is deleted until it is 90 days old. A row
 * only dies when it is both ancient and deeply buried, which in practice
 * means it outlives the season it belongs to.
 */
export async function runCorpLedgerRetention(db: Db, galaxyId: string, now = new Date()): Promise<number> {
  const result = await db.execute(dsql`
    delete from corp_ledger cl using (
      select id from (
        select id, created_at, row_number() over (partition by corp_id order by id desc) as rn
        from corp_ledger where galaxy_id = ${galaxyId}
      ) ranked
      where ranked.rn > 2000 and ranked.created_at < ${new Date(now.getTime() - 90 * 24 * 3_600_000).toISOString()}::timestamptz
    ) doomed
    where cl.id = doomed.id
  `);
  return (result as unknown as { count?: number }).count ?? 0;
}

/**
 * Presence stale sweep (meta-social §2): sessions normally delete with their
 * stream; an instance crash leaks rows, so anything past the TTL dies here.
 */
export async function runPresenceSweep(db: Db, now = new Date(), ttlMs = 5 * 60_000): Promise<void> {
  await db.execute(dsql`delete from presence_sessions where last_seen_at < ${new Date(now.getTime() - ttlMs).toISOString()}::timestamptz`);
}

/**
 * Season-ending countdown warnings (v1 `seasonCountdownSystem`) — FEED ONLY.
 *
 * Season end wipes everything but cosmetic prestige, so every active season
 * with a planned `endAt` posts a PUBLIC feed warning as the clock runs down
 * (7d / 3d / 24h / 1h by default; `season` game_config per galaxy).
 *
 * Idempotency does NOT ride the tick's boundary claim — it rides the
 * `season_warnings` unique index, so this pass is safe to call from any
 * trigger at any cadence: the 4h cycle, the Cloud Scheduler dead-man ping,
 * and the worker's 5-minute sweep (which is what makes the sub-4h
 * thresholds land on time) all race for the same row and exactly one wins.
 *
 * At most ONE warning per season per run: a late sweep announces the
 * tightest crossed threshold and records the looser ones silently, so the
 * feed never eats the whole countdown at once.
 */
export async function runSeasonWarnings(
  db: Db,
  opts: { now?: Date; config?: (galaxyId: string) => Promise<SeasonConfig> } = {}
): Promise<{ announced: Array<{ seasonId: string; thresholdKey: string }> }> {
  const now = opts.now ?? new Date();
  const due = await db
    .select({
      id: seasons.id,
      galaxyId: seasons.galaxyId,
      name: seasons.name,
      startAt: seasons.startAt,
      endAt: seasons.endAt,
      createdAt: seasons.createdAt,
    })
    .from(seasons)
    .where(and(eq(seasons.status, "active"), isNotNull(seasons.endAt), gt(seasons.endAt, now)));
  const announced: Array<{ seasonId: string; thresholdKey: string }> = [];
  for (const season of due) {
    const galaxyId = season.galaxyId ?? season.id;
    const config = opts.config ? await opts.config(galaxyId) : DEFAULT_SEASON_CONFIG;
    const fired = await db
      .select({ key: seasonWarnings.thresholdKey })
      .from(seasonWarnings)
      .where(eq(seasonWarnings.seasonId, season.id));
    const decision = dueSeasonWarnings({
      startAt: season.startAt ?? season.createdAt,
      endAt: season.endAt!,
      now,
      fired: fired.map((f) => f.key),
      config,
    });
    if (!decision.announce && decision.suppress.length === 0) continue;
    await db.transaction(async (tx) => {
      if (decision.suppress.length > 0) {
        await tx
          .insert(seasonWarnings)
          .values(decision.suppress.map((key) => ({ seasonId: season.id, thresholdKey: key, announced: false })))
          .onConflictDoNothing({ target: [seasonWarnings.seasonId, seasonWarnings.thresholdKey] });
      }
      const threshold = decision.announce;
      if (!threshold) return;
      // The claim IS the insert: a concurrent run that lost the race gets
      // zero rows back and posts nothing.
      const claimed = await tx
        .insert(seasonWarnings)
        .values({ seasonId: season.id, thresholdKey: threshold.key, announced: true })
        .onConflictDoNothing({ target: [seasonWarnings.seasonId, seasonWarnings.thresholdKey] })
        .returning({ key: seasonWarnings.thresholdKey });
      if (claimed.length === 0) return;
      await tx.insert(outboxEvents).values({
        galaxyId,
        playerId: null, // public lane
        eventType: "SeasonEndingSoon",
        payload: {
          seasonId: season.id,
          seasonName: season.name,
          threshold: threshold.key,
          label: threshold.label,
          remainingMs: season.endAt!.getTime() - now.getTime(),
          endAt: season.endAt!.toISOString(),
        },
      });
      announced.push({ seasonId: season.id, thresholdKey: threshold.key });
    });
  }
  return { announced };
}

/**
 * NPC living-world lifecycle (design option (b), "living-world lite"):
 *
 * - DESPAWN: transient (non-named) NPCs older than the config TTL die —
 *   fixes the rot bug where per-sector density caps (2 patrols / 3 pirates)
 *   saturated with stale spawns and encounters permanently stopped firing.
 *   NPCs referenced by a live pending_combat row are protected (a player is
 *   mid-decision on them); named NPCs are immune.
 * - WANDER: survivors have a config chance to move one linked hop, honoring
 *   territory hard blocks (no pirates into federation space, no patrols into
 *   pirate space) and destination density caps. Named NPCs wander too, but
 *   confined to their roam region band(s) and exempt from density caps
 *   (they are singular bosses, not crowd).
 * - TRADERS: transient traders walk one BFS hop per move toward a destination
 *   port sector (picked 3-10 hops out on their first tick); on arrival they
 *   dock (despawn). Robbing them mid-route works exactly as before.
 * - RUMORS: when a named NPC moves, its rumor frequency may emit a PUBLIC
 *   feed event placing it NEAR its new sector (rumorFuzzHops), never exactly.
 *
 * All knobs live on the npc_tables config (`lifecycle`, npcLifecycleOf).
 */
export async function runNpcLifecycleTick(
  db: Db,
  galaxyId: string,
  tables: NpcTablesConfig,
  opts: { now?: Date; rng?: () => number } = {}
): Promise<{ despawned: number; moved: number; docked: number; rumors: number }> {
  const now = opts.now ?? new Date();
  const rng = opts.rng ?? Math.random;
  const lifecycle = npcLifecycleOf(tables);
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(npcs).where(eq(npcs.galaxyId, galaxyId)).for("update");
    if (rows.length === 0) return { despawned: 0, moved: 0, docked: 0, rumors: 0 };

    // Live pending-combat references: a player is mid-decision — hands off.
    const protectedIds = new Set(
      (await tx.select({ npcId: pendingCombat.npcId }).from(pendingCombat).where(gt(pendingCombat.expiresAt, now))).map((r) => r.npcId)
    );

    // ── Despawn: transients past TTL (live ones AND old corpses). ──────────
    const cutoff = new Date(now.getTime() - lifecycle.ttlMinutes * 60_000);
    const doomed = rows.filter((r) => !r.named && r.createdAt < cutoff && !protectedIds.has(r.id));
    for (let i = 0; i < doomed.length; i += 500) {
      await tx.delete(npcs).where(inArray(npcs.id, doomed.slice(i, i + 500).map((r) => r.id)));
    }
    const doomedIds = new Set(doomed.map((r) => r.id));
    const survivors = rows.filter((r) => r.alive && !doomedIds.has(r.id));
    let moved = 0;
    let docked = 0;
    let rumors = 0;
    if (survivors.length === 0) return { despawned: doomed.length, moved, docked, rumors };

    // ── Regen: wounds heal back toward SPAWN strength (attrition ruling). ──
    // Persistent attrition would otherwise leave a much-fought boss crippled
    // forever; the knob is npc_tables.attrition.regenPerTick.
    const attrition = npcAttritionOf(tables);
    if (attrition.persistent && attrition.regenPerTick > 0) {
      for (const npc of survivors) {
        const healed = regenNpcStats(npc.stats as Record<string, number>, attrition.regenPerTick);
        if (healed) {
          await tx.update(npcs).set({ stats: healed }).where(eq(npcs.id, npc.id));
          npc.stats = healed; // keep the in-memory row honest for this sweep
        }
      }
    }

    // ── World shape (one load per galaxy — the tick is off-request). ───────
    const sectorRows = await tx
      .select({ number: sectors.number, region: sectors.region, territory: sectors.territory })
      .from(sectors)
      .where(eq(sectors.galaxyId, galaxyId));
    const sectorByNumber = new Map(sectorRows.map((s) => [s.number, s]));
    const linkRows = await tx
      .select({ fromSector: sectorLinks.fromSector, toSector: sectorLinks.toSector })
      .from(sectorLinks)
      .where(eq(sectorLinks.galaxyId, galaxyId));
    const adjacency = buildAdjacency(linkRows);
    const portSectors = new Set(
      (
        await tx
          .select({ sectorNumber: ports.sectorNumber })
          .from(ports)
          .where(and(eq(ports.galaxyId, galaxyId), eq(ports.destroyed, false)))
      ).map((r) => r.sectorNumber)
    );

    // Density bookkeeping follows each move within the tick.
    const counts = new Map<number, Record<string, number>>();
    for (const npc of survivors) {
      const bySector = counts.get(npc.sectorNumber) ?? {};
      bySector[npc.npcType] = (bySector[npc.npcType] ?? 0) + 1;
      counts.set(npc.sectorNumber, bySector);
    }
    const countAt = (sector: number, type: string) => counts.get(sector)?.[type] ?? 0;
    const trackMove = (from: number, to: number, type: string) => {
      const a = counts.get(from) ?? {};
      a[type] = Math.max(0, (a[type] ?? 0) - 1);
      counts.set(from, a);
      const b = counts.get(to) ?? {};
      b[type] = (b[type] ?? 0) + 1;
      counts.set(to, b);
    };

    // Stable order so injected RNG makes the whole sweep deterministic in tests.
    const ordered = [...survivors].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const npc of ordered) {
      const table = tables.types[npc.npcType];
      const behavior = (npc.behavior ?? {}) as NamedNpcBehavior;

      // Traveling traders: ensure a destination exists (spawn leg = first tick).
      let destination = npc.destinationSector;
      if (!npc.named && npc.npcType === "TRADER" && destination === null) {
        destination = pickTraderDestination(adjacency, npc.sectorNumber, portSectors, lifecycle, rng);
        if (destination !== null) {
          await tx.update(npcs).set({ destinationSector: destination }).where(eq(npcs.id, npc.id));
        }
      }

      if (rng() >= lifecycle.wanderChance) continue;
      if (protectedIds.has(npc.id)) continue; // a player is engaging it — stay put

      const blocked = (sector: number) => {
        const dest = sectorByNumber.get(sector);
        if (!dest) return true;
        if (table && table.blockedTerritories.includes(dest.territory)) return true; // territory hard block
        if (npc.named) {
          const band = behavior.roamRegions;
          if (band && band.length > 0 && !band.includes(dest.region)) return true; // roam confinement
          return false; // named are exempt from density caps
        }
        return table ? countAt(sector, npc.npcType) >= table.maxPerSector : false;
      };

      let target: number | null = null;
      if (!npc.named && npc.npcType === "TRADER" && destination !== null) {
        // One purposeful hop along the BFS path; a full hop-blocked tick just waits.
        const hop = bfsNextHop(adjacency, npc.sectorNumber, destination, lifecycle.bfsMaxNodes);
        if (hop === null) {
          // Unreachable (one-way maze / patched world): drop the destination, re-pick next tick.
          await tx.update(npcs).set({ destinationSector: null }).where(eq(npcs.id, npc.id));
          continue;
        }
        if (blocked(hop)) continue;
        target = hop;
      } else {
        const candidates = (adjacency.get(npc.sectorNumber) ?? []).filter((s) => !blocked(s));
        if (candidates.length === 0) continue;
        target = candidates[Math.floor(rng() * candidates.length)]!;
      }

      if (!npc.named && npc.npcType === "TRADER" && target === destination) {
        await tx.delete(npcs).where(eq(npcs.id, npc.id)); // docked — journey complete
        trackMove(npc.sectorNumber, target, npc.npcType);
        docked++;
        continue;
      }

      await tx.update(npcs).set({ sectorNumber: target }).where(eq(npcs.id, npc.id));
      trackMove(npc.sectorNumber, target, npc.npcType);
      moved++;

      // Sighting rumors: named movement leaks a fuzzy position to the public feed.
      if (npc.named) {
        const frequency = behavior.rumorFrequency ?? lifecycle.rumorFrequency;
        // Coalesce per NPC. Sightings are the only public feed event with a
        // non-human source, so without this one wanderer files a rumor every
        // tick and owns the top of everyone's feed by morning. Same 15-minute
        // window the progression brags use — same question, asked of an NPC
        // rather than a captain.
        const [recent] = await tx
          .select({ n: dsql<number>`count(*)::int` })
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.galaxyId, galaxyId),
              eq(outboxEvents.eventType, "NamedNpcSighted"),
              gte(outboxEvents.createdAt, new Date(now.getTime() - SIGHTING_COALESCE_MS)),
              dsql`${outboxEvents.payload} ->> 'npcId' = ${npc.id}`
            )
          );
        if ((recent?.n ?? 0) === 0 && rng() < frequency) {
          const nearSector = pickRumorSector(adjacency, target, lifecycle.rumorFuzzHops, rng);
          await tx.insert(outboxEvents).values({
            galaxyId,
            playerId: null, // public
            eventType: "NamedNpcSighted",
            payload: {
              npcId: npc.id,
              name: npc.name,
              title: npc.title,
              npcType: npc.npcType,
              tier: npc.tier,
              nearSector,
              region: sectorByNumber.get(target)?.region ?? null,
            },
          });
          rumors++;
        }
      }
    }
    return { despawned: doomed.length, moved, docked, rumors };
  });
}

/**
 * Idle-enrollment reaper (bot/bounce hygiene, 2026-08-29) — DELETES active
 * enrollments that were never touched: older than `idleReapDays`, zero XP,
 * empty stats, no banked credits, no corp. Deleting (not leaving) is the
 * point: `players_user_galaxy` + the ALREADY_PARTICIPATED join guard make a
 * left row a permanent lockout, while a deleted PRISTINE row costs its
 * owner nothing — a returning human simply joins again (handle freed,
 * founder insignia re-mints at join). Every players FK cascades or nulls,
 * so the starter footprint (ship, spawn visit, insignia) goes with the row.
 * The corpId guard is deliberate: joining a corp is an engagement signal,
 * and reaping a member (or leader) would mutate a real social structure.
 * 0 (or absent) days = feature off.
 */
export async function runIdleEnrollmentReap(db: Db, galaxyId: string, idleReapDays: number, now = new Date()): Promise<number> {
  if (!Number.isFinite(idleReapDays) || idleReapDays <= 0) return 0;
  const cutoff = new Date(now.getTime() - idleReapDays * 86_400_000);
  return db.transaction(async (tx) => {
    const rows = await tx
      .delete(players)
      .where(
        and(
          eq(players.galaxyId, galaxyId),
          isNull(players.leftAt),
          lt(players.joinedAt, cutoff),
          eq(players.xp, 0),
          eq(players.bankCredits, 0),
          isNull(players.corpId),
          dsql`${players.stats} = '{}'::jsonb`,
          // #382: a captain with a bond has engaged (and the principal would vanish with the row).
          dsql`not exists (select 1 from bank_bonds b where b.player_id = ${players.id} and b.status = 'active')`
        )
      )
      .returning({ id: players.id, credits: players.credits });
    // Ledger (#332): a reaped enrollment's untouched starter wallet is destroyed with the row.
    await recordCreditFlow(tx, { galaxyId, category: "enrollment_reaped", amount: rows.reduce((s, r) => s + r.credits, 0), now });
    return rows.length;
  });
}

/**
 * Claim one (galaxy, kind, boundary) tick. Returns true for the caller that
 * won it, false for every later arrival at the same boundary — pg-boss cron,
 * the Cloud Scheduler dead-man ping, and Scheduler's own retries all race for
 * the same row, and exactly one does the work. The CLAIM decides, not the
 * caller, so the dead-man ping still ticks the world when pg-boss is dead.
 */
export async function claimTickBoundary(
  db: Db,
  galaxyId: string,
  kind: "cycle" | "daily",
  boundaryAt: Date
): Promise<boolean> {
  const claimed = await db
    .insert(galaxyTicks)
    .values({ galaxyId, kind, boundaryAt })
    .onConflictDoNothing({ target: [galaxyTicks.galaxyId, galaxyTicks.kind, galaxyTicks.boundaryAt] })
    .returning({ galaxyId: galaxyTicks.galaxyId });
  return claimed.length > 0;
}

/** The boundary a daily run belongs to: the start of `now`'s UTC day. */
function dailyBoundary(now: Date): Date {
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  return day;
}

/** One full boundary tick for every active galaxy (the pg-boss cron handler). */
export async function runGalaxyTick(
  db: Db,
  configs: {
    market: (galaxyId: string) => Promise<MarketCatalog>;
    capture: (galaxyId: string) => Promise<CaptureConfig>;
    planet: (galaxyId: string) => Promise<PlanetConfig>;
    ordnance: (galaxyId: string) => Promise<OrdnanceCatalog>;
    ship: (galaxyId: string) => Promise<ShipCatalog>;
    /** NPC tables (living world: despawn/wander/traders/rumors ride the lifecycle knobs). */
    npc: (galaxyId: string) => Promise<NpcTablesConfig>;
    /** Faction config (standing decay knob — factions spec §3). */
    factions?: (galaxyId: string) => Promise<FactionConfig>;
    /** meta_social (chat retention knobs — comms-hub v0.3 §4). Optional: defaults apply. */
    metaSocial?: (galaxyId: string) => Promise<MetaSocialConfig>;
    /**
     * Corp alignment config (banner drift — corp alignment spec §3.3).
     * Optional: omit it and the drift pass never runs, which is exactly what
     * a caller that predates the spec expects.
     */
    corpAlignment?: (galaxyId: string) => Promise<CorpAlignmentConfig>;
    /** Mercenary retinue knobs — wages collect on the cycle boundary (§2.3). */
    mercenaries?: (galaxyId: string) => Promise<MercenariesConfig>;
    /** Optional daily events hook (daily slate generation + lifecycle — lives in apps/game). */
    events?: (galaxyId: string, now: Date) => Promise<void>;
    /** Season knobs (countdown warning thresholds); omit = shipped defaults. */
    season?: (galaxyId: string) => Promise<SeasonConfig>;
    /** Progression (#377 Legend 40 insignia sweep). Optional: omit it and the sweep never runs. */
    progression?: (galaxyId: string) => Promise<ProgressionConfig>;
    /**
     * Season scoring (#390 Dominion accrual, #392 countdown stories).
     * Optional: omit it and the shared loader runs — the Dominion PREVIEW
     * accrues on every active galaxy (decided 2026-10-08).
     */
    seasonScoring?: (galaxyId: string) => Promise<SeasonScoringConfig>;
  },
  opts: { daily?: boolean; now?: Date; galaxyIds?: string[]; rng?: () => number } = {}
): Promise<{ galaxies: number; skipped: number }> {
  const now = opts.now ?? new Date();
  await runPresenceSweep(db, now);
  // Countdown warnings sit OUTSIDE the boundary claim on purpose: their
  // exactly-once lives in season_warnings, and a dead-man ping must still be
  // able to warn a galaxy whose cycle body was already claimed.
  await runSeasonWarnings(db, { now, ...(configs.season ? { config: configs.season } : {}) });
  const active = opts.galaxyIds
    ? opts.galaxyIds.map((id) => ({ id }))
    : await db.select({ id: galaxies.id }).from(galaxies).where(eq(galaxies.status, "active"));
  const cycleBoundary = getCycleBoundary(now).currentBoundary;
  let ran = 0;
  let skipped = 0;
  for (const g of active) {
    // Boundary claim (v2.0.8): the cycle body runs ONCE per galaxy per
    // boundary no matter how many triggers fire it. The daily extras carry
    // their own claim so the 00:10 daily run doesn't re-apply the 00:00
    // cycle's work — that was the fourth application of every midnight tick.
    if (await claimTickBoundary(db, g.id, "cycle", cycleBoundary)) {
      ran++;
      const marketCatalog = await configs.market(g.id);
      await runMarketTick(db, g.id, marketCatalog, now);
      // Planet config is read once and shared by the trading-post restock and
      // the production pass below — one fetch, two readers.
      const planetConfig = await configs.planet(g.id);
      const { runTradingPostAutoBank, runTradingPostRestock, runTradingPostSales } = await import("./tradingPosts.js");
      // Restock BEFORE sales (gap #41, v1 ordering): the shelves this tick
      // sells from are stocked from LAST tick's production, which is already
      // sitting in planet storage. Running production first would let a
      // planet produce and sell within the same tick.
      await runTradingPostRestock(db, g.id, tradingPostRestockConfig(planetConfig), now);
      const tradingPostSales = tradingPostSalesConfig(planetConfig);
      await runTradingPostSales(db, g.id, marketCatalog, now, tradingPostSales);
      // #356: part of every till banks to its owner right after the sale pass.
      await runTradingPostAutoBank(db, g.id, tradingPostSales);
      await processPortUpkeep(db, g.id, await configs.capture(g.id), now);
      if (configs.corpAlignment) {
        await processCorpBannerDrift(
          db,
          g.id,
          await configs.corpAlignment(g.id),
          configs.factions ? await configs.factions(g.id) : DEFAULT_FACTION_CONFIG,
          now
        );
      }
      // Retinue wages ride the same boundary as port upkeep (spec §2.3).
      if (configs.mercenaries) await processMercWages(db, g.id, await configs.mercenaries(g.id), now);
      // #382: matured bank bonds pay out (principal + pool-funded yield).
      // After wages, so this boundary's wage slice is already in the pool.
      const { processBondMaturities } = await import("./bank.js");
      await processBondMaturities(db, g.id, now);
      await runPlanetProductionTick(db, g.id, planetConfig, now);
      await runOrdnanceDecay(db, g.id, await configs.ordnance(g.id), { daily: false, now });
      await runBountySweep(db, g.id, now);
      await runShieldRegenTick(db, g.id, await configs.ship(g.id), now);
      await runNpcLifecycleTick(db, g.id, await configs.npc(g.id), { now, ...(opts.rng ? { rng: opts.rng } : {}) });
      if (configs.progression) {
        const { runLegendInsigniaSweep } = await import("./insignia.js");
        await runLegendInsigniaSweep(db, g.id, await configs.progression(g.id));
      }
      // #390 Dominion: accrue AFTER every pass that can move holdings (port
      // reverts, planet production) so the row records what was held at the
      // boundary; #392's story reads the totals that include this tick.
      const { getSeasonScoringConfig } = await import("./config.js");
      const { runDominionAccrual, runDominionCountdownStory } = await import("./season-scoring.js");
      const scoring = configs.seasonScoring ? await configs.seasonScoring(g.id) : await getSeasonScoringConfig(db, g.id);
      await runDominionAccrual(db, g.id, scoring, now);
      await runDominionCountdownStory(db, g.id, scoring, now);
    } else {
      skipped++;
    }
    if (opts.daily && (await claimTickBoundary(db, g.id, "daily", dailyBoundary(now)))) {
      // Ordnance decay's once-a-day compounding leg belongs to the DAILY
      // claim: the 4h cycle body may already have been claimed by the
      // midnight cycle run, which never carries the daily flag.
      await runOrdnanceDecay(db, g.id, await configs.ordnance(g.id), { daily: true, now });
      await runStandingDecay(db, g.id, now, configs.factions ? await configs.factions(g.id) : undefined);
      const chatRetention = configs.metaSocial ? chatConfig(await configs.metaSocial(g.id)).retention : undefined;
      await runCorpChatRetention(db, g.id, now, chatRetention?.corp);
      await runGalaxyChatRetention(db, g.id, now, chatRetention?.galaxy);
      await runHailRetention(db, g.id, now, chatRetention?.hails);
      await runCorpLedgerRetention(db, g.id, now);
      await runFeedRetention(db, g.id, now);
      // Never-touched enrollments free their seats daily (bot/bounce hygiene).
      await runIdleEnrollmentReap(
        db,
        g.id,
        (configs.season ? await configs.season(g.id) : DEFAULT_SEASON_CONFIG).idleReapDays ?? DEFAULT_IDLE_REAP_DAYS,
        now
      );
      if (configs.events) await configs.events(g.id, now);
    }
  }
  return { galaxies: ran, skipped };
}
