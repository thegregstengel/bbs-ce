/**
 * Trading posts — player-built passive commerce on owned planets.
 * Stock them from planet storage; the 4h tick sells to the same-sector port
 * at its live price (or, with no port, at the market floor); part of the till
 * auto-banks each tick; owners collect the rest; criminals rob the till (and
 * the system posts a grudge bounty on them).
 */
import { and, asc, eq, gt, isNotNull, isNull, sql as dsql } from "drizzle-orm";
import { bounties, outboxEvents, planets, players, ports, portStock, sectors, tradingPosts, type Db } from "@bbs/db";
import {
  applyAlignmentDeed,
  awardXp,
  boosterMultiplier,
  DEFAULT_TRADING_POST_SALES_CONFIG,
  effectiveUnitPrices,
  levelForXp,
  lotUnitPrice,
  structureBuildXp,
  tillAutoBankAmount,
  tradingPostAnchor,
  type MarketCatalog,
  type TradingPostRestockConfig,
  type TradingPostSalesConfig,
} from "@bbs/domain";
import { getPlanetConfig, getProgressionConfig, getXpMultiplier } from "./config.js";
import { recordCreditFlow } from "./credit-ledger.js";
import { recordXpDaily } from "./xp-telemetry.js";

export const TRADING_POST = {
  buildCost: 75_000,
  upgradeCostPerLevel: 50_000, // × the post's CURRENT level: 1→2 = 50k, 2→3 = 100k
  maxLevel: 3,
  unitsPerTickPerLevel: 20,
  priceFactor: 0.9,
  robAlignmentGate: -500,
  robShare: 0.5,
  robAlignDelta: -2,
  grudgeBountyBase: 750, // × level, system-funded (v1 #1207)
  grudgeBountyCap: 50_000,
} as const;

export class TradingPostError extends Error {
  constructor(
    public readonly code:
      | "NOT_IN_GALAXY"
      | "NOT_YOURS"
      | "NOT_HERE"
      | "EXISTS"
      | "NO_POST"
      | "MAXED"
      | "INSUFFICIENT_CREDITS"
      | "INSUFFICIENT_STORED"
      | "ALIGNMENT_GATE"
      | "EMPTY_TILL",
    message: string
  ) {
    super(message);
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type PlayerRow = typeof players.$inferSelect;

async function lockOwnerAtPlanet(tx: Tx, playerId: string, planetId: string) {
  const [player] = await tx.select().from(players).where(eq(players.id, playerId)).for("update");
  if (!player || player.leftAt) throw new TradingPostError("NOT_IN_GALAXY", "Not in an active season");
  const [planet] = await tx
    .select()
    .from(planets)
    .where(and(eq(planets.id, planetId), eq(planets.galaxyId, player.galaxyId)))
    .for("update");
  if (!planet || planet.ownerPlayerId !== player.id) throw new TradingPostError("NOT_YOURS", "Not your planet");
  if (planet.sectorNumber !== player.sectorNumber) throw new TradingPostError("NOT_HERE", "You must be at the planet");
  return { player, planet };
}

export async function buildTradingPost(
  db: Db,
  input: { playerId: string; planetId: string; now?: Date }
): Promise<{ player: PlayerRow; postId: string; xpGained: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player, planet } = await lockOwnerAtPlanet(tx, input.playerId, input.planetId);
    if (player.credits < TRADING_POST.buildCost) {
      throw new TradingPostError("INSUFFICIENT_CREDITS", `Trading posts cost ${TRADING_POST.buildCost} credits`);
    }
    const inserted = await tx
      .insert(tradingPosts)
      .values({ galaxyId: player.galaxyId, planetId: planet.id })
      .onConflictDoNothing()
      .returning({ id: tradingPosts.id });
    if (!inserted[0]) throw new TradingPostError("EXISTS", "This planet already runs a trading post");

    // #585: planets XP source — build reaches level 1 (weight `trading_post`).
    const [planetConfig, progression, xpMultiplier] = await Promise.all([
      getPlanetConfig(tx as never, player.galaxyId, now),
      getProgressionConfig(tx as never, player.galaxyId, now),
      getXpMultiplier(tx as never, player.galaxyId, now),
    ]);
    const gained = awardXp(
      structureBuildXp(planetConfig, "trading_post", 1),
      "planets",
      progression,
      xpMultiplier,
      boosterMultiplier(player.boosters, "xp", now)
    );
    await recordXpDaily(tx as never, { galaxyId: player.galaxyId, playerId: player.id, source: "planets", gained, now });
    const xp = player.xp + gained;

    const [updated] = await tx
      .update(players)
      .set({
        credits: player.credits - TRADING_POST.buildCost,
        xp,
        level: levelForXp(xp, progression.curve),
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "trading_post_build", amount: TRADING_POST.buildCost, now });
    return { player: updated!, postId: inserted[0].id, xpGained: gained };
  });
}

