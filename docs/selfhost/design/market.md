---
title: "Market"
description: "How ports price fuel, organics and equipment, how stock and trade pressure move those prices, and what taxes and fees a trade pays."
---


The market is the game's main source of credits. A captain earns by buying a
commodity where it is cheap and selling it where it is dear. Prices are stable
enough to plan a route and responsive enough that an overused route wears out.

## How it works

**Commodities.** There are three: fuel, organics and equipment. A unit of fuel
or organics fills one hold; a unit of equipment fills two.

**Port types.** Every port has an *archetype* — its type. The archetype decides
what the port sells, its reference prices, how much stock it holds, its tax
rate and which services it offers (banking, shipyard, repair and so on). A
port always buys all three commodities from captains, but a *specialist* only
sells what it produces: an Agricultural Port sells organics and only buys fuel
and equipment, paying well for them. Three archetypes are *starports* with
very deep stock — the Stardock, the Pirate Haven and the Merchant Exchange.

**The anchor price.** Each archetype has an *anchor* per commodity: the price
of one unit there when stock is at its normal level. Anchors keep the map
readable — an Agricultural Port is always the cheap place for organics.

**Stock swing.** Each port holds a *baseline* stock (its normal level) and a
maximum. Below baseline the price rises; above, it falls. The swing is linear
and limited to a fixed share of the anchor in each direction.

**Trade pressure.** Every unit traded at an ordinary port adds one unit of
*pressure* to that commodity there. Pressure multiplies the price captains pay
and divides the price they receive, up to a cap. The three starports never
accumulate pressure.

**The sell price.** What a port pays a captain is the swung price, divided by
the pressure multiplier, times the *sell factor* — the port's margin.

**One price per lot.** A whole purchase or sale is charged at a single unit
price, read at the average of the stock before and after the trade, and at the
pressure before the trade. The quote a captain sees is the price charged.

**Personal price bands.** Two modifiers apply to the price a captain pays.
Standing with the Traders Guild lowers buy prices at every port. Alignment
changes prices at Federation ports and the Stardock, and in mirror image at
Pirate Bases and the Pirate Haven: a friendly captain pays less, a hostile one
pays more and is also paid less. Discounts are clamped so that buying and
immediately selling at the same port always loses money. See
[factions](factions.md).

**Tax and port fee.** Each trade pays the archetype's tax rate plus a flat
port fee, both taken as a share of the trade's subtotal — added to a purchase,
deducted from a sale. Pirate and black-market ports charge no tax. A trade
costs turns, whatever its size.

**Recovery.** At every world tick (every four hours) each port's stock moves
part of the way back to baseline, from either side. Pressure only recovers on
a tick in which nobody traded that commodity at that port.

## Key numbers (defaults)

| Rule | Default |
|---|---|
| Hold volume per unit | fuel 1, organics 1, equipment 2 |
| Maximum price swing from stock | 28% either way |
| Sell factor | 0.9 |
| Pressure per unit traded | +0.01% to the price multiplier |
| Pressure cap | price multiplier of 2.0 |
| Pressure recovered per idle tick | 1,000 units |
| Stock recovered per tick | 15% of the gap to baseline (Pirate Haven 50%; Stardock and Merchant Exchange 100%) |
| Starting stock | 50% of maximum for sold commodities, 25% for buy-only |
| Port fee | 1% of subtotal, both directions |
| Guild buy discount | up to 10%, reached at guild standing 1,000 |
| Alignment band at faction ports | up to 20% off for friends, up to 50% more for enemies, at alignment ±1,000 |
| Minimum gap between buy and sell after discounts | 2% |
| Turn cost per trade | 1 |

<!-- source: packages/domain/src/market-catalog-defaults.ts → commodities[].volumePerUnit = 1, 1, 2 -->
<!-- source: packages/domain/src/market-catalog-defaults.ts → tuning.swingMax = 0.28, sellFactor = 0.9, pressureRatePerUnit = 0.0001, pressureCap = 2.0, pressureDecayPerTick = 1000, portFeePct = 0.01 -->
<!-- source: packages/domain/src/market-catalog-defaults.ts → archetype() default restockRatePerTick = 0.15; pirate_haven 0.5; stardock and merchant_exchange 1.0 -->
<!-- source: packages/domain/src/market-catalog-defaults.ts → commodityRow(): baselineStock = maxStock × 0.5 (sells) or × 0.25 (buy-only) -->
<!-- source: packages/domain/src/factions.ts → DEFAULT_FACTION_CONFIG.guildPriceBand = 0.1, guildBandStanding = 1000, pricing.friendlyMaxDiscount = 0.2, pricing.hostileMaxMarkup = 0.5; portPriceModifiers() ratio = alignment / 1000 -->
<!-- source: packages/domain/src/market.ts → MIN_ROUND_TRIP_SPREAD = 0.02 -->
<!-- source: packages/domain/src/progression.ts → TURN_COSTS.trade = 1 -->
<!-- source: apps/worker/src/index.ts → galaxy-tick schedule "0 */4 * * *" (every four hours); packages/jobs/src/ticks.ts → market tick uses driftRestock and pressureDecayPerTick on idle ticks -->

