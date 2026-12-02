/**
 * Away-summary passive lines (#368) — the sources behind
 * `utilities.awaySummary.lines`. Each source reads what the game itself
 * recorded (private receipts in the outbox, corp-ledger rows, the turn
 * regen function) and words it through the domain builders; nothing is
 * re-derived from today's config.
 *
 * EXTENSION POINT: a new passive system adds ONE function to
 * `AWAY_LINE_SOURCES`. The app
 * renders `{tone, text}` generically, so no client release is needed.
 */
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { corpLedger, corps, outboxEvents, type Db } from "@bbs/db";
import {
  AWAY_RECEIPT_EVENT_TYPES,
  emptyReceiptTotals,
  expiringMissionLines,
  heatCooledLines,
  heldPortLines,
  intelLines,
  planetLines,
  stakeDividendLines,
  tradingPostLines,
  turnLines,
  turnStateUnder,
  type AwayLine,
  type AwayReceiptEventType,
  type AwayReceiptTotals,
  type TurnCostsConfig,
} from "@bbs/domain";
import type { PlayerRow } from "./players.js";
import { getBountyConfig } from "./config.js";

export interface AwayContext {
  db: Db;
  player: PlayerRow;
  since: Date;
  now: Date;
  /** Summed receipts since `since`, per receipt type (one grouped query). */
  receipts: Partial<Record<AwayReceiptEventType, AwayReceiptTotals>>;
  /** Exact private-event counts since `since` for the intel types. */
  intelCounts: { BuoyContact: number; InformantTip: number };
  turnCosts: TurnCostsConfig | null;
  storageFull: ReadonlyArray<{ name: string }>;
  expiring: ReadonlyArray<{ unclaimedReward: boolean }>;
}

export type AwayLineSource = (ctx: AwayContext) => AwayLine[] | Promise<AwayLine[]>;

const INTEL_TYPES = ["BuoyContact", "InformantTip"] as const;

/**
 * One grouped read over the player's private outbox rows since `since`:
 * receipt sums + intel counts. Hits outbox_type_time (event_type, created_at).
 */
export async function loadAwayReceipts(
  db: Db,
  player: Pick<PlayerRow, "id" | "galaxyId">,
  since: Date
): Promise<Pick<AwayContext, "receipts" | "intelCounts">> {
  const num = (key: string) => sql<number>`coalesce(sum(case when jsonb_typeof(${outboxEvents.payload} -> ${key}) = 'number' then (${outboxEvents.payload} ->> ${key})::numeric else 0 end), 0)::bigint`;
  const rows = await db
    .select({
      eventType: outboxEvents.eventType,
      count: sql<number>`count(*)::int`,
      credits: num("credits"),
      units: num("units"),
      turns: num("turns"),
      dropped: num("dropped"),
    })
    .from(outboxEvents)
    .where(
      and(
        eq(outboxEvents.galaxyId, player.galaxyId),
        eq(outboxEvents.playerId, player.id),
        gt(outboxEvents.createdAt, since),
        inArray(outboxEvents.eventType, [...AWAY_RECEIPT_EVENT_TYPES, ...INTEL_TYPES])
      )
    )
    .groupBy(outboxEvents.eventType);
  const receipts: AwayContext["receipts"] = {};
  const intelCounts = { BuoyContact: 0, InformantTip: 0 };
  for (const r of rows) {
    if (r.eventType === "BuoyContact" || r.eventType === "InformantTip") {
      intelCounts[r.eventType] = Number(r.count);
      continue;
    }
    receipts[r.eventType as AwayReceiptEventType] = {
      ...emptyReceiptTotals(),
      count: Number(r.count),
      credits: Number(r.credits),
      units: Number(r.units),
      turns: Number(r.turns),
      dropped: Number(r.dropped),
    };
  }
  return { receipts, intelCounts };
}