export async function upgradeTradingPost(
  db: Db,
  input: { playerId: string; planetId: string; now?: Date }
): Promise<{ player: PlayerRow; level: number; cost: number; xpGained: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const { player, planet } = await lockOwnerAtPlanet(tx, input.playerId, input.planetId);
    const [post] = await tx.select().from(tradingPosts).where(eq(tradingPosts.planetId, planet.id)).for("update");
    if (!post) throw new TradingPostError("NO_POST", "No trading post here");
    if (post.level >= TRADING_POST.maxLevel) throw new TradingPostError("MAXED", "The post is at maximum level");
    const level = post.level + 1;
    const cost = TRADING_POST.upgradeCostPerLevel * post.level;
    if (player.credits < cost) throw new TradingPostError("INSUFFICIENT_CREDITS", `Level ${level} costs ${cost} credits`);
    await tx.update(tradingPosts).set({ level }).where(eq(tradingPosts.id, post.id));

    // #585: planets XP source — each upgrade pays for the level reached.
    const [planetConfig, progression, xpMultiplier] = await Promise.all([
      getPlanetConfig(tx as never, player.galaxyId, now),
      getProgressionConfig(tx as never, player.galaxyId, now),
      getXpMultiplier(tx as never, player.galaxyId, now),
    ]);
    const gained = awardXp(
      structureBuildXp(planetConfig, "trading_post", level),
      "planets",
      progression,
      xpMultiplier,
      boosterMultiplier(player.boosters, "xp", now)
    );
    await recordXpDaily(tx as never, { galaxyId: player.galaxyId, playerId: player.id, source: "planets", gained, now });
    const xp = player.xp + gained;

    const [updated] = await tx
      .update(players)
      .set({
        credits: player.credits - cost,
        xp,
        level: levelForXp(xp, progression.curve),
      })
      .where(eq(players.id, player.id))
      .returning();
    await recordCreditFlow(tx, { galaxyId: player.galaxyId, category: "trading_post_build", amount: cost, now });
    return { player: updated!, level, cost, xpGained: gained };
  });
}

/** Move commodities from planet storage into the post's sale stock. */
export async function refillTradingPost(
  db: Db,
  input: {
    playerId: string;
    planetId: string;
    commodity: string;
    units: number;
    /** Shelf cap — the SAME block the auto-restock pass enforces. */
    restock: TradingPostRestockConfig;
  }
): Promise<{ stock: Record<string, number> }> {
  return db.transaction(async (tx) => {
    const { planet } = await lockOwnerAtPlanet(tx, input.playerId, input.planetId);
    const [post] = await tx.select().from(tradingPosts).where(eq(tradingPosts.planetId, planet.id)).for("update");
    if (!post) throw new TradingPostError("NO_POST", "No trading post here");
    const storage = { ...(planet.storage as Record<string, number>) };
    if ((storage[input.commodity] ?? 0) < input.units) {
      throw new TradingPostError("INSUFFICIENT_STORED", "The planet's storage lacks that");
    }
    // The manual path ignored the per-commodity shelf cap that
    // `runTradingPostRestock` enforces and that `planets.info` advertises to
    // the client as a hard limit — a level-1 post accepted 720 units against
    // an advertised 200. One cap, both paths.
    const cap = input.restock.stockCapPerLevel * post.level;
    const onShelf = ((post.stock as Record<string, number>)[input.commodity] ?? 0);
    if (onShelf + input.units > cap) {
      throw new TradingPostError(
        "INSUFFICIENT_STORED",
        `A level ${post.level} post holds ${cap} ${input.commodity} — ${Math.max(0, cap - onShelf)} more will fit`
      );
    }
    storage[input.commodity] = storage[input.commodity]! - input.units;
    const stock = { ...(post.stock as Record<string, number>) };
    stock[input.commodity] = (stock[input.commodity] ?? 0) + input.units;
    await tx.update(planets).set({ storage }).where(eq(planets.id, planet.id));
    await tx.update(tradingPosts).set({ stock }).where(eq(tradingPosts.id, post.id));
    return { stock };
  });
}