### Port archetypes

Anchors in credits per unit. Brackets: the port buys it but does not sell it.

| Archetype | Fuel | Organics | Equipment | Tax | Pressure |
|---|---|---|---|---|---|
| Stardock | 125 | 150 | 625 | 2% | no |
| Federation Port | 150 | 170 | 750 | 5% | yes |
| Trading Port | 115 | 135 | 550 | 2% | yes |
| Fuel Depot | 90 | (215) | (600) | 1% | yes |
| Agricultural Port | (160) | 75 | (850) | 4% | yes |
| Tech Port | (135) | (155) | 375 | 3% | yes |
| Mining Port | 105 | (240) | 550 | 2% | yes |
| Research Port | (145) | (185) | 350 | 5% | yes |
| Pirate Base | 100 | 125 | 500 | 0% | yes |
| Black Market | 80 | 100 | 300 | 0% | yes |
| Pirate Haven | 100 | 125 | 500 | 0% | no |
| The Merchant Exchange | 110 | 130 | 520 | 0.5% | no |

<!-- source: packages/domain/src/market-catalog-defaults.ts → DEFAULT_MARKET_CATALOG.archetypes[] (fuel/organics/equipment tuples: anchorBuy, maxStock, sells; pressureEligible) -->
<!-- source: packages/domain/src/market-catalog-defaults.ts → DEFAULT_MARKET_CATALOG.taxTable (stardock 0.02, federation 0.05, standard 0.02, depot 0.01, agri 0.04, tech 0.03, mining 0.02, research_port 0.05, pirate 0, blackmarket 0, pirate_haven 0, merchant_exchange 0.005) -->

## How it connects to other systems

- **[Factions](factions.md)** supply the guild and alignment price bands, and
  decide whether a captain may dock at a faction capital at all.
- **[Conflict](conflict.md)**: a corporation that holds a captured port changes
  its tax. By default members pay half the tax, everyone else pays one extra
  percentage point, and half of the tax collected goes to the holding
  corporation's bank.
- **[Meta-social and comms](meta-social-and-comms.md)**: the trader role lowers
  tax by 0.4 percentage points per tier, up to 2 points.
- **[Bank](bank.md)**: a tenth of all tax and port fees feeds the bond pool.
- **[Smuggling](smuggling.md)** prices contraband from the local port's price
  for the matching commodity, without moving that port's stock.
- **[Planets and siege](planets-and-siege.md)**: trading posts on planets sell
  what the planet produces; they have no archetype row of their own.
- **[Mercenaries and traders](mercenaries-and-traders.md)**: roadside trader
  deals are priced from the Trading Port anchors.
- **[Progression](progression.md)**: trading earns experience and costs turns.

<!-- source: packages/domain/src/capture.ts → DEFAULT_CAPTURE_CONFIG.memberTaxFactor = 0.5, occupationLevyPp = 0.01, taxSkim = 0.5 -->
<!-- source: packages/domain/src/roles.ts → DEFAULT_ROLES_CONFIG.trader.taxReductionPerTier = 0.004, taxReductionCap = 0.02 -->
<!-- source: packages/domain/src/bank.ts → DEFAULT_BANK_CONFIG.poolFeedBps.trade_tax = 1000 (10%); apps/game/src/repos/trade.ts → tax + fee recorded together as trade_tax -->
<!-- source: packages/domain/src/market-catalog.ts → standardAnchors() -->

## What a sysop can change

The market is four `game_config` keys. A galaxy-scoped row overrides the
global one.

- `commodities` — the commodity list and each one's hold volume.
- `port_archetypes` — per archetype: anchors, which commodities it sells,
  stock sizes, restock rate, services, and whether it accumulates pressure.
- `tax_tables` — the tax rate per archetype. Every archetype needs a row.
- `market_tuning` — swing, sell factor, pressure rate, cap and decay, port fee.

The server validates every edit. It refuses a catalog in which a port that
sells everything is the cheapest lawful seller of a commodity, so the discount
always belongs to a specialist. The price bands live in `factions`, the
held-port tax rules in `capture_config`, the trader perk in `roles` and the
turn cost in `turn_costs`.