/**
 * Turns credited while away = grants already folded into the row by a regen
 * since `since` (TurnsBanked receipts) + the grant the regen function owes
 * right now but nobody has materialized yet. The two never overlap: a
 * materialization moves the owed amount into a receipt.
 */
export function awayTurnsBanked(ctx: Pick<AwayContext, "player" | "now" | "receipts" | "turnCosts">): {
  banked: number;
  remaining: number;
} {
  const materialized = ctx.receipts.TurnsBanked?.turns ?? 0;
  if (!ctx.turnCosts) return { banked: materialized, remaining: ctx.player.turns };
  const remaining = turnStateUnder(ctx.turnCosts, ctx.player, ctx.now).remaining;
  return { banked: materialized + Math.max(0, remaining - ctx.player.turns), remaining };
}

const turnsSource: AwayLineSource = (ctx) => {
  const { banked, remaining } = awayTurnsBanked(ctx);
  return turnLines({
    banked,
    remaining,
    regenMode: ctx.turnCosts?.regenMode === "accrue" ? "accrue" : "reset",
    cap: ctx.player.maxTurns,
  });
};

const planetSource: AwayLineSource = (ctx) => planetLines(ctx.receipts.PlanetOutputBanked, ctx.storageFull);

const tradingPostSource: AwayLineSource = (ctx) => tradingPostLines(ctx.receipts.TradingPostSold, ctx.receipts.TillAutoBanked);

/** Held-port levy (#358) and upkeep — the corp ledger rows the tick wrote. */
const heldPortSource: AwayLineSource = async (ctx) => {
  if (!ctx.player.corpId) return [];
  const [row] = await ctx.db
    .select({
      levy: sql<number>`coalesce(sum(${corpLedger.amount}) filter (where ${corpLedger.action} = 'port_levy'), 0)::bigint`,
      upkeep: sql<number>`coalesce(-sum(${corpLedger.amount}) filter (where ${corpLedger.action} = 'port_upkeep'), 0)::bigint`,
      corpName: sql<string | null>`max(${corps.name})`,
    })
    .from(corpLedger)
    .leftJoin(corps, eq(corps.id, corpLedger.corpId))
    .where(
      and(
        eq(corpLedger.corpId, ctx.player.corpId),
        inArray(corpLedger.action, ["port_levy", "port_upkeep"]),
        gt(corpLedger.createdAt, ctx.since)
      )
    );
  if (!row) return [];
  return heldPortLines({ corpName: row.corpName ?? null, levy: Number(row.levy), upkeep: Number(row.upkeep) });
};

const intelSource: AwayLineSource = (ctx) =>
  intelLines({ buoyContacts: ctx.intelCounts.BuoyContact, informantTips: ctx.intelCounts.InformantTip });

/** Faction heat that cooled while away (#415) — the game's own on-read decay. */
const heatSource: AwayLineSource = async (ctx) => {
  const config = await getBountyConfig(ctx.db, ctx.player.galaxyId).catch(() => null);
  if (!config) return [];
  return heatCooledLines(config, (ctx.player.stats ?? {}) as Record<string, number>, ctx.since.getTime(), ctx.now.getTime());
};

const missionSource: AwayLineSource = (ctx) =>
  expiringMissionLines({ total: ctx.expiring.length, unclaimed: ctx.expiring.filter((m) => m.unclaimedReward).length });

/**
 * THE registry, in display order. Add new passive systems here (see header).
 * Each source must be cheap: at most one indexed query of its own.
 */
export const AWAY_LINE_SOURCES: readonly AwayLineSource[] = [
  turnsSource,
  planetSource,
  tradingPostSource,
  heldPortSource,
  (ctx) => stakeDividendLines(ctx.receipts.PortStakeDividend),
  heatSource,
  intelSource,
  missionSource,
];

export async function buildAwayLines(ctx: AwayContext, sources: readonly AwayLineSource[] = AWAY_LINE_SOURCES): Promise<AwayLine[]> {
  const parts = await Promise.all(sources.map((s) => s(ctx)));
  return parts.flat();
}