/** Owner empties the till into the wallet. */
export async function collectTradingPost(
  db: Db,
  input: { playerId: string; planetId: string }
): Promise<{ player: PlayerRow; collected: number }> {
  return db.transaction(async (tx) => {
    const { player, planet } = await lockOwnerAtPlanet(tx, input.playerId, input.planetId);
    const [post] = await tx.select().from(tradingPosts).where(eq(tradingPosts.planetId, planet.id)).for("update");
    if (!post) throw new TradingPostError("NO_POST", "No trading post here");
    const collected = post.accruedCredits;
    // ledger-exempt: the owner empties the till into the wallet (transfer).
    await tx.update(tradingPosts).set({ accruedCredits: 0 }).where(eq(tradingPosts.id, post.id));
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits + collected })
      .where(eq(players.id, player.id))
      .returning();
    return { player: updated!, collected };
  });
}

/** Criminals rob the till: half the accrual, a grudge bounty, an angry owner. */
export async function robTradingPost(
  db: Db,
  input: { playerId: string; planetId: string; now?: Date }
): Promise<{ player: PlayerRow; loot: number; bounty: number }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new TradingPostError("NOT_IN_GALAXY", "Not in an active season");
    if (player.alignment > TRADING_POST.robAlignmentGate) {
      throw new TradingPostError("ALIGNMENT_GATE", "You lack the reputation for stickups");
    }
    const [planet] = await tx
      .select()
      .from(planets)
      .where(and(eq(planets.id, input.planetId), eq(planets.galaxyId, player.galaxyId)));
    if (!planet || planet.sectorNumber !== player.sectorNumber) throw new TradingPostError("NOT_HERE", "No such post nearby");
    if (planet.ownerPlayerId === player.id) throw new TradingPostError("NOT_YOURS", "Robbing yourself launders nothing");
    const [post] = await tx.select().from(tradingPosts).where(eq(tradingPosts.planetId, planet.id)).for("update");
    if (!post) throw new TradingPostError("NO_POST", "No trading post here");
    const loot = Math.floor(post.accruedCredits * TRADING_POST.robShare);
    if (loot <= 0) throw new TradingPostError("EMPTY_TILL", "The till is empty");

    // ledger-exempt: a robbery moves till credits to the robber (transfer).
    await tx.update(tradingPosts).set({ accruedCredits: post.accruedCredits - loot }).where(eq(tradingPosts.id, post.id));
    const bounty = Math.min(TRADING_POST.grudgeBountyCap, TRADING_POST.grudgeBountyBase * post.level);
    // UPSERT, not insert. A bare insert hit the partial unique index
    // `bounties_faction_live (galaxy_id, target_player_id, source) WHERE
    // status='active' AND source <> 'player'` the SECOND time a player ever
    // robbed a post, and the raw Postgres error escaped as a 500 — so robbery
    // was effectively one-shot per player per season, and it failed with no
    // message. The faction-heat paths in repos/bounty.ts have always done
    // this correctly; this one never got the same treatment. Escalating a
    // live grudge is the right behaviour: rob twice, the price on your head
    // goes up rather than the request exploding.
    await tx
      .insert(bounties)
      .values({
        galaxyId: player.galaxyId,
        targetPlayerId: player.id,
        source: "system",
        amount: bounty,
        expiresAt: null,
      })
      .onConflictDoUpdate({
        target: [bounties.galaxyId, bounties.targetPlayerId, bounties.source],
        targetWhere: dsql`status = 'active' and source != 'player'`,
        set: { amount: dsql`least(${bounties.amount} + ${bounty}, ${TRADING_POST.grudgeBountyCap})`, createdAt: now },
      });
    // ledger-exempt: the robber receives the till's credits (transfer).
    const [updated] = await tx
      .update(players)
      .set({
        credits: player.credits + loot,
        alignment: applyAlignmentDeed(player.alignment, TRADING_POST.robAlignDelta),
      })
      .where(eq(players.id, player.id))
      .returning();
    if (planet.ownerPlayerId) {
      await tx.insert(outboxEvents).values({
        galaxyId: player.galaxyId,
        playerId: planet.ownerPlayerId,
        eventType: "TradingPostRobbed",
        // The id is the record; robberHandle is the snapshot of what they
        // were called (handles are renameable and reusable — see
        // planets.acquired_via for the full reasoning).
        payload: { planetId: planet.id, loot, planetName: planet.name, robberHandle: player.handle, robberPlayerId: player.id },
      });
    }
    return { player: updated!, loot, bounty };
  });
}

