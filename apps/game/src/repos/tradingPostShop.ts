/**
 * Buying from a player-built trading post.
 *
 * The post was a passive earner: the 4h tick sold its shelves to invisible
 * NPCs and no captain could touch it. This is the other half — a visitor
 * standing in the sector buys off the shelf, and the credits land in the
 * owner's till (`accrued_credits`), which is the same pot a robber takes
 * half of. Nothing is minted: a player purchase is a wallet-to-till
 * TRANSFER, unlike the NPC pass, which conjures its proceeds.
 *
 * Pricing is `tradingPostUnitPrice` in @bbs/domain, and the one input that
 * makes it safe — the best price a port IN THIS SECTOR currently pays for
 * the commodity — is derived HERE rather than trusted from a caller, because
 * passing null while a port is present is precisely what would re-open the
 * zero-travel flip. See the domain doc for the full argument.
 */
import { and, eq, sql } from "drizzle-orm";
import {
  planets,
  players,
  portStock,
  ports,
  shipCargo,
  ships,
  tradingPosts,
  type Db,
} from "@bbs/db";
import {
  commodityVolumes,
  effectiveHoldsOf,
  effectiveUnitPrices,
  tradingPostAnchor,
  tradingPostShopConfig,
  tradingPostUnitPrice,
  type MarketCatalog,
  type PlanetConfig,
  type ShipCatalog,
} from "@bbs/domain";
import { TradingPostError } from "@bbs/jobs";
import { getSmugglingConfig } from "./config.js";

export interface BuyFromPostInput {
  playerId: string;
  planetId: string;
  commodity: string;
  units: number;
  market: MarketCatalog;
  shipCatalog: ShipCatalog;
  planetConfig: Pick<PlanetConfig, "tradingPostShop">;
}

export interface BuyFromPostResult {
  unitPrice: number;
  units: number;
  total: number;
  credits: number;
  remainingStock: number;
  postLevel: number;
  planetName: string;
}

/**
 * The best price any port in `sectorNumber` would pay for one unit right
 * now, or null when no port there trades it. Deliberately computed WITHOUT
 * the buyer's faction/guild modifiers: `portPriceModifiers.sell` can never
 * exceed 1 (it is 1, or 1/alignmentBuy < 1 when hostile), so the unmodified
 * figure is the ceiling across every player — which is the number the floor
 * has to clear if it is to hold for everyone, not just the caller.
 */
async function bestLocalPortSellPrice(
  db: Db,
  input: { galaxyId: string; sectorNumber: number; commodity: string; market: MarketCatalog }
): Promise<number | null> {
  const rows = await db
    .select({ stockRow: portStock, archetype: ports.archetype })
    .from(portStock)
    .innerJoin(ports, eq(ports.id, portStock.portId))
    .where(
      and(
        eq(ports.galaxyId, input.galaxyId),
        eq(ports.sectorNumber, input.sectorNumber),
        eq(ports.destroyed, false),
        eq(portStock.commodity, input.commodity)
      )
    );
  let best: number | null = null;
  for (const row of rows) {
    const archetype = input.market.archetypes.find((a) => a.key === row.archetype);
    const pressure = archetype?.pressureEligible ? row.stockRow.pressure : 0;
    const { sell } = effectiveUnitPrices(row.stockRow, pressure, { buy: 1, sell: 1 }, input.market.tuning);
    if (best === null || sell > best) best = sell;
  }
  return best;
}

/**
 * What is on the shelves and what each unit would cost the viewer. Read-only
 * sibling of the buy path, prices resolved through the SAME domain call so
 * the quote a captain reads is the price they are charged.
 */
export async function getTradingPostShelf(
  db: Db,
  input: {
    playerId: string;
    planetId: string;
    market: MarketCatalog;
    planetConfig: Pick<PlanetConfig, "tradingPostShop">;
  }
) {
  const shop = tradingPostShopConfig(input.planetConfig);
  const [player] = await db.select().from(players).where(eq(players.id, input.playerId));
  if (!player || player.leftAt) throw new TradingPostError("NOT_IN_GALAXY", "Not in an active season");
  const [planet] = await db
    .select()
    .from(planets)
    .where(and(eq(planets.id, input.planetId), eq(planets.galaxyId, player.galaxyId)));
  if (!planet || planet.sectorNumber !== player.sectorNumber) {
    throw new TradingPostError("NOT_HERE", "No such post nearby");
  }
  const [post] = await db.select().from(tradingPosts).where(eq(tradingPosts.planetId, planet.id));
  if (!post) throw new TradingPostError("NO_POST", "No trading post here");
  const [owner] = planet.ownerPlayerId
    ? await db.select({ handle: players.handle }).from(players).where(eq(players.id, planet.ownerPlayerId))
    : [undefined];

  const stock = (post.stock ?? {}) as Record<string, number>;
  const items = [];
  for (const [commodity, units] of Object.entries(stock)) {
    if (units <= 0) continue;
    const anchorBuy = tradingPostAnchor(input.market, commodity);
    if (anchorBuy <= 0) continue;
    const localSell = await bestLocalPortSellPrice(db, {
      galaxyId: player.galaxyId,
      sectorNumber: planet.sectorNumber,
      commodity,
      market: input.market,
    });
    items.push({
      commodity,
      units,
      unitPrice: tradingPostUnitPrice({ anchorBuy, bestLocalPortSellPrice: localSell, config: shop }),
      localPortPrice: await localPortBuyPrice(db, {
        galaxyId: player.galaxyId,
        sectorNumber: planet.sectorNumber,
        commodity,
        market: input.market,
      }),
      // Same figure the buy path charges cargo against — the shop's "Max"
      // must size against it, and a client-side mirror of the catalog is
      // exactly the drift this codebase keeps paying for.
      volumePerUnit: input.market.commodities.find((c) => c.key === commodity)?.volumePerUnit ?? 1,
    });
  }
  return {
    postId: post.id,
    planetId: planet.id,
    planetName: planet.name,
    level: post.level,
    ownerHandle: owner?.handle ?? null,
    mine: planet.ownerPlayerId === player.id,
    items: items.sort((a, b) => a.commodity.localeCompare(b.commodity)),
  };
}

/** What a port in this sector CHARGES — the comparison line on the shelf. */
async function localPortBuyPrice(
  db: Db,
  input: { galaxyId: string; sectorNumber: number; commodity: string; market: MarketCatalog }
): Promise<number | null> {
  const rows = await db
    .select({ stockRow: portStock, archetype: ports.archetype })
    .from(portStock)
    .innerJoin(ports, eq(ports.id, portStock.portId))
    .where(
      and(
        eq(ports.galaxyId, input.galaxyId),
        eq(ports.sectorNumber, input.sectorNumber),
        eq(ports.destroyed, false),
        eq(portStock.commodity, input.commodity)
      )
    );
  let best: number | null = null;
  for (const row of rows) {
    const archetype = input.market.archetypes.find((a) => a.key === row.archetype);
    const pressure = archetype?.pressureEligible ? row.stockRow.pressure : 0;
    const { buy } = effectiveUnitPrices(row.stockRow, pressure, { buy: 1, sell: 1 }, input.market.tuning);
    if (best === null || buy < best) best = buy;
  }
  return best;
}