/**
 * The 4h tick, FIRST half (gap #41): top each post's shelves up from its own
 * planet's storage before the sale pass runs.
 *
 * v1 did this on the same cycle (`runTradingPostRefill`); the v2 port shipped
 * only the sale half, so posts idled until an owner flew out and refilled by
 * hand. It moves goods the planet already produced — see
 * `TradingPostRestockConfig` in @bbs/domain for why that is not a faucet.
 *
 * Fairness across commodities is deliberate: the per-tick budget is spread by
 * a round-robin over the commodities the planet actually holds, so a planet
 * heavy in fuel does not starve its equipment shelf. Ordering is by commodity
 * key so the pass is deterministic (no injected RNG needed).
 */
export async function runTradingPostRestock(
  db: Db,
  galaxyId: string,
  config: TradingPostRestockConfig,
  now = new Date()
): Promise<{ posts: number; units: number }> {
  void now;
  if (!config.enabled || config.unitsPerLevelPerTick <= 0) return { posts: 0, units: 0 };
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ post: tradingPosts, planet: planets })
      .from(tradingPosts)
      .innerJoin(planets, eq(planets.id, tradingPosts.planetId))
      .where(and(eq(tradingPosts.galaxyId, galaxyId), isNotNull(planets.ownerPlayerId)))
      .for("update");
    let touched = 0;
    let moved = 0;
    for (const { post, planet } of rows) {
      const storage = { ...(planet.storage as Record<string, number>) };
      const stock = { ...(post.stock as Record<string, number>) };
      const cap = config.stockCapPerLevel * post.level;
      let budget = config.unitsPerLevelPerTick * post.level;
      // Only commodities the planet actually holds compete for the budget.
      const commodities = Object.keys(storage)
        .filter((c) => (storage[c] ?? 0) > 0)
        .sort();
      let movedHere = 0;
      let progress = true;
      while (budget > 0 && commodities.length > 0 && progress) {
        progress = false;
        // One unit-slice per commodity per lap: `ceil(budget / n)` keeps a
        // single-commodity planet from needing n laps to move its budget.
        const slice = Math.max(1, Math.ceil(budget / commodities.length));
        for (const commodity of commodities) {
          if (budget <= 0) break;
          const room = Math.max(0, cap - (stock[commodity] ?? 0));
          const take = Math.min(slice, budget, room, storage[commodity] ?? 0);
          if (take <= 0) continue;
          storage[commodity] = (storage[commodity] ?? 0) - take;
          stock[commodity] = (stock[commodity] ?? 0) + take;
          budget -= take;
          movedHere += take;
          progress = true;
        }
      }
      if (movedHere === 0) continue; // shelves full or storage empty — no write
      moved += movedHere;
      touched++;
      await tx.update(planets).set({ storage }).where(eq(planets.id, planet.id));
      await tx.update(tradingPosts).set({ stock }).where(eq(tradingPosts.id, post.id));
    }
    return { posts: touched, units: moved };
  });
}

export interface TradingPostSalesResult {
  /** Posts that sold anything this tick. */
  posts: number;
  /** Units sold INTO a same-sector port at its live price (#355). */
  localUnits: number;
  /** Units sold at the galaxy-wide market-floor price (port-less storefront path). */
  floorUnits: number;
  proceeds: number;
}

/**
 * THE per-unit price the sale pass gets for one unit of `commodity` (#355):
 * the same-sector port's live sell price (stock swing + pressure, neutral
 * modifiers, no tax) when it carries the good, else the storefront — the
 * market floor × `priceFactor` (may be fractional; the pass floors the
 * batch). 0 = no market at all. The sale pass and the planet payback
 * projection (#353) both price through here.
 */
export function tradingPostSaleUnitPrice(
  market: MarketCatalog,
  commodity: string,
  local: { row: typeof portStock.$inferSelect; archetype: MarketCatalog["archetypes"][number] } | null
): number {
  if (local) {
    const pressure = local.archetype.pressureEligible ? local.row.pressure : 0;
    return effectiveUnitPrices(local.row, pressure, { buy: 1, sell: 1 }, market.tuning).sell;
  }
  const anchor = tradingPostAnchor(market, commodity);
  return anchor <= 0 ? 0 : anchor * TRADING_POST.priceFactor;
}

/**
 * The 4h tick: each post sells up to rate×level units.
 *
 * Vertical integration is intended: when the planet's sector holds a live port
 * that trades the good, the post sells to that port at the port's live sell
 * price (`effectiveUnitPrices(...).sell`, stock swing and pressure included,
 * neutral modifiers, no tax) and the units land in the port's stock and
 * pressure exactly like a captain's sale, so a post that dumps every tick
 * depresses the price for itself and for every trader there. Otherwise (no
 * not carry, or `localPortSales` off) it keeps the storefront path: the
 * galaxy-wide market floor × `priceFactor` (see tradingPostAnchor).
 */
export async function runTradingPostSales(
  db: Db,
  galaxyId: string,
  market: MarketCatalog,
  now = new Date(),
  salesConfig: TradingPostSalesConfig = DEFAULT_TRADING_POST_SALES_CONFIG
): Promise<TradingPostSalesResult> {
  return db.transaction(async (tx) => {
    const posts = await tx
      .select({ post: tradingPosts, planet: planets })
      .from(tradingPosts)
      .innerJoin(planets, eq(planets.id, tradingPosts.planetId))
      .where(and(eq(tradingPosts.galaxyId, galaxyId), isNotNull(planets.ownerPlayerId)))
      .orderBy(asc(tradingPosts.id))
      .for("update");
    const result: TradingPostSalesResult = { posts: 0, localUnits: 0, floorUnits: 0, proceeds: 0 };
    // #368 away-summary receipt per owner (summed over their posts).
    const byOwner = new Map<string, { credits: number; units: number }>();
    for (const { post, planet } of posts) {
      // The same-sector port, if any (deterministic pick if a sector ever
      // carries two). Re-read per post: this tx sees its own earlier writes,
      // so two posts in one sector feel each other's pressure.
      const [port] = salesConfig.localPortSales
        ? await tx
            .select({ id: ports.id, archetype: ports.archetype })
            .from(ports)
            .where(and(eq(ports.galaxyId, galaxyId), eq(ports.sectorNumber, planet.sectorNumber), eq(ports.destroyed, false)))
            .orderBy(asc(ports.id))
            .limit(1)
        : [];
      const archetype = port ? market.archetypes.find((a) => a.key === port.archetype) : undefined;
      const localRows =
        port && archetype ? await tx.select().from(portStock).where(eq(portStock.portId, port.id)).for("update") : [];

      const stock = { ...(post.stock as Record<string, number>) };
      let budget = post.level * TRADING_POST.unitsPerTickPerLevel;
      let proceeds = 0;
      let unitsSold = 0;
      for (const [commodity, units] of Object.entries(stock)) {
        if (budget <= 0 || units <= 0) continue;
        const sold = Math.min(units, budget);
        const row = localRows.find((r) => r.commodity === commodity);
        if (row && archetype) {
          // Whole-batch quote at the lot-average stock (market spec §4, #490)
          // — the same domain call executeSell prices a captain's lot by;
          // `after` applies the §5 maxStock clamp (excess discarded).
          const { unitPrice, after } = lotUnitPrice(row, "sell", sold, archetype.pressureEligible, { buy: 1, sell: 1 }, market.tuning);
          await tx
            .update(portStock)
            .set({
              stock: after.stock,
              lastTradeAt: now,
              ...(archetype.pressureEligible ? { pressure: after.pressure } : {}),
            })
            .where(and(eq(portStock.portId, row.portId), eq(portStock.commodity, commodity)));
          proceeds += sold * unitPrice;
          result.localUnits += sold;
        } else {
          // The storefront reference price. NOT the max across archetypes —
          // that is always a `sells:false` premium row, and using it minted
          // 765/unit for equipment the cheapest port sells at 300.
          const unitPrice = tradingPostSaleUnitPrice(market, commodity, null);
          if (unitPrice <= 0) continue;
          proceeds += Math.floor(sold * unitPrice);
          result.floorUnits += sold;
        }
        stock[commodity] = units - sold;
        budget -= sold;
        unitsSold += sold;
      }
      if (proceeds > 0) {
        await tx
          .update(tradingPosts)
          .set({ stock, accruedCredits: dsql`${tradingPosts.accruedCredits} + ${proceeds}` })
          .where(eq(tradingPosts.id, post.id));
        await recordCreditFlow(tx, { galaxyId, category: "trading_post_sales", amount: proceeds, now });
        result.posts++;
        result.proceeds += proceeds;
        const mine = byOwner.get(planet.ownerPlayerId!) ?? { credits: 0, units: 0 };
        mine.credits += proceeds;
        mine.units += unitsSold;
        byOwner.set(planet.ownerPlayerId!, mine);
      }
    }
    if (byOwner.size > 0) {
      await tx.insert(outboxEvents).values(
        [...byOwner].map(([playerId, r]) => ({ galaxyId, playerId, eventType: "TradingPostSold", payload: r }))
      );
    }
    return result;
  });
}