export async function buyFromTradingPost(db: Db, input: BuyFromPostInput): Promise<BuyFromPostResult> {
  const shop = tradingPostShopConfig(input.planetConfig);
  if (!shop.enabled) throw new TradingPostError("NO_POST", "Trading posts are not open for business this season");
  if (!Number.isInteger(input.units) || input.units <= 0) {
    throw new TradingPostError("INSUFFICIENT_STORED", "Buy at least one unit");
  }
  const commodityDef = input.market.commodities.find((c) => c.key === input.commodity);
  if (!commodityDef) throw new TradingPostError("INSUFFICIENT_STORED", `No such commodity: ${input.commodity}`);

  return db.transaction(async (tx) => {
    const [player] = await tx.select().from(players).where(eq(players.id, input.playerId)).for("update");
    if (!player || player.leftAt) throw new TradingPostError("NOT_IN_GALAXY", "Not in an active season");

    const [planet] = await tx
      .select()
      .from(planets)
      .where(and(eq(planets.id, input.planetId), eq(planets.galaxyId, player.galaxyId)));
    // Same locality rule as robbing: you have to be standing in the sector.
    if (!planet || planet.sectorNumber !== player.sectorNumber) {
      throw new TradingPostError("NOT_HERE", "No such post nearby");
    }
    // Buying from yourself moves credits wallet→till and back on collect —
    // pure noise, and a laundering shape we simply do not need to reason about.
    if (planet.ownerPlayerId === player.id) {
      throw new TradingPostError("NOT_YOURS", "You own this post — collect the till instead");
    }

    const [post] = await tx.select().from(tradingPosts).where(eq(tradingPosts.planetId, planet.id)).for("update");
    if (!post) throw new TradingPostError("NO_POST", "No trading post here");

    const stock = { ...((post.stock ?? {}) as Record<string, number>) };
    const available = stock[input.commodity] ?? 0;
    if (available < input.units) {
      throw new TradingPostError("INSUFFICIENT_STORED", `The shelves hold only ${available}`);
    }

    // Validation order mirrors a port trade: stock → holds → credits.
    const [ship] = await tx
      .select()
      .from(ships)
      .where(and(eq(ships.playerId, player.id), eq(ships.active, true)))
      .limit(1);
    if (!ship) throw new TradingPostError("NOT_IN_GALAXY", "No active ship");
    const cargo = await tx.select().from(shipCargo).where(eq(shipCargo.shipId, ship.id));
    // Contraband lots aboard count at their real (mapsTo) volume.
    const { contraband } = await getSmugglingConfig(tx as never, player.galaxyId);
    const volumes = commodityVolumes(input.market, contraband);
    const used = cargo.reduce((sum, lot) => sum + lot.units * (volumes[lot.commodity] ?? 1), 0);
    const capacity = effectiveHoldsOf(
      input.shipCatalog.classes.find((c) => c.key === ship.classKey),
      ship
    );
    if (used + input.units * commodityDef.volumePerUnit > capacity) {
      throw new TradingPostError("INSUFFICIENT_STORED", "Not enough cargo space");
    }

    const anchorBuy = tradingPostAnchor(input.market, input.commodity);
    if (anchorBuy <= 0) throw new TradingPostError("INSUFFICIENT_STORED", `No market anchor for ${input.commodity}`);
    const unitPrice = tradingPostUnitPrice({
      anchorBuy,
      bestLocalPortSellPrice: await bestLocalPortSellPrice(tx as unknown as Db, {
        galaxyId: player.galaxyId,
        sectorNumber: planet.sectorNumber,
        commodity: input.commodity,
        market: input.market,
      }),
      config: shop,
    });
    const total = unitPrice * input.units;
    if (player.credits < total) {
      throw new TradingPostError("INSUFFICIENT_CREDITS", `Costs ${total} credits; you have ${player.credits}`);
    }

    stock[input.commodity] = available - input.units;
    // ledger-exempt: the buyer's credits land in the post's till (transfer to the owner).
    await tx
      .update(tradingPosts)
      .set({ stock, accruedCredits: post.accruedCredits + total })
      .where(eq(tradingPosts.id, post.id));

    // Weighted-average cost basis, same blend the port path uses — cargo
    // bought here must carry a TRUE acquisition cost or the profit readout
    // on the next sale lies.
    const existing = cargo.find((l) => l.commodity === input.commodity && !l.contraband);
    const avgCost = existing
      ? Math.round((existing.units * existing.avgCost + total) / (existing.units + input.units))
      : Math.round(total / input.units);
    await tx
      .insert(shipCargo)
      .values({ shipId: ship.id, commodity: input.commodity, units: input.units, contraband: false, avgCost })
      .onConflictDoUpdate({
        target: [shipCargo.shipId, shipCargo.commodity, shipCargo.contraband],
        set: { units: sql`${shipCargo.units} + ${input.units}`, avgCost },
      });

    // ledger-exempt: the buyer pays the post's till (transfer to the owner).
    const [updated] = await tx
      .update(players)
      .set({ credits: player.credits - total })
      .where(eq(players.id, player.id))
      .returning();

    return {
      unitPrice,
      units: input.units,
      total,
      credits: updated!.credits,
      remainingStock: stock[input.commodity]!,
      postLevel: post.level,
      planetName: planet.name,
    };
  });
}