/**
 * #356 — the till auto-banks. Runs on the tick right after the sale pass:
 * `tillAutoBankPct` of each till moves to the owner's BANK; the rest stays in
 * the till, collectable in person and robbable. A till whose owner has left
 * the season is left alone (planetRelease razes it with the planet).
 */
export async function runTradingPostAutoBank(
  db: Db,
  galaxyId: string,
  salesConfig: TradingPostSalesConfig = DEFAULT_TRADING_POST_SALES_CONFIG
): Promise<{ posts: number; banked: number }> {
  if (!(salesConfig.tillAutoBankPct > 0)) return { posts: 0, banked: 0 };
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ postId: tradingPosts.id, till: tradingPosts.accruedCredits, ownerId: planets.ownerPlayerId })
      .from(tradingPosts)
      .innerJoin(planets, eq(planets.id, tradingPosts.planetId))
      .where(and(eq(tradingPosts.galaxyId, galaxyId), isNotNull(planets.ownerPlayerId), gt(tradingPosts.accruedCredits, 0)))
      .orderBy(asc(tradingPosts.id))
      .for("update");
    let posts = 0;
    let banked = 0;
    const byOwner = new Map<string, number>();
    for (const row of rows) {
      const amount = tillAutoBankAmount(row.till, salesConfig);
      if (amount <= 0) continue;
      // ledger-exempt: till → owner's bank is a transfer; the credits were
      // minted (and recorded as trading_post_sales) when the post sold.
      const paid = await tx
        .update(players)
        .set({ bankCredits: dsql`${players.bankCredits} + ${amount}` })
        .where(and(eq(players.id, row.ownerId!), isNull(players.leftAt)))
        .returning({ id: players.id });
      if (paid.length === 0) continue;
      // ledger-exempt: the other half of the till → bank transfer above.
      await tx
        .update(tradingPosts)
        .set({ accruedCredits: dsql`${tradingPosts.accruedCredits} - ${amount}` })
        .where(eq(tradingPosts.id, row.postId));
      posts++;
      banked += amount;
      byOwner.set(row.ownerId!, (byOwner.get(row.ownerId!) ?? 0) + amount);
    }
    if (byOwner.size > 0) {
      // PRIVATE receipt (#368): what moved till → bank this tick.
      await tx.insert(outboxEvents).values(
        [...byOwner].map(([playerId, credits]) => ({ galaxyId, playerId, eventType: "TillAutoBanked", payload: { credits } }))
      );
    }
    return { posts, banked };
  });
}
